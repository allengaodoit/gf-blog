---
title: "RDMA代码-verbs api相关概念"
description: "verbs api相关概念对象及关系"
date: 2026-01-15
lastmod: 2026-12-12
draft: false
summary: "verbs api相关概念对象及关系"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 6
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



在 RDMA 网络里，**verbs**（中文常译“动词”）不是某个软件，而是 **RDMA 的底层编程接口/抽象动作集合**——它定义了“应用怎么命令 RDMA 网卡干活”

## verbs 对象家族

```
├── ibv_device / ibv_context
├── ibv_pd (保护域)
├── ibv_cq (完成队列)
├── ibv_qp (队列对)
│     ├── RC (可靠连接) ← ❌不需要 AH
│     ├── UC
│     └── UD (不可靠数据报) ← ✅ 只有 UD 才用 AH
├── ibv_mr (内存注册)
└── ibv_ah (地址向量) ← UD 专属
```

### 对象间的关系：

![img](pic1.png)



## 1. ibv_device / ibv_context —设备与上下文

|        | ibv_device                                      | ibv_context                  |
| ------ | ----------------------------------------------- | ---------------------------- |
| 是什么 | 一块 RDMA 网卡的**静态描述**（名字、node type） | 打开设备后获得的**工作句柄** |
| 怎么来 | `ibv_get_device_list()` 枚举                    | `ibv_open_device(device)`    |

#### 注意：

1.所有后续对象都从 context 创建

2.销毁：所有子对象销完后 `ibv_close_device`



## 2.ibv_pd —— Protection Domain 保护域

pd是一个**权限隔离的容器**，把 MR、QP、AH 圈在同一个“安全域”里。

**只有同一个 PD 里的 QP 才能访问同一个 PD 里的 MR** ——防止连接 A 的 QP 拿着 rkey 去读写连接 B 的内存。

进程地址空间。不同进程互不可见，PD 就是 RDMA 版的“地址空间隔离”

代码：

```
struct ibv_pd *pd = ibv_alloc_pd(context);
```

#### 注意：

销毁顺序：先销 PD 里的 MR/QP/AH，再 `ibv_dealloc_pd`



## 3.ibv_cq —— completion queue完成队列

**硬件往里写“完成报告”（CQE）、软件用 poll_cq 取**的环形队列。

每次 WR（工作请求）执行完（无论成功失败），NIC 生成一个 **CQE**（完成条目），报告“哪个 wr_id、状态如何”

软件通过 `ibv_poll_cq` 轮询，或注册 **cq event channel** 用事件驱动方式取

代码：

```
struct ibv_cq *cq = ibv_create_cq(context, 16, NULL, cq_ec, 0);
//                          容量16     cq_context  事件通道
// poll_cq 拿到 wc: wc->wr_id == 2024 (埋的追踪号), wc->opcode == IBV_WC_RDMA_WRITE
```

#### 注意：

1.CQE 里带 **wr_id**

2.wc.status != 0 就是出错（如 REMOTE_ACCESS_ERR)

3.

| **CQE**      | 完成条目本身——队列里的一个记录                               |
| ------------ | ------------------------------------------------------------ |
| **CQ event** | “CQ 里有新 CQE 了”的门铃通知（`ibv_get_cq_event`），取完必须 `ibv_ack_cq_events` 还配额 |



## 4.ibv_qp —— 队列对（家族核心）

**发送队列（SQ）+ 接收队列（RQ）**的合体，每个队列是一条 WQE（工作队列元素）流水线。

**SQ**：post_send 的 WRITE/SEND 都变成 WQE 排队，NIC 按序执行

**RQ**：post_recv 的“空 RECV 缓冲”排在这里，等对端 SEND 报文来匹配

#### 三种传输类型对比:

|          | RC（可靠连接）                         | UC（不可靠连接） | UD（不可靠数据报）                |
| -------- | -------------------------------------- | ---------------- | --------------------------------- |
| 类比     | TCP                                    | —                | UDP                               |
| 可靠性   | ACK+重传+排序（硬件做）                | ❌可能丢          | ❌可能丢+可能乱序                  |
| MTU 限制 | 报文可分片，消息可很大                 | 报文可分片       | **单包 ≤ MTU（约4KB）**           |
| 寻址     | 建联时 CM 填进 QP（RTR），此后不带地址 | 同 RC            | **每包挂 AH + remote_qpn + qkey** |
| 典型用途 | WRITE/echo、NVMe-oF、存储              | 少见             | **组播、NCCL 集合通信**           |
| 需要 AH  | ❌                                      | ❌                | ✅                                 |

#### 注意：

rdma_cm 建联时**内核自动**走完 INIT→RTR→RTS（“CM 是填表员”）



## 5.ibv_mr —— 内存注册

把一段内存**登记给网卡**，换回钥匙（lkey/rkey）。

代码：

