import * as THREE from 'three';
import { ResourceLoader } from '../util.js';
import { load_dither, dither_shader } from '../dither.js';
import { InstancedProps } from './instanced_props.js';
import { SilhouetteOutline } from './silhouette_outline.js';

// One level of a MazeLevels maze, drawn around a centre cell in that cell's
// frame (so coordinates stay small however far it is explored), all in the
// level's colour and faded as one by set_opacity (for crossfading levels):
//
// - Walls: one solid, a lit, dithered fill outlined only along its true
//   edges. Walls run between posts at the cells' corners, all axis-aligned
//   and the same height, so their union is one footprint extruded upwards:
//   build() lays it out on a grid alternating post widths and wall spans,
//   and emits only the union's top faces, its side faces where solid meets
//   empty, outline edges along the same boundaries top and bottom, and
//   vertical edges where the outline turns a corner. Some walls have a
//   window through them (rectangular, of the wall's aspect, or round):
//   their side faces are cut round the hole, and the hole lined and
//   outlined.
// - Archways over some doorways: the doorway drawn as a wall span with an
//   arch-topped opening cut down to the floor (the same machinery as the
//   windows), so its top is flush with the walls and it joins them with no
//   extra edges.
// - Staircases up from the level and down from it (see MazeLevels): solid
//   flights filling their corridor wall to wall, from the floor at the
//   bottom to the wall tops at the top, steps as tall as the walls are
//   thick. The flight down from a level shows as a hole in the floor (cut
//   out of the floor fill), lined down to the level below on its two sides,
//   with the steps going down inside it.
// - Carpets in the rooms: a rectangle in the level's colour, outlined in it,
//   either plain or patterned (see CARPET_PATTERNS), its brightness varying
//   with simplex noise.
// - Potted bonsai in some rooms (MazeLevels.plant): solid, filling the
//   middle of a cell nothing can enter, part of the walls' fill and edges
//   (see bonsai_templates).
// - Paintings on some walls (MazeLevels.painting): a rectangle of noise just
//   off the wall's face, outlined.
// - The floor: a dithered fill whose opacity follows simplex noise.
//
// Nothing fades with distance: everything is solid, but for the floor's own
// translucency and the whole level's opacity (set_opacity, for crossfading
// levels); it is lit (e.g. by a light with a limited range), which leaves the
// distance dark. Walls and
// stairs cast shadows (while the level is mostly faded in: one level casts
// at a time), and everything lit receives them. Each level's walls stand its
// own height (MazeLevels.params: a multiple of the standard height).

// Window size, as a fraction of the wall span's length and height (the same
// aspect as the wall; a round window's diameter is the height's fraction).
const WINDOW_SCALE = 0.5;
const WINDOW_ROUND_SEGMENTS = 24;
// Archways: the opening is inset ARCH_MARGIN world units from the doorway's
// sides and its semicircular top as far below the wall's top.
const ARCH_MARGIN = 0.5;
const ARCH_SEGMENTS = 12;           // per half turn
// Carpets: inset from a room's walls (world units), height above the floor,
// and their brightness varying from CARPET_DARK to 1 with simplex noise in
// patches CARPET_NOISE_SIZE world units across.
const CARPET_INSET = 2;
const CARPET_Y = 0.02;
const CARPET_DARK = 0.75;
const CARPET_NOISE_SIZE = 10;
// Carpet patterns, picked per room (world units): 0 plain; 1 a checkerboard
// of CHECKER_TILE squares from the carpet's corner, the carpet's colour and
// black (as the drum kit's rug, in black and white), drawn in its shader; 2 rows of zigzags, ZIGZAG_ROW apart,
// ZIGZAG_AMP deep, one zig per ZIGZAG_PERIOD; 3 ice cream cones CONE_SIZE
// tall on an equilateral triangle grid CONE_SPACING apart (wider than a cone,
// CONE_SIZE * 0.47, so neighbours never touch), every other one along a row
// upside down. The line patterns are 1 px wireframe (the edge lines, in the
// carpet's hue), whole zigs and cones only, centred on the carpet, over a
// ground PATTERN_GROUND as bright as a plain carpet; up to
// MAX_PATTERN_LINES segments in all (past that, carpets are left plain).
const CARPET_PATTERNS = 4;
const CHECKER_TILE = 1;
const ZIGZAG_ROW = 1;
const ZIGZAG_AMP = 0.4;
const ZIGZAG_PERIOD = 1;
const CONE_SIZE = 1;
const CONE_SPACING = 1.2;
const CONE_SCOOP_SEGMENTS = 8;
const PATTERN_GROUND = 0.2;
const MAX_PATTERN_LINES = 32768;
// Rooms whose pattern lines are kept (see carpet_lines), oldest forgotten
// first: a window shows ~4 rooms, so this covers a long walk back and forth.
const MAX_CACHED_CARPETS = 256;
// The floor's opacity follows simplex noise: FLOOR_MIN where it is below
// FLOOR_NOISE_LO, FLOOR_MAX above FLOOR_NOISE_HI (noise in about [-1, 1]), in
// patches FLOOR_NOISE_SIZE world units across. FLOOR_SIZE: its extent.
const FLOOR_MIN = 0.1;
const FLOOR_MAX = 0.25;
const FLOOR_NOISE_LO = -0.3;
const FLOOR_NOISE_HI = 0.7;
const FLOOR_NOISE_SIZE = 25;
const FLOOR_SIZE = 400;

// Per window (archways count as windows here), sized for the widest window
// (half 9): ~70 windows and ~25 archways typical; past
// MAX_WINDOWS the rest are left out, which bounds the buffers.
const MAX_WINDOWS = 160;
const MAX_STAIRS = 32;      // per flight length
const MAX_HOLES = 16;       // flights down; must match the floor shader
// Flight lengths (cells, = the lower level's height in standard heights).
const STAIR_LENGTHS = [1, 2, 3];
const MAX_CARPETS = 24;
// Bonsai (see bonsai_templates), world units: scaled BONSAI_SCALE[0..1] by
// their room's draw, standing on the carpet (CARPET_Y: their pots' bottom
// edges on its top, not buried in it). Pots are outlined where faces meet at
// more than BONSAI_EDGE_ANGLE deg; foliage and trunks only round their
// silhouettes, each its own (see the silhouette edges). Up to MAX_PLANTS.
const BONSAI_SCALE = [0.95, 1.1];
// Their pots' half-width (at scale 1), and how far round a pot the carpet's
// pattern lines are left out: a pot stands on the carpet, and lines just
// behind its walls would pass the depth test there (the fills are pushed back
// so edges on them draw), shimmering through its foot.
const POT_HALF = 0.55;
const POT_CLEAR = 0.25;
const BONSAI_EDGE_ANGLE = 20;
const MAX_PLANTS = 24;
// Parts a bonsai has at most (pot, trunk, two branches, three puffs: 7), so
// ids 1 + plant * PLANT_PARTS + part fit the outline mask's 8 bits.
const PLANT_PARTS = 8;
// Paintings, each one of PAINTING_DESIGNS (equally often, its own noise
// seed): a rectangle of noise, its noise in patches RECT_NOISE world units
// across between RECT_DARK and 1 of the lit colour; a smiley; or a line
// drawing (see painting_designs). Rectangles and drawings are the size of a
// rectangular window (WINDOW_SCALE of the span's length and of a standard
// height), the smiley a disc as big as fits the span and its first standard
// height less PAINTING_MARGIN all round; all centred in that first height,
// so at eye level however tall the walls, PAINTING_OFFSET off the wall's
// face. The smiley's disc (in PAINTING_SEGMENTS) and the drawings' canvases
// are filled a darker value of the level's colour (PAINTING_VALUE of it)
// with subtle noise (as the carpets': between PAINTING_NOISE_LO and 1 of
// that, in patches PAINTING_NOISE world units across), their lines in the
// level's colour. The smiley has SMILEY_EYE (of the disc's radius) circle
// eyes at (+-SMILEY_EYE_X, SMILEY_EYE_Y) from its centre, and a smile: that
// circle swept along the lower half of a circle SMILEY_SMILE across,
// concentric with the face, drawn as the tube's outline (outer and inner
// arcs, round caps at its ends). Up to MAX_PAINTINGS.
const RECT_NOISE = 0.35;
const RECT_DARK = 0.1;
const PAINTING_MARGIN = 0.6;
const PAINTING_OFFSET = 0.03;
const PAINTING_SEGMENTS = 48;
const PAINTING_VALUE = 0.35;
const PAINTING_NOISE_LO = 0.75;
const PAINTING_NOISE = 1.2;
const SMILEY_EYE = 0.12;
const SMILEY_EYE_X = 0.3;
const SMILEY_EYE_Y = 0.42;
const SMILEY_SMILE = 0.55;
const SMILEY_EYE_SEGMENTS = 16;
// Lines per smiley: the face, two eyes, the smile's two arcs and two caps.
const SMILEY_LINES = PAINTING_SEGMENTS + 2 * SMILEY_EYE_SEGMENTS +
    PAINTING_SEGMENTS + SMILEY_EYE_SEGMENTS;
const MAX_PAINTINGS = 48;

// A cell's entry in MazeLevel's wall grid (one byte): bit flags for its
// east and north walls and archways, and two bits each for the window kind
// (0 none, 1 rect, 2 round) in those walls.
const EAST_WALL = 1;
const NORTH_WALL = 2;
const EAST_ARCH = 4;
const NORTH_ARCH = 8;
const EAST_WINDOW_SHIFT = 4;
const NORTH_WINDOW_SHIFT = 6;

// A bonsai's scale for its draw's size (0..1), see BONSAI_SCALE.
function bonsai_scale(size) {
    return BONSAI_SCALE[0] + (BONSAI_SCALE[1] - BONSAI_SCALE[0]) * size;
}

// Mark the first `count` vertices of geometry's attributes `names` for
// upload: only what a build wrote, not the whole worst-case buffer.
function upload(geom, names, count) {
    if (count <= 0) {
        return;
    }
    for (const name of names) {
        const attr = geom.getAttribute(name);
        attr.addUpdateRange(0, count * attr.itemSize);
        attr.needsUpdate = true;
    }
}

// GLSL: the level's opacity and a point's footprint position (v_xz, for the
// noise patterns and the floor's holes), shared by every material here.
const LEVEL_PARS = [
    'uniform float opacity_all;',
    'varying vec2 v_xz;',
].join('\n');

