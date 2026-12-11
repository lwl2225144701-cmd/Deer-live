class_name FawnActor3D
extends Node3D

# Expressive 3D Hero Fawn actor for DeerLive (林间小鹿).
# Drives the 14-bone fawn_3d_hero.glb skeleton with anatomically verified quadruped kinematics:
#   - Stride-locked 4-beat lateral walk & springy 2-beat diagonal trot (zero foot skating)
#   - Smooth ease-in/ease-out locomotion, turn-in-place head anticipation, and slope/bridge pitch alignment
#   - Choreographed rest_down <-> rest <-> rise transitions (never slides while curled)
#   - Continuous living internal drives (wetness, arousal, comfort, groom_need, thirst)
#   - Additive real-time Look-At head/neck/ear tracking toward visitor, calls, and berries
#   - Soft olive contact shadow + hoofstep meadow dust / stream wading ripples / wet shake droplets

signal trail_point_added(world_pos: Vector3)

const FAWN_MODEL_SCALE := 1.18
const WALK_MAX_SPEED := 2.65        # m/s (~0.88 tiles/s, calm woodland stroll)
const TROT_MAX_SPEED := 4.75        # m/s (~1.58 tiles/s, startled or hurried multi-tile trot)
const WALK_STRIDE_LEN := 0.94       # meters per full 4-beat walk cycle (locked to hoof sweep)
const TROT_STRIDE_LEN := 1.48       # meters per full 2-beat trot cycle
const ACCEL_RATE := 5.2             # m/s^2 smooth acceleration
const DECEL_DIST := 1.15            # meters over which fawn eases smoothly to a stop

const REST_DOWN_DURATION := 0.68
const RISE_DURATION := 0.62

# References
var _lib: RefCounted
var _world: Node3D                  # ForestWorld3D reference for height/normal/water queries
var _fx_root: Node3D
var _ui_font: Font

# Visual & Skeleton
var _visual: Node3D
var _skel: Skeleton3D
var _bones: Dictionary = {}         # bone_name -> int
var _bone_eulers: Dictionary = {}   # bone_name -> Vector3
var _pelvis_rest: Vector3 = Vector3.ZERO
var _pelvis_y_off: float = 0.0
var _visual_pitch: float = 0.0
var _visual_roll: float = 0.0
var _shadow_mesh: MeshInstance3D
var _bubble: Label3D

# Locomotion state
var _grid_pos: Vector2 = Vector2(2.0, 4.0)
var _target_grid: Vector2 = Vector2(2.0, 4.0)
var _world_pos: Vector3 = Vector3.ZERO
var _yaw: float = 0.6
var _speed: float = 0.0
var _trot_blend: float = 0.0
var _stride_phase: float = 0.0
var _prev_leg_phases: PackedFloat32Array = PackedFloat32Array([0.0, 0.0, 0.0, 0.0])
var _turn_rate: float = 0.0
var _hurry_move: bool = false
var _in_water: bool = false

# Pose & Transition state
var _base_pose: String = "idle"       # Backend-driven pose: idle, rest, eat, gather, happy, alert, hurt, recover
var _pose_timer: float = 0.0
var _micro_pose: String = ""          # Autonomous living micro-action: sniff, look_up, groom, stretch, shake, drink
var _micro_timer: float = 0.0
var _micro_duration: float = 0.0
var _micro_cooldown: float = 2.6
var _preview_pose: String = ""
var _preview_timer: float = 0.0
var _preview_duration: float = 0.0
var _is_resting_state: bool = false   # True when tucked down or transitioning to/from rest
var _transition: String = ""          # "", "rest_down", "rise"
var _transition_t: float = 0.0
var _lie_progress: float = 0.0        # 0.0 = standing, 1.0 = fully curled in rest
var _dead: bool = false
var _thinking: bool = false
var _thinking_elapsed: float = 0.0
var _last_tick: int = -1
var _last_bubble_summary: String = "初到林间，四处张望"

# Living internal drives & environment context
var _anim_t: float = 0.0
var _idle_t: float = 0.0
var _wetness: float = 0.0
var _arousal: float = 0.15
var _comfort: float = 0.60
var _groom_need: float = 0.18
var _thirst: float = 0.15
var _energy: float = 80.0
var _hunger: float = 20.0
var _health: float = 100.0
var _daylight: String = "day"
var _weather: String = "clear"
var _relationship_stage: String = "stranger"
var _visitor_present: bool = false
var _visitor_world: Vector3 = Vector3.ZERO
var _visitor_dist_tiles: float = 99.0
var _nearest_offer_world: Vector3 = Vector3.ZERO
var _has_nearby_offer: bool = false
var _rng: RandomNumberGenerator = RandomNumberGenerator.new()

# Real-time Look-At stimulus tracking
var _stimulus_world: Vector3 = Vector3.ZERO
var _stimulus_timer: float = 0.0
var _stimulus_priority: float = 0.0
var _look_yaw: float = 0.0
var _look_pitch: float = 0.0
var _ear_focus_l: float = 0.0
var _ear_focus_r: float = 0.0

# Lightweight pooled/transient 3D FX (dust puffs, water splash rings, shake droplets, sparkles)
var _fx_items: Array[Dictionary] = []
var _dust_mesh: SphereMesh
var _droplet_mesh: SphereMesh
var _sparkle_mesh: SphereMesh
var _ring_mesh_proto: Mesh
var _shake_fx_accum: float = 0.0
var _drink_fx_accum: float = 0.0
var _sparkle_fx_accum: float = 0.0
var _last_trail_pos: Vector3 = Vector3(9999.0, 0.0, 9999.0)


func setup(lib: RefCounted, ui_font: Font, world_ref: Node3D, fx_root: Node3D) -> void:
	name = "HeroFawn"
	_lib = lib
	_ui_font = ui_font
	_world = world_ref
	_fx_root = fx_root
	_rng.seed = 41209

	_visual = _lib.instantiate("fawn_3d_hero")
	if _visual != null:
		_visual.scale = Vector3.ONE * FAWN_MODEL_SCALE
		add_child(_visual)
		_skel = _find_skeleton(_visual)
		if _skel != null:
			for i in range(_skel.get_bone_count()):
				var bname: String = _skel.get_bone_name(i)
				_bones[bname] = i
				_bone_eulers[bname] = Vector3.ZERO
			if _bones.has("Pelvis"):
				_pelvis_rest = _skel.get_bone_rest(int(_bones["Pelvis"])).origin

	_build_contact_shadow()
	_build_thought_bubble()
	_build_fx_meshes()
	_snap_to_grid(_grid_pos)


func _find_skeleton(root: Node) -> Skeleton3D:
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is Skeleton3D:
			return n as Skeleton3D
		for c in n.get_children():
			stack.append(c)
	return null


func _build_contact_shadow() -> void:
	# Soft olive-brown radial contact shadow (#383B1B), never pure black
	var sz := 64
	var img := Image.create(sz, sz, false, Image.FORMAT_RGBA8)
	var half := float(sz - 1) * 0.5
	for y in range(sz):
		for x in range(sz):
			var dx := (float(x) - half) / half
			var dy := (float(y) - half) / half
			var r := sqrt(dx * dx + dy * dy)
			var a := clampf(1.0 - smoothstep(0.18, 0.96, r), 0.0, 1.0)
			a = pow(a, 1.45) * 0.44
			img.set_pixel(x, y, Color(0.22, 0.23, 0.11, a))
	var tex := ImageTexture.create_from_image(img)

	var quad := QuadMesh.new()
	quad.size = Vector2(1.12, 1.56)
	var mat := StandardMaterial3D.new()
	mat.albedo_texture = tex
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.depth_draw_mode = BaseMaterial3D.DEPTH_DRAW_DISABLED
	mat.no_depth_test = false
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED

	_shadow_mesh = MeshInstance3D.new()
	_shadow_mesh.name = "FawnContactShadow"
	_shadow_mesh.mesh = quad
	_shadow_mesh.material_override = mat
	_shadow_mesh.rotation_degrees = Vector3(-90.0, 0.0, 0.0)
	_shadow_mesh.position = Vector3(0.06, 0.032, -0.06)
	_shadow_mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(_shadow_mesh)


func _build_thought_bubble() -> void:
	_bubble = Label3D.new()
	_bubble.name = "FawnBubble"
	_bubble.position = Vector3(0.0, 1.88, 0.0)
	_bubble.billboard = BaseMaterial3D.BILLBOARD_ENABLED
	_bubble.no_depth_test = true
	_bubble.font_size = 34
	_bubble.pixel_size = 0.0064
	_bubble.modulate = Color(0.99, 0.97, 0.90, 0.97)
	_bubble.outline_modulate = Color(0.22, 0.19, 0.14, 0.94)
	_bubble.outline_size = 8
	if _ui_font != null:
		_bubble.font = _ui_font
	_bubble.text = _last_bubble_summary
	add_child(_bubble)


