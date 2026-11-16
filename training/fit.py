"""Fit a ridge head for one labelled channel and report how well it holds up.

Joins every non-discarded session for a channel to its track's cached features,
undoes reaction lag, and fits a small ridge regression (see model.py for why
small). Saves the weights to an .npz that predict.py loads.

Run:
    .venv/bin/python fit.py training_data/database.db -c energy
    .venv/bin/python fit.py training_data/database.db -c energy -o models/energy.npz

Read the output in this order:

  cv r          mean held-out correlation over contiguous blocks. The number
                that matters. With one track it says "the features predict the
                label on stretches of this track it did not see" -- which is
                worth knowing, but is NOT evidence of generalization to other
                music. Only more tracks can show that.
  in-sample r   fit on data it trained on. Much higher than cv r means
                overfitting; with ~20 effective samples per track, expect a gap.
  per-block     the spread matters as much as the mean. One good block and four
                bad ones is luck, not a model.
"""

import argparse
import os

import numpy as np

import db
import features as feat
import model as M

# How much cross-validated r the trajectory features must add before they are
# worth 4x the dimensions. Set from the observed noise floor of blocked CV on a
# single track, where per-block scores spread by several tenths.
DELTA_MIN_GAIN = 0.02


def load_channel(conn, channel_name):
    """Every usable (track, session) pair for a channel, with features loaded.

    Returns a list of dicts: track path, label vector aligned to frame index,
    the track's feature arrays, and the frame rate.
    """
    chan = conn.execute('SELECT * FROM channel WHERE name = ?',
                        (channel_name,)).fetchone()
    if chan is None:
        raise SystemExit(f"no channel named '{channel_name}' in this database")

    sessions = conn.execute("""
        SELECT s.*, t.path AS track_path
        FROM session s JOIN track t ON t.id = s.track_id
        WHERE s.status != ? AND ? IN (s.x_channel_id, s.y_channel_id)
        ORDER BY s.id
    """, (db.STATUS_DISCARDED, chan['id'])).fetchall()
    if not sessions:
        raise SystemExit(f"no sessions label channel '{channel_name}'")

    root = db.db_dir(conn)
    out = []
    for s in sessions:
        audio = os.path.join(root, s['track_path'])
        cache = feat.cache_path(audio)
        if not os.path.exists(cache):
            print(f'  session {s["id"]}: no feature cache for '
                  f'{s["track_path"]} -- run label.py on it, or delete the '
                  f'session; skipping')
            continue
        with np.load(cache, allow_pickle=False) as z:
            logmel, scalars = z['logmel'], z['scalars']
            rate = float(z['frame_rate_hz'])

        rows = conn.execute(
            'SELECT frame_idx, value FROM label WHERE session_id = ? AND '
            'channel_id = ? ORDER BY frame_idx', (s['id'], chan['id'])).fetchall()
        if not rows:
            continue
        # Labels are keyed by frame index; place them on a dense vector and
        # keep only the span that is both labelled and has features.
        n = min(logmel.shape[0], rows[-1]['frame_idx'] + 1)
        y = np.full(n, np.nan)
        for r in rows:
            if r['frame_idx'] < n:
                y[r['frame_idx']] = r['value']
        out.append({'session_id': s['id'], 'track': s['track_path'],
                    'logmel': logmel[:n], 'scalars': scalars[:n],
                    'y': y, 'frame_rate': rate})
    if not out:
        raise SystemExit('no sessions had usable features')
    return chan, out


def assemble(datasets, deltas):
    """Stack per-session feature/label matrices into one training set.

    Features are built (and standardized) per session before stacking, never
    across the pool -- that is the whole point of per-track standardization.
    Frames whose label is missing are dropped here.
    """
    xs, ys, groups = [], [], []
    for i, d in enumerate(datasets):
        x = M.build_features(d['logmel'], d['scalars'], d['frame_rate'],
                             deltas=deltas)
        y, n = M.shift_labels(d['y'], d['frame_rate'])
        x = x[:n]
        keep = ~np.isnan(y)
        xs.append(x[keep])
        ys.append(y[keep])
        groups.append(np.full(keep.sum(), i))
    return np.vstack(xs), np.concatenate(ys), np.concatenate(groups)


