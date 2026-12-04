
import * as THREE from 'three';
import { Scene, MIDI_SYNCS_PER_BEAT } from './scene.js';
import { UPRIGHT_PITCHES, ISOMETRIC_TILT } from '../stepped_rotation.js';
import { load_dither } from '../dither.js';
import {
    lerp_scalar,
    ease,
    update_persp_camera_aspect,
    update_orth_camera_aspect,
    rand_int,
    clamp,
    arr_eq,
    ShaderLoader,
    PhaseLockedBeats,
} from '../util.js';

function create_instanced_cube(dims, color) {
    let geometry = new THREE.BoxGeometry(...dims);
    let wireframe = new THREE.EdgesGeometry(geometry);
    const wireframe_mat = new THREE.LineBasicMaterial( { color: color, linewidth: 1 } );
    const mesh = new THREE.LineSegments(wireframe, wireframe_mat);

    const fill_mat = new THREE.MeshBasicMaterial({
        color: "black",
        polygonOffset: true,
        polygonOffsetFactor: 1, // positive value pushes polygon further away
        polygonOffsetUnits: 1
    });
    const inner_geom = new THREE.BoxGeometry(...dims);
    mesh.add(new THREE.Mesh(inner_geom, fill_mat));

    return mesh;
}


function make_wireframe_circle(radius, segments, color) {
    // Make a wireframe circle using THREE.js and return it
    const geometry = new THREE.CircleGeometry(radius, segments);
    const edges_geom = new THREE.EdgesGeometry(geometry);

    const wireframe_mat = new THREE.LineBasicMaterial({
        transparent: true,
        opacity: 1.0,
        color: color,
        linewidth: 1.0});

    const circle = new THREE.LineSegments(edges_geom, wireframe_mat);
    //const circle = new THREE.Mesh(edges_geom, wireframe_mat);
    return circle;
}

class Signal {
    constructor(freq, max_amp) {
        this.freq = freq;
        this.max_amp = max_amp;
        this.amp = max_amp;
        this.target_freq = freq;
        this.start_freq = freq;
        this.move_clock = new THREE.Clock(false);
    }

    update(bpm) {
        const beats_per_sec = bpm / 60;
        const t = this.move_clock.getElapsedTime();
        const elapsed_beats = t * beats_per_sec;
        const move_beats = 0.5;
        const frac = clamp(elapsed_beats / move_beats, 0, 1);
        const new_freq = lerp_scalar(this.start_freq, this.target_freq, frac);
        this.freq = new_freq;
        this.amp = this.max_amp * Math.min(1, 2 * (frac - 0.5) ** 2 + 0.5);
    }

    get_whole_freq(num_points) {
        return Math.round(this.freq * num_points) / num_points;
    }

    goto_freq(f) {
        this.target_freq = f;
        this.start_freq = this.freq;
        this.move_clock.start();
    }
}


// Rotation (rad), identical to the spinning robots scene's so the two step in
// lockstep: yaw every 45 deg from a quarter-turn diagonal base, pitch between
// upright views (isometric tilt up or down, or level) starting tilted towards
// the viewer (so the
// spectrum and its traces read in 3D).
const YAW_BASE = Math.PI / 4;
const PITCH_BASE = ISOMETRIC_TILT;
// Random jitter added to the spectrum (scene units): low, so the signal peaks
// and their traces stay clean.
const NOISE_AMPL = 0.3;
// Ghost traces: a snapshot of the yellow curve every 16th note, receding at
// TRACE_SPEED_DIVS_PER_BEAT dividing-line spacings a beat (half a spacing
// apart), and fading out over the time they take to cross the plot's depth
// (num_divisions spacings: 8 beats), so the history fills the box. Rates are
// per beat so the trail keeps its shape at any tempo.
const TRACES_PER_BEAT = 4;
const TRACE_SPEED_DIVS_PER_BEAT = 2;
// Peak markers (one a beat at most, receding with the traces): enough to
// cover their 8-beat life twice over.
const NUM_MARKERS = 16;
// A surface filling in the curve's continuous history: rows of the yellow
// curve recorded SURFACE_ROWS_PER_BEAT times a beat (the newest following it
// every frame), receding and fading with the traces. Cyan like them, lit
// from SURFACE_LIGHT_DIR (fixed to the plot) with SURFACE_AMBIENT on the
// slopes facing away, drawn through the house dither as screen-door
// transparency at up to this opacity, so its relief shows as denser and
// sparser pixels. Behind every line, and hiding none of them.
const SURFACE_OPACITY = 0.25;
const SURFACE_COLOR = new THREE.Color('cyan');
// Rows a beat: one every 32nd note, finer than the spectrum's own smoothing
// (~0.15 s), so the surface reads as continuous.
const SURFACE_ROWS_PER_BEAT = 8;
// Columns: every other point of the curve, plenty for the plot's width.
const SURFACE_COLUMNS = 256;
// Light direction in the plot's frame: above, in front and a little left
// (azimuth -15 deg, elevation 55 deg), picked by eye to model the relief.
const SURFACE_LIGHT_DIR = new THREE.Vector3(-0.15, 0.82, 0.55).normalize();
const SURFACE_AMBIENT = 0.3;

