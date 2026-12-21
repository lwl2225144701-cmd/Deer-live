shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, diffuse_burley, specular_schlick_ggx;

uniform vec3 shallow_color : source_color = vec3(0.32, 0.54, 0.50);
uniform vec3 deep_color : source_color = vec3(0.11, 0.25, 0.28);
uniform sampler2D scene_depth : hint_depth_texture, repeat_disable, filter_nearest;
// Refraction uses a single full-resolution sample. Avoid building a screen mip chain every frame.
uniform sampler2D screen_tex : hint_screen_texture, repeat_disable, filter_linear;
#include "res://shaders/woodland_precipitation.gdshaderinc"
uniform float flow_time = 0.0;
uniform float rise = 0.0;
uniform float runoff = 0.0;
uniform float opacity = 0.78;
uniform float dusk_factor : hint_range(0.0, 1.0) = 0.0;
uniform float night_factor : hint_range(0.0, 1.0) = 0.0;

varying vec3 v_world_pos;
uniform vec4 splashes[12];
uniform int splash_count = 0;
uniform vec4 duck_a;
uniform vec4 duck_b;

// A narrowing bow wave and paired trailing crests, in metres relative to the swimmer.
vec3 wake(vec2 p, vec4 duck) {
	vec2 d = p - duck.xy;
	float speed = length(duck.zw);
	if (dot(d,d) > 3.0 || speed < 0.025) return vec3(0.0);
	vec2 axis = duck.zw / speed;
	vec2 side = vec2(-axis.y, axis.x);
	float behind = -dot(d, axis);
	float lateral = dot(d, side);
	float u = abs(lateral) - 0.085 - 0.37 * behind;
	float gain = smoothstep(-0.17, 0.08, behind) * (1.0 - smoothstep(0.1, 1.45, behind))
		* smoothstep(0.02, 0.82, speed) * exp(-47.0 * u * u);
	float phase = 54.0 * u + 0.7 * sin(TIME * 4.2 - 9.0 * behind);
	vec2 slope = (sign(lateral) * side + 0.37 * axis) * sin(phase);
	return vec3(slope * 0.39, smoothstep(0.25, 1.0, cos(phase)) * 0.78) * gain;
}

// Local wave packets advect downstream. Their slopes bend the reflected sky.
vec3 contact_waves(vec2 p) {
	vec3 result = vec3(0.0);
	for (int i = 0; i < splash_count; i++) {
		vec4 hit = splashes[i];
		float age = hit.z;
		vec2 delta = p - hit.xy - vec2(0.0, 0.11 * age);
		if (dot(delta, delta) > 1.96) continue;
		float r = max(length(delta), 0.001);
		float front = r - 0.055 - age * 0.98;
		float envelope = (1.0 - smoothstep(0.01, 0.24, abs(front))) *
			(1.0 - smoothstep(0.0, 1.15, age)) * hit.w;
		float wave = cos(47.0 * front);
		result.xy += (delta / r) * wave * envelope * 0.37;
		result.z += envelope * smoothstep(0.15, 1.0, wave);
	}
	return result;
}

float wave_height(vec2 p, float t) {
	float w1 = sin(p.x * 2.4 + p.y * 1.9 + t * 2.2) * 0.5;
	float w2 = cos(p.x * 3.8 - p.y * 2.7 - t * 1.7) * 0.35;
	float w3 = sin((p.x + p.y) * 5.2 + t * 3.1) * 0.15;
	float ripple = sin(p.y * 16.0 + p.x * 3.4 + 4.5 * w2 + 3.0 * w1 + t * 3.0)
		* cos(p.y * 7.0 - p.x * 5.0 + t * 1.3);
	return ((w1 + w2 + w3) * 0.016 + ripple * 0.008) * (1.0 + 0.62 * runoff);
}

void vertex() {
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	VERTEX.y += rise + wave_height(v_world_pos.xz, flow_time);
}

void fragment() {
	float t = flow_time;
	vec2 p = v_world_pos.xz;
	float eps = 0.08;
	float h0 = wave_height(p, t);
	float hx = wave_height(p + vec2(eps, 0.0), t);
	float hz = wave_height(p + vec2(0.0, eps), t);

	vec3 contact = contact_waves(p) + wake(p, duck_a) + wake(p, duck_b);
	if (rainfall > 0.01) {
		contact += rain_ripples(p, TIME) * vec3(0.32, 0.32, 0.67);
	}
	vec3 n_wave = normalize(vec3((h0 - hx) * 7.8 + contact.x, 1.0, (h0 - hz) * 7.8 + contact.y));
	NORMAL = normalize(mix(NORMAL, (VIEW_MATRIX * vec4(n_wave, 0.0)).xyz, 0.68));

	float fresnel = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 3.0);
	// Forward+ reverse-Z depth gives a continuous shallow margin around banks and rocks.
	float depth = textureLod(scene_depth, SCREEN_UV, 0.0).r;
	vec4 floor_view = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, depth, 1.0);
	float thickness = max(0.0, VERTEX.z - floor_view.z / max(floor_view.w, 0.00001));
	float depth_mix = smoothstep(0.0, 1.65, thickness);

	// Daylight -> Dusk warm sunset glow -> Night moonlit silver-blue shift
	vec3 shallow_lit = mix(shallow_color, vec3(0.46, 0.34, 0.28), dusk_factor * 0.65);
	shallow_lit = mix(shallow_lit, vec3(0.08, 0.14, 0.24), night_factor * 0.85);

	vec3 deep_lit = mix(deep_color, vec3(0.18, 0.15, 0.22), dusk_factor * 0.65);
	deep_lit = mix(deep_lit, vec3(0.03, 0.07, 0.15), night_factor * 0.88);

	vec3 sky_refl = mix(vec3(0.88, 0.93, 0.94), vec3(0.96, 0.62, 0.40), dusk_factor);
	sky_refl = mix(sky_refl, vec3(0.42, 0.56, 0.82), night_factor);

	vec3 col = mix(shallow_lit, deep_lit, depth_mix);
	col = mix(col, vec3(0.16, 0.175, 0.113), 0.27 * runoff);
	float caust = pow(0.5 + 0.5 * sin(p.x * 6.5 + t * 2.1 + sin(p.y * 5.2 - t * 1.6)), 4.0) * (1.0 - depth_mix) * (1.0 - night_factor);
	col += vec3(0.24, 0.32, 0.26) * caust * 0.35;
	vec2 refract_uv = clamp(SCREEN_UV + n_wave.xz * 0.022 * smoothstep(0.0, 0.6, thickness), vec2(0.001), vec2(0.999));
	vec3 refracted = texture(screen_tex, refract_uv).rgb;
	vec3 body_col = mix(refracted, col, smoothstep(0.0, 1.35, thickness) * 0.78);
	float reflection = fresnel * 0.46 + 0.062 * smoothstep(0.01, 0.11, n_wave.z);
	float crest = min(contact.z, 1.0) * smoothstep(0.0, 0.10, thickness);
	ALBEDO = mix(body_col, sky_refl, reflection + crest * 0.19);
	ROUGHNESS = 0.06 + 0.08 * rainfall;
	METALLIC = 0.0;
	SPECULAR = 0.65;
	ALPHA = min(1.0, mix(0.12, opacity, smoothstep(0.0, 1.25, thickness)) + fresnel * 0.14 + crest * 0.29);
}
