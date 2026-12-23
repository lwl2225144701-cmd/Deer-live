class_name FrontierRefugesLayer
extends RefCounted

# Core-authoritative streamed outer-forest natural refuges:
# - rock   ("苔岩洞"): cave_arch_3d with solid rear/side rock walls and open doorway
# - roots  ("盘根树洞"): procedural twisted oak-root vault + oak trunk, open front/back
# - willow ("垂柳密丛"): weeping willow canopy with soft bush wings
# Consumes snapshot.frontierView.nearbyRefuges and rasterizes physical walls into
# FrontierWorld3D's local 12m Solids clearance grid while keeping doorways walkable.

const FaunaRig = preload("res://scripts/frontier_fauna.gd")
const Solids = preload("res://scripts/woodland_solids.gd")

var forest: ForestWorld3D
var root: Node3D
var _entries: Dictionary[String, Dictionary] = {}
var _by_sector: Dictionary[Vector2i, Dictionary] = {}
var _roots_mesh: Mesh
var _litter_mesh: Mesh


func _init(world: ForestWorld3D, parent: Node3D) -> void:
	forest = world
	root = Node3D.new()
	root.name = "FrontierRefuges"
	parent.add_child(root)
	_litter_mesh = world._leaf_litter()


func clear() -> void:
	for entry: Dictionary in _entries.values():
		var node: Node3D = entry.get("node", null)
		if is_instance_valid(node):
			node.queue_free()
	_entries.clear()
	_by_sector.clear()


func active_count() -> int:
	return _entries.size()


func sync_snapshot(snapshot: Dictionary) -> bool:
	var fv_raw: Variant = snapshot.get("frontierView", null)
	if not (fv_raw is Dictionary) or not bool((fv_raw as Dictionary).get("enabled", false)):
		var had_any: bool = not _entries.is_empty()
		if had_any:
			clear()
		return had_any

	var fv: Dictionary = fv_raw
	var list_raw: Variant = fv.get("nearbyRefuges", [])
	var list: Array = list_raw if list_raw is Array else []
	var seen: Dictionary = {}
	var changed: bool = false

	for item_raw in list:
		if not (item_raw is Dictionary):
			continue
		var item: Dictionary = item_raw
		var id: String = str(item.get("id", ""))
		if id.is_empty():
			continue
		seen[id] = true
		if not _entries.has(id):
			_spawn_refuge(item)
			changed = true

	for id: String in _entries.keys():
		if not seen.has(id):
			var entry: Dictionary = _entries[id]
			var skey: Vector2i = entry.get("sector", Vector2i.ZERO)
			if _by_sector.has(skey) and str(_by_sector[skey].get("id", "")) == id:
				_by_sector.erase(skey)
			var node: Node3D = entry.get("node", null)
			if is_instance_valid(node):
				node.queue_free()
			_entries.erase(id)
			changed = true

	return changed


func rasterize(grid: Solids, sector_key: Vector2i, proxy: Node3D) -> void:
	var den: Dictionary = _by_sector.get(sector_key, {})
	if den.is_empty():
		return
	var p: Vector2 = den.p
	var face: Vector2 = den.face
	proxy.transform = Transform3D(Basis(Vector3.UP, atan2(face.x, face.y)), Vector3(p.x, 0.0, p.y))
	match str(den.kind):
		"rock":
			grid._box(proxy, Vector2(0.0, -1.38), Vector2(2.55, 0.58))
			for side: float in [-1.0, 1.0]:
				grid._box(proxy, Vector2(side * 2.02, 0.27), Vector2(0.84, 1.43))
		"roots":
			for side: float in [-1.0, 1.0]:
				grid._box(proxy, Vector2(side * 1.99, 0.0), Vector2(0.61, 1.46))
		"willow":
			grid._box(proxy, Vector2(-0.33, -1.97), Vector2.ONE * 0.78, true)
			for side: float in [-1.0, 1.0]:
				grid._soft(p + side * face.orthogonal() * 1.51, 1.19, 0.56)


