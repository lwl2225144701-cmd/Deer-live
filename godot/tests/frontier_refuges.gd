extends RefCounted

# Each patch has one fixed orientation. The open mouth faces local +Z.
# Site generation, cover checks, contact grid and meshes all use this frame.
const Forest = preload("res://tests/frontier_range.gd")
const Solids = preload("res://scripts/woodland_solids.gd")
const Animal = preload("res://tests/frontier_fauna.gd")
const Hunter = preload("res://tests/frontier_hunter.gd")
const KINDS: Array[String] = ["rock","roots","willow"]
const REST: float = 0.54
const CACHE_SIZE: int = 48
var world: Forest
var find_encounter: Callable
var cache: Dictionary[Vector2i,Dictionary] = {}
var live: Dictionary[Vector2i,Dictionary] = {}
var _roots: Mesh
var _litter: Mesh


func _init(forest: Forest, locate: Callable) -> void:
	world = forest
	find_encounter = locate
	world.draw_refuge_solids = _rasterize
	_litter = world._leaf_litter()


static func local(den: Dictionary, point: Vector2) -> Vector2:
	var v: Vector2 = point-den.p
	return Vector2(v.dot(den.face.orthogonal()),v.dot(den.face))


static func inside(den: Dictionary, point: Vector2) -> bool:
	if den.is_empty():
		return false
	var q: Vector2 = local(den,point)
	# No radial protection in front of, behind or beside a shelter.
	if den.kind=="rock":
		return absf(q.x)<=0.48 and q.y>=0.15 and q.y<=1.02
	if den.kind=="roots":
		return absf(q.x)<=0.58 and absf(q.y)<=0.94
	return absf(q.x)<=0.70 and q.y>=-0.58 and q.y<=0.87


func shelter_at(point: Vector2) -> Dictionary:
	var den: Dictionary = live.get(Vector2i((point/Forest.SIDE).floor()),{})
	return den if inside(den,point) else {}


func _fits(p: Vector2, face: Vector2, key: Vector2i, trunks: Array) -> bool:
	var within: Vector2 = p-Vector2(key)*Forest.SIDE
	if minf(within.x,within.y)<5.0 or maxf(within.x,within.y)>Forest.SIDE-5.0 or world._edge(p.x,p.y)<6.0:
		return false
	var h: float = world.sample_height(p.x,p.y)
	if h<0.46 or world._sample_normal(p.x,p.y).y<0.986:
		return false
	# A tree can miss the shelter itself yet block the approach. Include
	# the same scaled trunk and deer clearance as the local contact grid.
	var approach: Vector2 = p+face*3.3
	for species in trunks.size():
		for xf: Transform3D in trunks[species]:
			var tree: Vector2 = Vector2(xf.origin.x,xf.origin.z)
			if p.distance_squared_to(tree)<4.15*4.15:
				return false
			var pad: float = Forest.BARK[species]*xf.basis.x.length()+Solids.BODY_PAD+Solids.STEP
			if tree.distance_squared_to(Geometry2D.get_closest_point_to_segment(tree,p,approach))<pad*pad:
				return false
	# Check both feet of the structure, the approach and the rear exit.
	for side: float in [-2.0,0.0,2.0]:
		for depth: float in [-1.9,0.0,1.9,3.3]:
			var q: Vector2 = p+face*depth+face.orthogonal()*side
			var y: float = world.sample_height(q.x,q.y)
			if y<0.15 or absf(y-h)>0.52 or world._sample_normal(q.x,q.y).y<0.964:
				return false
	# Reuse the exact candidates from the 16 m ground-cover layer. Do not
	# let a berry bush grow inside the doorway when its patch streams in.
	var lo: Vector2i = Vector2i(((p-Vector2.ONE*4)/Forest.COVER_SIDE).floor())
	var hi: Vector2i = Vector2i(((p+Vector2.ONE*4)/Forest.COVER_SIDE).floor())
	for y in range(lo.y,hi.y+1):
		for x in range(lo.x,hi.x+1):
			var berry: Vector2 = world.berry_position(Vector2i(x,y))
			if berry.is_finite() and p.distance_squared_to(berry)<13.0:
				return false
	return true


