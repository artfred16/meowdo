#!/usr/bin/env bash
#
# Render the extension icons from the vector sources:
#   icons/icon.svg    -> icon128.png, icon48.png, icon32.png  (via a 1024px master PNG)
#   icons/icon16.svg  -> icon16.png                            (simplified toolbar variant)
#
# Usage: icons/render_icons.sh [master-1024.png]
#   With an argument, the 128/48/32 sizes are downscaled from that PNG (e.g. the icon-1024.png
#   in a LogoLoom export_brand_kit output dir). Without one, icon.svg is rendered to 1024px with
#   headless Chrome first. Needs macOS `sips` + Google Chrome; nothing ships but the PNGs.
#
set -euo pipefail
cd "$(dirname "$0")"

CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

render() {  # <svg> <px> <out.png> — transparent background, exact size
  printf '<html><body style="margin:0"><img src="file://%s" width="%s" height="%s" style="display:block"></body></html>' \
    "$PWD/$1" "$2" "$2" > "$TMP/r.html"
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --default-background-color=00000000 \
    --force-device-scale-factor=1 --window-size="$2,$2" --screenshot="$3" "file://$TMP/r.html" >/dev/null 2>&1
}

MASTER="${1:-}"
if [ -z "$MASTER" ]; then MASTER="$TMP/master.png"; render icon.svg 1024 "$MASTER"; fi

for n in 128 48 32; do sips -z "$n" "$n" "$MASTER" --out "icon$n.png" >/dev/null; done
# The 16px icon has its own drawing (no bell, full-bleed tile); render 16x up, then downscale.
render icon16.svg 256 "$TMP/i16.png"
sips -z 16 16 "$TMP/i16.png" --out icon16.png >/dev/null

for n in 16 32 48 128; do echo "icon$n.png $(sips -g pixelWidth -g pixelHeight icon$n.png | awk '/pixel/{printf $2" "}')"; done
