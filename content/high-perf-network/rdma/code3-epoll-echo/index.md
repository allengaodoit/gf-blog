---
title: "代码实践3：epoll版本echo"
description: "基于 rdma_cm 和 epoll 的 RDMA echo 客户端实现"
date: 2026-01-15
lastmod: 2026-12-12
draft: false
summary: "用 200 行 C 实现 RDMA epoll 客户端"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 11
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

![echo-topology](echo-topology.png)

###  echo 代码简介：

产生一个receiver(也做server)和一个sender(也做client)，client连接server后用post_send将数据发送给server。该版本改为了epoll的版本。 

### 代码：

### sender:

```
{{< details "点击展开 RDMA epoll 客户端完整代码" >}}

```c
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/epoll.h>
#include <infiniband/verbs.h>
#include <rdma/rdma_cma.h>
#include <netinet/in.h>
#include <arpa/inet.h>

#define PORT (7471)
#define BUF_SIZE (64)
#define die(msg) do { fprintf(stderr, "FATAL: %s (errno=%d: %s)\n", \
    msg, errno, strerror(errno)); exit(1); } while (0)

static struct conn_ctx {
    struct rdma_cm_id       *id;        // 这条连接的CM句柄
    struct ibv_pd           *pd;        // 保护域: MR和QP都挂在它下面
    struct ibv_comp_channel *comp_ch;   // 数据面事件通道(含fd, 挂epoll)
    struct ibv_cq           *cq;        // 完成队列: CQE落这里
    struct ibv_qp           *qp;        // 收发数据的队列对
    char *recv_buf, *send_buf;          // 收/发缓冲区
    struct ibv_mr *recv_mr, *send_mr;   // 两块内存的注册凭证(lkey在这)
} ctx;


static int done = 0;

