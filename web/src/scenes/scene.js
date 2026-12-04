import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Component } from '../components/component.js';
import {
    lerp_scalar,
    ease,
    update_persp_camera_aspect,
    update_orth_camera_aspect,
    rand_int,
    arr_eq,
    clamp
} from '../util.js';
import { CH_ROT_X, CH_ROT_Y, CH_ZOOM } from '../controller_map.js';

// MIDI clock: 24 sync messages per quarter note (the standard rate, which
// the adapter's clock also uses). Always one beat per quarter note: scenes
// never re-divide the clock, so none drops into half-time at fast tempos.
export const MIDI_SYNCS_PER_BEAT = 24;
// In delayed mode, how far ahead of the beat it accompanies the hardware sends
// each beat event, in MIDI clocks: a quarter note.
const BEAT_LEAD_SYNCS = MIDI_SYNCS_PER_BEAT;

export class Scene extends THREE.Scene {
    constructor(context, shortname='scene', num_states=1) {
        super();
        this.shortname = shortname;
        this.context = context;
        this.bpm = 120;
        this.sync_rate_hz = this.bpm / 60 * MIDI_SYNCS_PER_BEAT;
        this.num_states = num_states;
        this.cur_state_idx = 0;
        this.cam_persp = new THREE.PerspectiveCamera(45, window.innerHeight / window.innerWidth, 0.1, 4000);
        this.cam_orth = new THREE.OrthographicCamera(-10, 10, 10, -10, -100, 100);
        this.frustum_size = 20;
        this.camera = this.cam_orth;

        this.controls = new OrbitControls(this.camera, this.context.renderer.domElement);
        this.controls.enableDamping = false;
        this.prev_sync_idx = 0;
        this.zoom_base = null;      // set by bind_zoom
        // A stepped scene's allowed pitches (rad; e.g. UPRIGHT_PITCHES, or
        // [ISOMETRIC_TILT] to lock it), which limit the shared stepped view's
        // while it shows (see SteppedView); null for scenes that don't use it.
        this.stepped_pitches = null;
        // Knob indices this scene responds to, for the HUD's knob bar: added
        // by bind, bind_zoom and the shared-view accessors below as the
        // scene uses them.
        this.used_knobs = new Set();
    }

    // Bind one of the context's knobs to a scene property. `apply` receives
    // the transformed (default: normalized 0..1) value, and is invoked whenever
    // the knob's value changes (see Knob.bind_to).
    bind(knob_idx, apply, transform) {
        this.used_knobs.add(knob_idx);
        this.context.knobs.get(knob_idx).bind_to(apply, transform);
    }

    // The shared view rotation (see view_transform.js) times this scene's
    // pace, rad: add the scene's base angle and apply it to whatever the
    // scene rotates (or quantise it with a SteppedRotation). Axes a scene
    // doesn't read stay locked.
    view_yaw(scale = 1) {
        this.used_knobs.add(CH_ROT_Y);
        return this.context.view.yaw * scale;
    }

    view_pitch(scale = 1) {
        this.used_knobs.add(CH_ROT_X);
        return this.context.view.pitch * scale;
    }

    // The shared yaw's change over this frame, rad, for scenes that turn by
    // it rather than to it (surfaces).
    view_yaw_delta() {
        this.used_knobs.add(CH_ROT_Y);
        return this.context.view.yaw_delta;
    }

    // The shared stepped view (see SteppedView), rad: add the scene's
    // YAW_BASE to the yaw.
    stepped_yaw() {
        this.used_knobs.add(CH_ROT_Y);
        return this.context.stepped_view.yaw;
    }

    stepped_pitch() {
        // A pitch-locked scene reads the pitch but the knob can't move it.
        if (this.stepped_pitches !== null && this.stepped_pitches.length > 1) {
            this.used_knobs.add(CH_ROT_X);
        }
        return this.context.stepped_view.pitch;
    }

