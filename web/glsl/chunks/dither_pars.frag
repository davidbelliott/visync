// The house dither: each shade becomes on/off pixels through an 8x8 ordered
// (Bayer) threshold matrix, 64 levels in a regular dispersed-dot grid, so
// gradients step finely and the pattern reads as part of the look. Injected
// into materials by src/dither.js; dither.frag shades a built-in material's
// output through it.

// Brightness the dither compares against: equal-weight, so saturated hues
// (the house cyan, magenta, orange) dither as densely as white.
float luma(vec3 color) {
  return dot(color, vec3(0.577, 0.577, 0.577));
}

// In [0, 1): the 2x2 Bayer matrix's level at pixel a.
float bayer2(vec2 a) {
  a = floor(a);
  return fract(a.x / 2.0 + a.y * a.y * 0.75);
}

// The value a pixel must reach to light, in (0, 1]: the 8x8 matrix nests the
// 2x2 one three times (the finest level most significant, so neighbouring
// pixels differ most), flipped so nothing lights at 0 and everything at 1.
float dither_limit(vec2 position) {
  return 1.0 - (bayer2(position) + bayer2(0.5 * position) / 4.0
    + bayer2(0.25 * position) / 16.0);
}

// 1 where a pixel lights at `value` (0..1), else 0.
float dither(vec2 position, float value) {
  return value < dither_limit(position) ? 0.0 : 1.0;
}

// The colour where its brightness lights the pixel, else black.
vec3 dither(vec2 position, vec3 color) {
  return color * dither(position, luma(color));
}

// Screen-door transparency: true where a fragment at this opacity should be
// discarded, so fades dissolve through the same pattern as the shading and
// stay opaque (no depth sorting).
bool dither_cull(float alpha) {
  return dither(gl_FragCoord.xy, alpha) < 0.5;
}
