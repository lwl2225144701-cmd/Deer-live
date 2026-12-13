// Gust strength, autumn, retained snow, retained water.
uniform vec4 woodland_weather = vec4(1.0, 0.0, 0.0, 0.0);
// x: spring, y: summer, z: autumn, w: winter (smoothly blended weights).
uniform vec4 woodland_season = vec4(1.0, 0.0, 0.0, 0.0);

vec2 woodland_wind(vec2 position, float t) {
	float phase = dot(position, vec2(0.57, 0.29)) - 1.65 * t;
	float gust = 0.56 + 0.32 * sin(phase) + 0.12 * sin(phase * 2.3 + position.y);
	float pulse = 0.45 + 0.55 * sin(phase * 1.45 + t * 0.48);
	return woodland_weather.x * gust * vec2(pulse, pulse * 0.38 + 0.24 * sin(position.x + 1.1 * t));
}
