shader_type spatial;
render_mode diffuse_burley;

uniform sampler2D coat : source_color, filter_linear_mipmap_anisotropic;
uniform float wetness = 0.0;

void fragment() {
	vec3 hair = texture(coat, UV).rgb;
	float dry = 1.0 - wetness;
	// Procedural anisotropic fur-grain micro-normal for soft tactile coat texture.
	vec2 fur_uv = UV * vec2(120.0, 42.0);
	float grain = sin(fur_uv.x + sin(fur_uv.y * 1.7) * 2.2) * 0.5 + 0.5;
	float luma = dot(hair, vec3(0.30, 0.59, 0.11)) + grain * 0.08;
	NORMAL = normalize(NORMAL + vec3(dFdx(luma), dFdy(luma), 0.0) * (0.04 * dry));
	// Warm golden velvet guard hairs catch backlit rim; wet fur lies sleek and darkens.
	float grazing = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 2.8);
	ALBEDO = hair * vec3(1.05, 0.95, 0.86) * mix(0.66, 1.0, dry);
	ROUGHNESS = mix(0.38, 0.86, dry);
	SPECULAR = mix(0.42, 0.18, dry);
	RIM = (0.18 + 0.42 * grazing) * dry;
	RIM_TINT = 0.86;
	BACKLIGHT = hair * vec3(0.44, 0.26, 0.12) * grazing * dry;
}
