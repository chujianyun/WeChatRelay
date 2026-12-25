# WeChatRelay — Agent Instructions

## Overview
WeChatRelay is a local, zero-cloud desktop workbench (Tauri v2 + Rust + React 19/TypeScript) and standalone CLI (`wechat-relay`) that extracts, formats, redacts, OCRs, and restores forwarded WeChat chats for AI agents on macOS and Windows.

## Build & Run

```bash
pnpm install --frozen-lockfile          # Install frontend dependencies
pnpm dev                                # Start Vite dev server (http://localhost:1420, preview mock via ?preview=1)
pnpm build                              # Typecheck (tsc) and build frontend bundle (dist/)
pnpm tauri dev                          # Run Tauri v2 desktop app in dev mode
cargo check --workspace                 # Typecheck all Rust crates (core, cli, src-tauri)
bash scripts/build-macos.sh arm64       # Build macOS arm64 (or x86_64 / all) with CLI, ShareExtension & Vision OCR
./scripts/build-windows.ps1 -Arch x64   # Build Windows x64 (or arm64 / all) NSIS installer with bundled CLI
```

## Testing

```bash
cargo test --workspace                                # Run all Rust unit tests across core, cli, and src-tauri
cargo test -p wechat-relay-core                       # Run core library tests (matches CI)
cargo test -p wechat-relay-core <test_name> -- --nocapture  # Run a single test with stdout
cargo test -p wechat-relay-cli                        # Run CLI subcommand tests
pnpm build                                            # Verify TypeScript compilation and Vite bundling
```

- All Rust tests and `pnpm build` must pass before committing.
- For UI changes without running the native desktop binary, preview and verify in browser via `pnpm dev` at `http://localhost:1420/?preview=1`.

## Project Structure

```text
crates/
├── core/src/      # Shared Rust domain logic: parser, redactor, formatter, store, ocr, skill & CLI PATH installer
└── cli/src/       # Standalone `wechat-relay` CLI binary (clap)
src-tauri/
├── src/           # Tauri v2 commands (lib.rs), tray, inbox polling, auto-updater (updater.rs)
└── capabilities/  # Tauri v2 WebView capability definitions
src/
├── App.tsx        # Main React workbench UI, settings drawer, status bar, and toast stack
├── tauriBridge.ts # Tauri IPC wrapper + `?preview=1` browser mock backend
├── types.ts       # Shared TypeScript interfaces mirroring Rust serde models
├── styles.css     # Monochrome Light/Dark theme styles and layout rules
└── components/    # PreviewPane and RelayEffectOverlay
native/            # macOS ShareExtension/VisionOCR (Swift) and Windows ShareTarget/SparsePackage
scripts/           # Platform build, site version sync, and release manifest scripts
website/           # Static product & docs site
```

## Code Style

- **Rust**: `snake_case` functions/fields, `PascalCase` types, `anyhow::Result` in `crates/core` mapped to `Result<T, String>` at Tauri IPC boundary (`src-tauri/src/lib.rs`). Keep pure domain logic in `crates/core` with injectable environment/tempdir helpers for deterministic unit tests.
- **TypeScript / React**: strict TypeScript (`tsc`), `camelCase` helpers/props, `snake_case` preserved on Rust-serialized DTOs in `src/types.ts`. Always call Tauri commands through `invokeCmd` in `src/tauriBridge.ts` and keep `?preview=1` mock handlers in sync.

### Example (`src-tauri/src/lib.rs`)

```rust
#[tauri::command]
fn install_cli_to_path() -> Result<CliInstallStatus, String> {
    core_install_cli_to_path().map_err(map_err)
}
```

## Git Workflow

- Commit messages follow conventional commits observed in history: `feat:`, `fix:`, `docs:`, `chore:`, `ui:`, `release:`.
- Keep worktree clean and run `cargo test --workspace && pnpm build` before committing or merging to `main`.

## Boundaries

- ✅ **Always do:** Keep chat data 100% local/zero-cloud; write failing unit tests before fixing bugs; keep `src/types.ts` and `src/tauriBridge.ts` aligned with Rust command signatures; ensure CLI/Skill operations are idempotent and never require `sudo`.
- ⚠️ **Ask first:** Adding new Rust/npm dependencies, changing Tauri updater endpoints/signing keys, triggering GitHub Releases (`v*` tags), or deploying `website/`.
- 🚫 **Never do:** Commit secrets or signing keys (`~/.config/wechat-relay/updater.key`), modify `node_modules/` or `target/`, overwrite user-modified `SKILL.md` without explicit `force`, or mutate host user dotfiles during automated tests (always isolate `HOME`).

## Related Resources
<!--
Please add any missing resources needed for development.
- List each project dependency by name, with its local source path and Git repository URL.
- Link to the required documentation, such as API references or setup guides.
- Name or link to the relevant skills and briefly explain when to use each one.
-->
- **Tauri v2**: local source `~/Documents/Coding/github/tauri`（如果没下载，自动使用:[https://github.com/tauri-apps/tauri]自动下载） — desktop shell, IPC commands, tray, and updater plugin.
- **ego-lite / ego-browser**: local source `~/Documents/Coding/github/ego-lite`（如果没下载，自动使用:[https://github.com/ego-ai/ego-lite]自动下载） — reference pattern for bootstrap `SKILL.md` + CLI integration and browser UI verification (`ego-browser` skill).
- **Project docs**: `README.md` and `website/docs/index.html` — product architecture, user workflows, and CLI usage.