// The yellow curve is the live audio spectrum (MsgAudioInfo from adapter.py
// -a), flat on the floor while none arrives. The audible spectrum is also
// split into log-spaced bands, one per interior dividing line of the plot,
// and each beat a marker drops on the band that carried the most energy over
// that beat.
//
// The plot's frequency axis, log-scaled across its whole width so the
// spectrum reaches both edges: from this (Hz, the bottom of human hearing)
// at the left edge...
const BAND_MIN_HZ = 20;
// ...to this at the right (Hz): the top of human hearing, or the top of the spectrum the
// adapter sends if lower (audio_info.SPECTRUM_MAX_HZ, 8 kHz at present).
const BAND_MAX_HZ = 20000;
// The adapter's FFT length (adapter/audio_info.py FFT_SIZE): spectrum bin k
// is at k * samplerate / FFT_SIZE Hz.
const FFT_SIZE = 4096;
// No audio message for this long (s): fall back to wandering.
const AUDIO_STALE_S = 0.5;
// The live spectrum drawn in translucent white on the front plane, behind the yellow
// curve: each bin's A-weighted level in the adapter's time-averaged spectrum
// (MsgAudioInfo's spectrum_smoothed, ~0.15 s, so it doesn't flicker), this
// (dBFS) and below on the floor and
// SPECTRUM_DB_MAX and above at the ceiling, linear in dB between. Music's
// bins mostly sit in -80..-30 dBFS, so this range uses the plot's height.
const SPECTRUM_DB_MIN = -90;
const SPECTRUM_DB_MAX = -20;
// Its opacity (white): on black it reads as #777 (the scene renders to
// sRGB, where blending mixes the final colours), and over a trace it lets
// the cyan through instead of painting grey on it.
const SPECTRUM_OPACITY = 0x77 / 0xff;
// What the yellow curve (and so its cyan traces) shows, by scene state
// (arrow keys): the five synthetic peaks moving to the loudest bands, or the
// live spectrum itself (as the translucent line, which then hides). Without audio
// both show the peaks.
const STATE_PEAKS = 0;
const STATE_AUDIO = 1;
const NUM_STATES = 2;

// A-weighting (dB) at f Hz (IEC 61672): the standard approximation of the
// ear's equal-loudness curve (the 40-phon contour, inverted), 0 dB at 1 kHz,
// strongly cutting the lows and the very highs.
function a_weighting_db(f) {
    const f2 = f * f;
    const ra = (12194 ** 2 * f2 * f2) / ((f2 + 20.6 ** 2)
        * Math.sqrt((f2 + 107.7 ** 2) * (f2 + 737.9 ** 2)) * (f2 + 12194 ** 2));
    return 20 * Math.log10(ra) + 2.0;
}

