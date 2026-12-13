shader_type spatial;
render_mode unshaded, cull_disabled, depth_draw_never, shadows_disabled;

uniform bool rain = false;
uniform bool snow = false;

void vertex() {
	vec3 origin = (VIEW_MATRIX * MODEL_MATRIX[3]).xyz;
	vec3 axis = rain ? mat3(VIEW_MATRIX) * vec3(0.12, 1.0, -0.05) : vec3(0.0, 1.0, 0.0);
	vec3 across = vec3(normalize(vec2(axis.y, -axis.x)), 0.0);
	MODELVIEW_MATRIX = mat4(vec4(across, 0.0), vec4(axis, 0.0),
		vec4(0.0, 0.0, 1.0, 0.0), vec4(origin, 1.0));
}

void fragment() {
	vec2 p = UV * 2.0 - 1.0;
	float fade = smoothstep(2.8, 7.0, -VERTEX.z);
	float density = rain ? (1.0 - smoothstep(0.05, 1.0, abs(p.x))) * (1.0 - p.y * p.y)
		: exp(-4.8 * dot(p, p));
	if (snow) {
		density = 1.0 - smoothstep(0.035, 0.84, dot(p,p));
	}
	ALBEDO = rain ? vec3(0.58, 0.71, 0.78) : vec3(1.65, 1.38, 0.66);
	if (snow) ALBEDO = vec3(0.96, 0.98, 1.0);
	ALPHA = density * fade * (rain ? 0.31 : 0.68);
}
