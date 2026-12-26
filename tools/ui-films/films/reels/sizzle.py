"""The sizzle reel's timeline: `python3 films/reels/sizzle.py` writes sizzle.json beside it, which
`films --reel films/reels/sizzle.json` draws. Its films are recorded with `pnpm record:plain … --theme light`.

Places are x, y and width in the 1920 × 1080 picture, and a crop is x, y, width and height in its film's own."""
import json
import os

pieces, names, hands = [], {}, []


def fit(source, to):
    """All of a film, placed so its `source` (x, y, width) lands on `to`."""
    k = to[2] / source[2]
    return (to[0] - source[0] * k, to[1] - source[1] * k, 1920 * k)


def about(place, by, x=960, y=540):
    """A place, `by` times the size about a point."""
    return (x + (place[0] - x) * by, y + (place[1] - y) * by, place[2] * by)


def moved(place, x=0, y=0):
    return (place[0] + x, place[1] + y, place[2])


def middle(crop, x, y, w):
    """A crop's place, `w` wide about a middle."""
    return (x - w / 2, y - w * crop[3] / crop[2] / 2, w)


def key(t, place, o=1, **more):
    return {'t': round(t, 4), 'x': round(place[0], 2), 'y': round(place[1], 2), 'w': round(place[2], 2), 'o': o, **more}


def piece(name, film, time, keys, crop=None, radius=0, only=None):
    names[name] = len(pieces)
    cut = crop and {'x': crop[0], 'y': crop[1], 'w': crop[2], 'h': crop[3], 'radius': radius}
    pieces.append({'film': film, 'crop': cut, 'only': only, 'keys': keys, 'time': time})


def show(place, start, end, enter=None, leave=None, comes=0.4, goes=0.3):
    """There from `start` to `end`: fading in from `enter` and out to `leave`, or where it is."""
    return [key(start, enter or place, 0), key(start + comes, place), key(end - goes, place), key(end, leave or place, 0)]


def hand(name, start, end, comes=False, goes=False):
    hands.append({'from': start, 'to': end, 'piece': names[name], 'comes': comes, 'goes': goes})


def shown(crop, place):
    """Where a crop goes, so that what it is of is where the film whole at `place` has it."""
    k = place[2] / 1920
    return (place[0] + crop[0] * k, place[1] + crop[1] * k, crop[2] * k)


# The show and the camera are always the same picture in the same place: with a control under it, or beside it.
UNDER, BESIDE, FULL = (340, 118, 1240), (60, 236, 1080), (60, 34, 1800)
BELOW = 938

# The checklist's rows: in the list, and, for the step being done, at the top above it.
LIST, TOP = fit((498, 176, 924), (406, 103, 1108)), (700, 22, 520)
TICKS = [1.6, 3.2, 4.8, 6.4]
EDGE = 9
FLIES = 0.5


def row(number):
    """A row and its shadow, and where it is in the list and at the top."""
    crop = (498 - EDGE, 176 + 149 * (number - 1) - EDGE, 924 + EDGE * 2, 133 + EDGE * 2)
    k = TOP[2] / 924
    return crop, shown(crop, LIST), (TOP[0] - EDGE * k, TOP[1] - EDGE * k, crop[2] * k)


# When each step's row starts back to the list. It is ticked there, and then the next one leaves.
HOME = [3.75, 11.15, 15.2, 20.6]
FIRST, LAST = 2.0, 24.45
TICKED, LEAVES = 0.55, 0.95
leaving = [FIRST + 0.8] + [home + LEAVES for home in HOME]


