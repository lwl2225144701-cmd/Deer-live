shader_type canvas_item;

uniform sampler2D albedo_tex : filter_linear_mipmap, repeat_enable;
uniform vec3 tint_color = vec3(1.0, 1.0, 1.0);
uniform float opacity : hint_range(0.0, 1.0) = 1.0;

void fragment() {
	vec2 mirrored = abs(fract(UV * 0.5) * 2.0 - 1.0);
	vec4 tex = texture(albedo_tex, mirrored);
	COLOR = vec4(tex.rgb * tint_color * COLOR.rgb, tex.a * COLOR.a * opacity);
}