// Call seg(ax, az, bx, bz) for each line of carpet pattern `pattern` (see
// CARPET_PATTERNS; none for the shader's) on the carpet x0..x1, z0..z1.
function carpet_pattern(pattern, x0, z0, x1, z1, seg) {
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    if (pattern == 2) {
        // Zigzags along x: whole half-periods, rows whole within the carpet.
        const half = ZIGZAG_PERIOD / 2;
        const runs = Math.floor((x1 - x0) / half);
        const rows = Math.floor((z1 - z0 - ZIGZAG_AMP) / ZIGZAG_ROW) + 1;
        const sx = cx - runs * half / 2;
        const sz = cz - ((rows - 1) * ZIGZAG_ROW + ZIGZAG_AMP) / 2;
        for (let r = 0; r < rows; r++) {
            const z = sz + r * ZIGZAG_ROW;
            for (let k = 0; k < runs; k++) {
                seg(sx + k * half, z + (k % 2) * ZIGZAG_AMP,
                    sx + (k + 1) * half, z + ((k + 1) % 2) * ZIGZAG_AMP);
            }
        }
    } else if (pattern == 3) {
        // Cones on a triangle grid centred on the carpet (rows sqrt(3)/2
        // spacings apart, odd rows shifted half a spacing), those whole
        // within it. Shape in cone heights about its centre, +v towards +z
        // (flipped for upside-down ones): the cone's apex, its rim, and the
        // scoop's arc over the rim, round (0, SCOOP_V).
        const S = CONE_SPACING, H = CONE_SIZE, pitch = S * Math.sqrt(3) / 2;
        const APEX = -0.5, RIM_U = 0.22, RIM_V = 0.12, SCOOP_V = 0.2;
        const scoop_r = Math.hypot(RIM_U, RIM_V - SCOOP_V);
        const a0 = Math.atan2(RIM_V - SCOOP_V, RIM_U);
        const half_w = Math.max(RIM_U, scoop_r) * H, half_h = 0.5 * H;
        const rows = Math.floor((z1 - z0 - 2 * half_h) / pitch / 2);
        const cols = Math.ceil((x1 - x0) / S / 2) + 1;
        for (let r = -rows; r <= rows; r++) {
            const z = cz + r * pitch, shift = Math.abs(r) % 2 ? S / 2 : 0;
            for (let k = -cols; k <= cols; k++) {
                const x = cx + k * S + shift;
                if (x - half_w < x0 || x + half_w > x1) {
                    continue;
                }
                const flip = (k + (shift ? 1 : 0) + 2 * cols) % 2 ? -H : H;
                const at = (u, v) => [x + u * H, z + v * flip];
                seg(...at(0, APEX), ...at(-RIM_U, RIM_V));
                seg(...at(0, APEX), ...at(RIM_U, RIM_V));
                seg(...at(-RIM_U, RIM_V), ...at(RIM_U, RIM_V));
                for (let q = 0; q < CONE_SCOOP_SEGMENTS; q++) {
                    const t0 = a0 + (Math.PI - 2 * a0) * q / CONE_SCOOP_SEGMENTS;
                    const t1 = a0 + (Math.PI - 2 * a0) * (q + 1) / CONE_SCOOP_SEGMENTS;
                    seg(...at(scoop_r * Math.cos(t0), SCOOP_V + scoop_r * Math.sin(t0)),
                        ...at(scoop_r * Math.cos(t1), SCOOP_V + scoop_r * Math.sin(t1)));
                }
            }
        }
    }
}

// A pen for PAINTING_DESIGNS on a canvas hw by hh half-size, drawing
// through seg(x0, y0, x1, y1).
function drawing_pen(hw, hh, seg) {
    const poly = (points, closed) => {
        for (let k = 0; k + 1 < points.length; k++) {
            seg(...points[k], ...points[k + 1]);
        }
        if (closed) {
            seg(...points[points.length - 1], ...points[0]);
        }
    };
    const ellipse = (x, y, rx, ry, n) => {
        const points = [];
        for (let k = 0; k < n; k++) {
            const a = 2 * Math.PI * k / n;
            points.push([x + rx * Math.cos(a), y + ry * Math.sin(a)]);
        }
        poly(points, true);
    };
    return {
        hw, hh, seg, poly, ellipse,
        circle: (x, y, r, n) => ellipse(x, y, r, r, n),
        curve: ([ax, ay], [cx, cy], [bx, by], n) => {
            const points = [];
            for (let k = 0; k <= n; k++) {
                const t = k / n, s = 1 - t;
                points.push([s * s * ax + 2 * s * t * cx + t * t * bx, s * s * ay + 2 * s * t * cy + t * t * by]);
            }
            poly(points, false);
        },
    };
}

// The paintings' line drawings, each a function of a pen drawing on a
// canvas centred on (0, 0), hw by hh half-size (world units, y up; ~1.43 by
// 1 on a standard wall): seg(x0, y0, x1, y1), poly(points, closed),
// circle(x, y, r, n), ellipse(x, y, rx, ry, n), curve(a, control, b, n) (a
// quadratic Bezier). The pen may mirror them left to right. Liminal, a little
// wrong: a maze's idea of art.
const PAINTING_DESIGNS = [
    // The hall: a corridor in one-point perspective, its seams receding to
    // a doorway in the end wall, and someone small standing in it.
    (pen) => {
        const { hw, hh } = pen;
        const vx = 0, vy = -0.05 * hh;
        const at = (x, y, s) => [vx + (x - vx) * s, vy + (y - vy) * s];
        const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]];
        const END = 0.2;
        for (const [x, y] of corners) {
            pen.seg(x, y, ...at(x, y, END));
        }
        for (const s of [0.62, 0.38, END]) {
            pen.poly(corners.map(([x, y]) => at(x, y, s)), true);
        }
        // The doorway in the end wall; the figure on its threshold, a head
        // and a body, no arms.
        const [dx0, dy0] = at(-0.25 * hw, -hh, END), [dx1, dy1] = at(0.25 * hw, 0.25 * hh, END);
        pen.poly([[dx0, dy0], [dx0, dy1], [dx1, dy1], [dx1, dy0]], false);
        const fx = (dx0 + dx1) / 2, fh = 0.6 * (dy1 - dy0);
        pen.circle(fx, dy0 + fh, 0.08 * fh, 8);
        pen.seg(fx, dy0 + 0.92 * fh, fx, dy0);
    },
    // The eye: a lidded eye staring straight out, its pupil a goat's slit,
    // lashes along its upper lid and three drips from its lower.
    (pen) => {
        const { hw, hh } = pen;
        const ex = 0.72 * hw, open = 0.62 * hh;
        const lid = (k, n) => pen.curve([-ex, 0], [0, k * open], [ex, 0], n);
        lid(1, 16);
        lid(-1, 16);
        const ix = 0, ir = 0.27 * hh;
        pen.circle(ix, 0, ir, 24);
        pen.curve([ix, 0.8 * ir], [ix + 0.22 * ir, 0], [ix, -0.8 * ir], 8);
        pen.curve([ix, 0.8 * ir], [ix - 0.22 * ir, 0], [ix, -0.8 * ir], 8);
        // Lashes square to the upper lid (the curve y = (1 - t^2) open / 2).
        for (let k = 1; k < 10; k++) {
            const t = -1 + 2 * k / 10, x = t * ex, y = (1 - t * t) * open / 2;
            const nx = t * open / ex, ny = 1, n = Math.hypot(nx, ny), len = 0.16 * hh;
            pen.seg(x, y, x + nx / n * len, y + ny / n * len);
        }
        for (const [t, len] of [[-0.3, 0.28], [0, 0.5], [0.3, 0.28]]) {
            const x = t * ex, y = -(1 - t * t) * open / 2;
            pen.seg(x, y, x, y - len * hh);
            pen.circle(x, y - len * hh - 0.035 * hh, 0.035 * hh, 6);
        }
    },
    // The sitter: a formal portrait in an inner border, head and shoulders,
    // its face a keyhole.
    (pen) => {
        const { hw, hh } = pen;
        const b = 0.1 * hh;
        pen.poly([[-hw + b, -hh + b], [hw - b, -hh + b], [hw - b, hh - b], [-hw + b, hh - b]], true);
        const hy = 0.17 * hh, rx = 0.38 * hh, ry = 0.53 * hh;
        pen.ellipse(0, hy, rx, ry, 24);
        const neck = 0.16 * hh, sy = -0.5 * hh;
        pen.seg(-neck, hy - 0.94 * ry, -neck, sy);
        pen.seg(neck, hy - 0.94 * ry, neck, sy);
        pen.curve([-0.75 * hw, -hh + b], [-0.7 * hw, sy + 0.1 * hh], [-neck, sy], 10);
        pen.curve([0.75 * hw, -hh + b], [0.7 * hw, sy + 0.1 * hh], [neck, sy], 10);
        const kr = 0.11 * hh, ky = hy + 0.08 * hh;
        pen.circle(0, ky, kr, 12);
        pen.poly([[-0.5 * kr, ky - 0.8 * kr], [-1.1 * kr, ky - 3.2 * kr], [1.1 * kr, ky - 3.2 * kr],
            [0.5 * kr, ky - 0.8 * kr]], false);
    },
    // Two moons: a grid plain to a horizon under two moons, and on it a lone
    // doorway, nothing behind it, its shadow long.
    (pen) => {
        const { hw, hh } = pen;
        const hy = -0.2 * hh;
        pen.seg(-hw, hy, hw, hy);
        // Rays from the vanishing point to the bottom edge, cut at the sides.
        for (let k = -4; k <= 4; k++) {
            const x = k * hw / 2, t = Math.min(1, hw / Math.abs(x || 1));
            pen.seg(0, hy, x * t, hy + (-hh - hy) * t);
        }
        for (let k = 1; k <= 3; k++) {
            const y = hy - (hh + hy) * Math.pow(k / 3, 2);
            pen.seg(-hw, y, hw, y);
        }
        pen.circle(-0.5 * hw, 0.42 * hh, 0.3 * hh, 24);
        pen.circle(0.62 * hw, 0.6 * hh, 0.09 * hh, 12);
        // The doorway, far off on the horizon against the sky, and its
        // shadow cast from the big moon, laid on the ground towards the
        // viewer.
        const dx = 0.3 * hw, dy = hy, dw = 0.08 * hw, dh = 0.4 * hh;
        const sx = 0.3 * hw, sy = -0.16 * hh;
        pen.poly([[dx - dw, dy], [dx - dw, dy + dh], [dx + dw, dy + dh], [dx + dw, dy]], false);
        pen.poly([[dx - dw, dy], [dx - dw + sx, dy + sy], [dx + dw + sx, dy + sy], [dx + dw, dy]], false);
    },
    // Ascent: a staircase climbing out of the corner and stopping in mid-air,
    // a bare bulb hung over its last step, and past it a door, floating.
    (pen) => {
        const { hw, hh } = pen;
        const steps = 7, x0 = -0.9 * hw, y0 = -hh, run = 0.2 * hw, rise = 0.17 * hh;
        const zig = [[x0, y0]];
        for (let k = 0; k < steps; k++) {
            zig.push([x0 + k * run, y0 + (k + 1) * rise], [x0 + (k + 1) * run, y0 + (k + 1) * rise]);
        }
        const [tx, ty] = zig[zig.length - 1];
        zig.push([tx, ty - 0.12 * hh], [x0 + 1.2 * run, y0]);
        pen.poly(zig, false);
        const bx = tx - 0.5 * run;
        pen.seg(bx, hh, bx, ty + 0.55 * hh);
        pen.circle(bx, ty + 0.5 * hh, 0.05 * hh, 10);
        const fx = tx + 0.22 * hw, fy = ty + 0.12 * hh, fw = 0.13 * hw, fh = 0.5 * hh;
        pen.poly([[fx, fy], [fx, fy + fh], [fx + fw, fy + fh], [fx + fw, fy]], true);
        pen.poly([[fx, fy], [fx + 0.6 * fw, fy + 0.06 * fh], [fx + 0.6 * fw, fy + 0.94 * fh], [fx, fy + fh]], false);
    },
];

