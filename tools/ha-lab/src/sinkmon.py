# What the platform receives, as JSON lines: the sink's MediaMTX says whether a publisher is on the programme path,
# and a reader decodes it small (64x36 grey) to see whether frames arrive and whether each quarter of the picture moves.
# The show is a 2x2 grid of moving cameras: a quarter that stops moving is a camera frozen or replaced by an offline
# card, and the whole picture standing still is the renderer gone (the forward carries its offline segment).
#
#   {"t": <unix s>, "ev": "pub", "ready": bool}          whether the programme path has a publisher: on change, and every 5 s
#   {"t": ..., "ev": "reader", "up": bool, ...}            the reader connected, or ended
#   {"t": ..., "ev": "w", "n": frames, "gap": s, "q": [4 shares], "d": whole share}   every 0.5 s while reading:
#     frames that arrived, the longest wait between two, and the median share of pixels changing per quarter
import json
import subprocess
import sys
import threading
import time
import urllib.request
from statistics import median

URL, OUT = sys.argv[1], sys.argv[2]
PATH = URL.split("8554/", 1)[1]
W, H = 64, 36
FRAME = W * H
WINDOW = 0.5
# A pixel that changes by more than this (of 255) has changed.
CHANGED = 10

out = open(OUT, "a", buffering=1)
lock = threading.Lock()


def emit(ev, **fields):
    with lock:
        out.write(json.dumps({"t": round(time.time(), 3), "ev": ev, **fields}) + "\n")


def watch_publisher():
    # On every change, and every 5 s regardless, so any stretch of the log says whether a publisher was on.
    last = None
    said = 0.0
    while True:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:9997/v3/paths/get/{PATH}", timeout=2) as r:
                ready = bool(json.load(r).get("ready"))
        except Exception:
            ready = False
        if ready != last or time.time() - said >= 5:
            emit("pub", ready=ready)
            last, said = ready, time.time()
        time.sleep(0.25)


def diff(a, b):
    # The share of pixels that changed noticeably between two frames, per quarter and whole. A share, not a mean, so
    # the show's small clock ticking over a frozen cell doesn't pass for movement.
    hw, hh = W // 2, H // 2
    q = [0, 0, 0, 0]
    for y in range(H):
        base = y * W
        top = 0 if y < hh else 2
        for x in range(W):
            d = a[base + x] - b[base + x]
            if d > CHANGED or d < -CHANGED:
                q[top + (0 if x < hw else 1)] += 1
    n = hw * hh
    q = [v / n for v in q]
    return q, sum(q) / 4


def read():
    p = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-rtsp_transport", "tcp", "-i", URL, "-an",
         "-vf", f"scale={W}:{H},format=gray", "-fps_mode", "passthrough", "-f", "rawvideo", "-flush_packets", "1", "pipe:1"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
    emit("reader", up=True)
    prev = None
    window_start = time.time()
    last_frame = None
    n, gap, qs, ds = 0, 0.0, [], []
    buf = b""
    while True:
        chunk = p.stdout.read(FRAME - len(buf))
        if not chunk:
            break
        buf += chunk
        if len(buf) < FRAME:
            continue
        frame, buf = buf, b""
        now = time.time()
        if last_frame is not None:
            gap = max(gap, now - last_frame)
        last_frame = now
        if prev is not None:
            q, d = diff(frame, prev)
            qs.append(q)
            ds.append(d)
        prev = frame
        n += 1
        if now - window_start >= WINDOW:
            # Medians over the window: a cell moves in most frames, where the show's clock changes in one a second.
            q = [median([f[i] for f in qs]) for i in range(4)] if qs else [0.0] * 4
            emit("w", n=n, gap=round(gap, 3), q=[round(v, 3) for v in q], d=round(median(ds) if ds else 0.0, 3))
            window_start, n, gap, qs, ds = now, 0, 0.0, [], []
    code = p.wait()
    err = p.stderr.read().decode(errors="replace")[-300:]
    emit("reader", up=False, code=code, err=err)


threading.Thread(target=watch_publisher, daemon=True).start()
while True:
    try:
        read()
    except Exception as e:  # keep watching whatever goes wrong
        emit("reader", up=False, error=str(e))
    time.sleep(0.5)
