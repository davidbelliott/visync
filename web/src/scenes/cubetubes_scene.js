import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { Scene } from './scene.js';
import {
    CH_EXPAND_X, CH_EXPAND_Y
} from '../controller_map.js';
import { InstancedGeometryCollection } from '../instanced_geom.js';
import { UPRIGHT_PITCHES } from '../stepped_rotation.js';
import {
    ease,
    lerp_scalar,
    update_persp_camera_aspect,
    update_orth_camera_aspect,
    rand_int,
    clamp,
    arr_eq,
    make_wireframe_cylinder,
    create_instanced_cube,
    make_wireframe_circle,
    create_instanced_cube_templates,
    ShaderLoader,
    Spark
} from '../util.js';
import { SparkPool } from '../components/spark_pool.js';

// Rotation (rad), stepping in lockstep with the spinning robots scene: yaw
// every 45 deg, pitch between upright views (isometric tilt up or down, or
// level) starting tilted towards the viewer, at the shared STEPPED_SCALE.
// The yaw base is their PI/4 plus a half turn, this scene's composed facing,
// so both rest on the same 45 deg stops.
const YAW_BASE = Math.PI / 4 + Math.PI;
const ORANGE = new THREE.Color("orange");
const MAGENTA = new THREE.Color("magenta");

// Tube geometry resolution: rings along the path x quads around each ring.
// A ring is TUBE_RADIAL quads = TUBE_RADIAL * 6 indices; draw ranges are
// snapped to whole quads (6 indices) so segment ends never split a triangle.
const TUBE_RINGS = 1024;
const TUBE_RADIAL = 32;
const IDX_PER_RING = TUBE_RADIAL * 6;
// Nominal speed of the moving tube segments, in rings/s; knob 4 scales it
// over [-1, 1] x this (centred = stopped). Matches the old fixed 360 indices
// per frame at 60 fps.
const NOM_TUBE_SPEED = 360 * 60 / IDX_PER_RING;
// Visible segment length in rings: the scene's original 9000 indices by
// default; knob 3 sweeps linearly from TUBE_MIN_LEN to TUBE_MAX_LEN. 16 rings
// (~4.6 units, about one tube diameter) keeps the shortest segment a clearly
// visible stub; 768 rings is three quarters of the loop: long, but with a
// gap left so the movement still reads.
const TUBE_DEFAULT_LEN = 9000 / IDX_PER_RING;
const TUBE_MIN_LEN = 16;
const TUBE_MAX_LEN = 768;
// The three tubes' heads start this many rings apart so they never move in
// lockstep (the original 39000-index offsets).
const TUBE_HEAD_SPACING = 39000 / IDX_PER_RING;

// Kick outlines: every kick starts its own outline cube, which holds for
// OUTLINE_HOLD_BEATS, then grows to twice its size while fading out over
// OUTLINE_EXPAND_BEATS. Kicks in quick succession overlap, sending out
// nested cubes. MAX_OUTLINES are kept in a ring (the oldest is reused): 8
// covers kicks on every 16th note (at most 5 alive at once) with room spare.
const OUTLINE_HOLD_BEATS = 0.1;
const OUTLINE_EXPAND_BEATS = 1.0;
const MAX_OUTLINES = 8;
// Kick outline tracers (as in the vector field scene): each live outline
// drops a faded copy of itself every OUTLINE_TRACER_INTERVAL beats, which
// fades out over OUTLINE_TRACER_LIFETIME beats, leaving a short echo trail
// behind the expansion. Beat-relative so the trail spacing scales with
// tempo. The tracer ring holds enough for every outline's trail at once.
const OUTLINE_TRACER_INTERVAL = 1 / 32;
const OUTLINE_TRACER_LIFETIME = 1 / 4;
const OUTLINE_TRACER_COUNT = MAX_OUTLINES *
    (Math.ceil(OUTLINE_TRACER_LIFETIME / OUTLINE_TRACER_INTERVAL) + 1);
