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


# The checklist, always in one place, and the middle of each of its rows there.
LIST = fit((498, 176, 924), (406, 103, 1108))
ROW = [182, 361, 539, 718, 897]
# The show's picture: with something under it, and alone.
WITH, ALONE = (280, 60, 1360), (180, 101, 1560)
PICTURE = (135, 137, 930, 523)


def checklist(step, start, end, ticks, back=True):
    """The list pulls back from the step before, ticks it at `ticks`, and is pushed into at the next."""
    after = 1.6 * (step - 1)
    piece(f'list{step}', 'getstarted-steps', [(start, after - ticks + start), (end, after - ticks + end)],
          show(LIST, start, end, about(LIST, 1.25, 960, ROW[step - 2]) if back else None, about(LIST, 1.4, 960, ROW[step - 1]), 0.4, 0.35))


# Open the door
LOGO = fit((776, 250, 360), (560, 400, 800))
piece('logo', 'sign-in-entrance', [(0, 0.05), (1.1, 1.05), (1.7, 1.6)],
      [key(0, LOGO), key(1.3, LOGO), key(1.65, moved(about(LOGO, 0.8, 960, 400), 0, -260), 0)], only='brushed')
ACCOUNTS = fit((613, 434, 1020), (400, 234, 1120))
piece('accounts', 'sign-in-passkey', [(1.35, 0.35), (2.2, 1.25), (3.3, 2.4)], show(ACCOUNTS, 1.35, 3.3, moved(ACCOUNTS, 0, 220), about(ACCOUNTS, 0.85)))
hand('accounts', 1.6, 2.95, True, True)

# Step 1
piece('list1', 'getstarted-steps', [(3.05, 0.2), (4.7, 1.3)], show(LIST, 3.05, 4.7, about(LIST, 1.15), None, 0.4, 0.35))
CONNECTOR = (498, 176, 924, 133)
row, there = (406, 103, 1108), middle(CONNECTOR, 960, 420, 959)
piece('row1', 'getstarted-steps', [(4.4, 0.5)],
      [key(4.35, row, 0), key(4.42, row), key(4.85, there), key(5.85, there), key(6.2, row), key(6.4, row), key(6.41, row, 0)], CONNECTOR, 25)
SAYS = (812, 285, 700, 64)
says = (480, 600, 1148)
piece('says', 'getstarted-connector-connects', [(4.6, 0.7), (5.15, 1.25), (5.15, 2.87), (6.2, 3.9)],
      show(says, 4.6, 6.15, moved(says, 0, 60), moved(says, 0, -60), 0.35, 0.25), SAYS)

# Step 2
piece('list2', 'getstarted-steps', [(6.05, 1.1), (7.35, 2.4)], show(LIST, 6.05, 7.35, None, about(LIST, 1.4, 960, ROW[1]), 0.3, 0.35))
FOUND = fit((420, 60, 1080), (130, 90, 1660))
piece('found', 'camera-pick-found', [(7.1, 0.7), (8.0, 1.45), (9.0, 2.6)], show(FOUND, 7.1, 9.0, about(FOUND, 0.75, 960, ROW[1]), about(FOUND, 0.8)))
hand('found', 7.5, 8.6, True, True)
BIG = (72, 40, 1776)
SYNC = fit((148, 75, 1624), (150, 80, 1620))
into = fit((977, 558, 795), BIG)
piece('sync', 'cameras-in-sync', [(8.75, 3.0), (10.8, 5.05)],
      [key(8.75, about(SYNC, 1.15), 0), key(9.2, SYNC), key(10.15, SYNC), key(10.65, into), key(10.8, into)])
SMALL = (415, 58, 1090)
box = [fit((135, 76, 1650), at) for at in (BIG, SMALL)]
piece('box', 'camera-box', [(10.6, 0.75), (10.95, 1.2), (11.75, 2.35), (11.9, 2.62), (12.75, 3.6)],
      [key(10.6, box[0], 0), key(10.75, box[0]), key(12.55, box[0]), key(13.0, box[1])])
hand('box', 10.8, 12.5, True)
steer = [fit((433, 76, 1055), at) for at in (BIG, SMALL)]
piece('steer', 'camera-steer', [(12.55, 0.75), (13.0, 1.05), (14.0, 2.35), (14.25, 2.6)],
      [key(12.55, steer[0], 0), key(13.0, steer[1]), key(14.25, steer[1])])
