import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { Scene } from './scene.js';
import { UPRIGHT_PITCHES, ISOMETRIC_TILT } from '../stepped_rotation.js';
import {
    lerp_scalar,
    ease,
    update_persp_camera_aspect,
    update_orth_camera_aspect,
    rand_int,
    clamp,
    arr_eq,
    create_instanced_cube,
    make_wireframe_rectangle,
    make_wireframe_cone,
    make_wireframe_circle,
    make_line,
    ShaderLoader,
    Spark,
    BeatClock
} from '../util.js';
import { SparkPool } from '../components/spark_pool.js';

// The tunnel's travel (world units) is rebased by this much, moving the
// squares back with it, whenever it passes it: it would otherwise grow for as
// long as the page runs, until float32 precision on the GPU made the squares
// jitter (hundreds of thousands of units after a few hours).
const TUNNEL_REBASE = 1000;

class TunnelMovementBackground {
    constructor(parent_scene) {
        this.parent_scene = parent_scene;
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(20, window.innerWidth / window.innerHeight, 0.1, 1000);
        this.squares = [];
        this.squares_group = new THREE.Group();
        this.num_squares = 80;
        this.square_sep = 8;
        this.sync_clock = new THREE.Clock();
        this.wave_ampl = 2;
        this.start_square_offset = 0;
        this.start_rot = 0;
        this.cur_rot = this.start_rot;
        this.end_rot = 0;
        for (let i = 0; i < this.num_squares; i++) {
                const sq = make_wireframe_rectangle(2.0, 2.0, "white");
                sq.position.setZ(this.start_square_offset -this.square_sep * i);
                //sq.position.setX(Math.sin(i / this.num_squares * 2 * Math.PI) * this.wave_ampl);
                //sq.position.setY(Math.cos(i / this.num_squares * 2 * Math.PI) * this.wave_ampl);
                sq.visible = false;
                this.squares.push(sq);
                this.squares_group.add(sq);
        }
        this.scene.add(this.squares_group);
    }

    get_square_xy(i, offset) {

    }

    anim_frame(dt) {
        const speed = 20.0;

        /*this.squares.forEach((s, i) => {
                s.material.opacity = Math.max(0.0, 1.0 - (this.camera.position.z - (s.position.z + this.squares_group.position.z)) / (10 * this.square_sep));
                s.material.needsUpdate = true;
        });*/
        const max_offset = this.square_sep;
        this.squares_group.position.z -= speed * dt;
        if (this.squares_group.position.z < -TUNNEL_REBASE) {
            this.squares_group.position.z += TUNNEL_REBASE;
            for (const sq of this.squares) {
                sq.position.z -= TUNNEL_REBASE;
            }
        }
        //while (this.squares_group.position.z < -max_offset) {
            //this.squares_group.position.z += max_offset;
        //}
        const pos_frac = -this.squares_group.position.z / max_offset;
        //this.camera.position.setX(Math.sin(pos_frac * 2 * Math.PI) * this.wave_ampl);
        //this.camera.position.setY(Math.cos(pos_frac * 2 * Math.PI) * this.wave_ampl);
        const seconds_per_lerp = 0.1;
        const frac = clamp(this.sync_clock.getElapsedTime() / seconds_per_lerp, 0, 1);
        this.cur_rot = (this.start_rot +
            lerp_scalar(0, 1, frac) * (this.end_rot - this.start_rot));
        this.squares_group.rotation.z = Math.PI / 8 * this.cur_rot;

    }

    render(renderer, target) {
        renderer.setRenderTarget(target);
        renderer.render(this.scene, this.camera);
    }

    add_square(color) {
        for (let i = 0; i < 4; i++) {
            const sq = this.squares.pop();
            sq.material.color.set(color);
            sq.material.needsUpdate = true;
            sq.position.z = this.start_square_offset - this.squares_group.position.z + i;
            sq.visible = true;
            this.squares.unshift(sq);
        }
    }

