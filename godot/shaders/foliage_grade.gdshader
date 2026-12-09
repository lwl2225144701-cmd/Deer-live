shader_type canvas_item;

// Unified foliage warm-olive grading + root-anchored gentle breeze horizontal shear (skewX).
// Keeps roots pinned at VERTEX.y == 0 while canopy sways gently by ±0.8 deg (4–6s staggered period).

uniform bool grade_enabled = true;
uniform vec3 tint_color = vec3(0.8745, 0.8510, 0.6902); // #DFD9B0
uniform float tint_mix : hint_range(0.0, 1.0) = 0.72;
uniform float brightness = 0.94;
uniform float contrast = 1.13;
uniform float saturation = 1.22;
uniform float hue_shift_deg = -4.0;

uniform float skew_deg = 0.8;        // Horizontal shear amplitude in degrees (±0.8 deg)
uniform float sway_period = 5.0;     // Gentle 4–6 second full breeze cycle
uniform float sway_phase = 0.0;      // Per-tree staggered phase offset

void vertex() {
	if (skew_deg > 0.001 && sway_period > 0.01) {
		float omega = 6.2831853 / sway_period;
		float wave = sin(TIME * omega + sway_phase) + 0.18 * sin(TIME * omega * 1.7 + sway_phase * 1.3);
		float shear = tan(radians(skew_deg * wave));
		// Sprite2D offset places the root anchor at VERTEX.y == 0 and canopy top at negative Y
		float height_above_root = max(0.0, -VERTEX.y);
		VERTEX.x += height_above_root * shear;
	}
}

vec3 hue_rotate_w3c(vec3 c, float deg) {
	float a = radians(deg);
	float ca = cos(a);
	float sa = sin(a);
	vec3 r_row = vec3(0.213 + ca * 0.787 - sa * 0.213, 0.715 - ca * 0.715 - sa * 0.715, 0.072 - ca * 0.072 + sa * 0.928);
	vec3 g_row = vec3(0.213 - ca * 0.213 + sa * 0.143, 0.715 + ca * 0.285 + sa * 0.140, 0.072 - ca * 0.072 - sa * 0.283);
	vec3 b_row = vec3(0.213 - ca * 0.213 - sa * 0.787, 0.715 - ca * 0.715 + sa * 0.715, 0.072 + ca * 0.928 + sa * 0.072);
	return clamp(vec3(dot(c, r_row), dot(c, g_row), dot(c, b_row)), 0.0, 1.0);
}

void fragment() {
	vec4 tex = texture(TEXTURE, UV);
	vec3 col = tex.rgb;
	if (grade_enabled) {
		col *= mix(vec3(1.0), tint_color, tint_mix) * brightness;
		col = clamp((col - 0.5) * contrast + 0.5, 0.0, 1.0);
		float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
		col = clamp(mix(vec3(luma), col, saturation), 0.0, 1.0);
		col = hue_rotate_w3c(col, hue_shift_deg);
	}
	COLOR = vec4(col, tex.a) * COLOR;
}
