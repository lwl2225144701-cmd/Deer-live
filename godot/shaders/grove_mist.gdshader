shader_type fog;
#include "res://shaders/woodland_light.gdshaderinc"

void fog() {
	float edge = smoothstep(0.0, 2.8, -SDF);
	float shaft = crown_opening(WORLD_POSITION, TIME);
	ALBEDO = vec3(0.96, 0.88, 0.70);
	DENSITY = edge * (0.0018 + clear_light * shaft * shaft * 0.052);
}
