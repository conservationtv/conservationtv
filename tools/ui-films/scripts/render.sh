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
# Under another name until it is whole, so one cut short is never taken for a film.
part=$folder/part-$file
if films/target/release/films render --takes out --film "$1" --theme "$2" --shot "${3:-stage}" --scale $scale -o "$part" >"$part.log" 2>&1; then
  mv "$part" "$folder/$file" && rm "$part.log" && echo "$file"
else
  echo "$1 $2 failed: $part.log" >&2
  exit 1
fi
