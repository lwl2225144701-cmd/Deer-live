shader_type spatial;
render_mode blend_mix, depth_draw_opaque, cull_back, diffuse_burley, specular_schlick_ggx;

#include "res://shaders/woodland_light.gdshaderinc"
#include "res://shaders/woodland_precipitation.gdshaderinc"
#include "res://shaders/woodland_traces.gdshaderinc"

uniform sampler2D track_index : filter_nearest, repeat_disable;
uniform vec2 path_start;
uniform vec2 path_span;
uniform vec4 track_data[128];

// Two tapered toes, a narrow cleft, a compressed heel and a raised rim.
// Return snow depth, mud depth and rim light in terrain space.
vec3 impressions(vec2 p, float snow, float wet) {
	vec3 depth = vec3(0.0);
	if (any(lessThan(p, vec2(0.0))) || any(greaterThanEqual(p, trace_extent))) return depth;
	ivec4 ids = ivec4(texelFetch(track_index, ivec2(p * 4.0), 0) * 255.0 + 0.5);
	for (int i = 0; i < 4; i++) {
		if (ids[i] == 0) break;
		vec4 mark = track_data[ids[i] - 1];
		vec2 forward = vec2(sin(mark.z), cos(mark.z));
		vec2 d = p - mark.xy;
		vec2 q = vec2(abs(dot(d, vec2(forward.y, -forward.x))), dot(d, forward));
		float y = clamp(q.y / 0.069, -1.0, 1.0);
		float toe = length(vec2((q.x - (0.029 - y * 0.015)) / (0.023 - y * 0.006), q.y / 0.069));
		float strength = abs(mark.w) * (mark.w > 0.0 ? smoothstep(0.04, 0.65, snow) :
			(0.32 + 0.68 * wet) * (1.0 - snow));
		float cut = (1.0 - smoothstep(0.60, 1.22, toe)) * strength * (0.90 - y * 0.10);
		float rim = (1.0 - smoothstep(0.0, 0.46, abs(toe - 1.28))) * strength;
		depth = max(depth, vec3(mark.w > 0.0 ? cut : 0.0, mark.w < 0.0 ? cut : 0.0, rim));
	}
	return depth;
}

uniform sampler2D tex_meadow : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_forest : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_pine   : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_pebble : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_rock   : source_color, filter_linear_mipmap_anisotropic, repeat_enable;

uniform float tile_scale : hint_range(0.05, 1.0) = 0.235;
uniform float water_level = -0.22;
uniform float season_summer : hint_range(0.0, 1.0) = 0.0;
uniform float season_autumn : hint_range(0.0, 1.0) = 0.0;
uniform float season_winter : hint_range(0.0, 1.0) = 0.0;
uniform float snow_amount   : hint_range(0.0, 1.0) = 0.0;
uniform float wetness       : hint_range(0.0, 1.0) = 0.0;
uniform float standing_water : hint_range(0.0, 1.0) = 0.0;

varying vec3 v_world_pos;
varying vec3 v_world_normal;
varying vec4 v_splat;

void vertex() {
	vec4 wp = MODEL_MATRIX * vec4(VERTEX, 1.0);
	v_world_pos = wp.xyz;
	v_world_normal = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	// Vertex color encodes biome weights:
	// r = meadow grass, g = forest floor, b = pine needles, a = riverbed pebbles
	v_splat = COLOR;
}

vec3 sample_detail(sampler2D tex, vec2 uv) {
	// Dual-scale sampling eliminates visible texture tiling while keeping crisp close-up grass/soil detail
	vec3 near_col = texture(tex, uv).rgb;
	vec3 far_col  = texture(tex, uv * 0.37 + vec2(0.19, 0.43)).rgb;
	return mix(near_col, far_col, 0.24);
}

// Continuous patches of different scales break up the uniform biome strips.
float corner_value(vec2 p) {
	vec3 q = fract(p.xyx * vec3(0.1031, 0.1030, 0.0973));
	q += dot(q, q.yzx + 33.33);
	return fract((q.x + q.y) * q.z);
}

float patch_noise(vec2 p) {
	vec2 cell = floor(p);
	vec2 f = smoothstep(vec2(0.0), vec2(1.0), fract(p));
	float a = mix(corner_value(cell), corner_value(cell + vec2(1, 0)), f.x);
	float b = mix(corner_value(cell + vec2(0, 1)), corner_value(cell + vec2(1, 1)), f.x);
	return mix(a, b, f.y);
}

