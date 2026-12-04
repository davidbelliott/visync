// Shade the lit colour through the dither (see dither_pars.frag), doubled
// so the lit pixels read at full brightness against the black ones.
gl_FragColor.rgb = dither(gl_FragCoord.xy, gl_FragColor.rgb) * 2.0;
