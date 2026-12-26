"""Writes interactions/README.md, the readable list, from interactions/interactions.json."""
import json
from collections import Counter, OrderedDict
from pathlib import Path

folder = Path(__file__).resolve().parent.parent / 'interactions'
entries = json.loads((folder / 'interactions.json').read_text())
apps = {'studio': 'Studio', 'desktop': 'Desktop agent', 'simulator': 'Camera Simulator', 'shared': 'Shared controls', 'cross-app': 'Across apps'}
sizes = Counter(entry['difficulty'] for entry in entries)
filmed = [entry for entry in entries if entry.get('film')]

lines = [
    '# Interactions that could be recreated',
    '',
    f'{len(entries)} in all, read out of the source. Size is the work to recreate one: {sizes["S"]} small (S), {sizes["M"]} medium (M), {sizes["L"]} large (L). '
    f'{len(filmed)} are filmed so far, marked with their film. Made from `interactions.json` by `scripts/interactions.py`; '
    'that also has each one\'s steps, variants and source lines.',
    '',
]
groups = OrderedDict()
for entry in entries:
    groups.setdefault(entry['app'], OrderedDict()).setdefault(entry['area'], []).append(entry)
cell = lambda text: str(text or '').replace('|', '\\|').replace('\n', ' ')
for app, areas in groups.items():
    lines += [f'## {apps[app]} ({sum(map(len, areas.values()))})', '']
    for area, found in areas.items():
        lines += [f'### {area} ({len(found)})', '', '| Interaction | Set off by | How it moves | Size |', '| --- | --- | --- | --- |']
        for entry in found:
            name = cell(entry['name']) + (f' **(filmed: `{entry["film"]}`)**' if entry.get('film') else '')
            lines.append(f'| {name} | {cell(entry["trigger"])} | {cell(entry["motion"])} | {entry["difficulty"]} |')
        lines.append('')
(folder / 'README.md').write_text('\n'.join(lines))
print(len(entries), dict(sizes), {app: sum(map(len, areas.values())) for app, areas in groups.items()})
