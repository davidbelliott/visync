"""Phone -> web control-change adapter.

Lets people steer knobs from their phones: each phone opens the knob page
(web/tilt.html), which draws a sprung ball in a box that follows their
finger, and streams the ball's position back here as normalized knob values.
This forwards them to the frontend as the same control-change messages the
other controller adapters send. (The page can also roll the ball by tilting
the phone, but that's off - USE_TILT_SENSOR in web/tilt.js - since phones
only expose the tilt sensors to HTTPS pages.)

Phones connect to PHONE_WS_PORT through the page's own server, which proxies
/tilt-ws to it: the vite dev server (web/vite.config.mjs) or nginx on the Pi
(visync.nginx.conf).

Each phone that connects takes the first --knobs assignment (one knob per
axis, or only the x axis) whose knobs are free; phones beyond those drive
nothing until one is freed by a phone that leaves. Tapping an axis's label on
the phone steps it on to the next knob no other phone drives (or none). Each
knob is driven by one phone at a time, so people don't fight over one.

The scene-select knobs (6/7) are too touchy for the ball, so the page has
foreground and background scene menus instead: the frontend reports its
scenes (MsgSceneMenu) on this adapter's controller socket, this passes them
to the phones, and a phone's pick comes back to the frontend as a
MsgGotoScene.

The phones' header shows the performer and a beat pulse like the main app's,
from the relay (adapter.py), which this follows as a client.

Run (from adapter/, alongside adapter.py for beats):
    .venv/bin/python tilt_control.py                 # one phone: x->yaw, y->pitch
    .venv/bin/python tilt_control.py --knobs 0,1 3,4 2
                                                     # three phones; the third
                                                     # drives only knob 2 (x)
with the page served (web/watch.sh in dev), then on each phone (same
network) open the URL printed below and drag the ball.

Serves the controller adapters' port (8766; run at most one of them at a
time), or with --bot the bot controller's port (8767) instead.
"""

import argparse
import asyncio
import json
import socket

import websockets

from message import Msg, MsgControlChange, MsgGotoScene, MsgTiltAssign

# Human controller adapters' port (see apc40_control.py).
WS_HUMAN_PORT = 8766
# Bot controller's port (see training/predict.py).
WS_BOT_PORT = 8767
# Port phones' websockets arrive on, proxied from the page server's /tilt-ws
# (web/vite.config.mjs, visync.nginx.conf). Next free port after the
# controllers'.
PHONE_WS_PORT = 8768

# The relay (adapter.py), followed for the performer and the beat, and how
# long to wait before reconnecting to it, s (as the frontend's sockets).
RELAY_URL = "ws://localhost:8765"
RELAY_RETRY_S = 1
# MIDI clocks per quarter note (adapter.py's sync messages).
SYNCS_PER_BEAT = 24

# Port the vite dev server serves the page on (web/watch.sh), only used to
# print the URL phones should open; --nginx prints the port-80 one instead.
DEV_PAGE_PORT = 5173

# Knobs the ball can drive: all of web/src/controller.js's NUM_KNOBS (8)
# but the scene selects (6/7: controller_map.js CH_SCENE_FG/BG), which jump
# between scenes as the ball crosses their many steps; the scene menus set
# those scenes instead.
BALL_KNOBS = list(range(6))

# Default assignment: one phone, ball left/right -> shared yaw, up/down ->
# shared pitch, so moving it turns every scene.
DEFAULT_KNOBS = ["0,1"]

# Short names shown beside each axis on the phone (mirrors
# web/src/controller_map.js; see debug_control.py's longer KNOB_NAMES).
KNOB_NAMES = {
    0: "YAW",
    1: "PITCH",
    2: "ZOOM",
    3: "EXPAND X",
    4: "EXPAND Y",
    5: "EXPAND Z",
}

# Smallest change forwarded, normalized: one MIDI CC step, the resolution the
# APC40's knobs have. A ball left alone settles to within this, so its phone
# goes quiet and the bot can take its knobs back after HUMAN_HOLD_S
# (web/src/controller.js).
KNOB_STEP = 1 / 127


# Connected viewer clients (mirrors apc40_control.py).
connected = set()

# Default assignments from --knobs, each (x_knob, y_knob) with y_knob None for
# an x-only phone.
assignments = []

