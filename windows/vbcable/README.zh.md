# Windows VB-CABLE 集成

## 用户流程

1. 安装 Sonicanvas（Windows 10 22H2 x64 / Windows 11 x64）。
2. 安装器完成页可打开 **VB-CABLE 官方安装器**。已有基础版时复用；首次安装按官方界面点击 Install Driver，接受 Windows 管理员提示，完成后重启。
3. 也可在“添加 → 虚拟声卡”或“帮助 → VB-CABLE 安装与维护”打开官方安装器。维护已有设备时，官方窗口可能提供卸载操作；请阅读其界面，不必重复安装正常设备。
4. 重启后 Sonicanvas 自动发现：**CABLE Input 是写入端，CABLE Output 是读取端**。例如混音接到 VB-CABLE 卡的播放输入，在 OBS/会议软件中选择 CABLE Output 作为麦克风。
5. 单应用复制采集、录音、插件处理不需要安装 VB-CABLE。它用于把声音交给其他软件，以及作为原声接管的隔离输出。

不需要开启 TESTSIGNING、导入测试证书、关闭 Secure Boot 或关闭内存完整性。
本次切换不移除用户已经安装的旧 Sonicanvas 实验驱动，也不修改旧驱动的系统启动设置。
卸载 Sonicanvas 保留 VB-CABLE；若确实不用它，再通过 VB-Audio 官方安装器单独卸载。

## 一根线能做什么

基础版有一组互通端点。名称里的 Input/Output 从“线”的角度命名。

```text
Sonicanvas 处理后的音频 → CABLE Input → VB-CABLE → CABLE Output → OBS/会议软件
```

“关闭原声”会将目标应用的原始输出导向一根空闲线，同时继续按应用进程捕获音频。
这根线不能同时用于画布输入/输出或 Windows 默认设备，否则原声与处理后音频会混在一起。
同一根线可隔离多个被接管应用的原声；各应用仍通过各自的进程捕获，不靠这根线拆分应用。

程序会优先复用已保留的线，再从已识别且未被任何配置使用的 VB-CABLE 中选择。
若基础版已用于向 OBS 输出，关闭原声会明确报资源冲突；请先解除占用，或向 VB-Audio 另行购买并安装 A+B/C+D。
扩展包不随 Sonicanvas 分发；已安装扩展的身份识别代码已接入，具体版本需要实机验证。
不要在外部软件同时监听用于原声接管的 CABLE Output；程序无法判断所有外部监听者。

此模式不支持动态新增/删除系统声卡，也不在 Sonicanvas 内修改它的名称或声道数。
格式与声道由 Windows/VB-Audio 管理。Pack45 的额外 16 声道播放端点仍可在设备列表单独使用；
卡片优先配对普通播放端点，每个适配器只显示一张卡，保存全部端点身份用于冲突检查。

## 来源、完整性和许可

- 原包：[VBCABLE_Driver_Pack45.zip](https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack45.zip)
- SHA-256：`b950e39f01af1d04ea623c8f6d8eb9b6ea5c477c637295fabf20631c85116bfb`
- 大小：1,318,877 字节。构建时下载，完整 ZIP 原样随包，不将第三方二进制提交源码仓库。
- 构建时与运行安装器前验证 ZIP 哈希、VB-Audio 安装器及驱动映像有效签名、Win10 x64 驱动目录的微软签名。CI 使用 SignTool /kp 另外验证 SYS/INF 属于该微软签名目录；用户机无需安装 SDK，固定原包哈希绑定同一套已验证文件。
- 执行官方可见安装器，不依赖未验证的静默参数，不改 INF、品牌或厂商原始 readme。
- [官网与捐赠/许可证](https://vb-audio.com/Cable/)；[官方分发条件](https://vb-audio.com/Services/licensing.htm)。核对日期：2026-12-09。

VB-CABLE 是专有 donationware，不适用 Sonicanvas 的 MIT 许可。官网“VB-CABLE Distribution with other product”允许在捐赠模式适用、用户可识别来源并有条件捐赠/购买时集成基础版。
企业/机构部署中员工不能看到或支付许可时须购买批量许可。A+B/C+D 不允许随其他产品捆绑。

原 ZIP 内 readme 的旧措辞要求集成须经作者同意；本方案依据官网现行、明确面向应用集成的有条件公开许可，同时完整保留该 readme。
安装向导、应用虚拟声卡面板及 NOTICE 均保留 VB-Audio 品牌、来源和捐赠/许可入口。
官网要求注明来源 www.vb-cable.com，并逐字使用署名原句（不得改写或只放译文）：

> VB-CABLE is a donationware, all participations are welcome.

NOTICE.txt、安装向导说明页、应用虚拟声卡面板（中英文界面）和 README 都使用这句原文。
若以后改为隐藏品牌的 OEM 或企业统一部署，应另行取得对应商业授权。

## 自研驱动保留

独立项目 [sonicanvas-windows-driver](https://github.com/open-string/sonicanvas-windows-driver) 与主仓库并列，保留 WaveRT、动态实例、设备管理服务、签名工具、测试和逐文件来源记录。
主应用不再依赖其 WDK、设备管理服务或签名流程；通用用户态 PCM 头文件在 `windows/include/sonicanvas`。

## 正式版验收

VB-Audio 的现成驱动签名只解决驱动分发信任问题。Sonicanvas 应用和安装器仍需自己的发布者签名。
正式版还须验证 Win10 22H2 / Win11 的首次安装、已有设备复用、取消安装、重启、真实传音、原声接管/恢复、
同线冲突、多个客户端、升级/卸载保留共享线及睡眠恢复。Windows Server CI、交叉编译与模拟测试不替代这些实机结果。
