shader_type canvas_item;

uniform float edge_fade : hint_range(0.01, 0.4) = 0.13;

void fragment() {
	vec4 tex = texture(TEXTURE, UV);
	float fx = smoothstep(0.0, edge_fade, UV.x) * smoothstep(1.0, 1.0 - edge_fade, UV.x);
	float fy = smoothstep(0.0, edge_fade, UV.y) * smoothstep(1.0, 1.0 - edge_fade, UV.y);
	COLOR = vec4(tex.rgb * COLOR.rgb, tex.a * COLOR.a * fx * fy);
}
