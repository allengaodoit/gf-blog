---
title: "RDMA相关头和报文概览(RC)"
description: "抓取了RDMA的RC服务相关包"
date: 2026-12-12
lastmod: 2026-12-13
draft: false
summary: "RDMA的RC服务相关包和头部"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 10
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

### 1.RDMA相关头部信息：

#### (1) BTH (Base Transport Header):

| 十进制 | 类别      | 报文名称                  | BTH 后的扩展头      | 数据载荷 | 语义                     |
| ------ | --------- | ------------------------- | ------------------- | -------- | ------------------------ |
| 0      | **SEND**  | SEND First                | ❌                   | PayLd    | 多包 SEND 第一个分段     |
| 1      | **SEND**  | SEND Middle               | ❌                   | PayLd    | SEND 中间分段            |
| 2      | **SEND**  | SEND Last                 | ❌                   | PayLd    | SEND 最后分段，触发确认  |
| 3      | **SEND**  | SEND Last w/ IMM          | IMM                 | PayLd    | 最后分段 + 立即数        |
| 4      | **SEND**  | SEND Only                 | ❌                   | PayLd    | 单包完整 SEND            |
| 5      | **SEND**  | SEND Only w/ IMM          | IMM                 | PayLd    | 单包 SEND + 立即数       |
| 6      | **WRITE** | RDMA WRITE First          | **RETH**            | PayLd    | WRITE 首包，声明远程地址 |
| **7**  | **WRITE** | RDMA WRITE Middle         | ❌                   | PayLd    | WRITE 中间分段           |
| 8      | **WRITE** | RDMA WRITE Last           | ❌                   | PayLd    | WRITE 最后分段，触发确认 |
| 9      | **WRITE** | RDMA WRITE Last w/ IMM    | IMM                 | PayLd    | WRITE 结束 + 立即数      |
| **10** | **WRITE** | RDMA WRITE Only           | **RETH**            | PayLd    | 单包 WRITE               |
| **13** | **WRITE** | RDMA WRITE Only w/ IMM    | **RETH** + IMM      | PayLd    | 单包 WRITE + 立即数      |
| **14** | **READ**  | RDMA READ Request         | **RETH**            | ❌ 无数据 | 读请求                   |
| 15     | **READ**  | READ Resp First           | AETH                | PayLd    | 读响应首包               |
| 16     | **READ**  | READ Resp Middle          | ❌                   | PayLd    | 读响应中间包             |
| 17     | **READ**  | READ Resp Only            | AETH                | PayLd    | 单包读响应               |
| 20     | **READ**  | READ Resp Last            | AETH                | PayLd    | 读响应最后包             |
| 18     |           | ACK                       | AETH                | ❌        | 确认包                   |
| 19     |           | ATOMIC Acknowledge        | AETH + AtomicAckETH | ❌        | 原子操作确认             |
| 20     | **原子**  | CmpSwap                   | AtomicETH           | ❌        | 比较并交换原子操作       |
| 21     | **原子**  | FetchAdd                  | AtomicETH           | ❌        | 读并相加原子操作         |
| 23     |           | SEND Last with Invalidate | IETH                | PayLd    | 最后发送并使远端 MR 失效 |

#### (2) RETH (RDMA Extension Transport Header):

RETH（RDMA Extended Transport Header）是‌**RDMA 扩展传输头，用于 RDMA Read/Write 操作中携带远端内存地址、访问密钥和数据长度**‌，让接收端网卡直接执行 DMA 读写。‌‌ 共16B：

| 字段                      | 长度 | 含义                                          |
| ------------------------- | ---- | --------------------------------------------- |
| **VA（Virtual Address）** | 8B   | 对端**注册过的虚拟地址**，写入/读取的起始位置 |
| **R_Key**                 | 4B   | 对端 MR 的远程键，证明“我有权限动这块内存”    |
| **DMB / Length**          | 4B   | 本次操作的**数据长度**                        |

#### (3) AETH (ACK Extension Transport Header):

AETH 承载**响应/确认信息**——告诉对端“**我处理到哪了、状态如何**”。共 4B：

| 字段         | 长度 | 含义                                                         |
| ------------ | ---- | ------------------------------------------------------------ |
| **MSN**      | 3B   | Message Sequence Number，已确认的**消息序号**（不是 PSN，是按消息计的） |
| **Syndrome** | 1B   | 确认状态码（高 2 位）+ ACK 值（低 6 位）                     |

报文规律：

- **RETH** 只在“消息起点 + one-sided 请求”出现：WRITE First(6) / WRITE Only(10/13) / READ Request(14)
- **AETH** 只在响应/确认侧：READ Resp(15/17/20)、ACK、Atomic Ack