    handle_sync(t, bpm, beat) {
        if (beat % 2 == 0) {
            this.sync_clock.start();
            this.start_rot = this.end_rot;
            this.end_rot = this.start_rot + 1;
        }
    }
}

const FILL_COLOR = "black";
const FILL_OPACITY = 0.5;
// Rotation (rad), identical to the spinning robots scene's so the two step in
// lockstep: yaw every 45 deg from a quarter-turn diagonal base, pitch between
// upright views (isometric tilt up or down, or level) starting tilted towards
// the viewer.
const YAW_BASE = Math.PI / 4;
const PITCH_BASE = ISOMETRIC_TILT;
// How far the figure is raised in base_group, world units, so y = 0 (and the
// view's pivot) bisects it: about its body cube's centre it spans its foot
// spikes' tips (y = -7.5) to its finger tops (+4.5) with the hands at the
// middle of their swing.
const FIGURE_LIFT = 1.5;

export class CubemanScene extends Scene {
    constructor(context) {
        super(context, 'cubeman');

        const width = window.innerWidth;
        const height = window.innerHeight;


        const aspect = width / height;
        this.frustum_size = 20;
        this.cam_orth = new THREE.OrthographicCamera(
            -this.frustum_size * aspect / 2,
            this.frustum_size * aspect / 2,
            this.frustum_size / 2,
            -this.frustum_size / 2, -1000, 1000);

        this.camera = this.cam_orth;


        this.clear();
        this.clock = new BeatClock(this);
        this.half_beat_clock = new BeatClock(this);
        this.full_beat_clock = new BeatClock(this);

        this.base_group = new THREE.Group();
        // The figure (body, feet, hands and its sparks), lifted to centre it
        // (see FIGURE_LIFT); base_group carries the view rotation.
        this.figure_group = new THREE.Group();
        this.figure_group.position.y = FIGURE_LIFT;
        this.base_group.add(this.figure_group);
        this.bg = new TunnelMovementBackground(this);

        this.vibe_ampl = 0;

        this.cube = create_instanced_cube([6, 6, 6], "white", true, FILL_COLOR, FILL_OPACITY);
        this.front_speaker = make_wireframe_circle(2, 32, "white");
        this.front_speaker.add(make_wireframe_circle(0.7, 32, "white"));
        this.front_speaker.position.z = 3;
        this.cube.add(this.front_speaker);
        this.figure_group.add(this.cube);
        this.feet = [
            create_instanced_cube([3, 1.5, 6], "white", true, FILL_COLOR, FILL_OPACITY),
            create_instanced_cube([3, 1.5, 6], "white", true, FILL_COLOR, FILL_OPACITY)];
        this.feet_base_pos = [
            new THREE.Vector3(-1.5, -6, 0),
            new THREE.Vector3(1.5, -6, 0)];
        this.feet.forEach((f, i) => {
            for (let i = 0; i < 2; i++) {
                for (let j = 0; j < 4; j++) {
                    const spike = make_wireframe_cone(Math.sqrt(2) * 3/4, 3/4, 4, "white", true, true, FILL_COLOR, FILL_OPACITY);
                    spike.rotation.set(0, Math.PI / 4, Math.PI);
                    spike.position.set(i * 3/2 - (3/2 * (2/2 - 1/2)),
                        -1.5 / 2 - 3/8,
                        j * 3/2 - (3/2 * (4/2 - 1/2)));
                    f.add(spike);
                }
            }
            f.position.copy(this.feet_base_pos[i]);
            this.figure_group.add(f);
        });

        this.lasers = [];
        this.laser_on_times = [];
        this.cur_frame = 0;
        this.hands = [
            create_instanced_cube([3, 3, 1.5], "white", false),
            create_instanced_cube([3, 3, 1.5], "white", false)];
        this.hands_base_pos = [
            new THREE.Vector3(-5, 0, 0),
            new THREE.Vector3(5, 0, 0)];
        this.hands.forEach((h, i) => {
            for (let i = 0; i < 4; i++) {
                const height = (i == 0 || i == 3) ? 2.25 : 3;
                const finger = create_instanced_cube([3/4, height, 1.0], "white", true, FILL_COLOR, FILL_OPACITY);
                finger.position.set(3/4 * i + (-3/4 * 2 + 3/8), height / 2 + 3 / 2, 0);
                h.add(finger);
            }
            const eye = make_wireframe_circle(0.5, 32, "cyan");
            eye.position.z = 0.75;
            h.add(eye);
            const laser = make_line([
                new THREE.Vector3(0, 0, 0),
                new THREE.Vector3(0, 0, 100)], "cyan");
            this.lasers.push(laser);
            h.add(laser);
            h.position.copy(this.hands_base_pos[i]);
            this.figure_group.add(h);
        });
        this.flicker_frames = 3;

        // Sparks (SparkPool, toggling with the hi-hats).
        this.spark_pool = new SparkPool(this, () => new Spark(0.3, "white", [0, 1]), 64);
        this.figure_group.add(this.spark_pool);

        this.buffer = new THREE.WebGLRenderTarget(width, height, {});

        // The shared view rotation in eased steps (see YAW_BASE).
        this.stepped_pitches = UPRIGHT_PITCHES;
        this.base_group.rotation.x = PITCH_BASE;
        this.base_group.rotation.y = YAW_BASE;


        this.shader_loader = new ShaderLoader('glsl/default.vert', 'glsl/texture.frag');
        this.shader_loader.load().then(([vertex_shader, fragment_shader]) => {
            this.vbo_material = new THREE.ShaderMaterial({
                uniforms: {
                    uTexture: { value: null }
                },
                vertexShader: vertex_shader,
                fragmentShader: fragment_shader
            });
            let geometry = new THREE.PlaneGeometry(this.camera.right - this.camera.left,
                this.camera.top - this.camera.bottom);
            this.plane = new THREE.Mesh(geometry, this.vbo_material);
            this.plane.position.z = -100;
            //this.add(this.plane);
        });

        this.add(this.base_group);

        // The shared view zoom scales this camera (see Scene.bind_zoom).
        this.bind_zoom();
    }