hand('steer', 12.95, 13.85)
PICTURED, KNOB = (433, 76, 1055, 593), (760, 672, 400, 390)
knob = (steer[1][0] + KNOB[0] * steer[1][2] / 1920, steer[1][1] + KNOB[1] * steer[1][2] / 1920, KNOB[2] * steer[1][2] / 1920)
piece('stick', 'camera-joystick', [(14.0, 1.75), (15.4, 3.1)], show(SMALL, 14.0, 15.55, goes=0.05, comes=0.25), PICTURED)
piece('knob', 'camera-joystick', [(14.0, 1.75), (15.4, 3.1)], show(knob, 14.0, 15.35, leave=moved(knob, 0, 60), goes=0.25, comes=0.25), KNOB)
hand('stick', 14.3, 15.0)
preset = fit((432, 76, 1056), SMALL)
flights = [(15.2, 0.95), (15.6, 1.35), (15.8, 1.6), (15.9, 2.1), (16.6, 3.35), (16.65, 3.7), (16.95, 4.25), (17.05, 4.4), (17.2, 5.0), (18.0, 6.5)]
piece('preset', 'preset-go', flights, [key(15.2, SMALL, 0), key(15.5, SMALL), key(18.4, SMALL)], (432, 76, 1056, 594))
SAVED = (560, 670, 800, 350)
saved = (preset[0] + SAVED[0] * preset[2] / 1920, preset[1] + SAVED[1] * preset[2] / 1920, SAVED[2] * preset[2] / 1920)
piece('saved', 'preset-go', flights, [key(15.2, saved, 0), key(15.5, saved), key(17.85, saved), key(18.15, moved(saved, 0, 80), 0)], SAVED)
hand('preset', 15.5, 17.7)
NIGHT, LAMP = (145, 299, 563, 317), (125, 735, 850, 120)
lamp = middle(LAMP, 960, 945, 1130)
night = [(17.85, 1.85), (18.65, 2.63), (19.6, 3.5)]
piece('night', 'camera-ir-light', night, [key(17.85, SMALL, 0), key(18.3, WITH), key(19.25, WITH), key(19.55, about(WITH, 0.8, 960, ROW[2]), 0)], NIGHT, 11)
piece('lamp', 'camera-ir-light', night, show(lamp, 18.0, 19.5, moved(lamp, 0, 90), about(lamp, 0.8, 960, ROW[2]), 0.35), LAMP)
hand('lamp', 18.4, 19.15, False, True)

# Step 3
checklist(3, 19.3, 20.6, 19.95)
BUTTON, NAME = (194, 311, 428, 98), (176, 592, 640, 130)
twitch = [(20.35, 0.75), (20.9, 1.25), (21.05, 1.42), (21.35, 2.3), (21.5, 2.56), (22.2, 3.2)]
button, name = middle(BUTTON, 960, 370, 700), middle(NAME, 960, 690, 1050)
piece('button', 'getstarted-connect-twitch', twitch, show(button, 20.35, 22.15, about(button, 0.75, 960, ROW[2]), about(button, 0.8, 960, ROW[3])), BUTTON)
piece('name', 'getstarted-connect-twitch', twitch, [key(21.45, moved(name, 0, 50), 0), key(21.75, name), key(21.95, name), key(22.2, about(name, 0.8, 960, ROW[3]), 0)], NAME)
hand('button', 20.55, 21.8, True, True)

# Step 4
checklist(4, 21.95, 23.25, 22.6)
LAYOUT, MENU = (135, 277, 925, 520), (1406, 154, 370, 605)
layout = [(23.0, 1.85), (23.75, 2.53), (23.95, 2.68), (24.13, 2.86), (24.13, 4.7), (25.3, 5.0)]
piece('layout', 'layout-switch', layout, show(ALONE, 23.0, 25.3, about(ALONE, 0.75, 960, ROW[3]), goes=0.05), LAYOUT, 14)
menu = middle(MENU, 1590, 540, 500)
piece('menu', 'layout-switch', layout, [key(23.15, moved(menu, 0, -50), 0), key(23.5, menu), key(23.98, menu), key(24.1, menu, 0)], MENU, 20)
hand('menu', 23.35, 24.0, True)
SLOTS = fit((362, 204, 1184), ALONE)
piece('slots', 'slot-drag', [(24.95, 0.7), (25.35, 1.05), (25.5, 1.17), (26.35, 2.2), (26.6, 2.62), (27.1, 3.2)], show(SLOTS, 24.95, 27.25, comes=0.3))
hand('slots', 25.3, 26.85, False, True)
CLOCKED, SWITCH = (135, 278, 930, 524), (1109, 547, 676, 97)
piece('clocked', 'layer-add-clock', [(26.95, 0.1), (27.65, 0.3), (27.65, 6.9), (29.2, 8.4)],
      [key(26.95, (974, 553, 766), 0), key(27.1, (974, 553, 766)), key(27.55, WITH), key(28.75, WITH), key(29.1, about(WITH, 0.8, 960, ROW[4]), 0)], CLOCKED, 14)
switch = middle(SWITCH, 960, 945, 950)
piece('switch', 'layer-add-clock', [(27.55, 6.9), (29.2, 8.4)], show(switch, 27.6, 29.1, moved(switch, 0, 90), about(switch, 0.8, 960, ROW[4]), 0.35), SWITCH, 12)

