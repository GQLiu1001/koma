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

# Generate Geometric K Monogram AppIcon.icns natively via CoreGraphics + iconutil
if [ ! -f "$ROOT_DIR/Assets/AppIcon.icns" ]; then
  echo "▸ Generating KOMA Geometric K AppIcon.icns..."
  ICONSET="$BUILD_DIR/AppIcon.iconset"
  rm -rf "$ICONSET"
  mkdir -p "$ICONSET"

  swift - "$ICONSET/icon_1024.png" << 'SWIFT'
import AppKit
import CoreGraphics

let size = 1024
let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: size,
    pixelsHigh: size,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
)!

NSGraphicsContext.saveGraphicsState()
let nsgc = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = nsgc
let ctx = nsgc.cgContext

// Standard Apple macOS squircle inset (824x824 inside 1024x1024 canvas -> 100pt margin)
let tileRect = CGRect(x: 100, y: 100, width: 824, height: 824)
let cornerRadius: CGFloat = 186

// Soft drop shadow
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -14), blur: 28, color: NSColor(calibratedWhite: 0, alpha: 0.34).cgColor)
let shadowPath = NSBezierPath(roundedRect: tileRect, xRadius: cornerRadius, yRadius: cornerRadius)
NSColor(calibratedRed: 0.08, green: 0.08, blue: 0.09, alpha: 1.0).setFill()
shadowPath.fill()
ctx.restoreGState()

// Smooth vertical graphite gradient tile (top #25252A -> bottom #111114)
ctx.saveGState()
let clipPath = NSBezierPath(roundedRect: tileRect, xRadius: cornerRadius, yRadius: cornerRadius)
clipPath.addClip()
let grad = NSGradient(colors: [
    NSColor(calibratedRed: 0.067, green: 0.067, blue: 0.078, alpha: 1.0),
    NSColor(calibratedRed: 0.145, green: 0.145, blue: 0.165, alpha: 1.0)
])!
grad.draw(in: tileRect, angle: 90)

// Subtle top inner rim highlight
let innerRect = tileRect.insetBy(dx: 3, dy: 3)
let borderPath = NSBezierPath(roundedRect: innerRect, xRadius: cornerRadius - 3, yRadius: cornerRadius - 3)
borderPath.lineWidth = 6
NSColor(calibratedWhite: 1.0, alpha: 0.11).setStroke()
borderPath.stroke()
ctx.restoreGState()

// Geometric K Monogram (CoreGraphics coordinates: y=0 at bottom, y=1024 at top)
// 1. Left vertical pillar (warm off-white #FAFAF9)
let stemW: CGFloat = 98
let stemH: CGFloat = 444
let stemX: CGFloat = 296
let stemY: CGFloat = (1024 - stemH) / 2
let stemPath = NSBezierPath(roundedRect: CGRect(x: stemX, y: stemY, width: stemW, height: stemH), xRadius: stemW / 2, yRadius: stemW / 2)
NSColor(calibratedRed: 0.98, green: 0.98, blue: 0.976, alpha: 1.0).setFill()
stemPath.fill()

// 2. Upper-right diagonal arm (warm off-white #FAFAF9)
let upperArm = NSBezierPath()
upperArm.lineWidth = 96
upperArm.lineCapStyle = .round
upperArm.move(to: CGPoint(x: 474, y: 544))
upperArm.line(to: CGPoint(x: 682, y: 690))
NSColor(calibratedRed: 0.98, green: 0.98, blue: 0.976, alpha: 1.0).setStroke()
upperArm.stroke()

// 3. Lower-right diagonal arm (signature burnt orange #E05A24, crisp stencil separation)
let lowerArm = NSBezierPath()
lowerArm.lineWidth = 96
lowerArm.lineCapStyle = .round
lowerArm.move(to: CGPoint(x: 548, y: 440))
lowerArm.line(to: CGPoint(x: 682, y: 334))
NSColor(calibratedRed: 0.878, green: 0.353, blue: 0.141, alpha: 1.0).setStroke()
lowerArm.stroke()

NSGraphicsContext.restoreGraphicsState()

let pngData = rep.representation(using: .png, properties: [:])!
try! pngData.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
SWIFT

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
