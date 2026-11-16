"""Fake knob movement: every knob drifts on its own slow sinusoid, so scenes'
knob bindings can be watched without hardware or a model.

Run (from adapter/, alongside adapter.py for beats):
    .venv/bin/python fake_control.py            # as the human controller
    .venv/bin/python fake_control.py --bot      # as the bot controller

As the human it serves the controller adapters' port (8766; run at most one of
them at a time). With --bot it serves the bot controller's port (8767) in place
of training/predict.py, which with a real controller on 8766 exercises the
frontend's human/bot mixing (KnobMixer in web/src/controller.js).
"""

import argparse
import asyncio
import math
import random
import time

import websockets

from message import MsgControlChange

# Human controller adapters' port (see apc40_control.py).
WS_HUMAN_PORT = 8766
# Bot controller's port (see training/predict.py).
WS_BOT_PORT = 8767

# Knobs 0..KNOB_COUNT-1 move. 14 leaves knobs 14/15 (fg/bg scene select) alone,
# so the scenes on screen stay put while their knobs drift.
KNOB_COUNT = 14

# Nominal sinusoid period, beats: 32 bars, so the drift reads as slow
# background motion. Each knob's period is randomised to 0.5..1.5x this so they
# never fall into step.
PERIOD_BEATS = 128

# Tempo the periods and phase offsets are measured against, bpm. Only sets the
# speed of the drift; nothing here is synced to adapter.py's beats.
DEFAULT_BPM = 120

# Broadcast rate, Hz: values are sent unquantized at this rate so the motion
# looks continuous rather than stepped.
UPDATE_HZ = 60


# Connected viewer clients (mirrors apc40_control.py).
connected = set()


async def handler(websocket):
    connected.add(websocket)
    print("Client connected")
    try:
        # Nothing clients send matters; just hold the connection until it closes.
        async for _ in websocket:
            pass
    finally:
        connected.remove(websocket)
        print("Client disconnected")


async def main_loop_fake_knobs(bpm):
    """Broadcast every knob's sinusoid, each phase-shifted by one beat from
    the last, at UPDATE_HZ."""
    beat_s = 60.0 / bpm
    period_s = [(0.5 + random.random()) * PERIOD_BEATS * beat_s
                for _ in range(KNOB_COUNT)]
    start_time = time.time()
    while True:
        elapsed = time.time() - start_time
        for knob in range(KNOB_COUNT):
            phase = 2 * math.pi * (elapsed - knob * beat_s) / period_s[knob]
            # Normalized [0, 1] value, left unquantized for smooth motion.
            value = (math.sin(phase) + 1) / 2
            websockets.broadcast(connected,
                                 MsgControlChange(knob, value).to_json())
        await asyncio.sleep(1.0 / UPDATE_HZ)


async def main():
    parser = argparse.ArgumentParser(
        description="Fake drifting knobs -> web control-change adapter")
    parser.add_argument('--bot', action='store_true',
                        help=f'serve the bot controller port ({WS_BOT_PORT}) '
                             f'instead of the human one ({WS_HUMAN_PORT})')
    parser.add_argument('--bpm', type=float, default=DEFAULT_BPM,
                        help=f'tempo the drift is paced by (default {DEFAULT_BPM})')
    args = parser.parse_args()

    port = WS_BOT_PORT if args.bot else WS_HUMAN_PORT
    async with websockets.serve(handler, "0.0.0.0", port):
        print(f'Serving on ws://0.0.0.0:{port} '
              f'(knobs 0-{KNOB_COUNT - 1} drifting, as the '
              f'{"bot" if args.bot else "human"} controller)')
        await main_loop_fake_knobs(args.bpm)  # runs forever


if __name__ == "__main__":
    asyncio.run(main())
