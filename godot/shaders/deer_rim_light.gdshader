shader_type canvas_item;

// Subtle warm-gold upper-left rim highlight & soft outer glow on the fawn
// (matches CSS drop-shadow(-1px -1px 2px rgba(255, 240, 190, 0.4)) + gentle sunlit focus).

uniform vec4 rim_color = vec4(1.0, 0.9412, 0.7451, 0.42); // rgba(255, 240, 190, 0.42)
uniform vec2 light_offset_px = vec2(1.8, 1.8);            // Sample shifted (+x,+y) so halo lands top-left (-x,-y)
uniform float rim_strength : hint_range(0.0, 1.5) = 1.0;
uniform float brighten : hint_range(0.9, 1.2) = 1.04;

void fragment() {
	vec4 base = texture(TEXTURE, UV);
	vec2 step_uv = light_offset_px * TEXTURE_PIXEL_SIZE;

	// Outer soft drop-shadow shifted upper-left (-1px, -1px)
	float halo_a = 0.0;
	halo_a += texture(TEXTURE, UV + step_uv).a * 0.42;
	halo_a += texture(TEXTURE, UV + step_uv * 1.75).a * 0.24;
	halo_a += texture(TEXTURE, UV + vec2(step_uv.x * 1.4, 0.0)).a * 0.17;
	halo_a += texture(TEXTURE, UV + vec2(0.0, step_uv.y * 1.4)).a * 0.17;
	float outer_halo = clamp(halo_a * (1.0 - base.a), 0.0, 1.0) * rim_color.a * rim_strength;

	// Inner upper-left edge sunlit catch-light
	float ul_neighbor = texture(TEXTURE, UV - step_uv * 1.1).a;
	float inner_rim = clamp(base.a - ul_neighbor, 0.0, 1.0) * rim_color.a * 0.55 * rim_strength;

	vec3 fg_rgb = clamp(base.rgb * mix(1.0, brighten, rim_strength) + rim_color.rgb * inner_rim, 0.0, 1.0);
	float out_a = clamp(base.a + outer_halo, 0.0, 1.0);
	vec3 out_rgb = out_a > 0.001
		? (fg_rgb * base.a + rim_color.rgb * outer_halo) / out_a
		: rim_color.rgb;
	COLOR = vec4(out_rgb, out_a) * COLOR;
}
