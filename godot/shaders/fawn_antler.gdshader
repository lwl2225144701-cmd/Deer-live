shader_type spatial;
render_mode diffuse_burley;

// Wrapped arc coordinate and distance along the beam in metres.
void fragment() {
	float a = UV.x * TAU;
	float s = UV.y;
	float flute = a * 13.0 + 0.81 * sin(a * 3.0 + s * 25.0) + 0.37 * sin(a * 7.0 - s * 43.0);
	float fade = 1.0 - smoothstep(0.70, 3.0, fwidth(flute));
	float grain = sin(flute) + 0.47 * cos(2.0 * flute + 0.7) + 0.21 * sin(3.0 * flute);
	grain *= fade * (0.68 + 0.32 * sin(8.0 * a - 57.0 * s));
	float worn = smoothstep(0.10, 0.38, COLOR.b);
	float burr = 1.0 - smoothstep(0.018, 0.046, s);
	float pearls = max(0.0, sin(a * 17.0 + s * 67.0) * cos(s * 390.0)) * burr * fade;
	ALBEDO = COLOR.rgb * (1.0 + (grain * 0.17 + pearls * 0.65) * (1.0 - worn));
	ROUGHNESS = mix(0.79, 0.45, worn);
	SPECULAR = 0.24;
}
