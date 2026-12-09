shader_type canvas_item;

uniform float sway_strength = 4.5;
uniform float sway_speed = 1.3;
uniform float sway_phase = 0.0;

void vertex() {
	float weight = clamp(1.0 - UV.y, 0.0, 1.0);
	VERTEX.x += sin(TIME * sway_speed + sway_phase) * sway_strength * weight * weight;
}
