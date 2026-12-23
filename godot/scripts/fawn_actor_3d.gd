class_name FawnActor3D
extends Node3D

# Visual response to the world snapshot. All leg targets are in metres.
signal water_contact(point: Vector3, strength: float)
signal branch_contact(point: Vector3)
signal footstep_triggered(surface_type: String, world_pos: Vector3, intensity: float)
signal action_sfx_triggered(kind: String, world_pos: Vector3)

const GROWTH_MODELS: Dictionary = {
	"fawn": "fawn_3d_hero", "yearling": "fawn_3d_yearling", "stag": "fawn_3d_stag",
}
var growth_stage: String = ""
var _maturity: float = 0.0
var _guard_yaw: float = 0.0

const LEG_ORDER := ["BL", "FL", "BR", "FR"]
const FAWN_MODEL_SCALE := 1.18
const WALK_MAX_SPEED := 2.65        # m/s (~0.88 tiles/s, calm woodland stroll)
const TROT_MAX_SPEED := 4.75        # m/s (~1.58 tiles/s, hurried multi-tile trot)
const SPRINT_MAX_SPEED := 6.45      # m/s (~2.15 tiles/s, urgent gallop or 2-tile sprint burst)
const BOUND_MAX_SPEED := 6.65       # m/s (~2.22 tiles/s, poised 1-tile dodge leap)
const WALK_STRIDE_LEN := 0.94       # meters per full 4-beat walk cycle (locked to hoof sweep)
const TROT_STRIDE_LEN := 1.48       # meters per full 2-beat trot cycle
const SPRINT_STRIDE_LEN := 2.02     # meters per full canter/gallop cycle
const ACCEL_RATE := 5.6             # m/s^2 smooth acceleration
const DECEL_DIST := 0.62            # meters over which fawn eases smoothly to a stop without choppy tile-to-tile braking

const REST_DOWN_DURATION := 1.04
const RISE_DURATION := 0.90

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
var _coat: ShaderMaterial
var _expression_rng := RandomNumberGenerator.new()
var _blink_remaining := 1.95
var _chew_weight := 0.0
var _feed_weight := 0.0
var _ground_weight := 1.0
var _step_weight := 0.0
var _planted := [false, false, false, false]
var _anchors: Array[Vector3] = [Vector3.ZERO, Vector3.ZERO, Vector3.ZERO, Vector3.ZERO]

# Locomotion state
var _grid_pos: Vector2 = Vector2(2.0, 4.0)
var _footpath: Array[Vector2] = []
var _solids_revision: int = -1
var _drink_yaw: float = 0.0
var _target_grid: Vector2 = Vector2(2.0, 4.0)
var _world_pos: Vector3 = Vector3.ZERO
var _yaw: float = 0.6
var _speed: float = 0.0
var _trot_blend: float = 0.0
var _stride_phase: float = 0.0
var _turn_rate: float = 0.0
var _hurry_move: bool = false
var _gait_mode: String = "walk"       # Single source of truth: "walk" | "trot" | "sprint" | "bound"
var _startled: bool = false           # Backend startledUntilTick > tick
var _sprint_action: bool = false      # Backend explicitly executed action.type == "sprint"
var _in_water: bool = false

# Pose & Transition state
var _base_pose: String = "idle"       # Backend-driven pose: idle, rest, eat, gather, happy, alert, hurt, recover
var _pose_timer: float = 0.0
var _injury_kind: String = ""
var _resume_after_hurt: String = ""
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
var _fatigue: float = 0.0
var _daylight: String = "day"
var _weather: String = "clear"
var _relationship_stage: String = "stranger"
var _visitor_present: bool = false
var _visitor_world: Vector3 = Vector3.ZERO
var _visitor_dist_tiles: float = 99.0
var _nearest_offer_world: Vector3 = Vector3.ZERO
var _has_nearby_offer: bool = false
var _has_meeting_spot: bool = false
var _meeting_spot_grid: Vector2 = Vector2.ZERO
var _meeting_spot_world: Vector3 = Vector3.ZERO
var _meeting_spot_name: String = ""
var _rng: RandomNumberGenerator = RandomNumberGenerator.new()

# Real-time Look-At stimulus tracking
var _stimulus_world: Vector3 = Vector3.ZERO
var _stimulus_timer: float = 0.0
var _stimulus_priority: float = 0.0
var _look_yaw: float = 0.0
var _look_pitch: float = 0.0
var _ear_focus_l: float = 0.0
var _ear_focus_r: float = 0.0

const PREVIEW_LABELS: Dictionary = {
	"defend": "压低鹿角，护住身前…",
	"drink": "预览 · 低头饮水",
	"eat": "预览 · 进食咀嚼",
	"gather": "预览 · 低头采集",
	"hurt": "预览 · 受惊恢复",
	"rest": "蜷在草地上打盹…",
	"stretch": "舒舒服服伸个懒腰…",
	"shake": "哗啦啦抖落水珠！",
	"groom": "低头轻轻梳理绒毛…",
	"happy": "欢快地在草地蹦跳！",
	"alert": "竖起耳朵警觉张望…",
	"run": "预览 · 林间奔跑",
	"jump": "预览 · 腾身跳跃",
}

# Lightweight pooled/transient 3D FX (dust puffs, water splash rings, shake droplets, sparkles)
var _fx_items: Array[Dictionary] = []
var _dust_mesh: QuadMesh
var _dust_texture: ImageTexture
var _droplet_mesh: SphereMesh
var _sparkle_mesh: SphereMesh
var _dust_mat: StandardMaterial3D
var _droplet_mat: StandardMaterial3D
var _sparkle_mat: StandardMaterial3D
var _fruit_target := Vector3.ZERO
var _reaching_for_fruit := false
var _cat_seen: bool = false
var _cat_poised: bool = false
var _sprint: bool = false
var _bound_distance: float = 0.0
var _bound_phase: float = 0.0
var _local_meal: bool = false
var _cat_near: bool = false
var _cat_close: bool = false
var _cat_point: Vector3
var _recoil_offset: Vector3 = Vector3.ZERO
var _missed_pick: bool = false
var _touched_branch := false
var _picked_fruit: MeshInstance3D
var _grip_time := 0.0
var _shake_fx_accum: float = 0.0
var _drink_fx_accum: float = 0.0
var _sparkle_fx_accum: float = 0.0
var _eat_sfx_accum: float = 0.0
var _drink_sfx_accum: float = 0.0
var _shake_sfx_accum: float = 0.0


func setup(lib: RefCounted, ui_font: Font, world_ref: Node3D, fx_root: Node3D) -> void:
	name = "HeroFawn"
	_lib = lib
	_ui_font = ui_font
	_world = world_ref
	_fx_root = fx_root
	_rng.seed = 41209

	_set_growth_stage("fawn")
	_expression_rng.seed = 8421
	_build_contact_shadow()
	_build_thought_bubble()
	_build_fx_meshes()
	_snap_to_grid(_grid_pos)


# Swap only the skin and its rest rig. Keep the actor, route, gait and current pose.
func _set_growth_stage(stage: String) -> void:
	if not GROWTH_MODELS.has(stage):
		stage = "fawn"
	if stage == growth_stage:
		return
	var model: Node3D = _lib.instantiate(GROWTH_MODELS[stage])
	if model == null:
		return
	var skeleton: Skeleton3D = _find_skeleton(model)
	if skeleton == null:
		model.free()
		return
	if _visual != null:
		_visual.hide()
		_visual.queue_free()
	growth_stage = stage
	_maturity = 1.0 if stage == "stag" else (0.48 if stage == "yearling" else 0.0)
	_visual = model
	_visual.scale = Vector3.ONE * FAWN_MODEL_SCALE
	add_child(_visual)
	_setup_coat()
	_skel = skeleton
	_bones.clear()
	_planted.fill(false)
	for i in range(_skel.get_bone_count()):
		var bname: String = _skel.get_bone_name(i)
		_bones[bname] = i
		_bone_eulers[bname] = _bone_eulers.get(bname, Vector3.ZERO)
	_pelvis_rest = _skel.get_bone_rest(int(_bones["Pelvis"])).origin


func _setup_coat() -> void:
	_coat = ShaderMaterial.new()
	_coat.shader = preload("res://shaders/fawn_coat.gdshader")
	var eye := ShaderMaterial.new()
	eye.shader = preload("res://shaders/fawn_eye.gdshader")
	eye.set_shader_parameter("shaped", _maturity > 0.0)
	_coat.set_shader_parameter("maturity", _maturity)
	for child in _visual.find_children("*", "MeshInstance3D", true, false):
		var mesh := child as MeshInstance3D
		for index in range(mesh.mesh.get_surface_count()):
			var source := mesh.get_active_material(index) as StandardMaterial3D
			if source == null:
				continue
			match source.resource_name:
				"Dappled_Coat":
					_coat.set_shader_parameter("coat", source.albedo_texture)
					mesh.set_surface_override_material(index, _coat)
				"Eye_Glossy":
					mesh.set_surface_override_material(index, eye)
				"Antler":
					var antler := ShaderMaterial.new()
					antler.resource_name = "Antler"
					antler.shader = preload("res://shaders/fawn_antler.gdshader")
					mesh.set_surface_override_material(index, antler)
				"Nose":
					if _maturity > 0.0:
						var nose := ShaderMaterial.new()
						nose.shader = preload("res://shaders/fawn_nose.gdshader")
						mesh.set_surface_override_material(index, nose)


func _update_expression(dt: float, pose: String) -> void:
	var alive := pose != "dead"
	_coat.set_shader_parameter("wetness", _wetness)
	_blink_remaining -= dt
	if _blink_remaining < -0.12:
		_blink_remaining = _expression_rng.randf_range(2.6, 6.3)
	var blink := 1.0 - smoothstep(0.025, 0.13, absf(_blink_remaining))
	var sleepy := smoothstep(0.65, 1.0, _lie_progress)
	var tired_lid: float = (_fatigue * 0.34) if not _cat_near else 0.0
	var closure := maxf(blink, maxf(sleepy, tired_lid)) if alive else 1.0
	for side in ["L", "R"]:
		var eye: int = _bones["Eye" + side]
		if _maturity > 0.0:
			# The upper rim slides over the sloping cheek as it closes.
			var offset := Vector3(0.005 if side == "L" else -0.005, 0.0, 0.0025)
			_skel.set_bone_pose_position(eye, _skel.get_bone_rest(eye).origin + offset * closure)
		_skel.set_bone_pose_scale(eye, Vector3(1.0, 1.0 - closure * 0.93, 1.0))
		_skel.set_bone_pose_rotation(eye, Quaternion(Vector3.UP, _look_yaw * 0.12))
	var breath_rate: float = lerpf(2.4 + _arousal + _fatigue * 1.15 + (0.86 if _cat_near else 0.0), 1.45, sleepy)
	var breath := sin(_anim_t * breath_rate) if alive else 0.0
	var chest_expand: float = (0.025 + 0.026 * _fatigue * (1.0 - sleepy * 0.6)) * breath
	_skel.set_bone_pose_scale(_bones.Chest, Vector3(1.0 + chest_expand, 1.0 + chest_expand * 0.42, 1.0))
	var feeding: bool = pose in ["eat", "forage", "drink"] or (pose == "gather" and _reaching_for_fruit and _touched_branch)
	_chew_weight = move_toward(_chew_weight, 1.0 if feeding else 0.0, dt * 5.0)
	var cycle := _anim_t * (6.5 if pose == "drink" else 10.8)
	var opening := (0.5 + 0.5 * sin(cycle)) * _chew_weight
	_skel.set_bone_pose_rotation(_bones.Jaw, Quaternion.from_euler(Vector3(opening * 0.105, 0.025 * cos(cycle) * _chew_weight, 0)))
	var flick := smoothstep(0.84, 1.0, sin(_anim_t * 1.73 + sin(_anim_t * 0.71)))
	var tail := Vector3(0.23 * flick + 0.18 * _trot_blend, sin(13.0 * _anim_t) * flick * 0.52, 0)
	var tail_vitality: float = (1.0 - sleepy) * lerpf(1.0, 0.35, _fatigue)
	_skel.set_bone_pose_rotation(_bones.Tail, Quaternion.from_euler(tail * tail_vitality if alive else Vector3.ZERO))


