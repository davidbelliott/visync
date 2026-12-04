import * as THREE from 'three';
import { Scene, MIDI_SYNCS_PER_BEAT } from './scene.js';
import { PhaseLockedBeats, clamp } from '../util.js';
import { load_dither, dithered } from '../dither.js';
import { ISOMETRIC_TILT } from '../stepped_rotation.js';
import { CH_EXPAND_X } from '../controller_map.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

// One horizontal helix across the frame, mirrored about its opening at the
// centre: its radius is the audio amplitude (MsgAudioInfo's `peak`, dBFS,
// from adapter.py -a), flowing out from the opening to both ends while the
// whole coil turns one way. The opening is now, and each point a fraction f
// of the way out to either end is the amplitude HISTORY_SPAN_S * f ago. This
// level and below draws the strands on the axis, AMP_DB_MAX and above at full
// radius, linear in dB between, so the helix follows the music's loudness as
// heard. -60 dBFS sits just above a quiet room's noise.
const AMP_DB_MIN = -60;
// 0 dBFS = digital full scale.
const AMP_DB_MAX = 0;
// Radius (world units) at AMP_DB_MAX: the old
// beat pulse's peak, spanning the frame at the default zoom.
const MAX_RADIUS = 5;
// Easing time constants (s) onto the latest amplitude: a near-instant attack
// so hits land on time, a slower release so the helix settles rather than
// flickering with each ~8 ms audio message.
const AMP_ATTACK_TAU_S = 0.01;
const AMP_RELEASE_TAU_S = 0.12;
// Low-pass (one-pole) time constant (s) after that envelope: rounds off its
// corners and per-message jitter, so the history reads as smooth swells
// rather than a jagged trace, while a kick still rises within ~0.1 s.
const AMP_LPF_TAU_S = 0.04;
// Knob 3 (CH_EXPAND_X, "04" in the HUD) low-passes the audio the amplitude
// is taken from: at the top of its travel the full-band peak, at the bottom
// only what gets through the adapter's lowest cutoff (50 Hz: the kick and
// sub-bass), sweeping the octave ladder between (audio_info.LOWPASS_HZ, its
// peaks interpolated in dB) so the helix narrows from the whole mix onto the
// low end. Full band until the knob moves.
const CH_AMP_CUTOFF = CH_EXPAND_X;
// No audio message for this long (s), e.g. the adapter stopped: treat it as
// silence, so the helix collapses instead of freezing at the last level.
const AUDIO_STALE_S = 0.25;
// Turns from the opening out to each end, and the rise per turn (world
// units): 40 tightly wound turns over 40 units, so the history reads as a
// dense coil.
const HELIX_TURNS = 40;
const TURN_RISE = 1;
// Line vertices from the opening out to each end: ~50 a turn keeps it round.
const NUM_VERTICES = 2048;
// Seconds of amplitude history over the helix's whole length: changes
// travel down at 20 units/s (HELIX_TURNS * TURN_RISE / this), so ~0.35 s
// shows at the default zoom and a hit stays on screen long enough to follow.
const HISTORY_SPAN_S = 2;
// Rate (Hz) the eased radius is recorded at, interpolated between frames:
// above the ~120 Hz audio messages, so the history keeps every hit's attack.
const HISTORY_RATE_HZ = 240;
// Ring capacity: the whole span, plus a sample either side for interpolation.
const HISTORY_LEN = Math.ceil(HISTORY_SPAN_S * HISTORY_RATE_HZ) + 2;
// Turns of the whole coil per beat, so it spins in step with the music.
const TURNS_PER_BEAT = 1;

// A strand's angle (rad) about the helix's axis at s (-1..1 along it, the
// opening at 0) after `beats` beats: HELIX_TURNS turns from the opening to
// each end, the whole coil turning TURNS_PER_BEAT a beat.
function helix_angle(s, beats) {
    return 2 * Math.PI * (beats * TURNS_PER_BEAT - s * HELIX_TURNS);
}