static void set_nonblocking(int fd)
{
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

//创建工单，post_recv
static void post_recv(void)
{
    struct ibv_sge sge = {
        .addr   = (uintptr_t)ctx.recv_buf,
        .length = BUF_SIZE,
        .lkey   = ctx.recv_mr->lkey,
    };
    struct ibv_recv_wr rwr = {
        .wr_id   = 1,
        .sg_list = &sge,
        .num_sge = 1,
    };
    struct ibv_recv_wr *bad;
    if (ibv_post_recv(ctx.qp, &rwr, &bad)) die("post_recv");
}

//创建工单，post_send.发送一个
static void send_hello(const char *msg)
{
    snprintf(ctx.send_buf, BUF_SIZE, "%s", msg);
    struct ibv_sge sge = {
        .addr   = (uintptr_t)ctx.send_buf,
        .length = strlen(msg) + 1,
        .lkey   = ctx.send_mr->lkey,
    };
    struct ibv_send_wr swr = {
        .wr_id      = 2,
        .sg_list    = &sge,
        .num_sge    = 1,
        .opcode     = IBV_WR_SEND,
        .send_flags = IBV_SEND_SIGNALED,
    };
    struct ibv_send_wr *bad;
    if (ibv_post_send(ctx.qp, &swr, &bad)) die("post_send");
}

void build_resources(int epfd)
{
    ctx.pd = ibv_alloc_pd(ctx.id->verbs);
    ctx.comp_ch = ibv_create_comp_channel(ctx.id->verbs);
    ctx.cq = ibv_create_cq(ctx.id->verbs, 16, NULL, ctx.comp_ch, 0);
    if (!ctx.pd || !ctx.comp_ch || !ctx.cq) die("setup_resources failed");

    ctx.recv_buf = malloc(BUF_SIZE);
    ctx.send_buf = malloc(BUF_SIZE);
    ctx.recv_mr = ibv_reg_mr(ctx.pd, ctx.recv_buf, BUF_SIZE, IBV_ACCESS_LOCAL_WRITE);
    ctx.send_mr = ibv_reg_mr(ctx.pd, ctx.send_buf, BUF_SIZE, IBV_ACCESS_LOCAL_WRITE);
    if (!ctx.recv_mr || !ctx.send_mr) die("setup_resources: reg_mr failed");
    printf("recv buf mr: lkey=0x%x rkey=0x%x\n", ctx.recv_mr->lkey, ctx.recv_mr->rkey);
    printf("send buf mr: lkey=0x%x rkey=0x%x\n", ctx.send_mr->lkey, ctx.send_mr->rkey);

    struct  ibv_qp_init_attr qp_attr = {
        .qp_type    = IBV_QPT_RC,
        .sq_sig_all = 1,
        .cap = { .max_send_wr = 16, .max_recv_wr = 16,
                 .max_send_sge = 1, .max_recv_sge = 1 },
        .recv_cq = ctx.cq,
        .send_cq = ctx.cq,
    };
    if (rdma_create_qp(ctx.id, ctx.pd, &qp_attr)) die("setup_resources: create_qp failed");
    ctx.qp = ctx.id->qp;
    printf("my qpn=%u\n", ctx.qp->qp_num);

    set_nonblocking(ctx.comp_ch->fd);
    struct epoll_event ev = {.events = EPOLLIN, .data.ptr = &ctx};
    if (epoll_ctl(epfd, EPOLL_CTL_ADD, ctx.comp_ch->fd, &ev)) die("epoll_ctl failed");
    if (ibv_req_notify_cq(ctx.cq, 0))
    {
        die("req_notify_cq");
    }
    post_recv();
    if (rdma_connect(ctx.id, NULL)) die("rdma_connect");
    return ;
}

static void on_cq_event(void)
{
    struct ibv_cq *ev_cq;
    void *ev_ctx;
    if (ibv_get_cq_event(ctx.comp_ch, &ev_cq, &ev_ctx)) die("get_cq_event");
    ibv_ack_cq_events(ev_cq, 1);
    ibv_req_notify_cq(ev_cq, 0);

    struct ibv_wc wc[8];
    int n = 0;
    while ((n = ibv_poll_cq(ev_cq, 8, wc)) > 0)
    {
        for (int i = 0; i < n; i++)
        {
            if (wc[i].status != IBV_WC_SUCCESS) 
            {
                fprintf(stderr, "WC error: %s(wr_id = %lu)\n", ibv_wc_status_str(wc[i].status), wc[i].wr_id);
                continue;
            }
            if (wc[i].opcode == IBV_WC_RECV)
            {
                printf("recv %u bytes: %.*s\n",
                       wc[i].byte_len, (int)wc[i].byte_len, ctx.recv_buf);
                done = 1;  // 收到数据就结束
            }
        }
    }
}

int main(int argc, char **argv)
{
    if (argc != 2) {
        fprintf(stderr, "Usage: %s <server_ip>\n", argv[0]);
        return 1;
    }

    struct rdma_event_channel *ec = rdma_create_event_channel();
    if (!ec) die("create_event_channel");

    struct rdma_cm_id *id;
    if (rdma_create_id(ec, &id, NULL, RDMA_PS_TCP)) die("create_id");
    ctx.id = id;

    set_nonblocking(ec->fd);

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(PORT);
    if (inet_pton(AF_INET, argv[1], &addr.sin_addr) <= 0) die("inet_pton");
    if(rdma_resolve_addr(id, NULL, (struct sockaddr *)&addr, 2000)) die("resolve_addr");

    int epfd = epoll_create1(0);
    struct epoll_event ev1 = {.events = EPOLLIN, .data.ptr = ec};
    epoll_ctl(epfd, EPOLL_CTL_ADD, ec->fd, &ev1);

    struct epoll_event events[8];
    while(!done)
    {
        int n = epoll_wait(epfd, events, 8, -1);
        for(int i = 0; i < n; i++)
        {
            if(events[i].data.ptr == ec)
            {
                struct rdma_cm_event *event;
                if(rdma_get_cm_event(ec, &event)) continue;
                switch (event->event)
                {
                    case RDMA_CM_EVENT_ADDR_RESOLVED:
                        rdma_resolve_route(id, 2000);
                        break;
                    case RDMA_CM_EVENT_ROUTE_RESOLVED:
                        build_resources(epfd);
                        break;
                    case RDMA_CM_EVENT_ESTABLISHED:
                        printf("connection established\n");
                        send_hello("Hello from epoll_receiver");
                        break;
                    case RDMA_CM_EVENT_DISCONNECTED:
                        printf("disconnected\n");
                        epoll_ctl(epfd, EPOLL_CTL_DEL, ctx.comp_ch->fd, NULL);  /* 先摘! */
                        rdma_destroy_qp(id);
                        ibv_dereg_mr(ctx.recv_mr);
                        ibv_dereg_mr(ctx.send_mr);
                        ibv_destroy_cq(ctx.cq);
                        ibv_dealloc_pd(ctx.pd);
                        rdma_destroy_id(id);
                        free(ctx.recv_buf);
                        free(ctx.send_buf);
                        ibv_destroy_comp_channel(ctx.comp_ch);
                        rdma_destroy_event_channel(ec);
                        close(epfd);
                        break;
                    default:
                        fprintf(stderr, "unexpected event %d\n", event->event);
                }
                rdma_ack_cm_event(event);
            }
            else if (events[i].data.ptr == (void*)0)
            {
                printf("epoll_wait returned with no data pointer\n");
            }
            else
            {
                on_cq_event();
            }
        }
    }
    printf("client exit\n");
    return 0;
}
{{< /details >}}
```

![点击并拖拽以移动](data:image/gif;base64,R0lGODlhAQABAPABAP///wAAACH5BAEKAAAALAAAAAABAAEAAAICRAEAOw==)

### receiver:

```
{{< details "点击展开 RDMA epoll 客户端完整代码" >}}

```c
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/epoll.h>
#include <infiniband/verbs.h>
#include <rdma/rdma_cma.h>
#include <rdma/rdma_verbs.h>
#include <netinet/in.h>

#define PORT 7471
#define die(msg) do { fprintf(stderr, "FATAL: %s (errno=%d: %s)\n", \
    msg, errno, strerror(errno)); exit(1); } while (0)

static int done = 0;

struct conn_ctx {
    struct rdma_cm_id       *id;        // 这条连接的CM句柄
    struct ibv_pd           *pd;        // 保护域: MR和QP都挂在它下面
    struct ibv_comp_channel *comp_ch;   // 数据面事件通道(含fd, 挂epoll)
    struct ibv_cq           *cq;        // 完成队列: CQE落这里
    struct ibv_qp           *qp;        // 收发数据的队列对
    char *recv_buf, *send_buf;          // 收/发缓冲区
    struct ibv_mr *recv_mr, *send_mr;   // 两块内存的注册凭证(lkey在这)
};

#define BUF_SIZE 64
static void set_nonblocking(int fd)
{
    int flags = fcntl(fd, F_GETFL, 0);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

// 工单：post_recv任务。相当于一个框，每次收到数据都会消耗一个框，必须要挂上去
void post_recv(struct conn_ctx *ctx)
{
    /* 先发布一个 recv WR (send 型, 走 recv queue) */
    struct ibv_sge sge = {
        .addr   = (uintptr_t)ctx->recv_buf,
        .length = BUF_SIZE,
        .lkey   = ctx->recv_mr->lkey,
    };
    struct ibv_recv_wr rwr = {
        .wr_id = 1,
        .sg_list = &sge,
        .num_sge = 1,
    };
    struct ibv_recv_wr *bad;
    if (ibv_post_recv(ctx->qp, &rwr, &bad)) die("post_recv");
}

void setup_resources(struct rdma_cm_id *id, int epfd)
{
    struct conn_ctx *ctx = calloc(1, sizeof(*ctx));
    id->context = ctx;
    ctx->id = id;

    //1.pd, cq, event_channel, qp是4个必要的资源，必须在连接建立前创建好
    ctx->pd = ibv_alloc_pd(id->verbs);
    ctx->comp_ch = ibv_create_comp_channel(id->verbs);
    ctx->cq = ibv_create_cq(id->verbs, 16, NULL, ctx->comp_ch, 0);
    if (!ctx->pd || !ctx->comp_ch || !ctx->cq) die("setup_resources failed");

    set_nonblocking(ctx->comp_ch->fd);       /* 挂epoll前必须非阻塞 */

    //2.MR注册
    ctx->recv_buf = malloc(BUF_SIZE);
    ctx->send_buf = malloc(BUF_SIZE);
    ctx->recv_mr = ibv_reg_mr(ctx->pd, ctx->recv_buf, BUF_SIZE, IBV_ACCESS_LOCAL_WRITE);
    ctx->send_mr = ibv_reg_mr(ctx->pd, ctx->send_buf, BUF_SIZE, IBV_ACCESS_LOCAL_WRITE);
    if (!ctx->recv_mr || !ctx->send_mr) die("setup_resources: reg_mr failed");
    printf("recv buf mr: lkey=0x%x rkey=0x%x\n", ctx->recv_mr->lkey, ctx->recv_mr->rkey);
    printf("send buf mr: lkey=0x%x rkey=0x%x\n", ctx->send_mr->lkey, ctx->send_mr->rkey);

    //3.QP创建
    struct ibv_qp_init_attr qp_attr = {
        .qp_type    = IBV_QPT_RC,
        .sq_sig_all = 1,
        .cap = { .max_send_wr = 16, .max_recv_wr = 16,
                 .max_send_sge = 1, .max_recv_sge = 1 },
        .recv_cq = ctx->cq,
        .send_cq = ctx->cq,
    };
    if (rdma_create_qp(id, ctx->pd, &qp_attr)) die("setup_resources: create_qp failed");
    ctx->qp = id->qp;
    printf("my qpn=%u\n", ctx->qp->qp_num);

    //4.将数据面事件通道挂进epoll，等CQE通知
    struct epoll_event ev = {.events = EPOLLIN, .data.ptr = ctx};
    if (epoll_ctl(epfd, EPOLL_CTL_ADD, ctx->comp_ch->fd, &ev)) die("epoll_ctl failed");

    if (ibv_req_notify_cq(ctx->cq, 0))
    {
        die("req_notify_cq");
    }
    post_recv(ctx);  //先挂一个recv WR，等对端发数据过来
}

//工单：收多少回多少。sge必须先于swr定义
void echo_back(struct conn_ctx *ctx, uint32_t len)
{
    memcpy(ctx->send_buf, ctx->recv_buf, BUF_SIZE);
    struct ibv_sge sge = {
        .addr   = (uintptr_t)ctx->send_buf,
        .length = BUF_SIZE,
        .lkey   = ctx->send_mr->lkey,
    };

    struct ibv_send_wr swr = {
        .wr_id      = 2,                    //魔数：SEND完成
        .sg_list    = &sge,                 //SEND，对端缓冲区接收
        .num_sge    = 1,
        .opcode     = IBV_WR_SEND,
        .send_flags = IBV_SEND_SIGNALED,    //要CQE通知
    };
    struct ibv_send_wr *bad;                //批量提交 WR 时的“断点标记”
    //如果链上某个 WR 非法（比如 QP 状态不对、cap 不够），提交到它就中止，
    // 内核把第一个没被接受的 WR 的地址写进 bad 告诉你“从这里开始全没提交”；
    // 单条提交时它基本只是个形式参数
    if(ibv_post_send(ctx->qp, &swr, &bad)) die("post_send");
}

//CQ捞数据面的事件
static void on_cq_event(struct conn_ctx *ctx)
{
    struct ibv_cq *ev_cq;
    void *ev_ctx;
    if(ibv_get_cq_event(ctx->comp_ch, &ev_cq, &ev_ctx)) die("get_cq_event");
    ibv_ack_cq_events(ev_cq, 1);

    if(ibv_req_notify_cq(ev_cq, 0)) die("req_notify_cq");

    struct ibv_wc wc[8];
    int n = 0;
    while((n = ibv_poll_cq(ev_cq, 8, wc)) > 0)
    {
        for(int i = 0; i < n; i++)
        {
            if(wc[i].status != IBV_WC_SUCCESS)
            {
                fprintf(stderr, "WC error: %s(wr_id = %lu)\n", ibv_wc_status_str(wc[i].status), wc[i].wr_id);
                continue;
            }
            if(wc[i].opcode == IBV_WC_RECV)
            {
                post_recv(ctx);
                printf("recv %u bytes: %.*s\n",
                       wc[i].byte_len, (int)wc[i].byte_len, ctx->recv_buf);
                echo_back(ctx, wc[i].byte_len);
                done = 1;
            }
            else
            {
                printf("send done, wr_id=%lu\n", wc[i].wr_id);
            }
        }
    }
    if(n<0) die("poll_cq");
}

static void on_cm_event(struct rdma_event_channel *ec, int epfd)
{
    struct rdma_cm_event *event;
    if (rdma_get_cm_event(ec, &event)) die("get cm event");     //非阻塞: 无事件立即返回

    struct rdma_cm_id *id = event->id;
    struct conn_ctx *ctx = id->context;

    switch (event->event) {
        case RDMA_CM_EVENT_CONNECT_REQUEST:
            setup_resources(id, epfd);
            printf("got connection request\n");
            if (rdma_accept(id, NULL)) die("accept");
            break;
        case RDMA_CM_EVENT_ESTABLISHED:
            printf("connection established\n");
            break;
        case RDMA_CM_EVENT_DISCONNECTED:
            printf("disconnected\n");
            epoll_ctl(epfd, EPOLL_CTL_DEL, ctx->comp_ch->fd, NULL);  /* 先摘! */
            rdma_destroy_qp(id);
            ibv_dereg_mr(ctx->recv_mr);
            ibv_dereg_mr(ctx->send_mr);
            ibv_destroy_cq(ctx->cq);
            ibv_destroy_comp_channel(ctx->comp_ch);
            ibv_dealloc_pd(ctx->pd);
            rdma_destroy_id(id);
            free(ctx->recv_buf);
            free(ctx->send_buf);
            free(ctx);
            break;
        default:
            fprintf(stderr, "unexpected event %d\n", event->event);
    }
    rdma_ack_cm_event(event);
}

int main(void)
{
    struct rdma_event_channel *ec = rdma_create_event_channel();
    if (!ec) die("create_event_channel");

    struct rdma_cm_id *listen_id;
    if (rdma_create_id(ec, &listen_id, NULL, RDMA_PS_TCP)) die("create_id");
    struct sockaddr_in addr = {
        .sin_family = AF_INET,
        .sin_port   = htons(PORT),
    };
    if (rdma_bind_addr(listen_id, (struct sockaddr *)&addr)) die("bind_addr");
    if (rdma_listen(listen_id, 1)) die("listen");
    printf("listening on port %d...\n", PORT);

    set_nonblocking(ec->fd);       /* 挂epoll前必须非阻塞 */

    int epfd = epoll_create1(0);                //1.建
    struct epoll_event ev1 = {.events = EPOLLIN, .data.fd = ec->fd};
    epoll_ctl(epfd, EPOLL_CTL_ADD, ec->fd, &ev1);       //2.挂

    struct epoll_event events[16];
    while(!done)
    {
        int n = epoll_wait(epfd, events, 16, -1);   //3.等
        if(n < 0) die("epoll_wait");
        for(int i = 0; i < n; i++)
        {
            if(events[i].data.fd == ec->fd)
            {
                on_cm_event(ec, epfd);
            }
            else
            {
                on_cq_event((struct conn_ctx *)events[i].data.ptr);
            }
        }
    }
    return 0;
}
{{< /details >}}
```

![点击并拖拽以移动](data:image/gif;base64,R0lGODlhAQABAPABAP///wAAACH5BAEKAAAALAAAAAABAAEAAAICRAEAOw==)

````

```mermaid
sequenceDiagram
    participant C as Client (sender)
    participant K as 内核RDMA子系统
    participant S as Server (receiver)

    rect rgb(230,240,255)
    Note over C,S: 阶段一: 建连(CM事件面)
    C->>K: rdma_create_id
    C->>K: rdma_resolve_addr(server:7471)
    S->>K: bind_addr + rdma_listen
    K-->>S: RDMA_CM_EVENT_CONNECT_REQUEST
    Note over S: setup_resources() + rdma_accept()
    K-->>C: ADDR_RESOLVED
    C->>K: rdma_resolve_route
    K-->>C: ROUTE_RESOLVED
    Note over C: build_resources() + rdma_connect()
    K-->>S: ESTABLISHED
    K-->>C: ESTABLISHED
    Note over C,S: 双方打印 connection established
    end

    rect rgb(235,255,235)
    Note over C,S: 阶段二: 两侧各自建资源
    Note over S: pd/comp_ch/cq/mr/qp<br/>comp_ch->fd挂epoll<br/>★req_notify_cq初始订阅<br/>post_recv挂筐
    Note over C: pd/comp_ch/cq/mr/qp<br/>comp_ch->fd挂epoll<br/>★req_notify_cq初始订阅<br/>post_recv挂筐
    end

    rect rgb(255,250,230)
    Note over C,S: 阶段三: 数据echo(CQ完成事件面)
    C->>S: post_send "Hello from epoll_receiver"
    Note over S: CQE响铃→epoll唤醒→poll_cq<br/>WC_RECV→post_recv补筐→echo_back
    S->>C: post_send 回显数据
    Note over C: CQE响铃→poll_cq→WC_RECV<br/>打印recv, done=1
    end

    rect rgb(255,235,235)
    Note over C,S: 阶段四: 断连清理
    K-->>S: RDMA_CM_EVENT_DISCONNECTED
    Note over S: 摘epoll项→QP→MR→CQ<br/>→comp_ch→PD→buf→id→ctx<br/>ec/epfd保留继续listen
    end
```

````



#### 实验结果：

1.编译sender 和 receiver：

```
# server
gcc epoll_receiver.c -o epoll_receiver -libverbs -lrdmacm
 
# client
gcc epoll_sender.c -o epoll_sender -libverbs -lrdmacm
```

![点击并拖拽以移动](data:image/gif;base64,R0lGODlhAQABAPABAP///wAAACH5BAEKAAAALAAAAAABAAEAAAICRAEAOw==)

2.在单台虚拟机 上，开两个命令行，其中一个执行./epoll_receiver，发现receiver在侦听。

![img](result1.png)



3.另一个执行./epoll_sender 192.168.152.129(即为虚拟机的ip地址 )：

sender侧结果：

![img](result2.png)

receiver侧结果：

![img](result3.png)

