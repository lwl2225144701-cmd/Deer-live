shader_type canvas_item;

// Unified multi-time global lighting preset shader (above scene, below HUD):
// - Clear Day: soft-light warm upper-left sunlight radial wash
// - Dusk Sunset: warm orange -> plum sunset diagonal wash (soft-light + subtle multiply)
// - Quiet Night: deep blue-purple multiply veil rgba(20, 32, 68, 0.55)
//   + warm golden screen-blended halos rgba(255, 210, 120, 0.45) around cottage & deer when lamp is ON.

uniform sampler2D screen_tex : hint_screen_texture, filter_linear;

uniform float day_weight : hint_range(0.0, 1.0) = 1.0;
uniform float dusk_weight : hint_range(0.0, 1.0) = 0.0;
uniform float night_weight : hint_range(0.0, 1.0) = 0.0;
uniform float lamp_glow_weight : hint_range(0.0, 1.0) = 0.0;

uniform vec2 sun_origin = vec2(0.18, 0.12);
uniform vec4 day_core = vec4(1.0, 0.9569, 0.8078, 0.22);      // rgba(255, 244, 206, 0.22)
uniform vec4 day_mid = vec4(1.0, 0.9569, 0.8078, 0.06);       // rgba(255, 244, 206, 0.06)
uniform vec4 day_edge = vec4(0.1765, 0.2275, 0.1412, 0.08);   // rgba(45, 58, 36, 0.08)

uniform vec4 dusk_warm = vec4(1.0, 0.5686, 0.3020, 0.25);     // rgba(255, 145, 77, 0.25)
uniform vec4 dusk_cool = vec4(0.4706, 0.2353, 0.3529, 0.18);  // rgba(120, 60, 90, 0.18)

uniform vec4 night_veil = vec4(0.0784, 0.1255, 0.2667, 0.55); // rgba(20, 32, 68, 0.55)
uniform vec4 lamp_halo_color = vec4(1.0, 0.8235, 0.4706, 0.45); // rgba(255, 210, 120, 0.45)
uniform vec2 cottage_uv = vec2(-2.0, -2.0);
uniform vec2 deer_uv = vec2(-2.0, -2.0);
uniform float aspect_ratio = 1.65;
uniform float cottage_radius = 0.22;
uniform float deer_radius = 0.15;

vec3 soft_light_blend(vec3 base, vec3 blend) {
	vec3 low = base - (1.0 - 2.0 * blend) * base * (1.0 - base);
	vec3 high = base + (2.0 * blend - 1.0) * (sqrt(max(base, vec3(0.0001))) - base);
	return mix(high, low, step(blend, vec3(0.5)));
}

vec3 screen_blend(vec3 base, vec3 glow) {
	return 1.0 - (1.0 - base) * (1.0 - glow);
}

float radial_halo(vec2 uv, vec2 center, float radius, float aspect) {
	vec2 d = uv - center;
	d.x *= aspect;
	float r = clamp(length(d) / max(0.001, radius), 0.0, 1.0);
	float f = 1.0 - smoothstep(0.0, 1.0, r);
	return f * f;
}

void fragment() {
	vec3 col = texture(screen_tex, SCREEN_UV).rgb;

	// 1. Clear-Day upper-left sunlit soft-light wash
	if (day_weight > 0.001) {
		float dist = clamp(length(SCREEN_UV - sun_origin) / 1.12, 0.0, 1.0);
		vec4 wash = dist < 0.48
			? mix(day_core, day_mid, smoothstep(0.0, 0.48, dist))
			: mix(day_mid, day_edge, smoothstep(0.48, 1.0, dist));
		col = mix(col, soft_light_blend(col, wash.rgb), wash.a * day_weight);
	}

	// 2. Dusk Sunset warm orange -> plum wash
	if (dusk_weight > 0.001) {
		float diag = clamp(SCREEN_UV.x * 0.55 + SCREEN_UV.y * 0.45, 0.0, 1.0);
		vec4 grad = mix(dusk_warm, dusk_cool, smoothstep(0.0, 1.0, diag));
		vec3 sl = soft_light_blend(col, grad.rgb);
		vec3 mul = col * mix(vec3(1.0), grad.rgb, 0.65);
		vec3 dusk_col = mix(sl, mul, 0.38);
		col = mix(col, dusk_col, grad.a * 1.45 * dusk_weight);
	}

	// 3. Quiet Night deep blue-purple multiply veil
	if (night_weight > 0.001) {
		col = mix(col, col * night_veil.rgb, night_veil.a * night_weight);
	}

	// 4. Warm golden screen-blended halos around cottage windows & fawn when lamp is ON
	if (lamp_glow_weight > 0.001) {
		float h_cottage = cottage_uv.x > -1.0 ? radial_halo(SCREEN_UV, cottage_uv, cottage_radius, aspect_ratio) : 0.0;
		float h_deer = deer_uv.x > -1.0 ? radial_halo(SCREEN_UV, deer_uv, deer_radius, aspect_ratio) : 0.0;
		float h = clamp(h_cottage + h_deer * 0.82, 0.0, 1.0) * lamp_halo_color.a * lamp_glow_weight;
		if (h > 0.001) {
			col = mix(col, screen_blend(col, lamp_halo_color.rgb), h);
		}
	}

	COLOR = vec4(col, 1.0);
}
