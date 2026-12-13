shader_type spatial;
render_mode diffuse_burley;

void fragment() {
	// A dark iris under a curved, wet cornea reflecting the sky overhead.
	vec3 reflected = mat3(INV_VIEW_MATRIX) * reflect(-VIEW, NORMAL);
	float sky = smoothstep(0.18, 0.72, reflected.y);
	float glint = smoothstep(0.88, 0.995, dot(reflected, normalize(vec3(-0.36, 0.82, 0.47))));
	ALBEDO = vec3(0.024, 0.010, 0.004) + sky * vec3(0.065, 0.083, 0.10) + glint * 0.84;
	ROUGHNESS = 0.10;
	SPECULAR = 0.72;
}
