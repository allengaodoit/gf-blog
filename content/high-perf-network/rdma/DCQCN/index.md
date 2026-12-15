---
title: "DCQCN全链路"
description: "介绍DCQCN的全链路"
date: 2026-12-13
lastmod: 2026-12-15
draft: false
summary: "介绍DCQCN的全链路"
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

{{< katex >}}

<a href="/gf-blog/html/high-perf-network/rdma/DCQCN/DCQCN-process.html" target="_blank" rel="noopener" 
   style="display:inline-block; padding:8px 16px; background:#3dc8c0; color:#fff; border-radius:6px; text-decoration:none; margin:10px 0;">
   🔗 DCQCN流程图</a>

## RoCEv2 拥塞控制的机制：

<img src="assets/image-20261213010354023.png" alt="image-20261213010354023"  />

<img src="assets/image-20261213015201657.png" alt="image-20261213015201657" style="zoom: 80%;" />

### 相关缩写：

```
ECN  Explicit Congestion Notification    显式拥塞通知（IP 头 2 bit：ECT/CE）
CE   Congestion Experienced              拥塞经历标记（ECN=11）
ECT  ECN-Capable Transport               可 ECN 传输（ECN=10/01）
CNP  Congestion Notification Packet      拥塞通知包（接收网卡→发送端，opcode 0x81）
DCQCN Data Center Quantized Congestion Notification  数据中心量化拥塞通知（发送端降速协议）
PFC  Priority-based Flow Control         基于优先级的流控（802.1Qbb，pause 帧 0x8808）
RED  Random Early Detection              随机早期检测
```

## 1.交换机ECN标记

### 环境准备：

两台 Ubuntu 虚拟机，一台ip为(192.168.152.129，简称129)，另一台(192.168.152.130，简称130)

#### 1.启用 Soft-RoCE：

```
# 129 和 130 两端都执行
sudo modprobe rdma_rxe
sudo rdma link add rxe_0 type rxe netdev ens33
# 验证
ibv_devices
```

#### 2.配置tc RED+ECN:

```
# ---- 129（发送端）：挂 RED ----
# 清除旧规则
sudo tc qdisc del dev ens33 root 2>/dev/null
# 创建 HTB 根队列
sudo tc qdisc add dev ens33 root handle 10: \
  red limit 100000 min 8000 max 16000 avpkt 1500 burst 32 probability 1.0 ecn
```

#### 命令解释：

- limit 100000：**队列硬上限**：100000 字节。队列超过这个长度，新来的包**无条件丢弃**。
- min 8000：**进入标记区的下限**：8000 字节
- max 16000：**满标记区上限**。avg 超过它后概率升到 100%，包全部被打 CE（或丢弃）。min/max 之间就是“概率随队列长度线性增长”的区间。
- avpkt 1500：**平均包大小假设**：1500 字节（= MTU）。内核用它计算 avg 的平滑系数——avg 不是简单平均，而是 avg = avg·(1-W) + 队列长·W，W 由 avpkt 推导
- burst 32：**容忍的瞬时突发**：32 个包。防止一瞬间的包突发（微秒级脉冲）就把 avg 顶过 min 误打标。
- probability 1.0：**线性区的最大标记概率 = 100%**（默认只有 0.02）。avg 达到 max 时标记概率就是 100%。
- ecn：**开关：拥塞时打 CE 标记而不是丢包**。没这个参数的 RED 是经典丢包版（avg 超 min 就开始随机丢包）。

#### 3.抓包：

```
# ---- 130（接收端）：只抓包，不需要任何 qdisc ----
sudo tshark -i ens33 -f "udp port 4791" -w /tmp/ecn_test.pcap
```

#### 4.启动带 ECT 的 RDMA 流量（两端 --tos=2 → ECT(0)，可被标记）：

```
# 服务端 130
ib_write_bw -d rxe_0 -R --tos=2 -x 1
# 客户端 129
ib_write_bw -d rxe_0 -R --tos=2 -x 1 -n 5000 192.168.152.130
```

