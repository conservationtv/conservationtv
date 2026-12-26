#!/bin/bash
# look.sh <out.png> <theme> <film>…: four moments of each clear film on flat green, a row each, to check many at once.
cd "$(dirname "$0")/.." || exit 1
o=$1 t=$2; shift 2; mkdir -p out/f/look
one(){ f=$1 t=$2; n=$(gzip -dc out/$f-$t/take.json.gz | grep -oE '"frames":[0-9]+' | head -1 | cut -d: -f2); d=out/f/look/$f-$t; rm -rf $d
films/target/release/films frame 5f,$((n*45/100))f,$((n*70/100))f,$((n-3))f --takes out --film $f --theme $t --shot clear -o $d >/dev/null 2>&1
magick montage -font films/media/LiberationMono-Regular.ttf -label "$f" $(ls $d/*.png | sort -V) -background "$([ "$2" = dark ] && echo '#24443a' || echo '#8fb3a6')" -resize 560x -tile 4x1 -geometry +4+4 $d.png; }
export -f one; printf '%s\n' "$@" | xargs -P4 -I{} bash -c "one {} $t"
magick $(for f in "$@"; do echo out/f/look/$f-$t.png; done) -append "$o"