func _choose(key: Vector2i, encounter: Dictionary) -> Dictionary:
	var rng: RandomNumberGenerator = world._rng(key,89)
	var home: Vector2 = Vector2(key)*Forest.SIDE
	var hunter: bool = Hunter.PROFILE.has(encounter.get("kind",""))
	# Favour playable hideouts at the margin of a territory, clear of
	# the patrol itself. Other refuges are scattered away from traps.
	if not hunter and rng.randf()>0.58:
		return {}
	var trunks: Array = world._trees(key)
	var angle: float = rng.randf_range(-PI,PI)
	for i in (56 if hunter else 28):
		var face: Vector2
		var p: Vector2
		var nearby: bool = hunter and i<14
		if nearby:
			var broadside: Vector2 = encounter.axis.orthogonal()
			face = broadside.rotated(PI*(i%2)+0.19*floorf((i+2)/4.0)*(1 if i%4<2 else -1))
			p = encounter.p-face*4.04
		elif hunter and i<42:
			# A sloping or crowded clearing can still have a usable second
			# line of cover. Stay clear of the long axis of the wolf patrol.
			face = Vector2.from_angle(angle+i*2.39996)
			var along: float = absf(face.dot(encounter.axis))
			var radius: float = 5.45+1.20*along if encounter.kind=="wolf" else 5.30+0.66*along
			p = encounter.p-face*radius
		else:
			face = Vector2.from_angle(angle+i*2.39996)
			p = home+Vector2(rng.randf_range(7,41),rng.randf_range(7,41))
			if not encounter.is_empty() and p.distance_squared_to(encounter.p)<100.0:
				continue
		if not _fits(p,face,key,trunks):
			continue
		var h: float = world.sample_height(p.x,p.y)
		var kind: String = "willow" if h<3.4 else ("rock" if h>7.6 else "roots")
		return {"key":key,"kind":kind,"p":p,"face":face,"nearby":nearby}
	return {}


func plan(key: Vector2i, encounter: Variant = null) -> Dictionary:
	if not cache.has(key):
		if cache.size()>=CACHE_SIZE:
			cache.erase(cache.keys()[0])
		cache[key] = _choose(key,find_encounter.call(key) if encounter==null else encounter)
	return cache[key]


func _rasterize(grid: Solids, key: Vector2i, proxy: Node3D) -> void:
	var den: Dictionary = plan(key)
	if den.is_empty():
		return
	var p: Vector2 = den.p
	var face: Vector2 = den.face
	proxy.transform = Transform3D(Basis(Vector3.UP,atan2(face.x,face.y)),Vector3(p.x,0,p.y))
	match den.kind:
		"rock":
			grid._box(proxy,Vector2(0,-1.38),Vector2(2.55,0.58))
			for side: float in [-1.0,1.0]:
				grid._box(proxy,Vector2(side*2.02,0.27),Vector2(0.84,1.43))
		"roots":
			for side: float in [-1.0,1.0]:
				grid._box(proxy,Vector2(side*1.99,0.0),Vector2(0.61,1.46))
		"willow":
			grid._box(proxy,Vector2(-0.33,-1.97),Vector2.ONE*0.78,true)
			for side: float in [-1.0,1.0]:
				grid._soft(p+side*face.orthogonal()*1.51,1.19,0.56)


# Bake a twisted hollow of overlapping oak roots once. The wood follows
# curved sections instead of intersecting flat logs or stretched billboards.
func _root_mesh() -> Mesh:
	if _roots!=null:
		return _roots
	var st: SurfaceTool = SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var oak: Mesh = world._botanical_mesh("oak_tree_3d",["furrowed_bark"])
	st.set_material(oak.surface_get_material(0))
	var steps: int = 24
	var edges: int = 12
	var offset: int = 0
	for layer in 9:
		var phase: float = layer*2.39
		var width: float = 0.35+0.095*sin(phase)
		for j in range(steps+1):
			var a: float = lerpf(-0.21,PI+0.21,float(j)/steps)
			var z: float = -1.14+layer*0.285+0.15*sin(a*3.0+phase)
			# Old roots grow out from the tree, taper, then fan apart in the soil.
			var flare: float = 1.0-smoothstep(0.0,0.56,sin(a))
			var x: float = (2.06+0.27*flare)*cos(a)+0.12*sin(phase+a*4)-0.43*sin(a)
			var y: float = 2.48*sin(a)-0.26*sin(2*a)+0.14*cos(phase)+0.12*sin(5*a+phase)
			var p: Vector3 = Vector3(x,y,z)
			var radius: float = width*(1.0-0.32*cos(a)+0.18*sin(a*5+phase)+0.21*flare)
			var outward: Vector3 = Vector3(cos(a),sin(a)*0.84,0).normalized()
			for k in range(edges+1):
				var b: float = TAU*k/edges
				var normal: Vector3 = outward*cos(b)+Vector3.BACK*sin(b)
				st.set_normal(normal)
				st.set_uv(Vector2(float(k)/edges,2.6*j/steps+phase))
				st.add_vertex(p+normal*radius*(1.0+0.073*sin(5.0*b+phase+a*3)))
				if j>0 and k>0:
					var v: int = offset+j*(edges+1)+k
					for id: int in [v-edges-2,v,v-1,v-edges-2,v-edges-1,v]:
						st.add_index(id)
		offset += (steps+1)*(edges+1)
	_roots = st.commit()
	return _roots