void fragment() {
	vec2 uv = v_world_pos.xz * tile_scale;

	vec4 w = max(v_splat, vec4(0.0));
	float wsum = max(w.r + w.g + w.b + w.a, 0.0001);
	w /= wsum;

	vec2 ground = v_world_pos.xz;
	float patch = patch_noise(ground * 0.29) * 0.65 + patch_noise(ground * 0.87) * 0.35;
	float moss = smoothstep(0.15, 0.83, patch);
	float litter = 0.32 * (1.0 - smoothstep(0.12, 0.43, patch));

	// Precompute masks so inactive terrain layers skip texture fetches
	float gravel = (1.0 - smoothstep(0.00, 0.34, v_world_pos.y - water_level + (patch - 0.5) * 0.25));
	float t = clamp(dot(ground - path_start, path_span) / dot(path_span, path_span), 0.0, 1.0);
	vec2 trail = path_start + path_span * t + vec2(-0.55, 1.0) * sin(t * 3.14159);
	float edge = distance(ground, trail) + (patch_noise(ground * 2.0) - 0.5) * 0.33;
	float wear = 1.0 - smoothstep(0.14, 0.88 + 0.34 * patch, edge);
	vec2 traces = trace_pressure(ground);
	float bed = 0.0;
	float grain = 0.0;
	if (traces.r + traces.g > 0.0) {
		grain = patch_noise(ground * 6.4);
		float edge_break = 0.54 + 0.61 * grain + 0.32 * (patch_noise(ground * 2.2) - 0.5);
		float track = smoothstep(0.27, 0.96, traces.r * edge_break);
		bed = smoothstep(0.04, 0.92, traces.g * (0.81 + 0.36 * grain));
		wear = max(wear, track * (0.67 + 0.21 * patch));
	}
	float up_dot = clamp(v_world_normal.y, 0.0, 1.0);
	float rock_mask = 1.0 - smoothstep(0.62, 0.84, up_dot);
	float roots = clamp(UV2.x * (0.68 + 0.65 * patch), 0.0, 1.0);

	vec3 c_forest = sample_detail(tex_forest, uv * 1.00);
	vec3 c_meadow = c_forest;
	if (w.r + w.g > 0.01) {
		c_meadow = sample_detail(tex_meadow, uv * 1.10);
	}
	vec3 c_pine = c_forest;
	if (w.b > 0.01) {
		c_pine = texture(tex_pine, uv * 1.05).rgb;
	}
	vec3 c_pebble = c_forest;
	if (w.a + gravel + wear > 0.01) {
		c_pebble = texture(tex_pebble, uv * 1.35).rgb;
	}
	vec3 c_rock = c_forest;
	if (rock_mask + roots * moss > 0.01) {
		c_rock = texture(tex_rock, uv * 0.85).rgb;
	}

	c_meadow = mix(c_meadow * vec3(1.03, 1.10, 1.54), c_forest, litter);
	c_forest = mix(c_forest, c_meadow, 0.16 + 0.72 * moss);
	c_pine = mix(c_pine, c_forest, 0.4 + 0.4 * moss);
	vec3 col = c_meadow * w.r + c_forest * w.g + c_pine * w.b + c_pebble * w.a;

	// The low gravel shelf follows the actual stream cut, including bends.
	col = mix(col, c_pebble, gravel);

	// Worn earth between the cottage steps and the west end of the bridge.
	vec3 earth = mix(c_forest, c_pebble, 0.54) * vec3(1.72, 1.32, 0.90);
	col = mix(col, earth, wear * (0.94 - 0.15 * patch));
	// Folded grass catches warm light around a darker, flattened centre.
	if (bed > 0.0) {
		float stems = patch_noise(ground * vec2(11.0, 95.0) + vec2(0.0, grain * 6.0 + traces.g * 5.5));
		float rim = 4.0 * bed * (1.0 - bed);
		vec3 straw = mix(col * vec3(1.15, 0.93, 0.68), earth * vec3(1.52, 1.39, 0.81), 0.30 + 0.37 * stems);
		col = mix(col, straw * (0.51 + 0.56 * stems), bed);
		col += vec3(0.090, 0.063, 0.019) * rim * stems;
	}

	// Steep slopes expose mossy granite rock naturally
	col = mix(col, c_rock, rock_mask);

	// Gentle organic color variation (soft, no obvious stripes) + grounded storybook tone
	float macro_var = sin(v_world_pos.x * 0.11 + cos(v_world_pos.z * 0.09)) * cos(v_world_pos.z * 0.12 - sin(v_world_pos.x * 0.08));
	col *= mix(vec3(0.80, 0.90, 0.92), vec3(1.22, 1.16, 0.98), patch);
	col *= (0.95 + 0.06 * macro_var);

	// Sunlit new growth and little pockets of dry soil in the clearings.
	float meadow = w.r * (1.0 - max(wear, gravel)) * (1.0 - rock_mask);
	float growth = patch_noise(ground * 1.33 + patch * 0.7);
	float spring = max(0.0, 1.0 - season_summer - season_autumn - season_winter);
	col = mix(col, c_forest * vec3(1.17, 0.96, 0.84), meadow * (1.0 - smoothstep(0.1, 0.4, growth)) * 0.50);
	col *= mix(vec3(1.0), vec3(1.18, 1.11, 0.94), spring * meadow);
	col *= 1.0 + meadow * 0.35 * (growth - 0.5);
	// Summer deep lush woodland tone
	if (season_summer > 0.01) {
		vec3 lush_grade = col * vec3(0.62, 0.85, 0.97);
		col = mix(col, lush_grade, season_summer * (0.50 + 0.35 * w.r));
	}

	// Autumn warm golden-amber ground & leaf-litter tone
	if (season_autumn > 0.01) {
		vec3 warm_grade = vec3(col.r * 1.18 + 0.025, col.g * 0.90, col.b * 0.64);
		col = mix(col, warm_grade, season_autumn * (0.55 + 0.35 * w.r));
	}

	// Winter (even when sunny/clear): dormant cool grey-ochre turf + patchy morning hoarfrost
	float frost_mask = 0.0;
	if (season_winter > 0.01) {
		float lum = dot(col, vec3(0.299, 0.587, 0.114));
		vec3 dormant = mix(vec3(lum) * vec3(1.06, 1.01, 0.96), col * vec3(0.84, 0.80, 0.78), 0.38);
		col = mix(col, dormant, season_winter * (0.68 + 0.22 * w.r));
		float frost_up = smoothstep(0.70, 0.92, up_dot);
		float frost_above = smoothstep(water_level + 0.10, water_level + 0.45, v_world_pos.y);
		float frost_patch = smoothstep(0.34, 0.82, patch * 0.66 + growth * 0.22 + patch_noise(ground * 5.5) * 0.12);
		frost_mask = clamp(season_winter * frost_up * frost_above * frost_patch * 0.46 * (1.0 - wear * 0.65), 0.0, 0.46);
		vec3 hoarfrost = vec3(0.55, 0.60, 0.65);
		col = mix(col, hoarfrost, frost_mask);
	}

	// Stream bank dampness + global rain wetness
	float bank_damp = 1.0 - smoothstep(water_level - 0.12, water_level + 0.62, v_world_pos.y);
	// Water lingers in hollows and under crowns while exposed ridges dry first.
	float retained = wetness * (0.76 + 0.31 * UV2.y + 0.23 * roots + 0.16 * wear);
	float local_wet = clamp(max(bank_damp * 0.92, retained), 0.0, 1.0);
	col *= mix(vec3(1.0), vec3(0.58, 0.62, 0.67), local_wet);

	// Soft snowfall accumulation in linear space (modulated by terrain detail so it never looks like smooth plastic)
	float snow_mask = 0.0;
	if (snow_amount > 0.01) {
		float slope_ok = smoothstep(0.68, 0.90, up_dot);
		float above_water = smoothstep(water_level + 0.08, water_level + 0.42, v_world_pos.y);
		float detail_lum = dot(col, vec3(0.299, 0.587, 0.114));
		// Irregular snow line. Sheltered pockets persist as the snow retreats.
		float drift = 0.38 * patch + 0.27 * growth + 0.18 * patch_noise(ground * 4.4)
			+ 0.17 * UV2.y - 0.10 * wear;
		float snow_line = 0.72 - 0.66 * drift;
		snow_mask = smoothstep(snow_line - 0.23, snow_line + 0.31, snow_amount)
			* slope_ok * above_water * (0.82 + 0.12 * growth);
		vec3 snow_col = vec3(0.54, 0.57, 0.61) * (0.90 + 0.18 * detail_lum);
		col = mix(col, snow_col, snow_mask);
	}

	vec3 humus = mix(c_forest, c_rock * vec3(0.54, 0.83, 0.47), moss);
	if (season_autumn > 0.01) {
		humus = mix(humus, vec3(humus.r * 1.18 + 0.02, humus.g * 0.86, humus.b * 0.62), season_autumn * 0.72);
	}
	if (season_winter > 0.01) {
		float hlum = dot(humus, vec3(0.299, 0.587, 0.114));
		humus = mix(humus, vec3(hlum) * vec3(0.96, 0.93, 0.90), season_winter * 0.82);
	}
	float cover_mask = max(snow_mask, frost_mask * 0.85);
	col = mix(col, humus, roots * 0.68 * (1.0 - cover_mask) * (1.0 - wear));
	col *= 1.0 - 0.31 * roots;
	float edge_light = 0.18 + 0.62 * roots + 0.20 * w.g;
	float sun_patch = crown_opening(v_world_pos, TIME);
	vec3 dapple_tint = mix(vec3(0.95, 0.81, 0.52), vec3(0.76, 0.84, 0.94), season_winter);
	col *= 1.0 + clear_light * edge_light * (sun_patch - 0.30) * dapple_tint * 1.28;
	float pool = 0.0;
	if (standing_water > 0.01 && up_dot > 0.985 && snow_mask < 0.92) {
		float hollow = growth * 0.51 + patch * 0.23 + UV2.y * 0.26
			+ 0.14 * (patch_noise(ground * 5.9) - 0.5) + wear * 0.096;
		float level = 0.887 - 0.155 * standing_water;
		pool = smoothstep(level - 0.048, level + 0.022, hollow) * smoothstep(0.985, 0.999, up_dot)
			* smoothstep(0.0, 0.22, standing_water) * (1.0 - smoothstep(0.0, 0.92, snow_mask))
			* smoothstep(0.07, 0.25, v_world_pos.y - water_level) * (1.0 - roots * 0.78);
		if (pool > 0.001) {
			vec3 drop = rain_ripples(ground, TIME);
			vec3 ripple_n = normalize(vec3(drop.x * 0.21, 1.0, drop.y * 0.21));
			NORMAL = normalize(mix(NORMAL, mat3(VIEW_MATRIX) * ripple_n, pool));
			float grazing = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 2.0);
			vec3 reflected = vec3(0.15, 0.215, 0.255) * (0.59 + 0.29 * sun_patch + 0.24 * patch);
			col = mix(col, reflected, pool * (0.30 + 0.54 * grazing));
			col += vec3(0.18, 0.22, 0.25) * drop.z * pool;
		}
	}
	float g_luma = dot(col, vec3(0.30, 0.59, 0.11));
	vec2 g_grad = vec2(dFdx(g_luma), dFdy(g_luma));
	NORMAL = normalize(NORMAL + vec3(g_grad.x, -g_grad.y, 0.0) * (0.18 * (1.0 - pool) * (1.0 - snow_mask * 0.80)));
	vec3 print_depth = impressions(ground, snow_mask, local_wet);
	print_depth *= (1.0 - pool) * (1.0 - rock_mask) * smoothstep(water_level, water_level + 0.055, v_world_pos.y);
	vec2 slope = vec2(dFdx(print_depth.x + print_depth.y), dFdy(print_depth.x + print_depth.y));
	NORMAL = normalize(NORMAL + vec3(slope.x, -slope.y, 0.0) * 0.52);
	col = mix(col, col * vec3(0.29, 0.38, 0.48), print_depth.x);
	col = mix(col, vec3(0.024, 0.010, 0.004), print_depth.y);
	col *= 1.0 + 0.23 * print_depth.z;
	ALBEDO = col;

	float base_rough = mix(0.92, 0.78, w.a);
	base_rough = mix(base_rough, 0.86, rock_mask);
	base_rough = mix(base_rough, 0.28, local_wet * 0.85);
	base_rough = mix(base_rough, 0.80, frost_mask);
	base_rough = mix(base_rough, 0.90, snow_mask);
	ROUGHNESS = mix(clamp(base_rough, 0.18, 0.95), 0.04, pool);
	SPECULAR = mix(mix(mix(mix(0.18, 0.54, local_wet), 0.30, frost_mask), 0.12, snow_mask), 0.78, pool);
}
