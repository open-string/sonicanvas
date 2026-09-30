# Windows 驱动参考来源

## Microsoft Windows Driver Samples / SysVAD

- 上游：<https://github.com/microsoft/Windows-driver-samples>
- 固定提交：`97429c5623590d52f001249460daf43e6749d777`
- 声明：Copyright (c) 2015 Microsoft；各源文件另含自身声明。
- 根许可证：[Microsoft Public License（MS-PL）](https://github.com/microsoft/Windows-driver-samples/blob/97429c5623590d52f001249460daf43e6749d777/LICENSE)。
- 本次用途：研究 WaveRT 流、端点与格式接入。参考文件不参与当前产品构建；下载清单及内容哈希在 `reference.lock.json`。
- 完整许可证：运行参考准备脚本时与参考源文件一同下载至 `.reference/<commit>/LICENSE`，内容也做 SHA-256 校验。

Sonicanvas 自有传输核心、时钟、PortCls/WaveRT miniport、端点描述、INF 与安装工具采用仓库 MIT 许可证；当前产品工程直接使用 WDK 接口，没有纳入或链接 SysVAD 源文件。后续引入的 SysVAD 原文件和派生源文件应保留原声明与 MS-PL，并随派生源码分发完整许可证；本说明不替代上游许可证。
