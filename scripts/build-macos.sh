#!/usr/bin/env bash
set -euo pipefail

# Build WeChatRelay for macOS Apple Silicon (arm64) and/or Intel (x86_64)
# Usage:
#   ./scripts/build-macos.sh arm64
#   ./scripts/build-macos.sh x86_64
#   ./scripts/build-macos.sh all

ARCH_ARG="${1:-all}"
if [[ -n "${MACOS_SIGN_IDENTITY:-}" ]]; then
  SIGN_IDENTITY="$MACOS_SIGN_IDENTITY"
else
  DETECTED_ID="$(security find-identity -v -p codesigning 2>/dev/null | awk -F'"' '/Apple Development|Developer ID Application/{print $2; exit}')"
  SIGN_IDENTITY="${DETECTED_ID:--}"
fi
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

build_one() {
  local arch="$1"
  local rust_target=""
  if [[ "$arch" == "arm64" ]]; then
    rust_target="aarch64-apple-darwin"
  elif [[ "$arch" == "x86_64" ]]; then
    rust_target="x86_64-apple-darwin"
  else
    echo "Unsupported macOS arch: $arch" >&2
    exit 1
  fi

  echo "=== Building WeChatRelay CLI ($rust_target) ==="
  cargo build --release -p wechat-relay-cli --target "$rust_target"

  echo "=== Building WeChatRelay Desktop App ($rust_target) ==="
  pnpm tauri build --target "$rust_target" --bundles app

  local app_bundle="target/${rust_target}/release/bundle/macos/WeChatRelay.app"
  if [[ -d "$app_bundle" ]]; then
    cp "target/${rust_target}/release/wechat-relay" "$app_bundle/Contents/MacOS/wechat-relay"
    bash "$ROOT_DIR/native/macos/embed-share-extension.sh" "$app_bundle" "$arch" "$SIGN_IDENTITY"

    local app_ver
    app_ver="$(awk -F'"' '/^version =/{print $2; exit}' "$ROOT_DIR/Cargo.toml")"
    local dmg_arch="$arch"
    [[ "$arch" == "arm64" ]] && dmg_arch="aarch64"
    [[ "$arch" == "x86_64" ]] && dmg_arch="x64"
    local dmg_dir="target/${rust_target}/release/bundle/dmg"
    mkdir -p "$dmg_dir"
    local stage_dir="$dmg_dir/.stage-${dmg_arch}"
    rm -rf "$stage_dir" && mkdir -p "$stage_dir"
    cp -R "$app_bundle" "$stage_dir/WeChatRelay.app"
    ln -s /Applications "$stage_dir/Applications"
    hdiutil create -volname "WeChatRelay" -srcfolder "$stage_dir" -ov -format UDZO \
      "$dmg_dir/WeChatRelay_${app_ver}_${dmg_arch}.dmg" >/dev/null
    rm -rf "$stage_dir"

    # Build post-embed updater archive (.app.tar.gz) so ShareExtension, Vision OCR & CLI are preserved on auto-update
    local updater_dir="target/${rust_target}/release/bundle/updater"
    mkdir -p "$updater_dir"
    local tar_path="$updater_dir/WeChatRelay_${app_ver}_macos-${arch}.app.tar.gz"
    COPYFILE_DISABLE=1 tar -czf "$tar_path" -C "target/${rust_target}/release/bundle/macos" "WeChatRelay.app"
    local key_path="${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.config/wechat-relay/updater.key}"
    if [[ -f "$key_path" ]]; then
      pnpm tauri signer sign -f "$key_path" -p "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" --app-version "$app_ver" "$tar_path"
      echo "[WeChatRelay] Signed updater archive: ${tar_path}.sig"
    else
      echo "[WeChatRelay] Skipping updater signature (key not found at $key_path)"
    fi
  fi
}

chmod +x "$ROOT_DIR/native/macos/embed-share-extension.sh"

if [[ "$ARCH_ARG" == "all" ]]; then
  build_one arm64
  build_one x86_64
else
  build_one "$ARCH_ARG"
fi
