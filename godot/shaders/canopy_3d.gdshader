shader_type spatial;
render_mode cull_disabled, alpha_to_coverage, diffuse_burley;

#include "res://shaders/woodland_wind.gdshaderinc"

instance uniform float canopy_response = 1.0;
instance uniform float canopy_delay = 0.0;
instance uniform float sightline_fade = 0.0;
uniform float flexibility = 0.06;
uniform float autumn_tint = 1.0;
uniform float leaf_drop = 0.0;
varying float retention;
varying float tree_tone;
varying float leaf_light;

void vertex() {
	vec3 world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	// Anchor clusters before wind displacement. Evergreen needles do not shed.
	tree_tone = 0.5 + 0.5 * sin(dot(MODEL_MATRIX[3].xz, vec2(8.13, 11.63)));
	retention = 0.50 + 0.25 * sin(dot(world, vec3(3.8, 2.1, 1.7)))
		+ 0.25 * sin(dot(world, vec3(-1.9, 3.3, 4.1)));
	float height = max(VERTEX.y, 0.0);
	float bend = smoothstep(0.0, 0.55, height) * (0.46 + 0.54 * smoothstep(1.0, 6.0, height));
	vec2 air = woodland_wind(world.xz, TIME - canopy_delay);
	float flutter = sin(dot(world, vec3(3.8, 1.7, 2.1)) - TIME * 3.5);
	vec3 sway = vec3(air.x, 0.12 * flutter * length(air), air.y);
	VERTEX += transpose(mat3(MODEL_MATRIX)) * sway * flexibility * bend * canopy_response;
	leaf_light = 0.82 + 0.24 * smoothstep(0.0, 5.0, height) + 0.09 * sin(world.x * 1.7 + world.z);
}

uniform sampler2D leaf_texture : source_color, filter_linear_mipmap_anisotropic;
uniform vec4 tint : source_color = vec4(1.0);

void fragment() {
	vec4 leaf = texture(leaf_texture, UV);
	// Remove the bright matte in partially covered texels before lighting.
	float edge = 1.0 - smoothstep(0.35, 0.94, leaf.a);
	vec3 pigment = mix(leaf.rgb, leaf.rgb * vec3(0.25, 0.33, 0.19), edge);
	vec3 leaf_color = pigment * tint.rgb * leaf_light;
	// Summer: fresh tender shoots in spring; deep rich woodland canopy in summer
	vec3 spring_col = leaf_color * vec3(1.10, 1.14, 0.84) + vec3(0.022, 0.030, 0.004) * retention;
	vec3 summer_col = leaf_color * vec3(0.46, 0.72, 0.56);
	leaf_color = mix(leaf_color, spring_col, woodland_season.x * 0.74);
	leaf_color = mix(leaf_color, summer_col, woodland_season.y * 0.88);
	// Autumn: golden-amber & russet deciduous foliage (pines stay evergreen via low autumn_tint)
	vec3 russet = leaf_color.g * mix(vec3(1.63, 1.03, 0.20), vec3(1.32, 0.34, 0.105),
		0.65 * tree_tone + 0.35 * retention);
	leaf_color = mix(leaf_color, russet, max(woodland_weather.y, woodland_season.z) * autumn_tint);
	// Winter (even without snow): dormant ash-brown twigs on deciduous trees + cool slate-frost on evergreens
	float deciduous = clamp(autumn_tint, 0.0, 1.0);
	vec3 winter_decid = vec3(leaf_color.r * 0.76 + 0.06, leaf_color.g * 0.62 + 0.05, leaf_color.b * 0.60 + 0.05);
	vec3 winter_pine = mix(leaf_color * vec3(0.76, 0.84, 0.90), vec3(0.46, 0.52, 0.56), 0.24);
	vec3 winter_col = mix(winter_pine, winter_decid, deciduous);
	leaf_color = mix(leaf_color, winter_col, woodland_season.w * 0.88);
	// Frost rim on winter crown tops + snowfall accumulation
	float frost_cover = woodland_season.w * 0.28 * smoothstep(0.88, 1.12, leaf_light);
	float snow_cover = woodland_weather.z * smoothstep(0.84, 1.1, leaf_light);
	float cover = clamp(max(frost_cover, snow_cover), 0.0, 0.92);
	float tip_glow = smoothstep(0.65, 1.15, leaf_light);
	ALBEDO = mix(leaf_color * (1.0 - 0.19 * woodland_weather.w), vec3(0.54, 0.59, 0.63), cover);
	BACKLIGHT = ALBEDO * mix(vec3(0.28, 0.34, 0.10), vec3(0.10, 0.12, 0.14), woodland_season.w) * tip_glow;
	ROUGHNESS = mix(0.84, 0.36, woodland_weather.w * (1.0 - cover));
	SPECULAR = mix(0.14, 0.42, woodland_weather.w * (1.0 - cover));
	float shed = leaf_drop * dot(woodland_season, vec4(0.19, 0.0, 0.28, 1.0));
	float coverage = smoothstep(shed - 0.17, shed + 0.04, retention);
	ALPHA = leaf.a * tint.a * coverage * (1.0 - sightline_fade * 0.86);
	// Deciduous crowns thin out noticeably in winter, and dissolve smoothly when blocking the camera
	ALPHA_SCISSOR_THRESHOLD = clamp(0.40 + woodland_season.w * deciduous * 0.28 + sightline_fade * 0.50, 0.0, 0.97);
	ALPHA_ANTIALIASING_EDGE = 0.22;
	ALPHA_TEXTURE_COORDINATE = UV * vec2(textureSize(leaf_texture, 0));
}