# Step 5
checklist(5, 28.9, 30.3, 29.55)
STREAM, PATH = (139, 82, 492, 72), (185, 432, 1560, 262)
stream, path, pill = middle(STREAM, 960, 330, 931), middle(PATH, 960, 660, 1700), (1228, 751)
piece('stream', 'output-choose-agent', [(30.05, 1.95), (30.6, 2.5), (30.75, 2.75), (32.0, 3.6)], show(stream, 30.05, 31.95, about(stream, 0.8, 960, ROW[4]), about(stream, 1.5, *pill)), STREAM)
piece('path', 'output-choose-agent', [(30.0, 3.0), (32.0, 3.2)],
      [key(30.7, path, wipe=0), key(31.4, path, ease=[0.4, 0, 0.3, 1]), key(31.65, path), key(32.0, about(path, 1.5, *pill), 0)], PATH)
piece('live', 'live-source-goes-on', [(31.6, 0.1), (33.9, 0.5)], show(WITH, 31.62, 33.9, about(WITH, 0.8), about(WITH, 0.85)), PICTURE, 14)
CHANNEL = (132, 462, 625, 50)
channel = middle(CHANNEL, 960, 930, 1000)
piece('channel', 'channel-live', [(31.75, 0.8), (32.3, 1.22), (32.75, 2.32), (33.15, 3.42), (33.9, 4.1)], show(channel, 31.68, 33.85, (1020, 715, 700), about(channel, 0.85)), CHANNEL)
READY, ON = (800, 405, 320, 70), (785, 578, 348, 86)
ready, on = middle(READY, 960, 440, 1160), middle(ON, 960, 720, 600)
piece('ready', 'getstarted-finished', [(33, 0.5), (35.3, 1)], show(ready, 33.65, 35.2, about(ready, 0.8), about(ready, 1.1)), READY)
piece('on', 'getstarted-finished', [(33, 0.5), (35.3, 1)], show(on, 33.8, 35.2, moved(on, 0, 60), about(on, 1.1)), ON)

# And then it runs
back, full = (400, 50, 1120), (60, 34, 1800)
goes_on = [(34.95, 0.2), (35.35, 0.62), (35.75, 1.4), (36.3, 2.0), (36.5, 2.15), (36.7, 2.42), (36.85, 2.9), (37.1, 3.3), (38.3, 4.0)]
GOING = (1285, 322, 400)
piece('phone', 'live-source-goes-on', goes_on, [key(34.95, about(back, 0.85), 0), key(35.35, back), key(36.75, back), key(37.3, full), key(38.0, full), key(38.4, GOING, 0)], PICTURE, 14)
PROMPT = (1125, 350, 640, 190)
prompt = middle(PROMPT, 960, 860, 980)
# It goes as it was when pressed: what the app puts in its place isn't in the reel.
piece('prompt', 'live-source-goes-on', [at for at in goes_on if at[0] <= 36.5], [key(35.36, moved(prompt, 0, 70), 0), key(35.7, prompt), key(36.53, prompt), key(36.68, prompt, 0)], PROMPT)
hand('prompt', 35.75, 36.6, True, True)
SIGNAL = (690, 330, 1090, 375)
signal = middle(SIGNAL, 960, 540, 1740)
piece('signal', 'signal-status', [(38.1, 0.45), (38.75, 0.92), (39.6, 3.55), (40.4, 4.4)], show(signal, 38.1, 40.4, about(signal, 1.6, 1485, 434), about(signal, 1.6, 1485, 434)), SIGNAL)
HOLDS = fit((136, 75, 1648), (85, 47, 1750))
piece('holds', 'player-failover', [(40.15, 2.3), (41.8, 4.2)], show(HOLDS, 40.15, 41.75, fit((136, 75, 1648), GOING), about(HOLDS, 0.7)))
RUNS = fit((604, 408, 711), (410, 340, 1100))
piece('runs', 'agent-run-in-background', [(41.5, 0.65), (42.05, 1.15), (42.2, 1.3), (42.6, 1.9), (42.6, 4.4), (43.6, 4.9)], show(RUNS, 41.5, 43.35, moved(RUNS, 0, 80), comes=0.35, goes=0.25))
hand('runs', 41.7, 42.75, True, True)

# Logo
MARK = fit((558, 400, 799), (460, 368, 1000))
piece('mark', 'brand-mark-sways', [(43.0, 2.8), (45.6, 5.4)], [key(43.05, fit((558, 400, 799), (744, 380, 32)), 0), key(43.2, fit((558, 400, 799), (744, 380, 32))), key(43.9, MARK), key(46, MARK)])

reel = {'seconds': 45.4, 'background': [143, 179, 166, 1], 'theme': 'light', 'pieces': pieces, 'pointer': sorted(hands, key=lambda h: h['from'])}
for name, number in names.items():
    times = [k['t'] for k in pieces[number]['keys']]
    assert times == sorted(times), f'{name}: {times}'
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sizzle.json')
json.dump(reel, open(out, 'w'), ensure_ascii=False, indent=1)
