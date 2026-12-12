---
title: "RDMA的名词及解释"
description: "RDMA的名词及解释"
date: 2026-01-15
lastmod: 2026-12-12
draft: false
summary: "RDMA的名词及解释"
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



## RDMA基本概念：

### RDMA的三种实现方式：

传统网络通信走七层协议栈，数据在发送端和接收端要多次拷贝、封装和解封，CPU参与度高，延迟明显。RDMA绕过操作系统内核，网卡直接负责数据传输，实现‌零拷贝‌和‌内核 bypass‌，延迟更低、带宽更高、CPU占用更少。‌‌

| 实现           | 载体                        | 特点                           |
| -------------- | --------------------------- | ------------------------------ |
| **InfiniBand** | 专用IB网络+专用HCA          | 性能最强，需专网               |
| **RoCEv2**     | 以太网+UDP/IP封装(端口4791) | 跑在标准以太网上，数据中心主流 |
| **iWARP**      | TCP封装                     | 兼容性最好，较少用             |

**InfiniBand**‌：专为高性能设计的网络标准，性能最好，但需专用网卡和交换机，不兼容以太网。

‌**RoCE**‌：基于以太网的RDMA，v1工作在链路层，v2能跨三层组网，规模更大。

‌**iWARP**‌：基于TCP实现RDMA，可在标准以太网上使用，但需专用网卡。‌‌



### RDMA的核心组件：

| 组件                     | 作用                                      |
| ------------------------ | ----------------------------------------- |
| **QP**(Queue Pair)       | 每条连接的收/发队列对，通信端点           |
| **MR**(Memory Region)    | 注册“可被远程访问”的内存，生成L_Key/R_Key |
| **CQ**(Completion Queue) | 完成通知队列，App轮询或等中断             |
| **Verbs API**            | 用户态编程接口                            |
| **RDMA CM**              | 建连接的协商机制                          |
| **传输模式**             | RC(可靠连接)/UC/UD                        |

### 

### 传统网络和RDMA网络对比：

| 维度     | 传统TCP/IP                              | RDMA                            |
| -------- | --------------------------------------- | ------------------------------- |
| 数据路径 | 网卡→内核协议栈→拷贝→用户内存(两端都要) | 网卡DMA直写用户内存，**零拷贝** |
| 远端CPU  | 每包中断+协议处理                       | **零参与**(单边操作时)          |
| 时延     | ~50-100us                               | **<1us**(硬件RDMA)              |
| CPU开销  | 高(软件栈逐包处理)                      | 极低(只在提交/收完成时露脸)     |
| 接口     | Socket(内核介入)                        | Verbs(用户态库直通网卡)         |

## 

## perftest测试工作集：

是 Linux RDMA 社区维护的开源基准测试工具集，专门测 InfiniBand 和 RoCE 网络的带宽、延迟和稳定性。

| 工具          | RDMA操作    | 单/双边 | 特点                                        |
| ------------- | ----------- | ------- | ------------------------------------------- |
| ib_send_bw    | Send/Recv   | 双边    | 接收方CPU参与，需预先贴Recv,测消息吞吐      |
| ib_send_lat   | Send/Recv   | 双边    | 同上，测往返时延(us)                        |
| ib_write_bw   | RDMA Write  | 单边    | 直接写对方内存，对方CPU零参与，测吞吐       |
| ib_write_lat  | RDMA Write  | 单边    | 同上，测写时延                              |
| ib_read_bw    | RDMA Read   | 单边    | 直接从对方内存拉数据，对方CPU零参与，测吞吐 |
| ib_read_lat   | RDMA Read   | 单边    | 同上，测读时延                              |
| ib_atomic_bw  | RDMA Atomic | 单边    | 网卡硬件原子执行(8B操作)，测操作速率        |
| ib_atomic_lat | RDMA Atomic | 单边    | 同上，测原子操作往返时延                    |

### 扩展工具：

| 工具             | 测什么           | 前提条件    | 特点                         |
| ---------------- | ---------------- | ----------- | ---------------------------- |
| raw_ethernet_bw  | 原生以太网帧吞吐 | 需MOFED环境 | 绕过RDMA层，直接测网卡裸性能 |
| raw_ethernet_lat | 原生以太网帧时延 | 需MOFED环境 | 同上，时延版                 |

![img](pic1.png)

