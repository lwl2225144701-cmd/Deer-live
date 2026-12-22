shader_type spatial;
render_mode diffuse_burley;

uniform sampler2D coat : source_color, filter_linear_mipmap_anisotropic;
uniform float maturity = 0.0;
uniform float wetness = 0.0;

void fragment() {
	vec3 hair = texture(coat, UV).rgb * COLOR.rgb;
	if (maturity > 0.0 && UV2.y > 1.5) {
		vec2 ear = UV2 - vec2(0.0, 3.0);
		float edge = length(ear);
		float ivory = smoothstep(0.53, 0.79, edge) * (1.0 - smoothstep(0.82, 0.99, edge));
		vec3 pinna = mix(vec3(0.52, 0.24, 0.138), vec3(0.19, 0.066, 0.022), smoothstep(0.63, 1.02, edge));
		pinna += vec3(0.31, 0.24, 0.16) * ivory;
		hair = mix(hair, pinna, 0.81 * smoothstep(-1.03, -0.64, ear.y));
	} else if (maturity > 0.0 && UV2.y > 0.83 && UV2.x > 0.24) {
		// Tangent coordinates on the unposed head. Preserve the original fur grain.
		vec2 p = (UV2 - vec2(0.372, 0.965)) * vec2(28.0, 47.0);
		p.y += p.x * 0.18;
		float brow = length(p * vec2(0.83, 0.76));
		float cream = smoothstep(0.81, 1.14, brow) * (1.0 - smoothstep(1.14, 1.80, brow));
		float chin = smoothstep(0.377, 0.46, UV2.x) * (1.0 - smoothstep(0.86, 0.894, UV2.y));
		float mask = smoothstep(0.83, 0.855, UV2.y) * smoothstep(0.24, 0.30, UV2.x);
		hair += vec3(0.41, 0.295, 0.164) * (cream * 0.38 + 0.68 * chin) * mask * maturity;
	}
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