// Rotation (rad) about the group origin (the helix's opening, at the frame's
// centre), identical to the spinning robots scene's so the two step in
// lockstep: yaw every 45 deg from a quarter-turn diagonal base, pitch
// starting tilted towards the viewer.
const YAW_BASE = Math.PI / 4;
const PITCH_BASE = ISOMETRIC_TILT;
// Pitches the helix allows: the isometric tilt up or down, never level,
// where it would be seen dead on from the side, its coils flattened into a
// zigzag and the opening edge-on. While it shows, the other stepped scenes
// skip level too (see stepped_pitch_stops in main.js).
const HELIX_PITCHES = [-ISOMETRIC_TILT, ISOMETRIC_TILT];

export class HelixScene extends Scene {
    constructor(context) {
        super(context, 'helix');
        this.frustum_size = 10;
        this.cam_orth = new THREE.OrthographicCamera(
            -this.frustum_size / 2,
            this.frustum_size / 2,
            this.frustum_size / 2,
            -this.frustum_size / 2, -1000, 1000);
        this.camera = this.cam_orth;

        this.base_group = new THREE.Group();
        this.clear();


        // The shared view rotation in eased steps (see YAW_BASE).
        this.stepped_pitches = HELIX_PITCHES;
        this.base_group.rotation.x = PITCH_BASE;
        this.base_group.rotation.y = YAW_BASE;
        this.add(this.base_group);


        const material = new THREE.LineBasicMaterial({ color: "white" });

        // One strand along x from -length to +length (vertex NUM_VERTICES - 1
        // at the centre), filled in by update_helix, and its partner a half
        // turn about the x axis. Not frustum-culled: its bounding sphere
        // would be computed once, before any radius.
        this.geom = new THREE.BufferGeometry();
        this.geom.setAttribute('position', new THREE.BufferAttribute(
            new Float32Array((2 * NUM_VERTICES - 1) * 3), 3));
        const line = new THREE.Line(this.geom, material);
        line.frustumCulled = false;
        const line2 = line.clone();
        line2.rotation.x = Math.PI;
        this.base_group.add(line, line2);

        // Create the vectors (arrows)
        {
            this.vectors = [];
            const vector_loader = new STLLoader();
            const vector_loader_promise = vector_loader.loadAsync('stl/vector.stl');
            Promise.all([vector_loader_promise, load_dither()]).then(([geom, dither]) => {
                    this.vector_mat = dithered(
                        new THREE.MeshLambertMaterial({ color: 'blue' }), dither);
                    for (let i = 0; i < 2; i++) {
                        const vector = new THREE.Mesh(geom, this.vector_mat);
                        vector.scale.multiplyScalar(1 / 100);
                        vector.rotation.x = Math.PI / 2 * (i * 2 - 1);
                        this.vectors.push(vector);
                        //this.base_group.add(vector);
                    }
            });
        }

        // Create lighting
        {
            this.light = new THREE.PointLight("white", 200, 0, 0.8);
            this.light.position.set(0, 10, 10);
            this.add(this.light);
        }

        // The helix turns turns_per_beat times a beat, in step with the
        // music: its angle is driven by a beat count locked to the MIDI clock.
        this.spin_beats = new PhaseLockedBeats();
        // The radius at the top (the low-passed envelope), the envelope
        // (attack/release follower), the latest amplitude's radius it eases
        // onto (see AMP_*), and when audio last arrived (s, performance.now
        // clock).
        this.radius = 0;
        this.envelope = 0;
        this.target_radius = 0;
        this.last_audio_s = -Infinity;
        // Where knob 3 sits on the ladder of low-passed peaks plus the full
        // band (see CH_AMP_CUTOFF): 0 = the lowest cutoff, 1 = full band.
        this.amp_cutoff = 1;
        this.bind(CH_AMP_CUTOFF, (v) => { this.amp_cutoff = v; });
        // The top radius's history, sample k recorded at k / HISTORY_RATE_HZ
        // s of scene time (ring, indexed k % HISTORY_LEN; 0 before the start),
        // the scene time now, and the samples recorded so far.
        this.history = new Float32Array(HISTORY_LEN);
        this.history_time = 0;
        this.history_count = 0;

        // The shared view zoom scales this camera (see Scene.bind_zoom).
        this.bind_zoom();
    }

