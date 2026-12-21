extends Node3D

# The server owns the grid path. This articulated feline rig smoothly interpolates
# gait, crouch, head tracking, breathing, tail tension, and two-phase pounces.
const Botany = preload("res://scripts/woodland_botany.gd")
const LEG_PHASE_OFFSETS: Array[float] = [0.0, 0.5, 0.25, 0.75]  # 4-beat feline walk (FL, FR, BL, BR)
const POUNCE_DURATION: float = 1.08

var kit: Botany = Botany.new()
var body_root: Node3D
var trunk: MeshInstance3D
var head: MeshInstance3D
var ear_l: MeshInstance3D
var ear_r: MeshInstance3D
var eyes: MeshInstance3D
var eyes_mat: StandardMaterial3D
var tail: MeshInstance3D
var shadow_mesh: MeshInstance3D
var legs: Array[Node3D] = []
var leg_upper_rot: Array[float] = [0.0, 0.0, 0.0, 0.0]
var leg_lower_rot: Array[float] = [0.0, 0.0, 0.0, 0.0]
var leg_pos_y: Array[float] = [0.526, 0.526, 0.526, 0.526]
var leg_pos_z: Array[float] = [0.26, 0.26, -0.27, -0.27]

var phase: float = 0.0
var anim_t: float = 0.0
var speed: float = 0.0
var move_w: float = 0.0
var crouch_w: float = 0.0
var rest_w: float = 0.0
var ear_pin_w: float = 0.0
var head_yaw: float = 0.0
var head_pitch: float = 0.0
var terrain_pitch: float = 0.0
var terrain_roll: float = 0.0
var yaw_rate: float = 0.0
var target: Vector3
var route: Array[Vector2] = []
var mode: String = "watch"
var hunger: int = 58
var den_rest: bool = false
var strike: float = 0.0
var strike_reach: float = 1.85
var strike_impacted: bool = false
var strike_deferred_fawn_hit: bool = false
var strike_point: Vector3
var strike_pending: bool = false
var tracking: bool = false
var last_observation: Vector3 = Vector3.ZERO
var prints: MultiMeshInstance3D
var last_tick: int = -1
var last_pulse_seq: int = 0
var stride: int = 0

func start_mesh() -> void:
	kit.brush = SurfaceTool.new()
	kit.vertex_count = 0
	kit.brush.begin(Mesh.PRIMITIVE_TRIANGLES)
	kit.brush.set_material(kit.paint)

func finish(parent: Node3D, pos: Vector3) -> MeshInstance3D:
	return kit.put(parent, kit.brush.commit(), pos)

func _build_shadow() -> void:
	var sz: int = 48
	var img: Image = Image.create(sz, sz, false, Image.FORMAT_RGBA8)
	var half: float = float(sz - 1) * 0.5
	for y in range(sz):
		for x in range(sz):
			var dx: float = (float(x) - half) / half
			var dy: float = (float(y) - half) / half
			var r: float = sqrt(dx * dx + dy * dy)
			var a: float = clampf(1.0 - smoothstep(0.16, 0.96, r), 0.0, 1.0)
			a = pow(a, 1.5) * 0.42
			img.set_pixel(x, y, Color(0.20, 0.21, 0.11, a))
	var tex: ImageTexture = ImageTexture.create_from_image(img)
	var quad: QuadMesh = QuadMesh.new()
	quad.size = Vector2(0.84, 1.38)
	var mat: StandardMaterial3D = StandardMaterial3D.new()
	mat.albedo_texture = tex
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.depth_draw_mode = BaseMaterial3D.DEPTH_DRAW_DISABLED
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	shadow_mesh = MeshInstance3D.new()
	shadow_mesh.mesh = quad
	shadow_mesh.material_override = mat
	shadow_mesh.rotation_degrees = Vector3(-90.0, 0.0, 0.0)
	shadow_mesh.position = Vector3(0.0, 0.032, 0.0)
	shadow_mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(shadow_mesh)

