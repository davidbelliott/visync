"use strict";
// Phone knob controller page (tilt.html), for adapter/tilt_control.py.
//
// Draws a ball resting on the floor of a wireframe box sunk an inch below the
// screen, on springs. Dragging pulls the springs' anchor to the finger, so
// the ball follows it with a little lag and overshoot, and stays where it's
// let go. Its position along each axis, 0 at the left/bottom wall to 1 at the
// right/top, is the value of the knob that axis drives, streamed to
// tilt_control.py, which assigns the knobs and forwards them to the main app.
//
// With USE_TILT_SENSOR the phone's tilt pulls the ball instead: the springs
// are then held at the centre and stretched by the component of gravity along
// each screen axis (to the wall from FULL_TILT_DEG on). Internally drag works
// the same way, as an equivalent tilt.
//
// World units are CSS pixels: the camera is placed so the screen plane (z = 0,
// where the box's rim sits) maps 1:1 onto the page, x right, y up, z towards
// the viewer, origin at the box's centre.

import * as THREE from 'three';
import { load_dither, dithered } from './src/dither.js';
import "./src/normalize.css";
import "./src/style.css";

// Message types (adapter/message.py): the knob assignment, ball position
// and knob change this page trades with tilt_control.py, and the relay's sync
// and performer it passes on for the header.
const MSG_TYPE_TILT_ASSIGN = 15;
const MSG_TYPE_TILT = 16;
const MSG_TYPE_TILT_CYCLE = 17;
const MSG_TYPE_SCENE_MENU = 18;
const MSG_TYPE_TILT_SCENE = 19;
const MSG_TYPE_SYNC = 0;
const MSG_TYPE_PERFORMER = 11;
// MIDI clocks per quarter note (the relay's sync messages).
const SYNCS_PER_BEAT = 24;

// Steer by tilting the phone rather than dragging. Off: phones only expose
// the tilt sensors to HTTPS pages (plus a permission prompt on iOS), and the
// page is served over plain HTTP; drag works everywhere.
const USE_TILT_SENSOR = false;

// Tilt from flat, degrees, that pins the ball against a wall. Gravity's
// component along an axis is sin(tilt), so the ball's rest position is
// sin(tilt) / sin(FULL_TILT): 30 deg is a comfortable wrist turn either way
// and leaves the middle of the travel fine-grained.
const FULL_TILT_DEG = 30;
// Natural frequency of the ball on its springs, Hz, and their damping ratio
// (1 = critically damped). Lively enough to read as a mass on springs, with a
// small overshoot, and settled within about a second.
const SPRING_HZ = 1.5;
const DAMPING_RATIO = 0.45;
// Fraction of its speed the ball keeps bouncing off a wall (0 = stops dead).
const WALL_RESTITUTION = 0.3;
// Physics substep, s: well inside the springs' stability limit at any frame
// rate, and a frame's worth of steps is still cheap.
const PHYSICS_STEP_S = 1 / 240;
// Longest frame delta simulated, s: rAF stops while the page is hidden, and
// the ball shouldn't integrate the whole gap at once when it returns.
const MAX_FRAME_S = 0.1;

// Box floor's depth below the screen, CSS px: "an inch" (CSS fixes 96 px to
// the inch; phones' CSS pixels are close to it).
const BOX_DEPTH_PX = 96;
// Eye distance from the screen, CSS px (~7 in): nearer than a phone is really
// held, so the perspective exaggerates and the inch of depth reads.
const VIEW_DISTANCE_PX = 700;
// Clear space around the box's rim, CSS px: the house 16 px side gutter, and
// room for the header line above (and the same below, keeping it centred).
const SIDE_GUTTER_PX = 16;
const TOP_GUTTER_PX = 40;
// Scene menus' height, CSS px: a comfortable touch target. They sit under the
// box, a gutter below it and a gutter apart, spanning its rim, and the box and
// menus are centred on the page together.
const MENU_HEIGHT_PX = 44;
// Ball radius as a fraction of the box's side.
const BALL_RADIUS_FRAC = 0.08;

