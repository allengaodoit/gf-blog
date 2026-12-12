---
title: "RDMA流程解析"
description: "RDMA流程解析"
date: 2026-01-15
lastmod: 2026-12-12
draft: false
summary: "RDMA流程解析"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 4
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



## MR(Memory Registration):

一段“已经登记给 RNIC 使用”的内存，它是 RDMA 里 DMA 能合法读写的最小单位。没注册的内存，网卡连碰都不能碰。

![img](pic1.png)

### 1.锁定物理页

就是“把物理页锁在当前页框里，禁止 OS 把它换出到磁盘（swap out）、也禁止搬迁（migrate）”——内存内容原地不动，直到解除注册（dereg）或进程退出才释放。它是通过增加页的引用计数并打上“不可换出”标记实现的。

### 2.为什么需要做VA-PA映射写入网卡翻译表？

- 你的程序里用的是**虚拟地址 VA**（如 `0x7f3a0000`），这是进程页表虚构出来的
- 真正存数据的是**物理地址 PA**（内存条上的真实位置），比如 4 个分散的物理页：`0x12000 / 0x8f000 / ...`
- CPU 访问内存靠 **MMU 查进程页表**完成翻译——但网卡 DMA **不走 MMU**，没有进程上下文
- 所以必须**另给网卡一份翻译表**——这就是 MTT

### 3.VA-PA映射写入网卡翻译表：

![img](pic2.png)

网卡按 4KB（或更大 page size）粒度逐页翻译。

### 4.网卡翻译表的使用：

![img](pic3.png)

- 整个翻译在**网卡硬件里查表完成**，一次查表纳秒级——这就是“注册慢、用起来快”的原因
- 全程 CPU 无感知、内核无参与——零拷贝、内核旁路成立的前提

### 5.lkey 和 rkey密钥

lkey 和 rkey 是 `ibv_reg_mr` 注册成功后返回的**两把 32 位“访问密钥”**——它们不是加密用的，而是网卡的**权限凭证**：网卡每次 DMA 访问 MR 里的内存前，必须先核对 WQE/报文里携带的密钥是否正确、权限是否匹配，不对就拒绝访问并报错。lkey 给本端自己用，rkey 给对端（远程）用——名字里的 l/r 就是 local/remote。

|          | **lkey**                          | **rkey**                                                     |
| -------- | --------------------------------- | ------------------------------------------------------------ |
| 全称     | **l**ocal key                     | **r**emote key                                               |
| 给谁用   | **本端**应用                      | **对端**应用                                                 |
| 出现位置 | 本端每个 WQE 的 `sg_list[].lkey`  | 通过带外通道（CM 消息/自定义协议/IB 发送消息本身）**发给别人** |
| 核验者   | **本端**网卡                      | **本端**网卡（收到远端 one-sided 请求时核验对方带来的 rkey） |
| 保护对象 | 防止本端程序自己拿错密钥/访问越界 | 防止**任意拿到 rkey 的人**都能乱写你的内存——rkey 只发给明确授权的对端 |

使用的示例：

![img](pic6.png)

## CQ 轮询：

完成机制的全貌：

![img](pic4.png)

1.**网卡干完活**只写 CQE、不发通知，取件必须应用自己来（poll_cq）。

2.等完成有“忙等轮询”和“事件唤醒”两种策略，但**最终取 CQE 都得靠 poll**。

3.`wr_id` 是工单编号，靠它把“当初提交的 WR”和“现在拿到的回执”对上号，poll 到了才能回收缓冲区——包括错误 CQE 也要 poll 干净，否则 CQ 满了整个完成机制瘫痪。

### 1.`ibv_poll_cq`——非阻塞取件

```
int ibv_poll_cq(struct ibv_cq *cq, int num_entries, struct ibv_wc *wc);
// 返回值: >0 = 取到的 CQE 数量
//         0  = CQ 空了（非阻塞，立即返回，不等待）
//         <0 = 错误（CQ 本身出问题，如被覆盖溢出）
```

| 特性           | 说明                                                         |
| -------------- | ------------------------------------------------------------ |
| **非阻塞**     | 调用后**立刻返回**——有就给你，没有就说没有，绝不挂住线程     |
| **批量取**     | 一次最多取 `num_entries` 条（一次取一批比一条条取省调用开销，高吞吐标配） |
| **从哪取**     | 从 CQ 的 FIFO 头部取，取一条少一条                           |
| **取完才释放** | CQE 被取出后，CQ 里腾出空位——**CQ 深度有限，不 poll 就会堆满** |

