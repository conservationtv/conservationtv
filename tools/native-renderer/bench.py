"""Measure a running agent tree or drive an isolated native renderer."""
import argparse
import collections
import json
import os
import statistics
import subprocess
import time


def sample(root):
    rows = {}
    ps = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,time=,rss=,comm='], text=True)
    for line in ps.splitlines():
        pid, parent, cpu, rss, command = line.split(None, 4)
        name = os.path.basename(command)
        if name in ('rustc', 'cargo', 'rust-lld'):
            raise RuntimeError('Rust build detected, discard this run')
        seconds = 0
        for part in cpu.split(':'):
            seconds = seconds * 60 + float(part)
        rows[int(pid)] = int(parent), seconds, int(rss), name
    tree = {root}
    while True:
        children = {pid for pid, row in rows.items() if row[0] in tree}
        if children <= tree:
            break
        tree.update(children)
    return {pid: rows[pid] for pid in tree}


def measure(root, seconds, tick=None):
    initial = sample(root)
    start = time.monotonic()
    memory = collections.defaultdict(list)
    for i in range(seconds):
        if tick:
            tick(i)
        time.sleep(max(0, start + i + 1 - time.monotonic()))
        current = sample(root)
        if initial.keys() != current.keys():
            raise RuntimeError('Process tree changed, discard this run')
        totals = collections.Counter()
        for _, _, rss, name in current.values():
            totals[name] += rss
        for name, rss in totals.items():
            memory[name].append(rss / 1024)
    elapsed = time.monotonic() - start
    cpu = collections.Counter()
    for pid, (_, used, _, name) in current.items():
        cpu[name] += 100 * (used - initial[pid][1]) / elapsed
    return {name: dict(cpu=round(cpu[name], 2), medianMiB=round(statistics.median(values), 1),
                       peakMiB=round(max(values), 1)) for name, values in memory.items()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pid', type=int, required=True)
    parser.add_argument('--seconds', type=int, default=20)
    args = parser.parse_args()
    print(json.dumps(measure(args.pid, args.seconds), indent=2))
