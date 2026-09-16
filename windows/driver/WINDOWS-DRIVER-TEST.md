# Sonicanvas 自研 Windows 驱动：测试机验收

这是一份内核驱动实验包，包含 Sonicanvas 自有 WaveRT 实现和 PCM 转送代码。它不是 VB-CABLE，也不是播放测试正弦波的 SysVAD 示例。每张卡的端点为 **Sonicanvas Send**（播放）和 **Sonicanvas Microphone**（录音），格式为 48 kHz、1–64 声道、PCM16。0.5.0.0 支持最多 16 个独立实例，默认创建双声道卡。

## 使用条件与证据边界

- 当前构建面向 Windows 10 22H2 x64（build 19045）与 Windows 11 x64，可使用独立测试机或可恢复快照的虚拟机。Win10 与 Win11 必须分别实测；Windows Server CI 不替代桌面系统验收。
- `.sys` 与 `.cat` 使用本次构建生成的测试证书签名。公钥证书在包内，指纹、过期日和提交号在 `DRIVER-BUILD-INFO.json`。测试签名不代表微软发行签名。
- 编译、静态分析、INF 校验通过也不能证明驱动装载或音频转送成功。以以下安装后测试为准；尚无 Driver Verifier、HVCI 或休眠验收结论。
- 安装工具不修改启动策略、证书存储、默认音频设备，也不会自动安装其他驱动。

## 1. 准备测试环境

依照微软的[测试签名加载说明](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/the-testsigning-boot-configuration-option)准备测试机。测试签名通常需要 `TESTSIGNING`，Secure Boot / BitLocker 会影响是否允许更改；正式工作机不应为了这个实验临时改变这些设置。内存完整性开启时 `.sys` 仍必须带有签名，本包的 `.sys` 已签，不能用未签名构建替代。

在你已经准备好的测试机中，将包内证书导入本机的“受信任的根证书颁发机构”和“受信任的发布者”。先核对 `DRIVER-BUILD-INFO.json` 指纹。具体步骤见微软[安装测试证书](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/installing-test-certificates)。证书只用于本实验，验收后移除。

此文不自动执行环境准备；缺少测试签名条件时，继续测试无需驱动的应用捕获／录音功能。

## 2. 安装与确认

关闭 Sonicanvas、OBS 和使用这对端点的应用，在**管理员 PowerShell**中进入解压后的应用文件夹：

```powershell
.\sc-driver-setup.exe list
.\sc-driver-setup.exe install --inf (Resolve-Path .\driver\SonicanvasAudio.inf).Path
.\sc-driver-setup.exe list
```

`install` 先让 Windows 校验并暂存驱动包；没有同硬件 ID 的设备时创建一个 Root 设备，有则更新。记录输出的 `publishedInf`、`instanceId` 和 `rebootRequired`。若要求重启，重启后再看 `list`。

继续条件：`present:true`、`started:true`、`problemCode:0`。出现代码 52 优先检查签名；其他问题结合设备管理器、`%SystemRoot%\INF\setupapi.dev.log` 和 Code Integrity 事件记录。安装命令成功不等于设备已经正常运行。

Windows 声音设置应有 Send 和 Microphone 两个端点。启动 Sonicanvas 后，“添加 → 虚拟声卡”应列出一个双向声卡。识别同时检查 PnP 服务名与硬件 ID，不按显示名称猜测设备归属。

## 3. 真实转送与多客户端

1. 在 Sonicanvas 新建配置，添加低电平信号发生器和自研声卡，将两声道连到声卡左侧，开始播放。
2. 在 OBS 添加音频输入采集，选择 Sonicanvas Microphone；录一段并回放，确认是真实传入的测试音。
3. 换用文件播放器，使用左右声道明显不同的素材；检查顺序、单声道下混和静音。
4. 同时打开第二个录音客户端；两边都应录到完整内容，不能互相抢走缓冲。
5. 先启动录音再启动播放、先停止播放再停止录音；无播放时必须静音，不应循环播最后一段。
6. 使用应用或麦克风 → 滤波／混音 → 声卡 → OBS；把最终处理结果与原声比较。

开发验证可运行随包的 `validate_cable.py`（需要 Python 3）：

```powershell
python .\tests\validate_cable.py --native .\sc-audio-win.exe --out .\cable-test-result
```

脚本只绑定已识别的 Sonicanvas 端点，按实际 1–64 声道逐通道发送不同频率，验证两个独立采集进程、暂停后的静音与重启后的转送，并保存报告和 WAV。存在多张卡时，附加 `--card-uid` 与 `core.devices` 返回的完整 `uid` 来选择本次测试卡；分别测试每张卡。它不安装驱动、不更改默认设备；失败不能改标为通过。

30 ms 为驱动内采集等待量，加上用户态图与系统缓冲后，端到端延迟会更高。4096 帧环形缓冲是历史容量，不是实测延迟。用户态已实现自适应时钟桥接，真实多声卡漂移和端到端延迟仍须测量。

## 4. 生命周期与内核测试

- 反复打开／关闭应用、停／播、重启音频服务后，检查旧数据不重播、端点未重复、设备可再次打开。
- 分别验证空闲和活动流下的睡眠／唤醒；保存错误和音频中断时长。
- 在可恢复的测试环境对 `SonicanvasAudio.sys` 单独运行 Driver Verifier，覆盖特殊池、IRQL、池跟踪、I/O、死锁及 DDI 检查，保存结果。不要把“开启 Verifier”当作通过。
- 在内存完整性开启的独立测试场景验证装载、运行、退出、卸载。正式分发仍需完成微软驱动签名流程。

## 5. 卸载与恢复

先关闭所有使用端点的应用，然后仅删除 `list` 给出的准确实例：

```powershell
.\sc-driver-setup.exe remove --instance '把这里替换为 list 返回的完整 instanceId'
```

工具仅删除确认属于 Sonicanvas 的该实例，保留 Driver Store 包以便诊断。需要彻底移除时，核对安装返回的 `publishedInf`，再使用 `pnputil /delete-driver oemNN.inf` 删除该确切包；不要批量删除其他音频驱动。最后移除本次测试证书，并按原测试机配置恢复测试签名状态。

## 6. 多实例与声道重配置

界面的创建/重命名/声道修改/删除调用同一安装工具。也可在管理员 PowerShell 单独测试：

```powershell
.\sc-driver-setup.exe create --inf (Resolve-Path .\driver\SonicanvasAudio.inf).Path --name 'Sonicanvas 8ch' --channels 8
.\sc-driver-setup.exe configure --instance 'list 返回的完整 instanceId' --name 'Sonicanvas 4ch' --channels 4
```

先关闭外部占用客户端。通道数写入该实例的设备注册表，PnP 重启时驱动重新读取；通道变化不是热修改正在使用的音频格式。配置失败时工具尝试恢复旧名称/声道并重启，必须核对最终 `list` 和系统端点。验证 1/2/4/8/16/32/64 声道、多卡隔离、单卡删除以及旧驱动升级。不同应用对多声道录音支持不同，应分别检查 Windows 混音格式和客户端选择。

正式签名、安装升级交互、Verifier/HVCI 和实际多实例稳定性验收仍未完成。
