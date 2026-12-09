shader_type canvas_item;
render_mode blend_mul;

// Soft radial elliptical contact shadow in deep olive-brown (#383B1B) using true multiply blending.
// Edge fades smoothly to pure white (1.0) so multiply produces zero hard seam.

uniform vec3 shadow_color = vec3(0.2196, 0.2314, 0.1059); // #383B1B
uniform float center_alpha : hint_range(0.0, 1.0) = 0.43;

void fragment() {
	vec2 p = UV * 2.0 - 1.0;
	float d = length(p);
	float falloff = smoothstep(1.0, 0.06, d);
	falloff = falloff * falloff;
	float a = falloff * center_alpha;
	COLOR = vec4(mix(vec3(1.0), shadow_color, a), 1.0);
}