func _build_fx_meshes() -> void:
	_dust_mesh = SphereMesh.new()
	_dust_mesh.radius = 0.075
	_dust_mesh.height = 0.12
	_dust_mesh.radial_segments = 7
	_dust_mesh.rings = 4

	_droplet_mesh = SphereMesh.new()
	_droplet_mesh.radius = 0.032
	_droplet_mesh.height = 0.072
	_droplet_mesh.radial_segments = 6
	_droplet_mesh.rings = 4

	_sparkle_mesh = SphereMesh.new()
	_sparkle_mesh.radius = 0.042
	_sparkle_mesh.height = 0.084
	_sparkle_mesh.radial_segments = 6
	_sparkle_mesh.rings = 4

	# Ring prototype for water wading/drinking ripples
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var segs := 24
	for i in range(segs):
		var a0 := float(i) / float(segs) * TAU
		var a1 := float(i + 1) / float(segs) * TAU
		var p0 := Vector3(cos(a0) * 0.18, 0.0, sin(a0) * 0.18)
		var p1 := Vector3(cos(a0) * 0.27, 0.0, sin(a0) * 0.27)
		var p2 := Vector3(cos(a1) * 0.27, 0.0, sin(a1) * 0.27)
		var p3 := Vector3(cos(a1) * 0.18, 0.0, sin(a1) * 0.18)
		st.add_vertex(p0); st.add_vertex(p1); st.add_vertex(p2)
		st.add_vertex(p0); st.add_vertex(p2); st.add_vertex(p3)
	_ring_mesh_proto = st.commit()


# ---------------------------------------------------------------------------
# Public Accessors & External Stimuli
# ---------------------------------------------------------------------------

func get_grid_pos() -> Vector2:
	return _grid_pos


func get_world_pos() -> Vector3:
	return _world_pos


func is_moving() -> bool:
	return _speed > 0.12


func preview_action(pose: String) -> void:
	if _dead:
		return
	var norm: String = pose.to_lower()
	if norm == "sleep":
		norm = "rest"
	_preview_pose = norm
	_preview_duration = 3.4 if norm != "rest" else 4.2
	_preview_timer = _preview_duration
	if norm == "rest" and _lie_progress < 0.85:
		_transition = "rest_down"
		_transition_t = _lie_progress * REST_DOWN_DURATION
	elif norm != "rest" and _lie_progress > 0.15:
		_transition = "rise"
		_transition_t = (1.0 - _lie_progress) * RISE_DURATION


func notify_visitor_stimulus(world_pos: Vector3, kind: String) -> void:
	if _dead:
		return
	_stimulus_world = world_pos + Vector3(0.0, 0.55, 0.0)
	_stimulus_timer = 5.0 if kind == "call" else 3.8
	_stimulus_priority = 2.0 if kind == "call" else 1.4

	var dist := _world_pos.distance_to(world_pos)
	if kind == "call" and dist < 16.0:
		if _relationship_stage == "stranger" and dist < 5.5:
			_arousal = minf(1.0, _arousal + 0.38)
			if _lie_progress < 0.25 and _micro_pose.is_empty():
				_start_micro_pose("alert", 2.0)
		else:
			if _lie_progress < 0.25 and _micro_pose.is_empty():
				_start_micro_pose("look_up", 1.8)
	elif kind == "offer-food" and dist < 14.0:
		if _lie_progress < 0.25 and _micro_pose.is_empty():
			_start_micro_pose("sniff", 1.9)


func apply_snapshot(snapshot: Dictionary) -> void:
	var world_data: Dictionary = snapshot.get("world", {})
	if world_data.is_empty():
		return

	var tick_num: int = int(world_data.get("tick", 0))
	_dead = bool(world_data.get("dead", false))

	var sim: Dictionary = snapshot.get("simulation", {})
	var was_thinking := _thinking
	_thinking = bool(sim.get("busy", false))
	if _thinking and not was_thinking:
		_thinking_elapsed = 0.0
	elif not _thinking:
		_thinking_elapsed = 0.0

	var agent: Dictionary = world_data.get("agent", {})
	if not agent.is_empty():
		_energy = float(agent.get("energy", _energy))
		_hunger = float(agent.get("hunger", _hunger))
		_health = float(agent.get("health", _health))
		var ax: float = float(agent.get("x", _target_grid.x))
		var ay: float = float(agent.get("y", _target_grid.y))
		var next_target := Vector2(ax, ay)
		var jump_dist := next_target.distance_to(_grid_pos)
		_target_grid = next_target
		if _last_tick < 0 or tick_num < _last_tick:
			_snap_to_grid(_target_grid)
			_base_pose = "idle"
			_lie_progress = 0.0
			_transition = ""
			_is_resting_state = false
		else:
			_hurry_move = (jump_dist >= 1.65)

	# Environment & relationship context for living internal drives
	var env: Dictionary = snapshot.get("environmentView", {})
	if not env.is_empty():
		_daylight = String(env.get("daylight", _daylight))
		_weather = String(env.get("weather", _weather))

	var rel: Dictionary = snapshot.get("relationshipView", {})
	if not rel.is_empty():
		_relationship_stage = String(rel.get("stage", _relationship_stage))

	var vis: Dictionary = snapshot.get("visitorView", {})
	_visitor_present = bool(vis.get("present", false)) and vis.get("x") != null and vis.get("y") != null
	if _visitor_present:
		var vx: float = float(vis["x"])
		var vy: float = float(vis["y"])
		_visitor_dist_tiles = Vector2(vx, vy).distance_to(_grid_pos)
		_visitor_world = _sample_world_pos(vx, vy) + Vector3(0.0, 0.75, 0.0)
	else:
		_visitor_dist_tiles = 99.0

	_has_nearby_offer = false
	var best_offer_d := 5.5
	var offers: Array = vis.get("offers", [])
	for raw in offers:
		if not (raw is Dictionary):
			continue
		var o: Dictionary = raw
		var ox: float = float(o.get("x", 0))
		var oy: float = float(o.get("y", 0))
		var od := Vector2(ox, oy).distance_to(_grid_pos)
		if od < best_offer_d:
			best_offer_d = od
			_has_nearby_offer = true
			_nearest_offer_world = _sample_world_pos(ox, oy) + Vector3(0.0, 0.25, 0.0)

	# Parse latest event & view for pose + bubble
	var events: Array = snapshot.get("events", [])
	var event_views: Array = snapshot.get("eventViews", [])
	var view_by_tick: Dictionary = {}
	for v in event_views:
		if typeof(v) == TYPE_DICTIONARY and v.has("tick"):
			view_by_tick[int(v["tick"])] = v

	if not events.is_empty():
		var latest: Dictionary = events.back()
		var ev_tick: int = int(latest.get("tick", -1))
		var ev_view: Dictionary = view_by_tick.get(ev_tick, {})
		if tick_num > _last_tick or _last_tick < 0:
			var action_dict: Dictionary = latest.get("action", {})
			var action_type: String = String(action_dict.get("type", "idle")).to_lower()
			if ev_view.get("damage") != null or ev_view.get("visitorStartle") != null:
				_set_backend_pose("hurt", 1.8)
				_hurry_move = true
				_arousal = minf(1.0, _arousal + 0.55)
				_spawn_hoof_burst(_world_pos, 6)
			elif ev_view.get("visitorCare") != null:
				_set_backend_pose("happy", 2.8)
				_comfort = minf(1.0, _comfort + 0.35)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.95, 0.0), 6)
			elif action_type == "eat":
				_set_backend_pose("eat", 2.5)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.55, 0.0), 3)
			elif action_type == "explore":
				_set_backend_pose("gather", 2.3)
			elif action_type == "rest":
				_set_backend_pose("rest", 0.0)
			else:
				_set_backend_pose("idle", 0.0)

		if _dead:
			_last_bubble_summary = "倒在林间草地上…"
		else:
			var raw_summary: Variant = ev_view.get("summary", latest.get("outcome", ""))
			var summary: String = str(raw_summary) if raw_summary != null else ""
			if summary.length() > 24:
				summary = summary.substr(0, 23) + "…"
			if not summary.is_empty():
				_last_bubble_summary = summary
	else:
		_last_bubble_summary = "初到林间，四处张望"

	_last_tick = tick_num


func _set_backend_pose(pose: String, duration: float) -> void:
	_micro_pose = ""
	_micro_timer = 0.0
	_base_pose = pose
	_pose_timer = duration
	if pose == "rest":
		_is_resting_state = true
		if _lie_progress < 0.95 and _transition != "rest_down":
			_transition = "rest_down"
			_transition_t = _lie_progress * REST_DOWN_DURATION
	else:
		_is_resting_state = false
		if _lie_progress > 0.05 and _transition != "rise":
			_transition = "rise"
			_transition_t = (1.0 - _lie_progress) * RISE_DURATION


func _start_micro_pose(pose: String, duration: float) -> void:
	_micro_pose = pose
	_micro_duration = duration
	_micro_timer = duration
	_shake_fx_accum = 0.0
	_drink_fx_accum = 0.0
	_sparkle_fx_accum = 0.0


# ---------------------------------------------------------------------------
# World Coordinate Helpers (delegating to ForestWorld3D)
# ---------------------------------------------------------------------------

func _sample_world_pos(gx: float, gy: float) -> Vector3:
	if _world != null and _world.has_method("grid_to_walk_3d"):
		return _world.call("grid_to_walk_3d", gx, gy) as Vector3
	if _world != null and _world.has_method("grid_to_world_3d"):
		return _world.call("grid_to_world_3d", gx, gy, 0.0) as Vector3
	return Vector3((gx + 0.5) * 3.0, 0.0, (gy + 0.5) * 3.0)


