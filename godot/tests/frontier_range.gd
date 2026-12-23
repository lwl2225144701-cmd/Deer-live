extends "res://tests/frontier_forest.gd"

# All distances are metres, including negative coordinates west/north of home.
# Simulation arrays and the trail texture keep their original habitat dimensions.
const Canopy = preload("res://tests/frontier_canopy.gd")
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
var ranges: Dictionary[Vector2i, Node3D] = {}
var understory: Dictionary[Vector2i, Node3D] = {}
var _range_key: Vector2i = UNSET
var _cover_key: Vector2i = UNSET
var _land_queue: Array[Vector2i] = []
var _cover_queue: Array[Vector2i] = []
var _templates: Dictionary = {}
var _indices: PackedInt32Array
var _water_sheet: PlaneMesh
var _seed: int
var _land: FastNoiseLite = FastNoiseLite.new()
var _woods: FastNoiseLite = FastNoiseLite.new()
var _near_trees: Array[Canopy] = []
var _following: bool = false
var _enabled: bool = false
var built: int = 0
var retired: int = 0
var max_work_us: int = 0
var home: Solids
var draw_refuge_solids: Callable
var _local_key: Vector2i = UNSET
# A harvested bush is the sole state retained for an unloaded glade. The
# preview clock is measured in habitat steps, independent of frame counts.
var _fruit_due: Dictionary[Vector2i, int] = {}
var _season_tick: int = 0
const RECOVERY: int = 36


func configure(world_seed: int) -> void:
	_seed = world_seed
	_land.seed = world_seed
	_land.frequency = 0.0043
	_land.fractal_octaves = 4
	_land.fractal_gain = 0.42
	_woods.seed = world_seed + 53
	_woods.frequency = 0.021
	_woods.fractal_octaves = 3
	_water_sheet = PlaneMesh.new()
	_water_sheet.size = Vector2.ONE * SIDE
	_water_sheet.subdivide_width = SEG - 1
	_water_sheet.subdivide_depth = SEG - 1
	for z in SEG:
		for x in SEG:
			var k: int = z*(SEG+1) + x
			_indices.append_array(PackedInt32Array([k,k+1,k+SEG+1,k+1,k+SEG+2,k+SEG+1]))


func _build_terrain_mesh() -> void:
	_init_terrain_material()


func _build_water_mesh() -> void:
	_water_mat = ShaderMaterial.new()
	_water_mat.shader = load("res://shaders/water_3d.gdshader")


func start_stream() -> void:
	home = solids
	# Keep just the mesh resources, including the shared season/wind materials.
	for species: String in TREE_NAMES:
		var tree: Node3D = _lib.instantiate(species)
		var parts: Array = []
		for child: MeshInstance3D in tree.find_children("*","MeshInstance3D",true,false):
			var xf: Transform3D = child.transform
			var parent: Node3D = child.get_parent_node_3d()
			while parent != null and parent != tree:
				xf = parent.transform * xf
				parent = parent.get_parent_node_3d()
			parts.append([child.mesh,xf])
		_templates[species] = parts
		tree.free()
	_templates.grass = _grass_groups[0].mesh
	_templates.fern = _botanical_mesh("wildflower_fern_cluster_3d",["fern_pinnae"])
	_templates.briar = _botanical_mesh("berry_bush_3d",["furrowed_bark","serrated_bramble_leaves"])
	_templates.stone = _bank_stone()
	_templates.fruit = _botanical_mesh("berry_bush_3d",["wild_berry"])
	_templates.flowers = _botanical_mesh("wildflower_fern_cluster_3d",[
		"stems_and_grass","chamomile_rays","golden_pollen","rose_petals","rose_leaves"])
	_enabled = true


func _limit_camera_target() -> void:
	_cam_target.x = clampf(_cam_target.x, -HALF_WORLD, HALF_WORLD)
	_cam_target.z = clampf(_cam_target.z, -HALF_WORLD, HALF_WORLD)


