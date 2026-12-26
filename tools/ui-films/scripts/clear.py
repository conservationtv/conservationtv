"""How far a clear film (out/films/<take>-clear.mov) is from its lossless frames once laid over something.

    clear.py camera-card-light [--frame 200] [--film <path>]

Lays the film's frame and the lossless one over white, black and blue, as straight alpha, and prints the largest and the
mean difference (of 255), the share of pixels off by more than 8, and how much of the frame is wholly clear.
"""
import argparse
import subprocess
import tempfile
from pathlib import Path

import numpy
from PIL import Image

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument('take')
parser.add_argument('--frame', type=int, default=200)
parser.add_argument('--film')
args = parser.parse_args()
film = args.film or root / 'out/films' / f'{args.take}-clear.mov'
name, theme = args.take.rsplit('-', 1)
with tempfile.TemporaryDirectory() as folder:
    subprocess.run([root / 'films/target/release/films', 'frame', f'{args.frame}f', '--takes', root / 'out', '--film', name, '--theme', theme,
                    '--shot', 'clear', '--scale', '2', '-o', folder], check=True, capture_output=True)
    lossless = Image.open(next(Path(folder).glob('*.png'))).convert('RGBA')
    decoded = f'{folder}/decoded.png'
    subprocess.run(['ffmpeg', '-v', 'error', '-ss', str((max(args.frame - 0.5, 0)) / 60), '-i', film, '-frames:v', '1',
                    '-vf', 'scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=rgba', decoded], check=True)
    pair = [numpy.asarray(image, dtype=numpy.float32) for image in (lossless, Image.open(decoded).convert('RGBA'))]
clear = (pair[1][..., 3] == 0).mean() * 100
for ground, color in {'white': (255, 255, 255), 'black': (0, 0, 0), 'blue': (48, 80, 160)}.items():
    a, b = (p[..., :3] * p[..., 3:] / 255 + numpy.array(color) * (1 - p[..., 3:] / 255) for p in pair)
    off = numpy.abs(a - b).max(axis=2)
    print(f'{args.take} {args.frame} over {ground}: max {off.max():.0f}, mean {off.mean():.3f}, off {(off > 8).mean() * 100:.3f}%, clear {clear:.0f}%')
