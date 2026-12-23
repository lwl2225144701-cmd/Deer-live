class_name FrontierWorld3D
extends ForestWorld3D

# Production V5.0 dual-mode 3D world:
# - Legacy 22x9 valley saves / --valley: behaves 100% identically to ForestWorld3D.
# - Frontier 40x20 core + 4,096x4,096 (151 km^2, +/-6,144m) open world:
#   streams 48m terrain/water/groves (7x7) and 16m ground-cover/outer berries (5x5),
#   fades only obstructing tree crowns, maintains a 12m local clearance grid for the
#   deer outside the core valley, renders core-authoritative crocodiles/boars/pits/hazards,
#   and animates the 4 nut-caching core squirrels + spring oak seedlings.

const Canopy = preload("res://scripts/frontier_canopy.gd")
const FaunaLayer = preload("res://scripts/frontier_fauna_layer.gd")
const RefugesLayer = preload("res://scripts/frontier_refuges_layer.gd")

const SIDE: int = 48
const RADIUS: int = 3
const COVER_SIDE: int = 16
const COVER_RADIUS: int = 2
const HALF_WORLD: float = 6144.0
const SEG: int = 32
const STEP_M: float = float(SIDE) / SEG
const STRIDE: int = SEG + 3
const TREE_NAMES: Array[String] = ["oak_tree_3d", "pine_tree_3d", "willow_tree_3d"]
const BARK: Array[float] = [1.1, 0.48, 0.79]
const UNSET: Vector2i = Vector2i(100000, 100000)

var _frontier_enabled: bool = false
var _frontier_configured: bool = false
var _stream_started: bool = false
var _seed: int = 0
var _land: FastNoiseLite = FastNoiseLite.new()
var _woods: FastNoiseLite = FastNoiseLite.new()
var _indices: PackedInt32Array
var _water_sheet: PlaneMesh
var _templates: Dictionary = {}

var ranges: Dictionary[Vector2i, Node3D] = {}
var understory: Dictionary[Vector2i, Node3D] = {}
var _range_key: Vector2i = UNSET
var _cover_key: Vector2i = UNSET
var _land_queue: Array[Vector2i] = []
var _cover_queue: Array[Vector2i] = []
var _near_trees: Array[Canopy] = []
var _following: bool = false

var home: Solids
var _local_key: Vector2i = UNSET
var _harvested_cover_keys: Dictionary[Vector2i, bool] = {}

var _fauna_layer: FaunaLayer
var _refuges_layer: RefugesLayer
var _frontier_squirrels: Array[Dictionary] = []
var _frontier_squirrels_root: Node3D
var _pending_agent_cell: Vector2i = Vector2i(2, 2)
var _frontier_last_tick: int = -1

var built: int = 0
var retired: int = 0
var max_work_us: int = 0


func setup(ui_font: Font = null, light_quality: bool = false) -> void:
	super.setup(ui_font, light_quality)
	_frontier_squirrels_root = Node3D.new()
	_frontier_squirrels_root.name = "FrontierSquirrels"
	add_child(_frontier_squirrels_root)
	_fauna_layer = FaunaLayer.new(self, self)
	_refuges_layer = RefugesLayer.new(self, self)


func is_frontier_active() -> bool:
	return _frontier_enabled


func active_encounter_count() -> int:
	return _fauna_layer.active_count() if _fauna_layer != null else 0


func active_refuge_count() -> int:
	return _refuges_layer.active_count() if _refuges_layer != null else 0


func active_squirrel_count() -> int:
	return _frontier_squirrels.size()


func _configure_frontier(world_seed: int) -> void:
	if _frontier_configured and _seed == world_seed:
		return
	_seed = world_seed
	_land.seed = world_seed
	_land.frequency = 0.0043
	_land.fractal_octaves = 4
	_land.fractal_gain = 0.42
	_woods.seed = world_seed + 53
	_woods.frequency = 0.021
	_woods.fractal_octaves = 3
	if _water_sheet == null:
		_water_sheet = PlaneMesh.new()
		_water_sheet.size = Vector2.ONE * SIDE
		_water_sheet.subdivide_width = SEG - 1
		_water_sheet.subdivide_depth = SEG - 1
	if _indices.is_empty():
		for z in SEG:
			for x in SEG:
				var k: int = z * (SEG + 1) + x
				_indices.append_array(PackedInt32Array([k, k + 1, k + SEG + 1, k + 1, k + SEG + 2, k + SEG + 1]))
	_frontier_configured = true


func _clear_stream_chunks() -> void:
	for node: Node3D in ranges.values():
		if is_instance_valid(node):
			node.free()
	ranges.clear()
	for node: Node3D in understory.values():
		if is_instance_valid(node):
			node.free()
	understory.clear()
	_land_queue.clear()
	_cover_queue.clear()
	_near_trees.clear()
	_range_key = UNSET
	_cover_key = UNSET
	_local_key = UNSET
	_stream_started = false
	home = null


func _clear_frontier_squirrels() -> void:
	for sq: Dictionary in _frontier_squirrels:
		var node: Node3D = sq.get("node", null)
		if is_instance_valid(node):
			node.queue_free()
		var sprout: Node3D = sq.get("sprout", null)
		if is_instance_valid(sprout):
			sprout.queue_free()
	_frontier_squirrels.clear()


func _reload_landscape(layout: Dictionary) -> void:
	_clear_stream_chunks()
	_clear_frontier_squirrels()
	if _fauna_layer != null:
		_fauna_layer.clear()
	if _refuges_layer != null:
		_refuges_layer.clear()
	super._reload_landscape(layout)


func _build_terrain_mesh() -> void:
	if _frontier_enabled:
		_init_terrain_material()
		return
	super._build_terrain_mesh()


func _build_water_mesh() -> void:
	if _frontier_enabled:
		_water_mat = ShaderMaterial.new()
		_water_mat.shader = load("res://shaders/water_3d.gdshader")
		return
	super._build_water_mesh()


func _edge(x: float, z: float) -> float:
	return maxf(maxf(-x, x - 120.0), maxf(-z, z - 60.0))


