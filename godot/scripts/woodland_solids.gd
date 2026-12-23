extends RefCounted

# Local, metre-scale body clearance only. No access to food, threats or agent policy.
const STEP: float = 0.20
const HALF: Vector2 = Vector2(0.5, 0.5)
var grid: AStarGrid2D = AStarGrid2D.new()
var doors: Dictionary = {}
var tile: float
var revision: int = 0
# 0.62 m turning envelope, plus 0.14 m for a half-cell diagonal and a small gait allowance.
const BODY_PAD: float = 0.81
var cover: Dictionary = {}

func rebuild(size: Vector2i, metres: float, props: Node3D, places: Dictionary, forest: Node, river: Dictionary) -> void:
	revision += 1
	tile = metres
	doors.clear()
	cover.clear()
	grid.clear()
	grid.region = Rect2i(Vector2i(-20,-20), Vector2i(Vector2(size)*tile/STEP) + Vector2i(41,41))
	grid.cell_size = Vector2.ONE * STEP
	grid.diagonal_mode = AStarGrid2D.DIAGONAL_MODE_ONLY_IF_NO_OBSTACLES
	grid.update()
	if not river.is_empty():
		_channel(forest, river)
	# Only the ridge and adjoining slopes can approach the climb limit.
	var ridge: Vector2 = forest.grid_to_world_xz(17.2, 2.0) if forest._layout.is_empty() else (forest._cave_cell + HALF)*tile
	var hill: Rect2i = Rect2i(_id(ridge)-Vector2i(35,35),Vector2i(71,71)).intersection(grid.region)
	for x in range(hill.position.x,hill.end.x):
		for z in range(hill.position.y,hill.end.y):
			if forest._sample_normal(x*STEP,z*STEP).y < 0.76:
				grid.set_point_solid(Vector2i(x,z))
	for node: Node3D in props.get_children():
		if node is MultiMeshInstance3D and node.has_meta("cover_kind"):
			_ground_cover(node, node.get_meta("cover_kind"))
		elif node.has_meta("bridge_rails"):
			for side: float in [-1.0,1.0]:
				_box(node, Vector2(side*0.76,0), Vector2(0.065,2.06), false, 0.32)
		elif node.has_meta("solid_radius"):
			var radius: float = float(node.get_meta("solid_radius"))
			_box(node, Vector2.ZERO, Vector2(radius,radius), true)
	for entry: Dictionary in places.values():
		var node: Node3D = entry.node
		if entry.kind == "food":
			_soft((Vector2(entry.cell)+HALF)*tile, 0.85, 0.48 if entry.get("risk","") == "bog" else 0.78)
		match entry.kind:
			"cottage":
				# Wall and steps use the actual local XZ extents of Granite and Split_Wood.
				_box(node, Vector2(0,-0.545), Vector2(2.29,1.735))
				_box(node, Vector2(0,1.77), Vector2(1.03,0.77))
				var porch: Vector3 = node.transform * Vector3(0,0,3.38)
				doors[entry.cell] = Vector2(porch.x,porch.z)
			"shelter":
				# Open cave mouth, two stone piers and a solid back.
				_box(node, Vector2(0,-1.28), Vector2(2.45,0.44))
				for side: float in [-1.0,1.0]:
					_box(node, Vector2(side * 2.0,0.18), Vector2(0.53,1.32))
			"tree","stump":
				_box(node, Vector2.ZERO, Vector2.ONE * (1.1 if entry.kind == "tree" else 0.67), true)

func _box(node: Node3D, offset: Vector2, extent: Vector2, round_base: bool = false, margin: float = BODY_PAD) -> void:
	var scale: Vector2 = Vector2(node.scale.x,node.scale.z)
	var angle: float = node.rotation.y
	var center: Vector2 = Vector2(node.position.x,node.position.z) + (offset*scale).rotated(-angle)
	# Body clearance includes turning the head, and half a raster cell at corners.
	var pad: float = margin
	var radius: int = ceili(((extent*scale).length() + pad) / STEP)
	var rect: Rect2i = Rect2i(_id(center)-Vector2i(radius,radius),Vector2i.ONE*(2*radius+1)).intersection(grid.region)
	for x in range(rect.position.x,rect.end.x):
		for z in range(rect.position.y,rect.end.y):
			var d: Vector2 = (Vector2(x,z)*STEP-center).rotated(angle).abs()
			var outside: float = d.length()-extent.x*scale.x if round_base else (d-extent*scale).max(Vector2.ZERO).length()
			if outside <= pad:
				grid.set_point_solid(Vector2i(x,z))

func _channel(forest: Node, river: Dictionary) -> void:
	# The entire watercourse, including the margins beyond the board, is
	# closed except for the real deck and a shallow gravel ford.
	var bridge: Vector2 = Vector2(forest._bridge_pos.x,forest._bridge_pos.z)
	var ford_z: float = (float(river.ford)+0.5)*tile
	doors[Vector2i(river.x,river.bridge)] = bridge
	doors[Vector2i(river.x,river.ford)] = Vector2(forest.stream_center_x(ford_z),ford_z)
	for z in range(grid.region.position.y,grid.region.end.y):
		var wz: float = z*STEP
		var center: float = forest.stream_center_x(wz)
		var bank: float = forest.stream_half_width(wz)*0.72
		for x in range(floori((center-bank)/STEP),ceili((center+bank)/STEP)+1):
			var key: Vector2i = Vector2i(x,z)
			if not grid.is_in_boundsv(key) or absf(wz-ford_z)<0.75:
				continue
			var local: Vector2 = (Vector2(x*STEP,wz)-bridge).rotated(forest._bridge_yaw)
			if absf(local.x)<0.63 and absf(local.y)<3.85:
				continue
			if absf(x*STEP-center)<0.65 or forest.sample_height(x*STEP,wz)<-0.54:
				grid.set_point_solid(key)