func build(parent: Node3D) -> void:
	_build_shadow()
	body_root = Node3D.new()
	add_child(body_root)

	# Torso & shoulder muscle (without tail so tail articulates independently)
	start_mesh()
	kit.dab(Vector3.ZERO, Vector3(0.17, 0.205, 0.48), "936849")
	kit.dab(Vector3(0, 0.055, -0.23), Vector3(0.174, 0.20, 0.26), "866044")
	kit.dab(Vector3(0, 0.03, 0.232), Vector3(0.178, 0.231, 0.226), "a47a57")
	kit.dab(Vector3(0, 0.14, 0.32), Vector3(0.15, 0.16, 0.24), "a87b53", Vector3(-0.53, 0, 0))
	kit.dab(Vector3(0, -0.088, 0.08), Vector3(0.145, 0.135, 0.289), "c7a37c")
	for side: int in [-1, 1]:
		for i in 15:
			var y: float = 0.096 * sin(i * 2.35)
			var z: float = i * 0.041 - 0.3
			kit.dab(Vector3(side * (0.159 - 0.022 * cos(i * 2.6)), y, z), Vector3(0.019, 0.017, 0.021), "584032")
	trunk = finish(body_root, Vector3.UP * 0.535)

	# Articulated lynx bobtail (black-tipped) for feline tension & balance
	start_mesh()
	kit.twig(Vector3.ZERO, Vector3(0, -0.09, -0.21), 0.054, "956f50")
	kit.dab(Vector3(0, -0.11, -0.22), Vector3(0.051, 0.053, 0.07), "3c3029")
	tail = finish(trunk, Vector3(0, 0.11, -0.39))

	# Predatory head with leaner angular ruffs, furrowed brow ridge, and articulated tufted ears
	start_mesh()
	kit.dab(Vector3.ZERO, Vector3(0.148, 0.138, 0.162), "9f7653")
	for side: int in [-1, 1]:
		kit.dab(Vector3(side * 0.098, -0.046, 0.036), Vector3(0.042, 0.088, 0.072), "b89872", Vector3(0.0, 0.0, side * 0.56))
		kit.dab(Vector3(side * 0.045, -0.044, 0.138), Vector3(0.049, 0.046, 0.068), "d6bfa0")
		kit.dab(Vector3(side * 0.056, 0.028, 0.140), Vector3(0.034, 0.018, 0.020), "2f261e", Vector3(0.0, 0.0, -side * 0.24))
		# Furrowed predatory brow ridge overhanging the eye socket
		kit.dab(Vector3(side * 0.058, 0.052, 0.136), Vector3(0.044, 0.017, 0.028), "3a2b20", Vector3(0.16, 0.0, -side * 0.36))
	kit.dab(Vector3(0, -0.016, 0.204), Vector3(0.034, 0.021, 0.020), "3e2820")
	kit.dab(Vector3(0, -0.052, 0.184), Vector3(0.046, 0.018, 0.026), "33221c")
	head = finish(trunk, Vector3(0, 0.216, 0.427))

	# Articulated tufted lynx ears (pin flat back aggressively during stalk and pounce)
	for side: int in [-1, 1]:
		start_mesh()
		kit.dab(Vector3(side * 0.016, 0.056, 0.0), Vector3(0.050, 0.098, 0.032), "433229", Vector3(0.0, 0.0, -side * 0.14))
		kit.dab(Vector3(side * 0.015, 0.058, 0.019), Vector3(0.032, 0.072, 0.020), "b4886c", Vector3(0.0, 0.0, -side * 0.14))
		kit.twig(Vector3(side * 0.030, 0.120, 0.0), Vector3(side * 0.046, 0.220, -0.018), 0.011, "231d1c")
		var ear_mesh: MeshInstance3D = finish(head, Vector3(side * 0.082, 0.092, -0.008))
		if side < 0:
			ear_l = ear_mesh
		else:
			ear_r = ear_mesh

	start_mesh()
	for side: int in [-1, 1]:
		kit.dab(Vector3(side * 0.056, 0.027, 0.157), Vector3(0.016, 0.012, 0.008), "f2a43c", Vector3(0.0, 0.0, -side * 0.22))
	eyes = finish(head, Vector3.ZERO)
	eyes_mat = kit.paint.duplicate() as StandardMaterial3D
	eyes_mat.emission_enabled = true
	eyes_mat.emission = Color("e8a43b")
	eyes_mat.emission_energy_multiplier = 0.8
	eyes.material_override = eyes_mat

	# Four articulated two-segment feline legs
	for i in 4:
		var front: bool = i < 2
		var side: int = 1 if i % 2 == 0 else -1
		start_mesh()
		var bend: float = -0.032 if front else 0.095
		kit.twig(Vector3.ZERO, Vector3(0, -0.244, bend), 0.078 if front else 0.104, "9d7452")
		kit.twig(Vector3(0, -0.21, bend), Vector3(0, -0.362, -bend * 0.66), 0.055, "b08a64")
		var leg: MeshInstance3D = finish(body_root, Vector3(side * 0.106, 0.526, 0.26 if front else -0.27))
		legs.append(leg)
		start_mesh()
		kit.twig(Vector3.ZERO, Vector3(0, -0.136, bend * 0.70), 0.041, "af8965")
		kit.dab(Vector3(0, -0.151, bend * 0.70 + 0.03), Vector3(0.057, 0.038, 0.086), "bea482")
		finish(leg, Vector3(0, -0.34, -bend * 0.66))

	# Pawprints multimesh (mud / snow trails)
	start_mesh()
	kit.dab(Vector3.ZERO, Vector3(0.048, 0.004, 0.035), "544b40")
	for i in 4:
		kit.dab(Vector3((i - 1.5) * 0.029, 0, 0.069 - absf(i - 1.5) * 0.018), Vector3(0.014, 0.004, 0.019), "615548")
	prints = MultiMeshInstance3D.new()
	prints.multimesh = MultiMesh.new()
	prints.multimesh.transform_format = MultiMesh.TRANSFORM_3D
	prints.multimesh.mesh = kit.brush.commit()
	prints.multimesh.instance_count = 32
	prints.multimesh.visible_instance_count = 0
	prints.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	parent.add_child(prints)