func _update_camera(delta: float) -> void:
	super._update_camera(delta)
	if not _enabled:
		return
	var eye: Vector3 = _camera.position
	var floor_y: float = maxf(stream_level(), sample_height(eye.x, eye.z)) + 1.4
	if eye.y < floor_y:
		eye.y = floor_y
		_camera.look_at_from_position(eye, _cam_target)
	var focus: Vector2 = Vector2(_cam_target.x, _cam_target.z)
	# Number-key cuts and the first shot never expose the unfinished horizon.
	stream_at(focus, (focus / SIDE).distance_to(Vector2(_range_key)) > RADIUS)
	if _auto_follow:
		for batch: Canopy in _near_trees:
			batch.follow(eye,_fawn.get_world_pos()+Vector3.UP*0.72,delta)
	elif _following:
		for batch: Canopy in _near_trees:
			batch.reset_view()
	_following = _auto_follow


func _edge(x: float, z: float) -> float:
	return maxf(maxf(-x,x-120.0),maxf(-z,z-60.0))


func sample_height(x: float, z: float) -> float:
	var d: float = _edge(x,z)
	if _world_w != 40 or d <= 0.0:
		return super.sample_height(x,z)
	var macro: float = _land.get_noise_2d(x,z)
	var h: float = 5.2 + 22.0 * macro + 0.63 * _woods.get_noise_2d(x,z)
	# Continue the valley stream, allowing it to open into pools and lakes.
	if absf(x) < 125.0:
		var river: float = stream_center_x(z) + 46.0 * _land.get_noise_2d(245.0,z) * smoothstep(12.0,105.0,d)
		var width: float = 2.6 + 1.6 * smoothstep(0.1,0.6,_woods.get_noise_2d(34,z))
		var shore: float = absf(x-river) - width
		var bank: float = -1.15 + 1.48 * smoothstep(-width,1.6,shore) + maxf(shore,0.0)*0.32
		h = minf(h,bank)
	if d >= 38.0:
		return h
	return lerpf(super.sample_height(x,z),h,smoothstep(0.0,38.0,d))


func _splat(x: float, z: float, h: float) -> Color:
	var d: float = _edge(x,z)
	if d <= 0.0:
		return _sample_biome_splat(x,z)
	var gravel: float = 1.0 - smoothstep(-0.15,0.85,h)
	var canopy: float = smoothstep(-0.32,0.33,_woods.get_noise_2d(x,z))
	var pine: float = smoothstep(4.0,11.0,h)
	var color: Color = Color(1.0-canopy, canopy*(1.0-pine), canopy*pine, 0).lerp(Color(0,0,0,1),gravel)
	return color if d >= 8.0 else _sample_biome_splat(x,z).lerp(color,smoothstep(0.0,8.0,d))


func _rng(key: Vector2i, layer: int) -> RandomNumberGenerator:
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = hash([_seed,key,layer])
	return rng


func _trees(key: Vector2i) -> Array:
	# Use the same placements for visible instances and for remote deer contacts.
	var rng: RandomNumberGenerator = _rng(key,0)
	var trees: Array = [[],[],[]]
	for j in 8:
		for i in 8:
			var x: float = key.x*SIDE + i*6 + rng.randf_range(1.25,4.75)
			var z: float = key.y*SIDE + j*6 + rng.randf_range(1.25,4.75)
			if _edge(x,z) < 2.5:
				continue
			var h: float = sample_height(x,z)
			var density: float = _woods.get_noise_2d(x,z)
			if h < -0.06 or rng.randf() > clampf(0.45 + 0.95*density,0.03,0.90):
				continue
			var species: int = 2 if h < 0.73 else (1 if h + 2.6*rng.randfn() > 6.1 else 0)
			var s: float = rng.randf_range(0.61,1.23)
			var basis_y: Basis = Basis(Vector3.UP,rng.randf_range(0,TAU))
			var pose: Transform3D = Transform3D(basis_y.scaled_local(Vector3(s,s*rng.randf_range(1.1,1.56),s)),Vector3(x,h-0.24,z))
			trees[species].append(pose)
	return trees


