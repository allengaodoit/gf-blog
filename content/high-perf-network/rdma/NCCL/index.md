---
title: "[NCCL]双GPU拆解 NCCL 的传输路径"
description: "在 Kaggle 双 T4 虚拟机上用消融实验实测 NCCL 的回退链：禁 P2P 无感（本就走的 SHM），再禁 SHM 带宽暴跌 44%"
date: 2026-12-24
lastmod: 2026-12-24
draft: false
summary: "在 Kaggle 双 T4 虚拟机上用消融实验实测 NCCL 的回退链：禁 P2P 无感（本就走的 SHM），再禁 SHM 带宽暴跌 44%"
categories: ["高性能网络"]
tags: ["NCCL"]
series: ["rdma系列"]
series_order: 15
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

## 1. 实验环境

Kaggle 环境：

```
环境信息（Kaggle T4×2 实例）
─────────────────────────────
PyTorch   : 2.11.0+cu130
NCCL      : 2.28.3
GPU       : 2× Tesla T4 (15360MiB, PHB 互联, 同 NUMA)
Driver    : 580.178.04 / CUDA 13.0
拓扑       : PHB (穿越 PCIe Host Bridge), 无 NVLink
```

```
!nvidia-smi
```

```
{{< details "点击展开 基线测试原始数据" >}}

```c
Wed Dec 16 07:57:26 2026       
+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 580.178.04             Driver Version: 580.178.04     CUDA Version: 13.0     |
+-----------------------------------------+------------------------+----------------------+
| GPU  Name                 Persistence-M | Bus-Id          Disp.A | Volatile Uncorr. ECC |
| Fan  Temp   Perf          Pwr:Usage/Cap |           Memory-Usage | GPU-Util  Compute M. |
|                                         |                        |               MIG M. |
|=========================================+========================+======================|
|   0  Tesla T4                       Off |   00000000:00:04.0 Off |                    0 |
| N/A   53C    P8             10W /   70W |       0MiB /  15360MiB |      0%      Default |
|                                         |                        |                  N/A |
+-----------------------------------------+------------------------+----------------------+
|   1  Tesla T4                       Off |   00000000:00:05.0 Off |                    0 |
| N/A   52C    P8             10W /   70W |       0MiB /  15360MiB |      0%      Default |
|                                         |                        |                  N/A |
+-----------------------------------------+------------------------+----------------------+

+-----------------------------------------------------------------------------------------+
| Processes:                                                                              |
|  GPU   GI   CI              PID   Type   Process name                        GPU Memory |
|        ID   ID                                                               Usage      |
|=========================================================================================|
|  No running processes found                                                             |
+-----------------------------------------------------------------------------------------+
{{< /details >}}
```

```
!nvidia-smi topo -m
```

```
{{< details "点击展开 基线测试原始数据" >}}

GPU0	GPU1	CPU Affinity	NUMA Affinity	GPU NUMA ID
GPU0	 X 	PHB	0-3	0		N/A
GPU1	PHB	 X 	0-3	0		N/A

Legend:	
  X    = Self
  SYS  = Connection traversing PCIe as well as the SMP interconnect between NUMA nodes (e.g., QPI/UPI)
  NODE = Connection traversing PCIe as well as the interconnect between PCIe Host Bridges within a NUMA node
  PHB  = Connection traversing PCIe as well as a PCIe Host Bridge (typically the CPU)
  PXB  = Connection traversing multiple PCIe bridges (without traversing the PCIe Host Bridge)
  PIX  = Connection traversing at most a single PCIe bridge
  NV#  = Connection traversing a bonded set of # NVLinks
{{< /details >}}
```

```
!nvidia-smi -q -d CLOCK | grep -i "Link" 
```

```
{{< details "点击展开 基线测试原始数据" >}}
            Link Width
                Max                                    : 16x
                Current                                : 16x