func _soft(point: Vector2, radius: float, speed: float) -> void:
	var span: int = ceili(radius/STEP)
	for x in range(-span,span+1):
		for z in range(-span,span+1):
			var id: Vector2i = _id(point)+Vector2i(x,z)
			if point.distance_to(Vector2(id)*STEP) <= radius:
				cover[id] = minf(cover.get(id,1.0),speed)

func speed_at(point: Vector2) -> float:
	return cover.get(_id(point),1.0)

func _ground_cover(batch: MultiMeshInstance3D, kind: String) -> void:
	var mm: MultiMesh = batch.multimesh
	for index in mm.instance_count:
		var t: Transform3D = batch.transform * mm.get_instance_transform(index)
		var a: Vector2 = Vector2(t.origin.x,t.origin.z)
		if kind == "BrambleThickets":
			_soft(a,0.58,0.68)
			continue
		var b: Vector2 = a
		var radius: float = t.basis.x.length()*0.56
		if kind == "WeatheredOak":
			b += Vector2(t.basis.y.x,t.basis.y.z)*5.6
			radius = 0.39
		elif radius < 0.48:
			continue
		var pad: float = radius+BODY_PAD
		var lo: Vector2i = _id(a.min(b)-Vector2.ONE*pad)
		var hi: Vector2i = _id(a.max(b)+Vector2.ONE*pad)
		for x in range(lo.x,hi.x+1):
			for z in range(lo.y,hi.y+1):
				var key: Vector2i = Vector2i(x,z)
				var point: Vector2 = Vector2(key)*STEP
				var nearest: Vector2 = a if a==b else Geometry2D.get_closest_point_to_segment(point,a,b)
				if grid.is_in_boundsv(key) and point.distance_to(nearest) <= pad:
					grid.set_point_solid(key)

func _id(p: Vector2) -> Vector2i:
	return Vector2i((p/STEP).round())

func blocked(p: Vector2) -> bool:
	var key: Vector2i = _id(p)
	return not grid.is_in_boundsv(key) or grid.is_point_solid(key)

func landing(cell: Vector2) -> Vector2:
	var p: Vector2 = doors.get(Vector2i(cell), (cell+HALF)*tile)
	if not blocked(p):
		return p/tile-HALF
	# A neighbouring logical cell can overlap a wall. Find the closest usable ground.
	var best: float = INF
	var result: Vector2 = p
	for x in range(-24,25):
		for z in range(-24,25):
			var q: Vector2 = Vector2(_id(p)+Vector2i(x,z))*STEP
			if q.distance_squared_to(p) < best and not blocked(q):
				best = q.distance_squared_to(p)
				result = q
	return result/tile-HALF

func _clear(a: Vector2, b: Vector2) -> bool:
	# Traverse every raster cell touched by the segment. A fixed sample interval
	# can miss a sliver of a blocked corner, especially after a grid round trip.
	var cell: Vector2i = _id(a)
	var end: Vector2i = _id(b)
	var delta: Vector2 = b-a
	var inc: Vector2i = Vector2i(delta.sign())
	var edge: Vector2 = (Vector2(cell)+Vector2(inc)*0.5)*STEP-a
	var tx: float = edge.x/delta.x if inc.x else INF
	var ty: float = edge.y/delta.y if inc.y else INF
	while true:
		if not grid.is_in_boundsv(cell) or grid.is_point_solid(cell):
			return false
		if cell == end:
			return true
		if cell.x != end.x and cell.y != end.y and absf(tx-ty)<0.00001:
			if grid.is_point_solid(cell+Vector2i(inc.x,0)) or grid.is_point_solid(cell+Vector2i(0,inc.y)):
				return false
		if cell.y == end.y or (cell.x != end.x and tx < ty):
			cell.x += inc.x
			tx += STEP/absf(delta.x)
		else:
			cell.y += inc.y
			ty += STEP/absf(delta.y)
	return false

func path(start: Vector2, goal: Vector2) -> Array[Vector2]:
	var a: Vector2 = (start+HALF)*tile
	var b: Vector2 = (goal+HALF)*tile
	var route: Array[Vector2] = []
	if _clear(a,b):
		route.append(goal)
		return route
	var start_id: Vector2i = _id(a)
	var end_id: Vector2i = _id(b)
	if not grid.is_in_boundsv(start_id) or not grid.is_in_boundsv(end_id):
		return route
	var points: PackedVector2Array = grid.get_point_path(start_id, end_id)
	if points.is_empty():
		return route
	points.append(b)
	var i: int = 0
	while i < points.size():
		var j: int = points.size()-1
		while j > i and not _clear(a,points[j]):
			j -= 1
		if not _clear(a,points[j]):
			return []
		a = points[j]
		route.append(a/tile-HALF)
		i = j+1
	return route
