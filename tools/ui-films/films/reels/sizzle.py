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
FLIES = 0.6


def row(number):
    """A row and its shadow, and where it is in the list and at the top."""
    crop = (498 - EDGE, 176 + 149 * (number - 1) - EDGE, 924 + EDGE * 2, 133 + EDGE * 2)
    k = TOP[2] / 924
    return crop, shown(crop, LIST), (TOP[0] - EDGE * k, TOP[1] - EDGE * k, crop[2] * k)


# When each step's row starts back to the list. It is ticked there, and then the next one leaves.
HOME = [5.45, 16.75, 20.35, 27.95]
FIRST, LAST = 2.8, 33.5
TICKED, LEAVES = 0.7, 1.4
leaving = [FIRST + 1.05] + [home + LEAVES for home in HOME]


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
            late = 0.045 * abs(number - (turn or 1)) + (0.05 if turn else 0)
            goes = leaving[turn]
            if number == turn:
                pass
            else:
                spells.append([key(begins + late, away, 0), key(begins + late + 0.45, there)])
            if number == turn + 1:
                ends = HOME[turn] if turn < 4 else LAST
                spells[-1] += [key(goes, there), key(goes + FLIES, top), key(ends, top)]
                if turn < 4:
                    spells[-1] += [key(ends + FLIES, there), key(leaving[turn + 1], there), key(leaving[turn + 1] + 0.3, there, 0)]
                else:
                    spells[-1] += [key(ends + 0.4, moved(top, 0, -110))]
            elif number != turn:
                spells[-1] += [key(goes, there), key(goes + 0.3, there, 0)]
            if turn < 4:
                begins = HOME[turn]
        for spell in spells:
            piece(f'row{number} at {spell[0]["t"]}', 'getstarted-steps', clock, spell, crop)


# Open the door
LOGO = fit((776, 250, 360), (560, 400, 800))
piece('logo', 'sign-in-entrance', [(0, 0.15), (1.1, 1.15), (1.7, 1.6)],
      [key(0, LOGO), key(1.15, LOGO), key(1.7, moved(about(LOGO, 0.7, 960, 400), 0, -330), 0)], only='brushed')
ACCOUNTS = fit((613, 434, 1020), (400, 234, 1120))
piece('accounts', 'sign-in-passkey', [(1.15, 0.35), (2.2, 1.25), (3.2, 2.4)], show(ACCOUNTS, 1.27, 3.1, moved(ACCOUNTS, 0, 260), moved(ACCOUNTS, 0, -120), 0.55, 0.35))
hand('accounts', 1.6, 2.85, True, True)

# Step 1
SAYS = (812, 285, 700, 64)
says = (410, 520, 1100)
piece('says', 'getstarted-connector-connects', [(3.9, 0.7), (4.75, 1.25), (4.75, 2.87), (6.0, 3.9)],
      show(says, 3.95, 5.85, moved(says, 0, 70), moved(says, 0, 50), 0.45, 0.35), SAYS)

# Step 2
FOUND = (520, 60, 890, 320)
found = middle(FOUND, 960, 540, 1400)
piece('found', 'camera-pick-found', [(7.05, 0.6), (8.0, 1.45), (9.0, 2.2)], show(found, 6.95, 8.8, moved(found, 0, 80), about(found, 0.85), 0.5, 0.35), FOUND)
hand('found', 7.5, 8.35, True, True)
GRID = (148, 75, 1624, 930)
grid = middle(GRID, 960, 590, 1560)
piece('sync', 'cameras-in-sync', [(8.45, 2.8), (11, 5.35)],
      [key(8.45, about(grid, 0.85), 0), key(8.95, grid), key(9.95, grid), key(10.35, about(grid, 0.96), 0)], GRID)