# Bit-exact mirror of src/world/frontier.ts hashInts / valueNoise2D / fbm2D / outerElevationMeters.
# All multipliers are <= 2^31-1 and masked per term so int64 never overflows and TS & Godot match identically.
static func _hash_unit(a: int, b: int, c: int, d: int = 0) -> float:
	var p0: int = ((a & 0xFFFFFFFF) * 374761393) & 0xFFFFFFFF
	var p1: int = ((b & 0xFFFFFFFF) * 668265263) & 0xFFFFFFFF
	var p2: int = ((c & 0xFFFFFFFF) * 2147483647) & 0xFFFFFFFF
	var p3: int = ((d & 0xFFFFFFFF) * 1274126177) & 0xFFFFFFFF
	var h: int = (p0 + p1 + p2 + p3) & 0xFFFFFFFF
	h = (((h ^ (h >> 13)) & 0xFFFFFFFF) * 1274126177) & 0xFFFFFFFF
	h = (h ^ (h >> 16)) & 0xFFFFFFFF
	return float(h) / 4294967296.0


static func _value_noise_2d(seed_val: int, x: float, y: float) -> float:
	var xi: int = int(floor(x))
	var yi: int = int(floor(y))
	var xf: float = x - float(xi)
	var yf: float = y - float(yi)
	var u: float = xf * xf * (3.0 - 2.0 * xf)
	var v: float = yf * yf * (3.0 - 2.0 * yf)
	var n00: float = _hash_unit(seed_val, xi, yi, 11) * 2.0 - 1.0
	var n10: float = _hash_unit(seed_val, xi + 1, yi, 11) * 2.0 - 1.0
	var n01: float = _hash_unit(seed_val, xi, yi + 1, 11) * 2.0 - 1.0
	var n11: float = _hash_unit(seed_val, xi + 1, yi + 1, 11) * 2.0 - 1.0
	var nx0: float = n00 + (n10 - n00) * u
	var nx1: float = n01 + (n11 - n01) * u
	return nx0 + (nx1 - nx0) * v


static func _fbm_2d(seed_val: int, x: float, y: float, octaves: int = 3) -> float:
	var total: float = 0.0
	var amp: float = 0.55
	var freq: float = 1.0
	var norm: float = 0.0
	for i in octaves:
		total += amp * _value_noise_2d(seed_val + i * 97, x * freq, y * freq)
		norm += amp
		amp *= 0.48
		freq *= 2.02
	return total / norm if norm > 0.0 else 0.0


func _outer_elevation_m(world_seed: int, wx: float, wz: float) -> float:
	var d: float = _edge(wx, wz)
	var macro: float = _fbm_2d(world_seed, wx * 0.0043, wz * 0.0043, 4)
	var micro: float = _fbm_2d(world_seed + 53, wx * 0.021, wz * 0.021, 3)
	var raw_h: float = 3.2 + 9.2 * macro + 0.65 * micro
	var lake_gate: float = smoothstep(14.0, 36.0, d)
	var guarded: float = maxf(raw_h, 0.35)
	var h: float = lerpf(guarded, raw_h, lake_gate)
	if absf(wx) < 135.0:
		var river_base: float = 16.5 + 14.0 * smoothstep(0.0, 28.0, -wz) - 11.0 * smoothstep(60.0, 87.0, wz)
		var river_x: float = river_base + 38.0 * _value_noise_2d(world_seed + 19, 0.7, wz * 0.0045) * smoothstep(12.0, 105.0, d)
		var half_w: float = 2.5 + 1.4 * smoothstep(0.1, 0.6, micro)
		var shore: float = absf(wx - river_x) - half_w
		var ford_bar: float = smoothstep(0.76, 0.96, cos(wz * 0.21))
		var bed_depth: float = -1.08 + 0.84 * ford_bar
		var bank: float = bed_depth + (0.35 - bed_depth) * smoothstep(-half_w, 1.8, shore) + maxf(shore, 0.0) * 0.32
		h = minf(h, bank)
	return h


func stream_center_x(wz: float) -> float:
	var center: float = super.stream_center_x(wz)
	if not _frontier_enabled:
		return center
	return center + 14.0 * smoothstep(0.0, 28.0, -wz) - 11.0 * smoothstep(60.0, 87.0, wz)


func _core_40x20_height(x: float, z: float) -> float:
	var base: float = super.sample_height(x, z)
	if not _frontier_enabled:
		return base
	var east: float = smoothstep(66.0, 92.0, x)
	var south: float = smoothstep(27.0, 47.0, z)
	var channel_free: float = smoothstep(4.0, 11.0, absf(x - stream_center_x(z)))
	var crest: float = 6.4 * exp(-pow((z - 5.0 - 3.7 * sin(x * 0.119)) / 15.0, 2.0))
	var terraces: float = 1.5 + 1.02 * sin(x * 0.17 - z * 0.08) + 0.45 * cos(0.22 * z)
	var hollow: float = 1.6 + 1.3 * sin(0.12 * x - 0.14 * z)
	return base + east * crest + east * terraces + channel_free * south * hollow


func sample_height(x: float, z: float) -> float:
	if not _frontier_enabled:
		return super.sample_height(x, z)
	var d: float = _edge(x, z)
	if d <= 0.0 or not _frontier_configured:
		return _core_40x20_height(x, z)
	var h: float = _outer_elevation_m(_seed, x, z)
	if d >= 36.0:
		return h
	var core_h: float = _core_40x20_height(clampf(x, 0.0, 120.0), clampf(z, 0.0, 60.0))
	return lerpf(core_h, h, smoothstep(0.0, 36.0, d))


func _sample_biome_splat(x: float, z: float) -> Color:
	var base: Color = super._sample_biome_splat(x, z)
	if not _frontier_enabled:
		return base
	var pine: float = smoothstep(65.0, 83.0, x) * smoothstep(15.0, 43.0, z + 4.0 * sin(0.31 * x))
	var woods: float = smoothstep(27.0, 41.0, z) * smoothstep(4.0, 13.0, absf(x - stream_center_x(z)))
	var patch: float = 0.57 + 0.19 * sin(z * 0.67 + x * 0.17) + 0.13 * sin(x * 0.51 - z * 0.27)
	return base.lerp(Color(0.12, 0.85, 0.03, 0.0), woods * patch).lerp(Color(0.08, 0.24, 0.68, 0.0), pine * patch)


