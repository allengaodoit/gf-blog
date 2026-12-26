---
title: "网络设备收包流程"
description: "从 NAPI 三函数到 sk_buff，拆解一个包从网卡到应用的全旅程"
date: 2026-12-26
lastmod: 2026-12-27
draft: false
summary: "从 NAPI 三函数到 sk_buff，拆解一个包从网卡到应用的全旅程"
categories: ["网络设备驱动"]
tags: ["NAPI", "sk_buff"]
series: ["网络设备驱动"]
series_order: 1
weight: 10
showTableOfContents: true
showReadingTime: true
showWordCount: true
showBreadcrumbs: true
showTaxonomies: true
mermaid: true
---

## 收包主线流程图：

<a href="/gf-blog/html/net-dev-driver/sk_buff/packet-process.html" target="_blank" rel="noopener" 
   style="display:inline-block; padding:8px 16px; background:#3dc8c0; color:#fff; border-radius:6px; text-decoration:none; margin:10px 0;">
   🔗 收包处理流程图</a>

![image-20261226170926162](assets/image-20261226170926162.png)

## (流程)接口部分：

### 1.NAPI机制：

| 函数                 | 登场时机                        | 执行上下文 | 一句话职责                         |
| -------------------- | ------------------------------- | ---------- | ---------------------------------- |
| `netif_napi_add`     | 开机 probe 时（**只执行一次**） | 进程上下文 | 登记："收包请找我，每次最多 64 个" |
| `fec_enet_interrupt` | 每个包到达时                    | **硬中断** | 挂号：关门 + 贴条子，微秒级退出    |
| `fec_enet_rx_napi`   | 软中断兑现时                    | **软中断** | 干活：收包报数，决定续班还是收工   |

#### (1) `netif_napi_add`

`fec_probe()` 中，驱动加载时执行。

```c
netif_napi_add(ndev, &fep->napi, fec_enet_rx_napi, 64);
/*            设备    私有napi实例   收包函数(回调)     权重(预算) */
```

**三个关键动作：**

1. **绑定回调**：把“收包函数”的地址交给内核存进 `napi_struct` 结构体。从此内核记住：这台网卡的包，要调 `fec_enet_rx_napi` 来收
2. **设定 budget（权重）= 64**：告诉内核每次调这个 poll，最多允许它收 64 个包——这是**上限**，不是起订量（第一个包就触发，不攒批）
3. **初始化状态机**：把 napi 实例设为“等待中断”状态，挂入设备列表

#### (2) `fec_enet_interrupt`

`fec_probe()` 里通过 `devm_request_irq` 注册到中断线；每个包到达时被硬件触发。

```c
{{< details "点击展开完整代码" >}}

```c
static irqreturn_t
fec_enet_interrupt(int irq, void *dev_id)
{
	struct net_device *ndev = dev_id;
	struct fec_enet_private *fep = netdev_priv(ndev);
	uint int_events;
	irqreturn_t ret = IRQ_NONE;

    /* 步骤1：读中断状态寄存器——发生了什么事件？ */
	int_events = readl(fep->hwp + FEC_IEVENT);
    /* 步骤2：原样写回——确认/清零（写1清零风格） */
	writel(int_events, fep->hwp + FEC_IEVENT);
    /* 步骤3：把硬件事件翻译成驱动内部标志 work_tx / work_rx */
	fec_enet_collect_events(fep, int_events);

    /* 步骤4：有数据事件 且 网线插着 → 挂号 */
	if ((fep->work_tx || fep->work_rx) && fep->link) {
		ret = IRQ_HANDLED;

        /* 步骤4a：原子握手——已经在轮询中？返回 false 就别重复挂号 */
		if (napi_schedule_prep(&fep->napi)) {
/*步骤4b：★关门——重写中断屏蔽字，只留 MII 中断，RX/TX 中断全部屏蔽（软件握手 + 硬件门闩成对出现） */
			writel(FEC_ENET_MII, fep->hwp + FEC_IMASK);
            /* 步骤4c：贴条子——置位 NET_RX_SOFTIRQ，等内核兑现 */
			__napi_schedule(&fep->napi);
		}
	}

	if (int_events & FEC_ENET_MII) {
		ret = IRQ_HANDLED;
		complete(&fep->mdio_done);
	}

	if (fep->ptp_clock)
		fec_ptp_check_pps_event(fep);

	return ret;
}
{{< /details >}}
```

#### (3) `fec_enet_rx_napi`

开机时经函数 (1) 登记；每次软中断 `net_rx_action` 兑现条子时被内核调用。

```c
{{< details "点击展开完整代码" >}}

```c
static int fec_enet_rx_napi(struct napi_struct *napi, int budget)
{
	struct net_device *ndev = napi->dev;
	struct fec_enet_private *fep = netdev_priv(ndev);
	int pkts;
    /* 步骤1：收包——budget(64) 传下去，内部循环逐包处理，
       每包：查描述符 → 造 skb → napi_gro_receive 交协议栈，（经 GRO 聚合后才进入 netif_receive_skb → 分发①）
       循环退出条件：队列空 或 收满 64 个
       期间来的新包由 DMA 直接入队，循环每轮主动查描述符，自然收走 */
	pkts = fec_enet_rx(ndev, budget);

    /* 步骤2：发送方向顺手清理（TX 搭车）——释放发完的 skb、
       回收描述符、唤醒等待发送的队列。借 RX 的轮询一起干，省得 TX 单独维护一套中断机制 */
	fec_enet_tx(ndev);

    /* 步骤3：报数决策——只有"没干满"才认为搬空 */
	if (pkts < budget) {
		napi_complete(napi);			/* 软件握手：状态切回"等待中断" */
		writel(FEC_DEFAULT_IMASK, fep->hwp + FEC_IMASK);   /* 硬件门闩：开门，恢复 RX/TX 中断 */
	}

    /* 若 pkts == 64：不 complete、不开门 → 内核看到返回值==budget，
       当场再调一轮 poll（续班），budget 重新给 64 */
	return pkts;
}
{{< /details >}}
```

