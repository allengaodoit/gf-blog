---
title: "RDMA实际操作与perftest"
description: "基于 rdma_cm 和 epoll 的 RDMA echo 客户端实现"
date: 2026-12-24
lastmod: 2026-12-24
draft: false
summary: "用 200 行 C 实现 RDMA epoll 客户端"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 8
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



| 概念          | 含义                                                         |
| ------------- | ------------------------------------------------------------ |
| **RDMA**      | Remote Direct Memory Access，远程直接内存访问。允许两台机器的内存**绕过对方内核、无需 CPU 参与**直接读写数据，实现零拷贝、微秒级延迟、极低 CPU 占用。与传统 TCP/IP 相比：TCP 数据路径是“网卡→内核拷贝→应用拷贝”，RDMA 是“网卡直接写进应用声明的内存区（MR）”。 |
| **ens33**     | VMware 为虚拟机提供的**虚拟以太网网卡**（Ubuntu 中网卡名）。对 Windows 主机它是软件模拟（无硬件实体），对 Ubuntu 内核它是行为完全真实的网卡——有 MAC、链路状态、IP。在 Soft-RoCE 中充当 rxe0 的“宿主”：所有 RDMA 流量最终经它以普通以太网帧收发。 |
| **RoCE**      | RDMA over Converged Ethernet。把 InfiniBand 传输层协议跑在以太网上，即“在以太网网卡上实现 RDMA”，有 v1（基于 IB 链路层封装）和 **v2（封装为 UDP 4791 报文，可路由）**两代。硬件 RoCE（如 Mellanox CX-5）由网卡芯片做封装卸载；软件实现即 Soft-RoCE。 |
| **perftest**  | RDMA 社区官方性能基准工具集（linux-rdma/perftest），测带宽/延迟/消息速率。用于验证链路端到端可用并建立性能基线。 |
| **rdma-core** | RDMA 的**用户态核心软件包**，一切 RDMA 程序的底层依赖。包含三部分：<br />① **libibverbs**——verbs API 的用户态实现；<br />② **rdma 命令行工具**——`rdma link add rxe0 ...` 就来自这里（包内另一组件 rdmacm-utils）；<br />③ **驱动加载与设备管理配置**——modprobe rdma_rxe 后内核模块与用户态库的衔接由它负责。安装它 = 搭好“应用 → verbs → 内核 rxe 模块”这条完整链路的中间层。 |

2.创建Soft-Roce设备：

```
# 加载内核模块(重启后失效,属正常,今天不用配自启)
sudo modprobe rdma_rxe
sudo modprobe ib_uverbs

# 绑定到真实网卡
sudo rdma link add rxe0 type rxe netdev ens33
```

在一台虚拟机上实验：

命令行1输入(用作 server):

```
ib_write_bw -d rxe0 --report_gbits
```

此时会卡住进行等待，接着命令行2输入(用作 client):

```
ib_write_bw -d rxe0 --report_gbits 192.168.152.129
```

client 侧输出：

```
---------------------------------------------------------------------------------------
                    RDMA_Write BW Test
 Dual-port       : OFF          Device         : rxe0
 Number of qps   : 1            Transport type : IB
 Connection type : RC           Using SRQ      : OFF
 PCIe relax order: ON
 ibv_wr* API     : OFF
 TX depth        : 128
 CQ Moderation   : 1
 Mtu             : 1024[B]
 Link type       : Ethernet
 GID index       : 1
 Max inline data : 0[B]
 rdma_cm QPs     : OFF
 Data ex. method : Ethernet
---------------------------------------------------------------------------------------
 local address: LID 0000 QPN 0x0013 PSN 0xe72f75 RKey 0x00038f VAddr 0x00751a82e65000
 GID: 00:00:00:00:00:00:00:00:00:00:255:255:192:168:152:129
 remote address: LID 0000 QPN 0x0012 PSN 0x85d2d RKey 0x000423 VAddr 0x007e48b6ee3000
 GID: 00:00:00:00:00:00:00:00:00:00:255:255:192:168:152:129
---------------------------------------------------------------------------------------
 #bytes     #iterations    BW peak[Gb/sec]    BW average[Gb/sec]   MsgRate[Mpps]
 65536      5000             8.29               6.97               0.013295
---------------------------------------------------------------------------------------
```

server 侧输出：

```
gf@gf-virtual-machine:~$ ib_write_bw -d rxe0 --report_gbits

************************************
* Waiting for client to connect... *
************************************
---------------------------------------------------------------------------------------
                    RDMA_Write BW Test
 Dual-port       : OFF          Device         : rxe0
 Number of qps   : 1            Transport type : IB
 Connection type : RC           Using SRQ      : OFF
 PCIe relax order: ON
 ibv_wr* API     : OFF
 CQ Moderation   : 1
 Mtu             : 1024[B]
 Link type       : Ethernet
 GID index       : 1
 Max inline data : 0[B]
 rdma_cm QPs     : OFF
 Data ex. method : Ethernet
---------------------------------------------------------------------------------------
 local address: LID 0000 QPN 0x0012 PSN 0x85d2d RKey 0x000423 VAddr 0x007e48b6ee3000
 GID: 00:00:00:00:00:00:00:00:00:00:255:255:192:168:152:129
 remote address: LID 0000 QPN 0x0013 PSN 0xe72f75 RKey 0x00038f VAddr 0x00751a82e65000
 GID: 00:00:00:00:00:00:00:00:00:00:255:255:192:168:152:129
---------------------------------------------------------------------------------------
 #bytes     #iterations    BW peak[Gb/sec]    BW average[Gb/sec]   MsgRate[Mpps]
 65536      5000             8.29               6.97               0.013295
---------------------------------------------------------------------------------------
```

![image-20261218174313068](assets/image-20261218174313068.png)