func _muzzle_length() -> float:
	return 0.234 + 0.061 * _maturity


# A longer neck overshoots the low fruit. Fold the poll above the muzzle
# using the two actual segment lengths; leave the contact radius unchanged.
func _aim_at_branch() -> void:
	var elapsed: float = 2.3 - _pose_timer
	var weight: float = smoothstep(0.16, 0.58, elapsed) - smoothstep(0.72, 1.10, elapsed)
	if weight <= 0.0:
		return
	var neck: Transform3D = _skel.get_bone_global_pose(_bones.Neck)
	var head: Transform3D = _skel.get_bone_global_pose(_bones.Head)
	var offset: Vector3 = _skel.to_local(_fruit_target) - neck.origin
	if offset.z <= 0.0 or absf(offset.x) > 0.35:
		return
	var axis: Vector3 = offset.normalized()
	var pole: Vector3 = Vector3.BACK.slide(axis).normalized()
	var a: float = neck.origin.distance_to(head.origin)
	var b: float = _muzzle_length()
	var d: float = clampf(offset.length(), absf(a - b) + 0.001, a + b - 0.001)
	var along: float = (a*a - b*b + d*d) / (2.0*d)
	var poll: Vector3 = axis * along + pole * sqrt(maxf(0.0, a*a - along*along))
	var neck_inv: Basis = neck.basis.inverse()
	var bend: Quaternion = Quaternion((neck_inv * (head.origin - neck.origin)).normalized(), (neck_inv * poll).normalized())
	var n_rot: Quaternion = _skel.get_bone_pose_rotation(_bones.Neck)
	var corrected: Quaternion = n_rot * Quaternion.IDENTITY.slerp(bend, weight)
	_skel.set_bone_pose_rotation(_bones.Neck, corrected)
	_skel.set_bone_pose_rotation(_bones.Withers, Quaternion.IDENTITY.slerp(corrected, 0.5))
	head = _skel.get_bone_global_pose(_bones.Head)
	var aim: Vector3 = head.basis.inverse() * (neck.origin + offset - head.origin)
	var head_rot: Quaternion = _skel.get_bone_pose_rotation(_bones.Head)
	_skel.set_bone_pose_rotation(_bones.Head, head_rot * Quaternion.IDENTITY.slerp(Quaternion(Vector3.BACK, aim.normalized()), weight))


func _update_muzzle(dt: float, pose: String) -> void:
	var head := _skel.get_bone_global_pose(_bones.Head)
	var muzzle := _skel.global_transform * (head * (Vector3.BACK * _muzzle_length()))
	if pose == "gather" and _reaching_for_fruit and not _touched_branch and _preview_pose.is_empty():
		if muzzle.distance_to(_fruit_target) < 0.085:
			_touched_branch = true
			branch_contact.emit(muzzle)
	if _picked_fruit != null:
		_grip_time += dt
		if pose != "gather" or not _reaching_for_fruit or _grip_time >= 0.95:
			_picked_fruit.queue_free()
			_picked_fruit = null
		else:
			# Keep the fruit just below the lower lip as the head lifts.
			var scale_factor := 0.66 * (1.0 - smoothstep(0.65, 0.95, _grip_time))
			var grip := _skel.global_transform * head
			var center := _picked_fruit.get_aabb().get_center()
			_picked_fruit.global_transform = grip.scaled_local(Vector3.ONE * scale_factor)
			_picked_fruit.global_position = grip * Vector3(0, -0.032, _muzzle_length() - 0.009) - _picked_fruit.global_basis * center
	if pose == "eat" or (pose == "gather" and _local_meal and _reaching_for_fruit and _touched_branch):
		_eat_sfx_accum += dt
		if _eat_sfx_accum >= 0.92:
			_eat_sfx_accum = 0.0
			action_sfx_triggered.emit("eat", muzzle)
	if pose != "drink":
		return
	_drink_fx_accum += dt
	_drink_sfx_accum += dt
	if not _query_in_water(muzzle.x, muzzle.z) or absf(muzzle.y - _world.stream_level()) > 0.045:
		return
	muzzle.y = _world.stream_level() + 0.022
	if _drink_fx_accum >= 0.48:
		_drink_fx_accum = 0.0
		water_contact.emit(muzzle, 0.42)
	if _drink_sfx_accum >= 0.92:
		_drink_sfx_accum = 0.0
		action_sfx_triggered.emit("drink", muzzle)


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
	_bubble.pixel_size = 0.0049
	_bubble.modulate = Color(0.99, 0.97, 0.90, 0.97)
	_bubble.outline_modulate = Color(0.22, 0.19, 0.14, 0.94)
	_bubble.outline_size = 8
	if _ui_font != null:
		_bubble.font = _ui_font
	_bubble.text = _last_bubble_summary
	add_child(_bubble)


func _build_fx_meshes() -> void:
	_dust_mesh = QuadMesh.new()
	_dust_mesh.size = Vector2(0.23, 0.17)
	var dust := Image.create(32, 32, false, Image.FORMAT_RGBA8)
	for y in range(32):
		for x in range(32):
			var r := Vector2(x - 15.5, y - 15.5).length() / 15.5
			dust.set_pixel(x, y, Color(1, 1, 1, pow(maxf(0.0, 1.0 - r * r), 3.0)))
	_dust_texture = ImageTexture.create_from_image(dust)
	_droplet_mesh = SphereMesh.new()
	_droplet_mesh.radius = 0.012
	_droplet_mesh.height = 0.031
	_droplet_mesh.radial_segments = 6
	_droplet_mesh.rings = 4

	_sparkle_mesh = SphereMesh.new()
	_sparkle_mesh.radius = 0.012
	_sparkle_mesh.height = 0.024
	_sparkle_mesh.radial_segments = 6
	_sparkle_mesh.rings = 4

	# Shared per-kind unshaded FX materials (fade per-instance via GeometryInstance3D.transparency — zero per-particle material allocs)
	_dust_mat = StandardMaterial3D.new()
	_dust_mat.albedo_texture = _dust_texture
	_dust_mat.billboard_mode = BaseMaterial3D.BILLBOARD_ENABLED
	_dust_mat.billboard_keep_scale = true
	_dust_mat.albedo_color = Color(0.84, 0.78, 0.62, 0.24)
	_dust_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	_dust_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED

	_droplet_mat = StandardMaterial3D.new()
	_droplet_mat.albedo_color = Color(0.84, 0.95, 1.0, 0.84)
	_droplet_mat.emission_enabled = true
	_droplet_mat.emission = Color(0.75, 0.92, 1.0)
	_droplet_mat.emission_energy_multiplier = 0.85
	_droplet_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	_droplet_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED

	_sparkle_mat = StandardMaterial3D.new()
	_sparkle_mat.albedo_color = Color(1.0, 0.92, 0.56, 0.92)
	_sparkle_mat.emission_enabled = true
	_sparkle_mat.emission = Color(1.0, 0.88, 0.42)
	_sparkle_mat.emission_energy_multiplier = 2.6
	_sparkle_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	_sparkle_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED



# ---------------------------------------------------------------------------
# Public Accessors & External Stimuli
# ---------------------------------------------------------------------------

func get_grid_pos() -> Vector2:
	return _grid_pos


func get_world_pos() -> Vector3:
	return _world_pos


func is_moving() -> bool:
	return _speed > 0.12


func is_live_walk() -> bool:
	return _preview_pose.is_empty() and not _dead and _speed > 0.14 and _bound_distance <= 0.0


func is_bedded() -> bool:
	return _preview_pose.is_empty() and not _dead and _is_resting_state and _lie_progress >= 0.98 and not is_moving()


func flinch_from_cat() -> void:
	if _dead or _base_pose == "hurt":
		return
	var away: Vector3 = _world_pos - _cat_point
	away.y = 0.0
	if away.length_squared() < 0.001:
		away = Vector3(-sin(_yaw), 0.0, -cos(_yaw))
	_recoil_offset = away.normalized() * 0.24
	_arousal = 1.0
	_spawn_hoof_burst(_world_pos, 4)


func react_to_injury(kind: String = "", attack_direction: Vector3 = Vector3.ZERO) -> void:
	_speed = 0.0
	_injury_kind = kind
	_set_backend_pose("hurt", 1.8)
	_hurry_move = true
	_arousal = minf(1.0, _arousal + 0.55)
	if kind == "predator":
		var away: Vector3 = attack_direction if not attack_direction.is_zero_approx() else _world_pos - _cat_point
		away.y = 0.0
		if away.length_squared() < 0.001:
			away = Vector3(-sin(_yaw), 0.0, -cos(_yaw))
		# Stay close during the bite. The larger recoil follows the jaw release.
		_recoil_offset = away.normalized() * (0.06 if not attack_direction.is_zero_approx() else 0.58)
		_spawn_hoof_burst(_world_pos, 9)
	else:
		_spawn_hoof_burst(_world_pos, 6)


func release_from_grip(direction: Vector3) -> void:
	if _injury_kind == "predator" and _base_pose == "hurt" and not is_moving():
		_recoil_offset = direction * 0.27


# The world supplies a visual anchor only for a confirmed wild-fruit collection.
func reach_for_fruit(point: Vector3) -> void:
	if _base_pose == "gather" and not _dead:
		_fruit_target = point
		_reaching_for_fruit = true
		_touched_branch = false