// Fill point light for the underside, which the key (directional, from +y)
// and the existing point light (above, behind) never reach; both rotate with
// the assembly, so the dark side is always its -y faces. Half the existing
// point light's intensity with the same falloff, placed below and slightly
// off-axis so side faces catch it at different angles and keep their form.
const FILL_LIGHT_INTENSITY = 25;
const FILL_LIGHT_POS = new THREE.Vector3(10, -40, 20);

// Outline cube edge length (scene units) and its peak opacity on the kick.
const OUTLINE_SIZE = 24;
const OUTLINE_OPACITY = 0.8;
const WHITE = new THREE.Color('white');
const ZERO_SCALE = new THREE.Vector3(0, 0, 0);

// A length or position along a tube in rings -> draw-range indices, snapped
// down to a whole quad (6 indices).
function rings_to_draw_idx(rings) {
    return 6 * Math.floor(rings * IDX_PER_RING / 6);
}

// The tube path is a closed loop, so a segment crossing the seam should wrap
// to the start. Repeating the index buffer makes any window
// [start, start + len) with start < one loop and len <= one loop a single
// contiguous draw range.
function repeat_index_twice(geom) {
    const idx = geom.index.array;
    const doubled = new idx.constructor(idx.length * 2);
    doubled.set(idx);
    doubled.set(idx, idx.length);
    geom.setIndex(new THREE.BufferAttribute(doubled, 1));
}

class CustomSinCurve extends THREE.Curve {
    constructor( scale = 1 ) {
            super();
            this.scale = scale;
    }

    getPoint( t, optionalTarget = new THREE.Vector3() ) {
        const seg_idx = Math.floor(t * 8);
        const seg_frac = t * 8 - seg_idx;
        const separation = this.scale / 3;
        const r = separation / 2;
        const arc_frac_of_total_length = Math.PI * r / (Math.PI * r + this.scale);
        const arc_frac = clamp((seg_frac - (1 - arc_frac_of_total_length)) / arc_frac_of_total_length, 0, 1);
        const non_arc_frac = clamp(seg_frac / (1 - arc_frac_of_total_length), 0, 1);
        let tx = (this.scale * non_arc_frac - this.scale / 2) * (-1) ** seg_idx;
        let ty = separation * (seg_idx - 1);
        let tz = -separation;

        const sin_part = (Math.sin(Math.PI * arc_frac) * r) * (-1) ** seg_idx
        const cos_part = (Math.cos(Math.PI * arc_frac) - 1) * r;

        if (seg_idx < 3) {
            tx = (this.scale * non_arc_frac - this.scale / 2) * (-1) ** seg_idx;
            ty = separation * (seg_idx - 1);
            tz = -separation;

            if (arc_frac > 0) {
                if (seg_idx < 2) {
                    tx += sin_part;
                    ty -= cos_part;
                } else {
                    tx += sin_part;
                    tz -= cos_part;
                }
            }
        } else if (seg_idx < 5) {
            tx = (this.scale * non_arc_frac - this.scale / 2) * (-1) ** (seg_idx);
            ty = separation;
            tz = separation * (seg_idx - 3);;

            if (arc_frac > 0) {
                if (seg_idx < 4) {
                    tx += sin_part;
                    tz -= cos_part;
                } else {
                    tx += sin_part;
                    ty += cos_part;
                }
            }
        } else if (seg_idx < 7) {
            tx = (this.scale * non_arc_frac - this.scale / 2) * (-1) ** (seg_idx);
            ty = -(seg_idx - 5) * separation;
            tz = separation;

            if (arc_frac > 0) {
                if (seg_idx < 6) {
                    tx += sin_part;
                    ty += cos_part;
                } else {
                    tx += sin_part;
                    tz += cos_part;
                }
            }
        }else if (seg_idx <= 8) {
            tx = (this.scale * non_arc_frac - this.scale / 2) * (-1) ** (seg_idx);
            ty = -separation;
            tz = -(seg_idx - 7) * separation;

            if (arc_frac > 0) {
                tx += sin_part;
                tz += cos_part;
            }
        }

        return optionalTarget.set( tx, ty, tz );
    }
}


