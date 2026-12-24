class_name FrontierFaunaLayer
extends RefCounted

# Core-authoritative Frontier wildlife & outer hazard presentation layer.
# Never simulates damage or overrides Core state: consumes snapshot.frontierView.nearbyEncounters
# and event effects to render crocodiles, boar families, leaf-covered pits, and outer hazards.

const FaunaRig = preload("res://scripts/frontier_fauna.gd")
const HunterRig = preload("res://scripts/frontier_hunter.gd")
const HideShader = preload("res://shaders/frontier_hide.gdshader")
const HUNTER_KINDS: Array[String] = ["wolf", "bear", "leopard", "tiger"]

var forest: ForestWorld3D
var root: Node3D
var _entries: Dictionary[String, Dictionary] = {}
var _scales: ShaderMaterial = ShaderMaterial.new()
var _coat: ShaderMaterial = ShaderMaterial.new()
var _reeds: Mesh
var _twig: CylinderMesh
var _soil: SphereMesh
var _clock: float = 0.0
var _last_strike_tick: int = -1
var _last_pulse_seq: int = 0


func _init(world: ForestWorld3D, parent: Node3D) -> void:
	forest = world
	root = Node3D.new()
	root.name = "FrontierEncounters"
	parent.add_child(root)

	_coat.shader = HideShader
	_scales.shader = HideShader
	_scales.set_shader_parameter("aquatic", true)

	_twig = CylinderMesh.new()
	_twig.top_radius = 0.012
	_twig.bottom_radius = 0.027
	_twig.height = 1.0
	_twig.radial_segments = 6
	var bark: StandardMaterial3D = StandardMaterial3D.new()
	bark.albedo_color = Color("785238")
	_twig.material = bark

	_soil = SphereMesh.new()
	_soil.height = 0.085
	_soil.radius = 0.81
	_soil.radial_segments = 20
	_soil.rings = 5
	var earth: StandardMaterial3D = StandardMaterial3D.new()
	earth.albedo_color = Color("362921")
	earth.roughness = 0.94
	_soil.material = earth


func clear() -> void:
	for entry: Dictionary in _entries.values():
		var node: Node3D = entry.get("node", null)
		if is_instance_valid(node):
			node.queue_free()
	_entries.clear()
	_last_strike_tick = -1


func active_count() -> int:
	return _entries.size()


func sync_snapshot(snapshot: Dictionary, fresh_event: bool) -> void:
	var fv_raw: Variant = snapshot.get("frontierView", null)
	if not (fv_raw is Dictionary) or not bool((fv_raw as Dictionary).get("enabled", false)):
		if not _entries.is_empty():
			clear()
		return

	var fv: Dictionary = fv_raw
	var list_raw: Variant = fv.get("nearbyEncounters", [])
	var list: Array = list_raw if list_raw is Array else []
	var seen: Dictionary = {}

	for item_raw in list:
		if not (item_raw is Dictionary):
			continue
		var item: Dictionary = item_raw
		var id: String = str(item.get("id", ""))
		if id.is_empty():
			continue
		seen[id] = true
		if not _entries.has(id):
			_spawn_entry(item)
		if _entries.has(id):
			_update_entry(_entries[id], item)

	for id: String in _entries.keys():
		if not seen.has(id):
			var node: Node3D = _entries[id].get("node", null)
			if is_instance_valid(node):
				node.queue_free()
			_entries.erase(id)

	if fresh_event:
		_trigger_fresh_strike_vfx(snapshot)
	_trigger_pulse_strike_vfx(snapshot)


