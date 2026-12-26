#!/bin/sh
# all.sh [stage|clear] [film…]: draws films, every one recorded if none is named, in both themes. JOBS at a time (2 unless
# set: each takes 1.5 GB in 4K), into $FILMS or out/films/. One already drawn since it was recorded is left as it is.
cd "$(dirname "$0")/.." || exit 1
shot=${1:-stage}
[ $# -eq 0 ] || shift
if [ $# -eq 0 ]; then
  for take in out/*-light/take.json.gz; do
    film=${take#out/}
    set -- "$@" "${film%-light/take.json.gz}"
  done
fi
for film; do
  printf '%s\n' "$film light $shot" "$film dark $shot"
done | xargs -P "${JOBS:-2}" -L 1 scripts/render.sh