func _root_mesh() -> Mesh:
	if _roots_mesh != null:
		return _roots_mesh
	var st: SurfaceTool = SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var oak: Mesh = forest._botanical_mesh("oak_tree_3d", ["furrowed_bark"])
	if oak != null and oak.get_surface_count() > 0:
		st.set_material(oak.surface_get_material(0))
	var steps: int = 24
	var edges: int = 12
	var offset: int = 0
	for layer in 9:
		var phase: float = layer * 2.39
		var width: float = 0.35 + 0.095 * sin(phase)
		for j in range(steps + 1):
			var a: float = lerpf(-0.21, PI + 0.21, float(j) / steps)
			var z: float = -1.14 + layer * 0.285 + 0.15 * sin(a * 3.0 + phase)
			var flare: float = 1.0 - smoothstep(0.0, 0.56, sin(a))
			var x: float = (2.06 + 0.27 * flare) * cos(a) + 0.12 * sin(phase + a * 4.0) - 0.43 * sin(a)
			var y: float = 2.48 * sin(a) - 0.26 * sin(2.0 * a) + 0.14 * cos(phase) + 0.12 * sin(5.0 * a + phase)
			var pt: Vector3 = Vector3(x, y, z)
			var radius: float = width * (1.0 - 0.32 * cos(a) + 0.18 * sin(a * 5.0 + phase) + 0.21 * flare)
			var outward: Vector3 = Vector3(cos(a), sin(a) * 0.84, 0.0).normalized()
			for k in range(edges + 1):
				var b: float = TAU * k / edges
				var normal: Vector3 = outward * cos(b) + Vector3.BACK * sin(b)
				st.set_normal(normal)
				st.set_uv(Vector2(float(k) / edges, 2.6 * j / steps + phase))
				st.add_vertex(pt + normal * radius * (1.0 + 0.073 * sin(5.0 * b + phase + a * 3.0)))
				if j > 0 and k > 0:
					var v: int = offset + j * (edges + 1) + k
					for idx: int in [v - edges - 2, v, v - 1, v - edges - 2, v - edges - 1, v]:
						st.add_index(idx)
		offset += (steps + 1) * (edges + 1)
	_roots_mesh = st.commit()
	return _roots_mesh


func _anchor(holder: Node3D, x: float, z: float, sink: float) -> Vector3:
	var pt: Vector3 = holder.transform * Vector3(x, 0.0, z)
	return Vector3(x, FaunaRig.ground(forest, Vector2(pt.x, pt.z)) - holder.position.y - sink, z)


func _dress(holder: Node3D, kind: String, seed_val: int) -> void:
	if not forest.has_method("_batch") or forest._templates.is_empty():
		return
	var rng: RandomNumberGenerator = RandomNumberGenerator.new()
	rng.seed = seed_val
	var ferns: Array[Transform3D] = []
	var rocks: Array[Transform3D] = []
	var leaves: Array[Transform3D] = []
	var shrubs: Array[Transform3D] = []
	var is_willow: bool = (kind == "willow")
	for i in 24:
		var side: float = -1.0 if i % 2 else 1.0
		var x: float = side * rng.randf_range(1.48 if is_willow else 1.74, 2.89)
		var z: float = rng.randf_range(-1.5, 2.22)
		var yaw: Basis = Basis(Vector3.UP, rng.randf_range(-PI, PI))
		var size: float = rng.randf_range(0.72, 1.47)
		ferns.append(Transform3D(yaw.scaled_local(Vector3.ONE * size), _anchor(holder, x, z, 0.057)))
		if i % 3 == 0:
			rocks.append(Transform3D(yaw.scaled_local(Vector3(1.04, 0.72, 0.88) * size), _anchor(holder, x, z, 0.12)))
		if i < 7 or (is_willow and i < 16):
			if is_willow:
				x = side * rng.randf_range(1.40, 1.88)
			shrubs.append(Transform3D(yaw.scaled_local(Vector3.ONE * (size + 0.21 if is_willow else size * 0.68)), _anchor(holder, x, z, 0.10)))
	for j in 8:
		var x: float = (-1.0 if j % 2 else 1.0) * rng.randf_range(0.88, 1.48)
		var z: float = rng.randf_range(0.91, 1.93)
		var basis: Basis = Basis(Vector3.UP, rng.randf_range(-PI, PI))
		ferns.append(Transform3D(basis.scaled(Vector3.ONE * rng.randf_range(0.84, 1.39)), _anchor(holder, x, z, 0.06)))
	if kind == "roots":
		for j in 20:
			var a: float = rng.randf_range(0.29, 2.82)
			var pt: Vector3 = Vector3(2.29 * cos(a) - 0.43 * sin(a), 2.71 * sin(a) - 0.26 * sin(2.0 * a), rng.randf_range(-1.12, 1.31))
			var basis: Basis = Basis(Vector3.BACK, (a - PI * 0.5) * 0.78) * Basis(Vector3.UP, rng.randf_range(0.0, TAU))
			ferns.append(Transform3D(basis.scaled(Vector3.ONE * rng.randf_range(0.72, 1.31)), pt))
			if j % 4 == 0:
				shrubs.append(Transform3D(basis.scaled(Vector3.ONE * 0.66), pt - Vector3.UP * 0.15))
	for j in 48:
		var pt: Vector3 = _anchor(holder, rng.randf_range(-1.56, 1.56), rng.randf_range(-1.4, 2.25), -0.02)
		var angle: float = rng.randf_range(0.0, TAU)
		leaves.append(Transform3D(Basis(Vector3.UP, angle).scaled(Vector3.ONE * rng.randf_range(0.8, 1.47)), pt))
	forest._batch(holder, forest._templates.get("fern"), ferns)
	forest._batch(holder, forest._templates.get("briar"), shrubs)
	forest._batch(holder, forest._templates.get("stone"), rocks)
	forest._batch(holder, _litter_mesh, leaves)


