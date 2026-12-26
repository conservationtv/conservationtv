#!/bin/sh
# render.sh <film> <theme> [shot]: draws a film into $FILMS, or out/films/. The shot is stage (isolated, 16:9), clear (the
# same on a transparent background, as 4K ProRes 4444, to lay over something else) or plain (the whole page, as recorded).
cd "$(dirname "$0")/.." || exit 1
folder=${FILMS:-out/films}
case ${3:-stage} in
  stage) file=$1-$2.mp4 scale=1 ;;
  clear) file=$1-$2-clear.mov scale=2 ;;
  *) file=$1-$2-$3.mp4 scale=1 ;;
esac
[ -z "$(find "$folder/$file" -newer "out/$1-$2/take.json.gz" 2>/dev/null)" ] || exit 0
mkdir -p "$folder"
# Neither the disk the system is on nor the one the films go to is filled: under 20 GB free on the first, or KEEP GB (20 unless
# set) on the second, nothing is drawn, and 255 has all.sh begin no more.
free() { df -Pk "$1" | awk 'NR == 2 { print int($4 / 1048576) }'; }
if [ "$(free "$HOME")" -lt 20 ] || [ "$(free "$folder")" -lt "${KEEP:-20}" ]; then
  echo "stopped before $1 $2: $(free "$HOME") GB free on the system's disk, $(free "$folder") GB in $folder" >&2
  exit 255
fi
# Under another name until it is whole, so one cut short is never taken for a film.
part=$folder/part-$file
# The player leaves what it renders in pieces, hundreds of megabytes a film, wherever temporary files go: here, and no longer
# than the film takes, as the disk the system is on may have no room for them.
pieces=$part.pieces
trap 'rm -rf "$pieces"' EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$pieces"
if TMPDIR=$(cd "$pieces" && pwd) films/target/release/films render --takes out --film "$1" --theme "$2" --shot "${3:-stage}" --scale $scale -o "$part" >"$part.log" 2>&1; then
  mv "$part" "$folder/$file" && rm "$part.log" && echo "$file"
else
  echo "$1 $2 failed: $part.log" >&2
  exit 1
fi
