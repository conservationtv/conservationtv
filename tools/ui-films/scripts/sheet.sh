#!/bin/sh
# sheet.sh <film> <theme> <frames, e.g. 10f,80f> [stage]: those moments of it on one sheet, at out/f/sheet-<film>-<theme>.png:
# of the clear film, on a flat green that shows any background left in it, or of its stage.
cd "$(dirname "$0")/.." || exit 1
d=out/f/sheet-$1-$2; rm -rf "$d"
films/target/release/films frame "$3" --takes out --film "$1" --theme "$2" --shot "${4:-clear}" -o "$d" >/dev/null 2>&1
magick montage $(ls "$d"/*.png | sort -V) -background "$([ "$2" = dark ] && echo '#24443a' || echo '#8fb3a6')" -resize 820x -tile 3x -geometry +6+6 "$d.png"