// Tick marks along each axis: one per eighth of the knob's travel (the main
// app's footer bars have eight levels too), lengths in CSS px for the two
// ends of the travel and for every one between.
const TICK_DIVISIONS = 8;
const TICK_END_PX = 18;
const TICK_PX = 8;
// Length of the marker that tracks the ball along each axis, CSS px.
const PIP_PX = 30;
// Gap between an axis's end and its label, CSS px.
const LABEL_GAP_PX = 10;

// Colours: the house palette (src/style.css): white wireframe, the axes in
// the secondary blue, the ball and everything showing a driven knob in the
// primary orange, and grey for an axis that drives nothing.
const BOX_COLOR = 'white';
const AXIS_COLOR = 'lightblue';
const ACTIVE_COLOR = 'orange';
const INACTIVE_COLOR = '#444';
// Key light, from the upper left and in front, and fill. The dither chunk
// doubles the shaded colour, so these keep the lit side at about half.
const KEY_LIGHT_INTENSITY = 1.8;
const KEY_LIGHT_DIR = new THREE.Vector3(-0.5, 0.7, 1);
const AMBIENT_INTENSITY = 0.25;

// Device pixels per rendered pixel on hidpi screens, as the main app
// (on_window_resize in main.js): a whole number, so every dither cell covers
// the same block of device pixels; a fractional ratio scales the 8x8 pattern
// unevenly and it bands.
const HIDPI_DIVISOR = 2;

// Wait before reconnecting to the adapter, ms (as the main app's controllers).
const RECONNECT_MS = 1000;
// Header indicator (#conn), as the main app's (update_conn_indicator in
// main.js): shade blocks pulsing solid -> sparse across each quarter note
// while connected, a quadrant block turning HUD_SPIN_HZ steps a second while
// not, and the beat length assumed before any sync has set the tempo, s.
const HUD_BEAT_GLYPHS = ['\u2588', '\u2593', '\u2592', '\u2591'];
const HUD_SPIN_GLYPHS = ['\u2598', '\u259D', '\u2597', '\u2596'];
const HUD_SPIN_HZ = 6;
const HUD_FALLBACK_BEAT_S = 0.5;

const DEG = Math.PI / 180;
const SPRING_OMEGA = 2 * Math.PI * SPRING_HZ;
const SPRING_K = SPRING_OMEGA * SPRING_OMEGA;
const SPRING_C = 2 * DAMPING_RATIO * SPRING_OMEGA;
const FULL_TILT_SIN = Math.sin(FULL_TILT_DEG * DEG);


// The ball's motion along one screen axis, in units of its travel: u = -1
// touching the left/bottom wall, 0 centred, +1 the right/top wall.
class SpringAxis {
    constructor() {
        this.u = 0;
        this.v = 0;     // travel per second
        this.locked = false;
    }

    // Advance by dt s with gravity's component along this axis `g`, in g.
    step(g, dt) {
        if (this.locked) {
            this.u = 0;
            this.v = 0;
            return;
        }
        // The springs balance gravity at u = g / FULL_TILT_SIN; beyond the
        // walls that just pins the ball.
        const accel = SPRING_K * (g / FULL_TILT_SIN - this.u) - SPRING_C * this.v;
        this.v += accel * dt;
        this.u += this.v * dt;
        if (Math.abs(this.u) >= 1) {
            this.u = Math.sign(this.u);
            if (this.v * this.u > 0) {
                this.v *= -WALL_RESTITUTION;
            }
        }
    }

    // The knob value this position stands for, [0, 1].
    get value() {
        return (this.u + 1) / 2;
    }
}