func _sample_walk_height(wx: float, wz: float) -> float:
	if _world != null and _world.has_method("sample_walk_height"):
		return float(_world.call("sample_walk_height", wx, wz))
	if _world != null and _world.has_method("sample_height"):
		return float(_world.call("sample_height", wx, wz))
	return 0.0


func _sample_walk_normal(wx: float, wz: float) -> Vector3:
	if _world != null and _world.has_method("sample_walk_normal"):
		return _world.call("sample_walk_normal", wx, wz) as Vector3
	return Vector3.UP


func _query_in_water(wx: float, wz: float) -> bool:
	if _world != null and _world.has_method("is_in_water"):
		return bool(_world.call("is_in_water", wx, wz))
	return false


func _query_stream_distance(wx: float, wz: float) -> float:
	if _world != null and _world.has_method("distance_to_stream_edge"):
		return float(_world.call("distance_to_stream_edge", wx, wz))
	return 99.0


func _snap_to_grid(g: Vector2) -> void:
	_grid_pos = g
	_world_pos = _sample_world_pos(g.x, g.y)
	position = _world_pos
	rotation.y = _yaw
	_last_trail_pos = _world_pos


# ---------------------------------------------------------------------------
# Main Frame Update
# ---------------------------------------------------------------------------

func _process(delta: float) -> void:
	var dt := minf(delta, 0.05)
	_anim_t += dt
	if _thinking:
		_thinking_elapsed += dt
	if _stimulus_timer > 0.0:
		_stimulus_timer = maxf(0.0, _stimulus_timer - dt)

	_update_preview_and_pose_timers(dt)
	_update_transitions(dt)
	_update_locomotion(dt)
	_update_drives_and_micro_actions(dt)
	_update_look_at(dt)
	_update_thought_bubble()
	_update_fx_items(dt)

	if _visual != null:
		var active_pose := _resolve_active_pose()
		_update_skeleton(dt, active_pose)
		_update_contact_shadow(active_pose)


func _update_preview_and_pose_timers(dt: float) -> void:
	if _preview_timer > 0.0:
		_preview_timer -= dt
		if _preview_timer <= 0.0:
			var ended_preview := _preview_pose
			_preview_pose = ""
			if ended_preview == "rest" and not _is_resting_state and _lie_progress > 0.05:
				_transition = "rise"
				_transition_t = (1.0 - _lie_progress) * RISE_DURATION
	if _pose_timer > 0.0:
		_pose_timer -= dt
		if _pose_timer <= 0.0:
			if _base_pose == "hurt":
				_base_pose = "recover"
				_pose_timer = 1.2
			elif _base_pose != "rest":
				_base_pose = "idle"
	if _micro_timer > 0.0:
		_micro_timer -= dt
		if _micro_timer <= 0.0:
			_micro_pose = ""


func _update_transitions(dt: float) -> void:
	if _transition == "rest_down":
		_transition_t += dt
		_lie_progress = clampf(_transition_t / REST_DOWN_DURATION, 0.0, 1.0)
		if _lie_progress >= 1.0:
			_transition = ""
	elif _transition == "rise":
		_transition_t += dt
		_lie_progress = clampf(1.0 - (_transition_t / RISE_DURATION), 0.0, 1.0)
		if _lie_progress <= 0.0:
			_transition = ""


func _update_locomotion(dt: float) -> void:
	var diff_grid := _target_grid - _grid_pos
	var dist_grid := diff_grid.length()
	var dist_m := dist_grid * 3.0
	var wants_move := (dist_m > 0.06) and not _dead

	# If fawn wants to walk while curled down, trigger graceful rise BEFORE walking!
	if wants_move and _lie_progress > 0.08:
		if _transition != "rise":
			_transition = "rise"
			_transition_t = (1.0 - _lie_progress) * RISE_DURATION
		_is_resting_state = false
		_preview_pose = ""
		_preview_timer = 0.0
		_micro_pose = ""
		_micro_timer = 0.0
		wants_move = false

	var prev_yaw := _yaw
	if wants_move:
		_idle_t = 0.0
		_micro_pose = ""
		_micro_timer = 0.0
		var dir_xz := Vector2(diff_grid.x, diff_grid.y).normalized()
		var desired_yaw := atan2(dir_xz.x, dir_xz.y)
		var yaw_err := absf(wrapf(desired_yaw - _yaw, -PI, PI))

		# Smooth turn rate (faster when trotting, slightly slower when standing still to turn cleanly)
		var turn_k := 7.2 if _hurry_move else 5.8
		_yaw = lerp_angle(_yaw, desired_yaw, clampf(dt * turn_k, 0.0, 1.0))

		# Slow slightly when making sharp turns (>45 deg) so legs step around smoothly
		var turn_throttle := clampf(1.0 - maxf(0.0, yaw_err - 0.55) * 0.58, 0.32, 1.0)
		var base_max := TROT_MAX_SPEED if (_hurry_move or dist_m > 5.0) else WALK_MAX_SPEED
		if _in_water:
			base_max = minf(base_max, 2.25) # Gentle careful wading through shallow stream

		# Graceful deceleration ramp into arrival
		var arrive_factor := clampf(dist_m / DECEL_DIST, 0.16, 1.0)
		var desired_speed := base_max * arrive_factor * turn_throttle
		_speed = move_toward(_speed, desired_speed, ACCEL_RATE * dt)

		var step_m := minf(dist_m, _speed * dt)
		_grid_pos += dir_xz * (step_m / 3.0)

		# Blend smoothly between 4-beat walk and 2-beat trot based on actual velocity
		var target_trot := clampf((_speed - 2.95) / 1.35, 0.0, 1.0)
		_trot_blend = lerpf(_trot_blend, target_trot, clampf(dt * 6.0, 0.0, 1.0))

		# STRIDE-LOCKED PHASE: every meter moved advances exact stride cycle -> zero foot skating!
		var eff_stride := lerpf(WALK_STRIDE_LEN, TROT_STRIDE_LEN, _trot_blend)
		_stride_phase = fmod(_stride_phase + step_m * (TAU / eff_stride), TAU)
		_check_hoof_contacts()
	else:
		_speed = move_toward(_speed, 0.0, ACCEL_RATE * 1.45 * dt)
		_trot_blend = lerpf(_trot_blend, 0.0, clampf(dt * 7.5, 0.0, 1.0))
		if dist_m <= 0.06:
			_hurry_move = false
		_idle_t += dt

		# Gentle idle turn toward strong close stimulus if standing idle & relaxed
		if not _dead and _lie_progress < 0.05 and _stimulus_timer > 0.0 and _base_pose == "idle":
			var to_stim := _stimulus_world - _world_pos
			var flat_d := Vector2(to_stim.x, to_stim.z).length()
			if flat_d > 0.6 and flat_d < 9.0:
				var stim_yaw := atan2(to_stim.x, to_stim.z)
				var err := wrapf(stim_yaw - _yaw, -PI, PI)
				if absf(err) > 0.85:
					_yaw = lerp_angle(_yaw, stim_yaw, clampf(dt * 1.6, 0.0, 1.0))

	_turn_rate = wrapf(_yaw - prev_yaw, -PI, PI) / maxf(dt, 0.001)

	# Place on analytical terrain / wooden footbridge deck
	var wx := (_grid_pos.x + 0.5) * 3.0
	var wz := (_grid_pos.y + 0.5) * 3.0
	var wy := _sample_walk_height(wx, wz)
	_in_water = _query_in_water(wx, wz)
	_world_pos = Vector3(wx, wy, wz)
	position = _world_pos
	rotation.y = _yaw

	# Align visual pitch & roll smoothly to terrain / footbridge slope
	var surf_n := _sample_walk_normal(wx, wz)
	var fwd := Vector3(sin(_yaw), 0.0, cos(_yaw))
	var right := Vector3(cos(_yaw), 0.0, -sin(_yaw))
	# Forward slope dot with normal: uphill (normal tilts back) -> negative pitch (nose UP)
	var target_pitch := clampf(asin(clampf(surf_n.dot(fwd), -0.55, 0.55)) * 0.68, -0.34, 0.34)
	var target_roll := clampf(-asin(clampf(surf_n.dot(right), -0.45, 0.45)) * 0.52, -0.24, 0.24)
	if _dead:
		target_pitch = 0.0
		target_roll = 1.38
	_visual_pitch = lerpf(_visual_pitch, target_pitch, clampf(dt * 7.5, 0.0, 1.0))
	_visual_roll = lerpf(_visual_roll, target_roll, clampf(dt * 7.5, 0.0, 1.0))
	if _visual != null:
		_visual.rotation.x = _visual_pitch
		_visual.rotation.z = _visual_roll

	# Emit trail points cleanly on land/bridge
	if _speed > 0.15 and _last_trail_pos.distance_to(_world_pos) > 0.85:
		_last_trail_pos = _world_pos
		trail_point_added.emit(_world_pos + Vector3(0.0, 0.09, 0.0))


