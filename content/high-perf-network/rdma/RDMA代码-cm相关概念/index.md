---
title: "RDMA代码-cm相关概念"
description: "cm概念对象及关系"
date: 2026-01-15
lastmod: 2026-01-15
draft: false
summary: "cm概念对象及关系"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 1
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
mermaid: false
---



# CM和verbs的关系

![img](pic1.png)



| 控制面 (rdma_cm)                            |          | 数据面 (verbs)              |
| ------------------------------------------- | -------- | --------------------------- |
| TCP 握手 / SDN 控制器                       | 类比     | 转发表 / 高速转发路径       |
| 每条连接一次（低频）                        | 频率     | 每条消息一次（高频）        |
| ❌ 不敏感                                    | 性能敏感 | ✅ 极敏感（延迟/带宽全在这） |
| CM 报文（RoCEv2 里走 UDP 4791 + 特定 DSCP） | 协议     | 同一硬件链路但纯数据报文    |

# 代码的例子

以一个基础的发送数据代码为例：

[GitHub - allengaodoit/rdma · GitHub](https://github.com/allengaodoit/rdma) 中 commit 2

分为receiver侧和sender侧，其中sender侧采用 ibv_post_send 把数据发送到receiver侧

### 实验效果：

1.编译sender 和 receiver：

```
# server
gcc receiver.c -o receiver -libverbs -lrdmacm

# client
gcc sender.c -o sender -libverbs -lrdmacm
```

![点击并拖拽以移动](data:image/gif;base64,R0lGODlhAQABAPABAP///wAAACH5BAEKAAAALAAAAAABAAEAAAICRAEAOw==)

2.在单台虚拟机上，开两个命令行，其中一个执行./receiver

![img](pic2.png)

3.另一个执行./sender  192.168.152.129(即为虚拟机的ip地址)：

sender侧结果：

![img](pic3.png)

receiver侧结果：

![img](pic4.png)



# cm相关对象概念及关系

```
event_channel (信箱)
    │  事件落入
    ▼
cm_event (信件) ──belongs to──► cm_id (连接)
                                   │
                                   ├── id->verbs  (context, ROUTE_RESOLVED 后就绪)
                                   ├── id->pd / id->qp
                                   └── id->route  (路径: resolve_route 的产出)

```

![img](pic5.png)

| 事件                             | 谁触发                | 后续要做什么                                                 | 坑/细节                                                      |
| -------------------------------- | --------------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| **ADDR_RESOLVED**                | resolve_addr 完成     | 调 `rdma_resolve_route`                                      | IP→链路层解析（ARP/路由）                                    |
| **ROUTE_RESOLVED**               | resolve_route 完成    | **alloc_pd / create_cq / create_qp / reg_mr** 全在这之后     | ★ **`id->verbs` 此刻才就绪**                                 |
| **CONNECT_REQUEST**（仅 server） | 对端 connect 请求到达 | `rdma_accept`（可带 private_data）                           | **事件附赠一个新 cm_id（newconn）**——监听 id ≠ 连接 id！不取 newconn 就没法回 accept |
| **ESTABLISHED**                  | 三次 CM 握手完成      | client：**从事件 private_data 取 {addr, rkey}**；server：进入数据等待 | ★ QP 已被 CM 自动迁到 RTS（内核干的，没写 modify_qp）        |
| **DISCONNECTED**                 | 对端 rdma_disconnect  | 逆序销毁资源                                                 | server 销毁 **newconn**，监听 id 继续服务下一个连接          |



### 1.CM的三大对象

| 对象              | 全称/类型                            | 作用                                                         | 关键 API                                                     |
| ----------------- | ------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------ |
| —                 | —                                    | —                                                            | passive                                                      |
| **event_channel** | CM 事件通道                          | CM 事件的“信箱”——所有连接类事件（建联/断联）从这里收         | `rdma_create_event_channel` / `rdma_get_cm_event`            |
| **cm_id**         | 通信标识（`struct rdma_cm_id`）      | **一条连接的代表**——client/server 每条连接各有一个；里面挂着 `id->verbs`（context）、QP、事件上下文 | `rdma_create_id` / `rdma_bind_addr` / `rdma_listen`          |
| **cm_event**      | 事件结构体（`struct rdma_cm_event`） | 一次事件的内容：事件类型、所属 id、private_data              | `rdma_get_cm_event` 取出 → **必须 `rdma_ack_cm_event` 归还** |



### 2.private_data

建联报文里允许携带的自定义小数据（**最大 224 字节**）

**谁带**：client 的 `rdma_connect` 可带；**server 的 `rdma_accept` 可带**

**谁收**：对端的 CONNECT_REQUEST / ESTABLISHED 事件里取



### 3.cm_event

几个常见的event:

| 事件                                       | 谁收到     | 含义                                        |
| ------------------------------------------ | ---------- | ------------------------------------------- |
| `RDMA_CM_EVENT_CONNECT_REQUEST`            | **server** | 有 client 来连，event->id 是**新建的子 id** |
| `RDMA_CM_EVENT_ADDR_RESOLVED`              | client     | 地址解析完成                                |
| `RDMA_CM_EVENT_ROUTE_RESOLVED`             | client     | 路由解析完成                                |
| `RDMA_CM_EVENT_ESTABLISHED`                | **双方**   | 连接建立，QP 进 RTS                         |
| `RDMA_CM_EVENT_DISCONNECTED`               | **双方**   | 对端调了 rdma_disconnect，正常断开          |
| `RDMA_CM_EVENT_ADDR_ERROR` / `ROUTE_ERROR` | client     | 解析失败（如连错 IP、无 rxe）               |

cm_event中 rdma_get_cm_event为阻塞型，如果执行的话，会卡在那里等待。



### 4.代码示例：

### server侧：

#### (1) 创建事件通道 + 监听 id

```
// ① CM 事件信箱——所有连接类事件从这收
struct rdma_event_channel *ec = rdma_create_event_channel();

// ② 监听用 cm_id——代表"服务本身", 不是某条连接!
struct rdma_cm_id *listener;
rdma_create_id(ec, &listener, NULL, RDMA_PS_TCP);
```

**对应概念**：event_channel + cm_id（监听者角色）

#### (2) bind + listen（开始守门）

```
struct sockaddr_in addr = {
    .sin_family      = AF_INET,
    .sin_addr.s_addr = htonl(INADDR_ANY),   // 监听所有网卡
    .sin_port        = htons(20079),        // IP 层端口
};
rdma_bind_addr(listener, (struct sockaddr *)&addr);  // 绑地址
rdma_listen(listener, 10);                           // 开始监听, backlog=10
```

**对应概念**：连接建立的 server 准备阶段；此时 QP 还没创建

#### (3) 事件循环 + 取出连接请求（★ newconn 的关键）

```
struct rdma_cm_event *event;
struct rdma_cm_id   *newconn;          // ★ 真正的连接 id!

while (1) {
    // ③ 阻塞取信件
    rdma_get_cm_event(ec, &event);

    if (event->event == RDMA_CM_EVENT_CONNECT_REQUEST) {
        // ④ 关键! 事件附赠的新 id = 这条连接的代表
        newconn = event->id;           // ≠ listener!
        handle_conn_request(newconn);  // → 段4: accept
    }
    else if (event->event == RDMA_CM_EVENT_ESTABLISHED) {
        printf("连接建立, QP已被CM自动迁到RTS\n");
        // 之后进入数据阶段: post_recv 等 verbs 操作
    }
    else if (event->event == RDMA_CM_EVENT_DISCONNECTED) {
        rdma_disconnect(event->id);
        rdma_destroy_id(event->id);    // 销毁这条连接
        // listener 还活着, 继续服务下一个 ← while(1) 的意义
    }

    // ⑤ 必须归还信件! 不 ack 会耗尽事件槽位(与 ack_cq_events 同理)
    rdma_ack_cm_event(event);
}
```

**对应概念**：事件生命周期 + CONNECT_REQUEST + DISCONNECTED + ack 机制

#### (4) accept + private_data 夹带 rkey

```
struct __attribute__((packed)) conn_param {
    uint64_t buf_addr;   // server buf 虚拟地址
    uint32_t rkey;       // 内存钥匙
    uint32_t buf_len;
};

void handle_conn_request(struct rdma_cm_id *conn) {
    // 此时 conn->verbs 已就绪(listener 已 listen, 设备已打开)
    // → 在这创建 pd/cq/qp/mr (CM 不代劳资源!)
    conn->pd = ibv_alloc_pd(conn->verbs);
    conn->cq = ibv_create_cq(conn->verbs, 16, NULL, cq_ec, 0);
    ibv_reg_mr(conn->pd, buf, BUF_SIZE, IBV_ACCESS_REMOTE_WRITE | IBV_ACCESS_LOCAL_WRITE);
    // rdma_create_qp(conn, conn->pd, ...) ...
    // post_recv(空RECV缓冲) ...

    // ★ 夹带私货: 把地址+钥匙塞进 accept
    struct conn_param priv = {
        .buf_addr = (uint64_t)buf,
        .rkey     = mr->rkey,
        .buf_len  = BUF_SIZE,
    };
    struct rdma_conn_param cm_param = { };
    cm_param.private_data     = &priv;
    cm_param.private_data_len = sizeof(priv);

    rdma_accept(conn, &cm_param);   // 回应 CONNECT_REQUEST
    // 回去后 CM 自动: QP→RTR→RTS, 发 REP 报文
}
```

**对应概念**：ESTABLISHED 前的最后一环 + private_data 通道

**帮助记忆：通道守门循环读取**



### client侧：

#### (1) 创建 id + 解析地址（两级事件的地基）

```
struct rdma_event_channel *ec = rdma_create_event_channel();
struct rdma_cm_id *id;
rdma_create_id(ec, &id, NULL, RDMA_PS_TCP);   // ★ 此刻 id->verbs == NULL

// 第一步: IP → 链路层 (ARP/路由)
struct sockaddr_in serv_addr = {
    .sin_family = AF_INET,
    .sin_port   = htons(20079),
};
inet_pton(AF_INET, "192.168.1.10", &serv_addr.sin_addr);
rdma_resolve_addr(id, NULL, (struct sockaddr *)&serv_addr, 2000);  // 2秒超时
```

**对应概念**：控制面第一步

#### (2) 解析路径（★ id->verbs 就绪的转折点）

```
// 事件循环里:
if (event->event == RDMA_CM_EVENT_ADDR_RESOLVED) {
    rdma_resolve_route(id, 2000);    // 触发第二级解析
}
else if (event->event == RDMA_CM_EVENT_ROUTE_RESOLVED) {
    // ★★ 转折点! resolve_route 内部已:
    //    get_device_list → open_device → id->verbs 就绪
    // 现在才能创建 verbs 资源:
    id->pd = ibv_alloc_pd(id->verbs);
    id->cq = ibv_create_cq(id->verbs, 16, NULL, cq_ec, 0);
    // reg_mr, rdma_create_qp(id, pd, ...) ...

    rdma_connect(id, &conn_param);   // 发起连接 (可带private_data)
}
```

**对应概念**：ROUTE_RESOLVED + CM帮助建链

#### (3) ESTABLISHED + 取出 rkey

```
else if (event->event == RDMA_CM_EVENT_ESTABLISHED) {
    // ★ 从事件里取出 server 塞的 {addr, rkey}
    const struct conn_param *priv = event->param.conn.private_data;

    remote_addr = priv->buf_addr;    // WRITE 的目的地址
    remote_rkey = priv->rkey;        // WRITE 的钥匙

    printf("拿到钥匙: addr=%p rkey=0x%x\n", remote_addr, remote_rkey);
    // 连接就绪 → 可以开始 post_send(WRITE) 了
}
```

**对应概念**：private_data 接收端 + 数据面起点

#### (4) 断联 + 清理（事件驱动的收尾）

```
// 应用确认收完数据后:
rdma_disconnect(id);   // 发 DREQ → 对端收到 DISCONNECTED
// QP 被 CM 自动迁到 ERR 态

// 自己收到 DISCONNECTED 事件后, 逆序销毁:
else if (event->event == RDMA_CM_EVENT_DISCONNECTED) {
    rdma_destroy_qp(id);
    ibv_dereg_mr(mr);
    ibv_destroy_cq(id->cq);
    ibv_dealloc_pd(id->pd);
    rdma_destroy_id(id);
    rdma_destroy_event_channel(ec);   // 最后销信箱
}
```

**对应概念**：DISCONNECTED + 资源生命周期收尾

**帮助记忆：创姐剑断(创解建断)**