--
            Link Width
                Max                                    : 16x
                Current                                : 16x
{{< /details >}}
```



### GPU拓扑和NCCL传输方式对比图：

![image-20261217151755375](assets/image-20261217151755375.png)



## 2. 编译 nccl-tests

```
!git clone https://github.com/NVIDIA/nccl-tests.git
!cd nccl-tests && make CUDA_HOME=/usr/local/cuda -j4
!ls nccl-tests/build/
```



## 3. 基线 AllReduce 实测

```
# 基线 AllReduce —— 8B 到 512M 扫描
!./nccl-tests/build/all_reduce_perf -b 8 -e 512M -f 2 -g 2 2>&1 | tee baseline.log
```

原始数据：

````
{{< details "点击展开 基线测试原始数据" >}}

```c
# nccl-tests version 2.22.0 (826b3e6) nccl-headers=22803 nccl-library=22803
# Collective test starting: all_reduce_perf
# nThread 1 nGpus 2 minBytes 8 maxBytes 536870912 step: 2(factor) warmup iters: 1 iters: 20 agg iters: 1 validation: 1 graph: 0 unalign: 0
#
# Using devices
#  Rank  0 Group  0 Pid   1385 on 223809fafd27 device  0 [0000:00:04] Tesla T4
#  Rank  1 Group  0 Pid   1385 on 223809fafd27 device  1 [0000:00:05] Tesla T4
#
#                                                              out-of-place                       in-place
#       size         count      type   redop    root     time   algbw   busbw  #wrong     time   algbw   busbw  #wrong
#        (B)    (elements)                               (us)  (GB/s)  (GB/s)             (us)  (GB/s)  (GB/s)        
           8             2     float     sum      -1    18.36    0.00    0.00       0    17.44    0.00    0.00       0
          16             4     float     sum      -1    19.29    0.00    0.00       0    17.48    0.00    0.00       0
          32             8     float     sum      -1    18.70    0.00    0.00       0    18.52    0.00    0.00       0
          64            16     float     sum      -1    18.54    0.00    0.00       0    18.28    0.00    0.00       0
         128            32     float     sum      -1    19.87    0.01    0.01       0    18.41    0.01    0.01       0
         256            64     float     sum      -1    19.35    0.01    0.01       0    18.37    0.01    0.01       0
         512           128     float     sum      -1    19.00    0.03    0.03       0    18.87    0.03    0.03       0
        1024           256     float     sum      -1    20.30    0.05    0.05       0    18.78    0.05    0.05       0
        2048           512     float     sum      -1    19.93    0.10    0.10       0    19.63    0.10    0.10       0
        4096          1024     float     sum      -1    21.93    0.19    0.19       0    22.20    0.18    0.18       0
        8192          2048     float     sum      -1    29.28    0.28    0.28       0    28.70    0.29    0.29       0
       16384          4096     float     sum      -1    33.47    0.49    0.49       0    32.58    0.50    0.50       0
       32768          8192     float     sum      -1    43.02    0.76    0.76       0    42.29    0.77    0.77       0
       65536         16384     float     sum      -1    61.59    1.06    1.06       0    62.24    1.05    1.05       0
      131072         32768     float     sum      -1    96.78    1.35    1.35       0    94.73    1.38    1.38       0
      262144         65536     float     sum      -1   127.48    2.06    2.06       0   126.63    2.07    2.07       0
      524288        131072     float     sum      -1   180.80    2.90    2.90       0   185.29    2.83    2.83       0
     1048576        262144     float     sum      -1   318.19    3.30    3.30       0   315.00    3.33    3.33       0
     2097152        524288     float     sum      -1   551.40    3.80    3.80       0   549.98    3.81    3.81       0
     4194304       1048576     float     sum      -1  1088.63    3.85    3.85       0  1092.00    3.84    3.84       0
     8388608       2097152     float     sum      -1  2115.05    3.97    3.97       0  2124.07    3.95    3.95       0
    16777216       4194304     float     sum      -1  4233.32    3.96    3.96       0  4250.13    3.95    3.95       0
    33554432       8388608     float     sum      -1  8458.12    3.97    3.97       0  8457.68    3.97    3.97       0
    67108864      16777216     float     sum      -1  16857.1    3.98    3.98       0  16896.5    3.97    3.97       0
   134217728      33554432     float     sum      -1  33668.8    3.99    3.99       0  33745.9    3.98    3.98       0
   268435456      67108864     float     sum      -1  67239.1    3.99    3.99       0  67468.2    3.98    3.98       0
   536870912     134217728     float     sum      -1   134429    3.99    3.99       0   134866    3.98    3.98       0