func _splat(x: float, z: float, h: float) -> Color:
	var d: float = _edge(x, z)
	if d <= 0.0:
		return _sample_biome_splat(x, z)
	var gravel: float = 1.0 - smoothstep(-0.15, 0.85, h)
	var canopy: float = smoothstep(-0.32, 0.33, _woods.get_noise_2d(x, z))
	var pine: float = smoothstep(4.0, 11.0, h)
	var color: Color = Color(1.0 - canopy, canopy * (1.0 - pine), canopy * pine, 0.0).lerp(Color(0.0, 0.0, 0.0, 1.0), gravel)
	return color if d >= 8.0 else _sample_biome_splat(x, z).lerp(color, smoothstep(0.0, 8.0, d))


func _place_model(model_name: String, parent: Node3D, wx: float, wz: float, yaw_deg: float, scale_factor: float = 1.0, sink: float = 0.10, cast_shadows: bool = true, height_stretch: float = 1.0) -> Node3D:
	if _frontier_enabled and not cast_shadows and model_name.ends_with("_tree_3d"):
		return null
	return super._place_model(model_name, parent, wx, wz, yaw_deg, scale_factor, sink, cast_shadows, height_stretch)


func _classify_place_kind(p: Dictionary) -> String:
	if _frontier_enabled and p.has("sanctuary"):
		return ""
	return super._classify_place_kind(p)


func _scatter(items: Array[Transform3D], pt: Vector2, rng: RandomNumberGenerator, low: float, high: float, offset: float = -0.028) -> void:
	var h: float = sample_height(pt.x, pt.y)
	if h < WATER_LEVEL + 0.015:
		return
	var rot: Basis = Basis(Quaternion(Vector3.UP, _sample_normal(pt.x, pt.y))) * Basis(Vector3.UP, rng.randf_range(0.0, TAU))
	items.append(Transform3D(rot.scaled_local(Vector3.ONE * rng.randf_range(low, high)), Vector3(pt.x, h + offset, pt.y)))


func _populate_ground_cover() -> void:
	super._populate_ground_cover()
	if not _frontier_enabled:
		return
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = _seed if _seed > 0 else 2038
	var tufts: Array[Transform3D] = []
	var ferns: Array[Transform3D] = []
	var stones: Array[Transform3D] = []
	var underbrush: Array[Transform3D] = []
	var flowers: Array[Transform3D] = []
	var litter: Array[Transform3D] = []
	var roots: Array[Vector2] = []
	for i in 540:
		var x: float = rng.randi_range(1, 39) * 3.0
		var z: float = rng.randi_range(1, 19) * 3.0
		if x < 68.0 and z < 29.0:
			continue
		var near_bank: bool = distance_to_stream_edge(x, z) < 3.8
		if absf(x - 16.5) < 4.3 and z > 35.0:
			continue
		if distance_to_stream_edge(x, z) < 0.82 or sample_height(x, z) < 0.08:
			continue
		var density: float = 0.59 + 0.21 * sin(0.24 * x + 0.1 * z) + 0.22 * cos(0.36 * z - 0.23 * x)
		if z > 29.0 and x > 68.0:
			density += 0.27
		if rng.randf() > density and not near_bank:
			continue
		var pt: Vector2 = Vector2(x, z)
		var space: bool = true
		for other: Vector2 in roots:
			if pt.distance_to(other) < 3.98:
				space = false
				break
		if not space:
			continue
		roots.append(pt)
		var pine: bool = x > 64.0 and (z > 27.0 or rng.randf() < 0.69)
		var kind: String = "willow_tree_3d" if near_bank else ("pine_tree_3d" if pine else "oak_tree_3d")
		var size: float = rng.randf_range(0.66, 1.28 if pine else 0.95)
		var tree: Node3D = _place_model(kind, _static_props_root, x, z, rng.randf_range(0.0, 360.0), size, 0.17, true, rng.randf_range(1.21, 1.61))
		if tree != null:
			_set_tree_wind(tree, 0.8, rng.randf_range(0.0, TAU))
		for j in 26:
			var q: Vector2 = pt + Vector2.from_angle(rng.randf_range(0.0, TAU)) * rng.randf_range(0.65, 2.4)
			if j < 2:
				_scatter(underbrush, q, rng, 0.54, 1.13)
			elif j < 6:
				_scatter(ferns, q, rng, 0.82, 1.55)
			elif j < 8:
				_scatter(stones, q, rng, 0.52, 1.17)
			else:
				_scatter(litter, q, rng, 0.55, 1.42, 0.017)
	var grass_budget: int = 12800 if _light_quality else 25600
	for i in grass_budget:
		var pt: Vector2 = Vector2(rng.randf_range(-1.0, 122.0), rng.randf_range(-1.0, 62.0))
		if pt.x < 68.0 and pt.y < 29.0:
			continue
		var cover: float = 0.46 + 0.25 * cos(pt.x * 0.69 + sin(pt.y)) + 0.23 * sin(pt.y * 1.14)
		if cover < rng.randf_range(0.0, 0.6):
			continue
		_scatter(tufts, pt, rng, 0.42, 1.08)
		if i % 72 == 0:
			_scatter(flowers, pt, rng, 0.73, 1.42)
		if i % 61 == 0:
			_scatter(ferns, pt, rng, 0.61, 1.38)
		if i % 96 == 0:
			_scatter(stones, pt, rng, 0.24, 0.78)
	for i in 330:
		var p: Vector2 = Vector2(rng.randf_range(0.0, 119.0), rng.randf_range(0.0, 59.0))
		if p.x < 69.0 and p.y < 29.0:
			continue
		for j in 13:
			var q: Vector2 = p + Vector2.from_angle(rng.randf_range(0.0, TAU)) * rng.randf_range(0.0, 1.32)
			_scatter(tufts, q, rng, 0.79, 1.39)
			if j == 1 and i % 3 == 0:
				_scatter(ferns, q, rng, 0.95, 1.78)
	var world_places: Array = _last_snapshot.get("world", {}).get("places", [])
	for raw_place in world_places:
		if not (raw_place is Dictionary):
			continue
		var place: Dictionary = raw_place
		if not place.has("sanctuary"):
			continue
		var base: Vector2 = grid_to_world_xz(float(place.get("x", 0)), float(place.get("y", 0)))
		var s_kind: String = str(place.sanctuary.get("kind", "hollow")) if place.sanctuary is Dictionary else "hollow"
		for i in 16:
			var angle: float = rng.randf_range(-3.4, 0.26)
			var p: Vector2 = base + Vector2.from_angle(angle) * rng.randf_range(1.22, 2.12)
			if s_kind == "hollow" and p.x > 67.0:
				_scatter(stones, p, rng, 1.1, 2.22, -0.15)
			else:
				_scatter(ferns, p, rng, 1.16, 1.79)
			if i % 3 == 0:
				_scatter(underbrush, p, rng, 1.06, 1.54)
	for i in 185:
		var z: float = rng.randf_range(27.0, 62.0)
		var side: float = 1.0 if i % 2 else -1.0
		var x: float = stream_center_x(z) + side * (stream_half_width(z) + rng.randf_range(-0.28, 0.73))
		_scatter(stones, Vector2(x, z), rng, 0.39, 1.09)
		_scatter(ferns, Vector2(x + 0.79 * side, z), rng, 0.88, 1.48)
	_add_ground_instances(_grass_tuft(rng), tufts, "WoodlandGrasses")
	_add_ground_instances(_bank_stone(), stones, "MossyOutcrops")
	_add_ground_instances(_botanical_mesh("wildflower_fern_cluster_3d", ["fern_pinnae"]), ferns, "UnderstoryFerns")
	_add_ground_instances(_botanical_mesh("berry_bush_3d", ["furrowed_bark", "serrated_bramble_leaves"]), underbrush, "BrambleThickets")
	_add_ground_instances(_leaf_litter(), litter, "FallenLeaves")
	for xf in flowers:
		if xf.origin.x < 69.0 or xf.origin.z < 32.0:
			var flower: Node3D = _place_model("wildflower_fern_cluster_3d", _static_props_root, xf.origin.x, xf.origin.z, rad_to_deg(xf.basis.get_euler().y), xf.basis.x.length(), 0.035)
			if flower != null:
				_wildflower_nodes.append({"node": flower, "base_scale": flower.scale})