func _batch(parent: Node3D, mesh: Mesh, poses: Array, xf: Transform3D = Transform3D.IDENTITY, tree: bool = false) -> void:
	if poses.is_empty() or mesh.get_surface_count() == 0:
		return
	var mm: MultiMesh = MultiMesh.new()
	mm.transform_format = MultiMesh.TRANSFORM_3D
	mm.mesh = mesh
	mm.instance_count = poses.size()
	for i in poses.size():
		mm.set_instance_transform(i,poses[i]*xf)
	var node: MultiMeshInstance3D = Canopy.new() if tree else MultiMeshInstance3D.new()
	node.multimesh = mm
	node.extra_cull_margin = 0.5
	if tree:
		node.visibility_range_end = 143.0
		(node as Canopy).register_trunks(poses,xf)
	else:
		node.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		node.visibility_range_end = 38.0 if _light_quality else 48.0
	parent.add_child(node)


func _terrain(key: Vector2i) -> Node3D:
	var patch: Node3D = Node3D.new()
	var origin: Vector2 = Vector2(key)*SIDE
	var heights: PackedFloat32Array
	heights.resize(STRIDE*STRIDE)
	var low: float = INF
	# One shared sample beyond each edge gives exactly matching normals and wetness.
	for j in STRIDE:
		for i in STRIDE:
			var h: float = sample_height(origin.x+(i-1)*STEP_M,origin.y+(j-1)*STEP_M)
			heights[j*STRIDE+i] = h
			low = minf(low,h)
	var positions: PackedVector3Array
	var normals: PackedVector3Array
	var colors: PackedColorArray
	var damp: PackedVector2Array
	var roots: PackedFloat32Array
	if origin.x >= -SIDE and origin.x <= 126 and origin.y >= -SIDE and origin.y <= 66:
		roots = _root_coverage(origin, Vector2.ONE*STEP_M, SEG+1, SEG+1)
	for j in SEG+1:
		for i in SEG+1:
			var k: int = (j+1)*STRIDE + i+1
			var h: float = heights[k]
			var x: float = origin.x + i*STEP_M
			var z: float = origin.y + j*STEP_M
			var rim: float = (heights[k+1]+heights[k-1]+heights[k+STRIDE]+heights[k-STRIDE])*0.25
			var root: float = 0.0 if roots.is_empty() else roots[j*(SEG+1)+i]
			damp.append(Vector2(root,smoothstep(-0.012,0.012,rim-h)))
			positions.append(Vector3(x,h,z))
			normals.append(Vector3(heights[k-1]-heights[k+1],2*STEP_M,heights[k-STRIDE]-heights[k+STRIDE]).normalized())
			colors.append(_splat(x,z,h))
	var arrays: Array = []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = positions
	arrays[Mesh.ARRAY_NORMAL] = normals
	arrays[Mesh.ARRAY_COLOR] = colors
	arrays[Mesh.ARRAY_TEX_UV2] = damp
	arrays[Mesh.ARRAY_INDEX] = _indices
	var mesh: ArrayMesh = ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays)
	var land: MeshInstance3D = MeshInstance3D.new()
	land.mesh = mesh
	land.material_override = _terrain_mat
	land.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	patch.add_child(land)
	if low < WATER_LEVEL + WoodlandHydrology.MAX_RISE + 0.08:
		var water: MeshInstance3D = MeshInstance3D.new()
		water.mesh = _water_sheet
		water.material_override = _water_mat
		water.position = Vector3(origin.x + SIDE*0.5,WATER_LEVEL,origin.y + SIDE*0.5)
		water.extra_cull_margin = WoodlandHydrology.MAX_RISE + 0.06
		water.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		patch.add_child(water)
	var groves: Array = _trees(key)
	for i in TREE_NAMES.size():
		for entry: Array in _templates[TREE_NAMES[i]]:
			_batch(patch,entry[0],groves[i],entry[1],true)
	# An intermediate layer lives with its parent grove. Vary the distance
	# at which high detail disappears so the clearing has no square edge.
	var clusters: Array[Transform3D] = []
	var rng: RandomNumberGenerator = _rng(key,2)
	for group: Array in groves:
		for pose: Transform3D in group:
			if rng.randf() > 0.60:
				continue
			var p: Vector2 = Vector2(pose.origin.x,pose.origin.z)
			var offset: Vector2 = Vector2.from_angle(rng.randf_range(0,TAU)) * rng.randf_range(1.3,2.0)
			for j in rng.randi_range(1,3):
				var pt: Vector2 = p + offset.rotated(0.62*j)
				var height: float = sample_height(pt.x,pt.y)
				if height > -0.02:
					var basis_y: Basis = Basis(Vector3.UP, rng.randf_range(0,TAU))
					var scale_m: float = rng.randf_range(0.71,1.54)
					clusters.append(Transform3D(basis_y.scaled(Vector3.ONE*scale_m),Vector3(pt.x,height-0.08,pt.y)))
	if not clusters.is_empty():
		_batch(patch,_templates.briar,clusters)
		var thicket: MultiMeshInstance3D = patch.get_child(-1)
		thicket.visibility_range_end = rng.randf_range(81.0,97.0)
	return patch