func hold_picked_fruit(cluster: MeshInstance3D) -> void:
	if _picked_fruit != null:
		_picked_fruit.queue_free()
	_picked_fruit = MeshInstance3D.new()
	_picked_fruit.mesh = cluster.mesh
	for i in range(cluster.mesh.get_surface_count()):
		_picked_fruit.set_surface_override_material(i, cluster.get_active_material(i))
	add_child(_picked_fruit)
	_grip_time = 0.0


func preview_action(pose: String) -> void:
	if _dead:
		return
	_reaching_for_fruit = false
	var norm: String = pose.to_lower()
	if norm == "sleep":
		norm = "rest"
	if norm == "defend" and _maturity == 0.0:
		norm = "alert"
	_preview_pose = norm
	_preview_duration = 3.4 if norm != "rest" else 4.2
	if norm == "defend":
		_preview_duration = _guard_duration()
	_preview_timer = _preview_duration
	_eat_sfx_accum = 0.85
	_drink_sfx_accum = 0.90
	_shake_sfx_accum = 0.90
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


func sense_cat(point: Vector3, aware: bool, seen: bool = false, close_now: bool = false, poised: bool = false, smelled: bool = false) -> void:
	if aware and (not _cat_near or (seen and not _cat_seen)):
		_arousal = maxf(_arousal, 0.85)
		_stimulus_timer = 1.8
		_stimulus_world = point
		if _base_pose == "idle" or _is_resting_state:
			_set_backend_pose("alert", 1.8)
	elif close_now and _is_resting_state:
		_set_backend_pose("alert", 1.8)
	elif smelled and not aware:
		# 下风口远距闻到捕食者气味：抬头轻嗅并把耳廓转向来风方向，保持提前警觉但不惊慌狂奔。
		_arousal = maxf(_arousal, 0.42)
		_stimulus_timer = maxf(_stimulus_timer, 1.5)
		_stimulus_world = point
		if _lie_progress < 0.25 and _micro_pose.is_empty():
			_start_micro_pose("sniff", 1.6)
	_cat_near = aware
	_cat_seen = seen
	_cat_poised = poised
	_cat_close = close_now
	_cat_point = point
	_refresh_active_gait()


func _apply_gait_mode(mode: String) -> void:
	_gait_mode = mode
	_sprint = (mode == "sprint" or mode == "bound")


func _gait_profile(mode: String) -> Dictionary:
	match mode:
		"bound":
			return {
				"max_speed": BOUND_MAX_SPEED,
				"accel": 26.0,
				"turn_rate": 16.0,
				"turn_throttle_min": 0.80,
				"fatigue_speed_min": 0.88,
				"fatigue_turn_min": 0.92,
				"cover_floor": 0.85,
				"arrive_floor": 0.72,
				"stride_len": SPRINT_STRIDE_LEN,
			}
		"sprint":
			return {
				"max_speed": SPRINT_MAX_SPEED,
				"accel": 22.0,
				"turn_rate": 14.0,
				"turn_throttle_min": 0.74,
				"fatigue_speed_min": 0.84,
				"fatigue_turn_min": 0.88,
				"cover_floor": 0.78,
				"arrive_floor": 0.62,
				"stride_len": SPRINT_STRIDE_LEN,
			}
		"trot":
			return {
				"max_speed": TROT_MAX_SPEED,
				"accel": 9.5,
				"turn_rate": 8.5,
				"turn_throttle_min": 0.52,
				"fatigue_speed_min": 0.76,
				"fatigue_turn_min": 0.80,
				"cover_floor": 0.68,
				"arrive_floor": 0.48,
				"stride_len": TROT_STRIDE_LEN,
			}
		_:
			return {
				"max_speed": WALK_MAX_SPEED,
				"accel": ACCEL_RATE,
				"turn_rate": 5.8,
				"turn_throttle_min": 0.36,
				"fatigue_speed_min": 0.56,
				"fatigue_turn_min": 0.68,
				"cover_floor": 0.45,
				"arrive_floor": 0.36,
				"stride_len": WALK_STRIDE_LEN,
			}


func _extract_snapshot_threat(snapshot: Dictionary, world_data: Dictionary, tick_num: int) -> Dictionary:
	var perception_raw: Variant = snapshot.get("perception", {})
	var perception: Dictionary = perception_raw if perception_raw is Dictionary else {}
	var lynx_raw: Variant = perception.get("lynx", {})
	var lynx: Dictionary = lynx_raw if lynx_raw is Dictionary else {}
	var seen: bool = bool(lynx.get("seen", false))
	var heard: bool = bool(lynx.get("heard", false))
	var strong_scent: bool = str(lynx.get("scentIntensity", "")) == "strong"
	var close_now: bool = bool(lynx.get("close", false)) or strong_scent
	var poised: bool = bool(lynx.get("poised", false))
	var startled_until: int = int(world_data.get("startledUntilTick", 0))
	return {
		"aware": seen or heard or strong_scent,
		"seen": seen,
		"close": close_now,
		"poised": poised,
		"startled": startled_until > tick_num,
	}


func _resolve_move_gait(jump_dist: float, landing: Vector2, threat_near: bool, threat_urgent: bool, is_sprint_action: bool) -> String:
	_bound_distance = 0.0
	if _footpath.is_empty():
		return "walk"
	if is_sprint_action:
		return "sprint"
	if (threat_near or _startled or _hurry_move) and _energy > 4.0:
		if threat_urgent and _energy >= 10.0 and _footpath.size() == 1 and jump_dist >= 0.8 and jump_dist <= 1.25:
			var start: Vector2 = (_grid_pos + Vector2.ONE * 0.5) * 3.0
			var end: Vector2 = (landing + Vector2.ONE * 0.5) * 3.0
			if _can_bound(start, end):
				_bound_distance = start.distance_to(end)
				_bound_phase = 0.0
				return "bound"
		return "sprint"
	if jump_dist >= 1.65 or (jump_dist * 3.0 > 5.0 and _fatigue < 0.55):
		return "trot"
	return "walk"


func _refresh_active_gait() -> void:
	if _dead or _footpath.is_empty():
		return
	if (_cat_near or _startled or _hurry_move) and _energy > 4.0 and _gait_mode in ["walk", "trot"]:
		_apply_gait_mode("sprint")


func notify_lamp_lit(cottage_world_pos: Vector3) -> void:
	if _dead:
		return
	_stimulus_world = cottage_world_pos + Vector3(0.0, 0.9, 0.0)
	_stimulus_timer = 3.4
	_stimulus_priority = 1.2
	if _lie_progress < 0.25 and _micro_pose.is_empty() and _speed < 0.1:
		_start_micro_pose("look_up", 1.7)