命令解释：

```
-d rxe_0		指定 RDMA 设备为 rxe_0
-R				使用 RDMA CM（Connection Manager）建立连接，而不是直接交换 QP 信息（qp（r）方式）。
--tos=2			设置 IP 头的 TOS 字段 = 2
TOS 字节（即 DS 字段）= 高 6 位 DSCP + 低 2 位 ECN：
-x 1			GID 索引 = 1：指定连接时使用设备上哪个 GID
```

接收侧的截图如下：

![image-20261211175758014](assets/image-20261211175758014.png)

### wireshark包分析：

#### 1.正常发送的报文：

<img src="assets/image-20261211180310355.png" alt="image-20261211180310355" style="zoom: 67%;" />

该报文中TOS=2，是抓包中最多的报文。

#### 2.被标记的CE包：

<img src="assets/image-20261211171805214.png" alt="image-20261211171805214" style="zoom:67%;" />

#### 注意对比报文：

ECT包时，DSCP=0，ECN 值为：ECT(2)

打上CE标记后，DSCP=0，ECN 值为：CE(3)

<img src="assets/image-20261211180851962.png" alt="image-20261211180851962" style="zoom:80%;" />

#### 3.当不设定ECT时

若去掉 TOS=2(默认 ToS=0 → ECN 字段 = 00（Non-ECT）)，也就是发送侧的包发出来并不是ECT，此时无法打上CE标记，当发生拥塞时会直接丢包。



## 2.接收端生成CNP

**CNP 由接收端网卡的硬件拥塞管理单元自动生成**——当网卡收到一个 ECN 标记为 CE 的 RoCEv2 数据包时，硬件直接在芯片内部构造一个特殊报文（opcode 0x81）回发给发送端，**全程不经过主机 CPU、不占用 CPU 资源**。

1. **触发条件**：收到 IP 头 ECN 域为 `11`（CE）的有效 RoCEv2 数据包 → 硬件应该生成一个 CNP 回给源节点
2. **速率限制**：实现上通常限制为**每条流（QP）约每 50µs 一个 CNP**——在 50µs 窗口内无论收到多少个该 QP 的 CE 包，CNP 计数器只允许发出一个
3. **粒度**：这个CNP是针对QP的，每个QP可以生成自己的CNP。

因此我们的soft-ROCE无法抓到本应由硬件生成的CNP报文。

从网上搜取一个CNP报文的截图：

<img src="assets/CNP.png" alt="CNP" style="zoom:67%;" />

- BTH中opcode=0x81

## 3.发送端NP降速/逐步恢复速率

<img src="assets/image-20261213012737268.png" alt="image-20261213012737268" style="zoom:67%;" />

发送端为每个 QP 维护当前速率 `R_current` 和时间戳 `t_last_update`，收到 CNP 后依次执行：

### 第 1 步：计算降速比例 α（EWMA 平滑）

$$
\alpha=(1−g)×\alpha_{add}+g
$$

- 收到 CNP 时：本次样本记为 1，权重 `g`（典型 1/16 或 1/64）
- 每隔固定周期（典型 50μs）没有收到 CNP：样本记 0，α 向下衰减
- **用指数加权平均**把连续多个 CNP 平滑成一个稳定的降速信号，避免单次 CNP 导致速率暴跌——和 RED 用 avg 队列长度平滑瞬时突发是同一个思想

### 第 2 步：计算新速率（快速下降）

$$
R_{new} = R_{current}\times(1-\alpha\times\frac{K_{min}+K_{max}}{2})
$$

- 典型参数：`K_min = 0.5`，`K_max = 0.8`
- α=1（持续收到 CNP）时，速率一次最多降到原来的 **35%**（1 − 0.65）
- α 很小（偶发 CNP）时只轻微降速
- 这一步用的是 **rate-based**（直接乘系数削速率），不是 TCP 那种减半 cwnd

