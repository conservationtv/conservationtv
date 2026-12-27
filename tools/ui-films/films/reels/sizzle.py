"""The sizzle reel's timeline: `python3 films/reels/sizzle.py` writes sizzle.json beside it, which
`films --reel films/reels/sizzle.json` draws. Its films are recorded with `pnpm record:plain … --theme light`.

Places are x, y and width in the 1920 × 1080 picture, and a crop is x, y, width and height in its film's own."""
import json
import os

from PIL import ImageFont

pieces, names, hands, words = [], {}, [], []
here = os.path.dirname(os.path.abspath(__file__))
# How much later than written the pieces, their films and the pointer are: each part is written from its own time.
later = 0


def font(weight, size):
    name = {400: 'Regular', 500: 'Medium', 600: 'SemiBold'}[weight]
    return ImageFont.truetype(os.path.join(here, f'../media/Figtree-{name}.ttf'), size)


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
    return {'t': round(t + later, 4), 'x': round(place[0], 2), 'y': round(place[1], 2), 'w': round(place[2], 2), 'o': o, **more}


def piece(name, film, time, keys, crop=None, radius=0, only=None):
    names[name] = len(pieces)
    cut = crop and {'x': crop[0], 'y': crop[1], 'w': crop[2], 'h': crop[3], 'radius': radius}
    pieces.append({'film': film, 'crop': cut, 'only': only, 'keys': keys, 'time': [(at + later, film) for at, film in time]})


def show(place, start, end, enter=None, leave=None, comes=0.4, goes=0.3):
    """There from `start` to `end`: fading in from `enter` and out to `leave`, or where it is."""
    return [key(start, enter or place, 0), key(start + comes, place), key(end - goes, place), key(end, leave or place, 0)]


def hand(name, start, end, comes=False, goes=False):
    hands.append({'from': start + later, 'to': end + later, 'piece': names[name], 'comes': comes, 'goes': goes})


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
# How far each one's words are left of the middle of its row: at the top there are only the words.
OFF = [59, 83, 66, 50, 120]
FLIES = 0.5


def row(number):
    """A row and its shadow, and where it is in the list and at the top, where it has nothing behind it."""
    crop = (498 - EDGE, 176 + 149 * (number - 1) - EDGE, 924 + EDGE * 2, 133 + EDGE * 2)
    k = TOP[2] / 924
    return crop, shown(crop, LIST), (TOP[0] + OFF[number - 1] - EDGE * k, TOP[1] - EDGE * k, crop[2] * k)


# When each step's row starts back to the list. It is ticked there, and then the next one leaves.
HOME = [6.3, 13.7, 17.75, 23.15]
FIRST, LAST = 2.0, 27.0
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
                spells[-1] += [key(goes, there), key(goes + FLIES, top, surfaces=0), key(ends, top, surfaces=0)]
                if turn < 4:
                    spells[-1] += [key(ends + FLIES, there), key(leaving[turn + 1], there), key(leaving[turn + 1] + 0.26, there, 0)]
                else:
                    spells[-1] += [key(ends + 0.4, moved(top, 0, -110), surfaces=0)]
            elif number != turn:
                spells[-1] += [key(goes, there), key(goes + 0.26, there, 0)]
            if turn < 4:
                begins = HOME[turn]
        for spell in spells:
            piece(f'row{number} at {spell[0]["t"]}', 'getstarted-steps', clock, spell, crop)


# Open the door
# Its title is under the logo for as long as INTRO holds it.
LOGO, INTRO = fit((776, 250, 360), (710, 270, 500)), 2.4
piece('logo', 'sign-in-entrance', [(0, 0.3), (0.76, 1.4), (0.82, 1.45), (1.3, 1.6)],
      [key(0, LOGO), key(0.8, LOGO), key(1.25, moved(about(LOGO, 0.7, 960, 300), 0, -240), 0)], only='brushed')
ACCOUNTS = fit((613, 434, 1020), (400, 234, 1120))
piece('accounts', 'sign-in-passkey', [(0.9, 0.35), (1.6, 1.25), (2.3, 2.3)], show(ACCOUNTS, 0.9, 2.25, moved(ACCOUNTS, 0, 260), moved(ACCOUNTS, 0, -120), 0.42, 0.3))
hand('accounts', 1.2, 2.05, True, True)

# Step 1: every platform at once, from its download to the first of them connected.
SPLIT = (120, 145, 1660, 790)
split = middle(SPLIT, 960, 580, 1790)
piece('split', 'reel-setup', [(2.8, 0.55), (3.3, 1.02), (3.95, 1.85), (5.4, 4.3), (6.0, 5.35), (6.7, 6.1)],
      show(split, 2.85, 6.6, moved(split, 0, 90), moved(split, 0, 60), 0.4, 0.3), SPLIT)
hand('split', 3.0, 4.5, True, True)