func apply_snapshot(snapshot: Dictionary) -> void:
	_set_growth_stage(str(snapshot.get("growthStage", "fawn")))
	var world_data: Dictionary = snapshot.get("world", {})
	if world_data.is_empty():
		return

	var tick_num: int = int(world_data.get("tick", 0))
	if tick_num != _last_tick:
		_local_meal = false
		_reaching_for_fruit = false
		_resume_after_hurt = ""
		_injury_kind = ""
	_dead = bool(world_data.get("dead", false))

	var sim: Dictionary = snapshot.get("simulation", {})
	var was_thinking := _thinking
	_thinking = bool(sim.get("busy", false))
	if _thinking and not was_thinking:
		_thinking_elapsed = 0.0
	elif not _thinking:
		_thinking_elapsed = 0.0

	var events: Array = snapshot.get("events", [])
	var latest_event_action: String = ""
	if not events.is_empty():
		var peek_latest: Variant = events.back()
		if peek_latest is Dictionary:
			var peek_dict: Dictionary = peek_latest
			if int(peek_dict.get("tick", -1)) == tick_num:
				var peek_act_raw: Variant = peek_dict.get("action", {})
				var peek_act: Dictionary = peek_act_raw if peek_act_raw is Dictionary else {}
				latest_event_action = String(peek_act.get("type", "")).to_lower()
	var is_sprint_action: bool = latest_event_action == "sprint"
	var snap_threat: Dictionary = _extract_snapshot_threat(snapshot, world_data, tick_num)
	var prev_cat_near: bool = _cat_near
	var prev_cat_poised: bool = _cat_poised
	var prev_startled: bool = _startled
	_startled = bool(snap_threat["startled"])

	var agent: Dictionary = world_data.get("agent", {})
	if not agent.is_empty():
		_energy = float(agent.get("energy", _energy))
		_hunger = float(agent.get("hunger", _hunger))
		_health = float(agent.get("health", _health))
		var is_world_reset: bool = _last_tick < 0 or tick_num < _last_tick or tick_num > _last_tick + 1
		if is_world_reset:
			var init_fatigue: float = clampf((35.0 - _energy) / 35.0, 0.0, 1.0)
			if _health < 60.0:
				init_fatigue = maxf(init_fatigue, clampf((60.0 - _health) / 50.0, 0.0, 0.85))
			_fatigue = init_fatigue
		var ax: float = float(agent.get("x", _target_grid.x))
		var ay: float = float(agent.get("y", _target_grid.y))
		var next_target := Vector2(ax, ay)
		var landing: Vector2 = _world.solids.landing(next_target)
		var jump_dist: float = landing.distance_to(_grid_pos)
		if is_world_reset:
			_footpath.clear()
			_speed = 0.0
			_micro_pose = ""
			_micro_timer = 0.0
			_pose_timer = 0.0
			_preview_pose = ""
			_preview_timer = 0.0
			_injury_kind = ""
			_resume_after_hurt = ""
			_cat_near = false
			_cat_seen = false
			_cat_poised = false
			_cat_close = false
			_startled = bool(snap_threat["startled"])
			_hurry_move = false
			_sprint_action = false
			_apply_gait_mode("walk")
			_bound_distance = 0.0
			_arousal = 0.15
			_comfort = 0.60
			_target_grid = landing
			_solids_revision = _world.solids.revision
			_snap_to_grid(landing)
			_base_pose = "idle"
			_lie_progress = 0.0
			_transition = ""
			_is_resting_state = false
		else:
			if landing != _target_grid or _solids_revision != _world.solids.revision or (_footpath.is_empty() and _grid_pos.distance_to(landing) > 0.12):
				_solids_revision = _world.solids.revision
				_target_grid = landing
				_footpath = _world.solids.path(_grid_pos, landing)
				if _footpath.is_empty() and _grid_pos.distance_to(landing) > 0.05:
					var safe_start: Vector2 = _world.solids.landing(_grid_pos)
					if safe_start.distance_to(_grid_pos) > 0.01:
						_footpath = _world.solids.path(safe_start, landing)
				if _footpath.is_empty() and _grid_pos.distance_to(landing) > 0.05:
					if _grid_pos.distance_to(landing) > 6.5:
						_snap_to_grid(landing)
					else:
						# Authoritative fallback: never freeze the 3D deer when a decorative trunk or local grid shift blocks A*.
						_footpath = [landing]
				_sprint_action = is_sprint_action
				# Combine pre-move threat (escaping away) and current-snapshot threat (0-tick lag).
				var threat_near: bool = prev_cat_near or bool(snap_threat["aware"]) or prev_startled or _startled
				var threat_urgent: bool = prev_cat_poised or bool(snap_threat["poised"]) or prev_startled or _startled
				var chosen_gait: String = _resolve_move_gait(jump_dist, landing, threat_near, threat_urgent, is_sprint_action)
				_apply_gait_mode(chosen_gait)
				if is_sprint_action:
					_hurry_move = true
					_spawn_hoof_burst(_world_pos, 7)
				elif _startled:
					_hurry_move = true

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

	# Sync emergent meeting spot (Scene 6) for gentle cross-restart gaze & storybook whisper
	var raw_ms: Variant = snapshot.get("meetingSpot", vis.get("meetingSpot", null))
	if typeof(raw_ms) == TYPE_DICTIONARY and (raw_ms as Dictionary).has("x") and (raw_ms as Dictionary).has("y"):
		var ms: Dictionary = raw_ms
		var mx: float = float(ms.get("x", 0))
		var my: float = float(ms.get("y", 0))
		_has_meeting_spot = true
		_meeting_spot_grid = Vector2(mx, my)
		_meeting_spot_world = _sample_world_pos(mx, my) + Vector3(0.0, 0.72, 0.0)
		var raw_mname: Variant = ms.get("name", "")
		_meeting_spot_name = str(raw_mname) if raw_mname != null else ""
	else:
		_has_meeting_spot = false
		_meeting_spot_name = ""

	# Parse latest event & view for pose + bubble
	var event_views: Array = snapshot.get("eventViews", [])
	var view_by_tick: Dictionary = {}
	for v in event_views:
		if typeof(v) == TYPE_DICTIONARY and v.has("tick"):
			view_by_tick[int(v["tick"])] = v

	if not events.is_empty():
		var latest: Dictionary = events.back()
		var ev_tick: int = int(latest.get("tick", -1))
		var ev_view: Dictionary = view_by_tick.get(ev_tick, {})
		var effects: Dictionary = latest.get("effects", {})
		if tick_num > _last_tick or _last_tick < 0:
			# A new world action takes precedence over a local demonstration.
			_preview_pose = ""
			_preview_timer = 0.0
			var action_dict: Dictionary = latest.get("action", {})
			var action_type: String = String(action_dict.get("type", "idle")).to_lower()
			_local_meal = effects.get("meal",{}).get("source","") == "wild" and ev_tick == tick_num and _last_tick >= 0
			_missed_pick = action_type == "explore" and not ev_view.get("collected",false) and not latest.get("observation",{}).get("foodRemaining",0)
			var fresh: bool = _last_tick >= 0 and tick_num == _last_tick + 1 and ev_tick == tick_num
			if fresh and action_type == "defend" and effects.has("defense") and _maturity > 0.0:
				var defense: Dictionary = effects["defense"]
				var toward: Vector3 = _sample_world_pos(float(defense.x), float(defense.y)) - _world_pos
				_guard_yaw = atan2(toward.x, toward.z)
				_set_backend_pose("defend", _guard_duration())
			elif fresh and effects.has("hazard"):
				# The forest synchronizes this reaction with the actual branch contact.
				if action_type in ["eat", "rest"]:
					_resume_after_hurt = action_type
				_set_backend_pose("gather" if action_type == "explore" or _local_meal else "idle", 2.3)
			elif effects.has("predator"):
				if ev_tick == tick_num and tick_num == _last_tick + 1 and _last_tick >= 0:
					if _world != null and _world._lynx != null:
						# Wait for the lynx's 3-phase pounce impact frame to trigger the synchronized knockback!
						_set_backend_pose("alert", 0.65)
					else:
						react_to_injury("predator")
			elif ev_view.get("damage") != null or ev_view.get("visitorStartle") != null:
				if ev_tick == tick_num and tick_num == _last_tick + 1 and _last_tick >= 0:
					react_to_injury()
			elif ev_view.get("keepsake") != null:
				_set_backend_pose("happy", 2.4)
				_comfort = minf(1.0, _comfort + 0.25)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.85, 0.0), 6)
			elif effects.has("meal"):
				_set_backend_pose("gather" if _local_meal else "eat", 2.3 if _local_meal else 2.5)
				_eat_sfx_accum = 0.70
			elif ev_view.get("visitorCare") != null:
				_set_backend_pose("happy", 2.8)
				_comfort = minf(1.0, _comfort + 0.35)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.95, 0.0), 6)
			elif ev_view.get("lampShelter") != null:
				_set_backend_pose("rest", 0.0)
				_comfort = minf(1.0, _comfort + 0.30)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.70, 0.0), 5)
			elif action_type == "eat":
				_set_backend_pose("eat", 2.5)
				_spawn_golden_sparkles(_world_pos + Vector3(0.0, 0.55, 0.0), 3)
			elif action_type == "explore":
				_set_backend_pose("gather", 2.3)
			elif action_type == "sprint":
				_set_backend_pose("alert", 1.4)
			elif action_type == "rest":
				var rest_outcome: String = str(latest.get("outcome", ""))
				if _cat_close or bool(snap_threat["close"]) or "不敢合眼" in rest_outcome:
					_set_backend_pose("alert", 2.4)
				else:
					_set_backend_pose("rest", 0.0)
			else:
				_set_backend_pose("idle", 0.0)

		if _dead:
			_last_bubble_summary = "倒在林间草地上…"
		elif effects.has("predatorMiss"):
			_last_bubble_summary = "疾奔甩开扑击！" if is_sprint_action else "山猫扑空了"
		elif effects.has("predator"):
			var pred_fx: Dictionary = effects["predator"] if effects["predator"] is Dictionary else {}
			var p_dmg: int = int(pred_fx.get("healthLoss", 0))
			_last_bubble_summary = "遭山猫扑咬！健康-%d" % p_dmg if p_dmg > 0 else "遭山猫扑咬！"
		elif is_sprint_action:
			_last_bubble_summary = "疾奔拉开距离！"
		else:
			var raw_summary: Variant = ev_view.get("cause", ev_view.get("summary", latest.get("outcome", "")))
			var summary: String = str(raw_summary) if raw_summary != null else ""
			if summary.begins_with("移动到"):
				summary = "有些走不动了" if ev_view.has("exhaustion") else ""
			if summary.length() > 24:
				summary = summary.substr(0, 23) + "…"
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
	_eat_sfx_accum = 0.85
	_drink_sfx_accum = 0.90
	_shake_sfx_accum = 0.90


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


func _query_surface_type(wx: float, wz: float) -> String:
	if _world != null and _world.has_method("sample_surface_type"):
		return String(_world.call("sample_surface_type", wx, wz))
	return "water" if _in_water else "grass"


func _query_stream_distance(wx: float, wz: float) -> float:
	if _world != null and _world.has_method("distance_to_stream_edge"):
		return float(_world.call("distance_to_stream_edge", wx, wz))
	return 99.0


func _snap_to_grid(g: Vector2) -> void:
	_grid_pos = g
	_planted.fill(false)
	_step_weight = 0.0
	_recoil_offset = Vector3.ZERO
	_world_pos = _sample_world_pos(g.x, g.y)
	position = _world_pos
	rotation.y = _yaw


# ---------------------------------------------------------------------------
# Main Frame Update
# ---------------------------------------------------------------------------

func _process(delta: float) -> void:
	var dt: float = minf(delta, 0.05)
	if _world != null and _world.has_method("is_in_hitstop") and bool(_world.call("is_in_hitstop")):
		dt *= 0.08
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


func waiting_for_interaction() -> bool:
	# Rising and finishing a step take priority over the next feeding animation.
	return _base_pose in ["eat", "gather", "defend"] and (_transition != "" or _speed > 0.14)


func _update_preview_and_pose_timers(dt: float) -> void:
	if _preview_timer > 0.0:
		_preview_timer -= dt
		if _preview_timer <= 0.0:
			var ended_preview := _preview_pose
			_preview_pose = ""
			if _is_resting_state and _lie_progress < 0.95:
				_transition = "rest_down"
				_transition_t = _lie_progress * REST_DOWN_DURATION
			elif ended_preview == "rest" and not _is_resting_state and _lie_progress > 0.05:
				_transition = "rise"
				_transition_t = (1.0 - _lie_progress) * RISE_DURATION
	if _pose_timer > 0.0 and not waiting_for_interaction():
		_pose_timer -= dt
		if _pose_timer <= 0.0:
			_reaching_for_fruit = false
			if _base_pose == "hurt":
				_base_pose = "recover"
				_pose_timer = 1.2 if _resume_after_hurt.is_empty() else 0.45
			elif _base_pose == "recover" and not _resume_after_hurt.is_empty():
				_set_backend_pose(_resume_after_hurt, 2.5 if _resume_after_hurt == "eat" else 0.0)
				_resume_after_hurt = ""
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


func _can_bound(start: Vector2, end: Vector2) -> bool:
	if not _world.solids._clear(start, end):
		return false
	for i in 7:
		var p: Vector2 = start.lerp(end, float(i) / 6.0)
		if _query_surface_type(p.x,p.y) != "grass" or _sample_walk_normal(p.x,p.y).y < 0.86:
			return false
	return true


