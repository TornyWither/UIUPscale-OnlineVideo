// Plain bilinear sampling; the emergency fallback.
void main() {
  vec2 p = outPos();
  fragColor = vec4(texture(u_in, p / u_outSize).rgb, 1.0);
}