later = 2.55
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
goes_on = [(23, 8.3), (25.35, 9.6), (26.1, 10.1)]
# The picture has gone before the map of what it is sent through comes.
SIGNAL = (130, 290, 1660, 440)
signal = middle(SIGNAL, 960, 540, 1770)
CAMERA = shown((1565, 522, 0), fit(SIGNAL, signal))
piece('live', 'reel-show', goes_on, [key(23.1, moved(UNDER, 0, 80), 0), key(23.5, UNDER), key(25.35, UNDER), key(25.65, about(UNDER, 0.88), 0)], SHOW, 22)
LIVE = (132, 462, 625, 50)
live = middle(LIVE, 960, BELOW, 1000)
piece('viewers', 'channel-live', [(23.2, 0.8), (23.6, 1.22), (23.9, 2.32), (24.2, 3.42), (24.7, 4.1)], show(live, 23.25, 24.7, moved(live, 0, 70), moved(live, 0, -40), 0.36, 0.28), LIVE)
READY = (800, 405, 320, 70)
ready = middle(READY, 960, BELOW + 5, 800)
piece('ready', 'getstarted-finished', [(23.6, 0.5), (25.9, 1)], show(ready, 24.48, 25.62, moved(ready, 0, 70), moved(ready, 0, -40), 0.36, 0.28), READY)
# How it is all doing, and then one camera of it: its picture, and what it sends.
near = about(signal, 2.4, *CAMERA[:2])
piece('signal', 'signal-health', [(25.47, 0.35), (27.2, 2.3)], [key(25.47, about(signal, 0.94), 0), key(25.8, signal), key(26.95, signal), key(27.45, near, 0)], SIGNAL)
outage = [(27.2, 0.45), (28.2, 1.35), (28.7, 1.75), (29.4, 2.9), (30.9, 4.6)]
VIEW, LINES, HEADING = (569, 134, 781, 441), (340, 185, 1250, 520), (336, 74, 350, 60)
view, lines, heading = (80, 370, 620), (725, 290, 1160), (76, 276, 480)
def camera_part(name, film, time, crop, place, radius=0, at=27.02, until=31.0):
    piece(name, film, time, show(place, at, until, about(place, 0.7, *CAMERA[:2]), about(place, 0.7, *CAMERA[:2]), 0.45, 0.4), crop, radius)
# Under the picture is what is left when nothing arrives: some of the terminal's plain dark.
camera_part('nothing', 'reel-setup', [(27, 0), (32, 0)], (1250, 455, 440, 248), view, 14)
piece('view', 'camera-live-card', [(27, 0.3), (29.4, 2.7), (29.5, 2.7)], [key(27.02, about(view, 0.7, *CAMERA[:2]), 0), key(27.47, view), key(29.42, view), key(29.6, view, 0)], VIEW, 22)
camera_part('lines', 'camera-outage', outage, LINES, lines)
camera_part('heading', 'camera-outage', outage, HEADING, heading)
hand('lines', 27.55, 28.75, True, True)
# The alert stays as the map comes back, to say that the camera has, and the reel ends on all of it well.
ALERT = (376, 912, 500, 100)
alert, below = (70, 760, 660), middle(ALERT, 1000, 900, 780)
piece('alert', 'camera-outage', [(29.4, 3.05), (32.1, 5.1), (32.3, 5.5), (33.6, 6.8)],
      [key(29.5, moved(alert, 0, 50), 0), key(29.8, alert), key(30.65, alert), key(31.15, below), key(35.6, below), key(35.95, below, 0)], ALERT)
piece('again', 'signal-health', [(30.6, 3.4), (31.8, 4.6), (32.3, 5.25), (33.3, 6.25)], [key(30.65, near, 0), key(31.15, signal), key(35.6, signal), key(35.95, signal, 0)], SIGNAL)

later = 0
checklist()

# A breath before each transition: everything after waits, and the films play on slowly through it.
LONG, SHORT = 0.4, 0.25
BREATHS = [
    (0.79, INTRO),
    (1.94, SHORT), (2.79, SHORT),  # signed in; the whole list
    (6.28, LONG), (7.24, SHORT),  # connected; ticked, and so after each step
    (8.19, SHORT), (9.19, SHORT), (12.03, SHORT), (13.64, LONG), (14.64, SHORT),
    (17.68, LONG), (18.69, SHORT),
    (21.33, SHORT), (23.06, LONG), (24.09, SHORT),
    (25.5, LONG), (26.94, SHORT), (27.86, LONG),
    (29.49, LONG), (33.14, LONG),
]


def breathed(t):
    return round(t + sum(wait for at, wait in BREATHS if t > at), 4)


for name, number in names.items():
    keys = pieces[number]['keys']
    for before, after in zip(keys, keys[1:]):
        for at, _ in BREATHS:
            still = all(before.get(part) == after.get(part) for part in 'xywo')
            if before['t'] <= at < after['t'] and not still:
                print(f'{name} is moving at the breath at {at}: {before["t"]} to {after["t"]}')
    for each in keys:
        each['t'] = breathed(each['t'])
    pieces[number]['time'] = [(breathed(at), film) for at, film in pieces[number]['time']]
