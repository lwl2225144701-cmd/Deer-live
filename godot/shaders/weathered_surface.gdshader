shader_type spatial;
render_mode diffuse_burley, specular_schlick_ggx;

uniform sampler2D albedo_map : source_color, hint_default_white, filter_linear_mipmap_anisotropic;
uniform vec4 tint : source_color = vec4(1.0);
uniform float dry_roughness = 0.85;
uniform float shelter = 0.0;
uniform float snow_amount = 0.0;
uniform float wetness = 0.0;
uniform float water_level = -0.22;
varying vec3 world;
varying float up;

void vertex() {
	world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	up = (MODEL_NORMAL_MATRIX * NORMAL).y;
}

void fragment() {
	vec3 base = texture(albedo_map, UV).rgb * tint.rgb * 0.84;
	float luma = dot(base, vec3(0.30, 0.59, 0.11));
	float exposed = smoothstep(-0.12, 0.65, up);
	float wet = wetness * mix(0.25, 1.0, exposed);
	vec3 surface = base * (1.0 - 0.28 * wet);
	float snow = 0.0;
	if (snow_amount > 0.001 && up > 0.12) {
		float broken = 0.5 + 0.23 * sin(dot(world,vec3(4.0,0.7,2.1))) + 0.17 * cos(world.z * 9.7 + world.x * 3.6);
		float fine = dot(base, vec3(0.3,0.6,0.1));
		float threshold = 0.57 - 0.41 * broken - 0.16 * fine + 0.26 * (1.0 - up);
		snow = smoothstep(threshold - 0.13, threshold + 0.28, snow_amount);
		snow *= smoothstep(0.26, 0.74, up) * smoothstep(water_level, water_level + 0.15, world.y);
		snow *= 1.0 - shelter * (1.0 - smoothstep(0.83, 0.99, up));
		snow *= 0.94 + 0.06 * sin(dot(world, vec3(13.3, 7.1, 9.4))) * cos(world.z * 19.1);
		surface = mix(surface, vec3(0.60, 0.66, 0.72) * (0.83 + 0.18 * broken + 0.23 * fine), snow * 0.94);
	}
	// Subtle relief without screen-space sandpaper grit; deeper soft crevice AO.
	NORMAL = normalize(NORMAL + vec3(dFdx(luma), dFdy(luma), 0.0) * (0.18 * (1.0 - snow * 0.85)));
	float crevice = 0.68 + 0.32 * smoothstep(0.10, 0.70, luma);
	surface *= mix(crevice, 1.0, snow);
	ALBEDO = surface;
	ROUGHNESS = mix(mix(dry_roughness, 0.28, wet), 0.92, snow);
	SPECULAR = mix(mix(0.20, 0.52, wet), 0.14, snow);
}
