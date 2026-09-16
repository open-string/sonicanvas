# Windows 正式版推进与 Win10 兼容

> 2026-09-16 更新：Windows 主应用已切换 VB-CABLE，自研驱动和下述 WHCP 研发材料独立保留。现行主应用发布条件见 [VB-CABLE 集成说明](../windows/vbcable/README.zh.md)。以下记录描述切换前方案。

更新：2026-09-16。目标为 Windows 10 22H2 x64（19045）和 Windows 11 x64；当前交付为 [Preview 7 精简包](windows-preview-7-validation.zh.md)，不是已取得微软签名的正式版。

## 本轮工程范围

- 安装器最低 build 改为 19045；自研 WaveRT 0.5.0.0 同步调整 INF，并将 Windows 10 加入 Inf2Cat 验证目标。修复旧工程 StampInf 版本与元数据不一致。
- 单应用声音获取实际探测 activation、48 kHz float32 初始化与启动；返回 `supported / unavailable / failed` 和原始 HRESULT，不根据 build 20348 硬性拒绝 Win10，也不把静音当作“不支持”。
- Windows MIDI Services 在低于 26100 的系统上明确不可用；WinMM 硬件 MIDI、键盘、音序器与插件处理保持独立。
- 原生“帮助”菜单提供兼容性检查、诊断导出与驱动修复入口。
- 新增 Windows 设备管理服务，固定安装于 Program Files 的受保护目录，普通交互用户通过本机命名管道管理自研设备；仅允许 list/create/configure/remove/repair，无任意文件路径或程序执行接口。客户端核对服务进程身份，服务拒绝远程连接并限制消息大小与读写时间。
- 正式安装配方统一安装运行库、签名驱动和管理服务；应用以普通用户运行。测试包仍保留单独准备测试环境的流程。
- 正式包构建要求可信且带时间戳的应用签名、微软驱动签名、catalog 成员校验、硬件提交标识及绑定最终包哈希的验收记录；不允许开发证书或私钥进入正式包。

## 测试方式

Windows 构建、SCM 服务/管道、应用交互和安装器可在 Windows CI 验证。GitHub 托管 Windows Server 2022 的结果不等于 Windows 10 实机验收。

在目标 Win10/Win11 机器上，先使用帮助菜单检查兼容性；也可运行：

```powershell
.\sc-audio-win.exe diagnose
.\sc-audio-win.exe list
```

实际单应用隔离验收使用 `windows/tests/compatibility_acceptance.py`，需要 Python 3 和一个可用播放端点。它会低音量播放两个测试音，捕获其中一个进程，并检查另一个进程的声音未混入：

```powershell
python .\tests\compatibility_acceptance.py --native .\sc-audio-win.exe --endpoint 'list 返回的播放 endpointId' --out .\win10-capture-result --allow-test-tones
```

虚拟声卡仍按 [驱动测试指南](../windows/driver/WINDOWS-DRIVER-TEST.md)测试；真实设备管理服务开发安装需管理员运行包内 `installer\Install-DeviceManager.ps1 -Source '应用目录' -AllowTestSignedDriver`。这条命令不修改测试签名、安全启动或证书；需要事先具备测试环境。正式安装流程不接受这个开关。

## 正式发布仍需的外部材料和实机证据

1. 微软 Hardware Developer/Partner Center 账户与有效 EV 证书关联。
2. 适用 HLK/WHCP 测试、提交以及微软签名返回包；原始源码提交必须匹配应用。
3. Win10 22H2 与 Win11 的真实应用取音、虚拟卡传音、多客户端、睡眠恢复、标准用户操作、升级端点保持、卸载恢复和 Driver Verifier 验收。
4. Win11 开启 Secure Boot 与内存完整性的驱动验收。
5. 发布者应用签名身份及安装器签名。

`.NET 10` 的厂商支持范围跟随 Windows 生命周期；Win10 普通桌面版兼容需由本项目实测承担，不能仅凭运行时可启动或其他 Win10 LTSC 版本受支持就宣称验证完成。

微软返回驱动后，使用 `packaging/windows/prepare-release.ps1` 组装候选包：核对 INF 和驱动代码身份、验证微软签名、签署应用并重新生成逐文件哈希。它需要证书存储中的发布证书，不把私钥复制到输出。生成候选包不等于硬件验收通过。

正式构建入口为 `packaging/windows/build.ps1 -Channel Release`，要求 `-SourceFile` 固定候选归档哈希、`-SignTool`、`-PublisherThumbprint`、`-Evidence`。验收记录格式与必需项见 [发布检查脚本](../packaging/windows/assert-release.ps1)。缺少材料时构建拒绝生成正式安装包。

## 从候选包到正式安装包

在持有发布证书的 Windows 构建机执行；下面的目录、证书指纹和提交编号需替换为实际值。签名密钥留在证书存储或硬件令牌中，不提交仓库。

```powershell
.\packaging\windows\prepare-release.ps1 `
  -Application C:\build\preview\sonicanvas-windows-x64 `
  -MicrosoftDriver C:\build\microsoft-returned-driver `
  -SubmissionId YOUR_HARDWARE_SUBMISSION_ID `
  -SignTool C:\tools\signtool.exe `
  -PublisherThumbprint YOUR_40_HEX_CERTIFICATE_THUMBPRINT `
  -Version 1.1.0 -Output C:\build\release-candidate
```

使用返回的候选包完成 Win10/Win11 验收，依据真实结果填写 `packaging/windows/release-evidence.example.json` 的副本。证据必须绑定该候选包 `SHA256SUMS.json` 的哈希；任何文件改变或重新签名后都要重新确认验收对应的包。检查脚本核对记录的完整性与包身份，实际测试记录仍需人工审核，不能仅填写 `passed: true`。

```powershell
.\packaging\windows\build.ps1 -Channel Release `
  -Archive C:\build\release-candidate\sonicanvas-windows-1.1.0-x64.zip `
  -SourceFile C:\build\release-candidate\source.json `
  -SignTool C:\tools\signtool.exe `
  -PublisherThumbprint YOUR_40_HEX_CERTIFICATE_THUMBPRINT `
  -Evidence C:\build\verified-release-evidence.json `
  -Output C:\build\release-setup
```

输出 `Sonicanvas-Setup-x64.exe` 及 SHA-256。还需在干净的 Win10/Win11 上对最终签名安装器验证一次安装、升级、卸载与重启流程，然后才能发布。当前预览通道的安装器测试和正式配方编译检查不替代这一最终验收。

参考：[微软签名要求](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/code-signing-reqs)、[HLK/签名路径](https://learn.microsoft.com/en-us/windows-hardware/drivers/dashboard/driver-signing-offerings)、[Inf2Cat 系统目标](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/inf2cat)、[.NET 10 系统支持](https://github.com/dotnet/core/blob/main/release-notes/10.0/supported-os.md)。
