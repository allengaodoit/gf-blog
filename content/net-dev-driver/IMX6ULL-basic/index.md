---
title: "IMX6ULL 的基本使用"
description: "网络设备驱动开发的基本概念"
date: 2026-12-24
lastmod: 2026-12-24
draft: false
summary: "网络设备驱动开发的基本概念——系统烧写与启动验证"
categories: ["网络设备驱动"]
tags: ["驱动", "Linux", "IMX6ULL", "MfgTool"]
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

![image-20261224002849173](assets/image-20261224002849173.png)

# IMX6ULL 的基本使用

## 1 MfgTool 烧写工具

### 1.1 功能简介

采用 MfgTool 向开发板烧写完整系统，包含四个部分：

- `uboot.imx`（Bootloader）
- `zImage`（Linux 内核）
- `dtb`（设备树）
- `rootfs`（根文件系统）

### 1.2 基本原理

烧写分为两步：

```mermaid
flowchart LR
    A[Boot ROM 通过 USB 下载迷你系统到 DDR] --> B[DDR 中的迷你 Linux 运行烧写脚本] --> C[将 files 中的镜像写入 EMMC]
```

1. **第一步（引导）**：Boot ROM 通过 USB OTG 将 `firmware` 目录中的
   迷你 Linux 系统（uboot.imx + zImage + dtb + 临时 initramfs）下载到
   DDR 中运行，此阶段不触碰 EMMC；
2. **第二步（烧写）**：由 DDR 中运行的迷你 Linux 执行烧写脚本，对 EMMC
   分区并写入最终镜像。

两个目录的分工：

| 目录       | 内容                           | 角色                                  |
| ---------- | ------------------------------ | ------------------------------------- |
| `firmware` | uboot.imx、zImage、dtb         | 第一步的"临时引导系统"，仅在 DDR 运行 |
| `files`    | uboot.imx、zImage、dtb、rootfs | 第二步真正写入 EMMC 的最终镜像        |

*注意：两个目录中的同名文件角色不同——firmware 中的是"临时工"，files 中的才是"正式工"。若只更新了 files 中的镜像，临时引导系统仍使用 firmware 里的旧内核，排查烧写问题时应检查两边是否配套。*

### 1.3 相关配置文件

- **`.vbs` 脚本**：芯片厂商提供的烧写入口脚本，负责启动 mfgtool2.exe
  并传递板型参数：

```vbscript
Set wshShell = CreateObject("WScript.shell")
wshShell.run "mfgtool2.exe -c ""linux"" -l ""eMMC"" -s ""board=sabresd"" -s ""mmc=1"" -s ""6uluboot=14x14evk"" -s ""6uldtb=14x14-evk"""
Set wshShell = Nothing
```

**`ucl2.xml`**：负责在 `files` 和 `firmware` 目录中挑选与当前
profile 匹配的文件，并按阶段组织烧写命令。

## 2 烧写结果验证

### 2.1 烧写完成

![image-20261224014818442](assets/image-20261224014818442.png)

![image-20261224014720699](assets/image-20261224014720699.png)

烧写日志末尾大量的 `./usr/lib/...` 文件列表即 tar 解包 rootfs 的过程，
是整个烧写中最耗时的环节。

### 2.2 启动验证

![image-20261224015911912](assets/image-20261224015911912.png)

## 3 开发板环境信息

```
[环境确认] 2026-12-24
- 内核版本: 4.1.15-2.0.0+gb63f3f5 (NXP 官方 BSP 树)
- MAC 驱动: fec（ethtool -i 确认）
- PHY 芯片: SR8201F（100M，RMII 接口）
- 网卡: eth0/eth1，初始状态 DOWN，MAC 为随机地址
```

> 说明：`random: nonblocking pool is initialized` 为内核 info 级日志，
> 表示非阻塞熵池就绪，属正常现象，非报错。