# Connected phones, oldest first, each to the knobs its axes drive:
# {"x": knob or None, "y": knob or None}. A knob is driven by at most one
# phone axis at a time.
phones = {}

# Last value forwarded per knob, for the KNOB_STEP deadband.
last_sent = {}

# The frontend's latest MsgSceneMenu JSON (None until one arrives), for the
# phones' scene menus.
scene_menu_json = None

# What phones show in their header, from the relay: the current performer (as
# its MsgPerformer JSON, None until one is sent) and the quarter note of the
# last sync forwarded.
performer_json = None
last_quarter = None


async def handler(websocket):
    global scene_menu_json
    connected.add(websocket)
    print("Client connected")
    try:
        # The only thing frontends send is their scene menu.
        async for raw in websocket:
            if json.loads(raw).get("msg_type") == Msg.Type.SCENE_MENU:
                scene_menu_json = raw
                websockets.broadcast(phones.keys(), raw)
    except websockets.ConnectionClosed:
        pass
    finally:
        connected.remove(websocket)
        print("Client disconnected")


def knob_name(idx):
    return KNOB_NAMES.get(idx, "KNOB")


def owner(knob):
    """The phone driving `knob`, or None."""
    for phone, axes in phones.items():
        if knob in axes.values():
            return phone
    return None


def give_default(phone):
    """Give `phone` the first --knobs assignment whose knobs are all free.
    Returns whether it got one."""
    for x_knob, y_knob in assignments:
        if all(k is None or owner(k) is None for k in (x_knob, y_knob)):
            phones[phone] = {"x": x_knob, "y": y_knob}
            return True
    return False


def cycle(phone, axis, step):
    """Step `phone`'s `axis` to the next knob no other axis drives, in the
    order none, then BALL_KNOBS, and round."""
    options = [None] + BALL_KNOBS
    i = options.index(phones[phone][axis])
    for _ in options:
        i = (i + step) % len(options)
        if options[i] is None or owner(options[i]) is None:
            phones[phone][axis] = options[i]
            return


async def send_assignment(phone):
    """Tell `phone` which knobs it drives."""
    x_knob, y_knob = phones[phone]["x"], phones[phone]["y"]
    await phone.send(MsgTiltAssign(
        x_knob, y_knob,
        knob_name(x_knob) if x_knob is not None else None,
        knob_name(y_knob) if y_knob is not None else None).to_json())


def forward(knob, value):
    """Broadcast `value` for `knob` if it moved at least KNOB_STEP since the
    last one sent, or reached an end of its travel (which a deadband step
    could otherwise fall just short of)."""
    if knob is None or not isinstance(value, (int, float)):
        return
    value = min(1.0, max(0.0, float(value)))
    prev = last_sent.get(knob)
    at_end = value in (0.0, 1.0) and value != prev
    if prev is not None and abs(value - prev) < KNOB_STEP and not at_end:
        return
    last_sent[knob] = value
    websockets.broadcast(connected, MsgControlChange(knob, value).to_json())


async def phone_handler(websocket):
    """One phone: give it a default assignment if one is free, forward its
    ball while it drives knobs, change them when it asks, and free them when
    it leaves."""
    phones[websocket] = {"x": None, "y": None}
    give_default(websocket)
    print(f"Phone connected ({describe(websocket)})")
    try:
        await send_assignment(websocket)
        for cached in (performer_json, scene_menu_json):
            if cached is not None:
                await websocket.send(cached)
        async for raw in websocket:
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue
            msg_type = msg.get("msg_type")
            axes = phones[websocket]
            if msg_type == Msg.Type.TILT:
                forward(axes["x"], msg.get("x"))
                forward(axes["y"], msg.get("y"))
            elif msg_type == Msg.Type.TILT_CYCLE and msg.get("axis") in axes:
                cycle(websocket, msg["axis"], 1 if msg.get("step", 1) >= 0 else -1)
                print(f"Phone changed knobs ({describe(websocket)})")
                await send_assignment(websocket)
            elif msg_type == Msg.Type.TILT_SCENE and isinstance(msg.get("scene"), int):
                bg = bool(msg.get("bg"))
                print(f"Phone picked {'bg' if bg else 'fg'} scene {msg['scene']}")
                websockets.broadcast(connected, MsgGotoScene(msg["scene"], bg).to_json())
    except websockets.ConnectionClosed:
        pass    # phones drop off Wi-Fi without closing; same as leaving
    finally:
        print(f"Phone disconnected ({describe(websocket)})")
        del phones[websocket]
        # Hand freed knobs to phones driving nothing, longest-connected first.
        for phone, axes in list(phones.items()):
            if axes == {"x": None, "y": None} and give_default(phone):
                print(f"Waiting phone given knobs ({describe(phone)})")
                try:
                    await send_assignment(phone)
                except websockets.ConnectionClosed:
                    pass    # its own handler frees them