### 2.“低延迟忙等轮询 vs 省 CPU 事件模式”

##### 策略 A：忙等轮询——低延迟首选

| 优点                                                         | 缺点                                       |
| ------------------------------------------------------------ | ------------------------------------------ |
| **延迟最低**：完成一写进 CQ，下一圈 poll 立刻拿到——纳秒~微秒级响应 | **烧 CPU**：线程 100% 占核空转，即使没事干 |

专用核跑专用线程的场景——HPC、低延迟交易。

##### 策略 B：comp_channel 事件模式——省 CPU

```
// ① 创建完成事件通道
channel = ibv_create_comp_channel(ctx);
ibv_req_notify_cq(cq, 0);              // ② 订阅: "下一条CQE写入时给我发事件"

// ③ 阻塞等事件（不烧CPU）
ibv_get_cq_event(channel, &cq, &ctx_data);
ibv_ack_cq_events(cq, 1);              // ④ 必须确认，否则资源泄漏

// ⑤ 关键一步: 事件到了之后——还是得 poll!
n = ibv_poll_cq(cq, N, &wc);           // 事件只是"门铃"，取件仍要自己动手
ibv_req_notify_cq(cq, 0);              // ⑥ 重新订阅下一轮
```

| 优点                                       | 缺点                                                         |
| ------------------------------------------ | ------------------------------------------------------------ |
| 空闲时不烧 CPU，适合连接多、完成稀疏的场景 | 延迟多一层“事件唤醒”开销；且**事件只响一次，要循环重新订阅**；`ack_cq_events` 忘了会泄漏资源 |

### 3.wr_id 把工单和回执关联起来

```
// 提交时: 把自己的上下文塞进 wr_id（通常放缓冲区指针）
struct ibv_send_wr wr = {
    .wr_id = (uintptr_t)my_send_buf,   // 工单编号 = 缓冲区地址
    .opcode = IBV_WR_SEND,
    .sg_list = &sg, ...
};
ibv_post_send(qp, &wr, &bad);

// 完成时: 凭 wr_id 找回现场
ibv_poll_cq(cq, 1, &wc);
if (wc.status == IBV_WC_SUCCESS) {
    void *buf = (void *)wc.wr_id;      // 一眼认出是哪块缓冲区
    // 处理数据 → 归还缓冲区到 pool
}
```

| 要点         | 说明                                                         |
| ------------ | ------------------------------------------------------------ |
| wr_id 是什么 | 64 位自由字段，**硬件原样搬运、不做任何解释**——你放什么就取回什么 |
| 惯例         | 通常放**缓冲区指针**或**上下文结构体指针**——一条 CQE 回来立刻知道操作谁 |
| recv 同理    | post_recv 时也带 wr_id；收到数据的 wc 里还带 `wc.byte_len`（实际收了多少字节） |

### 4.错误 CQE 也要 poll 干净，否则 CQ 满后所有完成通知丢失

(1) **ERR 态的冲刷会制造大量错误 CQE**：QP 进 ERR（或 SQE）时：**所有 in-flight 的 WR 被冲刷，每条 WR 生成一个错误 CQE**——可能一瞬间往 CQ 里塞几十上百条

(2) CQ 满了会发生什么：

![img](pic5.png)

| 规则                 | 内容                                                         |
| -------------------- | ------------------------------------------------------------ |
| **任何 CQE 都要取**  | 错误 CQE 也是 CQE——status 不是 SUCCESS 也要 poll 出来、读 wr_id、回收缓冲 |
| **错误处理模板**     | poll → 判 status：成功则复用缓冲；`WR_FLUSH_ERR` 则静默回收缓冲（QP 断连的正常后果）；其他错误码则查 lkey/rkey/PSN 等 |
| **CQ 深度留余量**    | 深度 ≥ 所有挂载 QP 的 in-flight WR 总和，且 poll 循环要勤快  |
| **销毁前必 poll 干** | 主动断连流程（modify→ERR → **poll 干 flush CQE** → destroy）里那一步，就是防这个雪崩 |