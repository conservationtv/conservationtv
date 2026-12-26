"""How far a film is from its recording, frame by frame.

    compare.py new-menu-light [--step 1] [--range 70:110] [--worst 3]

Take the recording with `pnpm record --check`, which keeps every twelfth frame. Draws every so many of those and compares each with the recording's, lossless both.
Prints the PSNR and the share of pixels that are visibly off (more than 24 of 255 in a channel) at each sampled frame,
and writes the worst as recording | film | difference to out/compare/.
"""
import argparse
import subprocess
from multiprocessing import Pool
from pathlib import Path

import numpy
from PIL import Image

root = Path(__file__).resolve().parent.parent


def load(path):
    return numpy.asarray(Image.open(path).convert('RGB'), dtype=numpy.int16)


def measure(job):
    index, recording, drawn = job
    off = numpy.abs(load(recording) - load(drawn))
    mse = float((off.astype(numpy.float32) ** 2).mean())
    return index, 99.0 if mse == 0 else 10 * numpy.log10(65025 / mse), float((off.max(axis=2) > 24).mean() * 100)


def draw(take, frames, folder):
    film, theme = take.rsplit('-', 1)
    if frames:
        times = ','.join(f'{i}f' for i in frames)
        command = [root / 'films/target/release/films', 'frame', times, '--takes', root / 'out', '--film', film, '--theme', theme, '--shot', 'plain', '-o', folder]
        subprocess.run(command, check=True, capture_output=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('take')
    parser.add_argument('--step', type=int, default=1)
    parser.add_argument('--range', default=':')
    parser.add_argument('--worst', type=int, default=3)
    args = parser.parse_args()
    recorded = root / 'out' / args.take
    drawn = root / 'out' / 'compare' / args.take
    drawn.mkdir(parents=True, exist_ok=True)
    first, last = args.range.split(':')
    kept = sorted(int(path.stem) for path in recorded.glob('[0-9]*.png'))
    frames = [frame for frame in kept[:: args.step] if int(first or 0) <= frame < int(last or 1e9)]
    with Pool(3) as pool:
        pool.starmap(draw, [(args.take, frames[i::3], drawn) for i in range(3)])
        jobs = [(i, recorded / f'{i:05}.png', drawn / f'{i}f.png') for i in frames]
        found = pool.map(measure, jobs)
    psnr = [p for _, p, _ in found]
    print(f'{args.take}: {len(found)} frames, PSNR mean {numpy.mean(psnr):.1f} min {min(psnr):.1f} dB, off {numpy.mean([o for *_, o in found]):.3f}% max {max(o for *_, o in found):.3f}%')
    print('  ' + ' '.join(f'{i}:{p:.0f}/{o:.2f}' for i, p, o in found))
    for index, *_ in sorted(found, key=lambda each: each[1])[: args.worst]:
        a, b = load(recorded / f'{index:05}.png'), load(dict((j[0], j[2]) for j in jobs)[index])
        diff = numpy.clip(numpy.abs(a - b) * 4, 0, 255)
        Image.fromarray(numpy.concatenate([a, b, diff], axis=1).astype(numpy.uint8)).save(root / 'out' / 'compare' / f'{args.take}-{index:05}.png')
