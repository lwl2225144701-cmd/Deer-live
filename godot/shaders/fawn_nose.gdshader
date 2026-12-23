shader_type spatial;
render_mode diffuse_burley;

void fragment() {
	vec2 p = UV * 2.0 - 1.0;
	vec2 nostril = vec2(abs(p.x) - 0.61 - p.y * 0.23, p.y - 0.1);
	float hollow = 1.0 - smoothstep(0.62, 1.17, length(nostril * vec2(5.8, 2.65)));
	float groove = (1.0 - smoothstep(0.01, 0.075, abs(p.x))) * (1.0 - smoothstep(-0.52, 0.02, p.y));
	float shadow = max(hollow, 0.65 * groove);
	ALBEDO = mix(COLOR.rgb, vec3(0.0015, 0.0007, 0.0005), shadow);
	SPECULAR = mix(0.30, 0.02, shadow);
	ROUGHNESS = mix(0.34, 0.91, shadow);
}
