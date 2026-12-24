---
title: "sk_buff 与收发包路径"
description: "网络设备驱动开发的基本概念"
date: 2026-12-24
lastmod: 2026-12-24
draft: false
summary: "网络设备驱动开发的基本概念——系统烧写与启动验证"
categories: ["网络设备驱动"]
tags: ["驱动", "Linux", "sk_buff", "网络收发包"]
series: ["网络设备驱动"]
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
mermaid: true
---

### 1.第一梯队

#### (1) 四指针 + 长度组（布局核心）

| 字段       | 含义                     | 关键点                                                 |
| ---------- | ------------------------ | ------------------------------------------------------ |
| `head`     | 缓冲区起点               | 分配后**永不变**                                       |
| `data`     | 当前数据起点             | 随协议层**滑动**（剥头/加头）                          |
| `tail`     | 数据终点                 | `skb_put` 推进，`skb_pull`/`push` 不动它               |
| `end`      | 缓冲区终点               | **永不变**，end 处紧贴 `skb_shared_info`               |
| `len`      | 数据长度 = `tail - data` | 协议栈判断包大小的依据                                 |
| `data_len` | 非线性（分页）部分长度   | `data_len > 0` 说明有 frags（SG/GRO 产生）             |
| `truesize` | **真实内存占用**         | socket 记账用（`sk_rmem_alloc`），调优时丢包分析的账本 |

#### (2) `dev` —— 所属网络设备

```c
struct net_device *dev;   /* 收包：从哪个口进；发包：从哪个口出 */
```

fec 驱动收包路径里第一个接触的字段，`netif_receive_skb` 后协议栈靠它转发判断。

#### (3) `protocol` —— 上层协议类型

```c
__be16 protocol;   /* ETH_P_IP / ETH_P_ARP / ETH_P_IPV6... */
```

由 `eth_type_trans()` 设置，`netif_receive_skb` 靠它决定把包交给 IP 还是 ARP 处理。**收包驱动的必经操作**。

#### (4) `sk` —— 所属 socket

```c
struct sock *sk;   /* 包归属的 socket，truesize 记账到这里 */
```

为 NULL 表示还没归属（如刚从网卡进来的包）；丢包排查时 `sk->sk_rcvbuf` 与 truesize 的关系是核心线索。

### 2.第二梯队

#### (5) 三层头部偏移

```c
__u16 mac_header;        /* L2 头偏移（相对 head） */
__u16 network_header;    /* L3 头偏移 */
__u16 transport_header;  /* L4 头偏移 */
/* 取真实指针用宏：eth_hdr() / ip_hdr() / tcp_hdr() */
```

#### （6) `cb[48]` —— 各层私有控制块

```c
char cb[48] __aligned(8);
/* IP 层: IPCB(skb)；TCP 层: TCP_SKB_CB(skb)；qdisc 也有自己的视图 */
```

**同一块内存被各层轮流解释**

#### (7) `users` —— 引用计数

```c
atomic_t users;   /* skb 克隆/多路径共享的基础 */
```

配合 `skb_clone()`（共享数据）、`kfree_skb()`（计数减到 0 才真正释放）。

#### (8) 重点标志位

```c
__u8  cloned:1;      /* 此包是克隆（数据共享，写之前必须 copy） */
__u8  ip_summed:2;   /* 校验和状态：CHECKSUM_NONE/HW/UNNECESSARY/PARTIAL
                        ←fec 硬件校验和卸载的关键字段! */
__u8  nohdr:1;       /* 头区被单独引用 */
__u8  fclone:2;      /* 来自快速克隆池 */
__u8  head_frag:1;   /* head 来自页片段（配合 build_skb，省拷贝） */
__u8  xmit_more:1;   /* 还有包在队列，TX 时可延迟 kick（批量发包优化） */
```

#### (9) 其他字段

| 字段                     | 用途                                      |
| ------------------------ | ----------------------------------------- |
| `next` / `prev` / `list` | 挂在 `sk_buff_head` 队列上                |
| `tstamp`                 | 收包时间戳（抓包/延迟测量）               |
| `priority`               | QoS 优先级，qdisc 分类用                  |
| `pkt_type`               | PACKET_HOST/BROADCAST/MULTICAST/OTHERHOST |
| `mark`                   | 策略路由/firewall mark                    |
| `skb_iif`                | 入接口 ifindex                            |