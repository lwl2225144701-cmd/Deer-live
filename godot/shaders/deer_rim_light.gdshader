shader_type canvas_item;

// Painterly sunlit inner rim & subtle meadow bounce light on the fawn
// (removes the synthetic outer white sticker halo so watercolor edges blend into the grass).

uniform vec4 rim_color = vec4(1.0, 0.945, 0.78, 0.24);
uniform vec2 light_offset_px = vec2(1.4, 1.4);
uniform float rim_strength : hint_range(0.0, 1.5) = 1.0;
uniform float brighten : hint_range(0.9, 1.2) = 1.015;

void fragment() {
	vec4 base = texture(TEXTURE, UV);
	vec2 step_uv = light_offset_px * TEXTURE_PIXEL_SIZE;

	// Soft inner upper-left sunlit catch-light along the fawn's back & ear rim (no outer sticker halo)
	float ul_neighbor = texture(TEXTURE, UV - step_uv * 1.15).a;
	float inner_rim = clamp(base.a - ul_neighbor, 0.0, 1.0) * rim_color.a * 0.65 * rim_strength;

	// Very subtle warm-sage meadow bounce light near the lower legs/belly so the fawn sits in the grass
	float ground_factor = smoothstep(0.62, 0.96, UV.y);
	vec3 meadow_bounce = vec3(0.651, 0.702, 0.596); // #A6B398 sage green
	vec3 grounded_rgb = mix(base.rgb, base.rgb * 0.96 + meadow_bounce * 0.04, ground_factor * 0.32 * clamp(rim_strength, 0.25, 1.0));

	vec3 fg_rgb = clamp(grounded_rgb * mix(1.0, brighten, rim_strength) + rim_color.rgb * inner_rim, 0.0, 1.0);
	COLOR = vec4(fg_rgb, base.a) * COLOR;
}
