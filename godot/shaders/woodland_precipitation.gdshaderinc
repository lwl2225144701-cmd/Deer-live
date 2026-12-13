// Ripples in metres, with a bounded radius smaller than the cell margin.
// Separate positions and lifetimes keep neighbouring impacts out of phase.
uniform float rainfall = 0.0;

vec3 rain_ripples(vec2 pos, float t) {
	vec2 p = pos * 1.85;
	vec2 cell = floor(p);
	vec3 h = fract(cell.xyx * vec3(0.147, 0.163, 0.193));
	h += dot(h, h.zyx + 19.19);
	vec3 seed = fract((h.xxy + h.yzz) * h.zyx);
	vec2 d = fract(p) - (0.32 + 0.36 * seed.xy);
	float age = fract(t * (1.05 + 0.69 * seed.x) + seed.z);
	float r = length(d);
	float edge = r - age * 0.30;
	float envelope = (1.0 - smoothstep(0.0, 0.078, abs(edge))) *
		(1.0 - smoothstep(0.0, 0.88, age)) * rainfall;
	return vec3(d / max(r, 0.002) * sin(edge * 66.0), max(0.0, cos(edge * 66.0))) * envelope;
}