func _check_hoof_contacts() -> void:
	# Check when each leg enters contact stance (crosses phase ~ 0.12*TAU) to fire dust/splash FX!
	var offsets := PackedFloat32Array([
		0.0,                                      # BL
		lerpf(0.25, 0.50, _trot_blend),           # FL (0.25 in walk, 0.50 diagonal in trot)
		lerpf(0.50, 0.50, _trot_blend),           # BR
		lerpf(0.75, 0.00, _trot_blend),           # FR
	])
	var local_hooves: Array[Vector3] = [
		Vector3(0.10, 0.02, -0.42),
		Vector3(0.10, 0.02, 0.18),
		Vector3(-0.10, 0.02, -0.42),
		Vector3(-0.10, 0.02, 0.18),
	]
	for i in range(4):
		var ph := fmod(_stride_phase / TAU + offsets[i], 1.0)
		var prev := _prev_leg_phases[i]
		_prev_leg_phases[i] = ph
		# Detect crossing 0.15 (hoof plant!)
		if prev < 0.15 and ph >= 0.15:
			var wp := _world_pos + local_hooves[i].rotated(Vector3.UP, _yaw)
			if _in_water:
				_spawn_water_ripple(Vector3(wp.x, -0.20, wp.z), 0.72, 1.0)
				_spawn_water_droplets(Vector3(wp.x, -0.14, wp.z), 3, 1.35)
			elif _speed > 1.35:
				_spawn_hoof_dust(wp, 1 if _trot_blend < 0.35 else 2)


# ---------------------------------------------------------------------------
# Continuous Living Internal Drives & Micro-Action Selection
# ---------------------------------------------------------------------------

func _update_drives_and_micro_actions(dt: float) -> void:
	if _dead:
		return

	# Wetness builds during rain, snow, or stream wading
	if _in_water:
		_wetness = minf(1.0, _wetness + dt * 0.24)
	elif _weather == "rain":
		_wetness = minf(1.0, _wetness + dt * 0.065)
	elif _weather == "snow":
		_wetness = minf(1.0, _wetness + dt * 0.032)
	else:
		_wetness = maxf(0.0, _wetness - dt * 0.018)

	# Arousal rises in deep woods (x > 13), night, or close unfamiliar visitor
	var target_arousal := 0.12
	if _daylight == "night":
		target_arousal += 0.18
	if _grid_pos.x >= 13.0:
		target_arousal += 0.20
	if _visitor_present and _visitor_dist_tiles < 4.5 and _relationship_stage != "familiar":
		target_arousal += 0.38
	_arousal = lerpf(_arousal, clampf(target_arousal, 0.0, 1.0), clampf(dt * 0.55, 0.0, 1.0))

	# Comfort rises with good energy, low hunger, cottage clearing, or familiar visitor
	var target_comfort := 0.35
	if _energy > 60.0 and _hunger < 55.0:
		target_comfort += 0.30
	if _grid_pos.x < 4.5:
		target_comfort += 0.18
	if _visitor_present and _relationship_stage == "familiar" and _visitor_dist_tiles < 6.0:
		target_comfort += 0.16
	_comfort = lerpf(_comfort, clampf(target_comfort, 0.0, 1.0), clampf(dt * 0.45, 0.0, 1.0))

	_groom_need = minf(1.0, _groom_need + dt * 0.022)
	var stream_d := _query_stream_distance(_world_pos.x, _world_pos.z)
	if stream_d < 3.4:
		_thirst = minf(1.0, _thirst + dt * 0.055)
	else:
		_thirst = maxf(0.0, _thirst - dt * 0.015)

	# Trigger organic micro-actions when standing idle (including while LLM is thinking!)
	var can_micro := (
		_speed < 0.08
		and _lie_progress < 0.05
		and _transition.is_empty()
		and _preview_pose.is_empty()
		and _base_pose == "idle"
		and _micro_pose.is_empty()
	)
	if not can_micro:
		return

	_micro_cooldown -= dt
	if _micro_cooldown > 0.0:
		return

	# Build weighted micro-behavior table from internal drives
	var candidates: Array[Dictionary] = [
		{"pose": "sniff", "w": 1.3 + (0.9 if _has_nearby_offer else 0.0), "dur": _rng.randf_range(2.2, 3.2)},
		{"pose": "look_up", "w": 1.05 + _arousal * 0.8, "dur": _rng.randf_range(2.0, 2.9)},
	]
	if _wetness > 0.36:
		candidates.append({"pose": "shake", "w": 2.4 + _wetness * 3.0, "dur": 1.45})
	if _arousal > 0.35:
		candidates.append({"pose": "alert", "w": 1.1 + _arousal * 1.9, "dur": _rng.randf_range(2.0, 2.8)})
	if _groom_need > 0.40 and _arousal < 0.55:
		candidates.append({"pose": "groom", "w": 0.9 + _groom_need * 1.8, "dur": _rng.randf_range(2.5, 3.4)})
	if _comfort > 0.58 and _energy > 55.0:
		candidates.append({"pose": "stretch", "w": 0.75 + _comfort * 1.1, "dur": 2.6})
	if stream_d < 2.9 and _thirst > 0.30 and not _in_water:
		candidates.append({"pose": "drink", "w": 2.2 + _thirst * 2.0, "dur": 2.8})

	var total_w := 0.0
	for item in candidates:
		total_w += float(item["w"])
	var pick := _rng.randf() * total_w
	var chosen_pose := "sniff"
	var chosen_dur := 2.4
	for item in candidates:
		pick -= float(item["w"])
		if pick <= 0.0:
			chosen_pose = String(item["pose"])
			chosen_dur = float(item["dur"])
			break

	_start_micro_pose(chosen_pose, chosen_dur)
	if chosen_pose == "shake":
		_wetness = maxf(0.0, _wetness - 0.65)
	elif chosen_pose == "groom":
		_groom_need = 0.0
	elif chosen_pose == "drink":
		_thirst = 0.0

	_micro_cooldown = _rng.randf_range(3.2, 5.8)


func _update_look_at(dt: float) -> void:
	var has_target := false
	var target_w := Vector3.ZERO

	if _stimulus_timer > 0.0:
		has_target = true
		target_w = _stimulus_world
	elif _visitor_present and _visitor_dist_tiles < 7.5:
		has_target = true
		target_w = _visitor_world
	elif _has_nearby_offer:
		has_target = true
		target_w = _nearest_offer_world

	var desired_yaw := 0.0
	var desired_pitch := 0.0
	var desired_ear_l := 0.0
	var desired_ear_r := 0.0

	if has_target and not _dead:
		var head_origin := _world_pos + Vector3(0.0, 0.96 * (1.0 - _lie_progress * 0.42), 0.0)
		var to_t := target_w - head_origin
		var flat_d := Vector2(to_t.x, to_t.z).length()
		if flat_d > 0.35 and flat_d < 20.0:
			var world_yaw := atan2(to_t.x, to_t.z)
			var rel_yaw := wrapf(world_yaw - _yaw, -PI, PI)
			# Only track targets within natural peripheral vision (~115 deg each side)
			if absf(rel_yaw) < 2.05:
				desired_yaw = clampf(rel_yaw, -1.05, 1.05)
				desired_pitch = clampf(-atan2(to_t.y, flat_d), -0.45, 0.52)
				# Swivel ears attentively toward sound/visitor side
				desired_ear_l = clampf(rel_yaw * 0.35, -0.22, 0.38)
				desired_ear_r = clampf(rel_yaw * 0.35, -0.38, 0.22)

	var k := clampf(dt * 6.5, 0.0, 1.0)
	_look_yaw = lerpf(_look_yaw, desired_yaw, k)
	_look_pitch = lerpf(_look_pitch, desired_pitch, k)
	_ear_focus_l = lerpf(_ear_focus_l, desired_ear_l, k)
	_ear_focus_r = lerpf(_ear_focus_r, desired_ear_r, k)


func _update_thought_bubble() -> void:
	if _bubble == null:
		return
	if _dead:
		_bubble.text = "倒在林间草地上…"
	elif _thinking:
		var dots := ".".repeat(1 + (int(floor(_anim_t * 2.4)) % 3))
		var secs := int(floor(_thinking_elapsed))
		if secs >= 2:
			_bubble.text = "竖起耳朵思考中%s %ds" % [dots, secs]
		else:
			_bubble.text = "竖起耳朵思考中%s" % dots
	elif not _preview_pose.is_empty():
		var labels := {
			"drink": "溪边轻饮清泉…",
			"rest": "蜷在草地上打盹…",
			"stretch": "舒舒服服伸个懒腰…",
			"shake": "哗啦啦抖落水珠！",
			"groom": "低头轻轻梳理绒毛…",
			"happy": "欢快地在草地蹦跳！",
			"alert": "竖起耳朵警觉张望…",
		}
		_bubble.text = String(labels.get(_preview_pose, _last_bubble_summary))
	else:
		_bubble.text = _last_bubble_summary

	var base_y := lerpf(1.88, 1.38, _lie_progress)
	_bubble.position.y = base_y + sin(_anim_t * 2.4) * 0.05


