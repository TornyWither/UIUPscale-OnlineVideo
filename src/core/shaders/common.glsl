uniform vec2 u_outSize;    // render target size in pixels
uniform bool u_flipY;      // true when drawing to the canvas
uniform sampler2D u_in;    // input of this pass

out vec4 fragColor;

// Output pixel position, y down with pixel centers at .5, like textures
// uploaded from <video>.
vec2 outPos() {
  vec2 p = gl_FragCoord.xy;
  if (u_flipY) p.y = u_outSize.y - p.y;
  return p;
}

// Approximate luma used by FSR1 (range 0..2).
float luma(vec3 c) {
  return c.b * 0.5 + (c.r * 0.5 + c.g);
}