ONE = (977, 558, 795, 447)
k = grid[2] / GRID[2]
one = (grid[0] + (ONE[0] - GRID[0]) * k, grid[1] + (ONE[1] - GRID[1]) * k, ONE[2] * k)
piece('one', 'cameras-in-sync', [(8.45, 2.8), (11, 5.35)], [key(9.95, one), key(10.55, UNDER), key(10.75, UNDER)], ONE, 12)
camera = [(10.5, 0.6), (10.95, 1.0), (11.85, 2.18), (12.5, 3.0), (13.15, 4.48), (14.4, 6.07), (15.1, 7.22), (16.7, 8.95), (17.2, 9.3)]
PICTURE, STICK, SAVED = (434, 76, 1055, 593), (452, 690, 326, 326), (798, 686, 689, 148)
piece('camera', 'reel-camera', camera, [key(10.5, UNDER, 0), key(10.7, UNDER), key(16.7, UNDER), key(17.1, moved(about(UNDER, 0.9), 0, 40), 0)], PICTURE, 24)
stick, saved = middle(STICK, 960, BELOW + 4, 236), middle(SAVED, 960, BELOW, 900)
piece('stick', 'reel-camera', camera, show(stick, 12.3, 14.75, moved(stick, 0, 70), moved(stick, -260, 0), 0.45, 0.35), STICK)
piece('saved', 'reel-camera', camera, show(saved, 14.4, 17.05, moved(saved, 260, 0), moved(saved, 0, 60), 0.5, 0.35), SAVED, 20)
hand('camera', 10.8, 12.0, True)
hand('stick', 13.05, 14.45)
hand('saved', 15.05, 16.3, False, True)

# Step 3
BUTTON, NAME = (194, 311, 428, 98), (165, 580, 660, 155)
twitch = [(18.15, 0.75), (18.95, 1.25), (19.05, 1.42), (19.3, 2.3), (19.5, 2.56), (20.6, 3.2)]
button, name = middle(BUTTON, 960, 400, 700), middle(NAME, 960, 690, 1060)
piece('button', 'getstarted-connect-twitch', twitch, show(button, 18.2, 20.7, moved(button, 0, 80), moved(button, 0, 50), 0.5, 0.35), BUTTON)
piece('name', 'getstarted-connect-twitch', twitch, show(name, 19.35, 20.75, moved(name, 0, -60), moved(name, 0, 60), 0.45, 0.35), NAME)
hand('button', 18.6, 19.9, True, True)

# Step 4
SHOW, MENU, SLOTS, LAYER = (134, 184, 928, 522), (1403, 345, 390, 645), (1078, 349, 723, 429), (1091, 165, 697, 119)
desk = [(21.75, 0.85), (22.65, 1.18), (22.95, 1.6), (23.55, 2.32), (23.65, 2.42), (23.65, 3.05), (24.45, 4.22), (25.4, 5.32), (25.7, 5.65), (26.6, 7.32), (26.9, 7.75), (28.4, 8.6)]
piece('show', 'reel-show', desk, [key(21.8, moved(BESIDE, 0, 80), 0), key(22.3, BESIDE), key(25.75, BESIDE), key(26.4, UNDER), key(27.9, UNDER), key(28.3, moved(about(UNDER, 0.9), 0, 40), 0)], SHOW, 22)
menu, slots, layer = middle(MENU, 1530, 540, 500), middle(SLOTS, 1530, 540, 740), middle(LAYER, 960, BELOW, 1000)
piece('slots', 'reel-show', desk, show(slots, 23.6, 26.1, None, moved(slots, 120, 0), 0.35, 0.35), SLOTS)
# It goes as it was when pressed.
piece('menu', 'reel-show', [at for at in desk if at[0] < 23.65] + [(23.6, 2.36)], show(menu, 22.35, 23.85, moved(menu, 0, -40), menu, 0.4, 0.2), MENU)
piece('layer', 'reel-show', desk, show(layer, 26.0, 28.25, moved(layer, 0, 80), moved(layer, 0, 60), 0.45, 0.35), LAYER)
hand('menu', 22.8, 23.62, True)
hand('slots', 24.4, 25.6)
hand('layer', 26.55, 27.5, False, True)

