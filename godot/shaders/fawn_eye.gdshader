shader_type spatial;
render_mode diffuse_burley;

uniform bool shaped = false;

void fragment() {
	// A dark iris under a curved, wet cornea reflecting the sky overhead.
	vec3 reflected = mat3(INV_VIEW_MATRIX) * reflect(-VIEW, NORMAL);
	float sky = smoothstep(0.55, 0.97, reflected.y);
	float glint = smoothstep(0.91, 0.997, dot(reflected, normalize(vec3(-0.36, 0.82, 0.47))));
	vec3 iris = vec3(0.024, 0.010, 0.004);
	float lid = 0.0;
	if (shaped) {
		vec2 eye = 2.0 * UV - 1.0;
		float radius = length(eye * vec2(1.46, 0.96));
		float pupil = 1.0 - smoothstep(0.86, 1.02, length(eye * vec2(1.75, 2.20)));
		float honey = smoothstep(0.17, 0.83, radius) * (1.0 - smoothstep(0.84, 1.03, radius));
		iris = mix(vec3(0.021, 0.008, 0.004), vec3(0.082, 0.028, 0.009), honey);
		iris = mix(iris, vec3(0.003, 0.001, 0.001), pupil);
		iris *= 1.0 - smoothstep(0.08, 0.93, eye.y) * 0.78;
		float upper = dot(NORMAL, normalize(vec3(-0.28, 0.31, 0.91)));
		glint = max(glint * 0.21, smoothstep(0.993, 0.999, upper) * 0.66);
		sky *= 0.63;
		lid = smoothstep(0.93, 1.04, length(eye * vec2(1.0, 1.0 + 0.34 * eye.x * eye.x)));
	}
	ALBEDO = mix(iris + sky * vec3(0.026, 0.022, 0.017) + glint * 0.84, COLOR.rgb, lid);
	ROUGHNESS = mix(0.10, 0.74, lid);
	SPECULAR = mix(0.40, 0.15, lid);
}