func _cover(key: Vector2i) -> Node3D:
	var patch: Node3D = Node3D.new()
	var rng: RandomNumberGenerator = _rng(key,1)
	var plants: Dictionary = {"grass":[],"fern":[],"stone":[],"briar":[],"flowers":[]}
	var origin: Vector2 = Vector2(key) * COVER_SIDE
	for i in (460 if _light_quality else 920):
		var x: float = origin.x + rng.randf() * COVER_SIDE
		var z: float = origin.y + rng.randf() * COVER_SIDE
		if _edge(x,z) < 0.0:
			continue
		var cover: float = _woods.get_noise_2d(x,z)
		if rng.randf() > 0.74 + 0.24*sin(x*0.76-z*0.41) - cover*0.4:
			continue
		var h: float = sample_height(x,z)
		if h < WATER_LEVEL - 0.09:
			continue
		var kind: String = "grass"
		var s: float = rng.randf_range(0.52,1.19)
		if i%109 == 0 or (h < 0.36 and i%6 == 0):
			kind = "stone"
			s *= rng.randf_range(0.25,0.64)
		elif i%127 == 0 and h>0.3 and cover < 0.08:
			kind = "flowers"
		elif i%17 == 0 and h > 0.0:
			kind = "fern"
		elif i%41 == 0 and cover > 0.03 and h > 0.08:
			kind = "briar"
		var pose: Transform3D = Transform3D(Basis(Vector3.UP, rng.randf_range(0, TAU)).scaled(Vector3.ONE*s), Vector3(x,h-0.04,z))
		plants[kind].append(pose)
	for kind: String in plants:
		if plants[kind].is_empty():
			continue
		_batch(patch,_templates[kind],plants[kind])
		var group: MultiMeshInstance3D = patch.get_child(-1)
		group.visibility_range_end += rng.randf_range(-6.0,5.0)
		if kind == "flowers":
			group.name = "Flowers"
			group.visible = _target_season != "winter"
	# Independently seed the fruit so quality and render order cannot change it.
	var fruit_rng: RandomNumberGenerator = _rng(key,3)
	var p: Vector2 = berry_position(key,fruit_rng)
	if p.is_finite():
		var y: float = sample_height(p.x,p.y)
		var xf: Transform3D = Transform3D(Basis(Vector3.UP,fruit_rng.randf_range(0,TAU)),Vector3(p.x,y-0.04,p.y))
		_batch(patch,_templates.briar,[xf])
		_batch(patch,_templates.fruit,[xf])
		var berries: MultiMeshInstance3D = patch.get_child(-1)
		berries.name = "Fruit"
		berries.visible = not _fruit_due.has(key) and _target_season != "winter"
	return patch