export class SpectrumScene extends Scene {
    constructor(context) {
        super(context, 'spectrum', NUM_STATES);


        const width = window.innerWidth;
        const height = window.innerHeight;


        const aspect = width / height;
        this.frustum_size = 20;
        this.cam_orth = new THREE.OrthographicCamera(
            -this.frustum_size * aspect / 2,
            this.frustum_size * aspect / 2,
            this.frustum_size / 2,
            -this.frustum_size / 2, -1000, 1000);


        this.line_length = this.frustum_size * aspect;
        this.orig_line_length = this.line_length;
        this.ceiling_height = 5;

        this.clear();
        this.clock = new THREE.Clock(true);
        this.sync_clock = new THREE.Clock(false);

        this.base_group = new THREE.Group();


        // Create a line with many points to display a spectrum
        {
            let geometry = new THREE.BufferGeometry();
            this.num_points = 512;
            this.positions = new Float32Array(this.num_points * 3); // each point needs x, y, z coordinates
            for (let i = 0; i < this.num_points; i++) {
                this.positions[i * 3] = (i / this.num_points - 0.5) * this.line_length;
            }
            geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));

            // Transparent (though opaque) so it can draw after the live
            // spectrum, which is drawn in three's transparent pass.
            let material = new THREE.LineBasicMaterial({ color: "yellow", linewidth: 1,
                transparent: true });
            this.num_divisions = 16;