def checklist():
    clock = [(FIRST, 0.4), (HOME[0], TICKS[0] - 0.5)]
    for home, tick in zip(HOME, TICKS):
        clock += [(home + 0.05, tick - 0.45), (home + TICKED, tick), (home + LEAVES + FLIES, tick + 0.95)]
    for number in range(1, 6):
        crop, there, top = row(number)
        away = moved(there, 0, 26)
        begins, spells = FIRST, []
        for turn in range(5):
            # The rows come from the one that is there outwards, and the ones left go together.
            late = 0.03 * abs(number - (turn or 1)) + (0.05 if turn else 0)
            goes = leaving[turn]
            if number == turn:
                pass
            else:
                spells.append([key(begins + late, away, 0), key(begins + late + 0.36, there)])
            if number == turn + 1:
                ends = HOME[turn] if turn < 4 else LAST
                spells[-1] += [key(goes, there), key(goes + FLIES, top), key(ends, top)]
                if turn < 4:
                    spells[-1] += [key(ends + FLIES, there), key(leaving[turn + 1], there), key(leaving[turn + 1] + 0.26, there, 0)]
                else:
                    spells[-1] += [key(ends + 0.4, moved(top, 0, -110))]
            elif number != turn:
                spells[-1] += [key(goes, there), key(goes + 0.26, there, 0)]
            if turn < 4:
                begins = HOME[turn]
        for spell in spells:
            piece(f'row{number} at {spell[0]["t"]}', 'getstarted-steps', clock, spell, crop)


# Open the door
LOGO = fit((776, 250, 360), (560, 400, 800))
piece('logo', 'sign-in-entrance', [(0, 0.3), (0.8, 1.2), (1.3, 1.6)],
      [key(0, LOGO), key(0.8, LOGO), key(1.25, moved(about(LOGO, 0.7, 960, 400), 0, -330), 0)], only='brushed')
ACCOUNTS = fit((613, 434, 1020), (400, 234, 1120))
piece('accounts', 'sign-in-passkey', [(0.9, 0.35), (1.6, 1.25), (2.3, 2.3)], show(ACCOUNTS, 0.9, 2.25, moved(ACCOUNTS, 0, 260), moved(ACCOUNTS, 0, -120), 0.42, 0.3))
hand('accounts', 1.2, 2.05, True, True)

# Step 1
SAYS = (812, 285, 700, 64)
says = (410, 520, 1100)
piece('says', 'getstarted-connector-connects', [(2.8, 0.7), (3.25, 1.15), (3.25, 2.87), (4.2, 3.9)],
      show(says, 2.85, 4.0, moved(says, 0, 70), moved(says, 0, 50), 0.36, 0.28), SAYS)

# Step 2
FOUND = (520, 60, 890, 320)
found = middle(FOUND, 960, 540, 1400)
piece('found', 'camera-pick-found', [(4.7, 0.65), (5.45, 1.45), (6.1, 2.1)], show(found, 4.75, 5.95, moved(found, 0, 80), about(found, 0.85), 0.38, 0.28), FOUND)
hand('found', 5.05, 5.7, True, True)
GRID = (148, 75, 1624, 930)
grid = middle(GRID, 960, 590, 1560)
sync = [(5.65, 2.8), (7.8, 4.95)]
piece('sync', 'cameras-in-sync', sync, [key(5.7, about(grid, 0.85), 0), key(6.1, grid), key(6.65, grid), key(7.0, about(grid, 0.96), 0)], GRID)
ONE = (977, 558, 795, 447)
k = grid[2] / GRID[2]
one = (grid[0] + (ONE[0] - GRID[0]) * k, grid[1] + (ONE[1] - GRID[1]) * k, ONE[2] * k)
piece('one', 'cameras-in-sync', sync, [key(6.65, one), key(7.15, UNDER), key(7.3, UNDER)], ONE, 12)
camera = [(7.05, 0.65), (7.35, 1.0), (7.95, 2.18), (8.4, 3.0), (8.75, 4.48), (9.6, 6.07), (10.0, 7.22), (11.1, 8.9), (11.6, 9.3)]
PICTURE, STICK, SAVED = (434, 76, 1055, 593), (452, 690, 326, 326), (798, 686, 689, 148)
piece('camera', 'reel-camera', camera, [key(7.1, UNDER, 0), key(7.25, UNDER), key(11.1, UNDER), key(11.42, moved(about(UNDER, 0.9), 0, 40), 0)], PICTURE, 24)
stick, saved = middle(STICK, 960, BELOW + 4, 236), middle(SAVED, 960, BELOW, 900)
piece('stick', 'reel-camera', camera, show(stick, 8.1, 9.8, moved(stick, 0, 70), moved(stick, -260, 0), 0.38, 0.28), STICK)
piece('saved', 'reel-camera', camera, show(saved, 9.5, 11.4, moved(saved, 260, 0), moved(saved, 0, 60), 0.4, 0.3), SAVED, 20)
hand('camera', 7.2, 8.05, True)
hand('stick', 8.65, 9.62)
hand('saved', 9.96, 10.8, False, True)

