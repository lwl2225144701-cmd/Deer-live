shader_type canvas_item;

uniform sampler2D grain_tex : filter_linear, repeat_enable;
uniform sampler2D screen_tex : hint_screen_texture, filter_linear;
uniform float strength : hint_range(0.0, 1.0) = 0.22;
uniform vec2 tile_px = vec2(512.0, 512.0);

void fragment() {
	vec3 base = texture(screen_tex, SCREEN_UV).rgb;
	vec2 uv = FRAGCOORD.xy / tile_px;
	float g = texture(grain_tex, uv).r;
	vec3 low = base - (1.0 - 2.0 * g) * base * (1.0 - base);
	vec3 high = base + (2.0 * g - 1.0) * (sqrt(max(base, vec3(0.0001))) - base);
	vec3 blended = mix(high, low, step(g, 0.5));
	COLOR = vec4(mix(base, blended, strength), 1.0);
}
