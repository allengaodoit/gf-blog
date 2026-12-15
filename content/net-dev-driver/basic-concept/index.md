---
title: "基本概念"
description: "网络设备驱动开发的基本概念"
date: 2026-12-15
lastmod: 2026-12-15
draft: false
summary: "网络设备驱动开发的基本概念"
categories: ["网络设备驱动"]
tags: ["RDMA", "Linux", "epoll", "C"]
series: ["网络设备驱动"]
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
mermaid: true
---



协议栈：

```
1)           | tcp_v4_rcv() {                     ← TCP 收包总入口（IP 层把包交付给 TCP）
1) 0.223 us  |   tcp_do_parse_auth_options();      ← 解析 TCP 头部认证选项（每包固定开销）
1)           |   tcp_filter() {                    ← 包过滤入口（防火墙钩子，没规则也走一遍）
1)           |     sk_filter_trim_cap() {          ← 应用 socket 上的 BPF 过滤规则
1)           |       security_sock_rcv_skb() {     ← LSM 安全框架统一检查点
1) 0.165 us  |         apparmor_socket_sock_rcv_skb(); ← AppArmor 安全模块检查（Ubuntu 默认启用）
1) 0.683 us  |       }
1) 0.118 us  |       __rcu_read_lock();            ← RCU 读锁：保护读 socket 共享数据
1) 0.121 us  |       __rcu_read_unlock();          ← 退出读临界区（整个过滤器链耗时 1.4μs）
1) 1.431 us  |     }
1) 1.765 us  |   }                                 ← ★ 安全过滤共 1.8μs，最大单项开销
1) 0.116 us  |   tcp_v4_fill_cb();                 ← 把 TCP 头解析结果存入 skb 控制块（避免重复解析）
1) 0.118 us  |   _raw_spin_lock();                 ← ★ 拿 socket 自旋锁（串行化点：同连接无法多核并行）
1)           |   tcp_v4_do_rcv() {                 ← 按连接状态分发（这里是快路径）
1)           |     ipv4_dst_check() {              ← 校验路由缓存是否有效（软件查表）
1) 0.112 us  |       __rcu_read_lock();            ← 读路由表项加 RCU 读锁
1) 0.115 us  |       __rcu_read_unlock();
1) 0.532 us  |     }
1)           |     tcp_rcv_established() {          ← 连接已建立状态的主处理（TCP 快路径）
1)           |       tcp_mstamp_refresh() {         ← 刷新本连接的时间戳记录
1) 0.147 us  |         ktime_get();                 ← ★ 每包读一次内核时钟（RTT 测量依赖）
1) 0.374 us  |       }
1) 0.236 us  |       tcp_validate_incoming();       ← 安检：校验序列号在接收窗口内、丢弃异常包
1)           |       tcp_ack() {                    ← 处理 ACK：更新发送窗口、驱动拥塞控制
1) 0.202 us  |         tcp_replace_ts_recent();     ← 更新最近时间戳（RTT 计算/PAWS 防回绕）
1)           |         tcp_clean_rtx_queue() {      ← 清理重传队列：已被确认的包移出去（可靠传输核心）
1) 0.183 us  |           tcp_rack_advance();        ← RACK 丢包检测算法推进状态
1) 0.121 us  |           tcp_rate_skb_delivered();  ← 带宽速率采样（供 BBR 等拥塞算法用）
1) 0.106 us  |           tcp_ack_tstamp();          ← 记录 ACK 精确时间戳
1)           |           __kfree_skb() {            ← ★ 释放已确认旧包的内存（还回内存池）
1) 0.127 us  |             skb_release_head_state(); ← 第一步：先释放头部关联状态（路由项引用等）
```

