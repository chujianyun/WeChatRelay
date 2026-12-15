# Windows ShareTarget & Architecture Notes

## 为什么 Windows 主力发 `x64`，可选 `arm64`？
- **x64 (`x86_64-pc-windows-msvc`)**：覆盖 95%+ 的 Windows PC，且 Windows 11 ARM64 设备也可通过 Prism 兼容运行 x64。
- **ARM64 (`aarch64-pc-windows-msvc`)**：面向 Snapdragon X Elite 等 Windows ARM 笔记本，CI 中已预留原生构建目标，按需同步发布即可。

## Windows 微信 4.1+ 分享接入方式
1. 安装 Tauri 构建的 `WeChatRelay` 主程序（含 `wechat-relay.exe` CLI）。
2. 使用 `SparsePackage/AppxManifest.xml` 打包稀疏包并执行 `register-sparse-package.ps1`，使主程序获得 AppX Package Identity 并注册 `windows.shareTarget`。
3. 在未启用开发者模式或精简版 Windows 上，主程序同时支持**直接拖入微信导出的 `.zip`** 与**一键从剪贴板导入**作为 100% 可用兜底。