# Out of bounds values : 0 OK
# Avg bus bandwidth    : 1.78061 
#
# Collective test concluded: all_reduce_perf
```
{{< /details >}}
````

基线扫描(简化后的数据，原始数据含各种不同大小的消息)，out-of-place口径：

| 消息大小 | 耗时    | algbw         | busbw         |
| -------- | ------- | ------------- | ------------- |
| 8 B      | 18.4 μs | ~0            | ~0            |
| 1 MB     | 318 μs  | 3.30 GB/s     | 3.30 GB/s     |
| 512 MB   | 134 ms  | **3.99 GB/s** | **3.99 GB/s** |

### algbw（Algorithm Bandwidth）：

每个 rank 各有 S 字节参与 AllReduce，结果每个 rank 都拿到完整的 S 字节。

```
algbw = S / t
```

- S：单个GPU参与运算的数据量（字节数）
- t：集合通信耗时

### busbw（Bus Bandwidth）

```
busbw = algbw × 系数 = (S / t) × 系数
```

- Ring AllReduce 的系数是 2(N−1)/N。本实验 N=2，系数=1，所以两列恒等。8 卡时系数为 1.75，busbw 会明显大于 algbw。

**不同集合通信算法，底层实际搬运的总数据量不同**。比如 Ring AllReduce 中，每个 rank 要**发出** 2×(N−1)/N × S 字节（N 为卡数）。

将详细数据(带宽随消息大小的变化曲线，8B-512MB)

![baseline](assets/baseline.png)

1. **延迟地板**（8B~8KB）：~18μs 恒定耗时，集合通信固有开销（同步+kernel 启动），带宽≈0
2. **过渡爬坡**（8KB~2MB）：固定开销被逐渐摊薄，busbw 从 <1 爬到 3 GB/s
3. **饱和平台**（≥2MB）：稳定 3.99 GB/s

## 4. 其他对照实验

将禁止P2P和SHM禁止之后，做对照实验。

```
# 禁止 P2P
!NCCL_P2P_DISABLE=1 ./nccl-tests/build/all_reduce_perf -b 1M -e 512M -f 2 -g 2 2>&1 | tee nop2p.log

# 禁止 P2P 和 SHM
!NCCL_P2P_DISABLE=1 NCCL_SHM_DISABLE=1 ./nccl-tests/build/all_reduce_perf -b 1M -e 512M -f 2 -g 2 2>&1 | tee worst.log
```

正常模式，禁P2P模式，禁P2P和SHM模式的对比：

![path_compare](assets/path_compare.png)

| 配置       | 传输路径   | busbw        |
| ---------- | ---------- | ------------ |
| 默认       | SHM        | 3.99         |
| 禁 P2P     | SHM        | 3.99         |
| 禁 P2P+SHM | NET/Socket | 2.22（↓44%） |

1. 禁 P2P 无感，是因为P2P被虚拟化屏蔽，**SHM 本就是最高可达路径**；
   1. 在本次 Kaggle 双 T4 虚机上，SHM 路径实测饱和于 ~3.99 GB/s。（PCIe 理论 12 GB/s【16GBps扣除协议开销后的实用参数】的 1/3，差距来自绕行 CPU 内存的双拷贝 + 虚拟化开销，非硬件极限）；
2. 禁 SHM 后 NET/Socket 兜底跌 44%，代价是协议栈处理与本机回环的多次拷贝。



## 日志：

```
!NCCL_DEBUG=INFO NCCL_DEBUG_SUBSYS=INIT,TOPO \
  ./nccl-tests/build/all_reduce_perf -b 8M -e 8M -f 1 -g 2 2> init.log
