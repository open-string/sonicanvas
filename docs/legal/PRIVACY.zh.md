<!-- 待维护者确认（见 PR 说明）：发布主体与隐私联系邮箱。确定前本文指向 GitHub 仓库。 -->
# 隐私政策

[English](PRIVACY.md) · [使用条款](TERMS.zh.md)

Sonicanvas 完全在你的电脑上运行：没有账户，不收集使用数据，也不通过互联网发送任何内容。你的音频不会离开你的电脑。

## 留在你电脑上的数据

| 数据 | 位置 |
| --- | --- |
| 设置、配置方案和画布布局，包括你路由的应用名和设备名 | macOS：`~/Library/Application Support/sonicanvas`<br>Windows：`%LOCALAPPDATA%\Sonicanvas` |
| 你录制的音频（WAV 文件） | 上述数据目录中的 `recordings` 文件夹，或你指定的文件 |
| 日志和近期事件，其中包含应用名和设备名 | 上述数据目录 |
| 语言、主题等界面偏好 | 应用内置网页视图的本地存储 |

音频本身只在内存中处理，只有录制时才写入磁盘。分离器节点在本机运行模型。macOS 虚拟声卡驱动只在内存中在应用之间传递音频，不保存任何内容。

以上数据都不会发送给 Sonicanvas 的贡献者或任何其他人。

## 权限

- **麦克风**：采集麦克风和声卡的音频。
- **屏幕与系统音频录制**（macOS）：采集单个应用的音频。macOS 把系统音频采集和屏幕录制放在同一个设置项里；Sonicanvas 只采集音频，从不录制屏幕。
- **管理员授权**（macOS）：一次性，用于把虚拟声卡驱动安装到 `/Library/Audio/Plug-Ins/HAL`。

你可以随时在系统设置中撤销这些权限。

## 本机控制服务

应用由你电脑上 `http://127.0.0.1` 的控制服务驱动。默认情况下它只接受本机连接，并拒绝来自其他网站网页的请求。
如果你用 `--host` 让服务监听其他网络地址，能访问该地址的任何人都能控制 Sonicanvas 及其录音。请只在你信任的网络中这样做。

## 第三方

- 你加载的**插件**（Audio Units、CLAP、LV2、VST3）拥有与 Sonicanvas 相同的访问权限，适用插件厂商自己的隐私政策。
- **操作系统组件**（如 macOS 的崩溃报告、Windows 上的 Microsoft Edge WebView2）遵循其自身的设置和隐私政策。
- Sonicanvas 不会修改你**采集音频的应用**，它们播放的内容仍受其自身条款约束。

## 删除数据

退出 Sonicanvas，删除上面列出的数据目录即可。如需同时移除 macOS 虚拟声卡驱动，运行 `sudo rm -rf /Library/Audio/Plug-Ins/HAL/SonicanvasVirtualAudio.driver && sudo killall coreaudiod`。

## 问题与变更

有问题请在 GitHub 仓库的 issues 中提出。安全问题请按 [SECURITY.md](../../SECURITY.md) 的方式私下报告。本政策可能随新版本变更，变更记录见本仓库历史。
