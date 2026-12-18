// Last step of the neural pipelines: scales the CNN result to the output and
// applies the Clamp_Highlights limit (no pixel brighter than the brightest one
// around it in the source).
//
// The CNN works at ×2 of the source. When the output is smaller than that the
// result is minified; plain bilinear minification drops detail and aliases, so
// Catmull-Rom (u_bicubic) is used there instead.

uniform sampler2D u_stats;  // STATSMAX: highest luma in a 5×5 window of the source
uniform bool u_clamp;       // u_stats is available
uniform bool u_bicubic;     // minifying: use Catmull-Rom instead of bilinear
uniform vec2 u_inSize;      // size of the CNN result

vec3 bicubic(vec2 uv) {
  vec2 pos = uv * u_inSize;
  vec2 t1 = floor(pos - 0.5) + 0.5;
  vec2 f = pos - t1;

  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 t12 = (t1 + w2 / w12) / u_inSize;
  vec2 t0 = (t1 - 1.0) / u_inSize;
  vec2 t3 = (t1 + 2.0) / u_inSize;

  vec3 c =
      (texture(u_in, vec2(t0.x, t0.y)).rgb * w0.x +
       texture(u_in, vec2(t12.x, t0.y)).rgb * w12.x +
       texture(u_in, vec2(t3.x, t0.y)).rgb * w3.x) * w0.y +
      (texture(u_in, vec2(t0.x, t12.y)).rgb * w0.x +
       texture(u_in, vec2(t12.x, t12.y)).rgb * w12.x +
       texture(u_in, vec2(t3.x, t12.y)).rgb * w3.x) * w12.y +
      (texture(u_in, vec2(t0.x, t3.y)).rgb * w0.x +
       texture(u_in, vec2(t12.x, t3.y)).rgb * w12.x +
       texture(u_in, vec2(t3.x, t3.y)).rgb * w3.x) * w3.y;
  return clamp(c, 0.0, 1.0);
}

void main() {
  vec2 p = outPos();
  vec2 uv = p / u_outSize;
  vec3 c = u_bicubic ? bicubic(uv) : texture(u_in, uv).rgb;
  if (u_clamp) {
    float l = dot(vec3(0.299, 0.587, 0.114), c);
    c -= max(l - texture(u_stats, uv).x, 0.0);
  }
  fragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
