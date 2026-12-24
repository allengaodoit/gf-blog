---
title: "代码实践 1：echo 服务器(verbs api)"
cover:
  image: "topology.png"        # Page Bundle 内文件名，或 /images/xx.png
  caption: "RDMA echo 架构"
  alt: "架构示意图"
  relative: true               # Page Bundle 图片时设 true
description: "基于 rdma_cm 和 epoll 的 RDMA echo 客户端实现"
date: 2026-12-24
lastmod: 2026-12-24
draft: false
summary: "用 200 行 C 实现 RDMA epoll 客户端"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 9
weight: 10
showTableOfContents: true
showReadingTime: true
showWordCount: true
showBreadcrumbs: true
showTaxonomies: true
showViews: false
showLikes: false
showEdit: false
showNotes: false
math: false
mermaid: true
---

本文在单机 rxe0 软件 RDMA 设备上，**不使用 rdma_cm，纯 Verbs API** 亲手完成一次 SEND/RECV 通信：手动管理 QP 状态机（RESET→INIT→RTR→RTS）、手动 TCP 带外交换参数。适合刚接触 RDMA、准备第一次写 `ibv_modify_qp` 的读者。

## 一、实验目标与环境

**目标**：client 进程向 server 进程发送一条字符串 `"hello from client"`，server 收到后打印。

rxe0 是内核模拟的 RDMA 设备（RoCE，基于 UDP 封装），单机就能跑两个进程互通，是学习 RDMA 的标准环境。客户端通过 `192.168.189.128`（绑定的网卡 IP）找到 server。

**刻意不用 rdma_cm**：`rdma_create_qp` 会把连接建立、状态机迁移全部抽象掉。学习的目的就是亲手管理状态机——每个迁移填什么参数、为什么填，都要自己想清楚。（cm 版对比见文末）

代码：

```
{{< details "点击展开 RDMA epoll 客户端完整代码" >}}

```c
#include <stdio.h>
#include <stdbool.h>
#include <stdlib.h>
#include <errno.h>
#include <unistd.h>
#include <infiniband/verbs.h>
#include <rdma/rdma_cma.h>
#include <rdma/rdma_verbs.h>
#include <netinet/in.h>
#include <stdint.h>

/* common.h —— 资源创建顺序：dev → PD → CQ → QP → MR */
struct res {
    struct ibv_context *ctx;
    struct ibv_pd      *pd;
    struct ibv_cq      *cq;
    struct ibv_qp      *qp;
    struct ibv_mr      *mr;
    char               *buf;      // 收发共用 buffer
    int                 buf_size;
};

/* 交换结构：和你的 xchg_info 一致，字节序问题后面讲 */
struct xchg_info {
    uint32_t qp_num;
    uint32_t psn;
    uint8_t  gid[16];
};

static inline struct res *res_init(const char *dev_name)
{
    struct res *r = calloc(1, sizeof(*r));
    r->buf_size = 1024;
    r->buf = calloc(1, r->buf_size);

    /* ① 设备列表 → 打开设备 */
    int n = 0;
    int i = 0;
    struct ibv_device **list = ibv_get_device_list(&n);
    for (i = 0; i < n; i++)
    {
        if (!strcmp(ibv_get_device_name(list[i]), dev_name)) break;
    }
    if (i == n) {
        fprintf(stderr, "device '%s' not found\n", dev_name);
        ibv_free_device_list(list);
        return -1;
    }
    r->ctx = ibv_open_device(list[i]);

    /* ② PD：保护域——QP 和 MR 的"容器"，二者必须同域 */
    r->pd = ibv_alloc_pd(r->ctx);

    /* ③ CQ：cqe 数量 ≥ 预期未处理完成数；16 够本实验 */
    r->cq = ibv_create_cq(r->ctx, 16, NULL, NULL, 0);

    /* ④ QP：注意用裸 ibv_create_qp，不用 rdma_create_qp
       —— 今天的目的就是亲手管理状态机 */
    struct ibv_qp_init_attr init_attr = {
        .qp_type    = IBV_QPT_RC,      // 可靠连接：才有 PSN/retry
        .sq_sig_all = 1,               // 每条 WR 都出 CQE，省得逐条设标志
        .cap = { .max_send_wr = 16, .max_recv_wr = 16,
                 .max_send_sge = 1,  .max_recv_sge = 1 },
        .recv_cq = r->cq,
        .send_cq = r->cq,
    };
    r->qp = ibv_create_qp(r->pd, &init_attr);   // ← 创建后状态 = RESET

    /* ⑤ MR：⭐ 权限只给 LOCAL_WRITE（今日自测题的答案埋在这） */
    r->mr = ibv_reg_mr(r->pd, r->buf, r->buf_size,
                       IBV_ACCESS_LOCAL_WRITE);
    return r;
}