export class CubeTubesScene extends Scene {
    constructor(context) {
        super(context, 'cubetubes', 3);

        const width = window.innerWidth;
        const height = window.innerHeight;


        const aspect = width / height;
        this.frustum_size = 40;
        this.cam_orth = new THREE.OrthographicCamera(
            -this.frustum_size * aspect / 2,
            this.frustum_size * aspect / 2,
            this.frustum_size / 2,
            -this.frustum_size / 2, -1000, 1000);

        this.cam_orth.position.set(0, 0, 100);
        this.camera = this.cam_orth;

        this.clear();

        this.base_group = new THREE.Group();

        this.light = new THREE.DirectionalLight("white", 0.5);
        this.light.position.set(0, 100, 20);
        this.base_group.add(this.light);

        this.light2 = new THREE.PointLight("white", 50, 100, 1.5);
        this.light2.position.set(0, 20, -20);
        this.base_group.add(this.light2);

        this.fill_light = new THREE.PointLight("white", FILL_LIGHT_INTENSITY, 100, 1.5);
        this.fill_light.position.copy(FILL_LIGHT_POS);
        this.base_group.add(this.fill_light);

        this.object_color = new THREE.Color("cyan");

        const stl_loader = new STLLoader();
        const stl_load_promise = stl_loader.loadAsync('stl/cube-locking.stl');
        const shader_loader = new ShaderLoader('glsl/chunks/dither_pars.frag',
            'glsl/chunks/dither.frag');
        const shader_load_promise = shader_loader.load();

        Promise.all([stl_load_promise, shader_load_promise]).then(
            (results) => {
                const geometry = results[0];
                const dither_pars = results[1][0];
                const dither = results[1][1];

                this.fill_mat = new THREE.MeshLambertMaterial({
                    color: this.object_color,
                    polygonOffset: true,
                    polygonOffsetFactor: 1, // positive value pushes polygon further away
                    polygonOffsetUnits: 1
                });
                this.fill_mat.flatShading = false;

                this.tube_mat = new THREE.MeshLambertMaterial({
                    color: 'white',
                    side: THREE.DoubleSide
                });
                this.tube_mat.flatShading = false;

                for (const mat of [this.fill_mat, this.tube_mat]) {
                    mat.onBeforeCompile = (shader) => {
                        shader.fragmentShader =
                            shader.fragmentShader.replace(
                                '#include <dithering_pars_fragment>',
                                dither_pars
                            ).replace(
                                '#include <dithering_fragment>',
                                dither
                            );
                    };
                }

                // Add cube assembly
                {
                    const mesh_inner = new THREE.Mesh(geometry, this.fill_mat)
                    const wireframe_mat = new THREE.LineBasicMaterial({
                        color: "white",
                        linewidth: 1,
                    });
                    let edges = new THREE.EdgesGeometry(geometry, 30);
                    let mesh = new THREE.LineSegments(edges, wireframe_mat);
                    this.base_group.add(mesh);
                    this.base_group.add(mesh_inner);
                    this.cube_thing = mesh;
                    this.light.target = this.cube_thing;
                }


                // Add tubes
                {
                    const path = new CustomSinCurve( 24 );
                    this.tube_geometries = [];

                    for (let i = 0; i < 3; i++) {
                        const tube_geom = new THREE.TubeGeometry(
                            path, TUBE_RINGS, 2, TUBE_RADIAL, false);
                        repeat_index_twice(tube_geom);
                        if (i == 1) {
                            tube_geom.rotateY(Math.PI / 2);
                        } else if (i == 2) {
                            tube_geom.rotateZ(Math.PI / 2);
                        }
                        this.tube_geometries.push(tube_geom);

                        const mesh = new THREE.Mesh(tube_geom, this.tube_mat);
                        this.base_group.add( mesh );
                    }
                }
        });

        const [outline_wire_template] = create_instanced_cube_templates(
            OUTLINE_SIZE, OUTLINE_SIZE, OUTLINE_SIZE);

        // Kick outlines: a ring of instanced wireframe cubes under base_group
        // (so they turn with the assembly), hidden (zero scale) until a kick
        // starts one. outline_birth: each slot's kick time on beat_time;
        // outline_last_tracer: when it last dropped a tracer.
        this.outlines = new InstancedGeometryCollection(
            this.base_group, outline_wire_template, 'Lines', MAX_OUTLINES);
        for (let i = 0; i < MAX_OUTLINES; i++) {
            this.outlines.create_geom(new THREE.Vector3(), WHITE, ZERO_SCALE, null, 0);
        }
        this.outline_birth = new Float32Array(MAX_OUTLINES).fill(-Infinity);
        this.outline_last_tracer = new Float32Array(MAX_OUTLINES).fill(-Infinity);
        this.next_outline = 0;
        this.outline_scale = new THREE.Vector3();

        // Outline tracers: another ring of instanced wireframe cubes under
        // base_group. Each slot holds a snapshot of an outline's scale and
        // opacity, faded by age.
        this.outline_tracers = new InstancedGeometryCollection(
            this.base_group, outline_wire_template, 'Lines', OUTLINE_TRACER_COUNT);
        this.tracer_birth = new Float32Array(OUTLINE_TRACER_COUNT).fill(-Infinity);
        this.tracer_opacity = new Float32Array(OUTLINE_TRACER_COUNT);
        for (let i = 0; i < OUTLINE_TRACER_COUNT; i++) {
            this.outline_tracers.create_geom(new THREE.Vector3(), WHITE,
                ZERO_SCALE, null, 0);
        }
        this.next_tracer = 0;
        this.beat_time = 0;     // beats elapsed while shown, for outline/tracer ages

        this.add(this.base_group);

        // Sparks (SparkPool, toggling with the hi-hats).
        this.spark_pool = new SparkPool(this, () => new Spark(1.0, "white", [0, 1]), 64);
        this.base_group.add(this.spark_pool);
        // Tube segments: each tube's tail position around its looped path in
        // rings, [0, TUBE_RINGS); the segment runs from there for tube_len
        // rings, wrapping across the loop's seam.
        this.tube_tails = [0, 1, 2].map((i) => (2 - i) * TUBE_HEAD_SPACING);
        this.tube_len = TUBE_DEFAULT_LEN;
        this.tube_speed = 1;
        this.bind(CH_EXPAND_X, (v) => { this.tube_len = v; },
            (norm) => lerp_scalar(TUBE_MIN_LEN, TUBE_MAX_LEN, norm));
        this.bind(CH_EXPAND_Y, (v) => { this.tube_speed = v; },
            (norm) => 2 * norm - 1);

        // The shared view rotation in eased steps (see YAW_BASE).
        this.stepped_pitches = UPRIGHT_PITCHES;
        this.cur_color = new THREE.Color();

        this.buffer = new THREE.WebGLRenderTarget(width, height, {});

        // The shared view zoom scales this camera (see Scene.bind_zoom).
        this.bind_zoom();
    }

