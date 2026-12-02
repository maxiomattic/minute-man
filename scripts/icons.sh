#!/usr/bin/env bash
# Regenerate Android/iOS app icons and splash images from public/icon.svg.
# Usage: scripts/icons.sh   (pulls librsvg + imagemagick via nix shell)
set -euo pipefail
if ! command -v rsvg-convert >/dev/null || ! command -v magick >/dev/null; then
  exec nix shell nixpkgs#librsvg nixpkgs#imagemagick -c "$0" "$@"
fi
cd "$(dirname "$0")/.."
BG='#e8d6a8'   # tile and launcher background (buff)
NAVY='#1a2848' # splash screen background
LACE='#c8962f'
RES=android/app/src/main/res
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

# The mark (no tile), from public/icon.svg. The hat's points reach r 38 from (32,32), so masked
# shapes use it at 0.84 (points within r 32).
mark=$(tr -d '\n' < public/icon.svg | sed -nE 's#.*(<g id="mark">.*</g>).*#\1#p')
[[ -n "$mark" ]] || { echo 'no <g id="mark"> in public/icon.svg' >&2; exit 1; }
glyph="<g transform=\"translate(32 32) scale(0.84) translate(-32 -32)\">$mark</g>"
# Badge: buff disc centered on (32,32), r 37, with the mark.
disc() { # extra-svg
  printf '<circle cx="32" cy="32" r="37" fill="%s"/>%s%s' "$BG" "$glyph" "${1:-}"
}
# Adaptive foreground: 108dp canvas = 108 units centered on (32,32); the mark fits the 66dp safe circle.
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-22 -22 108 108">%s</svg>' "$glyph" > "$TMP/fg.svg"
# Full-bleed square (iOS icon, no alpha / no rounded corners; iOS masks it).
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="%s"/>%s</svg>' "$BG" "$glyph" > "$TMP/square.svg"
# Round legacy icon.
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-6 -6 76 76">%s</svg>' "$(disc)" > "$TMP/round.svg"
# Splash: the badge with a brass ring, small in frame.
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-88 -88 240 240">%s</svg>' \
  "$(disc "<circle cx=\"32\" cy=\"32\" r=\"37\" fill=\"none\" stroke=\"$LACE\" stroke-width=\"2.5\"/>")" > "$TMP/splash.svg"
# Web maskable icon: full-bleed buff, mark inside the 80% safe circle.
printf '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-16 -16 96 96"><rect x="-16" y="-16" width="96" height="96" fill="%s"/>%s</svg>\n' "$BG" "$glyph" > public/icon-maskable.svg
[[ -n "${ICON_PREVIEW:-}" ]] && { cp "$TMP"/*.svg "$ICON_PREVIEW"/; exit 0; }

for d in mdpi:1 hdpi:1.5 xhdpi:2 xxhdpi:3 xxxhdpi:4; do
  name=${d%%:*}; s=${d##*:}
  fg=$(awk "BEGIN{print int(108*$s)}"); ic=$(awk "BEGIN{print int(48*$s)}")
  rsvg-convert -w "$fg" -h "$fg" "$TMP/fg.svg" -o "$RES/mipmap-$name/ic_launcher_foreground.png"
  rsvg-convert -w "$ic" -h "$ic" public/icon.svg -o "$RES/mipmap-$name/ic_launcher.png"
  rsvg-convert -w "$ic" -h "$ic" "$TMP/round.svg" -o "$RES/mipmap-$name/ic_launcher_round.png"
done
cat > "$RES/values/ic_launcher_background.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">$BG</color>
</resources>
XML

# Splash images: keep each existing file's size, navy background, centered badge.
rsvg-convert -w 1024 -h 1024 "$TMP/splash.svg" -o "$TMP/splash.png"
splash() { # file
  local size; size=$(magick identify -format '%wx%h' "$1")
  local short; short=$(magick identify -format '%[fx:min(w,h)]' "$1")
  magick -size "$size" "xc:$NAVY" \( "$TMP/splash.png" -resize "${short}x${short}" \) -gravity center -composite "$1"
}
for f in "$RES"/drawable*/splash.png ios/App/App/Assets.xcassets/Splash.imageset/*.png; do splash "$f"; done

rsvg-convert -w 1024 -h 1024 "$TMP/square.svg" | magick - -background "$BG" -alpha remove -alpha off \
  ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png
# PNG web icons for the manifest and apple-touch-icon.
for n in 192 512; do rsvg-convert -w $n -h $n public/icon.svg -o public/icon-$n.png; done
rsvg-convert -w 512 -h 512 public/icon-maskable.svg -o public/icon-maskable-512.png
rsvg-convert -w 180 -h 180 "$TMP/square.svg" -o public/apple-touch-icon.png
echo "icons + splash regenerated"