# Step 3
CONNECT = (415, 68, 430, 350)
connect = middle(CONNECT, 520, 570, 760)
channels = [(12.1, 0.65), (12.55, 1.15), (12.85, 1.85), (12.95, 2.05), (13.35, 3.18), (13.65, 3.85), (13.75, 4.02), (14.15, 5.12), (14.42, 5.78), (14.52, 5.96), (15.4, 6.9)]
piece('connect', 'reel-channels', channels, show(connect, 12.15, 15.45, moved(connect, 0, 90), moved(connect, -80, 0), 0.36, 0.28), CONNECT)
# Each comes out across from the button that connected it.
for number, comes in enumerate([12.93, 13.73, 14.5]):
    CHANNEL = (405, 512 + 176 * number, 560, 126)
    there = middle(CHANNEL, 1420, connect[1] + (41 + 127.5 * number) * connect[2] / 430, 800)
    piece(f'channel{number}', 'reel-channels', channels, show(there, comes, 15.5, moved(there, -260, 0), moved(there, 80, 0), 0.4, 0.28), CHANNEL)
hand('connect', 12.45, 14.7, True, True)

# Step 4
SHOW, MENU, SLOTS, LAYER = (134, 184, 928, 522), (1403, 345, 390, 645), (1078, 349, 723, 429), (1091, 165, 697, 119)
desk = [(16.1, 0.85), (16.6, 1.18), (16.8, 1.6), (17.25, 2.32), (17.35, 2.42), (17.35, 3.05), (17.95, 4.22), (18.6, 5.32), (18.8, 5.65), (19.55, 7.32), (19.8, 7.75), (20.9, 8.6)]
piece('show', 'reel-show', desk, [key(16.15, moved(BESIDE, 0, 80), 0), key(16.55, BESIDE), key(18.8, BESIDE), key(19.35, UNDER), key(20.55, UNDER), key(20.87, moved(about(UNDER, 0.9), 0, 40), 0)], SHOW, 22)
menu, slots, layer = middle(MENU, 1530, 540, 500), middle(SLOTS, 1530, 540, 740), middle(LAYER, 960, BELOW, 1000)
piece('slots', 'reel-show', desk, show(slots, 17.3, 19.1, None, moved(slots, 120, 0), 0.3, 0.3), SLOTS)
# It goes as it was when pressed.
piece('menu', 'reel-show', [at for at in desk if at[0] < 17.35] + [(17.32, 2.36)], show(menu, 16.4, 17.52, moved(menu, 0, -40), menu, 0.32, 0.18), MENU)
piece('layer', 'reel-show', desk, show(layer, 19, 20.82, moved(layer, 0, 80), moved(layer, 0, 60), 0.38, 0.3), LAYER)
hand('menu', 16.72, 17.32, True)
hand('slots', 17.9, 18.75)
hand('layer', 19.5, 20.2, False, True)