### 第 3 步：定时恢复（缓慢回升）

此后每隔固定周期（典型 50μs，与 CNP 限速周期对齐）检查：若期间没有再收到 CNP：
$$
R_{current} = R_{new}+R_{AI}\times T
$$

- `R_AI` 为固定增长步长（如每周期 +5% 原速率）
- **线性加性增加**，直到回到链路可用速率
- 一旦期间又收到 CNP，立即回到第 1 步重新计算 α 并再次降速

### 降速恢复机制的特点：

**① 不丢包降速**
TCP 靠丢包/超时感知拥塞，RoCE 的 PFC 已经保证不丢包，所以降速信号必须走显式路径（ECN → CNP），这是 DCQCN 与 TCP 拥塞控制的本质区别。

**② <span style="color: #D32F2F;">降速快、恢复慢</span>的不对称设计**

- 降速：乘性削（最多一次砍 65%），尽快解除拥塞，防止 PFC 被持续触发
- 恢复：加性升（每周期 +5%），**避免过快回升造成拥塞震荡**
  这继承了 TCP AIMD 的思想，但把“减半”泛化成了 α 加权的连续削减。

**③ CNP 本身限速**
NP 每 50μs 最多为同一个 QP 发一个 CNP（NVIDIA 网卡可配），否则大量 CNP 反而会打爆反向链路、加剧拥塞——降速信号通道本身也要节流。



## 4.PFC 反压兜底

### 基本机制：按优先级逐跳反压

PFC（IEEE 802.1Qbb）把一个物理端口分成 **8 个优先级队列**，只对启用了 PFC 的“无损队列”（如 RoCE 流量所在的 Priority 3）做流控，其他队列（TCP 等有损流量）不受影响

1. **触发**：下游设备某队列缓存超过 **XOFF 水位**（如端口缓存的 65%）→ 向上游发 PFC Pause 帧
2. **暂停**：上游收到后停止发送**对应优先级**的报文，数据暂存本地缓存
3. **级联**：如果上游本地缓存也超阈值，继续向上游的反压，**一级一级传到源端网卡**，全链路形成“暂停接力”
4. **恢复**：队列水位降到 **XON 水位**以下 → 发送恢复信号，上游重新发包

| 维度     | ECN/DCQCN（主力）                   | PFC（兜底）                      |
| -------- | ----------------------------------- | -------------------------------- |
| 介入时机 | 拥塞**萌芽期**（avg 队列超 min_th） | 拥塞**临爆期**（缓存超 XOFF）    |
| 动作方式 | 源端**主动降速**，流量继续流动      | 源端**硬性停流**，整条链路急刹车 |
| 代价     | 轻微吞吐下降                        | 排队延迟飙升、可能诱发死锁       |
| 期望频率 | 持续少量触发                        | 极端突发时偶尔触发               |

### 注意：

#### 1. PFC 反压风暴

Incast（多打一）场景下，Pause 帧传播存在时序差，上游还在注入流量时下游已触发反压，反压逐级放大，交换机 Buffer 100%、Pause 帧风暴，Step Time 从 1.3s 飙到 3.8s

- PFC反压是按照**链路+优先级**执行的。某个节点端口发出两条优先级一样的流，分别去往正常和被堵塞的节点，去往被堵塞节点的流会将去往正常节点的流也堵住。

#### 2. PFC 死锁（最严重）

CLOS 多路径网络中若出现短暂环路，可能形成**循环缓存依赖**：Leaf A → Spine 1 → Leaf B → Spine 2 → Leaf A，环上每台设备都等对方释放缓存，全都停流，**流量永久停滞**。缓解手段：

- 交换机开启 **PFC 死锁检测**：持续收到反压帧超过检测周期（如 100ms）→ 强制丢弃队列报文打破环路
- rPFC：把反压控制在网络边缘，目的交换机直接定位源交换机精确流控，避免反压帧全网扩散
