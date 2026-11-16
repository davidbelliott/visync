import * as THREE from 'three';
import { Scene, MIDI_SYNCS_PER_BEAT } from './scene.js';
import { ShaderLoader, PhaseLockedBeats, clamp } from '../util.js';
import { ISOMETRIC_TILT } from '../stepped_rotation.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';

// The helix's radius is the audio amplitude (MsgAudioInfo's `peak`, dBFS,
// from adapter.py -a), scrolling down it: the top (tau = 1) is now, and each
// point lower down is the amplitude HISTORY_SPAN_S * (1 - tau) ago. This
// level and below draws the strands on the axis, AMP_DB_MAX and above at full
// radius, linear in dB between, so the helix follows the music's loudness as
// heard. -60 dBFS sits just above a quiet room's noise.
const AMP_DB_MIN = -60;
// 0 dBFS = digital full scale.
const AMP_DB_MAX = 0;
// Radius (world units, before the curve's scale) at AMP_DB_MAX: the old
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
// No audio message for this long (s), e.g. the adapter stopped: treat it as
// silence, so the helix collapses instead of freezing at the last level.
const AUDIO_STALE_S = 0.25;
// Turns along the whole helix, and its rise per turn (world units, before
// the curve's scale): 40 tightly wound turns over 40 units, so the history
// reads as a dense coil.
const HELIX_TURNS = 40;
const TURN_RISE = 1;
// Line vertices along the whole helix: ~50 a turn keeps it round.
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
// Layouts (scene states, arrow keys): one horizontal helix across the frame,
// twice the length, whose opening is at its middle (the centre of the frame)
// so the history flows out to both ends while the whole coil turns one way;
// or the helix hanging down from its opening near the top of the frame.
const STATE_OUTWARD = 0;
const STATE_SINGLE = 1;
const NUM_STATES = 2;
// Single layout: height of the helix's top (its opening, where the live
// amplitude enters), as a fraction of the frame above centre (0.5 = the top
// edge): near the top so most of the screen shows the history scrolling
// down, with room left for the opening's spread when pitched towards the
// viewer.
const TOP_Y_FRACTION = 0.35;

// Double Helix Curve
class HelixCurve extends THREE.Curve {
    constructor(scale) {
        super();
        this.scale = scale;
        this.turns_per_length = HELIX_TURNS;
        this.turns_per_beat = 1;
    }

    // time: beats elapsed, so the helix turns turns_per_beat a beat.
    getAngle(tau, time) {
        const t = tau * this.turns_per_length + time * this.turns_per_beat;
        return 2 * Math.PI * t;
    }

    getHeight(tau) {
        const t = tau * this.turns_per_length;
        return TURN_RISE * (t - this.turns_per_length); // 0 at the top (tau = 1)
    }

    // radius: world units before scale. target: written in place, so the
    // per-frame vertex loop doesn't allocate.
    getPointWithRadius(tau, time, radius, target = new THREE.Vector3()) {
        const angle = this.getAngle(tau, time);
        const x = radius * Math.cos(angle);
        const z = -radius * Math.sin(angle);
        const y = this.getHeight(tau);
        return target.set(x, y, z).multiplyScalar(this.scale);
    }

    getPoint(tau, target) {
        return this.getPointWithRadius(tau, 0, 0, target);
    }
}

// Rotation (rad) about the group origin (the outward layout's centre, or
// the single helix's opening), identical to the
// spinning robots scene's so the two step in lockstep: yaw every 45 deg from a
// quarter-turn diagonal base, pitch starting tilted towards the viewer.
const YAW_BASE = Math.PI / 4;
const PITCH_BASE = ISOMETRIC_TILT;
// Pitches the helix allows: the isometric tilt up or down, never level,
// where it would be seen dead on from the side, its coils flattened into a
// zigzag and the opening edge-on. While it shows, the other stepped scenes
// skip level too (see stepped_pitch_stops in main.js).
const HELIX_PITCHES = [-ISOMETRIC_TILT, ISOMETRIC_TILT];