func _start_stream() -> void:
	if _stream_started or not _frontier_enabled:
		return
	home = solids
	if _templates.is_empty():
		for species: String in TREE_NAMES:
			var tree: Node3D = _lib.instantiate(species)
			var parts: Array = []
			if tree != null:
				for child: MeshInstance3D in tree.find_children("*", "MeshInstance3D", true, false):
					var xf: Transform3D = child.transform
					var parent: Node3D = child.get_parent_node_3d()
					while parent != null and parent != tree:
						xf = parent.transform * xf
						parent = parent.get_parent_node_3d()
					parts.append([child.mesh, xf])
				tree.free()
			_templates[species] = parts
		_templates.grass = _grass_groups[0].mesh if not _grass_groups.is_empty() else null
		_templates.fern = _botanical_mesh("wildflower_fern_cluster_3d", ["fern_pinnae"])
		_templates.briar = _botanical_mesh("berry_bush_3d", ["furrowed_bark", "serrated_bramble_leaves"])
		_templates.stone = _bank_stone()
		_templates.fruit = _botanical_mesh("berry_bush_3d", ["wild_berry"])
		_templates.flowers = _botanical_mesh("wildflower_fern_cluster_3d", [
			"stems_and_grass", "chamomile_rays", "golden_pollen", "rose_petals", "rose_leaves"])
	_stream_started = true


func _rng(key: Vector2i, layer: int) -> RandomNumberGenerator:
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = hash([_seed, key, layer])
	return rng


func _trees(key: Vector2i) -> Array:
	var rng: RandomNumberGenerator = _rng(key, 0)
	var trees: Array = [[], [], []]
	for j in 8:
		for i in 8:
			var x: float = key.x * SIDE + i * 6 + rng.randf_range(1.25, 4.75)
			var z: float = key.y * SIDE + j * 6 + rng.randf_range(1.25, 4.75)
			if _edge(x, z) < 2.5:
				continue
			var h: float = sample_height(x, z)
			var density: float = _woods.get_noise_2d(x, z)
			if h < -0.06 or rng.randf() > clampf(0.45 + 0.95 * density, 0.03, 0.90):
				continue
			var species: int = 2 if h < 0.73 else (1 if h + 2.6 * rng.randfn() > 6.1 else 0)
			var s: float = rng.randf_range(0.61, 1.23)
			var basis_y: Basis = Basis(Vector3.UP, rng.randf_range(0.0, TAU))
			var pose: Transform3D = Transform3D(basis_y.scaled_local(Vector3(s, s * rng.randf_range(1.1, 1.56), s)), Vector3(x, h - 0.24, z))
			trees[species].append(pose)
	return trees


func _batch(parent: Node3D, mesh: Mesh, poses: Array, xf: Transform3D = Transform3D.IDENTITY, tree: bool = false) -> void:
	if mesh == null or poses.is_empty() or mesh.get_surface_count() == 0:
		return
	var mm: MultiMesh = MultiMesh.new()
	mm.transform_format = MultiMesh.TRANSFORM_3D
	mm.mesh = mesh
	mm.instance_count = poses.size()
	for i in poses.size():
		mm.set_instance_transform(i, poses[i] * xf)
	var node: MultiMeshInstance3D = Canopy.new() if tree else MultiMeshInstance3D.new()
	node.multimesh = mm
	node.extra_cull_margin = 0.5
	if tree:
		node.visibility_range_end = 143.0
		(node as Canopy).register_trunks(poses, xf)
	else:
		node.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		node.visibility_range_end = 38.0 if _light_quality else 48.0
	parent.add_child(node)


