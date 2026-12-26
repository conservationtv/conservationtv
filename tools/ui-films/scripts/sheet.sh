#!/bin/sh
# sheet.sh <film> <theme> <frames, e.g. 10f,80f>: those moments of its stage on one sheet, at out/f/sheet-<film>-<theme>.png.
cd "$(dirname "$0")/.." || exit 1
d=out/f/sheet-$1-$2; rm -rf "$d"
films/target/release/films frame "$3" --takes out --film "$1" --theme "$2" -o "$d" >/dev/null 2>&1
magick montage $(ls "$d"/*.png | sort -V) -resize 820x -tile 3x -geometry +6+6 "$d.png"