// The two potted bonsai, origin on the floor under the pot's middle, about
// 4.5 world units tall (taller than a standard wall): 0, a topiary, an upward
// cone on a round bottom (one blob) on a stick; 1, a trunk with branches up to
// three spherical puffs at different heights. Both in the same straight-sided
// square pot. As non-indexed triangles with flat normals (pos, nrm), each
// vertex's part (part: 0 the pot, then 1.. a trunk, branch or blob each; see
// the plants' outline), and the pot's crease edges (edges, segment
// endpoints). Foliage is about as fine as the ice cream cone (~16 facets
// round), so its outline follows a round silhouette rather than a
// polyhedron's.
function bonsai_templates() {
    let pos = [], nrm = [], part = [];
    const face = new THREE.Vector3(), ab = new THREE.Vector3(), ac = new THREE.Vector3();
    const middle = new THREE.Vector3(), va = new THREE.Vector3(), vb = new THREE.Vector3(),
        vc = new THREE.Vector3();
    // Posed geometry's triangles as part k, each with its flat normal
    // (outwards: flipped, and the triangle rewound to face it, if most point
    // towards the part's middle), skipping degenerate ones (at lathe poles).
    const add = (geom, k) => {
        const p = (geom.index ? geom.toNonIndexed() : geom).getAttribute('position');
        geom.computeBoundingBox();
        geom.boundingBox.getCenter(middle);
        const normals = [];
        let outwards = 0;
        for (let t = 0; t < p.count; t += 3) {
            va.fromBufferAttribute(p, t); vb.fromBufferAttribute(p, t + 1); vc.fromBufferAttribute(p, t + 2);
            face.crossVectors(ab.subVectors(vb, va), ac.subVectors(vc, va));
            const n = face.length() < 1e-8 ? null : face.normalize().clone();
            normals.push(n);
            outwards += n === null ? 0 : Math.sign(n.dot(va.sub(middle)));
        }
        for (let t = 0; t < p.count; t += 3) {
            const n = normals[t / 3];
            if (n === null) {
                continue;
            }
            if (outwards < 0) {
                n.negate();
            }
            for (const q of outwards < 0 ? [t, t + 2, t + 1] : [t, t + 1, t + 2]) {
                pos.push(p.getX(q), p.getY(q), p.getZ(q));
                nrm.push(n.x, n.y, n.z);
                part.push(k);
            }
        }
    };
    // The pot: a four-sided cylinder turned square to the grid, its walls
    // vertical (1.1 across), without the bottom (on the carpet, never seen).
    const POT_H = 1.0;
    const pot_geom = () => {
        const pot = new THREE.CylinderGeometry(POT_HALF * Math.SQRT2, POT_HALF * Math.SQRT2, POT_H, 4,
            1, false).rotateY(Math.PI / 4).translate(0, POT_H / 2, 0).toNonIndexed();
        const all = pot.getAttribute('position').array, kept = [];
        for (let k = 0; k < all.length; k += 9) {
            // The bottom cap: all three corners on the floor.
            if (all[k + 1] > 1e-6 || all[k + 4] > 1e-6 || all[k + 7] > 1e-6) {
                kept.push(...all.slice(k, k + 9));
            }
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(kept, 3));
        return g;
    };
    // A cylinder from a to b (radius r0 to r1), open-ended, for trunks and
    // branches (their ends inside the pot or a blob).
    const limb = (a, b, r0, r1) => {
        const d = new THREE.Vector3().subVectors(b, a);
        const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.clone().normalize());
        const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
        return new THREE.CylinderGeometry(r1, r0, d.length(), 8, 1, true)
            .applyQuaternion(quat).translate(mid.x, mid.y, mid.z);
    };
    const v = (x, y, z) => new THREE.Vector3(x, y, z);
    const template = (parts) => {
        pos = []; nrm = []; part = [];
        const pot = pot_geom();
        add(pot, 0);
        parts.forEach((g, k) => add(g, k + 1));
        return {
            pos: new Float32Array(pos),
            nrm: new Float32Array(nrm),
            part: new Uint8Array(part),
            edges: new THREE.EdgesGeometry(pot, BONSAI_EDGE_ANGLE).getAttribute('position').array,
        };
    };
    // The topiary's blob, turned about the vertical: a quarter circle (radius
    // R, centre at y c) from its bottom pole out to its equator, then
    // straight up to the cone's tip.
    const R = 0.95, c = 2.6;
    const profile = [];
    for (let k = 0; k <= 6; k++) {
        const a = -Math.PI / 2 + k * Math.PI / 12;
        profile.push(new THREE.Vector2(R * Math.cos(a), c + R * Math.sin(a)));
    }
    profile.push(new THREE.Vector2(0, c + 2 * R));
    const topiary = template([
        limb(v(0, POT_H, 0), v(0, 2.5, 0), 0.1, 0.08),
        new THREE.LatheGeometry(profile, 16),
    ]);
    const puffs = [[v(0, 4.0, 0.1), 0.85], [v(0.95, 3.05, -0.2), 0.62], [v(-0.85, 2.35, 0.3), 0.55]];
    const tree = template([
        limb(v(0, POT_H, 0), v(0.05, 3.7, 0.1), 0.2, 0.12),
        limb(v(0.04, 2.8, 0.05), puffs[1][0], 0.08, 0.06),
        limb(v(0.02, 2.1, 0.05), puffs[2][0], 0.08, 0.06),
        ...puffs.map(([p, r]) => new THREE.SphereGeometry(r, 16, 12).translate(p.x, p.y, p.z)),
    ]);
    return [topiary, tree];
}