func _spawn_refuge(item: Dictionary) -> void:
	var id: String = str(item.get("id", ""))
	var kind: String = str(item.get("kind", "roots"))
	var gx: float = float(item.get("x", 0))
	var gy: float = float(item.get("y", 0))
	var p: Vector2 = forest.grid_to_world_xz(gx, gy)
	var fx: float = float(item.get("faceX", 0.0))
	var fy: float = float(item.get("faceY", 1.0))
	var face: Vector2 = Vector2(fx, fy)
	if face.length_squared() < 0.001:
		face = Vector2(0.0, 1.0)
	else:
		face = face.normalized()
	var skey: Vector2i = Vector2i(int(floor(p.x / 48.0)), int(floor(p.y / 48.0)))

	var holder: Node3D = Node3D.new()
	holder.name = id.validate_node_name()
	holder.position = Vector3(p.x, FaunaRig.ground(forest, p), p.y)
	holder.rotation.y = atan2(face.x, face.y)
	root.add_child(holder)

	var shelter: Node3D = null
	match kind:
		"rock":
			shelter = forest._lib.instantiate("cave_arch_3d")
			if shelter != null:
				shelter.scale = Vector3(1.14, 0.91, 1.0)
				shelter.position.y = -0.19
		"roots":
			var vault: MeshInstance3D = MeshInstance3D.new()
			vault.mesh = _root_mesh()
			shelter = vault
			var oak: Node3D = forest._lib.instantiate("oak_tree_3d")
			if oak != null:
				oak.position = _anchor(holder, -1.98, -0.32, 0.34)
				oak.scale = Vector3(0.78, 1.08, 0.78)
				holder.add_child(oak)
		"willow":
			shelter = forest._lib.instantiate("willow_tree_3d")
			if shelter != null:
				shelter.position = _anchor(holder, -0.33, -1.97, 0.24)
				shelter.scale = Vector3(1.07, 0.83, 1.11)
	if shelter != null:
		holder.add_child(shelter)
	for instance: GeometryInstance3D in holder.find_children("*", "GeometryInstance3D", true, false):
		instance.visibility_range_end = 65.0
	_dress(holder, kind, absi(id.hash()) ^ 90)

	var entry: Dictionary = {
		"id": id,
		"kind": kind,
		"sector": skey,
		"p": p,
		"face": face,
		"node": holder,
	}
	_entries[id] = entry
	_by_sector[skey] = entry
