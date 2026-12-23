extends ForestWorld3D

# Separate landscape for the 40 × 20 study. Preserve the old valley and its
# anchors. All new elevations are in metres, sampled by the mesh and the feet.
func stream_center_x(wz: float) -> float:
	var center: float = super.stream_center_x(wz)
	if _world_w != 40:
		return center
	# The headwaters continue through the streamed highlands.
	return center + 14.0 * smoothstep(0.0, 28.0, -wz) - 11.0 * smoothstep(60.0, 87.0, wz)


func sample_height(x: float, z: float) -> float:
	var base: float = super.sample_height(x, z)
	if _world_w != 40:
		return base
	var east: float = smoothstep(66.0, 92.0, x)
	var south: float = smoothstep(27.0, 47.0, z)
	var channel_free: float = smoothstep(4.0, 11.0, absf(x - stream_center_x(z)))
	var crest: float = 6.4 * exp(-pow((z - 5.0 - 3.7 * sin(x * 0.119)) / 15.0, 2.0))
	var terraces: float = 1.5 + 1.02 * sin(x * 0.17 - z * 0.08) + 0.45 * cos(0.22 * z)
	var hollow: float = 1.6 + 1.3 * sin(0.12 * x - 0.14 * z)
	return base + east * crest + east * terraces + channel_free * south * hollow


func _sample_biome_splat(x: float, z: float) -> Color:
	var base: Color = super._sample_biome_splat(x, z)
	if _world_w != 40:
		return base
	var pine: float = smoothstep(65.0, 83.0, x) * smoothstep(15.0, 43.0, z + 4.0 * sin(0.31 * x))
	var woods: float = smoothstep(27.0, 41.0, z) * smoothstep(4.0, 13.0, absf(x - stream_center_x(z)))
	var patch: float = 0.57 + 0.19 * sin(z * 0.67 + x * 0.17) + 0.13 * sin(x * 0.51 - z * 0.27)
	return base.lerp(Color(0.12, 0.85, 0.03, 0.0), woods * patch).lerp(Color(0.08, 0.24, 0.68, 0.0), pine * patch)


# The old east/south background trees were only scenery. Do not turn them into
# enormous obstacles when the boundary opens up. Replace them with living groves.
func _place_model(model_name: String, parent: Node3D, wx: float, wz: float, yaw_deg: float, scale_factor: float = 1.0, sink: float = 0.10, cast_shadows: bool = true, height_stretch: float = 1.0) -> Node3D:
	if _world_w == 40 and not cast_shadows and model_name.ends_with("_tree_3d"):
		return null
	return super._place_model(model_name, parent, wx, wz, yaw_deg, scale_factor, sink, cast_shadows, height_stretch)


