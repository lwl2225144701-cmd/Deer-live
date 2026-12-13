// Shared, world-anchored trail and bedding coverage. Leave the distant backdrop intact.
uniform sampler2D trace_field : filter_linear, repeat_disable;
uniform vec2 trace_extent;

vec2 trace_pressure(vec2 p) {
	if (any(lessThan(p, vec2(0.0))) || any(greaterThanEqual(p, trace_extent))) return vec2(0.0);
	return textureLod(trace_field, p / trace_extent, 0.0).rg;
}
