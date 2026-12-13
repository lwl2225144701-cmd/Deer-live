// Project openings in the upper branches along the current direction of sunlight.
// The same coordinates shade the forest floor and scatter light in the grove mist.
uniform vec2 sun_slope = vec2(-0.59, 0.84);
uniform float clear_light = 1.0;

float crown_opening(vec3 world, float t) {
	vec2 p = world.xz + sun_slope * (7.0 - world.y);
	p += vec2(0.10, 0.05) * sin(t * 1.35 - dot(p, vec2(0.57, 0.29)));
	float gaps = sin(2.8 * p.x + sin(2.1 * p.y)) + cos(3.7 * p.y + sin(p.x));
	gaps += 0.54 * sin(6.1 * p.x - 4.2 * p.y) + 0.32 * cos(9.0 * p.y + 3.1 * p.x);
	return smoothstep(0.2, 1.9, gaps);
}
