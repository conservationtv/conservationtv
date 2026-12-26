#!/bin/sh
# checker.sh <film>: its clear films, light and dark, side by side on a checkerboard, at out/clear/<film>.mp4, to look through.
cd "$(dirname "$0")/.." || exit 1
# Shrunk as premultiplied, or the clear pixels' black shows round pale edges.
mkdir -p out/clear
board="if(mod(floor(X/30)+floor(Y/30),2),238,252)"
ffmpeg -v error -y -i "out/films/$1-light-clear.mov" -i "out/films/$1-dark-clear.mov" -filter_complex "
  color=white:s=960x540:r=60,format=gbrp,geq=r='$board':g='$board':b='$board',trim=end_frame=1,loop=-1:1,split[a][b];
  [b]lutrgb=r=val/6:g=val/6:b=val/6[c];[a][c]hstack[bg];
  [0:v]format=gbrap,premultiply=inplace=1,scale=960:540:flags=area,unpremultiply=inplace=1[l];[1:v]format=gbrap,premultiply=inplace=1,scale=960:540:flags=area,unpremultiply=inplace=1[d];
  [bg][l]overlay=0:0:shortest=1:format=gbrp[x];[x][d]overlay=960:0:shortest=1:format=gbrp,setparams=range=pc,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p" \
  -c:v libx264 -crf 16 -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -movflags +faststart "out/clear/$1.mp4"