    anim_frame(dt) {
        const beats_per_sec = this.get_local_bpm() / 60;
        this.update_tubes(dt);

        // The shared view rotation in eased steps (yaw about the group's Y,
        // pitch about the viewport horizontal: XYZ euler order).
        {
            this.base_group.rotation.x = this.stepped_pitch();
            const yaw = YAW_BASE + this.stepped_yaw();
            this.base_group.rotation.y = yaw;

            // Fill colour swings orange <-> magenta once per quarter turn of
            // yaw (so it alternates between the two over successive steps).
            const turn = yaw / (Math.PI / 2) - 0.5;
            const frac = turn - Math.floor(turn);
            const from_orange = Math.floor(turn) % 2 == 0;
            this.cur_color.lerpColors(from_orange ? ORANGE : MAGENTA,
                from_orange ? MAGENTA : ORANGE, frac);
            if (this.fill_mat != null) {
                this.fill_mat.color.copy(this.cur_color);
            }
        }

        // Update sparks
        this.spark_pool.anim_frame(dt);

        this.beat_time += dt * beats_per_sec;
        this.update_outlines();
        this.update_outline_tracers();
    }

    // Advance the tube segments by dt seconds and set each tube's draw range
    // to its tube_len-ring window (in the doubled index buffer, so a window
    // crossing the loop's seam stays one draw).
    update_tubes(dt) {
        if (!this.tube_geometries) {
            return;
        }
        const len = rings_to_draw_idx(this.tube_len);
        for (let i = 0; i < 3; i++) {
            let tail = this.tube_tails[i] + dt * NOM_TUBE_SPEED * this.tube_speed;
            tail = ((tail % TUBE_RINGS) + TUBE_RINGS) % TUBE_RINGS;
            this.tube_tails[i] = tail;
            this.tube_geometries[i].setDrawRange(rings_to_draw_idx(tail), len);
        }
    }