func _terrain(key: Vector2i) -> Node3D:
	var patch: Node3D = Node3D.new()
	var origin: Vector2 = Vector2(key) * SIDE
	var heights: PackedFloat32Array
	heights.resize(STRIDE * STRIDE)
	var low: float = INF
	for j in STRIDE:
		for i in STRIDE:
			var h: float = sample_height(origin.x + (i - 1) * STEP_M, origin.y + (j - 1) * STEP_M)
			heights[j * STRIDE + i] = h
			low = minf(low, h)
	var positions: PackedVector3Array
	var normals: PackedVector3Array
	var colors: PackedColorArray
	var damp: PackedVector2Array
	var roots: PackedFloat32Array
	if origin.x >= -SIDE and origin.x <= 126.0 and origin.y >= -SIDE and origin.y <= 66.0:
		roots = _root_coverage(origin, Vector2.ONE * STEP_M, SEG + 1, SEG + 1)
	for j in SEG + 1:
		for i in SEG + 1:
			var k: int = (j + 1) * STRIDE + i + 1
			var h: float = heights[k]
			var x: float = origin.x + i * STEP_M
			var z: float = origin.y + j * STEP_M
			var rim: float = (heights[k + 1] + heights[k - 1] + heights[k + STRIDE] + heights[k - STRIDE]) * 0.25
			var root: float = 0.0 if roots.is_empty() else roots[j * (SEG + 1) + i]
			damp.append(Vector2(root, smoothstep(-0.012, 0.012, rim - h)))
			positions.append(Vector3(x, h, z))
			normals.append(Vector3(heights[k - 1] - heights[k + 1], 2.0 * STEP_M, heights[k - STRIDE] - heights[k + STRIDE]).normalized())
			colors.append(_splat(x, z, h))
	var arrays: Array = []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = positions
	arrays[Mesh.ARRAY_NORMAL] = normals
	arrays[Mesh.ARRAY_COLOR] = colors
	arrays[Mesh.ARRAY_TEX_UV2] = damp
	arrays[Mesh.ARRAY_INDEX] = _indices
	var mesh: ArrayMesh = ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	var land: MeshInstance3D = MeshInstance3D.new()
	land.mesh = mesh
	land.material_override = _terrain_mat
	land.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	patch.add_child(land)
	if low < WATER_LEVEL + WoodlandHydrology.MAX_RISE + 0.08:
		var water: MeshInstance3D = MeshInstance3D.new()
		water.mesh = _water_sheet
		water.material_override = _water_mat
		water.position = Vector3(origin.x + SIDE * 0.5, WATER_LEVEL, origin.y + SIDE * 0.5)
		water.extra_cull_margin = WoodlandHydrology.MAX_RISE + 0.06
		water.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		patch.add_child(water)
	var groves: Array = _trees(key)
	for i in TREE_NAMES.size():
		for entry: Array in _templates.get(TREE_NAMES[i], []):
			_batch(patch, entry[0], groves[i], entry[1], true)
	var clusters: Array[Transform3D] = []
	var rng: RandomNumberGenerator = _rng(key, 2)
	for group: Array in groves:
		for pose: Transform3D in group:
			if rng.randf() > 0.60:
				continue
			var p: Vector2 = Vector2(pose.origin.x, pose.origin.z)
			var offset: Vector2 = Vector2.from_angle(rng.randf_range(0.0, TAU)) * rng.randf_range(1.3, 2.0)
			for j in rng.randi_range(1, 3):
				var pt: Vector2 = p + offset.rotated(0.62 * j)
				var height: float = sample_height(pt.x, pt.y)
				if height > -0.02:
					var basis_y: Basis = Basis(Vector3.UP, rng.randf_range(0.0, TAU))
					var scale_m: float = rng.randf_range(0.71, 1.54)
					clusters.append(Transform3D(basis_y.scaled(Vector3.ONE * scale_m), Vector3(pt.x, height - 0.08, pt.y)))
	if not clusters.is_empty():
		_batch(patch, _templates.get("briar"), clusters)
		var thicket: MultiMeshInstance3D = patch.get_child(-1)
		thicket.visibility_range_end = rng.randf_range(81.0, 97.0)
	return patch


func _cover(key: Vector2i) -> Node3D:
	var patch: Node3D = Node3D.new()
	var rng: RandomNumberGenerator = _rng(key, 1)
	var plants: Dictionary = {"grass": [], "fern": [], "stone": [], "briar": [], "flowers": []}
	var origin: Vector2 = Vector2(key) * COVER_SIDE
	for i in (460 if _light_quality else 920):
		var x: float = origin.x + rng.randf() * COVER_SIDE
		var z: float = origin.y + rng.randf() * COVER_SIDE
		if _edge(x, z) < 0.0:
			continue
		var cover: float = _woods.get_noise_2d(x, z)
		if rng.randf() > 0.74 + 0.24 * sin(x * 0.76 - z * 0.41) - cover * 0.4:
			continue
		var h: float = sample_height(x, z)
		if h < WATER_LEVEL - 0.09:
			continue
		var kind: String = "grass"
		var s: float = rng.randf_range(0.52, 1.19)
		if i % 109 == 0 or (h < 0.36 and i % 6 == 0):
			kind = "stone"
			s *= rng.randf_range(0.25, 0.64)
		elif i % 127 == 0 and h > 0.3 and cover < 0.08:
			kind = "flowers"
		elif i % 17 == 0 and h > 0.0:
			kind = "fern"
		elif i % 41 == 0 and cover > 0.03 and h > 0.08:
			kind = "briar"
		var pose: Transform3D = Transform3D(Basis(Vector3.UP, rng.randf_range(0.0, TAU)).scaled(Vector3.ONE * s), Vector3(x, h - 0.04, z))
		plants[kind].append(pose)
	for kind: String in plants:
		if plants[kind].is_empty():
			continue
		_batch(patch, _templates.get(kind), plants[kind])
		if patch.get_child_count() > 0:
			var group: MultiMeshInstance3D = patch.get_child(-1)
			group.visibility_range_end += rng.randf_range(-6.0, 5.0)
			if kind == "flowers":
				group.name = "Flowers"
				group.visible = _target_season != "winter"
	var fruit_rng: RandomNumberGenerator = _rng(key, 3)
	for i in 4:
		var p: Vector2 = origin + Vector2(fruit_rng.randf_range(2.0, 14.0), fruit_rng.randf_range(2.0, 14.0))
		if _edge(p.x, p.y) < 2.0:
			continue
		var y: float = sample_height(p.x, p.y)
		if y < 0.12 or y > 10.5:
			continue
		var xf: Transform3D = Transform3D(Basis(Vector3.UP, fruit_rng.randf_range(0.0, TAU)), Vector3(p.x, y - 0.04, p.y))
		_batch(patch, _templates.get("briar"), [xf])
		_batch(patch, _templates.get("fruit"), [xf])
		if patch.get_child_count() > 0:
			var berries: MultiMeshInstance3D = patch.get_child(-1)
			berries.name = "Fruit"
			berries.visible = not _harvested_cover_keys.has(key) and _target_season != "winter"
		break
	return patch


