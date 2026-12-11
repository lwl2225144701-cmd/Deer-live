shader_type spatial;
render_mode blend_mix, depth_draw_opaque, cull_back, diffuse_burley, specular_schlick_ggx;

uniform sampler2D tex_meadow : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_forest : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_pine   : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_pebble : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D tex_rock   : source_color, filter_linear_mipmap_anisotropic, repeat_enable;

uniform float tile_scale : hint_range(0.05, 1.0) = 0.24;
uniform float water_level = -0.22;
uniform float season_autumn : hint_range(0.0, 1.0) = 0.0;
uniform float snow_amount   : hint_range(0.0, 1.0) = 0.0;
uniform float wetness       : hint_range(0.0, 1.0) = 0.0;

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
	// Dual-scale sampling eliminates visible texture tiling across large slopes
	vec3 near_col = texture(tex, uv).rgb;
	vec3 far_col  = texture(tex, uv * 0.37 + vec2(0.19, 0.43)).rgb;
	return mix(near_col, far_col, 0.32);
}

void fragment() {
	vec2 uv = v_world_pos.xz * tile_scale;

	vec3 c_meadow = sample_detail(tex_meadow, uv * 1.10);
	vec3 c_forest = sample_detail(tex_forest, uv * 1.00);
	vec3 c_pine   = sample_detail(tex_pine,   uv * 1.05);
	vec3 c_pebble = sample_detail(tex_pebble, uv * 1.35);
	vec3 c_rock   = sample_detail(tex_rock,   uv * 0.85);

	vec4 w = max(v_splat, vec4(0.0));
	float wsum = max(w.r + w.g + w.b + w.a, 0.0001);
	w /= wsum;

	vec3 col = c_meadow * w.r + c_forest * w.g + c_pine * w.b + c_pebble * w.a;

	// Steep slopes expose mossy granite rock naturally
	float up_dot = clamp(v_world_normal.y, 0.0, 1.0);
	float rock_mask = smoothstep(0.84, 0.62, up_dot);
	col = mix(col, c_rock, rock_mask);

	// Subtle macro color variation so broad grass/soil never feels uniform
	float macro_var = sin(v_world_pos.x * 0.17 + 0.6) * cos(v_world_pos.z * 0.19 - 0.4);
	col *= (0.95 + 0.08 * macro_var);

	// Autumn warm foliage/ground tint
	if (season_autumn > 0.01) {
		vec3 warm_grade = vec3(col.r * 1.14 + 0.03, col.g * 0.94, col.b * 0.74);
		col = mix(col, warm_grade, season_autumn * (0.45 + 0.35 * w.r));
	}

	// Stream bank dampness + global rain wetness
	float bank_damp = 1.0 - smoothstep(water_level - 0.12, water_level + 0.62, v_world_pos.y);
	float local_wet = clamp(max(bank_damp * 0.92, wetness * 0.75), 0.0, 1.0);
	col = mix(col, col * vec3(0.56, 0.58, 0.60), local_wet * 0.68);

	// Winter snow accumulation on upward-facing surfaces above water
	float snow_mask = 0.0;
	if (snow_amount > 0.01) {
		float slope_ok = smoothstep(0.66, 0.88, up_dot);
		float above_water = smoothstep(water_level + 0.06, water_level + 0.38, v_world_pos.y);
		float grain = fract(sin(dot(floor(v_world_pos.xz * 2.5), vec2(12.9898, 78.233))) * 43758.5453);
		snow_mask = clamp(snow_amount * slope_ok * above_water * (0.85 + 0.25 * grain), 0.0, 0.92);
		vec3 snow_col = vec3(0.91, 0.94, 0.98);
		col = mix(col, snow_col, snow_mask);
	}

	ALBEDO = col;

	float base_rough = mix(0.88, 0.74, w.a);
	base_rough = mix(base_rough, 0.82, rock_mask);
	base_rough = mix(base_rough, 0.22, local_wet * 0.85);
	base_rough = mix(base_rough, 0.62, snow_mask);
	ROUGHNESS = clamp(base_rough, 0.15, 0.96);
	SPECULAR = mix(0.32, 0.62, local_wet);

	// Screen-space luminance micro-bump normal perturbation for crisp soil/pebble/rock relief
	float lum = dot(col, vec3(0.299, 0.587, 0.114));
	float dx = dFdx(lum);
	float dy = dFdy(lum);
	float bump_strength = mix(1.35, 0.35, snow_mask);
	vec3 perturbed = normalize(vec3(-dx * bump_strength, -dy * bump_strength, 1.0));
	NORMAL_MAP = perturbed * 0.5 + 0.5;
	NORMAL_MAP_DEPTH = 0.65;
}