    // Start a new outline at the current beat time, reusing the oldest slot.
    start_outline() {
        const i = this.next_outline;
        this.next_outline = (i + 1) % MAX_OUTLINES;
        this.outline_birth[i] = this.beat_time;
        this.outline_last_tracer[i] = -Infinity;
    }

    // Size and fade every outline by its age (see OUTLINE_HOLD_BEATS), and
    // have each visible one drop a tracer of itself every
    // OUTLINE_TRACER_INTERVAL beats.
    update_outlines() {
        for (let i = 0; i < MAX_OUTLINES; i++) {
            const age = this.beat_time - this.outline_birth[i];
            const frac = clamp(
                (age - OUTLINE_HOLD_BEATS) / OUTLINE_EXPAND_BEATS, 0, 1);
            const opacity = OUTLINE_OPACITY * (1 - frac);
            if (opacity <= 0) {
                this.outlines.set_scale(i, ZERO_SCALE);
                continue;
            }
            const scale = this.outline_scale.setScalar(1 + frac);
            this.outlines.set_scale(i, scale);
            this.outlines.set_color(i, WHITE, opacity);

            if (this.beat_time - this.outline_last_tracer[i] >= OUTLINE_TRACER_INTERVAL) {
                this.outline_last_tracer[i] = this.beat_time;
                const k = this.next_tracer;
                this.next_tracer = (k + 1) % OUTLINE_TRACER_COUNT;
                this.tracer_birth[k] = this.beat_time;
                this.tracer_opacity[k] = opacity;
                this.outline_tracers.set_scale(k, scale);
            }
        }
    }

    // Fade every tracer by its age.
    update_outline_tracers() {
        for (let i = 0; i < OUTLINE_TRACER_COUNT; i++) {
            const age = this.beat_time - this.tracer_birth[i];
            const fade = clamp(1 - age / OUTLINE_TRACER_LIFETIME, 0, 1);
            this.outline_tracers.set_color(i, WHITE, this.tracer_opacity[i] * fade);
        }
    }

    handle_beat(t, channel) {
        this.spark_pool.handle_beat(t, channel);
        const delay = this.get_beat_delay();
        setTimeout(() => {
            if (channel == 1) {
                this.start_outline();
            } else if (channel == 4) {
                this.create_spark();
            }
        }, delay * 1000);
    }

    state_transition(old_state_idx, new_state_idx) {
        if (new_state_idx == 0) {
            this.do_rotation = false;
        } else if (new_state_idx == 1) {
            this.do_rotation = true;
        }
    }

    create_spark() {
        const vel = new THREE.Vector3(0, -20, 0);
        const pos = new THREE.Vector3(8 * rand_int(-1, 2), 40, 8 * rand_int(-1, 2));
        const spark = this.spark_pool.spawn();
        spark.position.copy(pos);
        spark.velocity = vel;
        spark.acceleration.set(0, 0, 0);
        spark.material.color.set("white");
    }
}