    anim_frame(dt) {
        this.base_group.rotation.x = this.stepped_pitch();
        this.base_group.rotation.y = YAW_BASE + this.stepped_yaw();

        const stale = performance.now() / 1000 - this.last_audio_s > AUDIO_STALE_S;
        const target = stale ? 0 : this.target_radius;
        const tau = target > this.envelope ? AMP_ATTACK_TAU_S : AMP_RELEASE_TAU_S;
        this.envelope += (target - this.envelope) * (1 - Math.exp(-dt / tau));
        const prev_radius = this.radius;
        this.radius += (this.envelope - this.radius) * (1 - Math.exp(-dt / AMP_LPF_TAU_S));
        this.record_history(prev_radius, dt);

        const curve_time = this.spin_beats.advance(dt, this.get_local_bpm());
        this.update_helix(curve_time);

        for (let i = 0; i < this.vectors.length; i++) {
            const angle = helix_angle(0, curve_time);
            const x = this.radius * Math.cos(angle);
            const y = 1 + (2 * i - 1);
            const z = -this.radius * Math.sin(angle);
            this.vectors[i].position.set(x, y, z);
        }
    }

    // s runs -1..1 along the helix, the opening (now) at s = 0 and each
    // side the history at distance |s|, so bulges travel out to both ends at
    // the same speed while the coil, unbroken through the opening, turns one
    // way.
    update_helix(curve_time) {
        const positions = this.geom.getAttribute('position');
        const half = NUM_VERTICES - 1;
        const length = HELIX_TURNS * TURN_RISE;
        for (let i = 0; i < positions.count; i++) {
            const s = (i - half) / half;
            const radius = this.radius_ago(Math.abs(s) * HISTORY_SPAN_S);
            const angle = helix_angle(s, curve_time);
            positions.setXYZ(i, s * length, radius * Math.cos(angle), -radius * Math.sin(angle));
        }
        positions.needsUpdate = true;
    }

    // Advance scene time by dt, recording the samples it passes, each
    // interpolated between the previous frame's radius and this one's.
    record_history(prev_radius, dt) {
        const start = this.history_time;
        this.history_time += dt;
        while (this.history_count / HISTORY_RATE_HZ <= this.history_time) {
            const t = this.history_count / HISTORY_RATE_HZ;
            const f = dt > 0 ? clamp((t - start) / dt, 0, 1) : 1;
            this.history[this.history_count % HISTORY_LEN] =
                prev_radius + f * (this.radius - prev_radius);
            this.history_count++;
        }
    }

    // The top radius `age` s ago, interpolated between recorded samples (the
    // current radius past the newest, 0 before the first).
    radius_ago(age) {
        const pos = (this.history_time - age) * HISTORY_RATE_HZ;
        if (pos < 0) {
            return 0;
        }
        const k = Math.floor(pos);
        const newest = this.history_count - 1;
        const a = this.history[k % HISTORY_LEN];
        const b = k + 1 > newest ? this.radius : this.history[(k + 1) % HISTORY_LEN];
        return a + (pos - k) * (b - a);
    }

    // The input is what the room hears now, so unlike beats it isn't
    // latency-delayed.
    handle_audio_info(avg, peak, spectrum, smoothed, samplerate, peak_lowpass) {
        this.last_audio_s = performance.now() / 1000;
        const db = this.cutoff_peak_db(peak, peak_lowpass ?? []);
        const level = clamp((db - AMP_DB_MIN) / (AMP_DB_MAX - AMP_DB_MIN), 0, 1);
        this.target_radius = level * MAX_RADIUS;
    }

    // The peak (dBFS) at knob 3's cutoff: its position along the ladder of
    // low-passed peaks (lowest cutoff first) with the full-band peak on top,
    // evenly spaced, interpolated between the neighbours either side.
    cutoff_peak_db(peak, peak_lowpass) {
        const steps = peak_lowpass.length;  // ladder rungs above the lowest
        const pos = this.amp_cutoff * steps;
        const i = Math.min(Math.floor(pos), steps - 1);
        if (i < 0) {
            return peak;    // no ladder (an older adapter): full band only
        }
        const lo = peak_lowpass[i];
        const hi = i + 1 < steps ? peak_lowpass[i + 1] : peak;
        return lo + (pos - i) * (hi - lo);
    }

    handle_sync_raw(sync_rate_hz, sync_idx) {
        super.handle_sync_raw(sync_rate_hz, sync_idx);
        this.spin_beats.lock(sync_idx / MIDI_SYNCS_PER_BEAT);
    }
}
