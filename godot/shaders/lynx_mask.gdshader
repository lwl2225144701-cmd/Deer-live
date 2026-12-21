shader_type spatial;
render_mode diffuse_burley;

uniform sampler2D markings : source_color, filter_linear_mipmap_anisotropic;
uniform sampler2D fur : source_color, filter_linear_mipmap_anisotropic;

void fragment() {
	// UV2 wraps around the temples, spine and fronts of the legs. Blend in
	// bind space so the rosettes follow the skin through crouch and extension.
	vec3 mask = texture(markings, UV).rgb;
	vec3 coat = texture(fur, UV2).rgb;
	ALBEDO = mix(mask, coat, COLOR.a) * COLOR.rgb;
	ROUGHNESS = 0.87;
	SPECULAR = 0.19;
	// A little diffuse grazing light at the outline of the winter coat.
	RIM = 0.17;
	RIM_TINT = 0.85;
}