func _populate_ground_cover() -> void:
	super._populate_ground_cover()
	if _world_w != 40:
		return
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = 2038
	var tufts: Array[Transform3D] = []
	var ferns: Array[Transform3D] = []
	var stones: Array[Transform3D] = []
	var underbrush: Array[Transform3D] = []
	var flowers: Array[Transform3D] = []
	var litter: Array[Transform3D] = []
	var roots: Array[Vector2] = []
	# Clusters on irregular grid corners keep the central axes free for travel.
	for i in 540:
		var x: float = rng.randi_range(1, 39) * 3.0
		var z: float = rng.randi_range(1, 19) * 3.0
		if x < 68.0 and z < 29.0:
			continue
		var near_bank: bool = distance_to_stream_edge(x, z) < 3.8
		if absf(x-16.5)<4.3 and z>35.0:
			continue
		if distance_to_stream_edge(x, z) < 0.82 or sample_height(x, z) < 0.08:
			continue
		var density: float = 0.59 + 0.21 * sin(0.24*x + 0.1*z) + 0.22 * cos(0.36*z - 0.23*x)
		if z > 29.0 and x > 68.0:
			density += 0.27
		if rng.randf() > density and not near_bank:
			continue
		var pt: Vector2 = Vector2(x,z)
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
		var tree: Node3D = _place_model(kind, _static_props_root, x, z, rng.randf_range(0,360), size, 0.17, true, rng.randf_range(1.21,1.61))
		_set_tree_wind(tree, 0.8, rng.randf_range(0, TAU))
		for j in 26:
			var q: Vector2 = pt + Vector2.from_angle(rng.randf_range(0, TAU)) * rng.randf_range(0.65, 2.4)
			if j < 2:
				_scatter(underbrush, q, rng, 0.54, 1.13)
			elif j < 6:
				_scatter(ferns, q, rng, 0.82, 1.55)
			elif j < 8:
				_scatter(stones, q, rng, 0.52, 1.17)
			else:
				_scatter(litter, q, rng, 0.55, 1.42, 0.017)
	for i in 25600:
		var pt: Vector2 = Vector2(rng.randf_range(-1,122),rng.randf_range(-1,62))
		if pt.x < 68.0 and pt.y < 29.0:
			continue
		var cover: float = 0.46 + 0.25 * cos(pt.x * 0.69 + sin(pt.y)) + 0.23 * sin(pt.y*1.14)
		if cover < rng.randf_range(0,0.6):
			continue
		_scatter(tufts,pt,rng,0.42,1.08)
		if i%72 == 0:
			_scatter(flowers,pt,rng,0.73,1.42)
		if i%61 == 0:
			_scatter(ferns,pt,rng,0.61,1.38)
		if i%96 == 0:
			_scatter(stones,pt,rng,0.24,0.78)
	# Evergreen saplings below the ridgeline. Short, irregular clumps of tall grasses.
	for i in 330:
		var p: Vector2 = Vector2(rng.randf_range(0,119),rng.randf_range(0,59))
		if p.x < 69 and p.y < 29:
			continue
		for j in 13:
			var q: Vector2 = p + Vector2.from_angle(rng.randf_range(0,TAU))*rng.randf_range(0,1.32)
			_scatter(tufts,q,rng,0.79,1.39)
			if j == 1 and i%3==0:
				_scatter(ferns,q,rng,0.95,1.78)
	# Shelter shapes are off-centre so even their interiors remain walkable.
	for place: Dictionary in _last_snapshot.world.places:
		if not place.has("sanctuary"):
			continue
		var base: Vector2 = grid_to_world_xz(place.x,place.y)
		for i in 16:
			var angle: float = rng.randf_range(-3.4,0.26)
			var p: Vector2 = base + Vector2.from_angle(angle) * rng.randf_range(1.22,2.12)
			if place.sanctuary.kind == "hollow" and p.x>67:
				_scatter(stones,p,rng,1.1,2.22,-0.15)
			else:
				_scatter(ferns,p,rng,1.16,1.79)
			if i%3==0:
				_scatter(underbrush,p,rng,1.06,1.54)
	for i in 185:
		var z: float = rng.randf_range(27.0,62.0)
		var side: float = 1.0 if i%2 else -1.0
		var x: float = stream_center_x(z) + side*(stream_half_width(z)+rng.randf_range(-0.28,0.73))
		_scatter(stones,Vector2(x,z),rng,0.39,1.09)
		_scatter(ferns,Vector2(x+0.79*side,z),rng,0.88,1.48)
	_add_ground_instances(_grass_tuft(rng),tufts,"WoodlandGrasses")
	_add_ground_instances(_bank_stone(),stones,"MossyOutcrops")
	_add_ground_instances(_botanical_mesh("wildflower_fern_cluster_3d",["fern_pinnae"]),ferns,"UnderstoryFerns")
	_add_ground_instances(_botanical_mesh("berry_bush_3d",["furrowed_bark","serrated_bramble_leaves"]),underbrush,"BrambleThickets")
	_add_ground_instances(_leaf_litter(),litter,"FallenLeaves")
	for xf in flowers:
		if xf.origin.x < 69 or xf.origin.z < 32:
			var flower: Node3D = _place_model("wildflower_fern_cluster_3d", _static_props_root,xf.origin.x,xf.origin.z,rad_to_deg(xf.basis.get_euler().y),xf.basis.x.length(),0.035)
			_wildflower_nodes.append({"node":flower,"base_scale":flower.scale})


func _scatter(items: Array[Transform3D], pt: Vector2, rng: RandomNumberGenerator, low: float, high: float, offset: float = -0.028) -> void:
	var h: float = sample_height(pt.x, pt.y)
	if h < WATER_LEVEL + 0.015:
		return
	var rot: Basis = Basis(Quaternion(Vector3.UP,_sample_normal(pt.x,pt.y))) * Basis(Vector3.UP, rng.randf_range(0,TAU))
	items.append(Transform3D(rot.scaled_local(Vector3.ONE*rng.randf_range(low, high)), Vector3(pt.x,h+offset,pt.y)))


func _classify_place_kind(p: Dictionary) -> String:
	# Avoid treating 柳树洼地 / 倒木树洞 as a solid tree at the rest point.
	return "" if p.has("sanctuary") else super._classify_place_kind(p)