/* RESET → INIT：只填"本地立即可知"的信息 */
static int qp_to_init(struct res *r)
{
    struct ibv_qp_attr attr = {
        .qp_state        = IBV_QPS_INIT,
        .pkey_index      = 0,          // 图：rxe/RoCE 固定 0
        .port_num        = 1,          // 图：rxe0 对应端口，ibv_devinfo 可查
        .qp_access_flags = 0,          // 图：纯 send/recv 不需要 REMOTE_*
    };
    return ibv_modify_qp(r->qp, &attr,
        IBV_QP_STATE | IBV_QP_PKEY_INDEX |
        IBV_QP_PORT | IBV_QP_ACCESS_FLAGS);
}

/* INIT → RTR：填"对端信息"——须先带外交换拿到 */
static int qp_to_rtr(struct res *r, uint32_t peer_qpn,
                     uint8_t *peer_gid, uint32_t peer_psn)
{
    struct ibv_qp_attr attr = {
        .qp_state           = IBV_QPS_RTR,
        .path_mtu           = IBV_MTU_1024,       // 图：稳妥默认
        .dest_qp_num        = peer_qpn,           // ⭐ 对端 QP 号
        .rq_psn             = peer_psn,           // ⭐ 对端起始 PSN（要接住对端 sq_psn）
        .max_dest_rd_atomic = 1,                  // 图：send/recv 用不到，填默认
        .min_rnr_timer = 12,
        .ah_attr = {
            .is_global     = 1,
            .port_num = 1,
            .grh.dgid      = *(union ibv_gid *)peer_gid,  // 对端 GID
            .grh.sgid_index = 0,                           // 我方 GID 表索引
            .grh.hop_limit = 1,                           // 同机回环 1 就够
            .dlid          = 1,   // RoCE/rxe 不用 LID，但驱动要求非 0
            .sl            = 0,
        },
    };
    uint64_t mask = IBV_QP_STATE | IBV_QP_DEST_QPN | IBV_QP_RQ_PSN
                  | IBV_QP_PATH_MTU | IBV_QP_MIN_RNR_TIMER
                  | IBV_QP_MAX_DEST_RD_ATOMIC | IBV_QP_AV;
    return ibv_modify_qp(r->qp, &attr, mask);
    /* 注：attr.min_rnr_timer 也要填 12，忘了 attr_mask 对不上会 EINVAL */
}

/* RTR → RTS：填"本端发送行为" */
static int qp_to_rts(struct res *r, uint32_t my_psn)
{
    struct ibv_qp_attr attr = {
        .qp_state     = IBV_QPS_RTS,
        .sq_psn       = my_psn,        // ⭐ 本端起始 PSN，通知对端
        .timeout      = 14,            // 图：ACK 超时索引值
        .retry_cnt    = 7,             // 图：超时重试上限
        .rnr_retry    = 7,             // 图：7 = 无限（实验场景防 hang 于 ERR）
        .max_rd_atomic = 1,
    };
    return ibv_modify_qp(r->qp, &attr,
        IBV_QP_STATE | IBV_QP_TIMEOUT | IBV_QP_RETRY_CNT |
        IBV_QP_RNR_RETRY | IBV_QP_SQ_PSN | IBV_QP_MAX_QP_RD_ATOMIC);
}

