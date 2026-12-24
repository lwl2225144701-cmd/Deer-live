class_name FrontierHunter
extends "res://scripts/frontier_fauna.gd"

# Production articulated 3D predator rig for outer-forest hunters:
# gray wolf (wolf_3d), Asian black bear (bear_3d), nocturnal black leopard (leopard_3d),
# and the single seeded lone tiger (tiger_3d).
# Pure presentation driven by Core-authoritative snapshot.frontierView.nearbyEncounters state.

const PROFILE: Dictionary = {
	# [long_axis_m, short_axis_m, pace_rad_s, lunge_reach_m]
	"wolf":    [2.85, 1.22, 0.52, 0.96],
	"bear":    [0.81, 0.46, 0.36, 1.11],
	"leopard": [0.42, 0.22, 0.30, 0.94],
	"tiger":   [1.66, 0.92, 0.38, 1.37],
}

var kind: String = "wolf"
var center: Vector2 = Vector2.ZERO
var live_pos: Vector2 = Vector2.ZERO
var has_live_pos: bool = false
var axis: Vector2 = Vector2.RIGHT
var params: Array = []
var phase: float = 0.0
var on_route: float = 0.0
var point: Vector2 = Vector2.ZERO
var facing: Vector2 = Vector2.DOWN
var launch: Vector2 = Vector2.ZERO
var target: Vector2 = Vector2.ZERO
var aim: Vector2 = Vector2.DOWN
var stride: float = 0.0
var gait: float = 0.0
var crouch: float = 0.0
var rearing: float = 0.0
var spring: float = 0.0
var strike_t: float = 0.0
var striking: bool = false
var tail: Array[Node3D] = []
var spine_height: float = 0.0
var sockets: Dictionary[String, Vector3] = {}
var pads: Dictionary[String, float] = {}


func _init(world: ForestWorld3D, zone: Node3D, species: String, p_center: Vector2, p_axis: Vector2, coat: ShaderMaterial, p_phase: float) -> void:
	kind = species if PROFILE.has(species) else "wolf"
	super(world, zone, kind, 1.0, coat)
	center = p_center
	live_pos = p_center
	axis = p_axis.normalized() if p_axis.length_squared() > 0.001 else Vector2.RIGHT
	params = PROFILE[kind]
	phase = p_phase
	on_route = phase
	point = _route(on_route)
	facing = point.direction_to(_route(on_route + 0.05))
	if parts.has("Spine"):
		spine_height = parts.Spine.position.y
		for limb: String in ["ForeL", "ForeR", "HindL", "HindR"]:
			if parts.has(limb) and parts.has(limb + "Shin") and parts.has(limb + "Paw"):
				sockets[limb] = parts[limb].position
				pads[limb] = (parts.Spine.transform * parts[limb].transform * parts[limb + "Shin"].transform * parts[limb + "Paw"].transform).origin.y
	for i in 10:
		var tname: String = "Tail%d" % i
		if parts.has(tname):
			tail.append(parts[tname])


func _route(t: float) -> Vector2:
	return center + axis * (sin(t) * float(params[0])) + axis.orthogonal() * (cos(t) * float(params[1]))


func _turn(direction: Vector2, dt: float) -> void:
	if direction.length_squared() > 0.0001:
		facing = facing.rotated(clampf(facing.angle_to(direction), -dt * 5.0, dt * 5.0))


func set_live_target(world_pos: Vector2, active: bool) -> void:
	live_pos = world_pos
	has_live_pos = active


func trigger_strike(deer: Vector2) -> void:
	striking = true
	strike_t = 0.0
	launch = point
	var gap: float = point.distance_to(deer)
	aim = facing if gap < 0.01 else point.direction_to(deer)
	var reach: float = float(params[3])
	target = point + aim * clampf(gap - reach * 0.72, 0.8, 4.2)


func advance_visual(dt: float, now: float, deer: Vector2, state_str: String, is_night: bool) -> void:
	if dt <= 0.0 or body == null:
		return
	var before: Vector2 = point
	var ready: float = 0.0
	var lift: float = 0.0
	spring = 0.0

	if striking:
		var dur: float = 0.81 if kind == "tiger" else (0.83 if kind == "bear" else (0.55 if kind == "leopard" else 0.66))
		strike_t = minf(1.0, strike_t + dt / dur)
		point = launch.lerp(target, smoothstep(0.0, 1.0, strike_t))
		facing = aim
		spring = sin(PI * strike_t)
		if strike_t >= 1.0:
			striking = false
	elif state_str == "alert":
		var chase_target: Vector2 = live_pos if has_live_pos else center
		var gap_target: float = point.distance_to(chase_target)
		var pursue_speed: float = 3.2 if kind == "bear" else (4.1 if kind == "tiger" else 3.9)
		if gap_target > 0.22:
			_turn(chase_target - point, dt * 1.6)
			point = point.move_toward(chase_target, pursue_speed * dt)
			if kind == "bear":
				lift = 0.25
			else:
				ready = 0.45
		else:
			_turn(deer - point, dt * 1.4)
			if kind == "bear":
				lift = 0.74 + 0.18 * sin(now * 3.1 + phase)
			else:
				ready = 0.85
			if (kind == "tiger" or kind == "leopard" or kind == "wolf") and point.distance_to(deer) > 2.1 and point.distance_to(chase_target) < 1.3:
				point = point.move_toward(deer, 0.85 * dt)
	elif state_str == "dormant":
		# Daytime black leopard stays crouched low in cover until provoked at close range.
		var rest_pt: Vector2 = _route(phase)
		point = point.move_toward(rest_pt, dt * 0.9)
		ready = 0.72 if kind == "leopard" else 0.25
	else:
		# Patrol ellipse around territory home (or brisk return after pursuit/cooldown).
		on_route = fposmod(on_route + dt * float(params[2]), TAU)
		var route_pt: Vector2 = _route(on_route)
		var gap_home: float = point.distance_to(route_pt)
		if gap_home > 0.25:
			_turn(point.direction_to(route_pt), dt * 1.3)
			point = point.move_toward(route_pt, dt * 2.1)
		else:
			point = route_pt
			_turn(_route(on_route + 0.06) - point, dt)
		if kind == "leopard" and not is_night:
			ready = 0.63

	var distance: float = before.distance_to(point)
	var coeff: float = 4.9 if kind == "tiger" else (5.7 if kind == "bear" else 6.4)
	gait += distance * coeff
	stride = move_toward(stride, minf(distance / maxf(dt, 0.001), 1.0), dt * 6.0)
	crouch = move_toward(crouch, ready, dt * 3.7)
	rearing = move_toward(rearing, lift, dt * 4.4)