# Step 5
STREAM, PATH = (320, 68, 410, 68), (355, 520, 825, 300)
stream, path = middle(STREAM, 960, 290, 860), middle(PATH, 960, 680, 1500)
piece('stream', 'output-to-three', [(21.4, 0.2), (23.6, 1.8)], show(stream, 21.6, 23.24, moved(stream, 0, 80), moved(stream, 0, -50), 0.38, 0.28), STREAM)
piece('path', 'output-to-three', [(21.4, 0.2), (23.6, 1.8)],
      [key(21.72, path, wipe=0), key(22.25, path, ease=[0.4, 0, 0.3, 1]), key(22.96, path), key(23.24, moved(path, 0, 50), 0)], PATH)
# With no step at the top, there is room for a larger control.
RAISED = (340, 40, 1240)
goes_on = [(23, 8.3), (25.35, 9.6), (25.6, 10.2), (26.35, 11.5), (26.55, 11.76), (26.9, 12.2), (28.1, 13.4)]
SIGNAL = (705, 330, 1075, 375)
signal, MAIN = middle(SIGNAL, 960, 540, 1740), (440, 312)
piece('live', 'reel-show', goes_on, [key(23.1, moved(UNDER, 0, 80), 0), key(23.5, UNDER), key(25.35, UNDER), key(25.8, RAISED), key(26.52, RAISED), key(27.05, FULL), key(27.4, FULL), key(27.85, (MAIN[0] - 90, MAIN[1] - 50, 180), 0)], SHOW, 22)
LIVE = (132, 462, 625, 50)
live = middle(LIVE, 960, BELOW, 1000)
piece('viewers', 'channel-live', [(23.2, 0.8), (23.6, 1.22), (23.9, 2.32), (24.2, 3.42), (24.7, 4.1)], show(live, 23.25, 24.7, moved(live, 0, 70), moved(live, 0, -40), 0.36, 0.28), LIVE)
READY = (800, 405, 320, 70)
ready = middle(READY, 960, BELOW + 5, 800)
piece('ready', 'getstarted-finished', [(23.6, 0.5), (25.9, 1)], show(ready, 24.48, 25.62, moved(ready, 0, 70), moved(ready, 0, -40), 0.36, 0.28), READY)
PROMPT = (1125, 785, 655, 200)
prompt = middle(PROMPT, 960, 910, 960)
piece('prompt', 'reel-show', [at for at in goes_on if at[0] <= 26.35] + [(26.45, 11.57)], show(prompt, 25.42, 26.65, moved(prompt, 0, 70), moved(prompt, 0, 60), 0.38, 0.2), PROMPT)
hand('prompt', 25.8, 26.48, True, True)

# And then it runs
piece('signal', 'signal-status', [(27.45, 0.45), (28.1, 0.92), (28.85, 3.55), (29.6, 4.4)], show(signal, 27.45, 29.6, about(signal, 1.5, *MAIN), about(signal, 0.85), 0.5, 0.3), SIGNAL)
RUNS = fit((604, 408, 711), (410, 340, 1100))
piece('runs', 'agent-run-in-background', [(29.25, 0.6), (29.8, 1.15), (29.92, 1.3), (30.2, 1.9), (30.2, 4.4), (31, 4.9)], show(RUNS, 29.35, 30.95, moved(RUNS, 0, 100), RUNS, 0.4, 0.3))
hand('runs', 29.58, 30.25, True, True)

# Logo: the green light becomes it.
MARK, light = fit((558, 400, 799), (460, 368, 1000)), fit((558, 400, 799), (744, 380, 32))
piece('mark', 'brand-mark-sways', [(30.5, 2.8), (32.9, 5.2)], [key(30.55, light, 0), key(30.68, light), key(31.35, MARK), key(34, MARK)])

checklist()

reel = {'seconds': 32.6, 'background': [255, 255, 255, 1], 'theme': 'light', 'pieces': pieces, 'pointer': sorted(hands, key=lambda h: h['from'])}
for name, number in names.items():
    times = [k['t'] for k in pieces[number]['keys']]
    assert times == sorted(times), f'{name}: {times}'
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sizzle.json')
json.dump(reel, open(out, 'w'), ensure_ascii=False, indent=1)