func _wanted(center: Vector2i, radius: int, live: Dictionary) -> Array[Vector2i]:
	var queue: Array[Vector2i] = []
	for old: Vector2i in live.keys():
		if maxi(absi(old.x - center.x), absi(old.y - center.y)) <= radius:
			continue
		live[old].free()
		live.erase(old)
		retired += 1
	for y in range(-radius, radius + 1):
		for x in range(-radius, radius + 1):
			var key: Vector2i = center + Vector2i(x, y)
			if not live.has(key):
				queue.append(key)
	queue.sort_custom(func(a: Vector2i, b: Vector2i) -> bool: return a.distance_squared_to(center) > b.distance_squared_to(center))
	return queue


func stream_at(pos: Vector2, flush: bool = false) -> void:
	if not _stream_started or not _frontier_enabled:
		return
	var land: Vector2i = Vector2i((pos / SIDE).floor())
	var cover: Vector2i = Vector2i((pos / COVER_SIDE).floor())
	var start: int = Time.get_ticks_usec()
	if land != _range_key:
		_range_key = land
		_near_trees.clear()
		_land_queue = _wanted(land, RADIUS, ranges)
		for key: Vector2i in ranges:
			_shadows(key)
	if cover != _cover_key:
		_cover_key = cover
		_cover_queue = _wanted(cover, COVER_RADIUS, understory)
	while not _land_queue.is_empty() or not _cover_queue.is_empty():
		var urgent: bool = not _land_queue.is_empty() and _land_queue.back().distance_squared_to(land) <= 2
		if not _cover_queue.is_empty() and not urgent:
			var key: Vector2i = _cover_queue.pop_back()
			var patch: Node3D = _cover(key)
			understory[key] = patch
			add_child(patch)
		else:
			var key: Vector2i = _land_queue.pop_back()
			var patch: Node3D = _terrain(key)
			ranges[key] = patch
			_shadows(key)
			add_child(patch)
		built += 1
		if not flush and Time.get_ticks_usec() - start >= 2400:
			break
	if not flush:
		max_work_us = maxi(max_work_us, Time.get_ticks_usec() - start)


func _shadows(key: Vector2i) -> void:
	var close: bool = _range_key.distance_squared_to(key) <= 2
	for child: Node in ranges[key].get_children():
		if child is Canopy:
			if close:
				_near_trees.append(child)
			else:
				child.reset_view()
			child.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_ON if close else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF


func clearance_at(cell: Vector2i) -> void:
	if not _frontier_enabled or home == null:
		return
	if cell.x >= 1 and cell.y >= 1 and cell.x < 39 and cell.y < 19:
		solids = home
		_local_key = UNSET
		return
	var center: Vector2 = grid_to_world_xz(float(cell.x), float(cell.y))
	var key: Vector2i = Vector2i((center / 12.0).floor())
	if key == _local_key:
		return
	_local_key = key
	var local: Solids = Solids.new()
	local.revision = solids.revision + 1
	local.tile = TILE_SIZE
	local.grid.region = Rect2i(key * 60 - Vector2i.ONE * 50, Vector2i.ONE * 161)
	local.grid.cell_size = Vector2.ONE * Solids.STEP
	local.grid.diagonal_mode = AStarGrid2D.DIAGONAL_MODE_ONLY_IF_NO_OBSTACLES
	local.grid.update()
	var area: Rect2i = local.grid.region
	var overlap: Rect2i = area.intersection(Rect2i(0, 0, 601, 301))
	for z in range(overlap.position.y, overlap.end.y):
		for x in range(overlap.position.x, overlap.end.x):
			var id: Vector2i = Vector2i(x, z)
			if home.grid.is_point_solid(id):
				local.grid.set_point_solid(id)
			if home.cover.has(id):
				local.cover[id] = home.cover[id]
	for door: Vector2i in home.doors:
		if area.has_point(local._id(home.doors[door])):
			local.doors[door] = home.doors[door]
	for z in range(area.position.y, area.end.y, 4):
		for x in range(area.position.x, area.end.x, 4):
			var p: Vector2 = Vector2(x + 2, z + 2) * Solids.STEP
			if _edge(p.x, p.y) <= 0.0:
				continue
			if sample_height(p.x, p.y) < WATER_LEVEL - 0.18 or _sample_normal(p.x, p.y).y < 0.76:
				local.grid.fill_solid_region(Rect2i(x, z, 4, 4).intersection(area))
	var first: Vector2i = Vector2i(((Vector2(area.position) * Solids.STEP - Vector2.ONE * 2.5) / SIDE).floor())
	var last: Vector2i = Vector2i(((Vector2(area.end) * Solids.STEP + Vector2.ONE * 2.5) / SIDE).floor())
	var trunk: Node3D = Node3D.new()
	for z in range(first.y, last.y + 1):
		for x in range(first.x, last.x + 1):
			if _refuges_layer != null:
				_refuges_layer.rasterize(local, Vector2i(x, z), trunk)
			var groves: Array = _trees(Vector2i(x, z))
			for species in groves.size():
				for pose: Transform3D in groves[species]:
					trunk.transform = pose
					local._box(trunk, Vector2.ZERO, Vector2.ONE * BARK[species], true)
	trunk.free()
	solids = local


func _sync_places_from_list(places: Array, tick_num: int = 0, picked_cell: Vector2i = Vector2i(-1, -1), ecology_stages: Dictionary = {}) -> void:
	super._sync_places_from_list(places, tick_num, picked_cell, ecology_stages)
	if _frontier_enabled:
		if not _stream_started:
			_start_stream()
		elif home == null:
			home = solids
		clearance_at(_pending_agent_cell)