    get_foot_shuffle_offset(side_idx, t) {
        // get shuffle offset for this side as an array [x, y, z]
        // side_idx: 0 for left, 1 for right
        // t: normalized time since half-note beat (0 - 1)
        const t_period = 1.0 / 4.0;
        const t_mov = 0.4;
        const dt = (t / t_period) % 1;
        const this_side_x = 0;
        const position_options = [
            [this_side_x, 0, clamp(1 - (dt - (1 - t_mov)) / t_mov, 0, 1)],
            [this_side_x, 0, clamp(-(dt - (1 - t_mov)) / t_mov, -1, 0)],
            [this_side_x * clamp(1 - (dt - (1 - t_mov)) / t_mov, 0, 1), clamp((dt - (1 - t_mov)) / t_mov, 0, 1), clamp(-1 + (dt - (1 - t_mov)) / t_mov, -1, 0)],
            [this_side_x * clamp((dt - (1 - t_mov)) / t_mov, 0, 1), clamp(1 - (dt - (1 - t_mov)) / t_mov, 0, 1), clamp((dt - (1 - t_mov)) / t_mov, 0, 1)]];
        /*const pos_idx = (Math.floor(t / t_period) +
            ((side_idx + beat_idx) % 2) * 2) % position_options.length;*/
        const pos_idx = (Math.floor(t / t_period) + 2 * side_idx) % position_options.length;
        return position_options[pos_idx];
    }