def describe(phone):
    axes = phones[phone]
    if axes["x"] is None and axes["y"] is None:
        return "no knobs"
    return ", ".join(f"{axis} -> knob {k} {knob_name(k)}"
                     for axis, k in axes.items() if k is not None)


async def follow_relay():
    """Pass the relay's performer and one sync per quarter note on to the
    phones, for their header's name and beat pulse (as the main app's).
    Reconnects indefinitely, so adapter.py can come and go."""
    global performer_json, last_quarter
    while True:
        try:
            async with websockets.connect(RELAY_URL) as relay:
                async for raw in relay:
                    msg = json.loads(raw)
                    msg_type = msg.get("msg_type")
                    if msg_type == Msg.Type.PERFORMER:
                        performer_json = raw
                    elif msg_type == Msg.Type.SYNC:
                        quarter = msg["sync_idx"] // SYNCS_PER_BEAT
                        if quarter == last_quarter:
                            continue
                        last_quarter = quarter
                    else:
                        continue
                    websockets.broadcast(phones.keys(), raw)
        except (OSError, websockets.ConnectionClosed):
            pass
        await asyncio.sleep(RELAY_RETRY_S)


def parse_assignment(arg):
    """'0,1' -> (0, 1); '2' -> (2, None)."""
    parts = [int(p) for p in arg.split(",")]
    if not 1 <= len(parts) <= 2 or not all(p in BALL_KNOBS for p in parts):
        raise argparse.ArgumentTypeError(
            f"expected X or X,Y knob indices in {BALL_KNOBS[0]}-{BALL_KNOBS[-1]}, "
            f"got {arg!r}")
    return parts[0], parts[1] if len(parts) == 2 else None


def lan_address():
    """This machine's address on the LAN phones join, for the printed URL.
    Connecting a UDP socket sends nothing; it only picks the outgoing
    interface."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        except OSError:
            return "localhost"


async def main():
    parser = argparse.ArgumentParser(
        description="Phone -> web control-change adapter")
    parser.add_argument('--knobs', nargs='+', type=parse_assignment,
                        default=[parse_assignment(a) for a in DEFAULT_KNOBS],
                        metavar='X[,Y]',
                        help='knob indices per phone, in connection order '
                             f'(default {" ".join(DEFAULT_KNOBS)})')
    parser.add_argument('--bot', action='store_true',
                        help=f'serve the bot controller port ({WS_BOT_PORT}) '
                             f'instead of the human one ({WS_HUMAN_PORT})')
    parser.add_argument('--nginx', action='store_true',
                        help='print the page URL as nginx serves it (port 80, '
                             'as on the Pi) rather than the vite dev server')
    args = parser.parse_args()

    assignments.extend(args.knobs)

    port = WS_BOT_PORT if args.bot else WS_HUMAN_PORT
    async with websockets.serve(handler, "0.0.0.0", port), \
            websockets.serve(phone_handler, "localhost", PHONE_WS_PORT):
        print(f'Serving on ws://0.0.0.0:{port} as the '
              f'{"bot" if args.bot else "human"} controller; phones on '
              f'ws://localhost:{PHONE_WS_PORT}')
        for i, (x_knob, y_knob) in enumerate(assignments):
            axes = f"x -> knob {x_knob} {knob_name(x_knob)}"
            if y_knob is not None:
                axes += f", y -> knob {y_knob} {knob_name(y_knob)}"
            print(f'  phone {i + 1}: {axes}')
        port_part = "" if args.nginx else f":{DEV_PAGE_PORT}"
        print(f'Phones open http://{lan_address()}{port_part}/tilt.html')
        await follow_relay()    # forever


if __name__ == "__main__":
    asyncio.run(main())