注意：

- **不丢包兜底**：收工瞬间来包：FEC 硬件自动把 IEVENT 的 RXF 位置位记账（**欠条**，不受 IMASK 屏蔽影响）→ 开门瞬间挂账事件立刻触发中断 → 重新点火

- **本函数自身不循环**：循环有两层——内层在 `fec_enet_rx` 里（收单轮的多个包），外层在内核 `net_rx_action` 里（干满续班，重新调本函数）。



| 角色       | 是谁                              | 只做的一件事                               | 不做什么                     |
| ---------- | --------------------------------- | ------------------------------------------ | ---------------------------- |
| **登记员** | `netif_napi_add`（probe 时）      | 告诉内核“收包找我，上限 64”                | 不收包、不响应中断           |
| **挂号员** | `fec_enet_interrupt`（硬中断）    | 关门 + 贴条子，立刻退场                    | 不收包、不造 skb             |
| **兑现员** | `net_rx_action`（软中断，内核侧） | 看到条子 → 调 poll → 看返回值决定续班/收工 | 不碰硬件、不查队列           |
| **干活人** | `fec_enet_rx_napi`（poll）        | 收包报数；搬空则 complete+开门             | 不自己续班（续班是内核的事） |
| **记账员** | IEVENT 寄存器（硬件）             | 包到就置位记账，永远不漏账                 | 不管 IMASK 屏不屏蔽          |
| **门卫**   | IMASK 寄存器（硬件）              | 屏蔽/放行中断通知                          | 只管通知，不管记账           |
| **搬运工** | DMA（硬件）                       | 包直接写入环形缓冲区，不经 CPU             | 不需要中断参与               |

<a href="/gf-blog/html/net-dev-driver/sk_buff/napi-process.html" target="_blank" rel="noopener" 
   style="display:inline-block; padding:8px 16px; background:#3dc8c0; color:#fff; border-radius:6px; text-decoration:none; margin:10px 0;">
   🔗 NAPI运行流程图</a>

![image-20261226130935720](assets/image-20261226130935720.png)



## (流程)协议栈部分：

驱动把包交给协议栈后，主线如下（对应文首流程图）：

| 站点      | 函数                       | 关键动作                                             | 分发依据                         |
| --------- | -------------------------- | ---------------------------------------------------- | -------------------------------- |
| 分发①     | `__netif_receive_skb_core` | 查 `ptype_base`                                      | 以太网 Type（0800→IP）           |
| IP 层     | `ip_rcv`                   | **只校验**（长度/校验和），不剥头                    | —                                |
| 分发②     | `ip_local_deliver_finish`  | **先 `skb_pull` 剥 IP 头**，再查 `inet_protos[]`     | IP 头 Protocol（6=TCP · 17=UDP） |
| 传输层    | `tcp_v4_rcv` / `udp_rcv`   | **先取传输头**（查表键 source/dest 在头里）→ 查 sock | 四元组                           |
| Socket 层 | —                          | skb 挂接收队列 / 直接唤醒（依状态）                  | `sk_data_ready`                  |
| 应用层    | `recv()`                   | **进程上下文**，内核代劳拷贝到用户空间               | —                                |



## (数据结构)sk_buff 全解

<a href="/gf-blog/html/net-dev-driver/sk_buff/packet-all-pro.html" target="_blank" rel="noopener" 
   style="display:inline-block; padding:8px 16px; background:#3dc8c0; color:#fff; border-radius:6px; text-decoration:none; margin:10px 0;">
   🔗 包和sk_buff流程对比</a>

![image-20261226184411673](assets/image-20261226184411673.png)

### 1.数据结构：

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

#### (5) 三层头部偏移

```c
__u16 mac_header;        /* L2 头偏移（相对 head） */
__u16 network_header;    /* L3 头偏移 */
__u16 transport_header;  /* L4 头偏移 */
/* 取真实指针用宏：eth_hdr() / ip_hdr() / tcp_hdr() */
```

#### (6) `cb[48]` —— 各层私有控制块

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

### 2. 关键操作函数：

| 函数                  | 动作                           | 口诀      |
| --------------------- | ------------------------------ | --------- |
| `netdev_alloc_skb()`  | 分配 skb（dev_alloc_skb 包装） | 开仓库    |
| `skb_reserve(skb, n)` | `data += n`（headroom 预留）   | data 右移 |
| `skb_put(skb, n)`     | `tail += n`（填数据）          | tail 右移 |
| `skb_push(skb, n)`    | `data -= n`（加头）            | data 左移 |
| `skb_pull(skb, n)`    | `data += n`（剥头）            | data 右移 |
| `eth_type_trans()`    | 剥以太网头 + 设置 protocol     | 收包必经  |



