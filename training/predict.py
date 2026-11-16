"""Play an audio file and drive a knob from a fitted model -- the proof of
concept end of the pipeline.

Serves the bot controller's websocket port (8767), so it runs alongside a
human controller adapter (apc40_control.py etc. on 8766): the chosen knob
follows the model's output while the track plays, except while a human is
turning that knob (the frontend's KnobMixer hands it back once they stop). Predictions are computed for the whole file up front -- it is a file, not
a live input -- and then broadcast in step with the audible playback position.

Run:
    .venv/bin/python predict.py "training_data/Some Other Track.flac" \
        training_data/models/energy.npz --knob 10

Knob 10 is CH_ZOOM in web/src/controller_map.js.

Two things this is NOT. It is not live input: features are standardized against
the whole file's statistics, so a real-time version has to z-score against a
rolling window instead (see model.py). And a model fitted on one track cannot
be shown to generalize by watching it on a second one -- this tells you the
pipeline works and whether the output looks musically plausible, nothing more.
"""

import argparse
import asyncio
import os
import sys
import time

import numpy as np
import websockets

import db
import features as feat
import model as M
from playback import Player

# message.py is the schema shared by every adapter (see the visync guide), so
# it is imported from there rather than duplicated -- the frontend parses these
# exact fields.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                os.pardir, 'adapter'))

# The bot controller's port; human controller adapters use 8766 (see
# KnobMixer in web/src/controller.js).
WS_PORT = 8767

# Time constant of the EMA on the model's output, in seconds. The features are
# already smoothed at model.SMOOTH_S, so this only takes the last of the
# frame-to-frame jitter off; keep it short or the knob visibly lags the music.
OUTPUT_SMOOTH_S = 0.3

# Percentiles the --stretch option maps onto 0 and 1. A model fitted on one
# track often predicts over a narrow band on another, which is musically
# correct but visually dull; stretching is a presentation choice applied after
# the model, never part of it.
STRETCH_LO_PCT = 5.0
STRETCH_HI_PCT = 95.0

# Rate at which knob values are broadcast, in Hz. Matched to the feature frame
# rate: there is no more information than one value per frame.
BROADCAST_HZ = 20.0


connected = set()


async def handler(websocket):
    connected.add(websocket)
    print('client connected')
    try:
        async for _ in websocket:
            pass
    finally:
        connected.discard(websocket)
        print('client disconnected')


def load_model(path):
    with np.load(path, allow_pickle=False) as z:
        return {
            'w': z['w'], 'b': float(z['b']),
            'channel': str(z['channel']), 'deltas': bool(z['deltas']),
            'cv_r': float(z['cv_r']), 'n_tracks': int(z['n_tracks']),
            'n_sessions': int(z['n_sessions']),
        }


def predict_track(audio_path, mdl, stretch):
    """Feature-extract the track (using the cache) and return (values, rate,
    playback_array, samplerate) with one model output per frame."""
    digest = db.file_sha256(audio_path)
    feats, playback, samplerate = feat.load_or_build(audio_path, digest)
    x = M.build_features(feats['logmel'], feats['scalars'],
                         feats['frame_rate_hz'], deltas=mdl['deltas'])
    if x.shape[1] != mdl['w'].size:
        raise SystemExit(
            f"model expects {mdl['w'].size} features but this build produced "
            f"{x.shape[1]}; the model predates a change to model.py -- refit it")

    y = M.predict(x, mdl['w'], mdl['b'])

    alpha = np.exp(-1.0 / (OUTPUT_SMOOTH_S * feats['frame_rate_hz']))
    acc = float(y[0])
    for i in range(y.size):
        acc = alpha * acc + (1.0 - alpha) * y[i]
        y[i] = acc

    raw_lo, raw_hi = float(y.min()), float(y.max())
    if stretch:
        lo = float(np.percentile(y, STRETCH_LO_PCT))
        hi = float(np.percentile(y, STRETCH_HI_PCT))
        if hi - lo > 1e-6:
            y = np.clip((y - lo) / (hi - lo), 0.0, 1.0)
    return y, feats['frame_rate_hz'], playback, samplerate, (raw_lo, raw_hi)