func pose(world: ForestWorld3D, now: float, state_str: String) -> void:
	if body == null or not parts.has("Spine"):
		return
	var up: Vector3 = world._sample_normal(point.x, point.y)
	var h: float = ground(world, point)
	var orientation: Basis = Basis(Quaternion(Vector3.UP, up)) * Basis(Vector3.UP, atan2(facing.x, facing.y))
	var cat: bool = (kind == "leopard" or kind == "tiger")
	var flight: float = spring if cat else (0.44 * spring if kind == "wolf" else 0.0)
	var alert: bool = (state_str == "alert" or state_str == "lunge" or striking)
	var breath: float = sin(now * 2.5 + phase)
	var rise: float = flight * (0.375 if kind == "leopard" else 0.30)
	var dip: float = (0.103 if cat else 0.054) * crouch
	body.transform = Transform3D(orientation, Vector3(point.x, h - 0.008 + rise, point.y))
	parts.Spine.position.y = spine_height - dip + 0.012 * stride * absf(sin(gait)) + 0.004 * breath
	parts.Spine.rotation.x = 0.046 * crouch - 0.94 * rearing - 0.085 * flight
	if parts.has("Skull"):
		parts.Skull.rotation.x = -0.11 * crouch + 0.66 * rearing + 0.042 * breath + 0.16 * spring
		parts.Skull.rotation.y = 0.0 if alert else 0.19 * sin(now * 1.29 + phase)
	if parts.has("Jaw"):
		parts.Jaw.rotation.x = 0.39 * rearing + 0.24 * spring + (0.09 if alert else 0.0)
	if parts.has("EarL"):
		parts.EarL.rotation.z = 0.21 * crouch + 0.058 * breath
	if parts.has("EarR"):
		parts.EarR.rotation.z = -0.21 * crouch - 0.053 * cos(now * 3.4)
	for j in tail.size():
		tail[j].rotation.y = 0.084 * sin(now * 1.94 + phase - 0.51 * j) + 0.047 * sin(gait * 0.5 - j * 0.52) * stride
		tail[j].rotation.x = (0.12 * spring + 0.083 * crouch) / (1.0 + 0.6 * j)
	var i: int = 0
	for leg: String in ["ForeL", "HindR", "ForeR", "HindL"]:
		if not sockets.has(leg):
			i += 1
			continue
		var front: bool = (i % 2 == 0)
		var swing: float = gait + PI * float(i >= 2) + 0.37 * (i % 2)
		var step: float = (1.0 - flight) * stride
		var flex: float = maxf(0.0, cos(swing)) * step
		var thigh: float = -0.38 * sin(swing) * step + 0.045 * cos(gait + float(i) * 1.62) * (1.0 - step)
		var shin: float = 0.0
		if front:
			thigh += 0.66 * crouch - 1.12 * flight + 0.3 * rearing
			shin = -1.29 * crouch + 0.26 * flight + 0.64 * rearing - 0.32 * flex
		else:
			thigh += -0.50 * crouch + 0.86 * flight + 0.94 * rearing
			shin = 1.02 * crouch - 0.15 * flight + 0.43 * flex
		parts[leg].position = sockets[leg]
		parts[leg].rotation.x = thigh
		parts[leg + "Shin"].rotation.x = shin
		parts[leg + "Paw"].rotation.x = -thigh - shin - parts.Spine.rotation.x + 0.52 * flex - 0.7 * flight
		var planted: float = (1.0 - flight) * (1.0 - rearing if front else 1.0)
		if planted > 0.01 and world._cam_target.distance_squared_to(body.position) < 625.0:
			var paw: Vector3 = parts[leg + "Paw"].global_position
			var level: float = ground(world, Vector2(paw.x, paw.z)) + pads[leg]
			var correction: float = clampf(level - paw.y + 0.058 * flex, -0.084, 0.086)
			parts[leg].position.y += correction * planted
		i += 1
