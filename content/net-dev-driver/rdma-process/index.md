---
title: "verbs api调用链"
description: "举例分析 verbs api调用链"
date: 2026-12-27
lastmod: 2026-12-27
draft: false
summary: "举例分析 verbs api调用链"
categories: ["网络设备驱动"]
tags: ["verbs api", "调用链"]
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

### 1. ibv_create_qp调用链分析：

```
ibv_create_qp → [ops] → rxe_create_qp → ibv_cmd_create_qp → ibv_icmd_create_qp
→ _execute_ioctl_fallback → execute_ioctl → [ioctl 边界] → 内核 → rxe_create_qp(内核侧)
```

![image-20261227002522436](assets/image-20261227002522436.png)

![image-20261226233715018](assets/image-20261226233715018.png)

![image-20261227001629578](assets/image-20261227001629578.png)

![image-20261227001706322](assets/image-20261227001706322.png)

#### 内核态rxe_create_qp：

![image-20261227001739657](assets/image-20261227001739657.png)

#### 各个函数的功能：

| 站   | 函数                      | 做什么                                                       |
| ---- | ------------------------- | ------------------------------------------------------------ |
| 1    | ibv_create_qp             | 查 ops 表分发                                                |
| 2    | rxe_create_qp(用户态)     | calloc 私有结构 → 调 cmd 层 → **创建路径内 map_queue_pair 完成 mmap** |
| 3    | ibv_cmd_create_qp         | 翻译 + **分配 cmdb**，调内部 icmd                            |
| 4    | ibv_icmd_create_qp        | 逐字段填 cmdb（PD 只传句柄）                                 |
| 5    | _execute_ioctl_fallback   | 先无脑走 ioctl，失败才降级。                                 |
| 6    | execute_ioctl             | 只管 ioctl ：填 hdr、发 syscall（唯一跨界）                  |
| 7    | 内核（uverbs 层+core 层） | 去程：解析校验→**句柄换指针**→回调驱动；返程：登记 uobject+发句柄+填 resp |
| 8    | rxe_create_qp(内核态)     | 真身：内核队列缓冲（rxe_queue_init）、状态机、**rxe_pool** 挂表、mmap offset 填 resp |
| 9    | 返程收尾                  | 投影四件套：句柄、QPN、WQ/CQ 用户态镜像、doorbell 页         |

**问题：为什么会有 2 个 rxe_create_qp?**

- **为什么内核侧必须有真身？** 地址空间隔离（特权级+页表）决定了内核不能调用户态函数——“建 QP”这类受信操作只能由内核代做。
- **内核怎么找到真身？** 靠两张表，分工不同：

| 表               | 给谁用      | 解决什么问题                                  |
| ---------------- | ----------- | --------------------------------------------- |
| ib_device ops 表 | 内核内部    | 核心层回调驱动的跳板（IoC：内核如何找到实现） |
| uverbs 命令表    | 用户态↔内核 | ioctl 关卡规则手册（能发什么、怎么校验）      |

- **proxy 与真身会反转**：控制面用户态是 proxy（组 cmdb→ioctl→收句柄），真身在内核；数据面反过来——WQ/CQ 已 mmap 进用户内存，用户态组 WQE+ring doorbell 零 syscall。**控制面 proxy、数据面真身 = RDMA 性能的结构来源。**

### 2.ibv_post_send调用链

```
ibv_post_send → [ops] → rxe_post_send → post_one_send → execute_cmd_write_req
→ _execute_cmd_write → ioctl_write → execute_ioctl → [ioctl 边界] → 内核 → rxe_post_send(内核侧)
```

### 3.ibv_destroy_qp 调用链

```
ibv_destroy_qp → [ops] → rxe_destroy_qp → ibv_cmd_destroy_qp → execute_ioctl_fallback
→ _execute_ioctl_fallback → execute_ioctl → [ioctl 边界] → 内核 → rxe_modify_qp(内核侧)
```

### 查找方法：

在 libibverbs/verbs.c 中查找对应的函数，然后在 providers/rxe/rxe.c 中查找实现的 ops 函数，而后依次跳转。

```c
static const struct verbs_context_ops rxe_ctx_ops = {
	.query_device_ex = rxe_query_device,
	.query_port = rxe_query_port,
	.alloc_pd = rxe_alloc_pd,
	.dealloc_pd = rxe_dealloc_pd,
	.reg_mr = rxe_reg_mr,
	.dereg_mr = rxe_dereg_mr,
	.alloc_mw = rxe_alloc_mw,
	.dealloc_mw = rxe_dealloc_mw,
	.bind_mw = rxe_bind_mw,
	.create_cq = rxe_create_cq,
	.create_cq_ex = rxe_create_cq_ex,
	.poll_cq = rxe_poll_cq,
	.req_notify_cq = ibv_cmd_req_notify_cq,
	.resize_cq = rxe_resize_cq,
	.destroy_cq = rxe_destroy_cq,
	.create_srq = rxe_create_srq,
	.create_srq_ex = rxe_create_srq_ex,
	.modify_srq = rxe_modify_srq,
	.query_srq = rxe_query_srq,
	.destroy_srq = rxe_destroy_srq,
	.post_srq_recv = rxe_post_srq_recv,
	.create_qp = rxe_create_qp,
	.create_qp_ex = rxe_create_qp_ex,
	.query_qp = rxe_query_qp,
	.modify_qp = rxe_modify_qp,
	.destroy_qp = rxe_destroy_qp,
	.post_send = rxe_post_send,
	.post_recv = rxe_post_recv,
	.create_ah = rxe_create_ah,
	.destroy_ah = rxe_destroy_ah,
	.attach_mcast = ibv_cmd_attach_mcast,
	.detach_mcast = ibv_cmd_detach_mcast,
	.free_context = rxe_free_context,
	.advise_mr = ibv_cmd_advise_mr,
};
```