!grep -iE "channel|via|ring|tree|topo|link" init.log | head -60
```

````
{{< details "点击展开 日志" >}}

```c
# nccl-tests version 2.22.0 (826b3e6) nccl-headers=22803 nccl-library=22803
# Collective test starting: all_reduce_perf
# nThread 1 nGpus 2 minBytes 8388608 maxBytes 8388608 step: 1048576(bytes) warmup iters: 1 iters: 20 agg iters: 1 validation: 1 graph: 0 unalign: 0
#
# Using devices
#  Rank  0 Group  0 Pid   1469 on 223809fafd27 device  0 [0000:00:04] Tesla T4
#  Rank  1 Group  0 Pid   1469 on 223809fafd27 device  1 [0000:00:05] Tesla T4
223809fafd27:1469:1469 [0] NCCL INFO cudaDriverVersion 13000
223809fafd27:1469:1469 [0] NCCL INFO NCCL version 2.28.3+cuda13.0
223809fafd27:1469:1474 [0] NCCL INFO NET/Plugin: Could not find: libnccl-net.so
223809fafd27:1469:1474 [0] NCCL INFO NET/IB : No device found.
223809fafd27:1469:1474 [0] NCCL INFO NET/IB : Using [RO]; OOB eth0:172.19.2.2<0>
223809fafd27:1469:1474 [0] NCCL INFO Failed to initialize NET plugin IB
223809fafd27:1469:1474 [0] NCCL INFO NET/Socket : Using [0]eth0:172.19.2.2<0>
223809fafd27:1469:1474 [0] NCCL INFO Initialized NET plugin Socket
223809fafd27:1469:1474 [0] NCCL INFO Assigned NET plugin Socket to comm
223809fafd27:1469:1474 [0] NCCL INFO Using network Socket
223809fafd27:1469:1475 [1] NCCL INFO Initialized NET plugin Socket
223809fafd27:1469:1475 [1] NCCL INFO Assigned NET plugin Socket to comm
223809fafd27:1469:1475 [1] NCCL INFO Using network Socket
223809fafd27:1469:1475 [1] NCCL INFO ncclCommInitRankConfig comm 0x5a7b19c6a1a0 rank 1 nranks 2 cudaDev 1 nvmlDev 1 busId 50 commId 0x8e246eff0e030410 - Init START
223809fafd27:1469:1474 [0] NCCL INFO ncclCommInitRankConfig comm 0x5a7b19b60140 rank 0 nranks 2 cudaDev 0 nvmlDev 0 busId 40 commId 0x8e246eff0e030410 - Init START
223809fafd27:1469:1475 [1] NCCL INFO RAS client listening socket at ::1<28028>
223809fafd27:1469:1475 [1] NCCL INFO ncclTopoGetCpuAffinity: Affinity for GPU 1 is 0-3. (GPU affinity = 0-3 ; CPU affinity = 0-3).
223809fafd27:1469:1474 [0] NCCL INFO ncclTopoGetCpuAffinity: Affinity for GPU 0 is 0-3. (GPU affinity = 0-3 ; CPU affinity = 0-3).
223809fafd27:1469:1474 [0] NCCL INFO comm 0x5a7b19b60140 rank 0 nRanks 2 nNodes 1 localRanks 2 localRank 0 MNNVL 0
223809fafd27:1469:1475 [1] NCCL INFO comm 0x5a7b19c6a1a0 rank 1 nRanks 2 nNodes 1 localRanks 2 localRank 1 MNNVL 0
223809fafd27:1469:1474 [0] NCCL INFO Channel 00/02 : 0 1
223809fafd27:1469:1474 [0] NCCL INFO Channel 01/02 : 0 1
223809fafd27:1469:1475 [1] NCCL INFO Trees [0] -1/-1/-1->1->0 [1] -1/-1/-1->1->0
223809fafd27:1469:1474 [0] NCCL INFO Trees [0] 1/-1/-1->0->-1 [1] 1/-1/-1->0->-1
223809fafd27:1469:1474 [0] NCCL INFO P2P Chunksize set to 131072
223809fafd27:1469:1475 [1] NCCL INFO P2P Chunksize set to 131072
223809fafd27:1469:1474 [0] NCCL INFO PROFILER/Plugin: Could not find: libnccl-profiler.so
223809fafd27:1469:1474 [0] NCCL INFO Check P2P Type isAllDirectP2p 0 directMode 1
223809fafd27:1469:1475 [1] NCCL INFO PROFILER/Plugin: Could not find: libnccl-profiler.so
223809fafd27:1469:1477 [0] NCCL INFO [Proxy Service] Device 0 CPU core 3
223809fafd27:1469:1478 [0] NCCL INFO [Proxy Service] Device 1 CPU core 1
223809fafd27:1469:1480 [0] NCCL INFO [Proxy Service UDS] Device 1 CPU core 0
223809fafd27:1469:1479 [0] NCCL INFO [Proxy Service UDS] Device 0 CPU core 2
223809fafd27:1469:1474 [0] NCCL INFO TUNER/Plugin: Could not find: libnccl-tuner.so. Using internal tuner plugin.
223809fafd27:1469:1474 [0] NCCL INFO threadThresholds 8/8/64 | 16/8/64 | 512 | 512
223809fafd27:1469:1474 [0] NCCL INFO 2 coll channels, 2 collnet channels, 0 nvls channels, 2 p2p channels, 2 p2p channels per peer
223809fafd27:1469:1475 [1] NCCL INFO threadThresholds 8/8/64 | 16/8/64 | 512 | 512
223809fafd27:1469:1475 [1] NCCL INFO 2 coll channels, 2 collnet channels, 0 nvls channels, 2 p2p channels, 2 p2p channels per peer
223809fafd27:1469:1474 [0] NCCL INFO CC Off, workFifoBytes 1048576
223809fafd27:1469:1474 [0] NCCL INFO ncclCommInitRankConfig comm 0x5a7b19b60140 rank 0 nranks 2 cudaDev 0 nvmlDev 0 busId 40 commId 0x8e246eff0e030410 - Init COMPLETE
223809fafd27:1469:1474 [0] NCCL INFO Init timings - ncclCommInitRankConfig: rank 0 nranks 2 total 0.38 (kernels 0.32, alloc 0.04, bootstrap 0.00, allgathers 0.00, topo 0.01, graphs 0.00, connections 0.00, rest 0.00)
223809fafd27:1469:1475 [1] NCCL INFO ncclCommInitRankConfig comm 0x5a7b19c6a1a0 rank 1 nranks 2 cudaDev 1 nvmlDev 1 busId 50 commId 0x8e246eff0e030410 - Init COMPLETE
223809fafd27:1469:1475 [1] NCCL INFO Init timings - ncclCommInitRankConfig: rank 1 nranks 2 total 0.38 (kernels 0.32, alloc 0.04, bootstrap 0.00, allgathers 0.00, topo 0.01, graphs 0.00, connections 0.00, rest 0.00)
#
#                                                              out-of-place                       in-place
#       size         count      type   redop    root     time   algbw   busbw  #wrong     time   algbw   busbw  #wrong
#        (B)    (elements)                               (us)  (GB/s)  (GB/s)             (us)  (GB/s)  (GB/s)        
     8388608       2097152     float     sum      -1223809fafd27:1469:1481 [1] NCCL INFO Channel 00 : 1[1] -> 0[0] via SHM/direct/direct