func apply_snapshot(snapshot: Dictionary) -> void:
	var world_data: Dictionary = snapshot.get("world", {})
	var fv_raw: Variant = snapshot.get("frontierView", null)
	var fv: Dictionary = fv_raw if fv_raw is Dictionary else {}
	var w: int = int(world_data.get("width", _world_w))
	var want_frontier: bool = bool(fv.get("enabled", false)) or w >= 36
	var prev_frontier: bool = _frontier_enabled
	_frontier_enabled = want_frontier
	if _frontier_enabled:
		var world_seed: int = int(fv.get("seed", 2038))
		_configure_frontier(world_seed)
	var agent_raw: Variant = world_data.get("agent", null)
	if agent_raw is Dictionary:
		_pending_agent_cell = Vector2i(int((agent_raw as Dictionary).get("x", 2)), int((agent_raw as Dictionary).get("y", 2)))

	var tick_num: int = int(world_data.get("tick", 0))
	var fresh_event: bool = _frontier_last_tick >= 0 and tick_num == _frontier_last_tick + 1
	var is_reset: bool = (_frontier_last_tick < 0 or tick_num < _frontier_last_tick or prev_frontier != _frontier_enabled)
	_frontier_last_tick = tick_num

	if prev_frontier != _frontier_enabled and not _last_snapshot.is_empty():
		_reload_landscape(snapshot.get("terrainView", {}) if snapshot.get("terrainView") is Dictionary else {})

	# Sync streamed natural refuges and update local 12m clearance grid BEFORE super.apply_snapshot
	# so _fawn routes with refuge walls and open doorways already rasterized.
	if _frontier_enabled and _stream_started and home != null:
		if _refuges_layer != null and _refuges_layer.sync_snapshot(snapshot):
			_local_key = UNSET
		clearance_at(_pending_agent_cell)

	super.apply_snapshot(snapshot)

	if _frontier_enabled:
		if not _stream_started:
			_start_stream()
		if _refuges_layer != null and _refuges_layer.sync_snapshot(snapshot):
			_local_key = UNSET
		clearance_at(_pending_agent_cell)
		_sync_outer_harvested(fv.get("harvested", {}), int(world_data.get("clockEcoTicks", tick_num)))
		if _fauna_layer != null:
			_fauna_layer.sync_snapshot(snapshot, fresh_event)
		_sync_frontier_squirrels(fv.get("squirrels", []), is_reset)
		if is_reset or ranges.is_empty():
			stream_at(Vector2(_cam_target.x, _cam_target.z), true)
	else:
		if _fauna_layer != null:
			_fauna_layer.clear()
		if _refuges_layer != null:
			_refuges_layer.clear()
		_clear_frontier_squirrels()


func _sync_outer_harvested(harvested_raw: Variant, eco_tick: int) -> void:
	_harvested_cover_keys.clear()
	if harvested_raw is Dictionary:
		for pos_str in (harvested_raw as Dictionary).keys():
			var until_tick: int = int((harvested_raw as Dictionary)[pos_str])
			if until_tick <= eco_tick:
				continue
			var parts: PackedStringArray = str(pos_str).split(",")
			if parts.size() != 2:
				continue
			var world_xz: Vector2 = grid_to_world_xz(float(parts[0]), float(parts[1]))
			var ckey: Vector2i = Vector2i((world_xz / COVER_SIDE).floor())
			_harvested_cover_keys[ckey] = true
	for key: Vector2i in understory:
		var fruit: Node3D = understory[key].get_node_or_null("Fruit")
		if fruit != null:
			fruit.visible = (not _harvested_cover_keys.has(key)) and _target_season != "winter"
		var flowers: Node3D = understory[key].get_node_or_null("Flowers")
		if flowers != null:
			flowers.visible = _target_season != "winter"


func _sync_frontier_squirrels(squirrels_raw: Variant, is_reset: bool) -> void:
	if not (squirrels_raw is Array) or (squirrels_raw as Array).is_empty():
		return
	var list: Array = squirrels_raw
	# Hide ambient decorative squirrels in Frontier mode so the 4 core ecological squirrels own the regions.
	for c: Dictionary in _critters:
		if str(c.get("type", "")) == "squirrel":
			var n: Node3D = c.get("node", null)
			if is_instance_valid(n):
				n.hide()
	_critters = _critters.filter(func(item: Dictionary) -> bool: return str(item.get("type", "")) != "squirrel")

	if _frontier_squirrels.size() != list.size():
		_clear_frontier_squirrels()
		for i in list.size():
			var item: Dictionary = list[i]
			var sq_node: Node3D = _lib.instantiate("squirrel_3d")
			if sq_node == null:
				continue
			_frontier_squirrels_root.add_child(sq_node)
			sq_node.scale = Vector3.ONE * 1.40
			var hx: float = float(item.get("homeX", item.get("x", 2)))
			var hy: float = float(item.get("homeY", item.get("y", 2)))
			var home_pt: Vector2 = grid_to_world_xz(hx, hy) + Vector2(-0.63, 0.91)
			var sprout: Node3D = _place_model("oak_tree_3d", _frontier_squirrels_root, home_pt.x, home_pt.y, 40.0, 0.19, 0.03)
			if sprout != null:
				sprout.visible = int(item.get("seedlings", 0)) > 0
			var start_cell: Vector2 = Vector2(float(item.get("x", hx)), float(item.get("y", hy)))
			var start_pos: Vector3 = grid_to_walk_3d(start_cell.x, start_cell.y)
			sq_node.position = start_pos
			var curve: Curve3D = Curve3D.new()
			curve.add_point(start_pos)
			_frontier_squirrels.append({
				"id": int(item.get("id", i)),
				"node": sq_node,
				"sprout": sprout,
				"cell": start_cell,
				"curve": curve,
				"progress": 1.0,
			})
		return

	for i in mini(list.size(), _frontier_squirrels.size()):
		var item: Dictionary = list[i]
		var entry: Dictionary = _frontier_squirrels[i]
		var sprout: Node3D = entry.get("sprout", null)
		if is_instance_valid(sprout):
			sprout.visible = int(item.get("seedlings", 0)) > 0
		var next_cell: Vector2 = Vector2(float(item.get("x", 0)), float(item.get("y", 0)))
		var prev_cell: Vector2 = entry.cell
		if is_reset or prev_cell.distance_to(next_cell) > 3.5:
			var p: Vector3 = grid_to_walk_3d(next_cell.x, next_cell.y)
			var curve: Curve3D = entry.curve
			curve.clear_points()
			curve.add_point(p)
			entry.node.position = p
			entry.cell = next_cell
			entry.progress = 1.0
		elif prev_cell != next_cell:
			var curve: Curve3D = entry.curve
			curve.clear_points()
			var start_pt: Vector2 = home.landing(prev_cell) if home != null else prev_cell
			var goal_pt: Vector2 = home.landing(next_cell) if home != null else next_cell
			curve.add_point(grid_to_walk_3d(start_pt.x, start_pt.y))
			if home != null and start_pt != goal_pt:
				for p2: Vector2 in home.path(start_pt, goal_pt):
					curve.add_point(grid_to_walk_3d(p2.x, p2.y))
			else:
				curve.add_point(grid_to_walk_3d(goal_pt.x, goal_pt.y))
			entry.cell = next_cell
			entry.progress = 0.0