func _resolve_active_pose() -> String:
	if _dead:
		return "dead"
	if not _transition.is_empty():
		return _transition
	if not _preview_pose.is_empty():
		return _preview_pose
	if _speed > 0.14:
		return "move"
	if _is_resting_state or _lie_progress > 0.9:
		return "rest"
	if _base_pose != "idle":
		return _base_pose
	if not _micro_pose.is_empty():
		return _micro_pose
	return "idle"


# ---------------------------------------------------------------------------
# 14-Bone Anatomically Verified Procedural Animation Engine
# ---------------------------------------------------------------------------

func _eval_front_leg(cycle_01: float, trot: float) -> Vector2:
	# Returns Vector2(upper_x, lower_x).
	# Front Upper: -X = swing forward (+Z), +X = push back (-Z)
	# Front Lower (carpus/knee): +X = fold lower leg backward (-Z), always >= 0.0
	var p := fmod(cycle_01, 1.0)
	if p < 0.0:
		p += 1.0
	var swing_amp := lerpf(0.35, 0.52, trot)
	var knee_lift := lerpf(0.86, 1.18, trot)
	var duty := lerpf(0.58, 0.44, trot) # 58% stance in walk, 44% in springy trot

	if p < duty:
		# Stance phase: hoof planted, smoothly sweeps from forward (-amp) to backward (+amp)
		var u := p / duty
		var upper := lerpf(-swing_amp, swing_amp, u)
		# Tiny knee cushion on impact, straight through midstance, slight push-off bend at toe-off
		var impact := sin(minf(u * 4.0, 1.0) * PI) * 0.08
		var toe_off := smoothstep(0.72, 1.0, u) * 0.22
		return Vector2(upper, impact + toe_off)
	else:
		# Swing phase: lift knee high early, then reach forward and extend cleanly before plant
		var u := (p - duty) / (1.0 - duty)
		var upper := lerpf(swing_amp, -swing_amp, smoothstep(0.0, 0.92, u))
		var lower := sin(pow(u, 0.82) * PI) * knee_lift
		return Vector2(upper, maxf(0.02, lower))


func _eval_hind_leg(cycle_01: float, trot: float) -> Vector2:
	# Returns Vector2(upper_x, lower_x).
	# Hind Upper: -X = swing forward (+Z), +X = push back (-Z)
	# Hind Lower (hock/tarsus): -X = flex hock FORWARD (+Z, anatomical deer swing!), +X = extend back
	var p := fmod(cycle_01, 1.0)
	if p < 0.0:
		p += 1.0
	var swing_amp := lerpf(0.32, 0.50, trot)
	var hock_flex := lerpf(0.68, 0.96, trot)
	var duty := lerpf(0.58, 0.44, trot)

	if p < duty:
		var u := p / duty
		var upper := lerpf(-swing_amp, swing_amp, u)
		# Gentle hock spring absorption at early stance, extension push at end of stance
		var lower := lerpf(-0.06, 0.16, u) - sin(minf(u * 3.5, 1.0) * PI) * 0.08
		return Vector2(upper, lower)
	else:
		var u := (p - duty) / (1.0 - duty)
		var upper := lerpf(swing_amp, -swing_amp, smoothstep(0.0, 0.90, u))
		# Forward hock flexion (-X!) peaks cleanly in mid-swing so hind hoof clears grass!
		var lower := -sin(pow(u, 0.85) * PI) * hock_flex + (1.0 - u) * 0.12
		return Vector2(upper, lower)


func _fill_rest_pose(targets: Dictionary, t: float) -> float:
	# FK-verified anatomical deer rest tuck:
	# Front knees forward & folded back under chest; hind hocks tucked back, cannons folded forward under flank!
	var slow_b := sin(t * 1.45)
	var dream_nod := smoothstep(0.55, 1.0, sin(t * 0.38)) * 0.14
	var ear_l := smoothstep(0.93, 1.0, sin(t * 1.5 + 0.4)) * 0.24
	var ear_r := smoothstep(0.95, 1.0, sin(t * 1.2 + 2.3)) * 0.24
	targets["Pelvis"] = Vector3(0.06, 0.0, 0.04)
	targets["Chest"] = Vector3(0.04 + slow_b * 0.025, 0.12, -0.02)
	targets["Neck"] = Vector3(0.24 + dream_nod * 0.5, 0.36 + sin(t * 0.28) * 0.06, 0.08)
	targets["Head"] = Vector3(0.18 + dream_nod, 0.26, 0.14)
	targets["EarL"] = Vector3(0.22, 0.0, 0.28 + ear_l)
	targets["EarR"] = Vector3(0.22, 0.0, -0.28 - ear_r)
	# Front legs neatly tucked under chest (slightly asymmetric for natural charm)
	targets["LegFL_Upper"] = Vector3(-1.20, 0.0, 0.14)
	targets["LegFL_Lower"] = Vector3(2.34, 0.0, 0.0)
	targets["LegFR_Upper"] = Vector3(-1.14, 0.0, -0.16)
	targets["LegFR_Lower"] = Vector3(2.26, 0.0, 0.0)
	# Hind legs tucked anatomically: femur back (+0.95), hock flexed tightly forward (-2.05) -> hoof y = +0.044!
	targets["LegBL_Upper"] = Vector3(0.95, 0.0, 0.18)
	targets["LegBL_Lower"] = Vector3(-2.05, 0.0, 0.0)
	targets["LegBR_Upper"] = Vector3(0.92, 0.0, -0.14)
	targets["LegBR_Lower"] = Vector3(-2.00, 0.0, 0.0)
	return -0.30 + slow_b * 0.010


