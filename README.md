# WeChatRelay

跨平台（macOS M 系列 / Intel + Windows x64 / ARM64）**微信 AI 上下文工作台**：100% 走微信官方「转发到其他应用」通道，零数据库逆向、零封号风险、零云端上传。

## 核心特性（与通用转发路由器的差异化）

1. **默认自动复制标准 Markdown（零阻力）**：参考 `wpaste` 极速体验，微信多选转发到 WeChatRelay 后，自动安全解压（防 Zip Slip）、兼容 UTF-8/UTF-16/GB18030，并以结构化 Markdown + 附件本地路径写入系统剪贴板，切到任意 AI 直接 `⌘V / Ctrl+V`。
2. **单一入口 · 可视化清洗工作台**：不污染系统分享菜单，只注册 1 个入口；支持弹窗预览消息、勾选删减废话、按需切换 Markdown / XML / 纯文本、实时估算 Token、分批合并突破微信 100 条转发上限。
3. **一键本地隐私脱敏 + AI 回复一键还原**：本地自动识别并替换人名、手机号、邮箱、身份证、银行卡、报价金额、公司机构名（如 `[人物A]`、`[金额1]`、`[机构1]`），脱敏后同步更新剪贴板与 CLI；AI 回复后支持在弹窗或 CLI 一键还原真实名称。
4. **系统原生离线图片 OCR**：macOS 调用 Apple `Vision`，Windows 调用 WinRT `Windows.Media.Ocr`，完全离线免费，把聊天截图文字内嵌到 Markdown 上下文。
5. **`ego-browser` 风格自动 Agent Skill（替代 MCP）**：启动软件自动安装 `~/.agents/skills/wechat-relay/SKILL.md`（及 `~/.claude/skills/`），配合单文件原生 CLI `wechat-relay`，无需配置 `mcp.json`，切到任意 AI Agent 说*“把刚转发的微信聊天整理成跟进纪要”*即可自动拉取。

## 平台与架构支持

- **macOS**：严格区分 **Apple Silicon（M 系列 `aarch64-apple-darwin`）** 与 **Intel（`x86_64-apple-darwin`）** 独立构建，内嵌对应架构的原生 `ShareExtension.appex` 与 `wechat-relay-vision-ocr`。
- **Windows**：主力发布 **x64（`x86_64-pc-windows-msvc`）**（覆盖 95%+ 设备，ARM64 设备也可兼容运行），CI 同时预留原生 **ARM64（`aarch64-pc-windows-msvc`）** 构建，通过 Sparse MSIX 注册 `windows.shareTarget` 接入微信 4.1+。

## CLI 快速使用

```bash
wechat-relay skill                  # 输出当前版本 Agent 使用指南
wechat-relay install-skill          # 安装/更新 Agent Skill
wechat-relay latest                 # 获取最新一批 Markdown（若已脱敏则默认输出脱敏版）
wechat-relay list                   # 查看历史批次
wechat-relay attachments <batch-id> # 查看图片/文件附件本地路径
wechat-relay import export.zip      # 手动导入微信导出的 ZIP 并自动复制 Markdown
wechat-relay restore <batch-id> --text "已与[人物A]确认[金额1]"
```

## 本地开发与构建

```bash
# 运行 Rust 核心测试
cargo test -p wechat-relay-core

# 安装前端依赖并启动桌面端开发模式
pnpm install
pnpm tauri dev

# macOS 分别构建 M 系列与 Intel 版本
bash scripts/build-macos.sh arm64
bash scripts/build-macos.sh x86_64

# Windows 构建（默认 x64，可选 arm64 / all）
./scripts/build-windows.ps1 -Arch x64
```
