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

echo "▸ Building Rust release binary (MACOSX_DEPLOYMENT_TARGET=$MIN_MACOS)..."
MACOSX_DEPLOYMENT_TARGET="$MIN_MACOS" cargo build --release

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR" "$ROOT_DIR/Assets"

cp "$ROOT_DIR/target/release/koma" "$MACOS_DIR/koma-bin"
chmod +x "$MACOS_DIR/koma-bin"

# Generate Nordic Panda AppIcon.icns natively via macOS iconutil + python
if [ ! -f "$ROOT_DIR/Assets/AppIcon.icns" ]; then
  echo "▸ Generating KOMA Panda AppIcon.icns..."
  ICONSET="$BUILD_DIR/AppIcon.iconset"
  rm -rf "$ICONSET"
  mkdir -p "$ICONSET"

  python3 - "$ICONSET/icon_1024.png" << 'PY'
import struct, zlib, sys, math

W = H = 1024
buf = bytearray(W * H * 4)

def put(x, y, r, g, b, a=255):
    i = (y * W + x) * 4
    buf[i] = r; buf[i+1] = g; buf[i+2] = b; buf[i+3] = a

pad = 64
rad = 220
for y in range(H):
    for x in range(W):
        rx = max(pad + rad - x, 0, x - (W - pad - rad))
        ry = max(pad + rad - y, 0, y - (H - pad - rad))
        dist = math.hypot(rx, ry) - rad
        if dist <= 0:
            r, g, b, a = 11, 11, 12, 255
            if math.hypot(x - 342, y - 410) <= 104 or math.hypot(x - 682, y - 410) <= 104:
                r, g, b = 250, 250, 249
            elif 362 <= x <= 662 and 650 <= y <= 748:
                r, g, b = 217, 83, 30
            put(x, y, r, g, b, a)

def chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff)

raw = b"".join(b"\x00" + bytes(buf[y*W*4:(y+1)*W*4]) for y in range(H))
png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", W, H, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
with open(sys.argv[1], "wb") as f:
    f.write(png)
PY

  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ICONSET/icon_1024.png" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
    sz2=$((sz * 2))
    sips -z "$sz2" "$sz2" "$ICONSET/icon_1024.png" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
  done
  rm -f "$ICONSET/icon_1024.png"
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
    <string>0.1.0</string>
    <key>CFBundleVersion</key>
    <string>1</string>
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

  if [ -d "$HOME/.local/bin" ]; then
    ln -sf "$DEST/Contents/MacOS/koma-bin" "$HOME/.local/bin/koma"
  fi
  echo "✓ Atomically installed to $DEST (CLI linked at ~/.local/bin/koma)"
fi
