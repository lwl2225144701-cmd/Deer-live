extends RefCounted

# Presentation time only. Pausing decisions still allows a manual weather preview.
# Each reservoir is normalized. Only the stream surface offset is in metres.
const MAX_RISE := 0.115
var snow := 0.0
var wetness := 0.0
var puddles := 0.0
var runoff := 0.0
var flow_time := 0.0


func advance(dt: float, weather: String, summer: float, winter: float, daylight: float) -> void:
	# Substep accelerated previews as well as slow frames so the pools fill in order.
	while dt > 0.0:
		var step := minf(dt, 0.1)
		dt -= step
		var rain := 1.0 if weather == "rain" else 0.0
		var heat := (0.44 + 0.56 * daylight) * (1.0 + 0.48 * summer - 0.68 * winter)
		var melt := 0.0
		if weather == "snow":
			snow = minf(1.0, snow + step / 32.0)
		else:
			melt = minf(snow, step * (heat / 42.0 + rain / 31.0))
			snow -= melt
		# Rain soaks in first. Meltwater can feed both low spots and the creek.
		var water := step * rain / 11.0 + melt * 2.0
		var evaporation := step * heat * (1.0 - rain) * (1.0 - snow) / 65.0
		wetness = clampf(wetness + water - evaporation, 0.0, 1.0)
		var overflow := water * smoothstep(0.28, 0.86, wetness)
		var drainage := step * (0.005 + 0.020 * heat) * (1.0 - rain)
		puddles = clampf(puddles + overflow * 0.87 - drainage, 0.0, 1.0)
		var target := clampf(0.68 * puddles + 0.32 * rain + 13.0 * melt / step, 0.0, 1.0)
		runoff = lerpf(runoff, target, 1.0 - exp(-step / (8.0 if target > runoff else 15.0)))
		if target == 0.0 and runoff < 0.0001:
			runoff = 0.0
		# Integrate the wave phase to avoid jumping when the current accelerates.
		flow_time += step * (0.48 + runoff * 0.46)


func rise() -> float:
	return MAX_RISE * runoff