func _anchor(root: Node3D, x: float, z: float, sink: float) -> Vector3:
	var p: Vector3 = root.transform*Vector3(x,0,z)
	return Vector3(x,Animal.ground(world,Vector2(p.x,p.z))-root.position.y-sink,z)


func _dress(root: Node3D, den: Dictionary) -> void:
	var rng: RandomNumberGenerator = world._rng(den.key,90)
	var ferns: Array[Transform3D] = []
	var rocks: Array[Transform3D] = []
	var leaves: Array[Transform3D] = []
	var shrubs: Array[Transform3D] = []
	var willow: bool = den.kind=="willow"
	for i in 28:
		var side: float = -1 if i%2 else 1
		var x: float = side*rng.randf_range(1.48 if willow else 1.74,2.89)
		var z: float = rng.randf_range(-1.5,2.22)
		var yaw: Basis = Basis(Vector3.UP,rng.randf_range(-PI,PI))
		var size: float = rng.randf_range(0.72,1.47)
		ferns.append(Transform3D(yaw.scaled_local(Vector3.ONE*size),_anchor(root,x,z,0.057)))
		if i%3==0:
			rocks.append(Transform3D(yaw.scaled_local(Vector3(1.04,0.72,0.88)*size),_anchor(root,x,z,0.12)))
		if i<7 or willow and i<18:
			if willow:
				x = side*rng.randf_range(1.40,1.88)
			shrubs.append(Transform3D(yaw.scaled_local(Vector3.ONE*(size+0.21 if willow else size*0.68)),_anchor(root,x,z,0.10)))
	# Broken fern fringe leaves a gap at the mouth and partially screens the legs.
	for j in 9:
		var x: float = (-1 if j%2 else 1)*rng.randf_range(0.88,1.48)
		var z: float = rng.randf_range(0.91,1.93)
		var basis: Basis = Basis(Vector3.UP,rng.randf_range(-PI,PI))
		ferns.append(Transform3D(basis.scaled(Vector3.ONE*rng.randf_range(0.84,1.39)),_anchor(root,x,z,0.06)))
	if den.kind=="roots":
		for j in 25:
			var a: float = rng.randf_range(0.29,2.82)
			var p: Vector3 = Vector3(2.29*cos(a)-0.43*sin(a),2.71*sin(a)-0.26*sin(2*a),rng.randf_range(-1.12,1.31))
			var basis: Basis = Basis(Vector3.BACK,(a-PI*0.5)*0.78)*Basis(Vector3.UP,rng.randf_range(0,TAU))
			ferns.append(Transform3D(basis.scaled(Vector3.ONE*rng.randf_range(0.72,1.31)),p))
			if j%4==0:
				shrubs.append(Transform3D(basis.scaled(Vector3.ONE*0.66),p-Vector3.UP*0.15))
	for j in 64:
		var p: Vector3 = _anchor(root,rng.randf_range(-1.56,1.56),rng.randf_range(-1.4,2.25),-0.02)
		var angle: float = rng.randf_range(0.0,TAU)
		leaves.append(Transform3D(Basis(Vector3.UP,angle).scaled(Vector3.ONE*rng.randf_range(0.8,1.47)),p))
	world._batch(root,world._templates.fern,ferns)
	world._batch(root,world._templates.briar,shrubs)
	world._batch(root,world._templates.stone,rocks)
	world._batch(root,_litter,leaves)


func spawn(zone: Node3D, key: Vector2i, encounter: Dictionary) -> void:
	var den: Dictionary = plan(key,encounter)
	if den.is_empty():
		return
	live[key] = den
	var p: Vector2 = den.p
	var face: Vector2 = den.face
	var root: Node3D = Node3D.new()
	root.name = "Refuge"
	root.position = Vector3(p.x,Animal.ground(world,p),p.y)
	root.rotation.y = atan2(face.x,face.y)
	zone.add_child(root)
	var shelter: Node3D
	match den.kind:
		"rock":
			shelter = world._lib.instantiate("cave_arch_3d")
			shelter.scale = Vector3(1.14,0.91,1.0)
			shelter.position.y = -0.19
		"roots":
			var vault: MeshInstance3D = MeshInstance3D.new()
			vault.mesh = _root_mesh()
			shelter = vault
			var oak: Node3D = world._lib.instantiate("oak_tree_3d")
			oak.position = _anchor(root,-1.98,-0.32,0.34)
			oak.scale = Vector3(0.78,1.08,0.78)
			root.add_child(oak)
		"willow":
			shelter = world._lib.instantiate("willow_tree_3d")
			shelter.position = _anchor(root,-0.33,-1.97,0.24)
			shelter.scale = Vector3(1.07,0.83,1.11)
	root.add_child(shelter)
	for instance: GeometryInstance3D in root.find_children("*","GeometryInstance3D",true,false):
		instance.visibility_range_end = 65.0
	_dress(root,den)