223809fafd27:1469:1482 [0] NCCL INFO Channel 00 : 0[0] -> 1[1] via SHM/direct/direct
223809fafd27:1469:1481 [1] NCCL INFO Channel 01 : 1[1] -> 0[0] via SHM/direct/direct
223809fafd27:1469:1482 [0] NCCL INFO Channel 01 : 0[0] -> 1[1] via SHM/direct/direct
223809fafd27:1469:1481 [1] NCCL INFO Connected all rings, use ring PXN 0 GDR 1
223809fafd27:1469:1482 [0] NCCL INFO Connected all rings, use ring PXN 0 GDR 1
  2149.76    3.90    3.90       0  2151.67    3.90    3.90       0
223809fafd27:1469:1469 [0] NCCL INFO comm 0x5a7b19b60140 rank 0 nranks 2 cudaDev 0 busId 40 - Destroy COMPLETE
223809fafd27:1469:1469 [1] NCCL INFO comm 0x5a7b19c6a1a0 rank 1 nranks 2 cudaDev 1 busId 50 - Destroy COMPLETE
# Out of bounds values : 0 OK
# Avg bus bandwidth    : 3.90039 
#
# Collective test concluded: all_reduce_perf
#
```
{{< /details >}}
````

```
NET/Plugin: Could not find: libnccl-net.so        ← 没有自定义网络插件
NET/IB    : No device found.                      ← 没有 InfiniBand 网卡
Failed to initialize NET plugin IB                ← RDMA 路线宣告失败
NET/Socket : Using [0]eth0:172.19.2.2<0>          ← 只好退到最朴素的 Socket 网络
Initialized NET plugin Socket                     ← 兜底成功
```

NCCL 启动时按“从高到低”的顺序探测网络插件——先找自定义插件（没有）→ 再试 InfiniBand/RDMA（没有设备）→ 最后落到 Socket（普通以太网 TCP）。这是  **跨机器**  时的兜底通信方式。



```
Check P2P Type isAllDirectP2p 0 directMode 1
```

NCCL 检查两块 GPU 之间能否直接 P2P，结论是不能**（机器内，跨GPU）**。



```
Channel 00 : 0[0] -> 1[1] via SHM/direct/direct
Channel 01 : 0[0] -> 1[1] via SHM/direct/direct
```

数据真正开始传输时，NCCL 打印每条 Channel 的实际路径，走的是SHM。



```
Connected all rings, use ring PXN 0 GDR 1
```

`PXN 0 GDR 1` 是**能力标志**而非实际路径：GDR=1 表示该 communicator 具备 GPU Direct RDMA 能力（仅在跨机 + RDMA 网卡场景才生效），PXN=0 表示跨机 PXN 未启用。本机既没有 IB 网卡、数据也走 SHM，GDR 根本不参与——本次传输的真实路径以 `via SHM` 为准。
