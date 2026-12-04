// The house dither (glsl/chunks/dither_pars.frag): every dithered material
// gets it from here, so they all share one fetch and one way of applying it.
//
// Built-in materials (Lambert, Phong, Standard...): load_dither(), then
// `dithered(material, dither)` when the material needs nothing else from
// onBeforeCompile, or call `dither_shader(shader, dither)` from its own
// onBeforeCompile. Either way the lit output is shaded through the dither,
// and the fragment shader can call dither_cull(alpha) for screen-door fades:
//     if (dither_cull(v_alpha)) discard;
// Hand-written ShaderMaterials put `dither.pars` in their fragment shader.

import { ResourceLoader } from './util.js';

// Shared promise of the chunks, fetched on first use.
let dither_chunks = null;

// Resolves to { pars, apply }: the chunk declaring the dither (luma, dither,
// dither_cull), and the statement shading a built-in material's output
// through it.
export function load_dither() {
    dither_chunks ??= new ResourceLoader([
        'glsl/chunks/dither_pars.frag',
        'glsl/chunks/dither.frag',
    ]).load().then(([pars, apply]) => ({ pars, apply }));
    return dither_chunks;
}

// In a built-in material's onBeforeCompile: shade its fragment shader
// through the dither in place of three's own dithering. extra_pars:
// declarations to follow the dither's (uniforms, varyings, helpers) for code
// the caller splices in elsewhere.
export function dither_shader(shader, dither, extra_pars = '') {
    shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_pars_fragment>',
        dither.pars + '\n' + extra_pars
    ).replace(
        '#include <dithering_fragment>',
        dither.apply
    );
}

// Shade a built-in material through the dither, for materials that need
// nothing else from onBeforeCompile. Returns the material.
export function dithered(material, dither) {
    material.onBeforeCompile = (shader) => dither_shader(shader, dither);
    return material;
}