func _spawn_entry(item: Dictionary) -> void:
	var id: String = str(item.get("id", ""))
	var kind: String = str(item.get("kind", ""))
	var gx: float = float(item.get("homeX", item.get("x", 0)))
	var gy: float = float(item.get("homeY", item.get("y", 0)))
	var p: Vector2 = forest.grid_to_world_xz(gx, gy)
	var ax: float = float(item.get("axisX", 1.0))
	var ay: float = float(item.get("axisY", 0.0))
	var axis: Vector2 = Vector2(ax, ay)
	if axis.length_squared() < 0.001:
		axis = Vector2(1.0, 0.0)
	else:
		axis = axis.normalized()

	var zone: Node3D = Node3D.new()
	zone.name = id.validate_node_name()
	root.add_child(zone)

	var entry: Dictionary = {
		"id": id,
		"kind": kind,
		"node": zone,
		"p": p,
		"axis": axis,
		"state": str(item.get("state", "idle")),
		"actors": [],
		"phase": float(absi(id.hash()) % 628) * 0.01,
		"alarm": 0.0,
		"surge": 0.0,
		"rush_timer": 0.0,
		"collapsed": false,
	}

	if kind in HUNTER_KINDS:
		var hunter: HunterRig = HunterRig.new(forest, zone, kind, p, axis, _coat, float(entry.phase))
		entry.actors.append(hunter)
		entry.hunter = hunter
	elif kind == "crocodile" or kind == "boar":
		if kind == "crocodile":
			_spawn_shore_reeds(zone, p, axis, id.hash())
		for j in 3:
			var species: String = "piglet" if (j > 0 and kind == "boar") else kind
			var scale_m: float = [1.02, 0.47, 0.41][j] if kind == "boar" else [1.1, 0.86, 0.95][j]
			entry.actors.append(FaunaRig.new(forest, zone, species, scale_m, _scales if kind == "crocodile" else _coat))
	else:
		var h: float = forest.sample_height(p.x, p.y)
		zone.position = Vector3(p.x, h, p.y)
		var up: Vector3 = forest._sample_normal(p.x, p.y)
		var mat: Basis = Basis(Quaternion(Vector3.UP, up))
		if kind == "pit":
			var soil: MeshInstance3D = forest._botany.put(zone, _soil, Vector3.UP * 0.021)
			soil.basis = mat
			var lid: Node3D = Node3D.new()
			zone.add_child(lid)
			lid.basis = mat
			entry.lid = lid
			forest._botany.put(lid, forest._botany.study("litter"), Vector3.UP * 0.052)
			for j in 9:
				var stick: MeshInstance3D = forest._botany.put(lid, _twig, Vector3(-0.53 + j * 0.13, 0.119, 0.0))
				stick.rotation = Vector3(1.56, sin(j * 7.3) * 0.24, 0.0)
				stick.scale.y = 1.50 - 0.26 * absf(j - 4) / 4.0
		else:
			entry.risk = kind
			forest._add_risk(entry, zone.position)
			if kind == "spores":
				for j in 8:
					var offset: Vector3 = Vector3(cos(j * 2.4), 0.0, sin(j * 2.4)) * (0.1 + j * 0.058)
					var mushroom: MeshInstance3D = forest._botany.put(zone, forest._botany.study("spotted"), mat * (offset + Vector3.UP * 0.172))
					mushroom.scale = Vector3.ONE * (1.0 + sin(j * 3.16) * 0.25 + float(j % 3) * 0.19)

	_entries[id] = entry


func _update_entry(entry: Dictionary, item: Dictionary) -> void:
	var prev_state: String = str(entry.get("state", "idle"))
	var next_state: String = str(item.get("state", "idle"))
	entry.state = next_state

	var kind: String = str(entry.get("kind", ""))
	if item.has("x") and item.has("y"):
		var live_xz: Vector2 = forest.grid_to_world_xz(float(item["x"]), float(item["y"]))
		if entry.has("hunter"):
			(entry.hunter as HunterRig).set_live_target(live_xz, next_state == "alert" or next_state == "lunge")
		elif kind == "boar" or kind == "crocodile":
			entry.p = live_xz
	if kind == "pit" and entry.has("lid"):
		var lid: Node3D = entry.lid
		var should_collapse: bool = (next_state == "cooldown")
		if should_collapse and not bool(entry.get("collapsed", false)):
			entry.collapsed = true
			if prev_state == "idle":
				var collapse: Tween = lid.create_tween()
				collapse.tween_property(lid, "position:y", -0.26, 0.22).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_IN)
				collapse.tween_callback(func() -> void:
					if is_instance_valid(lid):
						lid.visible = false
				)
			else:
				lid.visible = false
		elif not should_collapse and bool(entry.get("collapsed", false)):
			entry.collapsed = false
			lid.position.y = 0.0
			lid.visible = true
	elif (kind == "crocodile" or kind == "boar" or kind in HUNTER_KINDS) and next_state == "lunge" and prev_state != "lunge":
		entry.rush_timer = 1.45
		if entry.has("hunter") and forest._fawn != null:
			var fp: Vector3 = forest._fawn.get_world_pos()
			(entry.hunter as HunterRig).trigger_strike(Vector2(fp.x, fp.z))
	elif (kind == "crocodile" or kind == "boar" or kind in HUNTER_KINDS) and next_state == "alert" and prev_state != "alert":
		var p: Vector2 = entry.p
		var world_p: Vector3 = Vector3(p.x, forest.sample_height(p.x, p.y) + 0.24, p.y)
		if forest._fawn != null:
			forest._fawn._stimulus_world = world_p
			forest._fawn._stimulus_timer = 1.8
		if forest._audio != null:
			if kind == "crocodile":
				forest._audio.play_footstep("water", world_p, 0.9)
				forest._on_water_contact(world_p, 0.72)
			else:
				forest._audio.play_action_sfx("twig", world_p)