export class HelixScene extends Scene {
    constructor(context) {
        super(context, 'helix', NUM_STATES);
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

        // One strand's geometry, drawn twice: the second copy is turned a
        // half turn about the axis.
        this.curve = new HelixCurve(1);
        this.geom = new THREE.BufferGeometry();
        this.geom.setFromPoints(this.curve.getPoints(NUM_VERTICES - 1));

        // Single layout: both strands hanging down from the opening at the
        // group's origin.
        this.single_group = new THREE.Group();
        const line = new THREE.Line(this.geom, material);
        const line2 = line.clone();
        line2.rotation.y = Math.PI;
        this.single_group.add(line, line2);
        this.base_group.add(this.single_group);

        // Outward layout: one strand along x from -length to +length (vertex
        // NUM_VERTICES - 1 at the centre), filled in by update_outward, and
        // its partner a half turn about the x axis. Not frustum-culled: its
        // bounding sphere would be computed once, before any radius.
        this.outward_geom = new THREE.BufferGeometry();
        this.outward_geom.setAttribute('position', new THREE.BufferAttribute(
            new Float32Array((2 * NUM_VERTICES - 1) * 3), 3));
        this.outward_group = new THREE.Group();
        const outward_line = new THREE.Line(this.outward_geom, material);
        outward_line.frustumCulled = false;
        const outward_line2 = outward_line.clone();
        outward_line2.rotation.x = Math.PI;
        this.outward_group.add(outward_line, outward_line2);
        this.base_group.add(this.outward_group);
        this.state_transition(null, this.cur_state_idx);

        // Create the vectors (arrows)
        {
            this.vectors = [];
            const vector_loader = new STLLoader();
            const shader_loader = new ShaderLoader('glsl/chunks/dither_pars.frag',
                'glsl/chunks/dither.frag');
            const vector_loader_promise = vector_loader.loadAsync('stl/vector.stl');
            const shader_loader_promise = shader_loader.load();
            Promise.all([vector_loader_promise, shader_loader_promise]).then((results) => {
                    const geom = results[0];
                    const dither_pars = results[1][0];
                    const dither = results[1][1];
                    this.vector_mat = new THREE.MeshLambertMaterial({ color: 'blue' });
                    this.vector_mat.onBeforeCompile = (shader) => {
                        shader.fragmentShader =
                            shader.fragmentShader.replace(
                                '#include <dithering_pars_fragment>',
                                dither_pars
                            ).replace(
                                '#include <dithering_fragment>',
                                dither
                            );
                    };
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
        // The top radius's history, sample k recorded at k / HISTORY_RATE_HZ
        // s of scene time (ring, indexed k % HISTORY_LEN; 0 before the start),
        // the scene time now, and the samples recorded so far.
        this.history = new Float32Array(HISTORY_LEN);
        this.history_time = 0;
        this.history_count = 0;
        this.vertex = new THREE.Vector3();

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
        if (this.cur_state_idx == STATE_OUTWARD) {
            this.update_outward(curve_time);
        } else {
            this.update_single(curve_time);
        }

        for (let i = 0; i < this.vectors.length; i++) {
            const angle = this.curve.getAngle(1, curve_time);
            const x = this.radius * Math.cos(angle);
            const y = 1 + (2 * i - 1);
            const z = -this.radius * Math.sin(angle);
            this.vectors[i].position.set(x, y, z);
        }
    }

    // The hanging helix: tau = 1 (the opening) at the top is now.
    update_single(curve_time) {
        const positions = this.geom.getAttribute('position');
        for (let i = 0; i < positions.count; i++) {
            const t_norm = i / (positions.count - 1);
            const radius = this.radius_ago((1 - t_norm) * HISTORY_SPAN_S);
            const p = this.curve.getPointWithRadius(t_norm, curve_time, radius, this.vertex);
            positions.setXYZ(i, p.x, p.y, p.z);
        }
        positions.needsUpdate = true;
    }

    // The horizontal helix: s runs -1..1 along it, the opening (now) at
    // s = 0 and each side the hanging helix's history at distance |s|, so
    // bulges travel out to both ends at the same speed. Its angle is the
    // hanging helix's at tau = 1 - s continued past the opening, so the coil
    // is unbroken and the whole of it turns the same way. The hanging
    // helix's (x, height, z) lie here as (height, y, z), its height being
    // -s * length on the +x side.
    update_outward(curve_time) {
        const positions = this.outward_geom.getAttribute('position');
        const half = NUM_VERTICES - 1;
        const length = HELIX_TURNS * TURN_RISE;
        for (let i = 0; i < positions.count; i++) {
            const s = (i - half) / half;
            const radius = this.radius_ago(Math.abs(s) * HISTORY_SPAN_S);
            const angle = this.curve.getAngle(1 - s, curve_time);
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
    handle_audio_info(avg, peak, spectrum, smoothed, samplerate) {
        this.last_audio_s = performance.now() / 1000;
        const level = clamp((peak - AMP_DB_MIN) / (AMP_DB_MAX - AMP_DB_MIN), 0, 1);
        this.target_radius = level * MAX_RADIUS;
    }

    // Show the state's layout: the horizontal helix turning about the
    // frame's centre, or the hanging one turning about its opening near the
    // top.
    state_transition(old_state_idx, new_state_idx) {
        const outward = new_state_idx == STATE_OUTWARD;
        this.outward_group.visible = outward;
        this.single_group.visible = new_state_idx == STATE_SINGLE;
        this.base_group.position.set(0, outward ? 0 : this.frustum_size * TOP_Y_FRACTION, 0);
    }

    handle_sync_raw(sync_rate_hz, sync_idx) {
        super.handle_sync_raw(sync_rate_hz, sync_idx);
        this.spin_beats.lock(sync_idx / MIDI_SYNCS_PER_BEAT);
    }
}
