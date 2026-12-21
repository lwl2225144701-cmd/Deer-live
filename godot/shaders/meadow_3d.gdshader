shader_type spatial;
render_mode cull_disabled, diffuse_burley;
#include "res://shaders/woodland_wind.gdshaderinc"
#include "res://shaders/woodland_traces.gdshaderinc"

varying float lightness;
varying float height;
// World xz, age in seconds, pressure. UV2 stores the root shared by the blade.
uniform vec4 hoofprints[12];
uniform int print_count = 0;
uniform vec2 body_center = vec2(-100.0);

void vertex() {
	vec3 world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	height = UV.y;
	lightness = 0.5 + 0.26 * sin(world.x * 1.1 + world.z * 0.8) + 0.24 * sin(world.z * 2.4 - world.x * 0.43);
	vec2 wind = woodland_wind(world.xz, TIME);
	float flex = height * height;
	vec3 bend = vec3(wind.x, 0.0, wind.y) * 0.15 * flex;
	float season_h = 1.18 + 0.56 * woodland_season.y - 0.08 * woodland_season.z - 0.42 * woodland_season.w;
	VERTEX.y *= season_h * (1.0 - 0.48 * woodland_weather.z);
	VERTEX += transpose(mat3(MODEL_MATRIX)) * bend;
	VERTEX.y *= 1.0 - 0.26 * length(wind) * flex;
	vec2 root = (MODEL_MATRIX * vec4(UV2.x, 0.0, UV2.y, 1.0)).xz;
	vec2 traces = trace_pressure(root);
	float track = smoothstep(0.08, 0.90, traces.r);
	float bed = smoothstep(0.0, 0.85, traces.g);
	VERTEX.y *= 1.0 - max(track * 0.91, bed * 0.85);
	VERTEX.xz += vec2(0.12, 0.04) * bed * height;
	lightness *= 1.0 - track * 0.30;
	vec2 away = root - body_center;
	if (dot(away, away) < 28.0) {
		float pressure = 0.48 * (1.0 - smoothstep(0.06, 0.44, length(away)));
		for (int i = 0; i < print_count; i++) {
			vec4 mark = hoofprints[i];
			vec2 d = root - mark.xy;
			float recovery = 1.0 - smoothstep(0.08, 1.15, mark.z);
			float hit = mark.w * recovery * (1.0 - smoothstep(0.002, 0.115, dot(d, d)));
			if (hit > pressure) {
				pressure = hit;
				away = d;
			}
		}
		// Rotate the upper blade outward, keeping the stem rooted and its length bounded.
		float tilt = 1.19 * pressure * height;
		vec2 push = away * inversesqrt(dot(away, away) + 0.0005);
		mat3 axes = mat3(normalize(MODEL_MATRIX[0].xyz), vec3(0,1,0), normalize(MODEL_MATRIX[2].xyz));
		VERTEX.xz += (transpose(axes) * vec3(push.x, 0.0, push.y)).xz * sin(tilt) * VERTEX.y;
		VERTEX.y *= cos(tilt);
		lightness *= 1.0 - 0.18 * pressure;
	}
}

void fragment() {
	vec3 base = mix(vec3(0.062, 0.088, 0.024), vec3(0.135, 0.165, 0.043), lightness);
	vec3 tip = mix(vec3(0.19, 0.30, 0.075), vec3(0.48, 0.45, 0.14), lightness);
	vec3 pigment = mix(base, tip, height);
	pigment *= mix(0.45, 1.08, smoothstep(0.0, 0.88, height));
	// Summer: deeper, lusher woodland emerald
	vec3 summer_p = pigment * vec3(0.56, 0.84, 0.80);
	pigment = mix(pigment, summer_p, woodland_season.y * 0.88);
	// Autumn: golden-ochre dry blades
	pigment = mix(pigment, pigment * vec3(1.36, 0.84, 0.58), max(woodland_weather.y, woodland_season.z));
	// Winter (even when clear): withered straw-grey blades with pale frost tips
	vec3 winter_base = vec3(0.19, 0.18, 0.16) * (0.80 + 0.30 * lightness);
	vec3 winter_tip = vec3(0.44, 0.43, 0.40) * (0.85 + 0.25 * lightness);
	vec3 winter_p = mix(winter_base, winter_tip, height);
	pigment = mix(pigment, winter_p, woodland_season.w * 0.90);
	float frost_tip = woodland_season.w * 0.34 * smoothstep(0.45, 1.0, height);
	float snow_tip = woodland_weather.z * height;
	ALBEDO = mix(pigment * (1.0 - woodland_weather.w * 0.24), vec3(0.58, 0.63, 0.66), clamp(max(frost_tip, snow_tip), 0.0, 0.90));
	BACKLIGHT = ALBEDO * mix(0.32, 0.10, woodland_season.w) * height;
	SPECULAR = mix(0.16, 0.46, woodland_weather.w);
	ROUGHNESS = mix(0.78, 0.32, woodland_weather.w * (1.0 - snow_tip));
}