func _update_frontier_squirrels(delta: float) -> void:
	for i in _frontier_squirrels.size():
		var entry: Dictionary = _frontier_squirrels[i]
		var sq: Node3D = entry.get("node", null)
		if not is_instance_valid(sq):
			continue
		var curve: Curve3D = entry.curve
		if curve.point_count < 2 or float(entry.progress) >= 1.0:
			sq.rotation.x = 0.08 * sin(_time * 3.3 + i)
			continue
		entry.progress = minf(1.0, float(entry.progress) + delta * 1.15)
		var baked_len: float = curve.get_baked_length()
		var d: float = baked_len * float(entry.progress)
		var pos: Vector3 = curve.sample_baked(d)
		var dir: Vector3 = curve.sample_baked(minf(baked_len, d + 0.04)) - curve.sample_baked(maxf(0.0, d - 0.04))
		if dir.length_squared() > 0.0001:
			sq.rotation.y = atan2(dir.x, dir.z)
		sq.rotation.x = 0.24 + 0.12 * sin(d * 10.0)
		pos.y = sample_walk_height(pos.x, pos.z) + 0.11 * absf(sin(d * 5.5))
		sq.position = pos


func world_xz_to_grid(wx: float, wz: float) -> Vector2i:
	if not _frontier_enabled:
		return super.world_xz_to_grid(wx, wz)
	var gx := int(floor(wx / TILE_SIZE))
	var gy := int(floor(wz / TILE_SIZE))
	if gx < -2048 or gx > 2047 or gy < -2048 or gy > 2047:
		return Vector2i(-1, -1)
	return Vector2i(gx, gy)


func focus_cell(gx: float, gy: float) -> void:
	super.focus_cell(gx, gy)
	if _frontier_enabled and _stream_started:
		stream_at(Vector2(_cam_target.x, _cam_target.z), true)


func _limit_camera_target() -> void:
	if not _frontier_enabled:
		super._limit_camera_target()
		return
	_cam_target.x = clampf(_cam_target.x, -HALF_WORLD, HALF_WORLD)
	_cam_target.z = clampf(_cam_target.z, -HALF_WORLD, HALF_WORLD)


func _zone_name_for_world_pos(wx: float, wz: float) -> String:
	var gx: float = wx / TILE_SIZE - 0.5
	var gy: float = wz / TILE_SIZE - 0.5
	if not _frontier_enabled:
		return WorldCoords.zone_name_for_x(gx, _is_expedition)
	if gx >= -0.5 and gx < 21.5 and gy >= -0.5 and gy < 8.5:
		return WorldCoords.zone_name_for_x(gx, true)
	if gx >= 21.5 and gx < 39.5 and gy >= -0.5 and gy < 8.5:
		return "风口山脊"
	if gx >= -0.5 and gx < 21.5 and gy >= 8.5 and gy < 19.5:
		return "下游河湾"
	if gx >= 21.5 and gx < 39.5 and gy >= 8.5 and gy < 19.5:
		return "背阴松林"
	var dx: float = gx if gx < 0.0 else (gx - 39.0 if gx >= 40.0 else 0.0)
	var dy: float = gy if gy < 0.0 else (gy - 19.0 if gy >= 20.0 else 0.0)
	var ns: String = "北" if dy < -0.5 else ("南" if dy > 0.5 else "")
	var ew: String = "西" if dx < -0.5 else ("东" if dx > 0.5 else "")
	var dir: String = (ns + ew) if not (ns + ew).is_empty() else "外"
	var dist_m: int = roundi(Vector2(wx - 30.0, wz - 15.0).length())
	var h: float = sample_height(wx, wz)
	var biome: String = "湖湾湿地" if h < 0.35 else ("远山松岭" if h > 7.0 else "外林密境")
	return "%s境%s · %dm" % [dir, biome, dist_m]


func _update_camera(delta: float) -> void:
	super._update_camera(delta)
	if not _frontier_enabled or not _stream_started:
		return
	if _camera != null:
		var eye: Vector3 = _camera.position
		var floor_y: float = maxf(stream_level(), sample_height(eye.x, eye.z)) + 1.4
		if eye.y < floor_y:
			eye.y = floor_y
			_camera.look_at_from_position(eye, _cam_target)
		var focus: Vector2 = Vector2(_cam_target.x, _cam_target.z)
		stream_at(focus, (focus / SIDE).distance_to(Vector2(_range_key)) > RADIUS)
		if _auto_follow and _fawn != null:
			for batch: Canopy in _near_trees:
				batch.follow(eye, _fawn.get_world_pos() + Vector3.UP * 0.72, delta)
		elif _following:
			for batch: Canopy in _near_trees:
				batch.reset_view()
		_following = _auto_follow
	var zname: String = _zone_name_for_world_pos(_cam_target.x, _cam_target.z)
	if zname != _current_zone:
		_current_zone = zname
		zone_changed.emit(zname)


# Soft moonlight keeps dark coats (black leopard, wolf, bear, tiger) and natural refuges
# clearly readable at night without extra shadow maps or local point lights.
func _update_atmosphere(delta: float) -> void:
	var last_sky: Array[float] = _last_atmo_sig
	super._update_atmosphere(delta)
	if not _frontier_enabled or last_sky == _last_atmo_sig:
		return
	if _night_blend > 0.001:
		var moon: float = 0.58 * (1.0 - _rain_blend * 0.38) * (1.0 - _snow_blend * 0.14)
		_sun_light.light_energy = lerpf(_sun_light.light_energy, moon, _night_blend)
		_env_res.ambient_light_energy = lerpf(_env_res.ambient_light_energy, 0.37, _night_blend)
	_env_res.ambient_light_sky_contribution = lerpf(0.75, 0.30, _night_blend)
	_env_res.ambient_light_color = Color(0.79, 0.83, 0.87).lerp(Color(0.48, 0.64, 0.88), _night_blend)
	_env_res.tonemap_exposure = lerpf(0.98, 1.51, _night_blend)


func _process(delta: float) -> void:
	super._process(delta)
	if not _frontier_enabled:
		return
	var anim_dt: float = clampf(delta, 0.0, 0.05)
	if _fauna_layer != null:
		_fauna_layer.advance(anim_dt)
	_update_frontier_squirrels(anim_dt)
