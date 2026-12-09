shader_type canvas_item;

// Subtle warm-white sunlit shimmer drifting gently along the shallow stream.
// Alpha stays delicate (0.15–0.25) so the watercolor river stays translucent and calm.

uniform vec3 shimmer_color = vec3(1.0, 0.9725, 0.8784); // Warm ivory-white glint
uniform float intensity : hint_range(0.0, 1.0) = 0.21;
uniform float flow_speed = 0.22;

float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}

float vnoise(vec2 p) {
	vec2 i = floor(p);
	vec2 f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i);
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

void fragment() {
	// UV is anchored to stream world coords; flow drifts downstream (+Y) with gentle ripples
	vec2 flow_a = vec2(UV.x * 7.5 + sin(UV.y * 3.0 + TIME * 0.6) * 0.35, UV.y * 10.0 - TIME * flow_speed * 2.2);
	vec2 flow_b = vec2(UV.x * 13.0 - TIME * 0.14, UV.y * 16.0 - TIME * flow_speed * 3.4);
	float n1 = vnoise(flow_a);
	float n2 = vnoise(flow_b);
	float band = smoothstep(0.56, 0.86, n1 * 0.65 + n2 * 0.35);
	float spark = smoothstep(0.76, 0.94, n2) * 0.55;
	float glint = clamp(band * 0.72 + spark, 0.0, 1.0);
	COLOR = vec4(shimmer_color, glint * intensity * COLOR.a);
}