func _trigger_fresh_strike_vfx(snapshot: Dictionary) -> void:
	var events: Array = snapshot.get("events", [])
	if events.is_empty():
		return
	var last_raw: Variant = events.back()
	if not (last_raw is Dictionary):
		return
	var last: Dictionary = last_raw
	var tick_num: int = int(last.get("tick", -1))
	if tick_num <= _last_strike_tick:
		return
	var fx_raw: Variant = last.get("effects", null)
	if not (fx_raw is Dictionary):
		return
	var fx: Dictionary = fx_raw
	var ff_raw: Variant = fx.get("frontierFauna", null)
	if not (ff_raw is Dictionary):
		return
	_last_strike_tick = tick_num
	var ff: Dictionary = ff_raw
	var kind: String = str(ff.get("kind", "boar"))
	var fid: String = str(ff.get("id", ""))
	if _entries.has(fid):
		_entries[fid].rush_timer = 1.45
		if _entries[fid].has("hunter") and forest._fawn != null:
			var fpos: Vector3 = forest._fawn.get_world_pos()
			(_entries[fid].hunter as HunterRig).trigger_strike(Vector2(fpos.x, fpos.z))
	var src: Vector2 = forest.grid_to_world_xz(float(ff.get("x", 0)), float(ff.get("y", 0)))
	if forest._fawn != null:
		var pos: Vector3 = forest._fawn.get_world_pos()
		var away: Vector3 = pos - Vector3(src.x, pos.y, src.y)
		forest._fawn.react_to_injury("predator", away)
		if kind == "crocodile":
			forest._on_water_contact(pos, 1.0)
			if forest._audio != null:
				forest._audio.play_footstep("water", pos, 1.1)
		else:
			forest._botany.burst(forest._fx_root, pos + Vector3.UP * 0.12, "bog")
			if forest._audio != null:
				forest._audio.play_action_sfx("twig", pos)


func _trigger_pulse_strike_vfx(snapshot: Dictionary) -> void:
	var raw_pulse: Variant = snapshot.get("predatorPulse", null)
	if not (raw_pulse is Dictionary):
		return
	var pulse: Dictionary = raw_pulse
	var seq: int = int(pulse.get("seq", 0))
	if seq <= _last_pulse_seq:
		return
	var pred_raw: Variant = pulse.get("predator", null)
	if not (pred_raw is Dictionary):
		return
	var pred: Dictionary = pred_raw
	var species: String = str(pred.get("species", ""))
	if species.is_empty():
		return
	_last_pulse_seq = seq
	if forest._fawn != null:
		var pos: Vector3 = forest._fawn.get_world_pos()
		forest._fawn.react_to_injury("predator")
		if species == "crocodile":
			forest._on_water_contact(pos, 1.0)
			if forest._audio != null:
				forest._audio.play_footstep("water", pos, 1.1)
		else:
			forest._botany.burst(forest._fx_root, pos + Vector3.UP * 0.12, "bog")
			if forest._audio != null:
				forest._audio.play_action_sfx("twig", pos)


func _spawn_shore_reeds(zone: Node3D, center: Vector2, axis: Vector2, seed_hash: int) -> void:
	if _reeds == null:
		var brush: RefCounted = forest._botany
		brush.vertex_count = 0
		brush.brush = SurfaceTool.new()
		brush.brush.begin(Mesh.PRIMITIVE_TRIANGLES)
		brush.brush.set_material(brush.paint)
		for i in 19:
			var angle: float = i * 2.399
			var d: Vector3 = Vector3(cos(angle), 0.0, sin(angle))
			var foot: Vector3 = d * (0.03 + i * 0.012)
			var stem: Vector3 = foot + Vector3.UP * (0.45 + 0.21 * sin(i * 4.0)) + d * 0.10
			brush.twig(foot, stem, 0.012, "81824d")
			if i % 4 == 0:
				brush.twig(stem, stem + Vector3.UP * 0.14, 0.026, "785438")
			brush.dab(foot + d * 0.095 + Vector3.UP * 0.165, Vector3(0.031, 0.254, 0.009), "819150" if i % 3 else "617343", Vector3(0.53, PI * 0.5 - angle, 0.0))
		_reeds = brush.brush.commit()
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = seed_hash ^ 46
	for i in 16:
		var pt: Vector2 = center + axis.orthogonal() * rng.randf_range(1.6, 5.2) * (1.0 if i % 2 else -1.0) + axis * rng.randf_range(-0.6, 1.5)
		var h: float = forest.sample_height(pt.x, pt.y)
		if h < -0.45 or h > 0.45:
			continue
		var clump: MeshInstance3D = forest._botany.put(zone, _reeds, Vector3(pt.x, h - 0.06, pt.y))
		clump.scale = Vector3.ONE * rng.randf_range(0.68, 1.25)
		clump.rotation.y = rng.randf_range(0.0, TAU)
		clump.visibility_range_end = 38.0