func _update_skeleton(dt: float, active_pose: String) -> void:
	if _skel == null or _bones.is_empty():
		return

	var t := _anim_t
	var targets: Dictionary = {}
	for bname in _bones.keys():
		targets[bname] = Vector3.ZERO
	var pelvis_y := 0.0
	var look_weight := 1.0
	var blend_speed := 10.5

	# Organic independent ear twitches
	var ear_tw_l := smoothstep(0.92, 1.0, sin(t * 1.9 + 0.5)) * 0.30
	var ear_tw_r := smoothstep(0.94, 1.0, sin(t * 1.6 + 2.7)) * 0.30
	var breath := sin(t * (2.3 + _arousal * 1.1))

	match active_pose:
		"dead":
			look_weight = 0.0
			blend_speed = 6.0
			pelvis_y = -0.34
			targets["Neck"] = Vector3(0.32, 0.24, 0.06)
			targets["Head"] = Vector3(0.18, 0.15, 0.0)
			targets["LegFL_Upper"] = Vector3(-0.35, 0.0, 0.12)
			targets["LegFL_Lower"] = Vector3(0.65, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.22, 0.0, -0.10)
			targets["LegFR_Lower"] = Vector3(0.55, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.28, 0.0, 0.12)
			targets["LegBL_Lower"] = Vector3(-0.55, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(0.18, 0.0, -0.10)
			targets["LegBR_Lower"] = Vector3(-0.42, 0.0, 0.0)

		"move":
			look_weight = 0.65
			blend_speed = 14.5
			var speed_ratio := clampf(_speed / WALK_MAX_SPEED, 0.25, 1.65)
			var cyc := _stride_phase / TAU
			# 4-beat lateral walk (BL=0.0, FL=0.25, BR=0.50, FR=0.75) smoothly morphs into 2-beat diagonal trot!
			var p_bl := cyc
			var p_fl := cyc + lerpf(0.25, 0.50, _trot_blend)
			var p_br := cyc + 0.50
			var p_fr := cyc + lerpf(0.75, 0.00, _trot_blend)

			var leg_fl := _eval_front_leg(p_fl, _trot_blend)
			var leg_fr := _eval_front_leg(p_fr, _trot_blend)
			var leg_bl := _eval_hind_leg(p_bl, _trot_blend)
			var leg_br := _eval_hind_leg(p_br, _trot_blend)

			# Scale stride amplitude smoothly when easing in/out of movement
			var amp_scale := clampf(speed_ratio, 0.35, 1.05)
			targets["LegFL_Upper"] = Vector3(leg_fl.x * amp_scale, 0.0, 0.0)
			targets["LegFL_Lower"] = Vector3(leg_fl.y * amp_scale, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(leg_fr.x * amp_scale, 0.0, 0.0)
			targets["LegFR_Lower"] = Vector3(leg_fr.y * amp_scale, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(leg_bl.x * amp_scale, 0.0, 0.0)
			targets["LegBL_Lower"] = Vector3(leg_bl.y * amp_scale, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(leg_br.x * amp_scale, 0.0, 0.0)
			targets["LegBR_Lower"] = Vector3(leg_br.y * amp_scale, 0.0, 0.0)

			# Vertical body rhythm (double-frequency bounce, springier at trot!)
			var g2 := _stride_phase * 2.0
			var g1 := _stride_phase
			var bounce := lerpf(0.032, 0.088, _trot_blend) * amp_scale
			pelvis_y = (0.5 + 0.5 * sin(g2 - 0.5)) * bounce

			# Spine S-wave counter-rotation + banking lean into turns!
			var bank := clampf(-_turn_rate * 0.09, -0.14, 0.14)
			var head_lead := clampf(_turn_rate * 0.18, -0.45, 0.45)
			targets["Pelvis"] = Vector3(sin(g2) * 0.035 * amp_scale, sin(g1) * 0.055 * amp_scale, cos(g1) * 0.045 * amp_scale + bank)
			targets["Chest"] = Vector3(-sin(g2) * 0.04 * amp_scale, -sin(g1) * 0.08 * amp_scale + head_lead * 0.25, -cos(g1) * 0.04 * amp_scale)
			# Natural deer walking head-nod counterbalance (graceful horizontal stabilization!)
			targets["Neck"] = Vector3(0.06 + sin(g2 + 0.6) * lerpf(0.075, 0.045, _trot_blend) * amp_scale, head_lead * 0.55 - sin(g1) * 0.04, 0.0)
			targets["Head"] = Vector3(-0.05 - sin(g2 + 0.6) * lerpf(0.065, 0.04, _trot_blend) * amp_scale, head_lead * 0.45, 0.0)
			targets["EarL"] = Vector3(-0.08 - _trot_blend * 0.08, 0.0, 0.10 + absf(sin(g1)) * 0.14)
			targets["EarR"] = Vector3(-0.08 - _trot_blend * 0.08, 0.0, -0.10 - absf(cos(g1)) * 0.14)

		"rest_down", "rise":
			# Choreographed two-phase stand-up / lie-down!
			# Going down: front knees fold first (0..0.60), hindquarters tuck second (0.30..1.0)
			# Rising up: head lifts & hind legs push up first, front legs unfold cleanly last!
			look_weight = 0.4
			blend_speed = 13.0
			var rest_t: Dictionary = {}
			var rest_py := _fill_rest_pose(rest_t, t)
			var u := _lie_progress
			var front_k := smoothstep(0.0, 0.68, u)
			var hind_k := smoothstep(0.26, 1.0, u)
			var body_k := smoothstep(0.10, 0.95, u)
			pelvis_y = lerpf(0.0, rest_py, body_k)
			# Slight forward bow dip while front knees go down / rise up!
			var bow_dip := sin(u * PI) * 0.18
			targets["Pelvis"] = Vector3.ZERO.lerp(rest_t["Pelvis"], body_k) + Vector3(bow_dip * 0.5, 0.0, 0.0)
			targets["Chest"] = Vector3.ZERO.lerp(rest_t["Chest"], body_k) + Vector3(bow_dip, 0.0, 0.0)
			targets["Neck"] = Vector3.ZERO.lerp(rest_t["Neck"], body_k) + Vector3(-bow_dip * 0.85, 0.0, 0.0)
			targets["Head"] = Vector3.ZERO.lerp(rest_t["Head"], body_k)
			targets["EarL"] = Vector3.ZERO.lerp(rest_t["EarL"], body_k)
			targets["EarR"] = Vector3.ZERO.lerp(rest_t["EarR"], body_k)
			for b in ["LegFL_Upper", "LegFL_Lower", "LegFR_Upper", "LegFR_Lower"]:
				targets[b] = Vector3.ZERO.lerp(rest_t[b], front_k)
			for b in ["LegBL_Upper", "LegBL_Lower", "LegBR_Upper", "LegBR_Lower"]:
				targets[b] = Vector3.ZERO.lerp(rest_t[b], hind_k)

		"rest", "sleep":
			look_weight = 0.35
			blend_speed = 6.5
			pelvis_y = _fill_rest_pose(targets, t)

		"eat", "gather", "forage":
			look_weight = 0.25
			blend_speed = 9.0
			var chew := sin(t * 7.8)
			var search_yaw := sin(t * 1.55) * 0.18
			var bite_dip := smoothstep(0.35, 1.0, sin(t * 2.2)) * 0.10
			pelvis_y = 0.005
			targets["Pelvis"] = Vector3(0.02, 0.0, 0.0)
			targets["Chest"] = Vector3(0.11 + bite_dip * 0.25, search_yaw * 0.25, 0.0)
			targets["Neck"] = Vector3(0.74 + bite_dip + chew * 0.045, search_yaw * 0.65, 0.0)
			targets["Head"] = Vector3(0.32 + chew * 0.13, search_yaw * 0.4, sin(t * 1.9) * 0.07)
			targets["EarL"] = Vector3(0.12, 0.0, 0.18 + ear_tw_l)
			targets["EarR"] = Vector3(0.12, 0.0, -0.18 - ear_tw_r)
			# Staggered graceful grazing front stance (hooves cleanly planted at y >= 0)
			targets["LegFL_Upper"] = Vector3(-0.26, 0.0, 0.05)
			targets["LegFL_Lower"] = Vector3(0.08, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(0.12, 0.0, -0.05)
			targets["LegFR_Lower"] = Vector3(0.06, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.06, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(-0.04, 0.0, 0.0)

		"drink":
			look_weight = 0.18
			blend_speed = 8.0
			var sip := sin(t * 5.2)
			var lift := smoothstep(0.75, 1.0, sin(t * 0.95)) # Occasional brief swallow lift
			pelvis_y = 0.005
			targets["Pelvis"] = Vector3(0.04, 0.0, 0.0)
			targets["Chest"] = Vector3(0.14 * (1.0 - lift * 0.45), 0.0, 0.0)
			targets["Neck"] = Vector3(lerpf(0.84, 0.28, lift) + sip * 0.03, 0.0, 0.0)
			targets["Head"] = Vector3(lerpf(0.28, 0.02, lift) + sip * 0.08, 0.0, 0.0)
			targets["EarL"] = Vector3(0.10, 0.0, 0.22 + ear_tw_l * 0.5)
			targets["EarR"] = Vector3(0.10, 0.0, -0.22 - ear_tw_r * 0.5)
			targets["LegFL_Upper"] = Vector3(-0.30, 0.0, 0.08)
			targets["LegFL_Lower"] = Vector3(0.08, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.24, 0.0, -0.08)
			targets["LegFR_Lower"] = Vector3(0.08, 0.0, 0.0)
			# Spawn gentle water ripples beneath muzzle while sipping!
			_drink_fx_accum += dt
			if lift < 0.35 and _drink_fx_accum >= 0.48:
				_drink_fx_accum = 0.0
				var muzzle_xz := _world_pos + Vector3(0.0, 0.0, 0.92).rotated(Vector3.UP, _yaw)
				var rip_y := maxf(_sample_walk_height(muzzle_xz.x, muzzle_xz.z) + 0.03, -0.19)
				_spawn_water_ripple(Vector3(muzzle_xz.x, rip_y, muzzle_xz.z), 0.55, 0.85)

		"sniff":
			look_weight = 0.35
			blend_speed = 9.5
			var sweep := sin(t * 2.6)
			var twitch := sin(t * 11.0) * 0.045
			targets["Chest"] = Vector3(0.10, sweep * 0.14, 0.0)
			targets["Neck"] = Vector3(0.58 + sin(t * 1.8) * 0.08, sweep * 0.38, 0.0)
			targets["Head"] = Vector3(0.24 + twitch, sweep * 0.32, sweep * 0.10)
			targets["EarL"] = Vector3(-0.10, 0.0, 0.10 + ear_tw_l)
			targets["EarR"] = Vector3(-0.10, 0.0, -0.10 - ear_tw_r)
			targets["LegFL_Upper"] = Vector3(-0.16, 0.0, 0.04)
			targets["LegFR_Upper"] = Vector3(0.08, 0.0, -0.04)

		"look_up":
			look_weight = 0.45
			blend_speed = 8.5
			var scan := sin(t * 1.45) * 0.42
			targets["Chest"] = Vector3(-0.06, scan * 0.15, 0.0)
			targets["Neck"] = Vector3(-0.30, scan * 0.48, 0.0)
			targets["Head"] = Vector3(-0.26 + sin(t * 2.1) * 0.06, scan * 0.40, sin(t * 1.1) * 0.18)
			targets["EarL"] = Vector3(-0.24, -0.10, 0.06 + ear_tw_l)
			targets["EarR"] = Vector3(-0.24, 0.10, -0.06 - ear_tw_r)

		"groom":
			# Adorable curved-neck shoulder/flank licking!
			look_weight = 0.0
			blend_speed = 8.5
			var lick := sin(t * 7.2)
			targets["Pelvis"] = Vector3(0.0, -0.06, 0.03)
			targets["Chest"] = Vector3(0.06, 0.24, -0.04)
			targets["Neck"] = Vector3(0.42 + lick * 0.06, 0.92, 0.22)
			targets["Head"] = Vector3(0.34 + lick * 0.16, 0.68, 0.18)
			targets["EarL"] = Vector3(0.22, 0.0, 0.30)
			targets["EarR"] = Vector3(0.18, 0.0, -0.26)
			targets["LegFL_Upper"] = Vector3(-0.10, 0.0, 0.06)
			targets["LegFR_Upper"] = Vector3(0.06, 0.0, -0.04)

		"stretch":
			# Adorable morning play-bow stretch: rump high, chest low, front legs stretched forward (hooves y >= 0.01)!
			look_weight = 0.1
			blend_speed = 6.5
			var dur := _preview_duration if _preview_pose == "stretch" else maxf(1.8, _micro_duration)
			var rem := _preview_timer if _preview_pose == "stretch" else _micro_timer
			var prog := clampf(1.0 - rem / maxf(dur, 0.1), 0.0, 1.0)
			var env_k := sin(clampf(prog, 0.0, 1.0) * PI)
			env_k = smoothstep(0.0, 0.45, env_k)
			pelvis_y = lerpf(0.0, 0.008, env_k)
			targets["Pelvis"] = Vector3(0.14 * env_k, 0.0, 0.0)
			targets["Chest"] = Vector3(0.22 * env_k, 0.0, 0.0)
			targets["Neck"] = Vector3(-0.34 * env_k, 0.0, 0.0)
			targets["Head"] = Vector3(-0.22 * env_k, 0.0, 0.0)
			targets["EarL"] = Vector3(0.24 * env_k, 0.0, 0.32 * env_k)
			targets["EarR"] = Vector3(0.24 * env_k, 0.0, -0.32 * env_k)
			targets["LegFL_Upper"] = Vector3(-0.82 * env_k, 0.0, 0.06 * env_k)
			targets["LegFL_Lower"] = Vector3(0.14 * env_k, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.78 * env_k, 0.0, -0.06 * env_k)
			targets["LegFR_Lower"] = Vector3(0.14 * env_k, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.06 * env_k, 0.0, 0.0)
			targets["LegBL_Lower"] = Vector3(-0.10 * env_k, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(0.06 * env_k, 0.0, 0.0)
			targets["LegBR_Lower"] = Vector3(-0.10 * env_k, 0.0, 0.0)

		"shake":
			# Real wet-animal axial shake wave propagating from Head -> Neck -> Chest -> Pelvis!
			look_weight = 0.0
			blend_speed = 24.0
			var w := t * 28.0
			var s_head := sin(w)
			var s_neck := sin(w - 0.85)
			var s_chest := sin(w - 1.70)
			var s_pelvis := sin(w - 2.55)
			targets["Pelvis"] = Vector3(0.04, s_pelvis * 0.08, s_pelvis * 0.24)
			targets["Chest"] = Vector3(0.10, s_chest * 0.14, s_chest * 0.34)
			targets["Neck"] = Vector3(0.32, s_neck * 0.24, s_neck * 0.46)
			targets["Head"] = Vector3(0.14, s_head * 0.28, s_head * 0.56)
			targets["EarL"] = Vector3(0.16, 0.0, 0.42 + s_head * 0.48)
			targets["EarR"] = Vector3(0.16, 0.0, -0.42 + s_head * 0.48)
			# Wide stable stance while shaking
			targets["LegFL_Upper"] = Vector3(-0.08, 0.0, 0.10)
			targets["LegFR_Upper"] = Vector3(-0.08, 0.0, -0.10)
			targets["LegBL_Upper"] = Vector3(0.08, 0.0, 0.10)
			targets["LegBR_Upper"] = Vector3(0.08, 0.0, -0.10)
			_shake_fx_accum += dt
			if _shake_fx_accum >= 0.09:
				_shake_fx_accum = 0.0
				_spawn_water_droplets(_world_pos + Vector3(0.0, 0.85, 0.15).rotated(Vector3.UP, _yaw), 3, 2.35)

		"happy", "play", "greet":
			# Joyful fawn pronking hops with crisp tuck & expressive head toss!
			look_weight = 0.55
			blend_speed = 15.0
			var hop_raw := sin(t * 7.8)
			var hop := pow(maxf(0.0, hop_raw), 0.78)
			var crouch := maxf(0.0, -hop_raw) * 0.45
			pelvis_y = hop * 0.38 - crouch * 0.06
			targets["Pelvis"] = Vector3(-hop * 0.20 + crouch * 0.10, 0.0, sin(t * 3.9) * 0.09)
			targets["Chest"] = Vector3(-hop * 0.08 + crouch * 0.08, sin(t * 3.9) * 0.12, 0.0)
			targets["Neck"] = Vector3(-0.22 + crouch * 0.12, sin(t * 3.9) * 0.28, 0.0)
			targets["Head"] = Vector3(-0.14, sin(t * 3.9) * 0.22, sin(t * 3.9) * 0.20)
			targets["EarL"] = Vector3(-0.18, 0.0, 0.18 + hop * 0.26)
			targets["EarR"] = Vector3(-0.18, 0.0, -0.18 - hop * 0.26)
			targets["LegFL_Upper"] = Vector3(-0.56 * hop - 0.12 * crouch, 0.0, 0.0)
			targets["LegFL_Lower"] = Vector3(1.12 * hop + 0.22 * crouch, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.52 * hop - 0.12 * crouch, 0.0, 0.0)
			targets["LegFR_Lower"] = Vector3(1.06 * hop + 0.22 * crouch, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.46 * hop + 0.10 * crouch, 0.0, 0.0)
			targets["LegBL_Lower"] = Vector3(-0.72 * hop - 0.18 * crouch, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(0.44 * hop + 0.10 * crouch, 0.0, 0.0)
			targets["LegBR_Lower"] = Vector3(-0.68 * hop - 0.18 * crouch, 0.0, 0.0)
			_sparkle_fx_accum += dt
			if _sparkle_fx_accum >= 0.34:
				_sparkle_fx_accum = 0.0
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.95 + hop * 0.3, 0.0), 2)

		"hurt", "startled":
			# Sharp startled recoil & wide-eyed flinch!
			look_weight = 0.5
			blend_speed = 18.0
			var flinch := sin(t * 14.0) * 0.04
			pelvis_y = -0.05
			targets["Pelvis"] = Vector3(-0.10, 0.0, flinch)
			targets["Chest"] = Vector3(-0.12, 0.0, -flinch)
			targets["Neck"] = Vector3(-0.34, sin(t * 6.5) * 0.24, 0.0)
			targets["Head"] = Vector3(-0.18, sin(t * 6.5) * 0.20, 0.0)
			targets["EarL"] = Vector3(0.32, 0.22, 0.36)  # Ears pinned sharply back!
			targets["EarR"] = Vector3(0.32, -0.22, -0.36)
			targets["LegFL_Upper"] = Vector3(-0.24, 0.0, 0.10)
			targets["LegFL_Lower"] = Vector3(0.32, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.24, 0.0, -0.10)
			targets["LegFR_Lower"] = Vector3(0.32, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.18, 0.0, 0.10)
			targets["LegBL_Lower"] = Vector3(-0.34, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(0.18, 0.0, -0.10)
			targets["LegBR_Lower"] = Vector3(-0.34, 0.0, 0.0)

		"alert", "recover", "flee":
			# Tall vigilant deer posture, radar-scanning ears!
			look_weight = 0.85
			blend_speed = 13.0
			var scan := sin(t * 2.8) * 0.30
			pelvis_y = 0.03
			targets["Chest"] = Vector3(-0.08, scan * 0.12, 0.0)
			targets["Neck"] = Vector3(-0.30, scan * 0.45, 0.0)
			targets["Head"] = Vector3(-0.16, scan * 0.38, 0.0)
			targets["EarL"] = Vector3(-0.30, -0.18 + sin(t * 4.2) * 0.16, 0.04)
			targets["EarR"] = Vector3(-0.30, 0.18 - sin(t * 3.7) * 0.16, -0.04)

		_:
			# Living breathing idle: subtle hip weight-shift, curious look-around, ear radar, calm posture!
			look_weight = 1.0
			blend_speed = 8.5
			var weight_shift := sin(t * 0.52) * 0.032
			var look_yaw_idle := sin(t * 0.58) * 0.34 + sin(t * 0.24) * 0.18
			var head_tilt := sin(t * 0.44 + 1.1) * 0.14
			var think_perk := 1.0 if _thinking else 0.0

			pelvis_y = breath * 0.011
			targets["Pelvis"] = Vector3(breath * 0.015, 0.0, weight_shift)
			targets["Chest"] = Vector3(breath * 0.028 - think_perk * 0.04, look_yaw_idle * 0.12, -weight_shift * 0.8)
			targets["Neck"] = Vector3(breath * 0.035 - think_perk * 0.14, look_yaw_idle * 0.42, 0.0)
			targets["Head"] = Vector3(-0.04 - think_perk * 0.06, look_yaw_idle * 0.48, head_tilt + think_perk * sin(t * 1.4) * 0.14)
			targets["EarL"] = Vector3(-0.08 - think_perk * 0.18 + ear_tw_l * 0.4, -think_perk * 0.12, 0.08 + ear_tw_l)
			targets["EarR"] = Vector3(-0.08 - think_perk * 0.18 + ear_tw_r * 0.4, think_perk * 0.12, -0.08 - ear_tw_r)
			# Subtle relaxed stance with slight natural knee counter-shift
			targets["LegFL_Upper"] = Vector3(-0.04 + weight_shift * 1.2, 0.0, 0.02)
			targets["LegFR_Upper"] = Vector3(0.03 - weight_shift * 1.2, 0.0, -0.02)
			targets["LegBL_Upper"] = Vector3(0.03, 0.0, 0.02)
			targets["LegBR_Upper"] = Vector3(-0.02, 0.0, -0.02)

	# Additive Real-Time Look-At Layer (tracks visitor, calls, and newly placed berries!)
	if look_weight > 0.01 and (absf(_look_yaw) > 0.005 or absf(_look_pitch) > 0.005):
		targets["Chest"] = (targets["Chest"] as Vector3) + Vector3(0.0, _look_yaw * 0.12 * look_weight, 0.0)
		targets["Neck"] = (targets["Neck"] as Vector3) + Vector3(_look_pitch * 0.36 * look_weight, _look_yaw * 0.40 * look_weight, 0.0)
		targets["Head"] = (targets["Head"] as Vector3) + Vector3(_look_pitch * 0.56 * look_weight, _look_yaw * 0.48 * look_weight, -_look_yaw * 0.09 * look_weight)
		targets["EarL"] = (targets["EarL"] as Vector3) + Vector3(-0.08 * look_weight, _ear_focus_l * look_weight, 0.0)
		targets["EarR"] = (targets["EarR"] as Vector3) + Vector3(-0.08 * look_weight, _ear_focus_r * look_weight, 0.0)

	# Smooth critically-damped exponential interpolation for every bone
	var k := 1.0 - exp(-blend_speed * dt)
	_pelvis_y_off = lerpf(_pelvis_y_off, pelvis_y, k)
	for bname in _bones.keys():
		var idx: int = int(_bones[bname])
		var cur: Vector3 = _bone_eulers[bname]
		var tgt: Vector3 = targets[bname]
		var nxt := cur.lerp(tgt, k)
		_bone_eulers[bname] = nxt
		_skel.set_bone_pose_rotation(idx, Quaternion.from_euler(nxt))

	if _bones.has("Pelvis"):
		var pidx: int = int(_bones["Pelvis"])
		_skel.set_bone_pose_position(pidx, _pelvis_rest + Vector3(0.0, _pelvis_y_off, 0.0))


func _update_contact_shadow(active_pose: String) -> void:
	if _shadow_mesh == null:
		return
	_shadow_mesh.visible = not _in_water
	if _in_water:
		return
	var lift := maxf(0.0, _pelvis_y_off)
	var scale_x := lerpf(1.0, 1.18, _lie_progress) * clampf(1.0 - lift * 0.85, 0.62, 1.15)
	var scale_y := lerpf(1.0, 0.86, _lie_progress) * clampf(1.0 - lift * 0.85, 0.62, 1.15)
	if active_pose == "stretch":
		scale_y *= 1.14
	_shadow_mesh.scale = Vector3(scale_x, scale_y, 1.0)
	var mat := _shadow_mesh.material_override as StandardMaterial3D
	if mat != null:
		var day_alpha := 1.0 if _daylight == "day" else (0.78 if _daylight == "dusk" else 0.45)
		mat.albedo_color = Color(1.0, 1.0, 1.0, day_alpha * clampf(1.0 - lift * 1.4, 0.35, 1.0))


# ---------------------------------------------------------------------------
# Lightweight 3D Hoof Dust, Stream Ripples, Wet Droplets & Golden Sparkles
# ---------------------------------------------------------------------------

func _spawn_hoof_dust(world_pos: Vector3, count: int) -> void:
	if _fx_root == null or _dust_mesh == null:
		return
	for _i in range(count):
		var mi := MeshInstance3D.new()
		mi.mesh = _dust_mesh
		var mat := StandardMaterial3D.new()
		mat.albedo_color = Color(0.84, 0.78, 0.62, 0.48)
		mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
		mi.material_override = mat
		mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		mi.position = world_pos + Vector3(_rng.randf_range(-0.08, 0.08), 0.04, _rng.randf_range(-0.08, 0.08))
		mi.scale = Vector3.ONE * _rng.randf_range(0.55, 0.95)
		_fx_root.add_child(mi)
		_fx_items.append({
			"node": mi,
			"kind": "dust",
			"age": 0.0,
			"max_age": _rng.randf_range(0.38, 0.56),
			"vel": Vector3(_rng.randf_range(-0.45, 0.45), _rng.randf_range(0.45, 0.95), _rng.randf_range(-0.45, 0.45)),
			"base_alpha": 0.46,
		})


func _spawn_hoof_burst(world_pos: Vector3, count: int) -> void:
	_spawn_hoof_dust(world_pos, count)


func _spawn_water_ripple(world_pos: Vector3, start_scale: float, max_age: float) -> void:
	if _fx_root == null or _ring_mesh_proto == null:
		return
	var mi := MeshInstance3D.new()
	mi.mesh = _ring_mesh_proto
	var mat := StandardMaterial3D.new()
	mat.albedo_color = Color(0.90, 0.96, 0.98, 0.62)
	mat.emission_enabled = true
	mat.emission = Color(0.76, 0.90, 0.96)
	mat.emission_energy_multiplier = 0.55
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mi.material_override = mat
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	mi.position = world_pos
	mi.scale = Vector3.ONE * start_scale
	_fx_root.add_child(mi)
	_fx_items.append({
		"node": mi,
		"kind": "ripple",
		"age": 0.0,
		"max_age": max_age,
		"start_scale": start_scale,
		"base_alpha": 0.62,
	})


func _spawn_water_droplets(origin: Vector3, count: int, speed_scale: float) -> void:
	if _fx_root == null or _droplet_mesh == null:
		return
	for _i in range(count):
		var mi := MeshInstance3D.new()
		mi.mesh = _droplet_mesh
		var mat := StandardMaterial3D.new()
		mat.albedo_color = Color(0.84, 0.95, 1.0, 0.82)
		mat.emission_enabled = true
		mat.emission = Color(0.75, 0.92, 1.0)
		mat.emission_energy_multiplier = 0.85
		mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
		mi.material_override = mat
		mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		mi.position = origin + Vector3(_rng.randf_range(-0.18, 0.18), _rng.randf_range(-0.08, 0.16), _rng.randf_range(-0.18, 0.18))
		_fx_root.add_child(mi)
		var ang := _rng.randf_range(0.0, TAU)
		var spd := _rng.randf_range(0.7, 1.4) * speed_scale
		_fx_items.append({
			"node": mi,
			"kind": "droplet",
			"age": 0.0,
			"max_age": _rng.randf_range(0.36, 0.58),
			"vel": Vector3(cos(ang) * spd, _rng.randf_range(0.85, 1.85), sin(ang) * spd),
			"base_alpha": 0.84,
		})


func _spawn_golden_sparkles(origin: Vector3, count: int) -> void:
	if _fx_root == null or _sparkle_mesh == null:
		return
	for _i in range(count):
		var mi := MeshInstance3D.new()
		mi.mesh = _sparkle_mesh
		var mat := StandardMaterial3D.new()
		mat.albedo_color = Color(1.0, 0.92, 0.56, 0.92)
		mat.emission_enabled = true
		mat.emission = Color(1.0, 0.88, 0.42)
		mat.emission_energy_multiplier = 2.6
		mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
		mi.material_override = mat
		mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		mi.position = origin + Vector3(_rng.randf_range(-0.45, 0.45), _rng.randf_range(-0.15, 0.25), _rng.randf_range(-0.45, 0.45))
		_fx_root.add_child(mi)
		_fx_items.append({
			"node": mi,
			"kind": "sparkle",
			"age": 0.0,
			"max_age": _rng.randf_range(0.72, 1.15),
			"vel": Vector3(_rng.randf_range(-0.22, 0.22), _rng.randf_range(0.55, 1.05), _rng.randf_range(-0.22, 0.22)),
			"base_alpha": 0.92,
		})


func _update_fx_items(dt: float) -> void:
	for i in range(_fx_items.size() - 1, -1, -1):
		var it: Dictionary = _fx_items[i]
		var age: float = float(it["age"]) + dt
		var max_age: float = float(it["max_age"])
		var raw_mi: Variant = it["node"]
		if not is_instance_valid(raw_mi):
			_fx_items.remove_at(i)
			continue
		var mi: MeshInstance3D = raw_mi as MeshInstance3D
		if age >= max_age:
			mi.queue_free()
			_fx_items.remove_at(i)
			continue

		it["age"] = age
		var r := age / max_age
		var kind: String = String(it["kind"])
		var mat := mi.material_override as StandardMaterial3D
		if kind == "ripple":
			var s0: float = float(it["start_scale"])
			mi.scale = Vector3.ONE * (s0 + r * 2.6)
			if mat != null:
				mat.albedo_color.a = (1.0 - r) * float(it["base_alpha"])
		elif kind == "droplet":
			var vel: Vector3 = it["vel"]
			vel.y -= 7.8 * dt
			it["vel"] = vel
			mi.position += vel * dt
			mi.scale = Vector3.ONE * (1.0 - r * 0.45)
			if mat != null:
				mat.albedo_color.a = (1.0 - r) * float(it["base_alpha"])
		elif kind == "sparkle":
			var vel: Vector3 = it["vel"]
			mi.position += vel * dt
			var pulse := sin(r * PI)
			mi.scale = Vector3.ONE * (0.4 + pulse * 0.85)
			if mat != null:
				mat.albedo_color.a = pulse * float(it["base_alpha"])
		else:
			# dust
			var vel: Vector3 = it["vel"]
			vel *= (1.0 - dt * 2.5)
			it["vel"] = vel
			mi.position += vel * dt
			mi.scale = Vector3.ONE * (0.65 + r * 1.15)
			if mat != null:
				mat.albedo_color.a = (1.0 - r) * float(it["base_alpha"])