            this.line = new THREE.Line(geometry, material);
            this.line.position.z = 0.0;
            this.line.position.y = -this.ceiling_height;
            // Over the live spectrum where they cross (same plane).
            this.line.renderOrder = 1;
            this.base_group.add(this.line);
        }

        // The live spectrum, in the yellow curve's frame and at its points
        // (see build_bands), drawn from point_level. Shown only while audio
        // arrives, in the peaks state (in the audio state the yellow curve is
        // this). Not frustum-culled: its bounds would be set before any level.
        this.point_level = new Float32Array(this.num_points);
        const live_positions = this.positions.slice();
        this.live_line = new THREE.Line(new THREE.BufferGeometry().setAttribute(
            'position', new THREE.BufferAttribute(live_positions, 3)),
            new THREE.LineBasicMaterial({ color: 'white', linewidth: 1,
                transparent: true, opacity: SPECTRUM_OPACITY, depthWrite: false }));
        this.live_line.position.copy(this.line.position);
        this.live_line.frustumCulled = false;
        this.live_line.visible = false;
        this.base_group.add(this.live_line);

        this.show_traces = true;
        this.traces = [];
        // Enough traces to fill the depth (see TRACES_PER_BEAT), each fading
        // over the beats it takes to cross it.
        this.max_num_traces = Math.ceil(
            this.num_divisions * TRACES_PER_BEAT / TRACE_SPEED_DIVS_PER_BEAT);
        this.trace_fade_per_beat = TRACE_SPEED_DIVS_PER_BEAT / this.num_divisions;
        this.trace_spacing = this.line_length / this.num_divisions;

        // The history surface (see SURFACE_OPACITY): a ring of rows, the
        // newest (surface_head) following the curve each frame and frozen
        // as each 32nd passes (surface_slot, the last one). Built once the
        // dither loads.
        this.surface = null;
        this.surface_rows = Math.ceil(this.num_divisions / TRACE_SPEED_DIVS_PER_BEAT
            * SURFACE_ROWS_PER_BEAT) + 2;
        this.surface_head = 0;
        this.surface_slot = -Infinity;
        load_dither().then((dither) => this.build_surface(dither));

        {
            this.markers = [];
            for (let i = 0; i < NUM_MARKERS; i++) {
                const marker = make_wireframe_circle(0.5, 16, "white");
                marker.rotation.x = Math.PI / 2;
                marker.position.y = this.ceiling_height;
                marker.position.z = this.line.position.z;
                marker.material.opacity = 0.0;
                marker.userData.born_beats = -Infinity;     // not yet dropped
                marker.visible = this.show_traces;
                this.markers.push(marker);
                this.base_group.add(marker);
            }
            this.cur_marker_idx = 0;
        }


        {
            // Faint, and not writing depth: a grid line drawn before a trace
            // behind it would otherwise hide the trace where they cross,
            // leaving a dim grey gap in the cyan.
            const div_mat = new THREE.LineBasicMaterial({ color: 'white', linewidth: 1,
                transparent: true, opacity: 0.2, depthWrite: false });
            for (let i = 0; i < this.num_divisions + 1; i++) {
                const plane_geom = new THREE.PlaneGeometry(this.line_length, this.ceiling_height * 2);
                const edges = new THREE.EdgesGeometry(plane_geom);
                const mesh = new THREE.LineSegments(edges, div_mat);
                mesh.position.x = (i - this.num_divisions / 2) * this.trace_spacing;
                mesh.position.z = this.line.position.z - this.line_length / 2;
                mesh.rotation.y = Math.PI / 2;
                this.base_group.add(mesh);
            }
            const front_plane = new THREE.PlaneGeometry(this.line_length, this.ceiling_height * 2);
            const front_edges = new THREE.EdgesGeometry(front_plane);
            const front_mesh = new THREE.LineSegments(front_edges, div_mat);
            front_mesh.position.z = this.line.position.z;
            this.base_group.add(front_mesh);
        }

        this.stepped_pitches = UPRIGHT_PITCHES;
        this.base_group.rotation.x = PITCH_BASE;
        this.base_group.rotation.y = YAW_BASE;

        this.add(this.base_group);
        this.camera = this.cam_orth;

        // Tallest first: signal i goes to the i-th loudest band.
        this.signals = [];
        for (let i = 0; i < 5; i++) {
            this.signals.push(new Signal(0.5, 2 * (this.ceiling_height - i)));
        }

        // Audio bands, one per interior dividing line (band k at line k + 1),
        // and each one's A-weighted energy summed since the last beat. The
        // bin ranges and weights (see build_bands) follow the spectrum's
        // length and sample rate; when audio last arrived (s, performance.now
        // clock).
        this.num_bands = this.num_divisions - 1;
        this.band_energy = new Float64Array(this.num_bands);
        this.band_start = new Int32Array(this.num_bands);
        this.band_end = new Int32Array(this.num_bands);
        this.bin_gain = null;
        this.bands_for = null;      // [spectrum length, samplerate] built for
        this.last_audio_s = -Infinity;


        this.elapsed_beats = 0.0;
        // The traces' clock: a beat count advanced every frame and
        // phase-locked to the MIDI clock's 16th notes. Each trace drops as it
        // crosses a 16th and sits at its exact age on it (as do the markers),
        // so they stay evenly spaced however the clock messages arrive. The
        // last 16th a trace dropped on.
        this.trace_beats = new PhaseLockedBeats(1 / TRACES_PER_BEAT);
        this.last_trace_slot = -Infinity;

        // The shared view zoom scales this camera (see Scene.bind_zoom).
        this.bind_zoom();
    }

    anim_frame(dt) {
        const beats_per_sec = this.get_local_bpm() / 60;


        // The shared view rotation in eased steps (yaw about the group's Y,
        // pitch about the viewport horizontal: XYZ euler order).
        this.base_group.rotation.x = this.stepped_pitch();
        this.base_group.rotation.y = YAW_BASE + this.stepped_yaw();


        const clock_dt = this.clock.getDelta();
        this.elapsed_beats += clock_dt * beats_per_sec;


        // The yellow curve: the live spectrum, flat on the floor without it.
        const positions = this.line.geometry.attributes.position.array;
        const live = this.audio_live();
        for (let i = 0; i < this.num_points; i++) {
            positions[i * 3 + 1] = live ? this.point_level[i] : 0;
        }

        // A trace on each new 16th (one, if a long frame skipped several).
        const beats = this.trace_beats.advance(dt, this.get_local_bpm());
        const slot = Math.floor(beats * TRACES_PER_BEAT);
        if (slot > this.last_trace_slot) {
            this.last_trace_slot = slot;
            this.spawn_trace(slot / TRACES_PER_BEAT);
        }
        for (const obj of this.traces) {
            this.place_by_age(obj, beats);
        }
        for (const obj of this.markers) {
            this.place_by_age(obj, beats);
        }
        if (this.surface !== null) {
            this.update_surface(beats);
        }

        // Notify Three.js of the change in the positions data
        this.line.geometry.attributes.position.needsUpdate = true;
    }

    // The live spectrum's height (the curve's units) at fractional bin b,
    // on a Catmull-Rom spline through the bins: it passes through each bin's
    // level but rounds the corners between them, which at low frequencies
    // (a bin spanning many of the curve's points) would otherwise show as
    // straight segments. Clamped to the plot, against the spline's slight
    // overshoot.
    level_at_bin(b) {
        const last = this.bin_level.length - 1;
        const i = Math.floor(b);
        const t = b - i;
        const p0 = this.bin_level[Math.max(i - 1, 0)];
        const p1 = this.bin_level[i];
        const p2 = this.bin_level[Math.min(i + 1, last)];
        const p3 = this.bin_level[Math.min(i + 2, last)];
        const v = 0.5 * (2 * p1 + (p2 - p0) * t
            + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t
            + (3 * (p1 - p2) + p3 - p0) * t * t * t);
        return clamp(v, 0, this.ceiling_height * 2);
    }

    // Lay the log axis across the plot, BAND_MIN_HZ at the left edge to
    // BAND_MAX_HZ or the top bin at the right, and split the spectrum's bins
    // into the bands: band k is the division-wide stretch of that axis
    // centred on its dividing line (k + 1), so the half divisions at either
    // edge show the spectrum just outside the bands. Weight each bin's power
    // by the A-weighting at its frequency. A band too narrow to hold a bin
    // takes the one just above it, so every band has some energy to rank.
    build_bands(num_bins, samplerate) {
        const bin_hz = samplerate / FFT_SIZE;
        const lo = BAND_MIN_HZ;
        const hi = Math.min(BAND_MAX_HZ, (num_bins - 1) * bin_hz);
        const div = this.num_divisions;
        for (let k = 0; k < this.num_bands; k++) {
            const f0 = lo * (hi / lo) ** ((k + 0.5) / div);
            const f1 = lo * (hi / lo) ** ((k + 1.5) / div);
            const start = Math.min(num_bins - 1, Math.ceil(f0 / bin_hz));
            this.band_start[k] = start;
            this.band_end[k] = Math.max(start + 1, Math.min(num_bins, Math.ceil(f1 / bin_hz)));
        }
        this.bin_gain = new Float32Array(num_bins);
        this.bin_a_db = new Float32Array(num_bins);
        for (let i = 0; i < num_bins; i++) {
            this.bin_a_db[i] = a_weighting_db(i * bin_hz);
            this.bin_gain[i] = 10 ** (this.bin_a_db[i] / 10);
        }
        this.bands_for = [num_bins, samplerate];

        // Every bin's height on the plot (written per message), and for each
        // of the curve's evenly spaced points, the fractional bin at its
        // frequency on the axis (inside the bins, so never clamped flat).
        this.bin_level = new Float32Array(num_bins);
        this.point_bin = new Float32Array(this.num_points);
        for (let i = 0; i < this.num_points; i++) {
            const f = lo * (hi / lo) ** (i / this.num_points);
            this.point_bin[i] = clamp(f / bin_hz, 0, num_bins - 1);
        }
    }

    // Add this message's A-weighted power (spectrum is dBFS per bin) to each
    // band's running total for the beat.
    handle_audio_info(avg, peak, spectrum, smoothed, samplerate) {
        if (!spectrum || spectrum.length < 2) {
            return;
        }
        if (this.bands_for === null || this.bands_for[0] != spectrum.length
                || this.bands_for[1] != samplerate) {
            this.build_bands(spectrum.length, samplerate);
        }
        this.last_audio_s = performance.now() / 1000;

        const full = this.ceiling_height * 2;
        for (let i = 0; i < smoothed.length; i++) {
            const level = (smoothed[i] + this.bin_a_db[i] - SPECTRUM_DB_MIN)
                / (SPECTRUM_DB_MAX - SPECTRUM_DB_MIN);
            this.bin_level[i] = clamp(level, 0, 1) * full;
        }
        for (let i = 0; i < this.num_points; i++) {
            this.point_level[i] = this.level_at_bin(this.point_bin[i]);
        }

        for (let k = 0; k < this.num_bands; k++) {
            let energy = 0;
            for (let i = this.band_start[k]; i < this.band_end[k]; i++) {
                energy += this.bin_gain[i] * 10 ** (spectrum[i] / 10);
            }
            this.band_energy[k] += energy;
        }
    }

    // Whether audio messages are arriving.
    audio_live() {
        return performance.now() / 1000 - this.last_audio_s < AUDIO_STALE_S;
    }

    // Each beat (with audio): drop a marker on the band that carried the
    // most energy over it, then start the next beat's totals.
    handle_sync(t, bpm, beat) {
        this.sync_clock.start();
        if (this.audio_live()) {
            let loudest = 0;
            for (let k = 1; k < this.num_bands; k++) {
                if (this.band_energy[k] > this.band_energy[loudest]) {
                    loudest = k;
                }
            }
            const marker = this.markers[this.cur_marker_idx];
            this.cur_marker_idx = (this.cur_marker_idx + 1) % this.markers.length;
            marker.position.x = ((loudest + 1) / this.num_divisions - 0.5) * this.line_length;
            marker.userData.born_beats = this.trace_beats.beats;
        }
        this.band_energy.fill(0);
    }

    // The history surface's mesh: a ring of rows (each a strip of columns
    // across the plot), quads joining each row to the next, ordered by row
    // so the one strip joining the newest row to the oldest can be left out
    // (see set_surface_groups). Each row's depth and fade come from its age
    // on the traces' clock in the vertex shader, so only the newest row is
    // uploaded each frame. Lit per pixel from its screen-space slope, the
    // shade scaling the dither's coverage. Not writing depth and drawn
    // first, so every line shows over it; double-sided.
    build_surface(dither) {
        const cols = SURFACE_COLUMNS;
        const rows = this.surface_rows;
        const n = this.num_points;
        // Each column's point on the curve, ends included.
        this.surface_point = new Int32Array(cols);
        const positions = new Float32Array(rows * cols * 3);
        for (let c = 0; c < cols; c++) {
            this.surface_point[c] = Math.round(c * (n - 1) / (cols - 1));
            for (let r = 0; r < rows; r++) {
                positions[(r * cols + c) * 3] = this.positions[this.surface_point[c] * 3];
            }
        }
        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(positions, 3)
            .setUsage(THREE.DynamicDrawUsage));
        // Rows not yet recorded are long gone: at the back, invisible.
        geom.setAttribute('born', new THREE.BufferAttribute(
            new Float32Array(rows * cols).fill(-1e9), 1).setUsage(THREE.DynamicDrawUsage));
        const index = [];
        for (let r = 0; r < rows; r++) {
            const next = (r + 1) % rows;
            for (let c = 0; c < cols - 1; c++) {
                const a = r * cols + c, b = a + 1;
                const d = next * cols + c, e = d + 1;
                index.push(a, d, b, b, d, e);
            }
        }
        geom.setIndex(index);
        this.surface_strip = (cols - 1) * 6;   // indices per row-to-row strip

        this.surface_uniforms = {
            color: { value: SURFACE_COLOR },
            now_beats: { value: 0 },
            recede: { value: TRACE_SPEED_DIVS_PER_BEAT * this.trace_spacing },
            fade_per_beat: { value: this.trace_fade_per_beat },
            opacity: { value: SURFACE_OPACITY },
            light_dir: { value: SURFACE_LIGHT_DIR },
            ambient: { value: SURFACE_AMBIENT },
        };
        const mat = new THREE.ShaderMaterial({
            uniforms: this.surface_uniforms,
            vertexShader: [
                'attribute float born;',
                'uniform float now_beats;',
                'uniform float recede;',
                'uniform float fade_per_beat;',
                'uniform float opacity;',
                'uniform vec3 light_dir;',
                'varying float v_alpha;',
                'varying vec3 v_view;',
                'varying vec3 v_light;',
                'void main() {',
                '    float age = clamp(now_beats - born, 0.0, 1.0 / fade_per_beat);',
                '    v_alpha = opacity * (1.0 - age * fade_per_beat);',
                '    vec4 mv = modelViewMatrix * vec4(position.xy, -age * recede, 1.0);',
                '    v_view = mv.xyz;',
                '    v_light = normalize(normalMatrix * light_dir);',
                '    gl_Position = projectionMatrix * mv;',
                '}',
            ].join('\n'),
            fragmentShader: [
                'uniform vec3 color;',
                'uniform float ambient;',
                'varying float v_alpha;',
                'varying vec3 v_view;',
                'varying vec3 v_light;',
                dither.pars,
                'void main() {',
                // The facet's normal from its screen-space slope, turned
                // to face the viewer (the camera looks down -z).
                '    vec3 n = normalize(cross(dFdx(v_view), dFdy(v_view)));',
                '    if (n.z < 0.0) n = -n;',
                '    float shade = ambient + (1.0 - ambient) * max(dot(n, normalize(v_light)), 0.0);',
                '    if (dither_cull(v_alpha * shade)) discard;',
                '    gl_FragColor = vec4(color, 1.0);',
                '}',
            ].join('\n'),
            side: THREE.DoubleSide,
            depthWrite: false,
        });
        // A material array, so the geometry's groups pick the strips drawn.
        this.surface = new THREE.Mesh(geom, [mat]);
        this.surface.position.copy(this.line.position);
        this.surface.renderOrder = -1;
        // Its rows move in the vertex shader; its bounds would be stale.
        this.surface.frustumCulled = false;
        this.set_surface_groups();
        this.base_group.add(this.surface);
    }

    // Draw every strip but the head's, which would join the newest row to
    // the oldest across the whole depth: the strips after it, then before.
    set_surface_groups() {
        const geom = this.surface.geometry;
        const strip = this.surface_strip;
        const head = this.surface_head;
        geom.clearGroups();
        geom.addGroup((head + 1) * strip, (this.surface_rows - head - 1) * strip, 0);
        geom.addGroup(0, head * strip, 0);
    }

    // Advance the surface to `beats` on the traces' clock: freeze the newest
    // row as each 32nd passes and start the next, then copy the curve into
    // the newest row, aged 0.
    update_surface(beats) {
        const slot = Math.floor(beats * SURFACE_ROWS_PER_BEAT);
        if (slot > this.surface_slot) {
            if (this.surface_slot > -Infinity) {
                this.surface_head = (this.surface_head + 1) % this.surface_rows;
                this.set_surface_groups();
            }
            this.surface_slot = slot;
        }
        const cols = SURFACE_COLUMNS;
        const first = this.surface_head * cols;
        const pos = this.surface.geometry.getAttribute('position');
        const born = this.surface.geometry.getAttribute('born');
        for (let c = 0; c < cols; c++) {
            pos.array[(first + c) * 3 + 1] = this.positions[this.surface_point[c] * 3 + 1];
            born.array[first + c] = beats;
        }
        pos.addUpdateRange(first * 3, cols * 3);
        pos.needsUpdate = true;
        born.addUpdateRange(first, cols);
        born.needsUpdate = true;
        this.surface_uniforms.now_beats.value = beats;
        this.surface.visible = this.show_traces;
    }

    // Keep the traces' clock on the MIDI clock's 16ths.
    handle_sync_raw(sync_rate_hz, sync_idx) {
        super.handle_sync_raw(sync_rate_hz, sync_idx);
        this.trace_beats.lock(sync_idx / MIDI_SYNCS_PER_BEAT);
    }

    // A trace or marker `beats - born_beats` beats after it dropped at the
    // front: receded and faded by exactly that much.
    place_by_age(obj, beats) {
        if (obj.userData.born_beats === -Infinity) {
            return;     // a marker not yet dropped: hidden at the front
        }
        const age = Math.max(0, beats - obj.userData.born_beats);
        obj.position.z = this.line.position.z
            - age * TRACE_SPEED_DIVS_PER_BEAT * this.trace_spacing;
        obj.material.opacity = 1 - age * this.trace_fade_per_beat;
    }

    // A snapshot of the yellow curve at the front, dropped at born_beats on
    // the traces' clock, recycling the oldest trace once the pool is full.
    spawn_trace(born_beats) {
        if (this.traces.length >= this.max_num_traces) {
            const trace = this.traces.shift();
            trace.userData.born_beats = born_beats;
            const attr = trace.geometry.getAttribute('position');
            attr.array.set(this.positions);
            attr.needsUpdate = true;
            trace.visible = this.show_traces;
            this.traces.push(trace);
        } else {
            const trace = this.line.clone();
            // Sorted by depth among the other translucent lines, not after
            // them like the yellow curve.
            trace.renderOrder = 0;
            trace.material = new THREE.LineBasicMaterial({ color: "cyan", linewidth: 1, transparent: true });
            trace.geometry = new THREE.BufferGeometry();
            trace.geometry.setAttribute('position', new THREE.BufferAttribute(this.positions.slice(), 3));
            trace.userData.born_beats = born_beats;
            trace.visible = this.show_traces;
            this.traces.push(trace);
            this.base_group.add(trace);
        }
    }

    handle_beat(t, channel) {
    }
}