async def broadcast_loop(values, frame_rate, player, knob, quiet):
    """Broadcast the knob value for whatever frame is currently audible.

    Driven off the player's clock rather than a timer, so the knob stays lined
    up with the sound even if this loop is late -- and so a seek or an underrun
    cannot make it drift.
    """
    from message import MsgControlChange

    period = 1.0 / BROADCAST_HZ
    last_sent = None
    last_frame = -1
    while True:
        tick = time.time()
        pos = player.position()
        frame = min(int(pos * frame_rate), values.size - 1)
        if frame != last_frame:
            last_frame = frame
            value = float(values[frame])
            # Only broadcast on change, matching apc40_control.py's quiet idle
            # knobs so this cannot fight other controllers while it sits still.
            if last_sent is None or abs(value - last_sent) > 1e-4:
                last_sent = value
                websockets.broadcast(connected,
                                     MsgControlChange(knob, value).to_json())
                if not quiet:
                    bar = '#' * int(value * 40)
                    sys.stdout.write(f'\r{pos:6.1f}s  knob {knob}  '
                                     f'{value:5.3f} |{bar:<40}|')
                    sys.stdout.flush()
        if player.finished:
            break
        await asyncio.sleep(max(0.0, period - (time.time() - tick)))
    print()


async def main_async(args):
    mdl = load_model(args.model)
    print(f"model '{mdl['channel']}': fitted on {mdl['n_tracks']} track(s), "
          f"{mdl['n_sessions']} session(s), cv r {mdl['cv_r']:+.3f}, "
          f"deltas {'on' if mdl['deltas'] else 'off'}")
    if mdl['n_tracks'] < 5:
        print('NOTE: this model has seen too few tracks for its output on new '
              'music to mean anything beyond a smoke test.')

    values, frame_rate, playback, samplerate, raw = predict_track(
        os.path.abspath(args.audio), mdl, args.stretch)
    print(f'predicted {values.size} frames at {frame_rate:g} Hz; '
          f'raw range {raw[0]:.3f}..{raw[1]:.3f}'
          + ('  (stretched to 0..1 for display)' if args.stretch else ''))
    print(f'output: mean {values.mean():.3f} std {values.std():.3f}')

    player = Player(playback, samplerate)
    try:
        async with websockets.serve(handler, '0.0.0.0', WS_PORT):
            print(f'serving ws://0.0.0.0:{WS_PORT} -> knob {args.knob}; '
                  f'playing {os.path.basename(args.audio)}')
            if args.wait:
                print('waiting for a client to connect ...')
                while not connected:
                    await asyncio.sleep(0.1)
            player.set_playing(True)
            await broadcast_loop(values, frame_rate, player, args.knob,
                                 args.quiet)
    finally:
        player.close()


def main():
    parser = argparse.ArgumentParser(
        description='Play a track and drive a knob from a fitted model.')
    parser.add_argument('audio')
    parser.add_argument('model')
    parser.add_argument('--knob', type=int, default=10,
                        help='knob index to drive (default 10 = CH_ZOOM)')
    parser.add_argument('--stretch', action='store_true', default=True,
                        help='rescale the output to fill 0..1 (default on)')
    parser.add_argument('--no-stretch', dest='stretch', action='store_false')
    parser.add_argument('--wait', action='store_true',
                        help='hold playback until a websocket client connects')
    parser.add_argument('--quiet', action='store_true',
                        help='no per-frame meter on stdout')
    args = parser.parse_args()
    if not os.path.exists(args.audio):
        raise SystemExit(f'no such audio file: {args.audio}')
    asyncio.run(main_async(args))


if __name__ == '__main__':
    main()