export class MazeLevel extends THREE.Group {
    // levels: MazeLevels. cell: grid pitch; thickness: the walls'; height:
    // the standard wall height, which a level's own is a multiple of (world
    // units). half: cells drawn either side of the centre cell.
    // outline_layer: a layer of its own for its plants' outline (see
    // draw_outline).
    constructor(levels, { cell, thickness, height, half, outline_layer }) {
        super();
        this.levels = levels;
        this.level = 0;
        this.walls = null;          // the walls' mesh, once the shaders load
        this.casting = true;        // whether its walls and stairs cast shadows
        this.cell = cell;
        this.thickness = thickness;
        this.base_height = height;
        this.height = height;       // this level's walls (set_level)
        this.half = half;
        this.color = new THREE.Color(levels.color(0));

        // The footprint grid: cells lo..hi, with the corners either side of
        // each, alternating corner (even index) and cell (odd) spans, so
        // `spans` spans per side and their spans + 1 boundaries' coordinates.
        this.lo = -half - 1;
        this.hi = half;
        this.spans = 2 * (this.hi - this.lo + 1) + 1;
        const m = this.spans;
        this.edges_at = new Float32Array(m + 1);
        this.solid = new Uint8Array(m * m);
        this.window_kind = new Uint8Array(m * m);      // per wall span: 0, 1 rect, 2 round, 3 arch
        // The wall grid: each cell's walls, archways and windows (see
        // EAST_WALL), for the cells around the grid (one more each way, for
        // the outermost posts), as of the last build (level wall_level,
        // centred on wall_ci, wall_cj; null: none yet). A step of a cell or
        // two shifts it into the spare and looks up only the new cells.
        this.wall_side = this.hi - this.lo + 3;
        const w2 = this.wall_side * this.wall_side;
        this.wall_bits = new Uint8Array(w2);
        this.wall_bits_spare = new Uint8Array(w2);
        this.wall_level = null;
        this.wall_ci = 0;
        this.wall_cj = 0;
        // Per room ("level,i,j"): its carpet's pattern lines (see
        // carpet_lines), which never change.
        this.carpet_cache = new Map();
        // Scratch points for emit()'s hot paths, so it allocates none per
        // face or line.
        this.scratch = Array.from({ length: 4 }, () => [0, 0, 0]);

        this.uniforms = {
            opacity_all: { value: 1 },
            // Where this group's origin is in the maze (world units), so
            // noise patterns stay fixed to the maze as the window moves.
            maze_origin: { value: new THREE.Vector2() },
            // The holes down to staircases, cut out of the floor: (x0, z0, x1, z1)
            // each, the first hole_count of them.
            holes: { value: Array.from({ length: MAX_HOLES }, () => new THREE.Vector4()) },
            hole_count: { value: 0 },
        };

        // Window panels: each kind's wall face (u along the wall, v up) cut
        // round its hole, triangulated, and the hole's outline.
        // They depend on the wall height, so are made per height.
        this.shapes_by_height = new Map();
        this.window_shapes = this.shapes_for(this.height);

        // Worst cases: every span's top, every boundary a side face (a window
        // panel at most a few dozen triangles more), edges along every
        // boundary top and bottom, verticals at every crossing, and window
        // outlines.
        const boundaries = 2 * m * (m + 1);
        // The bonsai's templates (see bonsai_templates), and the most room
        // either takes in the edges.
        this.bonsai = bonsai_templates();
        const bonsai_lines = Math.max(...this.bonsai.map((b) => b.edges.length / 6));
        // A window adds its two faces' cut-round panels and its lining.
        const panel_tris = 2 * this.window_shapes[2].tris.length + 2 * WINDOW_ROUND_SEGMENTS;
        const max_tris = 2 * (m * m + boundaries) + panel_tris * MAX_WINDOWS + 4 * MAX_HOLES;
        this.fill_geom = new THREE.BufferGeometry();
        for (const name of ['position', 'normal']) {
            const attr = new THREE.BufferAttribute(new Float32Array(max_tris * 9), 3);
            attr.setUsage(THREE.DynamicDrawUsage);
            this.fill_geom.setAttribute(name, attr);
        }
        // The most lines a painting takes: a smiley's, or a drawing's and
        // its frame (counted on a canvas the size of a standard wall's).
        const span = this.cell - this.thickness;
        this.painting_lines = Math.max(SMILEY_LINES, ...PAINTING_DESIGNS.map((design) => {
            let n = 4;
            design(drawing_pen(span * WINDOW_SCALE / 2, this.base_height * WINDOW_SCALE / 2, () => n++));
            return n;
        }));
        const max_lines = 2 * boundaries + (m + 1) * (m + 1) + 2 * WINDOW_ROUND_SEGMENTS * MAX_WINDOWS +
            4 * MAX_CARPETS + 2 * MAX_HOLES + MAX_PATTERN_LINES + this.painting_lines * MAX_PAINTINGS +
            bonsai_lines * MAX_PLANTS;
        this.line_geom = new THREE.BufferGeometry();
        for (const name of ['position', 'line_color']) {
            const attr = new THREE.BufferAttribute(new Float32Array(max_lines * 6), 3);
            attr.setUsage(THREE.DynamicDrawUsage);
            this.line_geom.setAttribute(name, attr);
        }
        // The bonsai's fill, apart from the walls' for their outline (see
        // plant_outline): plant_part is (id, outlined) per vertex, id 1.. a
        // part of a plant in the window (pot, trunk, branch, blob), unique
        // among them; outlined 0 for pots (edged instead).
        const max_plant_tris = Math.max(...this.bonsai.map((b) => b.pos.length / 9)) * MAX_PLANTS;
        this.plant_geom = new THREE.BufferGeometry();
        for (const [name, size] of [['position', 3], ['normal', 3], ['plant_part', 2]]) {
            const attr = new THREE.BufferAttribute(new Float32Array(max_plant_tris * 3 * size), size);
            attr.setUsage(THREE.DynamicDrawUsage);
            this.plant_geom.setAttribute(name, attr);
        }
        this.carpet_geom = new THREE.BufferGeometry();
        // carpet_info: (u, v) world units from the carpet's corner, pattern.
        for (const name of ['position', 'normal', 'color', 'carpet_info']) {
            const attr = new THREE.BufferAttribute(new Float32Array(MAX_CARPETS * 18), 3);
            attr.setUsage(THREE.DynamicDrawUsage);
            this.carpet_geom.setAttribute(name, attr);
        }

        // Paintings: a quad or a disc (a fan of PAINTING_SEGMENTS) each;
        // painting_info: (u, v) world units on the wall, and its noise's seed
        // (0..1 a smiley's, 2..3 a rectangle's).
        this.painting_geom = new THREE.BufferGeometry();
        for (const name of ['position', 'normal', 'painting_info']) {
            const attr = new THREE.BufferAttribute(new Float32Array(MAX_PAINTINGS * PAINTING_SEGMENTS * 9), 3);
            attr.setUsage(THREE.DynamicDrawUsage);
            this.painting_geom.setAttribute(name, attr);
        }
        // Bonsai in the window, as [x, z, kind, turn (rad), scale], written
        // into the walls' fill and the edges by emit().
        this.plants = [];

        // Edges: blended, per-vertex colour (walls in the level's colour,
        // carpets in theirs), in front of the fills (which are pushed back).
        const line_mat = new THREE.ShaderMaterial({
            uniforms: this.uniforms,
            vertexShader: [
                'attribute vec3 line_color;',
                'varying vec3 v_color;',
                'varying vec2 v_xz;',
                'void main() {',
                '    v_xz = position.xz;',
                '    v_color = line_color;',
                '    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
                '}',
            ].join('\n'),
            fragmentShader: [
                LEVEL_PARS,
                'varying vec3 v_color;',
                'void main() {',
                '    gl_FragColor = vec4(v_color, opacity_all);',
                '    #include <colorspace_fragment>',
                '}',
            ].join('\n'),
            transparent: true,
            depthWrite: false,
        });
        const lines = new THREE.LineSegments(this.line_geom, line_mat);
        lines.frustumCulled = false;
        this.add(lines);

        // The bonsai's outline: 1 px in the level's colour round each trunk,
        // branch and blob (each round its own silhouette, over whatever part
        // is behind it), at its depth, from a mask of their parts' ids (see
        // SilhouetteOutline's ids), as the cones' and head's are; on
        // outline_layer, fading with the level.
        this.plant_outline = new SilhouetteOutline({
            layer: outline_layer, color: this.color, depth: true, fade: true, ids: true,
            mask_material: new THREE.ShaderMaterial({
                uniforms: this.uniforms,
                vertexShader: [
                    'attribute vec2 plant_part;',
                    'varying vec2 v_part;',
                    'void main() {',
                    '    v_part = plant_part;',
                    '    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
                    '}',
                ].join('\n'),
                fragmentShader: [
                    'uniform float opacity_all;',
                    'varying vec2 v_part;',
                    'void main() {',
                    '    gl_FragColor = vec4(v_part.x / 255.0, v_part.y, opacity_all, 1.0);',
                    '}',
                ].join('\n'),
            }),
        });

        // Staircases: a unit flight per length (steps as tall as the walls
        // are thick, so twice as many on a two-cell flight), posed and
        // stretched per staircase; and the ones in the window, per length,
        // as Matrix4s.
        this.stairs = new Map();
        this.stair_lists = new Map();
        for (const k of STAIR_LENGTHS) {
            const steps = Math.round(k * height / thickness);
            const props = new InstancedProps(this.flight_geometry(steps),
                { color: this.color, max: MAX_STAIRS, shadows: true });
            this.stairs.set(k, props);
            this.stair_lists.set(k, []);
            this.add(props);
        }
        this.matrix_pool = [];
        this.dummy = new THREE.Object3D();
        this.dummy.rotation.order = 'YXZ';

        // The fills: walls, carpets and floor, lit and shaded through the
        // house dither, dissolving through it with the level's opacity.
        // Added once the shader chunks load.
        this.wall_mat = null;
        this.floor_mat = null;
        Promise.all([load_dither(),
            new ResourceLoader(['glsl/chunks/simplex2d.glsl']).load(),
        ]).then(([dither, [simplex2d]]) => {
            // A lit, dithered fill. extra_frag runs first in the fragment
            // shader (with the opacity and noise available); polygon_offset
            // pushes it back so edges on it draw.
            const fill_material = (params, polygon_offset, extra_frag) => {
                const mat = new THREE.MeshLambertMaterial({
                    ...params,
                    polygonOffset: true,
                    polygonOffsetFactor: polygon_offset,
                    polygonOffsetUnits: polygon_offset,
                });
                mat.onBeforeCompile = (shader) => {
                    Object.assign(shader.uniforms, this.uniforms);
                    dither_shader(shader, dither, simplex2d + '\n' + LEVEL_PARS +
                        '\nuniform vec2 maze_origin;\nuniform vec4 holes[' + MAX_HOLES + '];' +
                        '\nuniform int hole_count;');
                    shader.vertexShader = shader.vertexShader.replace(
                        '#include <common>',
                        'varying vec2 v_xz;\n#include <common>'
                    ).replace(
                        '#include <begin_vertex>',
                        // In this group's frame: its meshes are untransformed.
                        '#include <begin_vertex>\nv_xz = position.xz;'
                    );
                    shader.fragmentShader = shader.fragmentShader.replace(
                        '#include <clipping_planes_fragment>',
                        '#include <clipping_planes_fragment>\n' + extra_frag
                    );
                };
                // three caches compiled programs by onBeforeCompile's source,
                // which is the same for every material made here: key them by
                // their own fragment code too, or they'd share one program.
                mat.customProgramCacheKey = () => extra_frag;
                return mat;
            };
            const fade = 'if (dither_cull(opacity_all)) discard;';
            this.wall_mat = fill_material({ color: this.color }, 1, fade);
            this.walls = new THREE.Mesh(this.fill_geom, this.wall_mat);
            this.walls.frustumCulled = false;
            this.walls.castShadow = this.casting;
            this.walls.receiveShadow = true;
            this.add(this.walls);
            this.plant_mesh = new THREE.Mesh(this.plant_geom, this.wall_mat);
            this.plant_mesh.frustumCulled = false;
            this.plant_mesh.castShadow = this.casting;
            this.plant_mesh.receiveShadow = true;
            this.plant_mesh.layers.enable(outline_layer);
            this.add(this.plant_mesh);

            // Carpets: per-vertex hue and pattern (see CARPET_PATTERNS),
            // darkened by noise in maze coordinates.
            const carpet_mat = fill_material({ vertexColors: true }, 1, fade);
            const carpet_frag = carpet_mat.onBeforeCompile;
            const f = (x) => x.toFixed(3);
            carpet_mat.onBeforeCompile = (shader) => {
                carpet_frag(shader);
                shader.vertexShader = shader.vertexShader.replace(
                    '#include <common>',
                    'attribute vec3 carpet_info;\nvarying vec3 v_carpet;\n#include <common>'
                ).replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\nv_carpet = carpet_info;'
                );
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <common>',
                    [
                        '#include <common>',
                        'varying vec3 v_carpet;',
                    ].join('\n')
                ).replace(
                    '#include <color_fragment>',
                    [
                        '#include <color_fragment>',
                        'float pattern = v_carpet.z;',
                        'if (pattern > 1.5) {',
                        // Lines (drawn as edges): a dark ground.
                        `    diffuseColor.rgb *= ${f(PATTERN_GROUND)};`,
                        '} else if (pattern > 0.5) {',
                        // Checkerboard, the level's colour and black.
                        `    vec2 t = floor(v_carpet.xy / ${f(CHECKER_TILE)});`,
                        '    diffuseColor.rgb *= mod(t.x + t.y, 2.0);',
                        '}',
                        `diffuseColor.rgb *= mix(${f(CARPET_DARK)}, 1.0, ` +
                        `0.5 + 0.5 * snoise((v_xz + maze_origin) / ${f(CARPET_NOISE_SIZE)}));`,
                    ].join('\n')
                );
            };
            carpet_mat.customProgramCacheKey = () => 'carpet' + fade;
            const carpets = new THREE.Mesh(this.carpet_geom, carpet_mat);
            carpets.frustumCulled = false;
            carpets.receiveShadow = true;
            this.add(carpets);

            // Paintings: noise in the level's colour, strong on a rectangle,
            // darker and subtle on a smiley (see PAINTING_VALUE).
            const painting_mat = this.painting_mat = fill_material({ color: this.color }, 1, fade);
            const painting_frag = painting_mat.onBeforeCompile;
            painting_mat.onBeforeCompile = (shader) => {
                painting_frag(shader);
                shader.vertexShader = shader.vertexShader.replace(
                    '#include <common>',
                    'attribute vec3 painting_info;\nvarying vec3 v_paint;\n#include <common>'
                ).replace(
                    '#include <begin_vertex>',
                    '#include <begin_vertex>\nv_paint = painting_info;'
                );
                shader.fragmentShader = shader.fragmentShader.replace(
                    '#include <common>',
                    '#include <common>\nvarying vec3 v_paint;'
                ).replace(
                    '#include <color_fragment>',
                    '#include <color_fragment>\n' +
                    'if (v_paint.z > 1.5) {\n' +
                    `    diffuseColor.rgb *= mix(${f(RECT_DARK)}, 1.0, ` +
                    `0.5 + 0.5 * snoise(v_paint.xy / ${f(RECT_NOISE)} + v_paint.z * 97.0));\n` +
                    '} else {\n' +
                    `    diffuseColor.rgb *= ${f(PAINTING_VALUE)} * mix(${f(PAINTING_NOISE_LO)}, 1.0, ` +
                    `0.5 + 0.5 * snoise(v_paint.xy / ${f(PAINTING_NOISE)} + v_paint.z * 97.0));\n` +
                    '}'
                );
            };
            painting_mat.customProgramCacheKey = () => 'painting' + fade;
            const paintings = new THREE.Mesh(this.painting_geom, painting_mat);
            paintings.frustumCulled = false;
            paintings.receiveShadow = true;
            this.add(paintings);

            // The floor: opacity from noise, faded with the level.
            // Pushed back past the walls' bottom edges.
            this.floor_mat = fill_material({ color: this.color }, 2,
                'for (int k = 0; k < ' + MAX_HOLES + '; k++) {\n' +
                '    if (k >= hole_count) break;\n' +
                '    vec4 hole = holes[k];\n' +
                '    if (v_xz.x > hole.x && v_xz.x < hole.z && v_xz.y > hole.y && v_xz.y < hole.w) discard;\n' +
                '}\n' +
                'float floor_alpha = mix(' + FLOOR_MIN.toFixed(2) + ', ' + FLOOR_MAX.toFixed(2) +
                ', smoothstep(' + FLOOR_NOISE_LO.toFixed(2) + ', ' + FLOOR_NOISE_HI.toFixed(2) +
                ', snoise((v_xz + maze_origin) / ' + FLOOR_NOISE_SIZE.toFixed(1) + ')))' +
                ' * opacity_all;\n' +
                'if (dither_cull(floor_alpha)) discard;');
            const floor_geom = new THREE.PlaneGeometry(FLOOR_SIZE, FLOOR_SIZE).rotateX(-Math.PI / 2);
            const floor = new THREE.Mesh(floor_geom, this.floor_mat);
            floor.receiveShadow = true;
            this.add(floor);
        });
    }

    // Show level L: its colour, on everything (the walls are rebuilt by
    // build()). The fills' materials hold copies of the colour.
    set_level(level) {
        this.level = level;
        this.color.set(this.levels.color(level));
        for (const props of this.stairs.values()) {
            props.set_color(this.color);
        }
        const params = this.levels.params(level);
        this.height = this.base_height * params.height;
        this.window_shapes = this.shapes_for(this.height);
        for (const mat of [this.wall_mat, this.floor_mat, this.painting_mat]) {
            mat?.color.copy(this.color);
        }
    }

    // Draw its plants' outline (see plant_outline) over the scene just
    // drawn (scene, from camera) into the current target.
    draw_outline(renderer, scene, camera) {
        if (this.visible && this.plants.length) {
            this.plant_outline.draw(renderer, scene, camera);
        }
    }

    // Fade the whole level, 0..1.
    set_opacity(opacity) {
        this.uniforms.opacity_all.value = opacity;
        this.visible = opacity > 0;
        this.casting = opacity > 0.5;
        if (this.walls) {
            this.walls.castShadow = this.casting;
            this.plant_mesh.castShadow = this.casting;
        }
        for (const props of this.stairs.values()) {
            props.cast_shadows(this.casting);
        }
    }

    // Per frame: fade the stairs with the level (only: they stand solid, as
    // the walls do, however far off).
    update() {
        const alpha = this.uniforms.opacity_all.value;
        for (const [k, props] of this.stairs) {
            props.begin();
            for (const matrix of this.stair_lists.get(k)) {
                props.add_instance(matrix, alpha);
            }
            props.end();
        }
    }

    // The window panels for walls `height` tall: [none, rect, round, arch].
    shapes_for(height) {
        let shapes = this.shapes_by_height.get(height);
        if (shapes === undefined) {
            const keep = this.height;
            this.height = height;
            shapes = [null, this.window_shape(1), this.window_shape(2), this.arch_shape()];
            this.height = keep;
            this.shapes_by_height.set(height, shapes);
        }
        return shapes;
    }

    // A window panel for kind (1 rect, 2 round): { points, tris, hole }, in
    // (u, v) over the wall face (u 0..length along it, v 0..height).
    window_shape(kind) {
        const len = this.cell - this.thickness, h = this.height;
        const cu = len / 2, cv = h / 2;
        let hole;
        if (kind == 1) {
            const hw = len * WINDOW_SCALE / 2, hh = h * WINDOW_SCALE / 2;
            hole = [[cu - hw, cv - hh], [cu + hw, cv - hh], [cu + hw, cv + hh], [cu - hw, cv + hh]];
        } else {
            const r = h * WINDOW_SCALE / 2;
            hole = [];
            for (let k = 0; k < WINDOW_ROUND_SEGMENTS; k++) {
                const a = 2 * Math.PI * k / WINDOW_ROUND_SEGMENTS;
                hole.push([cu + r * Math.cos(a), cv + r * Math.sin(a)]);
            }
        }
        const outer = [[0, 0], [len, 0], [len, h], [0, h]];
        const v2 = (p) => new THREE.Vector2(p[0], p[1]);
        const tris = THREE.ShapeUtils.triangulateShape(outer.map(v2), [hole.map(v2)]);
        // The lining faces in towards the middle.
        return { points: outer.concat(hole), tris, hole, closed: true, inward: () => [cu, cv] };
    }

    // An archway's panel: the wall face (as window_shape) with an opening cut
    // from the floor, ARCH_MARGIN in from each side, topped by a semicircle
    // whose crown is ARCH_MARGIN below the wall's top. Its outline runs up one
    // side, over the arch and down the other, open along the floor.
    arch_shape() {
        const len = this.cell - this.thickness, h = this.height, m = ARCH_MARGIN;
        const r = len / 2 - m, cu = len / 2, spring = h - m - r;
        const path = [[m, 0], [m, spring]];
        for (let k = 1; k < ARCH_SEGMENTS; k++) {
            const a = Math.PI - Math.PI * k / ARCH_SEGMENTS;
            path.push([cu + r * Math.cos(a), spring + r * Math.sin(a)]);
        }
        path.push([len - m, spring], [len - m, 0]);
        const contour = [[0, 0]].concat(path, [[len, 0], [len, h], [0, h]]);
        const v2 = (p) => new THREE.Vector2(p[0], p[1]);
        const tris = THREE.ShapeUtils.triangulateShape(contour.map(v2), []);
        // The lining faces in: across the opening on its straight sides,
        // towards the arch's centre round its curve.
        return {
            points: contour, tris, hole: path, closed: false,
            inward: (v) => [cu, Math.min(v, spring)],
            jambs: [[0, m], [len - m, len]],
        };
    }

    // A unit flight of `steps` stairs: x across -0.5..0.5, z along 0..1,
    // solid beneath, the top step at y = 1 ending at z = 1 (its side profile
    // extruded across x).
    flight_geometry(steps) {
        const shape = new THREE.Shape();
        shape.moveTo(0, 0);
        shape.lineTo(1, 0);
        shape.lineTo(1, 1);
        for (let k = steps; k >= 1; k--) {
            shape.lineTo((k - 1) / steps, k / steps);
            if (k > 1) {
                shape.lineTo((k - 1) / steps, (k - 1) / steps);
            }
        }
        shape.lineTo(0, 0);
        // The shape's x (along) becomes z; the extrusion becomes x.
        const geom = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false });
        geom.translate(0, 0, -0.5);
        geom.rotateY(-Math.PI / 2);
        return geom;
    }

    // A free Matrix4 from the pool (reused build to build).
    pooled_matrix(k) {
        while (this.matrix_pool.length <= k) {
            this.matrix_pool.push(new THREE.Matrix4());
        }
        return this.matrix_pool[k];
    }

    // Lay out the window around cell (ci, cj) of the current level, in
    // coordinates relative to it.
    build(ci, cj) {
        const { cell, thickness: t, lo, hi, spans: m, wall_side: w, levels, level } = this;
        const maze = levels.maze(level);
        this.uniforms.maze_origin.value.set(ci * cell, cj * cell);

        // The wall grid for the cells lo - 1 .. hi + 1 each way (an
        // archway's doorway counts as a wall span, cut by its arch): what
        // the last build of this level already looked up, shifted by the
        // step since, and the rest looked up.
        const di = ci - this.wall_ci, dj = cj - this.wall_cj;
        const reuse = this.wall_level === level;
        const prev = this.wall_bits, bits = this.wall_bits_spare;
        for (let b = 0; b < w; b++) {
            for (let a = 0; a < w; a++) {
                const pa = a + di, pb = b + dj;
                bits[a + b * w] = reuse && pa >= 0 && pa < w && pb >= 0 && pb < w ? prev[pa + pb * w] :
                    this.wall_cell(maze, ci + lo - 1 + a, cj + lo - 1 + b);
            }
        }
        this.wall_bits = bits;
        this.wall_bits_spare = prev;
        this.wall_level = level;
        this.wall_ci = ci;
        this.wall_cj = cj;
        // Relative cell (i, j)'s wall grid entry, 0 outside the grid.
        const at = (i, j) => {
            const a = i - lo + 1, b = j - lo + 1;
            return a >= 0 && a < w && b >= 0 && b < w ? bits[a + b * w] : 0;
        };

        // Span s: even = the corner after cell lo - 1 + s / 2, odd = cell
        // lo + (s - 1) / 2. Boundaries alternate a post's width and a wall's
        // span, starting at the first corner post's near side.
        let x = (lo - 0.5) * cell - t / 2;
        for (let s = 0; s <= m; s++) {
            this.edges_at[s] = x;
            x += s % 2 == 0 ? t : cell - t;
        }
        let windows = 0;
        for (let sz = 0; sz < m; sz++) {
            for (let sx = 0; sx < m; sx++) {
                let solid = 0, kind = 0;
                const corner_x = lo - 1 + sx / 2, corner_z = lo - 1 + sz / 2;
                const cell_x = lo + (sx - 1) / 2, cell_z = lo + (sz - 1) / 2;
                if (sx % 2 == 0 && sz % 2 == 0) {
                    // A post, wherever any wall meets its corner (an
                    // archway always has walls running on from both sides).
                    solid = (at(corner_x, corner_z) & (EAST_WALL | NORTH_WALL)) ||
                        (at(corner_x, corner_z + 1) & EAST_WALL) ||
                        (at(corner_x + 1, corner_z) & NORTH_WALL) ? 1 : 0;
                } else if (sx % 2 == 0) {
                    const c = at(corner_x, cell_z);
                    if (c & EAST_ARCH) {
                        solid = 1;
                        kind = 3;
                    } else {
                        solid = c & EAST_WALL ? 1 : 0;
                        kind = solid ? (c >> EAST_WINDOW_SHIFT) & 3 : 0;
                    }
                } else if (sz % 2 == 0) {
                    const c = at(cell_x, corner_z);
                    if (c & NORTH_ARCH) {
                        solid = 1;
                        kind = 3;
                    } else {
                        solid = c & NORTH_WALL ? 1 : 0;
                        kind = solid ? (c >> NORTH_WINDOW_SHIFT) & 3 : 0;
                    }
                }
                if (kind && ++windows > MAX_WINDOWS) {
                    // Out of room: a window just stays wall; an archway's
                    // doorway stays open.
                    solid = kind == 3 ? 0 : solid;
                    kind = 0;
                }
                this.solid[sx + sz * m] = solid;
                this.window_kind[sx + sz * m] = kind;
            }
        }

        // Staircases up from this level (rising its wall height) and down
        // from it (sunk the lower level's), both a flight as many cells long
        // as the height they climb is standard heights.
        for (const list of this.stair_lists.values()) {
            list.length = 0;
        }
        this.holes = [];            // [i, j, uphill, k] per flight down, for emit()
        let n = 0;
        for (const [low_level, below] of [[level, false], [level - 1, true]]) {
            for (const st of levels.stairs_in(low_level, ci + lo, cj + lo, ci + hi, cj + hi)) {
                const [i, j] = [st.cells[0][0] - ci, st.cells[0][1] - cj];
                const list = this.stair_lists.get(st.k);
                if (i < lo || i > hi || j < lo || j > hi || list.length >= MAX_STAIRS) {
                    continue;
                }
                const rise = st.k * this.base_height;
                if (below) {
                    if (this.holes.length >= MAX_HOLES) {
                        continue;
                    }
                    this.holes.push([i, j, st.dir, st.k]);
                }
                n = this.add_stairs(n, st, i, j, below ? -rise : 0, rise);
            }
        }
        // The holes' openings, between the walls round them, for the floor.
        const half_in = (cell - t) / 2;
        this.holes.forEach(([i, j, [di, dj], k], h) => {
            const far_i = i + di * (k - 1), far_j = j + dj * (k - 1);
            this.uniforms.holes.value[h].set(
                Math.min(i, far_i) * cell - half_in, Math.min(j, far_j) * cell - half_in,
                Math.max(i, far_i) * cell + half_in, Math.max(j, far_j) * cell + half_in);
        });
        this.uniforms.hole_count.value = this.holes.length;

        // Carpets in the rooms overlapping the window, and the plants in
        // them and in the wide halls.
        this.carpets = maze.rooms_in(ci + lo, cj + lo, ci + hi, cj + hi).slice(0, MAX_CARPETS);
        this.plants.length = 0;
        for (const plant of levels.plants_in(level, ci + lo, cj + lo, ci + hi, cj + hi)) {
            if (this.plants.length >= MAX_PLANTS) {
                break;
            }
            this.plants.push([(plant.i - ci) * cell, (plant.j - cj) * cell, plant.kind,
                plant.turn * Math.PI / 2, bonsai_scale(plant.size)]);
        }
        this.ci = ci;
        this.cj = cj;
        this.emit();
    }

    // Absolute cell (i, j)'s wall grid entry (see EAST_WALL) on the current
    // level (maze: its InfiniteMaze).
    wall_cell(maze, i, j) {
        const { levels, level } = this;
        let bits = 0;
        if (!maze.east_open(i, j)) {
            bits |= EAST_WALL | levels.window(level, i, j, 0) << EAST_WINDOW_SHIFT;
        }
        if (!maze.north_open(i, j)) {
            bits |= NORTH_WALL | levels.window(level, i, j, 1) << NORTH_WINDOW_SHIFT;
        }
        if (levels.arch(level, i, j, 0)) {
            bits |= EAST_ARCH;
        }
        if (levels.arch(level, i, j, 1)) {
            bits |= NORTH_ARCH;
        }
        return bits;
    }

    // The carpet in room ({ i, j, w, h }) of the current level, in absolute
    // world units: [x0, z0, x1, z1], inset from its walls.
    carpet_rect(room) {
        const { cell, thickness: t } = this;
        return [(room.i - 0.5) * cell + t / 2 + CARPET_INSET, (room.j - 0.5) * cell + t / 2 + CARPET_INSET,
            (room.i + room.w - 0.5) * cell - t / 2 - CARPET_INSET,
            (room.j + room.h - 0.5) * cell - t / 2 - CARPET_INSET];
    }

    // Room's carpet pattern (see CARPET_PATTERNS) and its lines, as
    // { pattern, segs }: segs holds (ax, az, bx, bz) per line, world units
    // from the carpet's (x0, z0) corner, leaving out those round the room's
    // bonsai's pot (see POT_CLEAR). Fixed per room, so made once and kept.
    carpet_lines(room) {
        const key = `${this.level},${room.i},${room.j}`;
        let entry = this.carpet_cache.get(key);
        if (entry !== undefined) {
            return entry;
        }
        const pattern = Math.floor(this.levels.maze(this.level).cell_random(room.i, room.j, 79) *
            CARPET_PATTERNS);
        const [x0, z0, x1, z1] = this.carpet_rect(room);
        const plant = this.levels.plant(this.level, room);
        const r = plant === null ? 0 : POT_HALF * bonsai_scale(plant.size) + POT_CLEAR;
        const px = plant === null ? 0 : plant.i * this.cell - x0;
        const pz = plant === null ? 0 : plant.j * this.cell - z0;
        const segs = [];
        carpet_pattern(pattern, 0, 0, x1 - x0, z1 - z0, (ax, az, bx, bz) => {
            if (plant !== null && Math.max(ax, bx) > px - r && Math.min(ax, bx) < px + r &&
                Math.max(az, bz) > pz - r && Math.min(az, bz) < pz + r) {
                return;
            }
            segs.push(ax, az, bx, bz);
        });
        entry = { pattern, segs: new Float32Array(segs) };
        if (this.carpet_cache.size >= MAX_CACHED_CARPETS) {
            this.carpet_cache.delete(this.carpet_cache.keys().next().value);
        }
        this.carpet_cache.set(key, entry);
        return entry;
    }

    // Pose staircase st, its first cell at relative (i, j), from height base
    // up `rise` along its uphill direction: from the wall line at its bottom
    // to the face of the wall past its last cell, and between the faces of
    // the walls either side.
    add_stairs(n, st, i, j, base, rise) {
        const cell = this.cell, t = this.thickness, [di, dj] = st.dir;
        const dummy = this.dummy;
        dummy.rotation.set(0, Math.atan2(di, dj), 0);
        dummy.scale.set(cell - t, rise, st.k * cell - t / 2);
        const x = i * cell, z = j * cell;
        dummy.position.set(x - di * cell / 2, base, z - dj * cell / 2);
        dummy.updateMatrix();
        this.stair_lists.get(st.k).push(this.pooled_matrix(n).copy(dummy.matrix));
        return n + 1;
    }

    // Write triangles t ([[u, v] x 3] on the plane `off`, point(u, v, plane)
    // placing wall coordinates) at float pc of the painting buffers, wound to
    // face (nx, 0, nz) as tri() does, with painting_info (u, v, info_z); the
    // next pc.
    paint_tris(point, off, nx, nz, info_z, pnrm, ppos, pinfo, pc, tris) {
        for (const t of tris) {
            const [a, b, c] = t.map(([u, v]) => point(u, v, off));
            const along = ((b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1])) * nx +
                ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * nz;
            for (const q of along >= 0 ? [0, 1, 2] : [0, 2, 1]) {
                const [u, v] = t[q];
                ppos.set(point(u, v, off), pc);
                pnrm[pc] = nx; pnrm[pc + 1] = 0; pnrm[pc + 2] = nz;
                pinfo[pc] = u; pinfo[pc + 1] = v; pinfo[pc + 2] = info_z;
                pc += 3;
            }
        }
        return pc;
    }

    // A painting's canvas (see RECT_NOISE) on a wall span len long, (u0, v0)
    // to (u1, v1) on it.
    canvas(len) {
        const bh = this.base_height, w = len * WINDOW_SCALE, ch = bh * WINDOW_SCALE;
        return [(len - w) / 2, (bh - ch) / 2, (len + w) / 2, (bh + ch) / 2];
    }

    // A rectangle of noise on a wall span len long, as smiley(); the next pc.
    rect_painting(point, len, off, nx, nz, seed, pnrm, ppos, pinfo, pc, line) {
        return this.framed(point, len, off, nx, nz, 2 + seed, pnrm, ppos, pinfo, pc, line);
    }

    // A canvas (see canvas()) filled with painting_info z info_z, framed; the
    // next pc.
    framed(point, len, off, nx, nz, info_z, pnrm, ppos, pinfo, pc, line) {
        const [u0, v0, u1, v1] = this.canvas(len);
        pc = this.paint_tris(point, off, nx, nz, info_z, pnrm, ppos, pinfo, pc,
            [[[u0, v0], [u0, v1], [u1, v1]], [[u0, v0], [u1, v1], [u1, v0]]]);
        const at = (u, v) => point(u, v, off);
        line(...at(u0, v0), ...at(u0, v1));
        line(...at(u0, v1), ...at(u1, v1));
        line(...at(u1, v1), ...at(u1, v0));
        line(...at(u1, v0), ...at(u0, v0));
        return pc;
    }

    // Line drawing `design` (see PAINTING_DESIGNS) on a dark canvas, as
    // smiley(), mirrored if seed >= 0.5; the next pc.
    line_painting(design, point, len, off, nx, nz, seed, pnrm, ppos, pinfo, pc, line) {
        pc = this.framed(point, len, off, nx, nz, seed, pnrm, ppos, pinfo, pc, line);
        const [u0, v0, u1, v1] = this.canvas(len);
        const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2, flip = seed < 0.5 ? 1 : -1;
        design(drawing_pen((u1 - u0) / 2, (v1 - v0) / 2, (x0, y0, x1, y1) =>
            line(...point(cu + flip * x0, cv + y0, off), ...point(cu + flip * x1, cv + y1, off))));
        return pc;
    }

    // A smiley (see PAINTING_MARGIN) on a wall span len long, on the plane
    // `off` (point(u, v, plane) places wall coordinates), facing (nx, 0, nz):
    // its disc's triangles written at float pc of the painting buffers (see
    // paint_tris), its lines through line(); the next pc.
    smiley(point, len, off, nx, nz, seed, pnrm, ppos, pinfo, pc, line) {
        const bh = this.base_height;
        const cu = len / 2, cv = bh / 2, r = Math.min(len, bh) / 2 - PAINTING_MARGIN;
        const at = (u, v) => point(u, v, off);
        const on = (u, v, rad, a) => [u + rad * Math.cos(a), v + rad * Math.sin(a)];
        const fan = [];
        for (let k = 0; k < PAINTING_SEGMENTS; k++) {
            const a0 = 2 * Math.PI * k / PAINTING_SEGMENTS, a1 = 2 * Math.PI * (k + 1) / PAINTING_SEGMENTS;
            fan.push([[cu, cv], on(cu, cv, r, a0), on(cu, cv, r, a1)]);
        }
        pc = this.paint_tris(point, off, nx, nz, seed, pnrm, ppos, pinfo, pc, fan);
        // An arc of radius rad round (u, v), angles a0..a1, in n segments.
        const arc = (u, v, rad, a0, a1, n) => {
            for (let k = 0; k < n; k++) {
                const p0 = on(u, v, rad, a0 + (a1 - a0) * k / n);
                const p1 = on(u, v, rad, a0 + (a1 - a0) * (k + 1) / n);
                line(...at(...p0), ...at(...p1));
            }
        };
        const re = SMILEY_EYE * r, rs = SMILEY_SMILE * r, half = SMILEY_EYE_SEGMENTS / 2;
        arc(cu, cv, r, 0, 2 * Math.PI, PAINTING_SEGMENTS);
        for (const side of [-1, 1]) {
            arc(cu + side * SMILEY_EYE_X * r, cv + SMILEY_EYE_Y * r, re, 0, 2 * Math.PI, SMILEY_EYE_SEGMENTS);
        }
        // The smile: the eye's circle swept along the lower half of the
        // circle rs round the centre: its outer and inner edges, and the
        // round ends (the upper halves of eye circles at the path's ends).
        arc(cu, cv, rs + re, Math.PI, 2 * Math.PI, PAINTING_SEGMENTS / 2);
        arc(cu, cv, rs - re, Math.PI, 2 * Math.PI, PAINTING_SEGMENTS / 2);
        for (const side of [-1, 1]) {
            arc(cu + side * rs, cv, re, 0, Math.PI, half);
        }
        return pc;
    }

    // Write the union's faces and edges, the windows, and the carpets.
    emit() {
        const m = this.spans, e = this.edges_at, h = this.height;
        const solid = (sx, sz) => sx >= 0 && sx < m && sz >= 0 && sz < m && this.solid[sx + sz * m] == 1;
        const pos = this.fill_geom.getAttribute('position').array;
        const nrm = this.fill_geom.getAttribute('normal').array;
        const lines = this.line_geom.getAttribute('position').array;
        const line_cols = this.line_geom.getAttribute('line_color').array;
        let f = 0;      // fill floats written
        let l = 0;      // line floats written
        const { r: line_r, g: line_g, b: line_b } = this.color;
        // Scratch points (see the constructor), filled in place by set3 or
        // face's point().
        const [q0, q1, q2, q3] = this.scratch;
        const set3 = (p, x, y, z) => {
            p[0] = x; p[1] = y; p[2] = z;
            return p;
        };
        // A triangle facing along (nx, ny, nz), whichever way it was wound.
        const tri = (p0, p1, p2, nx, ny, nz) => {
            const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
            const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
            const facing = (uy * vz - uz * vy) * nx + (uz * vx - ux * vz) * ny + (ux * vy - uy * vx) * nz;
            const pb = facing >= 0 ? p1 : p2, pc = facing >= 0 ? p2 : p1;
            pos[f] = p0[0]; pos[f + 1] = p0[1]; pos[f + 2] = p0[2];
            pos[f + 3] = pb[0]; pos[f + 4] = pb[1]; pos[f + 5] = pb[2];
            pos[f + 6] = pc[0]; pos[f + 7] = pc[1]; pos[f + 8] = pc[2];
            for (let k = 0; k < 9; k += 3) {
                nrm[f + k] = nx; nrm[f + k + 1] = ny; nrm[f + k + 2] = nz;
            }
            f += 9;
        };
        const quad = (a, b, c, d, nx, ny, nz) => {
            tri(a, b, c, nx, ny, nz);
            tri(a, c, d, nx, ny, nz);
        };
        const line = (x0, y0, z0, x1, y1, z1) => {
            lines[l] = x0; lines[l + 1] = y0; lines[l + 2] = z0;
            lines[l + 3] = x1; lines[l + 4] = y1; lines[l + 5] = z1;
            line_cols[l] = line_r; line_cols[l + 1] = line_g; line_cols[l + 2] = line_b;
            line_cols[l + 3] = line_r; line_cols[l + 4] = line_g; line_cols[l + 5] = line_b;
            l += 6;
        };
        // A line between points a and b ([x, y, z]).
        const line_between = (a, b) => line(a[0], a[1], a[2], b[0], b[1], b[2]);
        // A wall span's side face, plane `at` across [s0, s1] along the wall
        // (axis 0: the face lies across x, the wall runs along z; axis 1 the
        // reverse), facing `normal` (+-1), with its bottom edge: plain, or
        // cut round a window or archway, in which case the hole's outline is
        // drawn on it and, if `line_hole`, the hole lined through to the far
        // face at `far`. A plain face with a painting seed (`paint`, else
        // null) has a painting hung on it.
        const ppos = this.painting_geom.getAttribute('position').array;
        const pnrm = this.painting_geom.getAttribute('normal').array;
        const pinfo = this.painting_geom.getAttribute('painting_info').array;
        let pc = 0;     // painting floats written
        const face = (axis, at, s0, s1, normal, kind, far, line_hole, paint = null) => {
            // Wall coordinates (u, v) on plane `plane`, written into `out`
            // (a scratch point on the hot paths; a new one by default, for
            // callers that keep it).
            const point = (u, v, plane = at, out = [0, 0, 0]) =>
                axis == 0 ? set3(out, plane, v, s0 + u) : set3(out, s0 + u, v, plane);
            const nx = axis == 0 ? normal : 0, nz = axis == 0 ? 0 : normal;
            if (kind == 0) {
                quad(point(0, 0, at, q0), point(0, h, at, q1), point(s1 - s0, h, at, q2),
                    point(s1 - s0, 0, at, q3), nx, 0, nz);
                line_between(q0, q3);
                if (paint !== null && pc < MAX_PAINTINGS * PAINTING_SEGMENTS * 9) {
                    // One of the kinds equally often (rectangle, smiley, the
                    // drawings), each its own noise seed.
                    const kinds = 2 + PAINTING_DESIGNS.length, kind = Math.floor(paint * kinds);
                    const args = [point, s1 - s0, at + normal * PAINTING_OFFSET, nx, nz,
                        (kinds * paint) % 1, pnrm, ppos, pinfo, pc, line];
                    pc = kind == 0 ? this.rect_painting(...args) : kind == 1 ? this.smiley(...args) :
                        this.line_painting(PAINTING_DESIGNS[kind - 2], ...args);
                }
                return;
            }
            const shape = this.window_shapes[kind];
            for (const [a, b, c] of shape.tris) {
                const pa = shape.points[a], pb = shape.points[b], pc = shape.points[c];
                tri(point(pa[0], pa[1], at, q0), point(pb[0], pb[1], at, q1), point(pc[0], pc[1], at, q2),
                    nx, 0, nz);
            }
            // An archway's opening reaches the floor: only its jambs have a
            // bottom edge, and where their lining meets the floor too.
            if (shape.jambs) {
                for (const [u0, u1] of shape.jambs) {
                    line_between(point(u0, 0, at, q0), point(u1, 0, at, q1));
                }
            } else {
                line_between(point(0, 0, at, q0), point(s1 - s0, 0, at, q1));
            }
            const hole = shape.hole;
            const segments = shape.closed ? hole.length : hole.length - 1;
            for (let k = 0; k < segments; k++) {
                const [u0, v0] = hole[k], [u1, v1] = hole[(k + 1) % hole.length];
                line_between(point(u0, v0, at, q0), point(u1, v1, at, q1));
                if (!line_hole) {
                    continue;
                }
                // The hole's lining, facing in (see the shapes' `inward`).
                const [cu, cv] = shape.inward((v0 + v1) / 2);
                const mu = (u0 + u1) / 2 - cu, mv = (v0 + v1) / 2 - cv;
                const len = Math.hypot(mu, mv);
                const [lx, lz] = axis == 0 ? [0, -mu / len] : [-mu / len, 0];
                quad(point(u0, v0, at, q0), point(u0, v0, far, q1), point(u1, v1, far, q2),
                    point(u1, v1, at, q3), lx, -mv / len, lz);
                if (kind == 1) {
                    // A rectangle's corners are edges through the wall.
                    line_between(q0, q1);
                }
            }
            if (kind == 3 && line_hole) {
                for (const [u, v] of [hole[0], hole[hole.length - 1]]) {
                    line_between(point(u, v, at, q0), point(u, v, far, q1));
                }
            }
        };

        for (let sz = 0; sz < m; sz++) {
            for (let sx = 0; sx < m; sx++) {
                if (solid(sx, sz)) {
                    quad(set3(q0, e[sx], h, e[sz]), set3(q1, e[sx], h, e[sz + 1]),
                        set3(q2, e[sx + 1], h, e[sz + 1]), set3(q3, e[sx + 1], h, e[sz]), 0, 1, 0);
                }
            }
        }
        for (let a = 0; a < m; a++) {
            for (let b = 0; b <= m; b++) {
                // Boundary x = e[b] across span a in z, between spans b - 1
                // and b in x; then the same with x and z swapped. A window
                // is lined once, from its wall's west / south face.
                // (Only a wall's long faces take its window, not its ends.)
                // A long wall face's wall is the east / north edge of an
                // absolute cell (see build's spans), which fixes its painting.
                const west = solid(b - 1, a), east = solid(b, a);
                if (west != east) {
                    const ws = west ? b - 1 : b, normal = west ? 1 : -1;
                    const long = ws % 2 == 0 && a % 2 == 1;
                    const kind = long ? this.window_kind[ws + a * m] : 0;
                    const paint = long && kind == 0 ? this.levels.painting(this.level,
                        this.ci + this.lo - 1 + ws / 2, this.cj + this.lo + (a - 1) / 2, 0, normal) : null;
                    face(0, e[b], e[a], e[a + 1], normal, kind, e[east ? b + 1 : b - 1], east, paint);
                    line(e[b], h, e[a], e[b], h, e[a + 1]);
                }
                const south = solid(a, b - 1), north = solid(a, b);
                if (south != north) {
                    const ws = south ? b - 1 : b, normal = south ? 1 : -1;
                    const long = a % 2 == 1 && ws % 2 == 0;
                    const kind = long ? this.window_kind[a + ws * m] : 0;
                    const paint = long && kind == 0 ? this.levels.painting(this.level,
                        this.ci + this.lo + (a - 1) / 2, this.cj + this.lo - 1 + ws / 2, 1, normal) : null;
                    face(1, e[b], e[a], e[a + 1], normal, kind, e[north ? b + 1 : b - 1], north, paint);
                    line(e[a], h, e[b], e[a + 1], h, e[b]);
                }
            }
        }
        // Vertical edges where the outline turns: one or three of the four
        // spans round a boundary crossing solid, or two diagonally.
        for (let bz = 0; bz <= m; bz++) {
            for (let bx = 0; bx <= m; bx++) {
                const sw = solid(bx - 1, bz - 1), se = solid(bx, bz - 1);
                const nw = solid(bx - 1, bz), ne = solid(bx, bz);
                const count = sw + se + nw + ne;
                if (count == 1 || count == 3 || (count == 2 && sw == ne)) {
                    line(e[bx], 0, e[bz], e[bx], h, e[bz]);
                }
            }
        }

        // Bonsai: their templates turned, scaled and stood on the carpet in
        // their cells, solid with the walls, their pots edged.
        const plant_pos = this.plant_geom.getAttribute('position').array;
        const plant_nrm = this.plant_geom.getAttribute('normal').array;
        const plant_ids = this.plant_geom.getAttribute('plant_part').array;
        let pv = 0;     // plant vertices written
        this.plants.forEach(([x, z, kind, turn, scale], n) => {
            const { pos: tp, nrm: tn, part: tpart, edges: te } = this.bonsai[kind];
            const cs = Math.cos(turn), sn = Math.sin(turn);
            const place = (src, k, out) => set3(out, x + (src[k] * cs + src[k + 2] * sn) * scale,
                CARPET_Y + src[k + 1] * scale, z + (src[k + 2] * cs - src[k] * sn) * scale);
            for (let k = 0; k < tp.length; k += 3, pv++) {
                plant_pos[3 * pv] = x + (tp[k] * cs + tp[k + 2] * sn) * scale;
                plant_pos[3 * pv + 1] = CARPET_Y + tp[k + 1] * scale;
                plant_pos[3 * pv + 2] = z + (tp[k + 2] * cs - tp[k] * sn) * scale;
                plant_nrm[3 * pv] = tn[k] * cs + tn[k + 2] * sn;
                plant_nrm[3 * pv + 1] = tn[k + 1];
                plant_nrm[3 * pv + 2] = tn[k + 2] * cs - tn[k] * sn;
                plant_ids[2 * pv] = 1 + n * PLANT_PARTS + tpart[k / 3];
                plant_ids[2 * pv + 1] = tpart[k / 3] > 0 ? 1 : 0;
            }
            for (let k = 0; k < te.length; k += 6) {
                line_between(place(te, k, q0), place(te, k + 3, q1));
            }
        });
        this.plant_geom.setDrawRange(0, pv);
        upload(this.plant_geom, ['position', 'normal', 'plant_part'], pv);

        // The holes down to staircases: their two sides lined down to the
        // level below (the faces of its walls along the flight, from its open
        // bottom end to the wall past its top), an edge where each ends at
        // the bottom; the steps fill the rest. The rim is the bottom of this
        // level's walls round the hole, and the top step's edge.
        const half_in = (this.cell - this.thickness) / 2;
        for (const [i, j, [di, dj], k] of this.holes) {
            const lh = k * this.base_height;
            const cx = i * this.cell, cz = j * this.cell;
            // Along the flight (u, from its bottom end up, from its first
            // cell's centre) and across it (w): to x, z.
            const at = (u, w, y) => [cx + di * u - dj * w, y, cz + dj * u + di * w];
            const u0 = -this.cell / 2, u1 = (k - 1) * this.cell + half_in;
            for (const side of [-1, 1]) {
                const w = side * half_in;
                // Facing into the hole: across, away from this side.
                const nx = dj * side, nz = -di * side;
                quad(at(u0, w, -lh), at(u0, w, 0), at(u1, w, 0), at(u1, w, -lh), nx, 0, nz);
                line(...at(u0, w, -lh), ...at(u0, w, 0));
            }
        }

        // Carpets: a quad each in the level's colour and a pattern fixed per
        // room, outlined in it.
        const cpos = this.carpet_geom.getAttribute('position').array;
        const cnrm = this.carpet_geom.getAttribute('normal').array;
        const ccol = this.carpet_geom.getAttribute('color').array;
        const cinfo = this.carpet_geom.getAttribute('carpet_info').array;
        const origin = this.uniforms.maze_origin.value;
        const hue = this.color;
        const y = CARPET_Y;
        let c = 0, pattern_lines = 0;
        for (const room of this.carpets) {
            const lines_in = this.carpet_lines(room);
            const rect = this.carpet_rect(room);
            const x0 = rect[0] - origin.x, z0 = rect[1] - origin.y;
            const x1 = rect[2] - origin.x, z1 = rect[3] - origin.y;
            // Its line pattern, if the budget has room for it all.
            let pattern = lines_in.pattern;
            const segs = lines_in.segs;
            if (pattern_lines + segs.length / 4 > MAX_PATTERN_LINES) {
                pattern = 0;
            } else {
                pattern_lines += segs.length / 4;
                for (let k = 0; k < segs.length; k += 4) {
                    line(x0 + segs[k], y, z0 + segs[k + 1], x0 + segs[k + 2], y, z0 + segs[k + 3]);
                }
            }
            for (const [px, pz] of [[x0, z0], [x0, z1], [x1, z1], [x0, z0], [x1, z1], [x1, z0]]) {
                cpos[c] = px; cpos[c + 1] = y; cpos[c + 2] = pz;
                cnrm[c] = 0; cnrm[c + 1] = 1; cnrm[c + 2] = 0;
                ccol[c] = hue.r; ccol[c + 1] = hue.g; ccol[c + 2] = hue.b;
                cinfo[c] = px - x0; cinfo[c + 1] = pz - z0; cinfo[c + 2] = pattern;
                c += 3;
            }
            line(x0, y, z0, x0, y, z1);
            line(x0, y, z1, x1, y, z1);
            line(x1, y, z1, x1, y, z0);
            line(x1, y, z0, x0, y, z0);
        }

        // Upload only what was written (see upload).
        this.painting_geom.setDrawRange(0, pc / 3);
        upload(this.painting_geom, ['position', 'normal', 'painting_info'], pc / 3);
        this.fill_geom.setDrawRange(0, f / 3);
        upload(this.fill_geom, ['position', 'normal'], f / 3);
        this.line_geom.setDrawRange(0, l / 3);
        upload(this.line_geom, ['position', 'line_color'], l / 3);
        this.carpet_geom.setDrawRange(0, c / 3);
        upload(this.carpet_geom, ['position', 'normal', 'color', 'carpet_info'], c / 3);
    }
}
