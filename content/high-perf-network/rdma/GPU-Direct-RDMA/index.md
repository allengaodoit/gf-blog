---
title: "GPU Direct RDMA"
description: "介绍 GPU Direct RDMA"
date: 2026-12-15
lastmod: 2026-12-15
draft: false
summary: "介绍 GPU Direct RDMA"
categories: ["高性能网络"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["rdma系列"]
series_order: 14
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



![image-20261213105053636](assets/image-20261213105053636.png)



| 英文术语                 | 中文           | 一句话解释                                       |
| ------------------------ | -------------- | ------------------------------------------------ |
| DtoH / HtoD              | 显存↔内存拷贝  | cudaMemcpy 的两个方向                            |
| GPUDirect RDMA           | —              | 网卡 DMA 直读/直写 GPU 显存，绕过 CPU            |
| HCA                      | 主机通道适配器 | RDMA 网卡的正式名称，真正的搬运工                |
| kernel bypass            | 内核旁路       | 数据绕过内核协议栈（RDMA/DPDK 共同思想）         |
| zero-copy                | 零拷贝         | 数据不经过任何 CPU 侧缓冲                        |
| NCCL                     | —              | NVIDIA 集合通信库，拓扑感知自动选路              |
| collective communication | 集合通信       | AllReduce 等多 GPU 协同原语                      |
| scatter-reduce           | 分散归约       | Ring AllReduce 第一阶段（N−1 步）                |
| all-gather               | 全收集         | Ring AllReduce 第二阶段（N−1 步）                |
| Ring / Tree algorithm    | 环/树算法      | 大消息用 Ring（带宽优），小消息用 Tree（延迟优） |
| topology-aware           | 拓扑感知       | NCCL 按 NVLink>PCIe>网络 自动选最优路径          |

## 1.路径对比：

### (1) 传统路径：

#### Step 0：准备工作

- 应用（如 NCCL）调用 `cudaMemcpy` 前，先在 CPU 内存里 malloc 一块中转缓冲
- 这块内存和 GPU 显存分属两个地址空间，互相不能直接访问

#### Step 1：拷贝① —— GPU 显存 → CPU 内存（DtoH）

- 调用 `cudaMemcpy(dst_host, src_gpu, size, cudaMemcpyDeviceToHost)`
- GPU 的 DMA 引擎把数据从显存搬到主机内存
- **代价**：<span style="color: #D32F2F;">占用 PCIe 带宽一次</span>

#### Step 2：拷贝② —— 应用缓冲 → 内核 socket 缓冲

- 应用调用 `send()`，触发**系统调用**（用户态 → 内核态切换）
- 内核把数据从用户缓冲拷贝到内核 socket 发送缓冲
- **代价**：<span style="color: #D32F2F;">一次上下文切换 + 一次 CPU 拷贝</span>
- 部分场景可被零拷贝 send 优化，但 socket API 下通常仍有这次拷贝

#### Step 3：协议栈封装

- 内核 TCP/IP 栈：计算校验和（或标记 checksum offload）、填 TCP 头、IP 头、以太网帧头
- **代价**：CPU 周期；MB 级数据要切分成多个 MSS 大小的段，每段都要处理

#### Step 4：拷贝③ —— 内核缓冲 → 网卡

- 网卡驱动把 skb(socket buffer) 数据通过 DMA 写到网卡缓冲区
- **代价**：<span style="color: #D32F2F;">占用 PCIe 带宽一次，这是第三次搬移数据</span>

#### Step 5：发送中断/完成通知

- 网卡发完后可能触发中断通知 CPU



### (2) GPUDirect RDMA 路径

1. **内存注册**：应用把 GPU 显存 buffer 通过 `ibv_reg_mr` 注册为 RDMA 内存区域（MR）
   - 驱动做 **pin**：把 GPU 显存的物理页固定住，不许换出
   - 建立 **虚拟地址 → IOVA（IO 虚拟地址）映射表**，网卡拿到 Mkey 后可硬件查表
2. **GPUDirect 驱动协作**：NVIDIA 驱动向网卡驱动暴露显存物理页，网卡才能直接 DMA 访问显存
3. **QP 建立**：两端建好 Queue Pair，交换 QPN/QKey/VA/L_RKey

#### 发送方向（机器 A）

**Step 0：准备阶段（离线，只做一次）**

- 注册 GPU 显存 MR、建立 QP、交换双方元信息

**Step 1：CPU 下发 Work Queue Entry（WQE）**

- 应用构造一个 RDMA **WRITE** 请求：`把本地 VA=x 长度 1MB 的数据，写到对端 VA=y`
- 通过 doorbell 寄存器通知网卡
- **此后 CPU 的活干完了，直接退出**

**Step 2：网卡 DMA 直读 GPU 显存 —— 唯一的一次拷贝**

- 网卡硬件查 MR 映射表，通过 PCIe 直接从 GPU 显存读数据
- **不过 CPU 内存**：没有任何 memcpy，不占用 CPU 内存带宽
- 数据到达网卡缓冲区后直接组帧（RDMA 硬件完成封装，无协议栈软件处理）

**Step 3：网络传输**

- 走 RC（Reliable Connection）服务类型
- ( **RoCE**) 依赖无损网络：**PFC 防止丢包 + ECN/DCQCN 治理拥塞**
- 硬件层面完成可靠传输（重传、排序），CPU 不参与

#### 接收方向（机器 B）

**Step 1：网卡 DMA 直写对端 GPU 显存**

- 对端网卡收到后，同样查本地 MR 表，**直接 DMA 写入对端 GPU 显存**
- 对端 CPU 全程不知道这件事（真正意义的“远程直接内存访问”）

**Step 2：完成通知（WRITE流程无该项）**

- 网卡写入完成 CQE 到 CQ（完成队列）
- 应用要么轮询 CQ，要么收到一个轻量通知——注意 CPU 只是**得知**数据到了，**数据本身没经过它**



### (3) 传统路径 vs GPUDirect RDMA 路径对比

#### 一、数据搬运与 PCIe

| 对比项                                                  | 传统路径                                                     | GPUDirect RDMA                                               |
| :------------------------------------------------------ | :----------------------------------------------------------- | :----------------------------------------------------------- |
| <span style="color: #D32F2F;">数据搬移（单方向）</span> | <span style="color: #D32F2F;">3 次：显存→内存（DMA）、应用→内核（CPU 拷贝）、内核→网卡（DMA）</span> | <span style="color: #D32F2F;">1 次：网卡 DMA 直读显存</span> |
| 数据搬移（往返）                                        | 6 次                                                         | 2 次                                                         |
| PCIe 事务（单方向）                                     | 2 次（GPU→内存 + 内存→网卡）                                 | 1 次（GPU→网卡直达）                                         |
| PCIe 事务（往返）                                       | 4 次                                                         | 2 次                                                         |
| PCIe 路径                                               | 两次 DMA 都必须经 CPU root complex                           | 同 root complex / PCIe switch 下直达，不跨 CPU               |

#### 二、性能表现（同口径对比）

| 对比项                                                       | 传统路径                                                     | GPUDirect RDMA                                               |
| :----------------------------------------------------------- | :----------------------------------------------------------- | :----------------------------------------------------------- |
| <span style="color: #D32F2F;">小消息 RTT（ping-pong）</span> | <span style="color: #D32F2F;">~25–50μs（含两次 cudaMemcpy）</span> | <span style="color: #D32F2F;">~2–5μs（IB ~1.5–2.5μs，RoCE ~2–4μs）</span> |
| 大消息有效带宽（200G 网卡）                                  | ~5–15GB/s，瓶颈在主机侧                                      | ~22–24GB/s（线速 90–95%）                                    |
| 达到线速所需资源                                             | 多核 + 多连接 + RSS 调优                                     | 单 QP 即可，CPU 占用可忽略                                   |

#### 三、CPU 与内存开销

| 对比项       | 传统路径                                                   | GPUDirect RDMA                               |
| :----------- | :--------------------------------------------------------- | :------------------------------------------- |
| CPU 开销     | 系统调用、上下文切换、协议栈、中断/NAPI，两端 CPU 都被拖住 | 仅下发 WQE；数据面无中断（完成通知可选轮询） |
| 内存带宽消耗 | 数据多次进出内存总线，DDR 带宽被大量占用                   | 不经过内存，零消耗                           |
| 封装/解封装  | 内核 TCP/IP 软件协议栈                                     | 网卡硬件组帧 + 硬件可靠传输                  |

#### 四、使用条件与实际价值

| 对比项         | 传统路径                                | GPUDirect RDMA                                               |
| :------------- | :-------------------------------------- | :----------------------------------------------------------- |
| 前置条件       | 无特殊要求（任意 GPU + 普通网卡）       | GPU/网卡同 root 或 PCIe switch；ACS 配置正确；nv_peer_mem / dma-buf 驱动；应用显式注册 MR |
| 对 NCCL 的意义 | 梯度同步绕道 CPU 内存，通信挤占训练 CPU | allreduce 每一跳显存→显存直达，通信与计算可重叠              |



## 2.GPU直接访问实验：

最好的情况是有GPU+RDMA网卡，但我只有一台带GPU的笔记本电脑，因此用另一个实验来学习下GPU直接访问。

### (1) CUDA P2P / 零拷贝 vs 中转拷贝

```
实验设计（单卡）：
路径 A（中转）：显存 → CPU 内存 → 显存        （传统路径的等价物）
路径 B（直访）：显存 → 显存                   （GDR 的等价物，zero-copy）
```

| 实验                            | 工具                                 | 验证的原理                                    |
| ------------------------------- | ------------------------------------ | --------------------------------------------- |
| pinned vs pageable 内存拷贝带宽 | 自写 CUDA 代码，对比带宽差           | **锁页内存是 DMA 前提**（GDR 注册 MR 的本质） |
| `cudaMemcpy` vs 零拷贝访问      | Unified Memory / `cudaMallocManaged` | **绕过拷贝 = 绕过中转**                       |
| 拷贝时 CPU 占用对比             | 任务管理器 + nsys                    | **数据面 CPU 开销对比**                       |

#### 实验代码：

```c
{{< details "点击展开 RDMA epoll 客户端完整代码" >}}
```c
#include <cstdio>
#include <cuda_runtime.h>

#define NBYTES (256 * 1024 * 1024)  // 256 MB，足够大，误差可忽略
#define REPEAT 3

float bench(bool pinned, bool host2dev) {
    void *h, *d;
    if (pinned) cudaMallocHost(&h, NBYTES);
    else        h = malloc(NBYTES);
    cudaMalloc(&d, NBYTES);

    cudaMemcpyKind kind = host2dev ? cudaMemcpyHostToDevice : cudaMemcpyDeviceToHost;

    cudaEvent_t t0, t1;
    cudaEventCreate(&t0);
    cudaEventCreate(&t1);

    cudaMemcpy(d, h, NBYTES, kind);   // 预热一次，排除首次开销

    cudaEventRecord(t0);
    for (int i = 0; i < REPEAT; i++)
        cudaMemcpy(d, h, NBYTES, kind);
    cudaEventRecord(t1);
    cudaEventSynchronize(t1);          // 关键：等 GPU 真正做完

    float ms;
    cudaEventElapsedTime(&ms, t0, t1);

    cudaEventDestroy(t0); cudaEventDestroy(t1);
    cudaFree(d);
    if (pinned) cudaFreeHost(h); else free(h);

    // 总字节 = REPEAT 次 × NBYTES；除以换算成秒的时间
    return (float)NBYTES * REPEAT / (ms * 1e6f);  // GB/s
}

int main() {
    bool host2dev = true;
    for (int i = 0; i < 3; i++) {
        // 各方向都测，这里展示 H2D；D2H 把第二参改 false
        printf("pageable: %.2f GB/s | pinned: %.2f GB/s\n",
               bench(false, host2dev), bench(true, host2dev));
    }
    return 0;
}
{{< /details >}}
```

#### 实验结果：

![image-20261214184206827](assets/image-20261214184206827.png)

这是测试的 host2dev的时间对比，可以看到 pinned的速度约为pageable的2.1倍。

pageable慢的原因：

```
1. CPU 先把 pageable 内存拷进一个驱动维护的 pinned 暂存区（受限于 memcpy 带宽，~10 GB/s）
2. DMA 引擎再从暂存区搬到 GPU
```



### (2) 不同内存大小的拷贝实验：

#### 实验代码：

```
{{< details "点击展开 RDMA epoll 客户端完整代码" >}}
```c
#include <cstdio>
#include <cuda_runtime.h>
#include <cstdlib>
#include <cstring>
#include <windows.h>

#define CHECK(x) do { cudaError_t e = (x); if (e != cudaSuccess) { \
    printf("CUDA ERROR %s:%d -> %s\n", __FILE__, __LINE__, cudaGetErrorString(e)); exit(1);} } while(0)

double qpc_ms() {
    static LARGE_INTEGER freq = {};
    if (!freq.QuadPart) QueryPerformanceFrequency(&freq);
    LARGE_INTEGER t; QueryPerformanceCounter(&t);
    return (double)t.QuadPart * 1000.0 / freq.QuadPart;
}

float bench_h2d(size_t nbytes, bool pinned, int total_ms_target) {
    void *h, *d;
    if (pinned) CHECK(cudaMallocHost(&h, nbytes)); else h = malloc(nbytes);
    CHECK(cudaMalloc(&d, nbytes));
    memset(h, 0xAB, nbytes);

    cudaMemcpyKind kind = cudaMemcpyHostToDevice;

    // 预热
    CHECK(cudaMemcpy(d, h, nbytes, kind));
    CHECK(cudaDeviceSynchronize());

    // 试跑 3 次估单次耗时，自动定重复次数
    double t0 = qpc_ms();
    for (int i = 0; i < 3; i++) CHECK(cudaMemcpy(d, h, nbytes, kind));
    CHECK(cudaDeviceSynchronize());
    double est = (qpc_ms() - t0) / 3.0;
    if (est < 0.001) est = 0.001;

    int reps = (int)(total_ms_target / est);
    if (reps < 1) reps = 1;
    if (reps > 100000) reps = 100000;

    // 正式计时
    t0 = qpc_ms();
    for (int i = 0; i < reps; i++) CHECK(cudaMemcpy(d, h, nbytes, kind));
    CHECK(cudaDeviceSynchronize());
    double ms = qpc_ms() - t0;

    float gbps = (float)((double)nbytes * reps / (ms * 1e6));

    cudaFree(d);
    if (pinned) cudaFreeHost(h); else free(h);
    return gbps;
}

int main() {
    size_t sizes[] = {
        1ull << 10, 4ull << 10, 16ull << 10, 64ull << 10, 256ull << 10,
        1ull << 20, 4ull << 20, 8ull << 20, 16ull << 20, 64ull << 20, 256ull << 20
    };
    const int NSIZES = sizeof(sizes) / sizeof(sizes[0]);

    printf("size_bytes,   size,   H2D_pageable(GB/s), H2D_pinned(GB/s)\n");

    for (int i = 0; i < NSIZES; i++) {
        size_t nb = sizes[i];
        int target = (nb <= (1 << 20)) ? 100 : 300;   // 小拷贝多积累样本

        float pg = bench_h2d(nb, false, target);
        float pi = bench_h2d(nb, true,  target);

        char hr[32];
        if      (nb >= (1 << 20)) sprintf(hr, "%.0fMB", (double)nb / (1 << 20));
        else if (nb >= (1 << 10)) sprintf(hr, "%.0fKB", (double)nb / (1 << 10));
        else                      sprintf(hr, "%zuB", nb);

        printf("%zu,          %s,     %.3f GB/s,   %.3f GB/s\n", nb, hr, pg, pi);
        fflush(stdout);
    }
    return 0;
}

{{< /details >}}
```

#### 实验结果：

![image-20261214185628903](assets/image-20261214185628903.png)

![image-20261215162332242](assets/image-20261215162332242.png)

#### 结果分析：

| 阶段         | 范围      | 特征                     | 主导因素                                                     |
| ------------ | --------- | ------------------------ | ------------------------------------------------------------ |
| **延迟主导** | ≤64KB     | 带宽极低且与内存类型无关 | 每次 cudaMemcpy 的**固定开销**（~几 µs：驱动调用、命令提交、PCIe TLP 协议） |
| **过渡区**   | 256KB–4MB | 两条曲线开始分离         | 固定开销被摊薄，传输本身开始主导                             |
| **带宽主导** | ≥16MB     | 稳定到各自平台值         | 内存访问路径的真实带宽上限                                   |

pageable的方式在1MB和4MB时出现了一个鼓包，也就是大于最终256MB时的稳定速率。这和CPU 的三级缓存有关。

pageable H2D的实际路径：

```
pageable 内存 --① CPU memcpy--> 驱动 staging buffer --② DMA--> GPU
                (这块是 pinned)
```

第①段 CPU 拷贝的吞吐**不是常数**，取决于数据流经的层级：

| 数据规模  | CPU memcpy 路径                              | 速度                                 |
| --------- | -------------------------------------------- | ------------------------------------ |
| ~KB 级    | 源和目的全在 L1/L2                           | 极快（数十 GB/s），但被固定延迟掩盖  |
| **1–4MB** | 源在 LLC 内，staging buffer 也常驻 LLC       | **缓存带宽拷贝，可达 11GB/s** ← 鼓包 |
| ≥16MB     | 源从 DRAM 流式读，staging 写穿 LLC 直落 DRAM | 跌回 DRAM 带宽 ~10 GB/s              |

**驱动内部的 staging buffer 是常驻 pinned 的固定区域，会被反复读写，热度很高，基本驻留在 LLC 里**。当你的源数据（1–4MB）也能塞进 LLC时，CPU 拷贝段跑出了超过 DRAM 的速度。

到 16MB 时源数据总量超过 LLC，每次迭代都从 DRAM 冷读，写 staging 也要竞争 LLC 空间 → CPU 段跌回 ~10 GB/s → 整体被拖到平台值。

查看L3缓存的大小：

![image-20261215161505995](assets/image-20261215161505995.png)



## 3.RDMA和GPU Direct RDMA：

```
传统 TCP 路径：
  网卡 --DMA--> 主机内存内核缓冲区 --CPU copy--> 用户缓冲区     ← CPU 参与拷贝

RDMA 路径（写主机内存）：
  网卡 --DMA--> 用户缓冲区（主机 DRAM）                        ← 绕过的是 CPU/内核拷贝
                                    数据仍然落在主机内存里！

GPUDirect RDMA 路径（写显存）：
  网卡 --DMA--> 显存                                          ← 这才绕过了主机 DRAM 本体
```

注意RDMA和 GPU Direct RDMA之间的区别：

| 维度            | 普通 RDMA                               | GPUDirect RDMA                                               |
| --------------- | --------------------------------------- | ------------------------------------------------------------ |
| 数据落点        | 主机 DRAM                               | **显存**                                                     |
| 到 GPU 的总路径 | 网络 + PCIe × 2（两跳）                 | 网络 + PCIe × 1（一跳）                                      |
| pin的是什么内存 | host DRAM 物理页（禁止内核换出）        | **GPU 页表映射**（禁止 CUDA 回收/迁移这段显存）              |
| CPU 参与        | 零拷贝但数据要中转                      | 完全零拷贝零中转                                             |
| 典型用途        | 通用低延迟通信、存储（NVMe-oF）、数据库 | **GPU 集群分布式训练**（NCCL 底层就是它）、GPU 存储（GPU 侧数据直接收发） |
| 框架支持        | DPDK、SPDK、Kernel bypass 应用          | NCCL、TensorFlow/PyTorch 分布式、Mellanox ONES               |
| 使用门槛        | verbs 编程                              | verbs + CUDA 生态 + 硬件兼容性检查                           |
