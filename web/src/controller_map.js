// Shared controller-knob channel assignments and binding helpers.
//
// Channels are knob/wheel indices on a controller (the APC40 mkII mapping
// lives in adapter/apc40_control.py). Scenes import these constants instead of
// hard-coding knob numbers, so the physical layout is described in one place.

// Eight knobs, 0..7, one per top device knob on the APC40 mkII (see
// adapter/apc40_control.py). Knobs that no scene uses together share an index,
// so every function fits on one row of eight.

// The shared view rotation (see view_transform.js): knob 0 -> yaw angle,
// knob 1 -> pitch angle (centred = base view), applied once for every scene.
export const CH_ROT_Y = 0;
export const CH_ROT_X = 1;

// Shared view zoom (see view_transform.js): next to the rotation knobs, so the
// three view controls sit together on the controller.
export const CH_ZOOM = 2;

// Per-axis expansion knobs. Used for grid spacing (e.g. the yellow-robot dance
// grid, X/Y) and for per-axis scales (cubefractal's follow axes, the
// tesseract's w), where each knob's normalized 0..1 value drives one axis. No
// scene uses both Z and W, so they share a knob.
export const CH_EXPAND_X = 3;
export const CH_EXPAND_Y = 4;
export const CH_EXPAND_Z = 5;
export const CH_EXPAND_W = 5;

// Parameter knobs for shader scenes (ShaderScene's `knobs` option, wired up
// in main.js). Shader scenes bind no expand knobs, so they share X and Y; a
// shader layered behind a scene that binds them moves with it.
export const CH_SHADER_A = CH_EXPAND_X;
export const CH_SHADER_B = CH_EXPAND_Y;

// Scene select for slots 0 (foreground) and 1 (background), bound in main.js.
export const CH_SCENE_FG = 6;
export const CH_SCENE_BG = 7;

// A bind_to `transform` mapping a knob's normalized 0..1 value to a signed
// multiplier in [-2, 2]: the midpoint (0.5) stops a continuous rotation and the
// extremes spin it at full speed in either direction (-2 * nom_rate .. +2 * nom_rate).
export function knob_to_rate(norm) {
    return norm * 4 - 2;
}

// A bind_to `transform` mapping a knob's normalized 0..1 value to [0, max]
// with a dead zone at the bottom: the lowest `zero_zone` of the travel returns
// a literal 0 (not a float that merely rounds near it), so a sweep rests at
// exactly zero for a while, and the rest of the travel maps linearly to
// (0, max], continuous at the zone's edge. The default ~1/8 of the travel
// (16 of 128 MIDI steps) is easy to find by hand.
export function knob_with_zero_zone(max, zero_zone=0.12) {
    return (norm) => norm <= zero_zone ? 0 :
        (norm - zero_zone) / (1 - zero_zone) * max;
}