/* server: 绑定 18515 端口收一份；client: 连过去发一份、收一份 */
/* 返回 0 成功；my 是"我要发给对方的信息"，peer 是"收到的对方信息" */
static int xchg_over_tcp(bool is_server, const struct xchg_info *my,
                         struct xchg_info *peer, const char *server_ip)
{
    int ret = -1;

    if (is_server) {
        /* ---------- server: listen → accept → recv → send ---------- */
        int lfd = socket(AF_INET, SOCK_STREAM, 0);
        if (lfd < 0) { perror("socket"); return -1; }

        int on = 1;
        setsockopt(lfd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));

        struct sockaddr_in addr = {
            .sin_family = AF_INET,
            .sin_port   = htons(7471),
            .sin_addr   = { .s_addr = htonl(INADDR_ANY) },
        };
        if (bind(lfd, (struct sockaddr *)&addr, sizeof(addr))) { perror("bind"); goto out; }
        if (listen(lfd, 1)) { perror("listen"); goto out; }
        printf("[server] waiting for client...\n");

        int cfd = accept(lfd, NULL, NULL);
        if (cfd < 0) { perror("accept"); goto out; }

        /* 先收 client 的信息 */
        if (recv(cfd, peer, sizeof(*peer), 0) != sizeof(*peer)) {
            fprintf(stderr, "recv peer info failed\n"); close(cfd); goto out;
        }
        /* 再把自己的发回去（先收后发，顺序别反，否则可能死锁） */
        if (send(cfd, my, sizeof(*my), 0) != sizeof(*my)) {
            fprintf(stderr, "send my info failed\n"); close(cfd); goto out;
        }
        close(cfd);
        ret = 0;

    } else {
        /* ---------- client: connect → send → recv ---------- */
        int fd = socket(AF_INET, SOCK_STREAM, 0);
        if (fd < 0) { perror("socket"); return -1; }

        struct sockaddr_in addr = {
            .sin_family = AF_INET,
            .sin_port   = htons(7471),
        };
        if (inet_pton(AF_INET, server_ip, &addr.sin_addr) != 1) {
            fprintf(stderr, "bad server ip: %s\n", server_ip); close(fd); return -1;
        }
        printf("[client] connecting to %s:7471...\n", server_ip);
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr))) { perror("connect"); close(fd); return -1; }

        /* 先发自己的，再收对方的（与 server 的先收后发互补） */
        if (send(fd, my, sizeof(*my), 0) != sizeof(*my)) {
            fprintf(stderr, "send my info failed\n"); close(fd); return -1;
        }
        if (recv(fd, peer, sizeof(*peer), 0) != sizeof(*peer)) {
            fprintf(stderr, "recv peer info failed\n"); close(fd); return -1;
        }
        close(fd);
        ret = 0;
    }
out:
    return ret;
}

/* 帮你组装"自己这边"的信息：来自已经建好的 res */
static int fill_my_info(const struct res *r, struct xchg_info *my)
{
    my->qp_num = r->qp->qp_num;                       /* QPN 创建时就有 */
    my->psn    = lrand48() & 0xffffff;                /* 24 位随机 PSN，别用 0 */

    union ibv_gid gid;
    if (ibv_query_gid(r->ctx, 1, 0, &gid)) {          /* port 1, index 0 */
        perror("ibv_query_gid");
        return -1;
    }
    memcpy(my->gid, &gid, 16);
    return 0;
}


