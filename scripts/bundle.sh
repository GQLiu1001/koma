#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="KOMA"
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

echo "▸ Building React + TypeScript + Tailwind frontend..."
(cd "$ROOT_DIR/web" && npm run build)

echo "▸ Building Rust release binary..."
cargo build --release

rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR" "$ROOT_DIR/Assets"

cp "$ROOT_DIR/target/release/koma" "$MACOS_DIR/koma-bin"
chmod +x "$MACOS_DIR/koma-bin"

# Generate Nordic Panda AppIcon.icns natively via macOS iconutil + python/svg or png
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

# Draw rounded black squircle background (#0B0B0C) + two white eyes + burnt orange bar (#D9531E)
pad = 64
rad = 220
for y in range(H):
    for x in range(W):
        # Rounded rect SDF
        rx = max(pad + rad - x, 0, x - (W - pad - rad))
        ry = max(pad + rad - y, 0, y - (H - pad - rad))
        dist = math.hypot(rx, ry) - rad
        if dist <= 0:
            # Inside squircle
            r, g, b, a = 11, 11, 12, 255
            # Left eye (342, 410, radius 104) & Right eye (682, 410, radius 104)
            if math.hypot(x - 342, y - 410) <= 104 or math.hypot(x - 682, y - 410) <= 104:
                r, g, b = 250, 250, 249
            # Burnt orange industrial bar mouth (362..662, 650..748)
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

# App launcher: ensure local Rust daemon is up on :9000, then open Web UI
cat > "$MACOS_DIR/$APP_NAME" << 'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${KOMA_PORT:-9000}"
LOG_DIR="$HOME/.koma"
mkdir -p "$LOG_DIR"

if ! curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
  nohup "$SELF_DIR/koma-bin" serve --host 127.0.0.1 --port "$PORT" >"$LOG_DIR/koma.log" 2>&1 &
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.15
    if curl -sf "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      break
    fi
  done
fi

open "http://127.0.0.1:${PORT}"
LAUNCHER
chmod +x "$MACOS_DIR/$APP_NAME"

cat > "$CONTENTS/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>zh_CN</string>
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
    <string>13.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
PLIST

codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "✓ Bundled: $APP_BUNDLE"
du -sh "$APP_BUNDLE"

if [ "${1:-}" = "--install" ]; then
  pkill -f "/Applications/$APP_NAME.app/Contents/MacOS/koma-bin" 2>/dev/null || true
  rm -rf "/Applications/$APP_NAME.app"
  cp -R "$APP_BUNDLE" "/Applications/$APP_NAME.app"
  echo "✓ Installed to /Applications/$APP_NAME.app (old daemon stopped)"
fi
