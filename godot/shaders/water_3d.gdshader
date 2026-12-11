shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, diffuse_burley, specular_schlick_ggx;

uniform vec3 shallow_color : source_color = vec3(0.32, 0.54, 0.50);
uniform vec3 deep_color : source_color = vec3(0.11, 0.25, 0.28);
uniform vec3 foam_color : source_color = vec3(0.90, 0.95, 0.92);
uniform float flow_speed = 0.48;
uniform float opacity = 0.78;
uniform float dusk_factor : hint_range(0.0, 1.0) = 0.0;
uniform float night_factor : hint_range(0.0, 1.0) = 0.0;

varying vec3 v_world_pos;

float wave_height(vec2 p, float t) {
	float w1 = sin(p.x * 2.4 + p.y * 1.9 + t * 2.2) * 0.5;
	float w2 = cos(p.x * 3.8 - p.y * 2.7 - t * 1.7) * 0.35;
	float w3 = sin((p.x + p.y) * 5.2 + t * 3.1) * 0.15;
	return (w1 + w2 + w3) * 0.025;
}

void vertex() {
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	float h = wave_height(v_world_pos.xz, TIME * flow_speed);
	VERTEX.y += h;
}

void fragment() {
	float t = TIME * flow_speed;
	vec2 p = v_world_pos.xz;
	float eps = 0.08;
	float h0 = wave_height(p, t);
	float hx = wave_height(p + vec2(eps, 0.0), t);
	float hz = wave_height(p + vec2(0.0, eps), t);

	vec3 n_wave = normalize(vec3((h0 - hx) * 7.8, 1.0, (h0 - hz) * 7.8));
	NORMAL = normalize(mix(NORMAL, (VIEW_MATRIX * vec4(n_wave, 0.0)).xyz, 0.68));

	float fresnel = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 3.0);
	float sparkle = smoothstep(0.014, 0.024, h0) * 0.42;

	// Edge foam softly hugs UV.x near 0 or 1 (stream banks)
	float bank_edge = 1.0 - smoothstep(0.0, 0.15, min(UV.x, 1.0 - UV.x));
	float foam = clamp(bank_edge * 0.46 + sparkle * 0.55, 0.0, 0.78);

	// Daylight -> Dusk warm sunset glow -> Night moonlit silver-blue shift
	vec3 shallow_lit = mix(shallow_color, vec3(0.46, 0.34, 0.28), dusk_factor * 0.65);
	shallow_lit = mix(shallow_lit, vec3(0.08, 0.14, 0.24), night_factor * 0.85);

	vec3 deep_lit = mix(deep_color, vec3(0.18, 0.15, 0.22), dusk_factor * 0.65);
	deep_lit = mix(deep_lit, vec3(0.03, 0.07, 0.15), night_factor * 0.88);

	vec3 sky_refl = mix(vec3(0.88, 0.93, 0.94), vec3(0.96, 0.62, 0.40), dusk_factor);
	sky_refl = mix(sky_refl, vec3(0.42, 0.56, 0.82), night_factor);

	vec3 foam_lit = mix(foam_color, vec3(0.98, 0.82, 0.68), dusk_factor * 0.65);
	foam_lit = mix(foam_lit, vec3(0.62, 0.74, 0.92), night_factor * 0.78);

	vec3 col = mix(shallow_lit, deep_lit, clamp(0.35 + (1.0 - bank_edge) * 0.45, 0.0, 1.0));
	col = mix(col, foam_lit, foam * 0.55);
	col = mix(col, sky_refl, fresnel * 0.46);

	ALBEDO = col;
	EMISSION = sky_refl * sparkle * mix(0.28, 0.52, max(dusk_factor, night_factor));
	ROUGHNESS = 0.07;
	METALLIC = 0.06;
	SPECULAR = 0.88;
	ALPHA = clamp(opacity + fresnel * 0.18 + foam * 0.12, 0.48, 0.94);
}
