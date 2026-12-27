#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="KOMA"
MIN_MACOS="13.0"
ARCH="$(uname -m)"
BUILD_DIR="$ROOT_DIR/build"
APP_BUNDLE="$BUILD_DIR/$APP_NAME.app"
CONTENTS="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RESOURCES_DIR="$CONTENTS/Resources"

cd "$ROOT_DIR"

if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi

if [ ! -d "$ROOT_DIR/web/node_modules" ]; then
  echo "▸ Installing frontend dependencies..."
  (cd "$ROOT_DIR/web" && (npm ci || npm install))
fi

echo "▸ Building React + TypeScript + Tailwind frontend..."
(cd "$ROOT_DIR/web" && npm run build)

PKG_VER="$(awk -F'"' '/^version = / {print $2; exit}' "$ROOT_DIR/Cargo.toml" 2>/dev/null || echo "0.1.0")"
BASE_COUNT="$(git -C "$ROOT_DIR" rev-list --count HEAD 2>/dev/null || echo "1")"
if [ -n "$(git -C "$ROOT_DIR" status --porcelain 2>/dev/null || true)" ]; then
  BUILD_NUM="$((BASE_COUNT + 1))"
else
  BUILD_NUM="$BASE_COUNT"
fi
export KOMA_BUILD_ID="${PKG_VER}-${BUILD_NUM}"

echo "▸ Building Rust release binary (MACOSX_DEPLOYMENT_TARGET=$MIN_MACOS, KOMA_BUILD_ID=$KOMA_BUILD_ID)..."
KOMA_BUILD_ID="$KOMA_BUILD_ID" MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS" cargo build --release

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR" "$ROOT_DIR/Assets"

cp "$ROOT_DIR/target/release/koma" "$MACOS_DIR/koma-bin"
chmod +x "$MACOS_DIR/koma-bin"

# Rebuild AppIcon.icns from canonical docs/logo.png if Assets/AppIcon.icns is absent
if [ ! -f "$ROOT_DIR/Assets/AppIcon.icns" ]; then
  if [ ! -f "$ROOT_DIR/docs/logo.png" ]; then
    echo "✗ Missing canonical brand icon Assets/AppIcon.icns (and docs/logo.png fallback)" >&2
    exit 1
  fi
  echo "▸ Building KOMA Laureate Guardian AppIcon.icns from docs/logo.png..."
  ICONSET="$BUILD_DIR/AppIcon.iconset"
  rm -rf "$ICONSET"
  mkdir -p "$ICONSET"
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ROOT_DIR/docs/logo.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$ROOT_DIR/docs/logo.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  iconutil -c icns "$ICONSET" -o "$ROOT_DIR/Assets/AppIcon.icns"
  rm -rf "$ICONSET"
fi

cp "$ROOT_DIR/Assets/AppIcon.icns" "$RESOURCES_DIR/AppIcon.icns"

echo "▸ Compiling native macOS WKWebView desktop wrapper (-target ${ARCH}-apple-macos${MIN_MACOS})..."
swiftc -O \
  -target "${ARCH}-apple-macos${MIN_MACOS}" \
  -framework AppKit \
  -framework WebKit \
  "$ROOT_DIR/macos/KomaDesktop.swift" \
  -o "$MACOS_DIR/$APP_NAME"
chmod +x "$MACOS_DIR/$APP_NAME"

cat > "$CONTENTS/Info.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleExecutable</key>
    <string>KOMA</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>dev.lqzc.koma</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>KOMA</string>
    <key>CFBundleDisplayName</key>
    <string>KOMA</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${PKG_VER}</string>
    <key>CFBundleVersion</key>
    <string>${BUILD_NUM}</string>
    <key>KomaBuildId</key>
    <string>${KOMA_BUILD_ID}</string>
    <key>LSMinimumSystemVersion</key>
    <string>${MIN_MACOS}</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
PLIST

echo "▸ Signing & verifying app bundle..."
codesign --force --deep --sign - "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

echo "✓ Bundled: $APP_BUNDLE"
du -sh "$APP_BUNDLE"

if [ "${1:-}" = "--install" ]; then
  DEST="/Applications/$APP_NAME.app"
  STAGE="/Applications/.${APP_NAME}.app.stage.$$"
  BACKUP="/Applications/.${APP_NAME}.app.bak.$$"

  rm -rf "$STAGE" "$BACKUP"
  cp -R "$APP_BUNDLE" "$STAGE"
  codesign --verify --deep --strict "$STAGE"

  pkill -f "$DEST/Contents/MacOS/$APP_NAME" 2>/dev/null || true
  pkill -f "$DEST/Contents/MacOS/koma-bin" 2>/dev/null || true
  pkill -f "$DEST/Contents/MacOS/koma-bin" 2>/dev/null || true

  if [ -d "$DEST" ]; then
    mv "$DEST" "$BACKUP"
  fi
  if mv "$STAGE" "$DEST"; then
    rm -rf "$BACKUP"
  else
    if [ -d "$BACKUP" ]; then
      mv "$BACKUP" "$DEST"
    fi
    rm -rf "$STAGE"
    echo "✗ Failed to swap $DEST — previous installation restored" >&2
    exit 1
  fi

  if [ -d "$HOME/.local/bin" ] && ln -sf "$DEST/Contents/MacOS/koma-bin" "$HOME/.local/bin/koma"; then
    echo "✓ Atomically installed to $DEST (CLI linked at ~/.local/bin/koma)"
  else
    echo "✓ Atomically installed to $DEST"
  fi
fi