class TiltPage {
    constructor() {
        this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true });
        // Transparent, so the axis labels (under the canvas) show through
        // the empty floor like legends printed on it, and the ball rolls
        // over them.
        this.renderer.setClearColor(0x000000, 0);
        document.body.appendChild(this.renderer.domElement);

        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(
            50, 1, 1, VIEW_DISTANCE_PX + 4 * BOX_DEPTH_PX);
        this.camera.position.set(0, 0, VIEW_DISTANCE_PX);

        const key_light = new THREE.DirectionalLight('white', KEY_LIGHT_INTENSITY);
        key_light.position.copy(KEY_LIGHT_DIR);
        this.scene.add(key_light);
        this.scene.add(new THREE.AmbientLight('white', AMBIENT_INTENSITY));

        // Box, axes, ticks and pips: rebuilt to the screen size in resize().
        this.box_group = null;
        this.side = 0;
        this.ball_radius = 0;
        this.travel = 0;    // ball centre's distance from centre to a wall

        this.axes = { x: new SpringAxis(), y: new SpringAxis() };
        this.axis_materials = {
            x: new THREE.LineBasicMaterial({ color: AXIS_COLOR }),
            y: new THREE.LineBasicMaterial({ color: AXIS_COLOR }),
        };
        this.pip_materials = {
            x: new THREE.LineBasicMaterial({ color: ACTIVE_COLOR }),
            y: new THREE.LineBasicMaterial({ color: ACTIVE_COLOR }),
        };
        this.pips = {};

        // The ball, once the dither chunks load.
        this.ball = null;
        this.load_ball();

        // Gravity along the screen's x (right) and y (up), in g: from the tilt
        // sensor once it reports, otherwise from dragging (see on_pointer).
        this.sensor_gravity = { x: 0, y: 0 };
        this.pointer_gravity = { x: 0, y: 0 };
        this.have_sensor = false;
        // iOS hands out the tilt sensor only on a tap (see start_sensors).
        this.needs_tap = USE_TILT_SENSOR &&
            typeof DeviceOrientationEvent !== 'undefined' &&
            typeof DeviceOrientationEvent.requestPermission === 'function';

        // Adapter connection, and the knobs it has given this phone: null
        // until it says, then { x_knob, y_knob, x_name, y_name }, either knob
        // null for an axis that drives nothing.
        this.socket = null;
        this.assignment = null;
        this.last_sent = { x: NaN, y: NaN };

        // The relay's beat, passed on by tilt_control.py, for the header
        // pulse: the last quarter note's index and arrival (s), and the beat
        // length.
        this.last_quarter = null;
        this.last_quarter_t = null;
        this.beat_period_s = HUD_FALLBACK_BEAT_S;
        // Whether the finger is dragging the ball: set by a press inside the
        // box (not on a label), until it's lifted.
        this.dragging = false;

        // The indicator glyph the header last showed, to only rewrite it on
        // change.
        this.shown = { conn: null };
        this.els = {
            conn: document.getElementById('conn'),
            performer: document.getElementById('performer'),
        };
        this.labels = {
            x: document.getElementById('x-label'),
            y: document.getElementById('y-label'),
        };
        // Grey "no knob" labels until the adapter assigns some.
        this.set_assignment(null);
        // Foreground and background scene menus (tilt.html): a native select
        // stretched invisibly over each, so a tap opens the phone's own
        // picker, under text showing the slot's scene. Filled from the
        // frontend's MsgSceneMenu (see set_scene_menu).
        this.menus = { fg: this.make_menu('fg-menu', false), bg: this.make_menu('bg-menu', true) };
        this.scene_names = null;
        this.wake_lock = null;

        window.addEventListener('resize', () => this.resize());
        // Rotating the phone changes the screen's axes (see on_orientation).
        screen.orientation?.addEventListener('change', () => this.resize());
        const canvas = this.renderer.domElement;
        canvas.addEventListener('pointerdown', (e) => this.on_pointer(e));
        canvas.addEventListener('pointermove', (e) => this.on_pointer(e));
        canvas.addEventListener('pointerup', () => this.release_pointer());
        canvas.addEventListener('pointercancel', () => this.release_pointer());
        // A click, not pointerdown: Safari only lets a finished tap (touchend
        // or click) ask for the tilt sensor or the wake lock; asked from
        // pointerdown, it refuses without a prompt.
        canvas.addEventListener('click', () => this.on_tap());
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                this.request_wake_lock();
            }
        });

        if (USE_TILT_SENSOR && !this.needs_tap) {
            this.start_sensors();
        }
        this.connect();
        this.resize();
        this.last_frame_s = performance.now() / 1000;
        this.renderer.setAnimationLoop(() => this.frame());
    }

    load_ball() {
        load_dither().then((dither) => {
            // Shaded through the house dither instead of smooth gradients.
            const mat = dithered(new THREE.MeshLambertMaterial({ color: ACTIVE_COLOR }), dither);
            this.ball = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24), mat);
            this.ball.scale.setScalar(this.ball_radius);
            this.scene.add(this.ball);
        });
    }

    // Fit the camera to the page, so the screen plane maps 1:1 to CSS px,
    // and rebuild the box to fill it.
    resize() {
        const w = window.innerWidth;
        const h = window.innerHeight;
        const dpr = window.devicePixelRatio;
        this.renderer.setPixelRatio(dpr >= 2 ? dpr / HIDPI_DIVISOR : dpr);
        this.renderer.setSize(w, h);
        this.camera.fov = 2 * Math.atan(h / 2 / VIEW_DISTANCE_PX) / DEG;
        this.camera.aspect = w / h;
        // Lift the box (rendering it off-centre, so it keeps a head-on
        // perspective) to centre it and the menus under it together.
        const below = SIDE_GUTTER_PX + MENU_HEIGHT_PX;
        this.camera.setViewOffset(w, h, 0, below / 2, w, h);
        // place_labels projects through the camera, whose world matrices
        // otherwise only update when it first renders.
        this.camera.updateMatrixWorld();
        this.box_cx = w / 2;
        this.box_cy = (h - below) / 2;

        this.side = Math.max(1, Math.min(w - 2 * SIDE_GUTTER_PX,
            h - 2 * TOP_GUTTER_PX - below));
        this.ball_radius = this.side * BALL_RADIUS_FRAC;
        this.travel = this.side / 2 - this.ball_radius;
        this.ball?.scale.setScalar(this.ball_radius);
        this.build_box();
        this.place_labels();
        this.place_menus();
    }

    // The scene menus: side by side under the box, their outer edges on its
    // rim's, a gutter apart and a gutter below it.
    place_menus() {
        const left = this.box_cx - this.side / 2;
        const width = (this.side - SIDE_GUTTER_PX) / 2;
        const top = this.box_cy + this.side / 2 + SIDE_GUTTER_PX;
        [this.menus.fg, this.menus.bg].forEach((menu, i) => {
            const st = menu.el.style;
            st.left = `${left + i * (width + SIDE_GUTTER_PX)}px`;
            st.top = `${top}px`;
            st.width = `${width}px`;
            st.height = `${MENU_HEIGHT_PX}px`;
        });
    }

    // The box (rim on the screen, floor BOX_DEPTH_PX below, and the edges
    // between), each axis with its ticks across the floor, and each axis's
    // pip.
    build_box() {
        if (this.box_group) {
            this.scene.remove(this.box_group);
            this.box_group.traverse((obj) => obj.geometry?.dispose());
        }
        const group = this.box_group = new THREE.Group();
        const s = this.side / 2;
        const floor = -BOX_DEPTH_PX;

        const box = [];
        const corners = [[-s, -s], [s, -s], [s, s], [-s, s]];
        corners.forEach(([x, y], i) => {
            const [nx, ny] = corners[(i + 1) % 4];
            box.push(x, y, 0, nx, ny, 0);           // rim
            box.push(x, y, floor, nx, ny, floor);   // floor
            box.push(x, y, 0, x, y, floor);         // edge
        });
        group.add(line_segments(box, new THREE.LineBasicMaterial({ color: BOX_COLOR })));

        // Each axis is built along x, then turned a quarter for y.
        for (const name of ['x', 'y']) {
            const axis = [-s, 0, 0, s, 0, 0];
            for (let i = 0; i <= TICK_DIVISIONS; i++) {
                const along = (2 * i / TICK_DIVISIONS - 1) * this.travel;
                const len = i === 0 || i === TICK_DIVISIONS ? TICK_END_PX : TICK_PX;
                axis.push(along, -len / 2, 0, along, len / 2, 0);
            }
            const axis_lines = line_segments(axis, this.axis_materials[name]);
            const pip = this.pips[name] =
                line_segments([0, -PIP_PX / 2, 0, 0, PIP_PX / 2, 0], this.pip_materials[name]);
            // Rides along the axis in frame(), so it lives on the turned frame.
            const frame = new THREE.Group();
            frame.add(axis_lines, pip);
            frame.position.z = floor;
            frame.rotation.z = name === 'y' ? Math.PI / 2 : 0;
            group.add(frame);
        }
        this.scene.add(group);
    }

    // Pin each axis's label just inside the floor at its positive end: the
    // x label under the axis, ending short of the right wall, the y label
    // right of the axis, below the top wall.
    place_labels() {
        const x_end = this.to_page(new THREE.Vector3(this.side / 2, 0, -BOX_DEPTH_PX));
        const y_end = this.to_page(new THREE.Vector3(0, this.side / 2, -BOX_DEPTH_PX));
        const xs = this.labels.x.style;
        xs.right = `${window.innerWidth - x_end.x + LABEL_GAP_PX}px`;
        xs.top = `${x_end.y + LABEL_GAP_PX}px`;
        const ys = this.labels.y.style;
        ys.left = `${y_end.x + LABEL_GAP_PX}px`;
        ys.top = `${y_end.y + LABEL_GAP_PX}px`;
    }

    // World point -> CSS px from the page's top left.
    to_page(v) {
        v.project(this.camera);
        return { x: (v.x + 1) / 2 * window.innerWidth, y: (1 - v.y) / 2 * window.innerHeight };
    }

    // ---- input ----

    start_sensors() {
        window.addEventListener('deviceorientation', (e) => this.on_orientation(e));
    }

    // First tap: ask iOS for the tilt sensor (only allowed from a gesture)
    // and keep the screen awake while this page is up.
    on_tap() {
        this.request_wake_lock();
        if (!this.needs_tap) {
            return;
        }
        this.needs_tap = false;
        // Refused, the drag keeps working.
        DeviceOrientationEvent.requestPermission().then((state) => {
            if (state === 'granted') {
                this.start_sensors();
            }
        }).catch(() => {});
    }

    request_wake_lock() {
        if (this.wake_lock || !navigator.wakeLock) {
            return;
        }
        navigator.wakeLock.request('screen').then((lock) => {
            this.wake_lock = lock;
            lock.addEventListener('release', () => { this.wake_lock = null; });
        }).catch(() => {});
    }

    // Gravity's direction in the screen's axes, from the phone's orientation
    // (W3C DeviceOrientation: beta tips the top up, gamma the right side
    // down, both 0 flat on its back). In the phone's own axes, gravity is
    // (cos(beta) sin(gamma), -sin(beta)) g along x (right) and y (up the
    // screen); when the page is rotated to landscape, those turn with it.
    on_orientation(e) {
        if (e.beta === null || e.gamma === null) {
            return;     // desktops fire one empty event
        }
        this.have_sensor = true;
        const beta = e.beta * DEG;
        const gamma = e.gamma * DEG;
        const gx = Math.cos(beta) * Math.sin(gamma);
        const gy = -Math.sin(beta);
        const angle = (screen.orientation?.angle ?? window.orientation ?? 0) * DEG;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        this.sensor_gravity.x = gx * c + gy * s;
        this.sensor_gravity.y = -gx * s + gy * c;
    }

    // Dragging pulls the ball towards the finger: the finger's offset from
    // the box's centre as a tilt, with a wall's distance standing for
    // FULL_TILT_DEG, so the springs settle the ball under it.
    // Only a press inside the box's rim starts a drag (once started, it
    // follows the finger anywhere, pinning the ball to the near wall). A
    // press on an axis's label instead steps that axis on to the next free
    // knob (see tilt_control.py's cycle); the labels sit under the canvas,
    // so they're hit-tested here.
    on_pointer(e) {
        if (e.type === 'pointerdown') {
            const axis = this.label_at(e.clientX, e.clientY);
            if (axis !== null) {
                this.send_cycle(axis);
            }
            this.dragging = axis === null && this.in_box(e.clientX, e.clientY);
            if (this.dragging) {
                // So the release still reaches us if it's over a menu.
                e.target.setPointerCapture(e.pointerId);
            }
        }
        if (!this.dragging) {
            return;
        }
        const scale = FULL_TILT_SIN / this.travel;
        this.pointer_gravity.x = (e.clientX - this.box_cx) * scale;
        this.pointer_gravity.y = (this.box_cy - e.clientY) * scale;
    }

    // Whether page point (x, y) is inside the box's rim.
    in_box(x, y) {
        const half = this.side / 2;
        return Math.abs(x - this.box_cx) <= half && Math.abs(y - this.box_cy) <= half;
    }

    // Let go: re-anchor the springs where the ball is, so it settles there
    // (after its momentum carries it a little on) and the knobs hold.
    release_pointer() {
        if (!this.dragging) {
            return;
        }
        this.dragging = false;
        this.pointer_gravity.x = this.axes.x.u * FULL_TILT_SIN;
        this.pointer_gravity.y = this.axes.y.u * FULL_TILT_SIN;
    }

    // ---- adapter ----

    // The adapter's phone socket, proxied on this page's own origin (see
    // vite.config.mjs, visync.nginx.conf), reconnecting indefinitely so it can come and go.
    connect() {
        const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
        const socket = this.socket = new WebSocket(`${protocol}://${location.host}/tilt-ws`);
        socket.addEventListener('message', (e) => {
            const msg = JSON.parse(e.data);
            if (msg.msg_type === MSG_TYPE_TILT_ASSIGN) {
                this.set_assignment(msg);
            } else if (msg.msg_type === MSG_TYPE_PERFORMER) {
                this.els.performer.textContent = msg.name;
            } else if (msg.msg_type === MSG_TYPE_SYNC) {
                this.on_sync(msg);
            } else if (msg.msg_type === MSG_TYPE_SCENE_MENU) {
                this.set_scene_menu(msg);
            }
        });
        socket.addEventListener('close', () => {
            this.set_assignment(null);
            // Nothing's clocking the pulse any more (as the main app).
            this.last_quarter = this.last_quarter_t = null;
            setTimeout(() => this.connect(), RECONNECT_MS);
        });
        socket.addEventListener('error', () => socket.close());
    }

    set_assignment(msg) {
        this.assignment = msg && {
            x_knob: msg.x_knob, y_knob: msg.y_knob,
            x_name: msg.x_name, y_name: msg.y_name,
        };
        this.last_sent.x = this.last_sent.y = NaN;
        for (const name of ['x', 'y']) {
            const knob = this.knob(name);
            const active = knob !== null;
            this.labels[name].textContent = active ?
                `${String(knob + 1).padStart(2, '0')} ${msg[`${name}_name`]}` : '-- ----';
            this.axis_materials[name].color.set(active ? AXIS_COLOR : INACTIVE_COLOR);
            this.pip_materials[name].color.set(active ? ACTIVE_COLOR : INACTIVE_COLOR);
            this.labels[name].classList.toggle('emph', active);
            // A one-knob phone rolls along that axis only, like a slider.
            const other = name === 'x' ? 'y' : 'x';
            this.axes[name].locked = !active && this.knob(other) !== null;
        }
    }

    make_menu(id, bg) {
        const el = document.getElementById(id);
        const select = el.querySelector('select');
        select.addEventListener('change', () => {
            if (this.socket.readyState === WebSocket.OPEN) {
                this.socket.send(JSON.stringify({ msg_type: MSG_TYPE_TILT_SCENE,
                    t: Date.now() / 1000, scene: Number(select.value), bg }));
            }
        });
        return { el, select, name: el.querySelector('.tilt-menu-name') };
    }

    // The frontend's scenes and its foreground/background ones: refill the
    // menus' options if the list changed, and show the current scenes.
    set_scene_menu(msg) {
        const names = msg.names.map((name, i) => i === 0 ? '----' : name);
        const key = names.join(',');
        for (const [slot, menu] of Object.entries(this.menus)) {
            if (key !== this.scene_names) {
                menu.select.replaceChildren(...names.flatMap((name, i) =>
                    name === '' ? [] : [new Option(name, String(i))]));
            }
            const idx = msg[slot];
            menu.select.value = String(idx);
            menu.name.textContent = names[idx] || '----';
        }
        this.scene_names = key;
    }

    // A quarter note from the relay: restart the header pulse.
    on_sync(msg) {
        const quarter = Math.floor(msg.sync_idx / SYNCS_PER_BEAT);
        if (quarter !== this.last_quarter) {
            this.last_quarter = quarter;
            this.last_quarter_t = performance.now() / 1000;
            if (msg.sync_rate_hz > 0) {
                this.beat_period_s = SYNCS_PER_BEAT / msg.sync_rate_hz;
            }
        }
    }

    // The axis ('x' or 'y') whose label is under page point (x, y), or null.
    label_at(x, y) {
        for (const name of ['x', 'y']) {
            const r = this.labels[name].getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
                return name;
            }
        }
        return null;
    }

    send_cycle(axis) {
        if (this.socket.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(
                { msg_type: MSG_TYPE_TILT_CYCLE, t: Date.now() / 1000, axis, step: 1 }));
        }
    }

    // Knob index the axis drives, or null.
    knob(name) {
        return this.assignment?.[`${name}_knob`] ?? null;
    }

    send() {
        if (this.socket.readyState !== WebSocket.OPEN || !this.assignment) {
            return;
        }
        const x = this.knob('x') === null ? null : this.axes.x.value;
        const y = this.knob('y') === null ? null : this.axes.y.value;
        if (x === this.last_sent.x && y === this.last_sent.y) {
            return;
        }
        this.last_sent.x = x;
        this.last_sent.y = y;
        this.socket.send(JSON.stringify(
            { msg_type: MSG_TYPE_TILT, t: Date.now() / 1000, x, y }));
    }

    // ---- frame ----

    frame() {
        const now = performance.now() / 1000;
        let dt = Math.min(MAX_FRAME_S, now - this.last_frame_s);
        this.last_frame_s = now;

        const gravity = this.have_sensor ? this.sensor_gravity : this.pointer_gravity;
        while (dt > 0) {
            const step = Math.min(PHYSICS_STEP_S, dt);
            this.axes.x.step(gravity.x, step);
            this.axes.y.step(gravity.y, step);
            dt -= step;
        }

        const x = this.axes.x.u * this.travel;
        const y = this.axes.y.u * this.travel;
        if (this.ball) {
            this.ball.position.set(x, y, -BOX_DEPTH_PX + this.ball_radius);
        }
        // The y pip's frame is turned a quarter, so it too moves along its x.
        this.pips.x.position.x = x;
        this.pips.y.position.x = y;

        this.send();
        this.update_hud(now);
        this.renderer.render(this.scene, this.camera);
    }

    update_hud(now) {
        // The indicator, as the main app's: a pulse across each quarter note
        // while connected (sparse until a beat lands, or once they stop), a
        // spinner while not.
        let glyph;
        if (this.socket.readyState === WebSocket.OPEN) {
            const phase = this.last_quarter_t === null ? 1 :
                Math.min(1, (now - this.last_quarter_t) / this.beat_period_s);
            glyph = HUD_BEAT_GLYPHS[Math.min(HUD_BEAT_GLYPHS.length - 1,
                Math.floor(phase * HUD_BEAT_GLYPHS.length))];
        } else {
            glyph = HUD_SPIN_GLYPHS[Math.floor(now * HUD_SPIN_HZ) % HUD_SPIN_GLYPHS.length];
        }
        if (glyph !== this.shown.conn) {
            this.shown.conn = glyph;
            this.els.conn.textContent = glyph;
            this.els.conn.className = HUD_SPIN_GLYPHS.includes(glyph) ? 'muted' : 'emph';
        }
    }
}


// LineSegments from a flat [x0, y0, z0, x1, y1, z1, ...] list.
function line_segments(positions, material) {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    return new THREE.LineSegments(geom, material);
}


window.addEventListener('load', () => new TiltPage());