var sniff_w: float = 0.0
var bound_w: float = 0.0
var miss_time: float = 0.0
var audible_step: bool = false

func sync(forest: Node, w: Dictionary, env: Dictionary, effects: Dictionary = {}, senses: Dictionary = {}, pulse_seq: int = 0) -> void:
	var predators: Array = w.get("predators", [])
	visible = not predators.is_empty()
	prints.visible = visible
	if not visible:
		last_tick = -1
		last_pulse_seq = 0
		forest._fawn.sense_cat(Vector3.ZERO, false)
		return
	var cat: Dictionary = predators[0]
	var tick: int = int(w.tick)
	var goal: Vector2 = forest.solids.landing(Vector2(cat.x, cat.y))
	var new_pos: Vector3 = forest.grid_to_walk_3d(goal.x, goal.y)
	var pulse_fresh: bool = pulse_seq > last_pulse_seq and last_tick >= 0 and tick == last_tick
	var fresh: bool = (tick == last_tick + 1 and last_tick >= 0) or pulse_fresh
	if tick != last_tick and not fresh:
		position = new_pos
		route.clear()
		speed = 0.0
		move_w = 0.0
		crouch_w = 0.0
		rest_w = 0.0
		ear_pin_w = 0.0
		strike = 0.0
		strike_impacted = false
		strike_deferred_fawn_hit = false
		strike_pending = false
		body_root.position = Vector3.ZERO
	elif fresh:
		var start: Vector2 = Vector2(position.x, position.z) / forest.TILE_SIZE - Vector2(0.5, 0.5)
		route = forest.solids.path(start, goal)
	target = new_pos
	mode = str(cat.mode)
	var observed: Dictionary = cat.get("lastSeen",{})
	tracking = not observed.is_empty()
	if tracking:
		last_observation = forest.grid_to_walk_3d(observed.x,observed.y)
	hunger = int(cat.get("hunger", 58))
	var prey_tile_dist: float = absf(float(w.agent.x) - float(cat.x)) + absf(float(w.agent.y) - float(cat.y))
	den_rest = (mode == "watch" and hunger <= 36 and prey_tile_dist > 3.0 and route.is_empty())
	eyes.visible = (not den_rest) and (env.get("daylight", "day") != "day" or mode in ["stalk", "pounce"] or prey_tile_dist <= 4.0)
	var seen: bool = senses.get("seen",false)
	var heard: bool = senses.get("heard",false)
	var direction: Vector3 = Vector3(senses.get("dx",0),0,senses.get("dy",0)).normalized()
	var focus: Vector3 = target if seen else forest._fawn.get_world_pos() + direction * 10.0
	forest._fawn.sense_cat(focus + Vector3.UP * 0.56, heard or seen, seen, senses.get("close",false), senses.get("poised",false))
	if tick != last_tick or pulse_fresh:
		audible_step = fresh and heard
		miss_time = 0.0
	if not fresh and tick != last_tick:
		sniff_w = 0.0
		bound_w = 0.0
	if fresh:
		strike_pending = effects.has("predator") or effects.has("predatorMiss")
		strike_deferred_fawn_hit = effects.has("predator")
		strike_impacted = false
		strike = 0.0
		if strike_pending:
			var aim: Dictionary = effects.get("predatorMiss", w.agent)
			var at: Vector2 = forest.solids.landing(Vector2(aim.x,aim.y))
			strike_point = forest.grid_to_walk_3d(at.x,at.y)
		elif heard:
			if forest.is_in_water(target.x,target.z):
				forest._audio.play_footstep("water",target,0.55)
			else:
				forest._audio.play_action_sfx("twig", position)
	last_tick = tick
	last_pulse_seq = pulse_seq
	var count: int = 0
	for t: Dictionary in w.get("predatorTrails", []):
		var dir: Vector2 = Vector2(t.dx, t.dy)
		for i in 4:
			var xz: Vector2 = forest.grid_to_world_xz(t.x, t.y) + dir * i * 0.65 + dir.orthogonal() * (0.085 if i % 2 else -0.085)
			if forest.solids.blocked(xz) or forest.sample_surface_type(xz.x, xz.y) != "grass":
				continue
			var point: Vector3 = Vector3(xz.x, forest.sample_height(xz.x, xz.y) + 0.012, xz.y)
			var normal: Vector3 = forest.sample_walk_normal(point.x, point.z)
			var b: Basis = Basis(Quaternion(Vector3.UP, normal)) * Basis(Vector3.UP, atan2(dir.x, dir.y))
			prints.multimesh.set_instance_transform(count, Transform3D(b, point))
			count += 1
	prints.multimesh.visible_instance_count = count

