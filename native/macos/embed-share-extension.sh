#!/usr/bin/env bash
set -euo pipefail

# Embeds the native macOS ShareExtension (.appex) and Vision OCR helper into a built WeChatRelay.app bundle.
# Usage: ./native/macos/embed-share-extension.sh <path-to-WeChatRelay.app> <arm64|x86_64> [codesign-identity]

APP_BUNDLE="${1:?Usage: embed-share-extension.sh <WeChatRelay.app> <arm64|x86_64> [identity]}"
ARCH="${2:?Usage: embed-share-extension.sh <WeChatRelay.app> <arm64|x86_64> [identity]}"
SIGN_IDENTITY="${3:--}"

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
EXT_SRC="$ROOT_DIR/native/macos/ShareExtension"
OCR_SRC="$ROOT_DIR/native/macos/VisionOCR/vision_ocr.swift"
PLUGINS_DIR="$APP_BUNDLE/Contents/PlugIns"
APPEX_DIR="$PLUGINS_DIR/WeChatRelayShareExtension.appex"
TARGET_TRIPLE="${ARCH}-apple-macos12.0"

mkdir -p "$APPEX_DIR/Contents/MacOS"
cp "$EXT_SRC/Info.plist" "$APPEX_DIR/Contents/Info.plist"

echo "[WeChatRelay] Compiling ShareExtension for $TARGET_TRIPLE..."
swiftc \
  -target "$TARGET_TRIPLE" \
  -parse-as-library \
  -module-name WeChatRelayShareExtension \
  -application-extension \
  -Xlinker -e -Xlinker _NSExtensionMain \
  -framework AppKit \
  -lcompression \
  -framework Foundation \
  -framework UniformTypeIdentifiers \
  "$EXT_SRC/ZipExtractor.swift" \
  "$EXT_SRC/ShareViewController.swift" \
  -o "$APPEX_DIR/Contents/MacOS/WeChatRelayShareExtension"

echo "[WeChatRelay] Compiling Vision OCR helper for $TARGET_TRIPLE..."
swiftc \
  -target "$TARGET_TRIPLE" \
  -O \
  -framework AppKit \
  -framework Foundation \
  -framework Vision \
  "$OCR_SRC" \
  -o "$APP_BUNDLE/Contents/MacOS/wechat-relay-vision-ocr"

echo "[WeChatRelay] Signing ShareExtension and bundle with identity: $SIGN_IDENTITY"
codesign --force --sign "$SIGN_IDENTITY" \
  --entitlements "$EXT_SRC/WeChatRelayShareExtension.entitlements" \
  "$APPEX_DIR"

codesign --force --sign "$SIGN_IDENTITY" "$APP_BUNDLE/Contents/MacOS/wechat-relay-vision-ocr"
if [[ -f "$APP_BUNDLE/Contents/MacOS/wechat-relay" ]]; then
  codesign --force --sign "$SIGN_IDENTITY" "$APP_BUNDLE/Contents/MacOS/wechat-relay"
fi
codesign --force --sign "$SIGN_IDENTITY" "$APP_BUNDLE"

echo "[WeChatRelay] Embedded ShareExtension + Vision OCR into $APP_BUNDLE ($ARCH)"
