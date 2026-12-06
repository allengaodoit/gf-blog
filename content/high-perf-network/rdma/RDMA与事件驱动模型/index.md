---
title: "RDMA与事件驱动模型"
description: "基于 rdma_cm 和 epoll 的 RDMA echo 客户端实现"
date: 2026-01-15
lastmod: 2026-01-15
draft: false
summary: "用 200 行 C 实现 RDMA epoll 客户端"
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



![img](pic1.png)

## 三个poll的对比：

| 名字              | 层面                      | 作用                                             |
| ----------------- | ------------------------- | ------------------------------------------------ |
| **`poll()`**      | OS 系统调用（POSIX）      | 等**多个 fd** 上事件                             |
| **`epoll`**       | OS 系统调用（Linux 特有） | 同样等多个 fd，**规模/效率升级版**               |
| **`ibv_poll_cq`** | verbs API（RDMA 库函数）  | 从**一个 CQ** 里取完成条目 CQE，**非阻塞、不等** |

## 一、poll和epoll的对比：

### 1.API 形态对比

poll的使用：

```
// 每次 wait 前都要自己构造名单
struct pollfd fds[2];
fds[0].fd = cm_ec->fd;  fds[0].events = POLLIN;
fds[1].fd = cq_ec->fd;  fds[1].events = POLLIN;

while (1) {
    int n = poll(fds, 2, -1);        // 传整个数组进去
    // 返回后逐个查 revents
    if (fds[0].revents & POLLIN) handle_cm();
    if (fds[1].revents & POLLIN) handle_cq();
}
```

epoll的使用:

```
// 注册一次(名单存在内核里)
epoll_ctl(epfd, EPOLL_CTL_ADD, cm_ec->fd, &ev);
epoll_ctl(epfd, EPOLL_CTL_ADD, cq_ec->fd, &ev);

while (1) {
    int n = epoll_wait(epfd, events, 16, -1);   // 不传名单, 只收结果
    for (i...) events[i].data.fd → 分发;         // 只含"有事的fd"
}
```

### 2.性能对比：

poll的开销为O(n):

```
每次 poll(fds, 1000, -1):
  ① 从用户空间拷贝 1000 个 pollfd 到内核
  ② 内核逐个遍历 1000 个 fd, 检查就绪状态
  ③ 把 1000 个 pollfd(带revents)拷回用户空间
  ④ 用户再逐个查 revents → 只有2个有事, 998次白查
```

epoll为O(1) 等待 + O(活跃数) ：

| 组件             | 作用                                                    |
| ---------------- | ------------------------------------------------------- |
| `epoll_create`   | 内核建一个 epoll 实例（红黑树存 fd）                    |
| `epoll_ctl(ADD)` | 注册一次，fd 挂进内核红黑树，**并挂钩到设备的等待队列** |
| `epoll_wait`     | 只收集“就绪链表”里的 fd——**就绪的才放进来**             |

### 3.直观性对比：

|                      | poll               | epoll      |
| -------------------- | ------------------ | ---------- |
| 每次 wait 内核工作量 | 遍历 10000         | 处理 100   |
| 拷贝量               | 2 万个 pollfd 进出 | 仅活跃条目 |
| 规模增长             | 线性变慢           | 几乎不变   |



## 二、epoll 和 ibv_poll_cq 的对比：

|          | `epoll`                                           | `ibv_poll_cq`                      |
| -------- | ------------------------------------------------- | ---------------------------------- |
| 层面     | **Linux 内核**系统调用族（epoll_create/ctl/wait） | **libibverbs 用户态库**函数        |
| 操作对象 | 任意 **fd**（这里就是 comp_channel 的 fd）        | 一个 **CQ**（完成队列，不是 fd！） |
| 核心语义 | **阻塞等待**“有事件发生”的通知                    | **非阻塞取走**已到达的 CQE         |
| 返回含义 | 有事的 fd 列表                                    | 取到的完成条目个数（0=暂无）       |
| 类比     | 快递柜的**到件铃**                                | **开柜门取件**的手                 |

### 1.epoll+ibv_poll_cq 代码，流程：

