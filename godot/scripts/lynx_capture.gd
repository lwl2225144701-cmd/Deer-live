extends RefCounted

# One visual phrase per resolved strike. The backend alone decides hit or miss.
# All curves share a normalized clock; the reach is fixed when the strike starts.
const DURATION: float = 1.24
const CONTACT: float = 0.44
const RELEASE: float = 0.65
var coil: float = 0.0
var extension: float = 0.0
var flight: float = 0.0
var landing: float = 0.0
var spring: float = 0.0
var reach: float = 0.0
var grasp: float = 0.0
var bite: float = 0.0
var tug: float = 0.0
var gape: float = 0.0


func _window(t: float, start: float, peak: float, end_peak: float, end: float) -> float:
	return smoothstep(start, peak, t) * (1.0 - smoothstep(end_peak, end, t))


func sample(t: float, hit: bool) -> void:
	coil = _window(t, 0.0, 0.14, 0.16, 0.22)
	extension = _window(t, 0.16, 0.32, 0.405, 0.55)
	flight = _window(t, 0.17, 0.33, 0.345, 0.525)
	landing = _window(t, 0.42, 0.53, 0.56, 0.77)
	var advance: float = smoothstep(0.165, CONTACT, t)
	# On a miss the paws release immediately. No bite, pull or second impact.
	var retreat: float = smoothstep(0.665 if hit else 0.53, 0.99 if hit else 0.90, t)
	reach = advance * (1.0 - retreat)
	spring = 4.0 * retreat * (1.0 - retreat)
	grasp = _window(t, 0.35, 0.465, 0.615, 0.745) if hit else 0.0
	bite = _window(t, CONTACT, 0.505, 0.605, 0.68) if hit else 0.0
	tug = _window(t, 0.51, 0.58, 0.605, 0.70) if hit else 0.0
	gape = 0.68 * _window(t, 0.24, 0.37, CONTACT, 0.51)
	if hit:
		gape += 0.12 * bite + 0.29 * _window(t, 0.601, 0.683, 0.69, 0.793)