def effective_samples(y, frame_rate):
    """Rough count of independent samples: total frames divided by the lag at
    which the label's autocorrelation falls below 1/e. The honest denominator
    for judging how many parameters the data can support."""
    yc = y - y.mean()
    if yc @ yc <= 0:
        return 0.0, 0.0
    ac = np.correlate(yc, yc, 'full')[len(yc) - 1:] / (yc @ yc)
    below = np.argmax(ac < 1.0 / np.e)
    tau = int(below) if below > 0 else len(yc)
    return len(yc) / max(tau, 1), tau / frame_rate


def main():
    parser = argparse.ArgumentParser(
        description='Fit a ridge head for one labelled channel.')
    parser.add_argument('database')
    parser.add_argument('-c', '--channel', required=True)
    parser.add_argument('-o', '--out', help='where to write the model '
                        '(default models/<channel>.npz beside the database)')
    parser.add_argument('--deltas', choices=('auto', 'on', 'off'), default='auto',
                        help='include trajectory features; auto picks whichever '
                             'cross-validates better (default)')
    args = parser.parse_args()

    conn = db.connect(args.database)
    chan, datasets = load_channel(conn, args.channel)
    print(f"channel '{chan['name']}': {len(datasets)} session(s), "
          f"{len({d['track'] for d in datasets})} track(s)")
    for d in datasets:
        n_eff, tau = effective_samples(d['y'][~np.isnan(d['y'])], d['frame_rate'])
        print(f"  session {d['session_id']}: {d['track']}  "
              f"{int((~np.isnan(d['y'])).sum())} labels, "
              f"autocorr {tau:.1f}s -> ~{n_eff:.0f} effective samples")

    variants = {'off': False, 'on': True} if args.deltas == 'auto' \
        else {args.deltas: args.deltas == 'on'}

    results = {}
    for name, use_deltas in variants.items():
        x, y, _ = assemble(datasets, use_deltas)
        w, b, rep = M.fit_ridge(x, y)
        results[name] = (w, b, rep, x.shape)
        print(f"\ndeltas {name}: {x.shape[1]} features, {x.shape[0]} frames")
        print(f"  alpha {rep['alpha']:<8g} cv r {rep['cv_r']:+.3f}   "
              f"in-sample r {rep['in_sample_r']:+.3f}")
        print('  per-block r: ' + '  '.join(f'{s:+.3f}' for s in rep['cv_blocks']))

    # Parsimony tiebreak: cross-validated r over ~20 effective samples is
    # noisy to a few hundredths, so picking the argmax would routinely choose
    # 48 features over 12 on a difference that means nothing. Deltas have to
    # beat the simpler model by DELTA_MIN_GAIN to be taken.
    name = 'off' if 'off' in results else next(iter(results))
    if 'on' in results and 'off' in results:
        gain = results['on'][2]['cv_r'] - results['off'][2]['cv_r']
        if gain > DELTA_MIN_GAIN:
            name = 'on'
        print(f"\npicked deltas={name}: deltas gain {gain:+.3f} cv r, "
              f"{'above' if gain > DELTA_MIN_GAIN else 'within noise of'} the "
              f"{DELTA_MIN_GAIN:+.2f} threshold to justify "
              f"{results['on'][3][1]} features over {results['off'][3][1]}")
    w, b, rep, shape = results[name]

    out = args.out or os.path.join(db.db_dir(conn), 'models',
                                   f'{chan["name"]}.npz')
    os.makedirs(os.path.dirname(out), exist_ok=True)
    np.savez(out, w=w, b=np.float64(b), channel=np.str_(chan['name']),
             deltas=np.bool_(name == 'on'), lag_s=np.float64(M.LAG_S),
             alpha=np.float64(rep['alpha']), cv_r=np.float64(rep['cv_r']),
             in_sample_r=np.float64(rep['in_sample_r']),
             n_sessions=np.int64(len(datasets)),
             n_tracks=np.int64(len({d['track'] for d in datasets})),
             mel_groups=np.int64(M.MEL_GROUPS), smooth_s=np.float64(M.SMOOTH_S))
    print(f'\nwrote {out}')
    if len({d['track'] for d in datasets}) < 5:
        print('NOTE: fitted on fewer than 5 tracks. cv r here measures '
              'within-track prediction only; it cannot tell you whether this '
              'transfers to other music.')
    conn.close()


if __name__ == '__main__':
    main()