func animate(forest: Node, dt: float) -> void:
	if not visible:
		return
	var step_dt: float = minf(dt, 0.05)
	anim_t += step_dt

	while not route.is_empty():
		var wp: Vector2 = forest.grid_to_world_xz(route[0].x, route[0].y)
		var rem: Vector2 = Vector2(wp.x - position.x, wp.y - position.z)
		if rem.length() <= 0.03:
			route.pop_front()
		else:
			break

	var d: Vector3 = Vector3.ZERO
	if not route.is_empty():
		var point: Vector2 = forest.grid_to_world_xz(route[0].x, route[0].y)
		d = Vector3(point.x - position.x, 0.0, point.y - position.z)
	var dist_rem: float = d.length()
	var wants_move: bool = dist_rem > 0.03

	# Resolve a single committed strike, only after the previous walk is complete.
	if strike_pending and not wants_move and (not strike_deferred_fawn_hit or forest._fawn.get_world_pos().distance_to(strike_point) < 0.35):
		strike_pending = false
		var origin: Vector2 = Vector2(position.x, position.z)
		var aim: Vector2 = Vector2(strike_point.x, strike_point.z)
		var raw_dist: float = origin.distance_to(aim)
		var desired_reach: float = clampf(raw_dist - 0.78, 0.45, 2.55)
		if raw_dist > 0.05:
			var aim_dir: Vector2 = (aim - origin) / raw_dist
			if forest.solids._clear(origin, origin + aim_dir * desired_reach):
				strike_reach = desired_reach
			else:
				var lo: float = 0.0
				var hi: float = desired_reach
				for _i in 8:
					var mid: float = (lo + hi) * 0.5
					if forest.solids._clear(origin, origin + aim_dir * mid):
						lo = mid
					else:
						hi = mid
				strike_reach = lo
		else:
			strike_reach = 0.45
		strike = POUNCE_DURATION
		forest._audio.play_action_sfx("lynx", position)
	var watch: Vector3 = (strike_point if strike > 0.0 else last_observation) - position
	var flat_watch: float = Vector2(watch.x, watch.z).length()
	var lock_prey: bool = (tracking or strike > 0.0) and mode != "retreat" and flat_watch < 20.0
	var prey_yaw: float = atan2(watch.x, watch.z) if flat_watch > 0.05 else rotation.y

	# Smooth acceleration & deceleration; during active pounce lock body yaw straight onto the prey!
	var prev_yaw: float = rotation.y
	if wants_move:
		var move_yaw: float = prey_yaw if strike > 0.0 else atan2(d.x, d.z)
		var yaw_err: float = absf(wrapf(move_yaw - rotation.y, -PI, PI))
		var turn_rate: float = 16.0 if strike > 0.0 else (9.0 if mode in ["stalk", "pounce", "retreat"] else 5.8)
		rotation.y = lerp_angle(rotation.y, move_yaw, 1.0 - exp(-turn_rate * step_dt))
		var max_spd: float = 4.8 if mode == "pounce" else (3.1 if mode == "retreat" else (3.15 if mode == "stalk" else 2.05))
		var arrive: float = 1.0 if route.size() > 1 else clampf(dist_rem / 0.85, 0.35, 1.0)
		var turn_throttle: float = 1.0 if strike > 0.0 else clampf(1.0 - maxf(0.0, yaw_err - 0.5) * 0.55, 0.35, 1.0)
		max_spd *= forest.solids.speed_at(Vector2(position.x, position.z))
		if forest.is_in_water(position.x,position.z):
			max_spd *= 0.68
		speed = move_toward(speed, max_spd * arrive * turn_throttle, 8.4 * step_dt)
		var advance_m: float = minf(dist_rem, speed * step_dt)
		var next: Vector3 = position + d.normalized()*advance_m
		if forest.solids._clear(Vector2(position.x,position.z),Vector2(next.x,next.z)):
			position = next
		else:
			route = forest.solids.path(Vector2(position.x,position.z)/forest.TILE_SIZE-Vector2.ONE*0.5, Vector2(target.x,target.z)/forest.TILE_SIZE-Vector2.ONE*0.5)
		phase = fmod(phase + advance_m * 4.8, TAU * 100.0)
	else:
		speed = move_toward(speed, 0.0, 9.0 * step_dt)
		if lock_prey:
			var aim_speed: float = 15.0 if strike > 0.0 else (9.0 if mode in ["stalk", "pounce"] else 3.6)
			rotation.y = lerp_angle(rotation.y, prey_yaw, 1.0 - exp(-aim_speed * step_dt))

	yaw_rate = wrapf(rotation.y - prev_yaw, -PI, PI) / maxf(step_dt, 0.001)
	position.y = forest.sample_walk_height(position.x, position.z)

	# Align feline body pitch & roll naturally with riverbank / woodland terrain slopes
	var surf_n: Vector3 = forest.sample_walk_normal(position.x, position.z)
	var fwd: Vector3 = Vector3(sin(rotation.y), 0.0, cos(rotation.y))
	var right: Vector3 = Vector3(cos(rotation.y), 0.0, -sin(rotation.y))
	var tgt_pitch: float = clampf(asin(clampf(surf_n.dot(fwd), -0.5, 0.5)) * 0.72, -0.35, 0.35)
	var tgt_roll: float = clampf(-asin(clampf(surf_n.dot(right), -0.45, 0.45)) * 0.55, -0.25, 0.25)
	terrain_pitch = lerpf(terrain_pitch, tgt_pitch, 1.0 - exp(-7.5 * step_dt))
	terrain_roll = lerpf(terrain_roll, tgt_roll, 1.0 - exp(-7.5 * step_dt))
	body_root.rotation.x = terrain_pitch
	body_root.rotation.z = terrain_roll

	# Continuous smooth blend weights for gait, den rest, & predatory crouch
	var target_move_w: float = clampf(speed / 1.45, 0.0, 1.0)
	move_w = lerpf(move_w, target_move_w, 1.0 - exp(-10.0 * step_dt))
	# Patrol nose dips, a faster paired gait on retreat, and a brief head
	# shake after a failed strike. These do not alter the backend pursuit.
	var sampling: bool = mode in ["patrol", "watch"] and not den_rest and not tracking
	var sniff: float = smoothstep(0.40,0.89,sin(anim_t * 1.85)) if sampling else 0.0
	sniff_w = lerpf(sniff_w, sniff, 1.0-exp(-7.0*step_dt))
	var bounding: bool = mode == "retreat" or (mode == "stalk" and flat_watch > 7.0)
	bound_w = lerpf(bound_w, smoothstep(1.4,2.8,speed) if bounding else 0.0, 1.0-exp(-9.0*step_dt))
	miss_time = maxf(0.0,miss_time-step_dt)
	var shake: float = sin(miss_time*23.0)*sin(PI*miss_time/0.72)
	var target_rest: float = 1.0 if (den_rest and not wants_move and strike <= 0.0) else 0.0
	rest_w = lerpf(rest_w, target_rest, 1.0 - exp(-3.2 * step_dt))
	var target_crouch: float = 0.0 if target_rest > 0.5 else (1.0 if mode == "stalk" else (0.55 if lock_prey and flat_watch < 13.0 and mode != "retreat" else 0.0))
	crouch_w = lerpf(crouch_w, target_crouch, 1.0 - exp(-6.2 * step_dt))

	# Three-phase predatory pounce:
	# 1) Windup/Telegraph (0.00 -> 0.22): deep coiled crouch back & snarling tension
	# 2) Active Lunge (0.22 -> 0.54): explosive parabolic leap + synced impact hitstop/slash/shake/recoil
	# 3) Recovery (0.54 -> 1.00): heavy landing absorb + panting menacing hold
	strike = maxf(0.0, strike - step_dt)
	var coil: float = 0.0
	var lunge: float = 0.0
	var leap_y: float = 0.0
	var recover_dip: float = 0.0
	if strike > 0.0:
		var u: float = 1.0 - (strike / POUNCE_DURATION)
		if u < 0.22:
			coil = sin((u / 0.22) * PI * 0.5)
		elif u < 0.54:
			var lu: float = (u - 0.22) / 0.32
			lunge = sin(lu * PI)
			leap_y = sin(lu * PI) * 0.56
			if lu >= 0.53 and not strike_impacted:
				strike_impacted = true
				if mode == "miss":
					miss_time = 0.72
				if strike_deferred_fawn_hit:
					var hit_pos: Vector3 = forest._fawn.get_world_pos() + Vector3.UP * 0.46
					forest.trigger_predator_impact(hit_pos, true, rotation.y)
				else:
					forest._botany.burst(forest._fx_root, strike_point, "thorn")
				strike_deferred_fawn_hit = false
		else:
			var ru: float = (u - 0.54) / 0.46
			recover_dip = sin(ru * PI) * 0.44
			lunge = (1.0 - ru) * 0.28

	# Waiting for a decision never triggers another lunge or flinch.
	var active_coil: float = coil
	var target_root_z: float = strike_reach*lunge - 0.18*coil
	var target_root_y: float = 0.064 * bound_w * maxf(0.0,sin(phase)) + leap_y - 0.11*coil - 0.07*recover_dip - 0.24*rest_w
	var root_z: float = lerpf(body_root.position.z,target_root_z,1.0-exp(-32.0*step_dt))
	var here: Vector2 = Vector2(position.x,position.z)
	var tip: Vector2 = here + Vector2(fwd.x,fwd.z)*root_z
	body_root.position.z = root_z if forest.solids._clear(here,tip) else 0.0
	body_root.position.y = lerpf(body_root.position.y, target_root_y, 1.0 - exp(-18.0 * step_dt))

	# Living breathing, den nap, & coiled stalking tension even while waiting between backend ticks
	var breath_freq: float = lerpf(1.35, lerpf(2.4, 4.8, crouch_w), 1.0 - rest_w)
	var breath: float = sin(anim_t * breath_freq)
	var stalk_idle: float = crouch_w * (1.0 - move_w)
	var stalk_sway: float = sin(anim_t * 2.05) * stalk_idle
	var stalk_pulse: float = (0.5 + 0.5 * sin(anim_t * 2.6)) * stalk_idle
	var prowl_shift: float = sin(anim_t * 1.15) * (1.0 - move_w)

	var stride_bob: float = sin(phase * 2.0) * 0.022 * move_w
	var target_trunk_y: float = 0.535 - 0.195 * crouch_w - 0.026 * stalk_pulse - 0.11 * active_coil - 0.06 * recover_dip - 0.11 * rest_w + stride_bob + breath * (0.016 if rest_w > 0.5 else 0.012)
	var target_trunk_z: float = stalk_sway * 0.040 + 0.018 * stalk_pulse + 0.18 * lunge
	trunk.position.y = lerpf(trunk.position.y, target_trunk_y, 1.0 - exp(-13.0 * step_dt))
	trunk.position.z = lerpf(trunk.position.z, target_trunk_z, 1.0 - exp(-16.0 * step_dt))
	trunk.position.x = lerpf(trunk.position.x, stalk_sway * 0.036, 1.0 - exp(-8.0 * step_dt))

	# Spine counter-sway, banking into turns, coiled haunch pitch, and menacing predatory arch
	var bank: float = clampf(-yaw_rate * 0.08, -0.14, 0.14)
	var trunk_pitch: float = 0.14 * sniff_w + 0.12 * bound_w * cos(phase) + 0.16 * crouch_w + 0.055 * stalk_pulse + 0.30 * active_coil - 0.32 * lunge + 0.14 * recover_dip - 0.06 * rest_w + breath * 0.020 + sin(phase * 2.0) * 0.03 * move_w
	var trunk_yaw: float = sin(phase) * 0.065 * move_w + prowl_shift * 0.05 * crouch_w + 0.22 * rest_w
	var trunk_roll: float = cos(phase) * 0.045 * move_w + bank + stalk_sway * 0.055 + 0.08 * rest_w
	trunk.rotation = trunk.rotation.lerp(Vector3(trunk_pitch, trunk_yaw, trunk_roll), 1.0 - exp(-12.0 * step_dt))
	trunk.scale = Vector3(1.0 + 0.030 * breath, 1.0 + 0.016 * breath + 0.04 * crouch_w, 1.0)

	# Predatory head lock-on thrust low & forward toward the fawn (or tucked resting head at den)
	var rel_yaw: float = wrapf(prey_yaw - rotation.y, -PI, PI)
	var target_head_yaw: float = 0.42 * rest_w if rest_w > 0.4 else (clampf(rel_yaw, -0.85, 0.85) if lock_prey else sin(anim_t * 0.85) * 0.28 + sin(anim_t * 0.37) * 0.14)
	var target_head_pitch: float = 0.26 * rest_w if rest_w > 0.4 else (-0.22 * crouch_w + 0.16 * lunge - 0.14 * active_coil + 0.08 * recover_dip + cos(phase) * 0.06 * move_w + breath * 0.025)
	if rest_w <= 0.4 and lock_prey and flat_watch > 0.4:
		var look_el: float = clampf(-atan2(watch.y - 0.25, flat_watch), -0.35, 0.35)
		target_head_pitch += look_el * 0.55
	target_head_pitch += sniff_w * (0.50 + 0.075*sin(anim_t*16.0))
	target_head_yaw += shake * 0.68 + sniff_w * 0.18 * sin(anim_t*5.0)
	head_yaw = lerpf(head_yaw, target_head_yaw, 1.0 - exp(-8.5 * step_dt))
	head_pitch = lerpf(head_pitch, target_head_pitch, 1.0 - exp(-8.5 * step_dt))
	head.rotation = Vector3(head_pitch, head_yaw, -stalk_sway * 0.10)
	var target_head_pos: Vector3 = Vector3(0.0, 0.216 - 0.19*sniff_w - 0.048 * crouch_w, 0.427 + 0.068 * crouch_w + 0.075 * lunge)
	head.position = head.position.lerp(target_head_pos, 1.0 - exp(-12.0 * step_dt))

	# Articulated ears and subdued amber eyes
	var fierce: float = 0.0 if rest_w > 0.4 else clampf(maxf(crouch_w, 1.0 if strike > 0.0 else 0.0), 0.0, 1.0)
	ear_pin_w = lerpf(ear_pin_w, fierce, 1.0 - exp(-12.0 * step_dt))
	if ear_l != null and ear_r != null:
		ear_l.rotation = Vector3(-0.78 * ear_pin_w, -0.22 * ear_pin_w, 0.24 + 0.54 * ear_pin_w)
		ear_r.rotation = Vector3(-0.78 * ear_pin_w, 0.22 * ear_pin_w, -0.24 - 0.54 * ear_pin_w)
		ear_l.rotation.y += 0.32 * sniff_w + 0.21 * shake
		ear_r.rotation.y -= 0.18 * sniff_w + 0.24 * shake
	if eyes_mat != null:
		eyes_mat.emission = Color("e8a43b").lerp(Color("f3b763"), ear_pin_w)
		eyes_mat.emission_energy_multiplier = lerpf(0.65, 1.32, ear_pin_w) + 0.14 * stalk_pulse

	# Articulated feline bobtail: rapid tense whip on windup/stalk, relaxed curl at den
	var tail_speed: float = 13.0 if (active_coil > 0.15) else (7.4 if crouch_w > 0.4 else 1.8)
	var tail_amp: float = 0.62 if (active_coil > 0.15) else (lerpf(0.14, 0.48, crouch_w) * (1.0 - rest_w * 0.85))
	var tail_flick: float = (sin(anim_t * tail_speed) + 0.35 * sin(anim_t * tail_speed * 2.15) * stalk_idle) * tail_amp
	var tail_lift: float = -0.12 - 0.26 * crouch_w + 0.28 * active_coil + 0.44 * lunge - 0.28 * rest_w + sin(phase) * 0.08 * move_w
	tail.rotation = tail.rotation.lerp(Vector3(tail_lift, tail_flick, sin(phase) * 0.12 * move_w), 1.0 - exp(-11.0 * step_dt))

	# Smooth 4-beat feline legs (including deep coiled stalk and pounce reach)
	var k_leg: float = 1.0 - exp(-15.0 * step_dt)
	for i in 4:
		var front: bool = i < 2
		var lead: float = (0.0 if front else PI) + float(i % 2)*0.62
		var leg_a: float = phase + lerp_angle(LEG_PHASE_OFFSETS[i] * TAU,lead,bound_w)
		var swing: float = maxf(0.0, sin(leg_a)) * move_w
		var stride_x: float = cos(leg_a) * (0.42 + 0.20 * bound_w) * move_w
		# Subtle stalking front-paw anticipation shift when crouched & waiting
		var paw_ready: float = maxf(0.0, sin(anim_t * 2.05 + (0.0 if i == 0 else PI))) * 0.048 * crouch_w * (1.0 - move_w) if front else 0.0
		var reach_lunge: float = (-1.04 if front else 0.82) * lunge + (0.56 if front else -0.66) * active_coil + (0.25 if front else -0.22) * recover_dip
		var rest_tuck_u: float = (1.15 if front else -1.05) * rest_w
		var rest_tuck_l: float = (-1.65 if front else 1.55) * rest_w
		var tgt_upper_x: float = stride_x + (0.58 if front else -0.56) * crouch_w + reach_lunge + rest_tuck_u - paw_ready * 3.2
		var tgt_lower_x: float = (-1.14 if front else 1.12) * crouch_w - 0.56 * swing + (0.68 if front else -0.52) * lunge - (0.52 if front else -0.52) * active_coil + rest_tuck_l
		var tgt_y: float = 0.526 - 0.125 * crouch_w - 0.075 * active_coil - 0.05 * recover_dip - 0.16 * rest_w + 0.055 * swing + 0.18 * leap_y + paw_ready
		var tgt_z: float = (0.26 if front else -0.27) + (0.07 if front else -0.06) * crouch_w + (0.46 if front else 0.22) * lunge - 0.11 * active_coil

		leg_upper_rot[i] = lerpf(leg_upper_rot[i], tgt_upper_x, k_leg)
		leg_lower_rot[i] = lerpf(leg_lower_rot[i], tgt_lower_x, k_leg)
		leg_pos_y[i] = lerpf(leg_pos_y[i], tgt_y, k_leg)
		leg_pos_z[i] = lerpf(leg_pos_z[i], tgt_z, k_leg)

		var leg: Node3D = legs[i]
		leg.position.y = leg_pos_y[i]
		leg.position.z = leg_pos_z[i]
		leg.rotation.x = leg_upper_rot[i]
		leg.get_child(0).rotation.x = leg_lower_rot[i]

	if shadow_mesh != null:
		var s_scale: float = clampf(1.0 - leap_y * 1.1 + 0.14 * rest_w, 0.65, 1.18)
		shadow_mesh.position = Vector3(body_root.position.x, 0.032, body_root.position.z)
		shadow_mesh.scale = Vector3(s_scale, s_scale * (1.0 + 0.14 * crouch_w), 1.0)

	if wants_move and move_w > 0.25 and int(phase / PI) != stride:
		stride = int(phase / PI)
		if forest.sample_surface_type(position.x, position.z) == "grass":
			forest._traces.press_paw(Vector2(position.x, position.z), rotation.y)
			forest.brush_past(position)
			if audible_step and stride % 4 == 0:
				forest._audio.play_action_sfx("twig", position)