```
① NIC 硬件干完活 → 写 CQE 进 CQ
② CQE 到达 → 敲 comp_channel 的门铃 → fd② 变为可读
③ epoll_wait 被唤醒          ← epoll 的职责到此结束(通知到位)
④ handler 执行四步咒语:
   get_cq_event (取铃)
   req_notify   (武装下次)
   ibv_poll_cq  ← 真正取走CQE的工作在这里!(epoll管不到这一步)
   ack_cq_events(还槽)
```

### 2.阻塞性对比：

```
int n = epoll_wait(epfd, ev, 16, -1);   // 阻塞: 没事件睡到有事件
int m = ibv_poll_cq(cq, 16, wcs);       // 非阻塞: 查一眼立刻返回(m可为0)
```

### 3.等待对象对比：

|               | epoll                                        | ibv_poll_cq |
| ------------- | -------------------------------------------- | ----------- |
| 能等/查的东西 | 任何 fd（socket、管道、**comp_channel fd**） | 仅 CQ       |

### 4.返回的信息对比

|                | epoll 返回          | ibv_poll_cq 返回                       |
| -------------- | ------------------- | -------------------------------------- |
| 内容           | “fd② 有事了”        | **CQE 本体**（wr_id、status、opcode…） |
| 拿到后还要干嘛 | 还得进 handler 干活 | 直接检查 status、处理完成              |

### 5.竞态配合——防止遗漏CQE

在ibv_poll_cq 后到武装门铃的中间有个事件窗，cqe可能会在这个时间窗中到达，但由于暂时没有武装门铃，因此不会触发处理流程，导致cqe遗漏处理。

#### 错误的情况：

```
// ✗ 错误顺序
while (ibv_poll_cq(cq, 16, wcs) > 0) { 处理... }   // ① 轮询到空
ibv_req_notify_cq(cq, 0);                          // ② 之后才武装
```

#### 错误原因分析：

```
────── 时间 ──────────────────────────────────────→
① handler 上轮: get_cq_event 取走铃 → fd 空了
② poll_cq 取空, 返回 0
③ 【缝隙窗口】NIC 写入新 CQE
   → 但 req_notify 还没执行(还没武装!)
   → 硬件不敲铃, fd 上不产生任何新通知
④ req_notify 执行: "下一次CQE才敲铃"
   → 但那颗CQE已在队列里, 属于"上一次", 永不敲铃
⑤ epoll_wait → fd 上没有未消费的通知 → LT 认为无事 → 睡死
   → CQE 永远躺在 CQ 里没人取
```

**注意这里既没有产生fd的通知，也没有敲铃**

#### 正确方式：

```
// ✓ 标准顺序 (四步咒语的2、3步)
ibv_req_notify_cq(cq, 0);                          // ① 先武装
while (ibv_poll_cq(cq, 16, wcs) > 0) { 处理... }   // ② 再轮询到空
```

### 6.多源/单源

|              | epoll                                           | ibv_poll_cq   |
| ------------ | ----------------------------------------------- | ------------- |
| 同时管几件事 | **多个 fd**（cm_ec->fd + N 个连接的 cq_ec->fd） | **仅一个 CQ** |
| 多连接服务器 | ✅ 统一等待所有源                                | 每连接各自调  |

### 7.性能取舍方案

| 场景               | 最佳组合                          | 原因                       |
| ------------------ | --------------------------------- | -------------------------- |
| 多源/多连接/省 CPU | **epoll + poll_cq**（你的方案）   | 睡等省 CPU，架构清晰       |
| 极致低延迟（HPC）  | **纯 poll_cq 忙轮询**，绕开 epoll | 睡醒切换微秒级开销不可接受 |



## 三、epoll中LT和ET对比：

| 模式           | 全称                     | 提醒逻辑                                                     |
| -------------- | ------------------------ | ------------------------------------------------------------ |
| **LT**（默认） | Level-Triggered 水平触发 | **只要条件仍成立就反复报告**——fd 还有数据没取完，下次 epoll_wait 立刻再报 |
| **ET**         | Edge-Triggered 边沿触发  | **只在状态“变化”时报一次**——从无到有响一次，之后哪怕积压如山也不再响 |

### LT机制应对的问题：

```
poll 取空 → [窗口: 新CQE可能到达] → 回 epoll_wait 睡觉
                    ↓
     若这次CQE敲了铃但铃通知还在fd上没取?
     若处理流程有任何一处没走完?
```

### ET的使用场景：

连接非常多的时候。