    anim_frame(dt) {
        this.cur_frame++;
        this.base_group.rotation.x = this.stepped_pitch();
        this.base_group.rotation.y = YAW_BASE + this.stepped_yaw();

        let half_beat_time = this.half_beat_clock.getElapsedBeats() / 2.0;
        let full_beat_time = this.full_beat_clock.getElapsedBeats() / 4.0;
        for (let side = 0; side < 2; side++) {
            const shuffle_offset = this.get_foot_shuffle_offset(side, half_beat_time);
            this.feet[side].position.x = this.feet_base_pos[side].x + shuffle_offset[0];
            this.feet[side].position.y = this.feet_base_pos[side].y + 1.5 * shuffle_offset[1];
            this.feet[side].position.z = this.feet_base_pos[side].z + shuffle_offset[2];

            this.hands[side].position.y = this.hands_base_pos[side].y + 2 * Math.sin(2 * Math.PI * (full_beat_time + 0.5 * side));
        }

        this.front_speaker.position.z = 3 + Math.random() * this.vibe_ampl;
        this.vibe_ampl *= 0.96;

        // Lasers
        const t_now = this.clock.getElapsedBeats();
        const keep_ranges = [];
        let is_active = false;
        for (const t_range of this.laser_on_times) {
            if (t_range[0] <= t_now && t_range[1] > t_now) {
                is_active = true;
            }
            if (t_range[1] > t_now) {
                keep_ranges.push(t_range);
            }
        }
        this.laser_on_times = keep_ranges;

        for (const l of this.lasers) {
            l.visible = is_active && (this.cur_frame % (2 * this.flicker_frames) < this.flicker_frames);
        }

        this.spark_pool.anim_frame(dt);

        this.bg.anim_frame(dt);

    }

    handle_sync(t, bpm, beat) {
        this.bg.handle_sync(t, bpm, beat);
        if (beat % 2 == 0) {
            this.half_beat_clock.start();
        }
        if (beat % 4 == 0) {
            this.full_beat_clock.start();
        }
    }

    handle_beat(t, channel) {
        this.spark_pool.handle_beat(t, channel);
        // Squares on the (latency-compensated) beat, not as the message lands.
        const color = channel == 4 ? "white" : (channel == 1 || channel == 3) ? "red" : null;
        if (color !== null) {
            setTimeout(() => this.bg.add_square(color), this.get_beat_delay() * 1000);
        }

        if (channel == 1) {
            const thirtysecond_note_dur = 1 / 8;
            const delay = this.get_beat_delay();
            const start_t = this.clock.getElapsedBeats() + delay * 60 / this.get_local_bpm();
            this.laser_on_times.push([
                start_t,
                start_t + 8 * thirtysecond_note_dur
            ]);
            setTimeout(() => {
                const sparks_origin = this.cube.position.clone();
                sparks_origin.z = 3;
                this.create_sparks(sparks_origin, 5, 10, "white");
                this.vibe_ampl = 0.5;
            }, 1000 * delay);
        }
    }

    render(renderer) {
        if (this.vbo_material == null) {
            return;
        }
        const renderTarget = renderer.getRenderTarget();
        renderer.setRenderTarget(this.buffer);
        //renderer.clear();
        renderer.render(this.bg.scene, this.bg.camera);
        this.vbo_material.uniforms.uTexture.value = this.buffer.texture;
        renderer.setRenderTarget(renderTarget);
        renderer.render(this, this.camera);
        renderer.setRenderTarget(this.buffer);
        renderer.clear();
        renderer.setRenderTarget(renderTarget);
        //renderer.render(this, this.camera);
    }

    create_sparks(pos, num, avg_vel, color) {
        for (let i = 0; i < 16; i++) {
            /*const vel = new THREE.Vector3(
                Math.random() - 0.5,
                Math.random() * 0.5,
                Math.random() - 0.5);*/
            //vel.normalize();
            const vel = new THREE.Vector3(0, 1, 1);

            vel.applyEuler(new THREE.Euler(0, 0, Math.PI / 8 * i));
            vel.multiplyScalar(avg_vel);
            const spark = this.spark_pool.spawn();
            spark.position.copy(pos);
            spark.velocity = vel;
            spark.acceleration.set(0, 0, 0);
            spark.material.color.set(color);
        }
    }
}