func berry_position(key: Vector2i, fruit_rng: RandomNumberGenerator = null) -> Vector2:
	if fruit_rng==null:
		fruit_rng = _rng(key,3)
	var origin: Vector2 = Vector2(key)*COVER_SIDE
	for i in 4:
		var p: Vector2 = origin + Vector2(fruit_rng.randf_range(2,14),fruit_rng.randf_range(2,14))
		if _edge(p.x,p.y) < 2.0:
			continue
		var y: float = sample_height(p.x,p.y)
		if y>=0.12 and y<=10.5:
			return p
	return Vector2.INF


func season_at(tick: int) -> void:
	# Rewinding the diagnostic year starts a fresh replay.
	if tick < _season_tick:
		_fruit_due.clear()
	_season_tick = tick
	for key: Vector2i in _fruit_due.keys():
		if _fruit_due[key] <= tick:
			_fruit_due.erase(key)
	for key: Vector2i in understory:
		var fruit: Node3D = understory[key].get_node_or_null("Fruit")
		if fruit != null:
			fruit.visible = not _fruit_due.has(key) and _target_season != "winter"
		var flowers: Node3D = understory[key].get_node_or_null("Flowers")
		if flowers != null:
			flowers.visible = _target_season != "winter"


func sample_fruit(key: Vector2i) -> bool:
	if not understory.has(key):
		return false
	var fruit: Node3D = understory[key].get_node_or_null("Fruit")
	if fruit == null or not fruit.visible:
		return false
	_fruit_due[key] = _season_tick + RECOVERY
	fruit.hide()
	return true


func _wanted(center: Vector2i, radius: int, live: Dictionary) -> Array[Vector2i]:
	var queue: Array[Vector2i] = []
	for old: Vector2i in live.keys():
		if maxi(absi(old.x-center.x),absi(old.y-center.y)) <= radius:
			continue
		live[old].free()
		live.erase(old)
		retired += 1
	for y in range(-radius,radius+1):
		for x in range(-radius,radius+1):
			var key: Vector2i = center + Vector2i(x,y)
			if not live.has(key):
				queue.append(key)
	queue.sort_custom(func(a:Vector2i,b:Vector2i)->bool: return a.distance_squared_to(center)>b.distance_squared_to(center))
	return queue


func stream_at(pos: Vector2, flush: bool = false) -> void:
	var land: Vector2i = Vector2i((pos/SIDE).floor())
	var cover: Vector2i = Vector2i((pos/COVER_SIDE).floor())
	var start: int = Time.get_ticks_usec()
	if land != _range_key:
		_range_key = land
		_near_trees.clear()
		_land_queue = _wanted(land,RADIUS,ranges)
		for key: Vector2i in ranges:
			_shadows(key)
	if cover != _cover_key:
		_cover_key = cover
		_cover_queue = _wanted(cover,COVER_RADIUS,understory)
	while not _land_queue.is_empty() or not _cover_queue.is_empty():
		# Large jumps replace the near field immediately. Normal walking only
		# queues distant terrain or new ground cover, never a whole world.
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
		max_work_us = maxi(max_work_us,Time.get_ticks_usec()-start)


func _shadows(key: Vector2i) -> void:
	var close: bool = _range_key.distance_squared_to(key) <= 2
	for child: Node in ranges[key].get_children():
		if child is Canopy:
			if close:
				_near_trees.append(child)
			else:
				child.reset_view()
			child.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_ON if close else GeometryInstance3D.SHADOW_CASTING_SETTING_OFF