    // Opt in to the shared zoom (see view_transform.js). base_zoom is the
    // camera zoom the scene is composed at (default: the camera's current
    // zoom, so call this once the camera is set up); the shared factor
    // scales it.
    bind_zoom(base_zoom = this.camera.zoom) {
        this.used_knobs.add(CH_ZOOM);
        this.zoom_base = base_zoom;
    }

    // Called by the frame loop after anim_frame, so scenes need not remember
    // to; applies to whichever camera the scene currently renders with,
    // touching the projection only when the zoom changed.
    update_zoom() {
        if (this.zoom_base === null) {
            return;
        }
        const zoom = this.zoom_base * this.context.view.zoom;
        if (zoom !== this.camera.zoom) {
            this.camera.zoom = zoom;
            this.camera.updateProjectionMatrix();
        }
    }

    anim_frame(dt) {
        this.controls.update();
        this.children.forEach((child) => {
            if (child.anim_frame) {
                child.anim_frame(dt);
            }
        });
    }

    // sync_rate_hz: MIDI clocks per second; sync_idx counts them.
    handle_sync_raw(sync_rate_hz, sync_idx) {
        this.sync_rate_hz = sync_rate_hz;
        this.bpm = 60 * sync_rate_hz / MIDI_SYNCS_PER_BEAT;

        const cur_beat = Math.floor(sync_idx / MIDI_SYNCS_PER_BEAT);
        if (cur_beat != this.prev_beat) {
            //console.log(`beat: ${cur_beat}`);
            this.handle_sync(0, this.bpm, cur_beat);
            this.prev_beat = cur_beat;
        }
    }

    get_local_bpm() {
        return this.bpm;
    }

    // Returns the time in seconds between a beat event being received and the
    // beat audio being played. In delayed mode the hardware sends each beat
    // BEAT_LEAD_SYNCS early, and it reaches us the context's expected latency
    // after that; in immediate mode beats are shown as they arrive.
    get_beat_delay() {
        if (this.context.immediate_mode) {
            return 0.0;
        }
        return Math.max(0,
            BEAT_LEAD_SYNCS / this.sync_rate_hz - this.context.expected_latency());
    }

    handle_sync(latency, sync_rate_hz, sync_idx) {
        this.children.forEach((child) => {
            if (child.handle_sync) {
                child.handle_sync(latency, sync_rate_hz, sync_idx);
            }
        });
    }

    handle_beat(latency, channel) {
        this.children.forEach((child) => {
            if (child.handle_beat) {
                child.handle_beat(latency, channel);
            }
        });
    }

    handle_key(key) {
    }

    // skeletons: array of skeletons, one per detected person, each a list
    // of 33 [x, y, z] world-space points in metres (see adapter/message.py's
    // MsgPose). No-op by default; PoseScene overrides it.
    handle_pose(skeletons) {
    }

    // All levels are dBFS, converted adapter-side (see adapter/audio_info.py).
    // avg/peak: mean and peak input level since the last audio message.
    // spectrum: FFT magnitude bins, linearly spaced in frequency; smoothed: the
    // same, time-averaged. samplerate (Hz) fixes the frequency axis.
    // peak_lowpass: the peak of the input low-passed at each of lowpass_hz's
    // cutoffs (Hz, ascending; audio_info.LOWPASS_HZ). Sent by adapter.py's
    // -a/--audio mode; no-op by default, scenes override to react to live audio.
    handle_audio_info(avg, peak, spectrum, smoothed, samplerate, peak_lowpass, lowpass_hz) {
    }

    state_transition(old_state_idx, new_state_idx) {

    }

    advance_state(steps) {
        const old_state_idx = this.cur_state_idx;
        this.cur_state_idx = clamp(this.cur_state_idx + steps, 0, this.num_states - 1);
        this.state_transition(old_state_idx, this.cur_state_idx);
    }

    render(renderer, underlying_buffer) {
        renderer.render(this, this.camera);
    }

    handle_resize(width, height) {
        const aspect = width / height;
        if (this.cam_persp != null) {
            update_persp_camera_aspect(this.cam_persp, aspect);
        }
        if (this.cam_orth != null) {
            update_orth_camera_aspect(this.cam_orth, aspect, this.frustum_size);
        }
    }
}
