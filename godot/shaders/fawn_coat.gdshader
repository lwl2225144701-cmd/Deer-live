shader_type spatial;
render_mode diffuse_burley;

uniform sampler2D coat : source_color, filter_linear_mipmap_anisotropic;
uniform float wetness = 0.0;

void fragment() {
	vec3 hair = texture(coat, UV).rgb;
	// Fine warm guard hairs catch grazing light. Wet fur lies flatter and darkens.
	float grazing = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 3.0);
	float dry = 1.0 - wetness;
	ALBEDO = hair * vec3(1.07, 0.97, 0.89) * mix(0.73, 1.0, dry);
	ROUGHNESS = mix(0.51, 0.88, dry);
	SPECULAR = mix(0.32, 0.18, dry);
	RIM = (0.16 + 0.43 * grazing) * dry;
	RIM_TINT = 0.78;
	BACKLIGHT = hair * vec3(0.32, 0.22, 0.13) * grazing * dry;
}