func advance(delta: float) -> void:
	if _entries.is_empty():
		return
	_clock += delta
	_scales.set_shader_parameter("level", forest.stream_level())
	var deer_pos: Vector2 = Vector2.ZERO
	if forest._fawn != null:
		var fp: Vector3 = forest._fawn.get_world_pos()
		deer_pos = Vector2(fp.x, fp.z)

	for entry: Dictionary in _entries.values():
		var actors: Array = entry.actors
		if actors.is_empty():
			continue
		var kind: String = str(entry.kind)
		var st: String = str(entry.state)
		if entry.has("hunter"):
			var hunter: HunterRig = entry.hunter as HunterRig
			var is_night: bool = (forest._target_daylight == "night")
			hunter.advance_visual(delta, _clock, deer_pos, st, is_night)
			var eye: Vector2 = Vector2(forest._cam_target.x, forest._cam_target.z)
			var node: Node3D = entry.node
			node.visible = hunter.point.distance_squared_to(eye) < 6400.0
			if node.visible:
				hunter.pose(forest, _clock, st)
			continue
		var is_water: bool = (kind == "crocodile")
		var target_alarm: float = 1.0 if (st == "alert" or st == "lunge") else 0.0
		entry.alarm = lerpf(float(entry.alarm), target_alarm, 1.0 - exp(-6.0 * delta))
		if float(entry.rush_timer) > 0.0:
			entry.rush_timer = maxf(0.0, float(entry.rush_timer) - delta)
			var elapsed: float = 1.45 - float(entry.rush_timer)
			entry.surge = smoothstep(0.0, 0.38, elapsed) * (1.0 - smoothstep(0.55, 1.45, elapsed))
		else:
			entry.surge = lerpf(float(entry.surge), 0.0, 1.0 - exp(-8.0 * delta))

		var p: Vector2 = entry.p
		var axis: Vector2 = entry.axis
		var side: Vector2 = axis.orthogonal()
		var alarm: float = float(entry.alarm)
		var surge: float = float(entry.surge)
		var speed_scale: float = 0.25 if st == "dormant" else 1.0
		var phase: float = _clock * (0.54 if is_water else 0.39) * speed_scale + float(entry.phase)

		var primary: Vector2 = p + axis * (1.25 + 0.24 * sin(phase)) if is_water else p + side * sin(phase) * 0.78
		var to_deer: Vector2 = deer_pos - primary
		var face_dir: Vector2 = to_deer.normalized() if to_deer.length_squared() > 0.04 else (-axis if is_water else axis)
		var heading: Vector2 = (-axis if is_water else side * (1.0 if cos(phase) >= 0.0 else -1.0)).lerp(face_dir, alarm).normalized()
		if surge > 0.01:
			primary += face_dir * (1.35 * surge)

		if is_water:
			(actors[0] as FaunaRig).swim(forest, primary, heading, phase * 1.9, alarm, surge)
			for j in [1, 2]:
				var flank: float = -1.0 if j == 1 else 1.0
				var peer_p: Vector2 = p + axis * (1.65 + 0.45 * float(j) + 0.22 * sin(phase + j * 1.7)) + side * (flank * (1.6 + 0.35 * j))
				var peer_head: Vector2 = (-axis + side * (flank * 0.18 * sin(phase + j))).normalized()
				(actors[j] as FaunaRig).swim(forest, peer_p, peer_head, phase * 1.7 + j * 2.1, alarm * 0.45, 0.0)
		else:
			var adult_stride: float = clampf(0.45 + 0.55 * surge + (0.25 if alarm < 0.2 else 0.0), 0.0, 1.0)
			(actors[0] as FaunaRig).forage(forest, primary, heading, _clock * (2.6 + 5.2 * surge) + float(entry.phase), adult_stride, alarm, surge)
			var guard_back: Vector2 = -face_dir
			for j in [1, 2]:
				var flank: float = -1.0 if j == 1 else 1.0
				var base_off: Vector2 = side * (flank * (0.95 + 0.28 * j)) - axis * (0.55 + 0.2 * j)
				var retreat_off: Vector2 = guard_back * (1.45 + 0.35 * j) + side * (flank * 0.65)
				var pig_p: Vector2 = p + base_off.lerp(retreat_off, alarm) + side * (sin(phase * 1.4 + j * 2.3) * 0.25 * (1.0 - alarm))
				var pig_head: Vector2 = (face_dir if alarm < 0.3 else guard_back).normalized()
				(actors[j] as FaunaRig).forage(forest, pig_p, pig_head, _clock * 3.2 + j * 1.9, 0.55, alarm * 0.7, 0.0)