int main(int argc, char *argv[])
{
    bool is_server = false;
    int opt;
    while ((opt = getopt(argc, argv, "s")) != -1) {
        switch (opt) {
        case 's':
            is_server = 1;
            break;
        default:                    /* 含未知参数 */
            fprintf(stderr, "usage: %s [-s]\n"
                    "  -s    run as server (default: client)\n",
                    argv[0]);
            return 1;
        }
    }

    printf("role: %s\n", is_server ? "server" : "client");
    struct res *r = res_init("rxe0");
    /* 双方都先迁移状态机 */
    if (qp_to_init(r)) { perror("qp_to_init"); return 1; }
    struct xchg_info my = {0}, peer = {0};
    my.psn = lrand48() & 0xffffff;                /* 24 位随机 PSN，别用 0 */
    if (fill_my_info(r, &my)) return 1;
    if (xchg_over_tcp(is_server, &my, &peer, "192.168.189.128")) return 1;
    if (qp_to_rtr(r, peer.qp_num, peer.gid, peer.psn)) {
        fprintf(stderr, "qp_to_rtr failed: %s (errno=%d)\n", strerror(errno), errno);
        return 1;
    }
    if (qp_to_rts(r, my.psn)) { perror("qp_to_rts"); return 1; }

    if (is_server) {
        /* server：挂一个 Recv WR，指着 buf */
        struct ibv_sge sge = { .addr = (uintptr_t)r->buf,
                            .length = r->buf_size, .lkey = r->mr->lkey };
        struct ibv_recv_wr rwr = { .wr_id = 1, .sg_list = &sge, .num_sge = 1 };
        struct ibv_recv_wr *bad;
        ibv_post_recv(r->qp, &rwr, &bad);          // ← 没有 CQE！recv 的完成
                                                //   表现为 send 方的 CQE + buf 被改写
        struct ibv_wc wc = {0};
        int n;
        while ((n = ibv_poll_cq(r->cq, 1, &wc)) == 0);
        if (n < 0 || wc.status != IBV_WC_SUCCESS)
            fprintf(stderr, "WC error: %s\n", ibv_wc_status_str(wc.status));
        printf("recv: %s\n", r->buf);
    } else {
        /* client：填 buf，发 SEND */
        strcpy(r->buf, "hello from client");
        struct ibv_sge sge = { .addr = (uintptr_t)r->buf,
                            .length = strlen(r->buf) + 1, .lkey = r->mr->lkey };
        struct ibv_send_wr swr = {
            .wr_id = 1, .opcode = IBV_WR_SEND,
            .send_flags = IBV_SEND_SIGNALED,   // sq_sig_all=1 时可不填，写上无害
            .sg_list = &sge, .num_sge = 1,
        };
        struct ibv_send_wr *bad;
        ibv_post_send(r->qp, &swr, &bad);
        struct ibv_wc wc = {0};
        int n;
        while ((n = ibv_poll_cq(r->cq, 1, &wc)) == 0);
        if (n < 0 || wc.status != IBV_WC_SUCCESS)
            fprintf(stderr, "WC error: %s\n", ibv_wc_status_str(wc.status));
    }


    return 0;
}

{{< /details >}}
```

编译该代码：

```
gcc -Wall -Wextra -O2 -o rdma-echo send_recv.c -libverbs
```

### 实验结果：

1.先在命令行中执行

```
# 加载内核态的“软件 RDMA 网卡驱动”
sudo modprobe rdma_rxe
# 加载用户态访问通道
sudo modprobe ib_uverbs

# 创建一个名为rxe0的软件RDMA设备，并把它绑定到真实网卡ens33上
sudo rdma link add rxe0 type rxe netdev ens33
```

2.在单台虚拟机上，开两个命令行，其中 server 执行 ./rdma-echo -s，发现server 开始侦听。

![image-20261222170036288](assets/image-20261222170036288.png)

3.在另一个 client 命令行中，执行 ./rdma-echo，发现client开启了连接，并且server接收到消息。

![image-20261222170127109](assets/image-20261222170127109.png)

![image-20261222170143089](assets/image-20261222170143089.png)