func _update_locomotion(dt: float) -> void:
	while not _footpath.is_empty() and _grid_pos.distance_to(_footpath[0]) <= 0.02:
		_grid_pos = _footpath.pop_front()
	var diff_grid: Vector2 = Vector2.ZERO if _footpath.is_empty() else _footpath[0] - _grid_pos
	var dist_grid := diff_grid.length()
	var dist_m := dist_grid * 3.0
	var flinching: bool = _base_pose == "hurt" and _pose_timer > 1.28
	var wants_move: bool = dist_m > 0.06 and not _dead and not flinching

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

		# Single-source gait profile controls turn responsiveness, fatigue floor and brush resistance.
		var profile: Dictionary = _gait_profile(_gait_mode)
		var fatigue_turn: float = lerpf(1.0, float(profile["fatigue_turn_min"]), _fatigue)
		var turn_k: float = float(profile["turn_rate"]) * fatigue_turn
		_yaw = lerp_angle(_yaw, desired_yaw, clampf(dt * turn_k, 0.0, 1.0))

		var turn_throttle: float = clampf(1.0 - maxf(0.0, yaw_err - 0.55) * 0.52, float(profile["turn_throttle_min"]), 1.0)
		var fatigue_speed: float = lerpf(1.0, float(profile["fatigue_speed_min"]), _fatigue)
		var on_ground: Vector2 = (_grid_pos + Vector2.ONE * 0.5) * 3.0
		var cover: float = maxf(_world.solids.speed_at(on_ground), float(profile["cover_floor"]))
		var slope: float = clampf(_sample_walk_normal(on_ground.x, on_ground.y).y, 0.72 if _sprint else 0.65, 1.0)
		var base_max: float = float(profile["max_speed"]) * fatigue_speed * cover * slope
		if _in_water:
			base_max = minf(base_max, 2.85 if _sprint else 2.25) # Careful wading through shallow stream

		var arrive_factor: float = 1.0 if _footpath.size() > 1 else clampf(dist_m / DECEL_DIST, float(profile["arrive_floor"]), 1.0)
		var desired_speed: float = base_max * arrive_factor * turn_throttle
		if _sprint and _footpath.size() == 1:
			desired_speed = minf(desired_speed, sqrt(36.0 * dist_m))
		_speed = move_toward(_speed, desired_speed, float(profile["accel"]) * dt)

		var step_m := minf(dist_m, _speed * dt)
		var landing: Vector2 = on_ground + dir_xz*step_m
		if not _world.solids._clear(on_ground,landing):
			_speed = 0.0
			_bound_distance = 0.0
			if _gait_mode == "bound":
				_apply_gait_mode("sprint")
			_footpath = _world.solids.path(_grid_pos,_target_grid)
			return
		_grid_pos += dir_xz * (step_m / 3.0)
		if _bound_distance > 0.0:
			_bound_phase = clampf(1.0 - (dist_m - step_m) / _bound_distance, 0.0, 1.0)

		# Blend smoothly between 4-beat walk and 2-beat trot based on actual velocity
		var target_trot := clampf((_speed - 2.95) / 1.35, 0.0, 1.0)
		_trot_blend = lerpf(_trot_blend, target_trot, clampf(dt * 6.0, 0.0, 1.0))

		# Keep the gait in phase with distance travelled, including acceleration.
		var eff_stride: float = float(profile["stride_len"]) if _sprint else lerpf(WALK_STRIDE_LEN, TROT_STRIDE_LEN, _trot_blend)
		_stride_phase = fmod(_stride_phase + step_m * (TAU / eff_stride), TAU)
	else:
		_speed = move_toward(_speed, 0.0, ACCEL_RATE * 1.45 * dt)
		_trot_blend = lerpf(_trot_blend, 0.0, clampf(dt * 7.5, 0.0, 1.0))
		if dist_m <= 0.06:
			if _sprint:
				# Finish the landing once, without phantom steps during the braking tail.
				if _bound_distance > 0.0 and _preview_pose.is_empty() and not _dead:
					_hoof_contact(_world_pos)
				_speed = 0.0
			_apply_gait_mode("walk")
			_bound_distance = 0.0
			_sprint_action = false
			_hurry_move = _startled
		_idle_t += dt

		if _micro_pose == "drink":
			_yaw = lerp_angle(_yaw, _drink_yaw, 1.0-exp(-6.0*dt))
		if _base_pose == "defend":
			_yaw = lerp_angle(_yaw, _guard_yaw, 1.0 - exp(-13.0 * dt))
		if _reaching_for_fruit and _base_pose == "gather":
			var to_fruit := _fruit_target - _world_pos
			_yaw = lerp_angle(_yaw, atan2(to_fruit.x, to_fruit.z), 1.0 - exp(-8.0 * dt))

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
	if _recoil_offset.length_squared() > 0.0001:
		_recoil_offset = _recoil_offset.lerp(Vector3.ZERO, 1.0 - exp(-6.8 * dt))
	else:
		_recoil_offset = Vector3.ZERO
	if not _recoil_offset.is_zero_approx() and not _world.solids._clear(Vector2(wx,wz), Vector2(wx+_recoil_offset.x,wz+_recoil_offset.z)):
		_recoil_offset = Vector3.ZERO
	position = _world_pos + _recoil_offset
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


func _hoof_contact(wp: Vector3) -> void:
	var surface: String = _query_surface_type(wp.x, wp.z)
	var intensity: float = clampf(_speed / WALK_MAX_SPEED, 0.45, 1.35)
	footstep_triggered.emit(surface, wp, intensity)
	if surface == "water":
		var surface_pos := Vector3(wp.x, _world.stream_level(), wp.z)
		water_contact.emit(surface_pos, intensity)
		_spawn_water_droplets(surface_pos, roundi(4.0 * intensity), intensity * 0.68)
	elif _speed > 1.35 and surface == "grass" and _world.ground_is_dry():
		_spawn_hoof_dust(wp, 1 if _trot_blend < 0.35 else 2)


# ---------------------------------------------------------------------------
# Continuous Living Internal Drives & Micro-Action Selection
# ---------------------------------------------------------------------------

