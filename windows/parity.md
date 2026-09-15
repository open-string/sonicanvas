# Windows 与 Mac 功能对齐记录

目标：用户要求继续迁移到产品功能与 Mac 一致；先形成值得在 Windows 上试用的版本，再交付真机测试。下面列出的暂缺能力全部继续属于目标，不因首个测试包范围而删除。

基线：Mac 产品提交 `765fb9e`，模型 v4；当前源文件仍是行为真源。记录日期 2026-09-15。

| 能力 | Mac 真源 | Windows 当前证据 | 尚需完成 |
|---|---|---|---|
| Profile / 节点 / 声道端口 | `Model.swift`、`Engine.swift` | C# 模型通过 430 个创建请求和 358 个端口数对照 | 持续增加完整交互契约用例 |
| 连线、静音、防环、声道裁剪 | `Engine.swift` | 控制层行为测试通过 | 音频图实际信号验证 |
| 撤销/重做、配置保存 | `Engine.swift`、`Store.swift` | 内存事务、原子替换、错误回滚、文件锁测试 | Windows 文件锁及异常断电验证 |
| Profile 交换、Block 库、实例/解散 | `Engine.swift`、`AudioCore.swift` | 自包含实例、端口派生、外部连线重接测试 | DSP 编译时展开、插件状态交换、更多异常导入用例 |
| 原 Web 画布、主题、中英、快捷键 | `web/` | C# HTTP/SSE 承载现有页面；浏览器创建/撤销已验证 | Windows 快捷键文字、多选、原生文件选择、WebView2 壳 |
| 输入/输出设备与单应用捕获 | `sc-audio.swift`、`Physical.swift` | WASAPI CLI x64 交叉编译 | 实时图接入、格式、多声道、应用身份、Windows 真机 |
| 系统音频与原声接管 | `ApiServer.swift`、`AudioCore.swift` | 端点回环 CLI 代码 | 系统默认路由的设置/恢复、自有入口、反馈防护 |
| tone / mixer / gain / LP / HP | `sc-audio.swift` | 控制参数已移植 | 原生 DSP、实时参数、监听与电平 |
| WAV / 文件播放 / 分轨录音 | `sc-audio.swift` | 双声道 WAV 库测试、WASAPI CLI 写盘 | 图内录音、长录音、文件播放/循环、故障恢复 |
| MIDI 输入/键盘/输出/音序器 | `sc-audio.swift` | 配置模型与 MIDI 连线规则 | Windows MIDI 后端、设备热插拔、步进/调度 |
| CLAP / VST3 / LV2 | `plugin_host.swift` 等 | 引用和参数模型已保留 | Windows 插件加载、扫描隔离、编辑器、状态、延迟补偿 |
| AU 导入 | `au_host.swift` | 导入保留节点并给出替换提示 | Windows 无法加载 macOS AU 二进制；需在产品中完成显式重绑定与等效插件工作流，不能静默丢弃或伪称执行 |
| 自动生命周期、设备恢复、环境电平 | `AutoLife.swift`、`AudioCore.swift` | 尚未接入 | 进程重启/PID 复用、插拔、休眠、客户端事件 |
| 自有虚拟声卡 | `virtual-audio.c`、`Driver.swift` | 自有转送核心测试；WDK 静态库工程 | WaveRT、统一时钟、固定端点、动态实例、声道/名称修改、Driver Verifier |
| 原生壳、菜单、CLI、诊断 | `sonicanvas-app.swift`、CLI、`Daemon.swift` | 控制服务器与底层音频 CLI | WebView2、托盘/菜单、文件对话框、生命周期、完整 CLI |
| 打包/安装/升级/卸载/签名 | 构建脚本、驱动安装器 | CI 配置已加入 | Windows x64 包、真实安装与卸载、代码签名、驱动签名/HVCI |

## 首个交给用户测试的版本门槛

- [ ] 在 Windows x64 构建并打包成功，能从可下载包启动。
- [ ] 画布能从空配置完成真实输入/应用 → 处理/混音 → 录音或输出。
- [ ] 设备和应用列表来自真实系统，取音范围可验证，失败有具体状态。
- [ ] 录音可以停止、回放、定位文件；配置重启后能恢复。
- [ ] 给出明确的测试步骤、已验证结果和暂缺能力。
- [ ] 自有驱动若包含在测试包，必须实际实现播放端到录音端转送；静态库/样例不计为驱动完成。

## 完整目标的额外门槛

上述所有能力完成各自实际运行验证；包含自有驱动、多声卡、插件、MIDI、长录音、重连、安装更新卸载及系统兼容。测试通过的算法、交叉编译或静态配置不能替代 Windows 原生行为证据。