```
struct ibv_mr *mr = ibv_reg_mr(pd, buf, len, IBV_ACCESS_REMOTE_WRITE | IBV_ACCESS_LOCAL_WRITE);
// 之后: wr.sg_list->lkey = mr->lkey (本端); 对端 WRITE 用 mr->rkey (远端)
```

#### 注意：

1.**为什么要注册？**

① NIC 要用 DMA 直 接读写这块内存，需物理地址映射；② 锁页（不换出）；③ **授予权限**（LOCAL_WRITE/REMOTE_WRITE/REMOTE_READ…）

**lkey/rkey**：本地钥匙（SQ 里 WQE 引用本端 buffer）vs 远程钥匙（给对端 WRITE/READ 用）。对端拿到rkey后，可按授予权限直写对应的这段内存。



## 6.AV(Address Vector/Address Handle，地址向量)

UD 专属的“地址打包盒”（规范里概念叫 Address Vector，verbs 实现叫 AH）。

地址向量是内核为 QP 缓存的一张“**完整寄送单**”：目的 MAC（NDP 解析的结果）、两端 GID、hop_limit、MTU 等一次拼装、终身使用（本连接内），发包时照单填包头、零解析开销。

UD 无连接，每包自带完整地址 → 把目的端 DLID/GID/SL 等预先打包缓存进 NIC，返回句柄

代码：

```
struct ibv_ah *ah = ibv_create_ah(pd, &ah_attr);  // 也挂在 PD 下 → 受 PD 隔离
```

#### 注意：

1.**RC 不需要**：地址在建联 RTR 阶段已进 QP 上下文

2.**UD + 组播（ibv_attach_mcast）是集合通信的地基**



## 7.其他概念：

### (1) **GID(Global Identifier)**：

是 InfiniBand/RoCE 网络中每个端口的“身份证号”——一个 128 位的地址，作用等同于以太网世界的“IP 地址”，专门用于路由和寻址：让一方的 QP 知道该把数据包发往哪个对端。对 rxe/RoCE 来说，GID 本质上就是 IPv6 地址的封装。

![img](https://i-blog.csdnimg.cn/direct/9aa2ee84e72d42548caf3550c4612eee.png)![点击并拖拽以移动](data:image/gif;base64,R0lGODlhAQABAPABAP///wAAACH5BAEKAAAALAAAAAABAAEAAAICRAEAOw==)编辑

#### GID 的三大用途：

1.RTR 阶段的“对端身份”。内核拿到 dgid 后，会在本端网络接口上解析这个地址对应的 MAC

2.标识“从哪个本地地址发出去”。收包方会检查：包里的源 GID 是不是合法身份

3.数据到达后，内核检查包的目的 GID 是否与本端端口的 GID 匹配——不匹配直接丢弃

#### GID是如何来的：

| 来源                            | 形式                                       | 例子                     |
| ------------------------------- | ------------------------------------------ | ------------------------ |
| **EUI-64（基于 MAC 派生）**     | `fe80::` + MAC 变形（插 ff:fe，翻第 7 位） | fe80::20c:29ff:fea4:a30a |
| **随机隐私地址**                | `fe80::` + 随机数（无 ff:fe 特征）         | fe80::91d2:e8bc:c9d:1fd4 |
| RoCE v2 还有 IPv4/IPv6 映射 GID | 设备 IP 地址打包成 GID                     | ::ffff:192.168.152.130   |



### (2) QPN（Queue Pair Number）

是 RDMA 网络中每个通信端点的“连接编号”——一个 24 位的数字，作用等同于 TCP/IP 世界里的“端口号”，专门用于**多路复用**：数据到达机器后，决定交给这台机器上的哪一个连接（QP）。

#### QPN作用：

1.RTR 阶段：告诉本端“往哪个编号发”。A 的包到达 B 的网卡后，内核查：“目的 QPN=18 → 这是 B 上那个等数据的 QP” → 数据放进该 QP 的接收队列挂钩的 `recv_buf`

2.收包过滤：编号不对直接丢弃。



### (3) PSN（Packet Sequence Number，包序号)

一个 24 位的起始序号，作用等同于 TCP 的“初始序列号（ISN）”，专门用于**可靠传输**：让收发双方对“包的顺序”达成一致，检测丢包、重复和乱序。

#### PSN作用：

RC（Reliable Connection，可靠连接）类型的 QP 承诺：**不丢、不重、不乱序**。这个承诺靠 PSN 兑现：

![img](pic2.png)

| 字段    | 位数    | 类比       | 回答的问题               | 在包头/配置里                 |
| ------- | ------- | ---------- | ------------------------ | ----------------------------- |
| **GID** | 128 bit | IP 地址    | 发给**哪台机器的端口**？ | `grh.dgid` / `grh.sgid_index` |
| **QPN** | 24 bit  | TCP 端口号 | 发给**哪个连接**？       | `dest_qp_num` / 包头 BTH      |
| **PSN** | 24 bit  | TCP 序列号 | 这是**第几个包**？       | `rq_psn` / 包头 BTH           |