# Step 5
STREAM, PATH = (139, 82, 492, 72), (185, 432, 1560, 262)
stream, path = middle(STREAM, 960, 330, 931), middle(PATH, 960, 660, 1700)
piece('stream', 'output-choose-agent', [(29.5, 1.95), (30.2, 2.5), (30.4, 2.75), (32.0, 3.6)], show(stream, 29.4, 31.75, moved(stream, 0, 80), moved(stream, 0, -50), 0.5, 0.35), STREAM)
piece('path', 'output-choose-agent', [(29.5, 3.0), (32.0, 3.2)],
      [key(29.75, path, wipe=0), key(30.75, path, ease=[0.4, 0, 0.3, 1]), key(31.4, path), key(31.75, moved(path, 0, 50), 0)], PATH)
# With no step at the top, there is room for a larger control.
RAISED = (340, 40, 1240)
goes_on = [(31.4, 8.3), (34.95, 9.6), (35.3, 10.2), (36.35, 11.5), (36.6, 11.76), (37.0, 12.2), (38.2, 13.4)]
SIGNAL = (705, 330, 1075, 375)
signal, MAIN = middle(SIGNAL, 960, 540, 1740), (440, 312)
piece('live', 'reel-show', goes_on, [key(31.45, moved(UNDER, 0, 80), 0), key(31.95, UNDER), key(34.95, UNDER), key(35.55, RAISED), key(36.55, RAISED), key(37.15, FULL), key(37.75, FULL), key(38.25, (MAIN[0] - 90, MAIN[1] - 50, 180), 0)], SHOW, 22)
CHANNEL = (132, 462, 625, 50)
channel = middle(CHANNEL, 960, BELOW, 1000)
piece('channel', 'channel-live', [(31.6, 0.8), (32.2, 1.22), (32.65, 2.32), (33.05, 3.42), (33.9, 4.1)], show(channel, 31.7, 33.8, moved(channel, 0, 70), moved(channel, 0, -40), 0.45, 0.35), CHANNEL)
READY = (800, 405, 320, 70)
ready = middle(READY, 960, BELOW + 5, 800)
piece('ready', 'getstarted-finished', [(33, 0.5), (35.3, 1)], show(ready, 33.55, 35.35, moved(ready, 0, 70), moved(ready, 0, -40), 0.45, 0.35), READY)
PROMPT = (1125, 785, 655, 200)
prompt = middle(PROMPT, 960, 910, 960)
piece('prompt', 'reel-show', [at for at in goes_on if at[0] <= 36.35] + [(36.45, 11.57)], show(prompt, 35.1, 36.75, moved(prompt, 0, 70), moved(prompt, 0, 60), 0.45, 0.25), PROMPT)
hand('prompt', 35.6, 36.5, True, True)

# And then it runs
piece('signal', 'signal-status', [(37.8, 0.45), (38.6, 0.92), (39.6, 3.55), (40.6, 4.4)], show(signal, 37.8, 40.5, about(signal, 1.5, *MAIN), about(signal, 0.85), 0.6, 0.35), SIGNAL)
RUNS = fit((604, 408, 711), (410, 340, 1100))
piece('runs', 'agent-run-in-background', [(40.1, 0.55), (40.85, 1.15), (41.0, 1.3), (41.4, 1.9), (41.4, 4.4), (42.4, 4.9)], show(RUNS, 40.2, 42.3, moved(RUNS, 0, 100), RUNS, 0.5, 0.35))
hand('runs', 40.55, 41.5, True, True)

# Logo: the green light becomes it.
MARK, light = fit((558, 400, 799), (460, 368, 1000)), fit((558, 400, 799), (744, 380, 32))
piece('mark', 'brand-mark-sways', [(41.8, 2.8), (44.4, 5.4)], [key(41.85, light, 0), key(42.0, light), key(42.75, MARK), key(45, MARK)])

checklist()

reel = {'seconds': 44.2, 'background': [255, 255, 255, 1], 'theme': 'light', 'pieces': pieces, 'pointer': sorted(hands, key=lambda h: h['from'])}
for name, number in names.items():
    times = [k['t'] for k in pieces[number]['keys']]
    assert times == sorted(times), f'{name}: {times}'
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sizzle.json')
json.dump(reel, open(out, 'w'), ensure_ascii=False, indent=1)