for each in hands:
    each['from'], each['to'] = breathed(each['from']), breathed(each['to'])


def line(start, end, y, size, runs, left=None):
    """A line of the reel's own words from `left` or across the middle, in runs of a weight and a colour each."""
    # Tightened where it is large, as the videos' own type is.
    tracking = -0.028 * size if size >= 60 else 0
    widths = [font(weight, size).getlength(text) + tracking * len(text) for text, weight, _ in runs]
    x = 960 - (sum(widths) - tracking) / 2 if left is None else left
    for (text, weight, color), width in zip(runs, widths):
        words.append({'from': start, 'to': end, 'text': text, 'x': round(x, 1), 'y': y, 'size': size, 'weight': weight, 'tracking': round(tracking, 3), 'color': color})
        x += width


INK, SOFT = [60, 49, 40, 1], [110, 93, 77, 1]
line(0.45, 3.35, 640, 84, [('Getting started with conservation.tv,', 600, INK)])
line(0.6, 3.35, 750, 84, [('in 60 seconds', 600, INK)])
# The end is two screens. First the logo, beside what the project is.
ABOUT = ['Open source, non-commercial and free', 'for conservation organisations']
MARK, GAP, beside, TURN = 340, 64, 540, 50.0
left = 960 - (MARK + GAP + max(font(500, 58).getlength(text) for text in ABOUT)) / 2
# The mark painted at 500 wide has 10 clear on its left and above it, and is 502 by 173.
k = MARK / 502
mark = fit((776, 250, 360), (left - 10 * k, beside - (10 + 173 / 2) * k, 500 * k))
piece('mark', 'sign-in-entrance', [(46.6, 0.3), (47.4, 1.4), (55, 1.6)],
      [key(46.6, mark), key(TURN - 0.2, mark), key(TURN + 0.1, mark, 0)], only='brushed')
pieces[-1]['unscaled'] = True
for number, text in enumerate(ABOUT):
    line(46.95, TURN, beside - 16 + 72 * number, 58, [(text, 500, INK)], left + MARK + GAP)
# Then only where to go next, the address largest after the question.
line(TURN + 0.1, 60, 455, 120, [('A little too fast?', 600, INK)])
line(TURN + 0.4, 60, 600, 64, [('Read more at ', 400, SOFT), ('conservation.tv/hello', 600, INK)])
line(TURN + 0.65, 60, 690, 40, [('or email ', 400, SOFT), ('hello@conservation.tv', 600, INK)])

# The title and the end are on the videos' canvas, and everything between them on white.
CANVAS = [(0, 1), (2.95, 1), (3.75, 0), (46.35, 0), (47.15, 1)]

reel = {'seconds': 55.4, 'words': words, 'background': [255, 255, 255, 1], 'canvas': CANVAS, 'theme': 'light', 'pieces': pieces, 'pointer': sorted(hands, key=lambda h: h['from'])}
for name, number in names.items():
    times = [k['t'] for k in pieces[number]['keys']]
    assert times == sorted(times), f'{name}: {times}'


def write(name, reel):
    json.dump(reel, open(os.path.join(here, name), 'w'), ensure_ascii=False, indent=1)


write('sizzle.json', reel)

# And with what is said over it, which is timed to the reel as it plays after its title.
SAID = [
    (1.0, 3.3, 'Share your sanctuary with the world, live.'),
    (3.55, 7.15, 'Set up a connector on Windows, macOS or Linux.'),
    (8.5, 10.8, 'It finds the cameras on your network.'),
    (11.05, 13.75, 'Steer and zoom them from your browser.'),
    (13.95, 16.1, 'Save your favourite views.'),
    (17.35, 20.75, 'Connect Twitch, YouTube and Instagram.'),
    (22.1, 24.75, 'Pick a layout. Drag your cameras into place.'),
    (25.05, 27.05, 'Tell viewers what’s coming up.'),
    (28.45, 30.15, 'Publish everywhere at once.'),
    (30.4, 33.1, 'And you’re live.'),
    (33.5, 37.2, 'See how every camera and stream is doing, at a glance.'),
    (37.5, 40.75, 'If a camera drops out, you’ll know straight away.'),
    (40.95, 44.1, 'So you can get back to the animals.'),
]
SAID = [(a + INTRO, b + INTRO, text) for a, b, text in SAID]
subtitles = [{'from': a, 'to': b, 'text': text, 'width': round(font(500, 40).getlength(text), 1)} for a, b, text in SAID]
write('sizzle-subtitled.json', {**reel, 'scale': 0.9, 'subtitles': subtitles})


def clock(t):
    return f'00:{int(t // 60):02}:{int(t % 60):02},{round(t % 1 * 1000):03}'


with open(os.path.join(here, 'sizzle.srt'), 'w') as srt:
    for number, (a, b, text) in enumerate(SAID, 1):
        srt.write(f'{number}\n{clock(a)} --> {clock(b)}\n{text}\n\n')