# The only additional fine clearance grid follows the deer, never the camera.
# Crop the original contact data at the join, including bridge rails and doors.
func clearance_at(cell: Vector2i) -> void:
	if cell.x >= 1 and cell.y >= 1 and cell.x < 39 and cell.y < 19:
		solids = home
		_local_key = UNSET
		return
	var center: Vector2 = grid_to_world_xz(cell.x,cell.y)
	var key: Vector2i = Vector2i((center/12.0).floor())
	if key == _local_key:
		return
	_local_key = key
	var local: Solids = Solids.new()
	local.revision = solids.revision + 1
	local.tile = TILE_SIZE
	local.grid.region = Rect2i(key*60-Vector2i.ONE*50,Vector2i.ONE*161)
	local.grid.cell_size = Vector2.ONE * Solids.STEP
	local.grid.diagonal_mode = AStarGrid2D.DIAGONAL_MODE_ONLY_IF_NO_OBSTACLES
	local.grid.update()
	var area: Rect2i = local.grid.region
	var overlap: Rect2i = area.intersection(Rect2i(0,0,601,301))
	for z in range(overlap.position.y,overlap.end.y):
		for x in range(overlap.position.x,overlap.end.x):
			var id: Vector2i = Vector2i(x,z)
			if home.grid.is_point_solid(id):
				local.grid.set_point_solid(id)
			if home.cover.has(id):
				local.cover[id] = home.cover[id]
	for door: Vector2i in home.doors:
		if area.has_point(local._id(home.doors[door])):
			local.doors[door] = home.doors[door]
	for z in range(area.position.y,area.end.y,4):
		for x in range(area.position.x,area.end.x,4):
			var p: Vector2 = Vector2(x+2,z+2)*Solids.STEP
			if _edge(p.x,p.y) <= 0:
				continue
			if sample_height(p.x,p.y) < WATER_LEVEL-0.18 or _sample_normal(p.x,p.y).y < 0.76:
				local.grid.fill_solid_region(Rect2i(x,z,4,4).intersection(area))
	var first: Vector2i = Vector2i(((Vector2(area.position)*Solids.STEP-Vector2.ONE*2.5)/SIDE).floor())
	var last: Vector2i = Vector2i(((Vector2(area.end)*Solids.STEP+Vector2.ONE*2.5)/SIDE).floor())
	var trunk: Node3D = Node3D.new()
	for z in range(first.y,last.y+1):
		for x in range(first.x,last.x+1):
			if draw_refuge_solids.is_valid():
				draw_refuge_solids.call(local,Vector2i(x,z),trunk)
			var groves: Array = _trees(Vector2i(x,z))
			for species in groves.size():
				for pose: Transform3D in groves[species]:
					trunk.transform = pose
					local._box(trunk,Vector2.ZERO,Vector2.ONE*BARK[species],true)
	trunk.free()
	solids = local


# Soft moonlight keeps dark coats readable at the edge of the trees. Use
# the existing directional light, with no extra shadow maps or local lights.
func _update_atmosphere(delta: float) -> void:
	var last_sky: Array[float] = _last_atmo_sig
	super._update_atmosphere(delta)
	if last_sky == _last_atmo_sig:
		return
	# Work from the same daylight targets as the parent on every blend.
	# Avoid repeatedly scaling a field when the parent skips a clean frame.
	if _night_blend>0.001:
		var night: float = _night_blend
		var moon: float = 0.58*(1.0-_rain_blend*0.38)*(1.0-_snow_blend*0.14)
		_sun_light.light_energy = lerpf(_sun_light.light_energy,moon,night)
		_env_res.ambient_light_energy = lerpf(_env_res.ambient_light_energy,0.37,night)
	_env_res.ambient_light_sky_contribution = lerpf(0.75,0.30,_night_blend)
	_env_res.ambient_light_color = Color(0.79,0.83,0.87).lerp(Color(0.48,0.64,0.88),_night_blend)
	_env_res.tonemap_exposure = lerpf(0.98,1.51,_night_blend)
