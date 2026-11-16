"""Feature assembly and ridge fitting shared by fit.py and predict.py.

Deliberately tiny. Labels within one track are autocorrelated over ~18 s, so a
6-minute track carries roughly 20 independent samples, not 7451: the model has
to have on the order of ten parameters, not hundreds. That is also why this
uses the cached log-mel and scalars directly rather than a pretrained
embedding -- a 512-dim embedding head would memorize a single track outright.

Two choices here matter more than the regression itself:

Per-track standardization. Every feature is z-scored against the statistics of
the track it came from, so the model sees shape rather than absolute level.
That is what makes a model fitted on one track mean anything on another whose
master, room and gain differ, and it matches the "relative to the recent set"
reasoning from the design discussion -- the prediction is "energetic for this
track", not an absolute scale. The cost is that absolute loudness is
deliberately discarded; a live version would z-score against a rolling window
instead of the whole file.

Label lag. A human riding a pad reacts a few hundred ms after the music. The
labels are therefore shifted back by LAG_S before fitting, so the model learns
to respond when the music changes rather than when the hand did. Measured on
the first session, the label/rms correlation peaks around 500-700 ms.
"""

import numpy as np

# How far labels are shifted back to undo reaction lag, in seconds.
LAG_S = 0.6

# Mel bands are averaged down to this many log-spaced groups. 64 bands is far
# too many dimensions for ~20 effective samples; 8 keeps a coarse spectral
# shape (sub-bass through to cymbals) at a dimensionality the data can support.
MEL_GROUPS = 8

# Time constant of the EMA applied to every feature, in seconds. The axes being
# labelled move over seconds, so smoothing to roughly that timescale removes
# per-frame noise the label cannot possibly be tracking.
SMOOTH_S = 2.0

# Lookbacks for the trajectory features, in seconds. Differences against the
# smoothed past give the model direction of travel -- needed for anything
# build/tension shaped, and cheap. Used only when build_features(deltas=True).
DELTA_LAGS_S = (3.0, 10.0, 30.0)

# Ridge penalties tried by the blocked cross-validation in fit_ridge.
ALPHA_GRID = (0.1, 1.0, 10.0, 100.0, 1000.0, 10000.0)

# Contiguous blocks used for cross-validation. Random frame splits would leak
# badly: neighbouring frames are nearly identical, so a random holdout scores
# near-perfectly while saying nothing about generalization. Contiguous blocks
# at least ask the model to predict a stretch it has not seen.
CV_BLOCKS = 5


def _ema(x, tau_s, frame_rate):
    """Causal exponential moving average down the time axis. Causal because
    predict.py has to run this on a live stream where the future is unavailable;
    using a centred filter at fit time would train on information the runtime
    cannot have."""
    alpha = np.exp(-1.0 / (tau_s * frame_rate))
    out = np.empty_like(x)
    acc = x[0].copy()
    for i in range(x.shape[0]):
        acc = alpha * acc + (1.0 - alpha) * x[i]
        out[i] = acc
    return out


def raw_features(logmel, scalars):
    """Per-frame feature block before smoothing or standardization.

    Columns: MEL_GROUPS mel-group means (dB), then rms (dB), log10 centroid,
    flatness, log1p flux. The last three are compressed because flux and
    centroid span orders of magnitude in linear units, which would make the
    ridge penalty mean wildly different things per column.
    """
    n_mels = logmel.shape[1]
    edges = np.linspace(0, n_mels, MEL_GROUPS + 1).astype(int)
    groups = np.stack([logmel[:, a:b].mean(axis=1)
                       for a, b in zip(edges[:-1], edges[1:])], axis=1)
    rms = scalars[:, 0:1]
    centroid = np.log10(np.maximum(scalars[:, 1:2], 1.0))
    flatness = scalars[:, 2:3]
    flux = np.log1p(np.maximum(scalars[:, 3:4], 0.0))
    return np.hstack([groups, rms, centroid, flatness, flux]).astype(np.float64)


def build_features(logmel, scalars, frame_rate, deltas=False):
    """Smoothed, per-track standardized feature matrix (n_frames, n_features).

    Standardizing here -- inside the per-track function, against this track's
    own statistics -- is what makes the result comparable across tracks. See
    the module docstring.
    """
    x = _ema(raw_features(logmel, scalars), SMOOTH_S, frame_rate)
    cols = [x]
    if deltas:
        for lag_s in DELTA_LAGS_S:
            lag = max(1, int(round(lag_s * frame_rate)))
            past = np.vstack([np.repeat(x[:1], lag, axis=0), x[:-lag]])
            cols.append(x - past)
    x = np.hstack(cols)
    mean = x.mean(axis=0)
    std = x.std(axis=0)
    std[std < 1e-9] = 1.0
    return (x - mean) / std


def shift_labels(y, frame_rate, lag_s=LAG_S):
    """Undo reaction lag: label frame i is really about audio frame i - lag, so
    pair y[i+lag] with X[i]. Returns (y_aligned, n_usable) -- the tail of the
    track loses `lag` frames, which at 0.6 s is 12 of several thousand."""
    lag = int(round(lag_s * frame_rate))
    if lag <= 0:
        return y, len(y)
    return y[lag:], len(y) - lag


def _pearson(a, b):
    a = a - a.mean()
    b = b - b.mean()
    denom = np.sqrt((a @ a) * (b @ b))
    return float(a @ b / denom) if denom > 0 else 0.0


def _solve(x, y, alpha):
    """Ridge with an unpenalized intercept (obtained by centring both sides)."""
    xm, ym = x.mean(axis=0), y.mean()
    xc, yc = x - xm, y - ym
    w = np.linalg.solve(xc.T @ xc + alpha * np.eye(x.shape[1]), xc.T @ yc)
    return w, float(ym - xm @ w)


def blocked_cv(x, y, alpha, n_blocks=CV_BLOCKS):
    """Mean held-out Pearson r over contiguous blocks, plus the per-block
    scores. Pearson rather than RMSE because what matters downstream is whether
    the signal moves with the music; a constant offset is harmless once the
    output is mapped onto a knob."""
    bounds = np.linspace(0, len(y), n_blocks + 1).astype(int)
    scores = []
    for i in range(n_blocks):
        lo, hi = bounds[i], bounds[i + 1]
        test = np.zeros(len(y), dtype=bool)
        test[lo:hi] = True
        if test.all() or not test.any():
            continue
        w, b = _solve(x[~test], y[~test], alpha)
        scores.append(_pearson(y[test], x[test] @ w + b))
    return (float(np.mean(scores)) if scores else 0.0), scores


def fit_ridge(x, y, alphas=ALPHA_GRID, n_blocks=CV_BLOCKS):
    """Pick alpha by blocked CV, then refit on everything.

    Returns (w, b, report) where report carries the chosen alpha, its CV score
    and per-block scores, and the in-sample score -- the gap between the last
    two is the overfitting readout.
    """
    best = None
    table = []
    for alpha in alphas:
        score, blocks = blocked_cv(x, y, alpha, n_blocks)
        table.append((alpha, score, blocks))
        if best is None or score > best[1]:
            best = (alpha, score, blocks)
    alpha, cv_score, blocks = best
    w, b = _solve(x, y, alpha)
    return w, b, {
        'alpha': alpha,
        'cv_r': cv_score,
        'cv_blocks': blocks,
        'in_sample_r': _pearson(y, x @ w + b),
        'table': table,
    }


def predict(x, w, b):
    """Model output clamped to the [0, 1] range knobs live in."""
    return np.clip(x @ w + b, 0.0, 1.0)