func _update_drives_and_micro_actions(dt: float) -> void:
	if _dead:
		return

	# Smooth physical fatigue drive from real energy (below 35) and low health
	var raw_fatigue: float = clampf((35.0 - _energy) / 35.0, 0.0, 1.0)
	if _health < 60.0:
		raw_fatigue = maxf(raw_fatigue, clampf((60.0 - _health) / 50.0, 0.0, 0.85))
	_fatigue = lerpf(_fatigue, raw_fatigue, clampf(dt * 1.8, 0.0, 1.0))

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

	# Trigger organic micro-actions when standing idle (suppressed when heavily fatigued)
	var can_micro := (
		not _cat_near and _speed < 0.08
		and _fatigue < 0.65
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
	if _thirst > 0.30 and _world_pos.y <= _world.stream_level() + 0.035 and _query_surface_type(_world_pos.x,_world_pos.z) != "wood":
		for offset: float in [0.0,0.55,-0.55,1.1,-1.1,1.65,-1.65,2.2,-2.2,PI]:
			var angle: float = _yaw+offset
			var reach: Vector3 = _world_pos + Vector3(sin(angle), 0.0, cos(angle)) * 0.54
			if _query_in_water(reach.x, reach.z):
				_drink_yaw = angle
				candidates.append({"pose": "drink", "w": 2.2 + _thirst * 2.0, "dur": 2.8})
				break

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

	if _cat_near:
		has_target = true
		target_w = _cat_point
		if not _cat_seen:
			target_w += Vector3(sin(_anim_t*3.7),0.0,cos(_anim_t*3.7))*2.1
	elif _stimulus_timer > 0.0:
		has_target = true
		target_w = _stimulus_world
	elif _visitor_present and _visitor_dist_tiles < 7.5:
		has_target = true
		target_w = _visitor_world
	elif _has_nearby_offer:
		has_target = true
		target_w = _nearest_offer_world
	elif _has_meeting_spot and not _visitor_present and _grid_pos.distance_to(_meeting_spot_grid) <= 2.4:
		has_target = true
		target_w = _meeting_spot_world + Vector3(sin(_anim_t * 0.55) * 0.9, 0.15, cos(_anim_t * 0.45) * 0.9)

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
	var next_text: String = _last_bubble_summary
	if _dead:
		next_text = "倒在林间草地上…"
	elif _base_pose in ["hurt", "recover"] and not _injury_kind.is_empty():
		next_text = _last_bubble_summary
	elif _thinking:
		var dots: String = ".".repeat(1 + (int(floor(_anim_t * 2.4)) % 3))
		var secs: int = int(floor(_thinking_elapsed))
		var think_prefix: String = (
			"附近有山猫逼近，浑身紧绷" if _cat_close
			else ("有些喘不过气，慢慢想着" if (_energy <= 0.0 or _fatigue > 0.82)
			else ("有点累了，垂着耳思考中" if _fatigue > 0.35 else "竖起耳朵思考中"))
		)
		next_text = "%s%s %ds" % [think_prefix, dots, secs] if secs >= 2 else "%s%s" % [think_prefix, dots]
	elif not _preview_pose.is_empty():
		next_text = String(PREVIEW_LABELS.get(_preview_pose, _last_bubble_summary))
	elif _has_meeting_spot and not _visitor_present and _speed < 0.08 and _base_pose == "idle" and _grid_pos.distance_to(_meeting_spot_grid) <= 1.35:
		next_text = "你常在这里停一会儿"
	if _bubble.text != next_text:
		_bubble.text = next_text
	var target_col: Color = Color(0.99, 0.97, 0.90, 0.97)
	if not _dead and _injury_kind == "predator" and _base_pose in ["hurt", "recover"]:
		target_col = Color(1.0, 0.62, 0.54, 0.99)
	elif not _dead and _cat_close:
		target_col = Color(1.0, 0.89, 0.66, 0.98)
	if _bubble.modulate != target_col:
		_bubble.modulate = target_col

	var base_y: float = lerpf(1.88, 1.38, _lie_progress) + 0.77 * _maturity
	_bubble.position.y = base_y + sin(_anim_t * 2.4) * 0.05


func _resolve_active_pose() -> String:
	if _dead:
		return "dead"
	if not _transition.is_empty():
		return _transition
	if not _preview_pose.is_empty():
		if _preview_pose == "hurt" and _preview_timer <= 1.6:
			return "recover"
		return _preview_pose
	if _speed > 0.14:
		if _bound_distance > 0.0:
			return "jump"
		return "run" if _sprint and not _in_water else "move"
	if _is_resting_state or _lie_progress > 0.9:
		return "rest"
	if _base_pose != "idle":
		return _base_pose
	if not _micro_pose.is_empty():
		return _micro_pose
	if _cat_near:
		return "alert"
	return "idle"


# ---------------------------------------------------------------------------
# Pose composition and terrain contact
# ---------------------------------------------------------------------------

func _leg_phase(index: int) -> float:
	if _sprint or _preview_pose == "run":
		# Canter: hind pair, leading forefoot, short suspension.
		return fposmod(_stride_phase / TAU - [0.0, 0.39, 0.12, 0.51][index], 1.0)
	# Hind legs stay half a cycle apart. The forelegs converge on diagonal pairs.
	var offset := 0.5 if index >= 2 else 0.0
	if index % 2 == 1:
		offset += lerpf(0.25, 0.50, _trot_blend)
	return fposmod(_stride_phase / TAU + offset, 1.0)


# Local preview must never elicit a response from a real lynx.
func defense_phase() -> float:
	if _base_pose != "defend" or _dead or not _preview_pose.is_empty() or waiting_for_interaction():
		return -1.0
	return _guard_phase()


func _guard_duration() -> float:
	return 1.48 if growth_stage == "stag" else 1.17


func _guard_phase() -> float:
	var left: float = _preview_timer if _preview_pose == "defend" else _pose_timer
	return clampf(1.0 - left / _guard_duration(), 0.0, 1.0)


func _ground_legs(pose: String, dt: float) -> void:
	var walking: bool = pose == "move" or pose == "run"
	var free_pose := pose in ["jump", "dead", "happy", "play", "greet", "stretch"]
	_ground_weight = move_toward(_ground_weight, 0.0 if free_pose else 1.0, dt * 7.0)
	var stride: float = 2.02 if pose == "run" else lerpf(WALK_STRIDE_LEN, TROT_STRIDE_LEN, _trot_blend)
	var duty: float = 0.32 if pose == "run" else lerpf(0.58, 0.44, _trot_blend)
	var approach: float = smoothstep(0.0, 0.55, _speed) if walking else 0.0
	if _preview_pose == "run":
		approach = 1.0
		_stride_phase = fmod(_stride_phase + dt*14.5, TAU)
	_step_weight = move_toward(_step_weight, approach, dt * 7.0)
	var tuck := smoothstep(0.31, 0.42, -_pelvis_y_off)
	var spread := smoothstep(0.25, 1.0, _feed_weight)
	for i in range(4):
		var leg: String = LEG_ORDER[i]
		var upper: int = _bones["Leg" + leg + "_Upper"]
		var lower: int = _bones["Leg" + leg + "_Lower"]
		var hoof: int = _bones["Hoof" + leg]
		var rest := _skel.get_bone_global_rest(hoof).origin
		var sole := rest - Vector3.UP * rest.y
		var front := i % 2 == 1
		if pose == "defend":
			var phase_guard: float = _guard_phase()
			var brace: float = smoothstep(0.12, 0.39, phase_guard) - smoothstep(0.64, 0.96, phase_guard)
			sole.x *= 1.0 + 0.41 * brace
			sole.z += ((0.19 if leg == "FL" else 0.07) if front else -0.065) * brace
		if not front:
			# Fold the thigh under the haunch as the pelvis settles.
			var hip := _skel.get_bone_rest(upper).origin
			_skel.set_bone_pose_position(upper, hip + Vector3.BACK * 0.135 * tuck)
		var phase := _leg_phase(i)
		var swing := clampf((phase - duty) / (1.0 - duty), 0.0, 1.0)
		var travel := duty * 0.5 - phase + smoothstep(0.0, 1.0, swing)
		sole.z += travel * stride * _step_weight / FAWN_MODEL_SCALE
		if front:
			sole.z += (0.30 if i == 1 else -0.29) * spread
			sole.x *= 1.0 + spread * 0.6
		if _lie_progress > 0.0:
			var folded := _skel.get_bone_global_pose(hoof).origin
			sole.x = lerpf(sole.x, folded.x, _lie_progress)
			sole.z = lerpf(sole.z, folded.z, _lie_progress)
		var target := _skel.global_transform * sole
		if walking and phase < duty and _preview_pose.is_empty():
			if not _planted[i] or _anchors[i].distance_to(target) > 0.22:
				_anchors[i] = target
			target = target.lerp(_anchors[i], _step_weight)
		var contact := walking and phase < duty
		target.y = _sample_walk_height(target.x, target.z)
		var normal := _sample_walk_normal(target.x, target.z)
		if contact and not _planted[i] and _preview_pose.is_empty():
			_hoof_contact(target)
		_planted[i] = contact
		target.y += sin(PI * swing) * (0.235 if pose == "run" else lerpf(0.115, 0.19, _trot_blend)) * _step_weight
		# Put the recoil into the IK target too, otherwise the planted-hoof
		# constraint cancels the leg animation and the hoof never leaves the mud.
		if pose == "hurt" and _preview_pose.is_empty() and leg == "FL":
			var elapsed: float = 1.8 - _pose_timer
			if _injury_kind == "bog":
				target.y += -0.055 * (1.0 - smoothstep(0.04,0.2,elapsed)) + 0.24 * sin(PI * smoothstep(0.07,0.56,elapsed))
			elif _injury_kind == "thorn":
				target.y += 0.19 * sin(PI * smoothstep(0.0,0.47,elapsed))
		if pose == "defend" and front:
			var stamp: float = _guard_phase() + (0.08 if leg == "FR" else 0.0)
			target.y += 0.06 * sin(PI * smoothstep(0.15, 0.39, stamp))
			target.y += (0.13 if leg == "FL" else 0.045) * sin(PI * smoothstep(0.63, 0.96, stamp))
		var ankle := _skel.to_local(target + normal * rest.y * FAWN_MODEL_SCALE)
		var local_up := (_skel.global_basis.inverse() * normal).normalized()
		_solve_leg(upper, lower, hoof, ankle, local_up, front, _ground_weight * (1.0 - tuck))


func _solve_leg(upper: int, lower: int, hoof: int, ankle: Vector3, up: Vector3, front: bool, weight: float) -> void:
	# Solve the two bone chain in skeleton space. A carpus bends forwards, a hock backwards.
	var thigh := _skel.get_bone_rest(lower).origin
	var shin := _skel.get_bone_rest(hoof).origin
	_skel.set_bone_pose_position(lower, thigh)
	_skel.set_bone_pose_position(hoof, shin)
	if weight <= 0.0:
		return
	var parent := _skel.get_bone_global_pose(_skel.get_bone_parent(upper))
	var hip := parent * _skel.get_bone_pose_position(upper)
	var delta := ankle - hip
	var axis := delta.normalized()
	var pole := Vector3.BACK if front else Vector3.FORWARD
	var bend := (pole - axis * axis.dot(pole)).normalized()
	var a := thigh.length()
	var b := shin.length()
	# Small extra reach accommodates uneven footing at the ends of a stride.
	var reach := clampf(delta.length() / (a + b), 1.0, 1.09)
	var distance := clampf(delta.length() / reach, absf(a - b) + 0.0001, a + b - 0.0001)
	var along := (a * a - b * b + distance * distance) / (2.0 * distance)
	var knee := axis * along + bend * sqrt(maxf(0.0, a * a - along * along))
	var upper_rot := Quaternion(thigh.normalized(), knee.normalized())
	var lower_rot := Quaternion(shin.normalized(), (axis * distance - knee).normalized())
	var sole_rot := Quaternion(Vector3.UP, up)
	var length_scale := lerpf(1.0, reach, weight)
	_skel.set_bone_pose_position(lower, thigh * length_scale)
	_skel.set_bone_pose_position(hoof, shin * length_scale)
	var parent_rot := parent.basis.get_rotation_quaternion()
	_blend_joint(upper, parent_rot.inverse() * upper_rot, weight)
	_blend_joint(lower, upper_rot.inverse() * lower_rot, weight)
	_blend_joint(hoof, lower_rot.inverse() * sole_rot, weight)


func _blend_joint(index: int, rotation_target: Quaternion, weight: float) -> void:
	_skel.set_bone_pose_rotation(index, _skel.get_bone_pose_rotation(index).slerp(rotation_target, weight))


func _fill_rest_pose(targets: Dictionary, t: float) -> float:
	var slow_b := sin(t * 1.45)
	var dream_nod := smoothstep(0.55, 1.0, sin(t * 0.38)) * 0.14
	var ear_l := smoothstep(0.93, 1.0, sin(t * 1.5 + 0.4)) * 0.24
	var ear_r := smoothstep(0.95, 1.0, sin(t * 1.2 + 2.3)) * 0.24
	targets["Pelvis"] = Vector3(-0.012, 0.0, 0.015)
	targets["Chest"] = Vector3(0.012 + slow_b * 0.012, 0.08, -0.012)
	targets["Neck"] = Vector3(0.41 + dream_nod * 0.5, 0.36 + sin(t * 0.28) * 0.06, 0.08)
	targets["Head"] = Vector3(0.26 + dream_nod, 0.26, 0.14)
	targets["EarL"] = Vector3(0.22, 0.0, 0.28 + ear_l)
	targets["EarR"] = Vector3(0.22, 0.0, -0.28 - ear_r)
	# Front legs neatly tucked under chest (slightly asymmetric for natural charm)
	targets["LegFL_Upper"] = Vector3(-1.35, 0.0, 0.14)
	targets["LegFL_Lower"] = Vector3(2.82, 0.0, 0.0)
	targets["LegFR_Upper"] = Vector3(-1.34, 0.0, -0.16)
	targets["LegFR_Lower"] = Vector3(2.83, 0.0, 0.0)
	# The hind cannons fold forward under the flank.
	targets["LegBL_Upper"] = Vector3(1.06, 0.0, 0.14)
	targets["LegBL_Lower"] = Vector3(-2.54, 0.0, 0.0)
	targets["LegBR_Upper"] = Vector3(1.02, 0.0, -0.14)
	targets["LegBR_Lower"] = Vector3(-2.52, 0.0, 0.0)
	return -0.432 - 0.054 * _maturity + slow_b * 0.005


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

	# Organic independent ear twitches & fatigue-responsive labored breathing
	var ear_tw_l: float = smoothstep(0.92, 1.0, sin(t * 1.9 + 0.5)) * 0.30 * lerpf(1.0, 0.35, _fatigue)
	var ear_tw_r: float = smoothstep(0.94, 1.0, sin(t * 1.6 + 2.7)) * 0.30 * lerpf(1.0, 0.35, _fatigue)
	var breath_freq: float = 2.3 + _arousal * 1.1 + _fatigue * 1.35
	var breath: float = sin(t * breath_freq)
	var breath_amp: float = 1.0 + _fatigue * 1.45

	var drive: float = 0.0
	match active_pose:
		"defend":
			# Load the hind legs, brace, thrust with the poll, lift out of contact.
			var u: float = _guard_phase()
			var load_back: float = smoothstep(0.0, 0.18, u) - smoothstep(0.2, 0.43, u)
			var strike: float = smoothstep(0.18, 0.48, u) - smoothstep(0.56, 0.8, u)
			var lift: float = sin(PI * smoothstep(0.55, 0.97, u))
			var hook: float = (lift * 0.36 - strike * 0.13) if growth_stage == "stag" else 0.0
			look_weight = 0.0
			blend_speed = 27.0
			drive = -0.055 * load_back + (0.095 + 0.036 * _maturity) * strike
			pelvis_y = -0.059 * load_back - 0.042 * strike + 0.012 * lift
			targets["Pelvis"] = Vector3(-0.075 * load_back + 0.07 * strike, 0, 0)
			targets["Chest"] = Vector3(0.13 * strike - 0.085 * lift, hook * 0.28, 0)
			targets["Neck"] = Vector3(1.04 * strike - 0.22 * lift, hook * 0.72, 0)
			targets["Head"] = Vector3(0.57 * strike + 0.12 * load_back, hook * 0.30, -hook * 0.35)
			var pin: float = load_back + strike + 0.6 * lift
			targets["EarL"] = Vector3(-0.44, 0.30, -0.36) * pin
			targets["EarR"] = Vector3(-0.44, -0.30, 0.36) * pin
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

		"run":
			blend_speed = 21.0
			look_weight = 0.22
			var cycle: float = _stride_phase
			var reach: float = cos(cycle)
			var lean: float = clampf(-_turn_rate * 0.06, -0.18, 0.18)
			pelvis_y = -0.025 + 0.085 * reach
			targets.Pelvis = Vector3(0.14 * sin(cycle), 0.02 * reach, lean)
			targets.Chest = Vector3(-0.10 * sin(cycle), -0.045 * reach, -lean * 0.5)
			targets.Neck = Vector3(0.28 + 0.12 * reach, 0, 0)
			targets.Head = Vector3(-0.16 - 0.10 * reach, 0, 0)
			targets.EarL = Vector3(-0.42, -0.12, 0.16)
			targets.EarR = Vector3(-0.42, 0.12, -0.16)

		"jump":
			blend_speed = 28.0
			look_weight = 0.12
			var u: float = _bound_phase if _preview_pose.is_empty() else fmod(_preview_duration - _preview_timer,1.7)
			var flight: float = clampf((u - 0.14) / 0.70, 0.0, 1.0)
			var arc: float = 4.0 * flight * (1.0 - flight)
			var compress: float = sin(PI * clampf(u / 0.2,0.0,1.0)) + sin(PI * clampf((u - 0.8) / 0.2,0.0,1.0))
			var pitch: float = sin(TAU * flight)
			pelvis_y = 0.40 * arc - 0.10 * compress
			targets.Pelvis = Vector3(-0.21 * pitch, 0, 0)
			targets.Chest = Vector3(-0.12 * pitch + 0.12 * compress, 0, 0)
			targets.Neck = Vector3(0.28 * arc, 0, 0)
			targets.Head = Vector3(-0.15 * arc + 0.19 * pitch, 0, 0)
			for side in ["L","R"]:
				targets["LegF" + side + "_Upper"] = Vector3(-0.72*arc - 0.18*compress,0,0)
				targets["LegF" + side + "_Lower"] = Vector3(1.20*arc + 0.38*compress,0,0)
				targets["LegB" + side + "_Upper"] = Vector3(0.52*arc + 0.38*pitch + 0.29*compress,0,0)
				targets["LegB" + side + "_Lower"] = Vector3(-0.94*arc - 0.52*compress,0,0)

		"move":
			look_weight = 0.65
			blend_speed = 14.5
			var speed_ratio := clampf(_speed / WALK_MAX_SPEED, 0.25, 1.65)
			var amp_scale := clampf(speed_ratio, 0.35, 1.05)
			# Vertical body rhythm (double-frequency bounce, springier at trot!)
			var g2 := _stride_phase * 2.0
			var g1 := _stride_phase
			var bounce: float = lerpf(0.032, 0.088, _trot_blend) * amp_scale * lerpf(1.0, 0.52, _fatigue)
			pelvis_y = -0.045 * amp_scale - _fatigue * 0.026 + (0.5 + 0.5 * sin(g2 - 0.5)) * bounce

			# Spine S-wave counter-rotation + banking lean into turns!
			var bank := clampf(-_turn_rate * 0.09, -0.14, 0.14)
			var head_lead := clampf(_turn_rate * 0.18, -0.45, 0.45)
			var heavy_nod: float = lerpf(0.075, 0.045, _trot_blend) * lerpf(1.0, 1.35, _fatigue)
			targets["Pelvis"] = Vector3(sin(g2) * 0.035 * amp_scale + _fatigue * 0.035, sin(g1) * 0.055 * amp_scale, cos(g1) * 0.045 * amp_scale + bank)
			targets["Chest"] = Vector3(-sin(g2) * 0.04 * amp_scale + _fatigue * 0.065 + breath * 0.018 * _fatigue, -sin(g1) * 0.08 * amp_scale + head_lead * 0.25, -cos(g1) * 0.04 * amp_scale)
			# Natural deer walking head-nod counterbalance (droops noticeably when fatigued)
			targets["Neck"] = Vector3(0.06 + _fatigue * 0.28 + sin(g2 + 0.6) * heavy_nod * amp_scale, head_lead * 0.55 - sin(g1) * 0.04, 0.0)
			targets["Head"] = Vector3(-0.05 + _fatigue * 0.14 - sin(g2 + 0.6) * lerpf(0.065, 0.04, _trot_blend) * amp_scale, head_lead * 0.45, 0.0)
			targets["EarL"] = Vector3(-0.08 - _trot_blend * 0.08 + _fatigue * 0.24, 0.0, 0.10 + _fatigue * 0.20 + absf(sin(g1)) * 0.14)
			targets["EarR"] = Vector3(-0.08 - _trot_blend * 0.08 + _fatigue * 0.24, 0.0, -0.10 - _fatigue * 0.20 - absf(cos(g1)) * 0.14)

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
			var body_k := smoothstep(0.20, 0.97, u)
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

		"eat", "gather", "forage", "drink":
			look_weight = 0.04
			blend_speed = 8.5
			var eating := active_pose == "eat"
			var drinking := active_pose == "drink"
			var remaining := _preview_timer if _preview_pose != "" else _pose_timer
			var duration := _preview_duration if _preview_pose != "" else (2.3 if active_pose == "gather" else 2.5)
			var elapsed := maxf(0.0, duration - remaining)
			var lift := smoothstep(0.84, 1.55, elapsed) if eating else 0.0
			var sweep := sin(t * 2.6) * (0.035 if drinking or eating else 0.21)
			var bite := sin(t * (5.4 if drinking else 9.5))
			var dip := 1.0 - lift * 0.77
			if active_pose == "gather" and _reaching_for_fruit:
				# Reach to the branch, tug briefly and bring the head back.
				# Account for the torso's pitch and roll on the bank.
				var local_fruit := _skel.to_local(_fruit_target)
				var fruit_height := local_fruit.y * FAWN_MODEL_SCALE
				drive = -0.095 * _maturity * (smoothstep(0.0, 0.5, elapsed) - smoothstep(0.72, 1.15, elapsed))
				var grab := clampf(0.69 - (fruit_height - 0.34) * 0.84, 0.49, 0.92)
				var pull := smoothstep(0.78, 1.12, elapsed)
				dip = lerpf(grab, 0.24, pull)
				sweep = sweep * 0.09 + clampf(local_fruit.x * 1.7, -0.14, 0.14) * (1.0 - pull)
			if active_pose == "gather" and _missed_pick and _preview_pose.is_empty():
				dip = 1.0 - 0.78*smoothstep(0.74,1.48,elapsed)
				sweep = 0.17*sin(elapsed*7.0)
				ear_tw_l += 0.36*sin(elapsed*21.0)*smoothstep(1.1,1.5,elapsed)
			if drinking:
				dip = clampf(1.0 - (_world.stream_level() - _world_pos.y), 0.5, 1.0)
			pelvis_y = -0.068 * dip
			targets.Pelvis = Vector3(0.11 * dip, 0, 0)
			targets.Chest = Vector3(0.25 * dip, sweep * 0.32, 0)
			targets.Neck = Vector3(1.58 * dip + 0.024 * bite, sweep * 0.64, 0)
			targets.Head = Vector3(-0.30 * dip + 0.028 * bite, sweep * 0.3, 0.035 * sin(t * 1.9))
			targets.EarL = Vector3(0.12, 0, 0.18 + ear_tw_l)
			targets.EarR = Vector3(0.12, 0, -0.18 - ear_tw_r)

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
			_shake_sfx_accum += dt
			if _shake_sfx_accum >= 0.85:
				_shake_sfx_accum = 0.0
				action_sfx_triggered.emit("shake", _world_pos + Vector3(0.0, 0.85, 0.0))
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
			var recoil: float = sin(PI*clampf((1.8-_pose_timer)/0.54,0.0,1.0))
			var flinch: float = sin(t * 19.0) * (0.03 + 0.045*recoil)
			pelvis_y = -0.05
			targets["Pelvis"] = Vector3(-0.10, 0.0, flinch)
			targets["Chest"] = Vector3(-0.12, 0.0, -flinch)
			targets["Neck"] = Vector3(-0.34, sin(t * 6.5) * 0.24, 0.0)
			targets["Head"] = Vector3(-0.18, sin(t * 6.5) * 0.20, 0.0)
			targets["EarL"] = Vector3(0.32, 0.22, 0.36)  # Ears pinned sharply back!
			targets["EarR"] = Vector3(0.32, -0.22, -0.36)
			targets["LegFL_Upper"] = Vector3(-0.24 - recoil * 0.46, 0.0, 0.10)
			targets["LegFL_Lower"] = Vector3(0.32 + recoil * 0.64, 0.0, 0.0)
			targets["LegFR_Upper"] = Vector3(-0.24, 0.0, -0.10)
			targets["LegFR_Lower"] = Vector3(0.32, 0.0, 0.0)
			targets["LegBL_Upper"] = Vector3(0.18, 0.0, 0.10)
			targets["LegBL_Lower"] = Vector3(-0.34, 0.0, 0.0)
			targets["LegBR_Upper"] = Vector3(0.18, 0.0, -0.10)
			targets["LegBR_Lower"] = Vector3(-0.34, 0.0, 0.0)
			if _preview_pose.is_empty():
				match _injury_kind:
					"bog":
						# Sink, brace on the right leg, then pull the left hoof clear.
						var pull: float = sin(PI * smoothstep(0.08, 0.6, 1.8 - _pose_timer))
						pelvis_y = -0.095 + 0.064 * pull
						targets["Chest"] = Vector3(0.16 - pull*0.22, 0, -0.08)
						targets["Neck"] = Vector3(0.44 - pull*0.29, 0.16, 0)
						targets["LegFL_Upper"] = Vector3(-0.08 - pull*0.91, 0, 0.14)
						targets["LegFL_Lower"] = Vector3(0.12 + pull*1.12, 0, 0)
					"thorn":
						targets["Neck"] = Vector3(-0.23, sin(t*12.0)*0.41, recoil*0.14)
						targets["Head"] = Vector3(0.11, sin(t*12.0)*0.28, -recoil*0.21)
					"spores":
						var cough: float = pow(maxf(0.0, sin((1.8-_pose_timer)*10.0)), 3.0)
						targets["Chest"] = Vector3(0.08 + cough*0.14, 0, 0)
						targets["Neck"] = Vector3(0.48 + cough*0.24, -0.36, 0)
						targets["Head"] = Vector3(0.16 + cough*0.18, -0.12, 0)
					"predator":
						# Violent knock-back scramble: rear haunches dip, front legs kick, ears pinned flat!
						var panic: float = sin(t * 24.0) * 0.09
						pelvis_y = -0.11 + recoil * 0.14
						targets["Pelvis"] = Vector3(-0.24, panic, flinch * 1.6)
						targets["Chest"] = Vector3(-0.22, -panic, -flinch * 1.4)
						targets["Neck"] = Vector3(-0.46, sin(t * 9.0) * 0.42, 0.0)
						targets["Head"] = Vector3(-0.22, sin(t * 9.0) * 0.32, panic)
						targets["EarL"] = Vector3(0.54, 0.32, 0.48)
						targets["EarR"] = Vector3(0.54, -0.32, -0.48)
						targets["LegFL_Upper"] = Vector3(-0.34 - recoil * 0.68, 0.0, 0.14)
						targets["LegFL_Lower"] = Vector3(0.42 + recoil * 0.88, 0.0, 0.0)
						targets["LegFR_Upper"] = Vector3(-0.18 - recoil * 0.45, 0.0, -0.14)
						targets["LegFR_Lower"] = Vector3(0.32 + recoil * 0.56, 0.0, 0.0)

		"recover":
			look_weight = 0.12
			blend_speed = 6.0
			var easing: float = smoothstep(0.0, 1.2, _pose_timer)
			pelvis_y = -0.05 * easing
			targets["Chest"] = Vector3(0.09*easing, 0, 0)
			targets["Neck"] = Vector3(0.38*easing + 0.28*_fatigue, 0.08, 0)
			targets["Head"] = Vector3(0.19*easing + 0.14*_fatigue, 0, 0)
			targets["EarL"] = Vector3(0.25, 0.16, 0.24 + sin(t*16.0)*0.09)
			targets["EarR"] = Vector3(0.25, -0.16, -0.24)

		"alert", "flee":
			# Tall vigilant deer posture, radar-scanning ears!
			look_weight = 0.85
			blend_speed = 13.0
			var scan: float = sin(t * 2.8) * (0.008 if _cat_poised else (0.055 if _cat_seen else 0.34))
			pelvis_y = -0.055 if _cat_poised else 0.03
			targets["Chest"] = Vector3(-0.08, scan * 0.12, 0.0)
			targets["Neck"] = Vector3(-0.30, scan * 0.45, 0.0)
			targets["Head"] = Vector3(-0.16, scan * 0.38, 0.0)
			targets["EarL"] = Vector3(-0.30, -0.18 + sin(t * 4.2) * 0.16, 0.04)
			targets["EarR"] = Vector3(-0.30, 0.18 - sin(t * 3.7) * 0.16, -0.04)

		_:
			# Living breathing idle: calm posture when fresh, visibly drooping head/ears and heavy breathing when fatigued
			look_weight = lerpf(1.0, 0.45, _fatigue)
			blend_speed = 8.5
			var idle_energy_mul: float = lerpf(1.0, 0.35, _fatigue)
			var weight_shift: float = sin(t * 0.52) * 0.032 * lerpf(1.0, 0.55, _fatigue)
			var look_yaw_idle: float = (sin(t * 0.58) * 0.34 + sin(t * 0.24) * 0.18) * idle_energy_mul
			var head_tilt: float = sin(t * 0.44 + 1.1) * 0.14 * idle_energy_mul
			var think_perk: float = (1.0 if _thinking else 0.0) * lerpf(1.0, 0.25, _fatigue)

			pelvis_y = breath * 0.011 * breath_amp - _fatigue * 0.032
			targets["Pelvis"] = Vector3(breath * 0.015 * breath_amp + _fatigue * 0.045, 0.0, weight_shift)
			targets["Chest"] = Vector3(breath * 0.028 * breath_amp - think_perk * 0.04 + _fatigue * 0.095, look_yaw_idle * 0.12, -weight_shift * 0.8)
			targets["Neck"] = Vector3(breath * 0.035 * breath_amp - think_perk * 0.14 + _fatigue * 0.36, look_yaw_idle * 0.42, 0.0)
			targets["Head"] = Vector3(-0.04 - think_perk * 0.06 + _fatigue * 0.20 + breath * 0.022 * _fatigue, look_yaw_idle * 0.48, head_tilt + think_perk * sin(t * 1.4) * 0.14)
			targets["EarL"] = Vector3(-0.08 - think_perk * 0.18 + _fatigue * 0.30 + ear_tw_l * 0.4, -think_perk * 0.12, 0.08 + _fatigue * 0.24 + ear_tw_l)
			targets["EarR"] = Vector3(-0.08 - think_perk * 0.18 + _fatigue * 0.30 + ear_tw_r * 0.4, think_perk * 0.12, -0.08 - _fatigue * 0.24 - ear_tw_r)
			# Subtle relaxed stance with slight weary knee bend when exhausted
			targets["LegFL_Upper"] = Vector3(-0.04 - _fatigue * 0.05 + weight_shift * 1.2, 0.0, 0.02 + _fatigue * 0.03)
			targets["LegFR_Upper"] = Vector3(0.03 - _fatigue * 0.05 - weight_shift * 1.2, 0.0, -0.02 - _fatigue * 0.03)
			targets["LegBL_Upper"] = Vector3(0.03 + _fatigue * 0.04, 0.0, 0.02 + _fatigue * 0.02)
			targets["LegBR_Upper"] = Vector3(-0.02 + _fatigue * 0.04, 0.0, -0.02 - _fatigue * 0.02)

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
		_skel.set_bone_pose_position(pidx, _pelvis_rest + Vector3(0.0, _pelvis_y_off, drive))

	if _bones.has("Withers"):
		var feeding := active_pose in ["eat", "drink", "gather", "forage"]
		var stance := 0.54 if _reaching_for_fruit else 1.0
		_feed_weight = lerpf(_feed_weight, stance if feeding else 0.0, k)
		var neck_rotation := _skel.get_bone_pose_rotation(_bones.Neck)
		_skel.set_bone_pose_rotation(_bones.Withers, Quaternion.IDENTITY.slerp(neck_rotation, 0.5))
		var reach := smoothstep(0.3, 1.55, _bone_eulers.Neck.x) * _feed_weight
		var poll := _skel.get_bone_rest(_bones.Head).origin
		_skel.set_bone_pose_position(_bones.Head, poll + Vector3(0, 0.05, 0.044) * reach)
		var neck := _skel.get_bone_rest(_bones.Neck).origin
		_skel.set_bone_pose_position(_bones.Neck, neck + Vector3(0, -0.018, 0.035) * reach)
		if _maturity > 0.0 and active_pose == "gather" and _reaching_for_fruit and _preview_pose.is_empty():
			_aim_at_branch()
		_update_expression(dt, active_pose)
		_ground_legs(active_pose, dt)
		_update_muzzle(dt, active_pose)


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
	_shadow_mesh.scale = Vector3(scale_x * (1.0 + 0.46 * _maturity), scale_y * (1.0 + 0.35 * _maturity), 1.0)
	var mat := _shadow_mesh.material_override as StandardMaterial3D
	if mat != null:
		var day_alpha := 1.0 if _daylight == "day" else (0.78 if _daylight == "dusk" else 0.45)
		mat.albedo_color = Color(1.0, 1.0, 1.0, day_alpha * clampf(1.0 - lift * 1.4, 0.35, 1.0))


# ---------------------------------------------------------------------------
# Lightweight 3D Hoof Dust, Stream Ripples, Wet Droplets & Golden Sparkles
# ---------------------------------------------------------------------------

func _make_fx_particle(mesh: Mesh, mat: Material, pos: Vector3, scale_val: float = 1.0) -> MeshInstance3D:
	var mi: MeshInstance3D = MeshInstance3D.new()
	mi.mesh = mesh
	mi.material_override = mat
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	mi.position = pos
	mi.scale = Vector3.ONE * scale_val
	_fx_root.add_child(mi)
	return mi


func _spawn_hoof_dust(world_pos: Vector3, count: int) -> void:
	if _fx_root == null or _dust_mesh == null or _dust_mat == null:
		return
	for _i in range(count):
		var mi: MeshInstance3D = _make_fx_particle(
			_dust_mesh,
			_dust_mat,
			world_pos + Vector3(_rng.randf_range(-0.08, 0.08), 0.04, _rng.randf_range(-0.08, 0.08)),
			_rng.randf_range(0.55, 0.95),
		)
		_fx_items.append({
			"node": mi,
			"kind": "dust",
			"age": 0.0,
			"max_age": _rng.randf_range(0.38, 0.56),
			"vel": Vector3(_rng.randf_range(-0.45, 0.45), _rng.randf_range(0.45, 0.95), _rng.randf_range(-0.45, 0.45)),
		})


func _spawn_hoof_burst(world_pos: Vector3, count: int) -> void:
	_spawn_hoof_dust(world_pos, count)


func _spawn_water_droplets(origin: Vector3, count: int, speed_scale: float) -> void:
	if _fx_root == null or _droplet_mesh == null or _droplet_mat == null:
		return
	var splash: bool = origin.y <= _world.stream_level() + 0.01
	var spread: float = 0.045 if splash else 0.18
	for _i in range(count):
		var mi: MeshInstance3D = _make_fx_particle(
			_droplet_mesh,
			_droplet_mat,
			origin + Vector3(_rng.randf_range(-spread, spread), 0.025 if splash else _rng.randf_range(-0.08, 0.16), _rng.randf_range(-spread, spread)),
		)
		var ang: float = _rng.randf_range(0.0, TAU)
		var spd: float = _rng.randf_range(0.7, 1.4) * speed_scale
		_fx_items.append({
			"node": mi,
			"kind": "droplet",
			"splash": splash,
			"age": 0.0,
			"max_age": _rng.randf_range(0.36, 0.58),
			"vel": Vector3(cos(ang) * spd, _rng.randf_range(0.85, 1.85), sin(ang) * spd),
		})


func _spawn_golden_sparkles(origin: Vector3, count: int) -> void:
	if _fx_root == null or _sparkle_mesh == null or _sparkle_mat == null:
		return
	for _i in range(count):
		var mi: MeshInstance3D = _make_fx_particle(
			_sparkle_mesh,
			_sparkle_mat,
			origin + Vector3(_rng.randf_range(-0.45, 0.45), _rng.randf_range(-0.15, 0.25), _rng.randf_range(-0.45, 0.45)),
		)
		_fx_items.append({
			"node": mi,
			"kind": "sparkle",
			"age": 0.0,
			"max_age": _rng.randf_range(0.72, 1.15),
			"vel": Vector3(_rng.randf_range(-0.22, 0.22), _rng.randf_range(0.55, 1.05), _rng.randf_range(-0.22, 0.22)),
		})


func _update_fx_items(dt: float) -> void:
	if _fx_items.is_empty():
		return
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
		var r: float = age / max_age
		var kind: String = String(it["kind"])
		var vel: Vector3 = it["vel"]
		if kind == "droplet":
			vel.y -= 7.8 * dt
			it["vel"] = vel
			mi.position += vel * dt
			if it["splash"] and mi.position.y < _world.stream_level():
				mi.queue_free()
				_fx_items.remove_at(i)
				continue
			mi.scale = Vector3.ONE * (1.0 - r * 0.45)
			mi.transparency = r
		elif kind == "sparkle":
			mi.position += vel * dt
			var pulse: float = sin(r * PI)
			mi.scale = Vector3.ONE * (0.4 + pulse * 0.85)
			mi.transparency = clampf(1.0 - pulse, 0.0, 1.0)
		else:
			vel *= (1.0 - dt * 2.5)
			it["vel"] = vel
			mi.position += vel * dt
			mi.scale = Vector3.ONE * (0.65 + r * 1.15)
			mi.transparency = r
