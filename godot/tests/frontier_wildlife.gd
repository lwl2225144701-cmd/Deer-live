extends RefCounted

# A 3x3 neighbourhood follows each of the deer and camera. Scouting the forest
# cannot remove a danger beside the deer, nor activate a remote encounter.
const Refuges = preload("res://tests/frontier_refuges.gd")
const Hunter = preload("res://tests/frontier_hunter.gd")
const Animal = preload("res://tests/frontier_fauna.gd")
const RangeForest = preload("res://tests/frontier_range.gd")
const KINDS: Array[String] = ["crocodile","boar","pit","thorn","spores","bog","wolf","bear","leopard","tiger"]
const FRESH: Vector2i = Vector2i(-99999,99999)
const SIDE: float = RangeForest.SIDE
var tiger: Dictionary = {}
var refuges: Refuges
var hidden_in: Dictionary = {}
var forest: RangeForest
var sectors: Dictionary[Vector2i,Node3D] = {}
var active: Array[Dictionary] = []
var due: Dictionary[Vector2i,float] = {}
var clock: float = 0.0
var last_camera: Vector2i = FRESH
var last_body: Vector2i = FRESH
var pending: Array[Vector2i] = []
var impacts: int = 0
var warnings: int = 0
var energy: int = 90
var health: int = 100
var history: Array[Dictionary] = []
var _scales: ShaderMaterial = ShaderMaterial.new()
var _coat: ShaderMaterial = ShaderMaterial.new()
var _reeds: Mesh
var _twig: CylinderMesh
var _soil: SphereMesh


func _init(world: RangeForest) -> void:
	forest = world
	tiger = _territory()
	refuges = Refuges.new(world,site)
	_coat.shader = preload("res://tests/frontier_hide.gdshader")
	_scales.shader = _coat.shader
	_scales.set_shader_parameter("aquatic",true)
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


func _height(p: Vector2) -> float:
	return forest.sample_height(p.x,p.y)


func _clear(p: Vector2, trunks: Array, radius: float) -> bool:
	for group: Array in trunks:
		for xf: Transform3D in group:
			if Vector2(xf.origin.x,xf.origin.z).distance_squared_to(p) < radius*radius:
				return false
	return true


func _shore(p: Vector2, axis: Vector2) -> bool:
	# Three separate lanes. Check the nose and tail, not only the centre.
	for across in [-2.7,0.0,2.7]:
		for depth in [1.7,2.6,3.8,5.2]:
			if _height(p + axis*float(depth) + axis.orthogonal()*float(across)) > -0.49:
				return false
	return _height(p-axis*1.5) > 0.14


# Keep all patrols, the full lunge and the footprint of the animal on dry,
# walkable terrain. Candidate centres are inset >=8 m, so trees in other
# sectors cannot intrude. Never scan the whole world to find one individual.
func _clearing(p: Vector2, trunks: Array) -> bool:
	if forest._edge(p.x,p.y)<8.0 or _height(p)<1.1 or not _clear(p,trunks,6.1):
		return false
	for i in 16:
		var d: Vector2 = Vector2.from_angle(TAU*i/16.0)
		for r: float in [2.8,5.4]:
			var q: Vector2 = p+d*r
			if _height(q)<0.12 or forest._sample_normal(q.x,q.y).y<0.94:
				return false
	return true


func _territory() -> Dictionary:
	var rng: RandomNumberGenerator = forest._rng(Vector2i.ZERO,71)
	for i in 64:
		var key: Vector2i = Vector2i((Vector2.from_angle(rng.randf_range(0,TAU))*rng.randf_range(7,25)).round())
		var trunks: Array = forest._trees(key)
		for j in 10:
			var p: Vector2 = Vector2(key)*SIDE + Vector2(rng.randf_range(10,38),rng.randf_range(10,38))
			if _clearing(p,trunks):
				return {"key":key,"kind":"tiger","p":p,"axis":Vector2.from_angle(rng.randf_range(0,TAU))}
	push_error("No tiger clearing found for this frontier seed")
	return {}


func site(key: Vector2i) -> Dictionary:
	if not tiger.is_empty() and key==tiger.key:
		return tiger.duplicate()
	var rng: RandomNumberGenerator = forest._rng(key,41)
	var base: Vector2 = Vector2(key)*SIDE
	var trunks: Array = forest._trees(key)
	var resident: int = rng.randi_range(0,6)
	var choice: Dictionary = {}
	var clearing: Dictionary = {}
	var roll: int = forest._rng(key,72).randi_range(0,4)
	for i in 56:
		var p: Vector2 = base + Vector2(rng.randf_range(8,40),rng.randf_range(8,40))
		if forest._edge(p.x,p.y)<7:
			continue
		var h: float = _height(p)
		if h < -0.15:
			continue
		var normal: Vector3 = forest._sample_normal(p.x,p.y)
		var downhill: Vector2 = Vector2(normal.x,normal.z).normalized()
		if h < 0.11 and _shore(p,downhill) and _clear(p,trunks,2.2):
			return {"key":key,"kind":"crocodile","p":p,"axis":downhill}
		if not choice.is_empty() or h < 0.12 or normal.y < 0.974:
			continue
		var kind: String
		if h < 1.05:
			kind = "bog"
		elif resident < 2:
			if h > 11.0 or not _clear(p,trunks,4.3):
				continue
			kind = "boar"
			for j in 12:
				var q: Vector2 = p + Vector2.from_angle(TAU*j/12.0)*3.0
				if _height(q) < 0.12 or forest._sample_normal(q.x,q.y).y < 0.935:
					kind = ""
		elif resident == 2 and forest._woods.get_noise_2d(p.x,p.y)>0.01:
			kind = "spores"
		elif resident in [3,4]:
			kind = "pit" if resident==3 else "thorn"
		elif resident>=5 and roll<3 and clearing.is_empty() and _clearing(p,trunks):
			var species: String = ["wolf","bear","leopard"][roll]
			clearing = {"key":key,"kind":species,"p":p,"axis":Vector2.from_angle(TAU*roll/3.0+p.x)}
		if not kind.is_empty() and _clear(p,trunks,2.1):
			choice = {"key":key,"kind":kind,"p":p,"axis":Vector2.from_angle(rng.randf_range(0,TAU))}
	return clearing if choice.is_empty() else choice


func _materialize(key: Vector2i) -> void:
	var sector: Node3D = Node3D.new()
	forest.add_child(sector)
	sectors[key] = sector
	var spot: Dictionary = site(key)
	refuges.spawn(sector,key,spot)
	if spot.is_empty():
		return
	# The encounter can move, tilt or be culled without affecting the den.
	var zone: Node3D = Node3D.new()
	sector.add_child(zone)
	active.append(spot)
	spot.node = zone
	spot.actors = []
	spot.seed_phase = forest._rng(key,42).randf_range(0,TAU)
	spot.warning = -1.0
	spot.rush = -1.0
	spot.contact = false
	spot.offset = Vector2.ZERO
	var kind: String = spot.kind
	if Hunter.PROFILE.has(kind):
		var hunter: Hunter = Hunter.new(forest,zone,spot,_coat,clock)
		spot.actors.append(hunter)
		spot.hunter = hunter
	elif kind in ["boar","crocodile"]:
		if kind=="crocodile":
			_shore_plants(zone,spot)
		for j in 3:
			var species: String = "piglet" if j>0 and kind=="boar" else kind
			var scale_m: float = [1.02,0.47,0.41][j] if kind=="boar" else [1.1,0.86,0.95][j]
			spot.actors.append(Animal.new(forest,zone,species,scale_m,_scales if kind=="crocodile" else _coat))
	else:
		var p: Vector2 = spot.p
		zone.position = Vector3(p.x,_height(p),p.y)
		var up: Vector3 = forest._sample_normal(p.x,p.y)
		var mat: Basis = Basis(Quaternion(Vector3.UP,up))
		if kind == "pit":
			var soil: MeshInstance3D = forest._botany.put(zone,_soil,Vector3.UP*0.021)
			soil.basis = mat
			var lid: Node3D = Node3D.new()
			zone.add_child(lid)
			lid.basis = mat
			spot.lid = lid
			forest._botany.put(lid,forest._botany.study("litter"),Vector3.UP*0.052)
			for j in 9:
				var stick: MeshInstance3D = forest._botany.put(lid,_twig,Vector3(-0.53+j*0.13,0.119,0))
				stick.rotation = Vector3(1.56,sin(j*7.3)*0.24,0.0)
				stick.scale.y = 1.50-0.26*absf(j-4)/4.0
			lid.visible = not due.has(key)
		else:
			spot.risk = kind
			forest._add_risk(spot,zone.position)
			if kind == "spores":
				for j in 8:
					var offset: Vector3 = Vector3(cos(j*2.4),0,sin(j*2.4))*(0.1+j*0.058)
					var mushroom: MeshInstance3D = forest._botany.put(zone,forest._botany.study("spotted"),mat*(offset + Vector3.UP*0.172))
					mushroom.scale = Vector3.ONE*(1.0 + sin(j*3.16)*0.25 + float(j%3)*0.19)




# Small shoreline colonies break the silhouette between wet soil and open water.
# The same baked reed clump is instanced at each suitable shallow patch.
func _shore_plants(zone: Node3D, spot: Dictionary) -> void:
	if _reeds == null:
		var brush: RefCounted = forest._botany
		brush.vertex_count = 0
		brush.brush = SurfaceTool.new()
		brush.brush.begin(Mesh.PRIMITIVE_TRIANGLES)
		brush.brush.set_material(brush.paint)
		for i in 19:
			var angle: float = i*2.399
			var d: Vector3 = Vector3(cos(angle),0,sin(angle))
			var foot: Vector3 = d*(0.03+i*0.012)
			var stem: Vector3 = foot + Vector3.UP*(0.45+0.21*sin(i*4.0)) + d*0.10
			brush.twig(foot,stem,0.012,"81824d")
			if i%4==0:
				brush.twig(stem,stem + Vector3.UP*0.14,0.026,"785438")
			brush.dab(foot + d*0.095 + Vector3.UP*0.165,Vector3(0.031,0.254,0.009),"819150" if i%3 else "617343",Vector3(0.53,PI*0.5-angle,0))
		_reeds = brush.brush.commit()
	var axis: Vector2 = spot.axis
	var rng: RandomNumberGenerator = forest._rng(spot.key,46)
	for i in 24:
		var point: Vector2 = spot.p + axis.orthogonal()*rng.randf_range(2.6,6.8)*(1.0 if i%2 else -1.0)+axis*rng.randf_range(-0.64,1.6)
		var h: float = _height(point)
		if h < -0.44 or h > 0.3:
			continue
		var clump: MeshInstance3D = forest._botany.put(zone,_reeds,Vector3(point.x,h-0.067,point.y))
		clump.scale = Vector3.ONE*rng.randf_range(0.68,1.32)
		clump.rotation.y = rng.randf_range(0,TAU)
		clump.visibility_range_end = 38.0


func _sync(eye: Vector2, deer: Vector2, flush: bool) -> void:
	var camera: Vector2i = Vector2i((eye/SIDE).floor())
	var animal: Vector2i = Vector2i((deer/SIDE).floor())
	if camera != last_camera or animal != last_body:
		last_camera = camera
		last_body = animal
		var wanted: Array[Vector2i] = []
		for center: Vector2i in [animal,camera]:
			for y in range(-1,2):
				for x in range(-1,2):
					var k: Vector2i = center + Vector2i(x,y)
					if not wanted.has(k):
						wanted.append(k)
		for i in range(active.size()-1,-1,-1):
			if not wanted.has(active[i].key):
				active.remove_at(i)
		for k: Vector2i in sectors.keys():
			if not wanted.has(k):
				refuges.live.erase(k)
				sectors[k].free()
				sectors.erase(k)
		pending.clear()
		for k: Vector2i in wanted:
			if not sectors.has(k):
				pending.append(k)
		for k: Vector2i in [animal,camera]:
			if not sectors.has(k):
				pending.erase(k)
				_materialize(k)
	while not pending.is_empty():
		_materialize(pending.pop_front())
		if not flush:
			break


func _notice(spot: Dictionary, center: Vector2) -> void:
	warnings += 1
	spot.warning = clock
	var p: Vector3 = Vector3(center.x,_height(center)+0.24,center.y)
	forest._fawn._stimulus_world = p
	forest._fawn._stimulus_timer = 1.9
	forest._fawn._start_micro_pose("alert",1.35)
	if spot.kind == "crocodile":
		forest._audio.play_footstep("water",p,1.0)
		forest._on_water_contact(p,0.75)
	else:
		forest._audio.play_action_sfx("twig",p)


func _impact(spot: Dictionary, point: Vector2) -> void:
	var kind: String = spot.kind
	var cost: Vector2i = {"thorn":Vector2i(5,3),"spores":Vector2i(9,2),"bog":Vector2i(12,0),
		"wolf":Vector2i(14,6),"bear":Vector2i(18,9),"leopard":Vector2i(16,8),"tiger":Vector2i(22,12),
		"pit":Vector2i(11,3),"crocodile":Vector2i(16,8),"boar":Vector2i(12,5)}[kind]
	var animal: bool = not spot.actors.is_empty()
	# Preview-only observations. Never send a move, save, or a synthetic choice.
	impacts += 1
	due[spot.key] = clock + (30.0 if animal else 45.0)
	var lost: Vector2i = Vector2i(mini(energy,cost.x),mini(health-1,cost.y))
	energy -= lost.x
	health -= lost.y
	history.append({"time":clock,"kind":kind,"energyLoss":lost.x,"healthLoss":lost.y,"position":point})
	if history.size()>32:
		history.pop_front()
	forest._fawn._energy = energy
	forest._fawn._health = health
	var pos: Vector3 = forest._fawn.get_world_pos()
	var away: Vector3 = pos - Vector3(point.x,pos.y,point.y)
	var effect: String = "bog" if kind=="pit" else kind
	forest._fawn.react_to_injury("predator" if animal else effect,away)
	if kind=="crocodile":
		forest._on_water_contact(pos,1.0)
		forest._audio.play_footstep("water",pos,1.1)
	else:
		forest._botany.burst(forest._fx_root,pos + Vector3.UP*0.12,"bog" if animal else effect)
		forest._audio.play_action_sfx({"bog":"sink","thorn":"bramble","spores":"spores"}.get(effect,"twig"),pos)
	if kind=="pit":
		var lid: Node3D = spot.lid
		var collapse: Tween = lid.create_tween()
		collapse.tween_property(lid,"position:y",-0.26,0.21).set_trans(Tween.TRANS_QUAD).set_ease(Tween.EASE_IN)
	if kind=="thorn":
		var vine: MeshInstance3D = spot.briar
		var pulse: Tween = vine.create_tween()
		pulse.tween_property(vine,"scale:y",0.54,0.1)
		pulse.tween_property(vine,"scale:y",1.0,0.55).set_trans(Tween.TRANS_ELASTIC)
	print("Frontier contact ",history.back())


func _herd(spot: Dictionary, deer: Vector2, simulate: bool) -> void:
	var water: bool = spot.kind=="crocodile"
	var axis: Vector2 = spot.axis
	var side: Vector2 = axis.orthogonal()
	var p: Vector2 = spot.p
	var phase: float = clock*(0.54 if water else 0.39) + spot.seed_phase
	var primary: Vector2 = p + axis*(2.47+0.27*sin(phase)) if water else p+side*sin(phase)*0.92
	var delta: Vector2 = deer - primary
	var dist: float = delta.length()
	var winter: bool = water and forest._target_season=="winter"
	var close: bool = hidden_in.is_empty() and dist < (5.8 if water else 5.0) and not winter and not due.has(spot.key)
	if simulate and close and spot.warning < 0:
		_notice(spot,primary)
	if not close and spot.rush < 0:
		spot.warning = -1.0
	var alarm: float = smoothstep(0,0.55,clock-spot.warning) if spot.warning >= 0 else 0.0
	if simulate and close and spot.rush < 0 and clock - spot.warning > 1.25 and dist < (3.55 if water else 2.75):
		# Commit to a single point after the warning, with no homing or pursuit.
		var travel: Vector2 = delta.normalized()*clampf(dist-(1.0 if water else 0.67),0.0,1.85)
		if water:
			# Never carry the hips over the dry bank, even at full extension.
			if delta.normalized().dot(axis)>-0.64:
				travel = Vector2.ZERO
			else:
				travel += axis*maxf(0.0,0.79-(primary+travel-p).dot(axis))
		if not travel.is_zero_approx():
			spot.rush = clock
			spot.offset = travel
			spot.launch = primary
	var surge: float = 0.0
	if spot.rush >= 0.0:
		var elapsed: float = clock-spot.rush
		surge = smoothstep(0,0.48,elapsed)*(1.0-smoothstep(0.64,1.63,elapsed))
		primary = primary.lerp(spot.launch+spot.offset,surge)
		if simulate and elapsed>=0.44 and elapsed<0.72 and not due.has(spot.key):
			var reach: float = 1.42 if water else 0.99
			if hidden_in.is_empty() and not winter and primary.distance_to(deer) < reach and (deer-primary).normalized().dot(spot.offset.normalized())>0.6:
				_impact(spot,primary)
		if elapsed>=1.63:
			spot.rush = -1.0
			spot.warning = -1.0
			if not due.has(spot.key):
				due[spot.key] = clock+8.0
	var leader_face: Vector2 = spot.offset.normalized() if spot.rush >= 0 else delta.normalized()
	if minf(p.distance_to(deer),p.distance_to(Vector2(forest._cam_target.x,forest._cam_target.z)))>85.0:
		spot.node.hide()
		return
	spot.node.show()
	for i in 3:
		var actor: Animal = spot.actors[i]
		var offset: float = [0.0,-1.0,1.0][i]
		var point: Vector2 = primary
		var heading: Vector2
		var alert: float = alarm if i==0 else 0.0
		if water:
			if i:
				point = p+axis*(3.11+0.44*cos(phase+i*2.4))+side*offset*2.48
			heading = (-axis+side*(0.27*sin(phase+i*1.8))).normalized()
			if winter:
				point += axis*0.4
		else:
			if i:
				point = p-axis*(1.34+0.38*cos(phase+i)+0.42*alarm)+side*(offset*0.78+0.48*sin(phase+i))
			heading = (side*cos(phase+i)+axis*(0.52+0.33*sin(phase*2.0+i))).normalized()
		if i==0 and not leader_face.is_zero_approx():
			heading = heading.rotated(wrapf(leader_face.angle()-heading.angle(),-PI,PI)*maxf(alert,surge))
		if water:
			actor.swim(forest,point,heading,clock*1.8+i*2.4,alert,surge if not i else 0.0)
		else:
			actor.forage(forest,point,heading,clock*(5.3 if i else 3.6)+i,0.12+0.26*absf(cos(phase+i))+0.44*surge,alert,surge if not i else 0.0)


func _hunt(spot: Dictionary, deer: Vector2, dt: float) -> void:
	var hunter: Hunter = spot.hunter
	var event: int = hunter.advance(clock,dt,deer,forest._target_daylight=="night",due.has(spot.key),not hidden_in.is_empty())
	if event==Hunter.WARN:
		_notice(spot,hunter.point)
	elif event==Hunter.CONTACT:
		_impact(spot,hunter.point)
	elif event==Hunter.MISS:
		due[spot.key] = clock+8.0
	var eye: Vector2 = Vector2(forest._cam_target.x,forest._cam_target.z)
	spot.node.visible = hunter.point.distance_squared_to(eye)<6400.0
	if spot.node.visible:
		hunter.pose(forest,clock)


func advance(t: float, dt: float, flush: bool = false) -> void:
	var simulate: bool = t > clock and dt > 0.0
	var delta: float = t-clock if simulate and t-clock<=2.0 else 0.0
	if t < clock:
		due.clear()
	if t < clock or t-clock > 2.0:
		for spot: Dictionary in active:
			if spot.has("hunter"):
				spot.hunter.reset(t)
			spot.warning = -1.0
			spot.rush = -1.0
			spot.contact = false
	clock = t
	_scales.set_shader_parameter("level",forest.stream_level())
	var deer_pos: Vector3 = forest._fawn.get_world_pos()
	var deer: Vector2 = Vector2(deer_pos.x,deer_pos.z)
	_sync(Vector2(forest._cam_target.x,forest._cam_target.z),deer,flush)
	hidden_in = refuges.shelter_at(deer)
	for key: Vector2i in due.keys():
		if due[key]<=clock:
			due.erase(key)
	for spot: Dictionary in active:
		if spot.has("hunter"):
			_hunt(spot,deer,delta)
			continue
		if not spot.actors.is_empty():
			_herd(spot,deer,simulate)
			continue
		if spot.kind=="pit":
			if not due.has(spot.key):
				spot.lid.visible = true
				spot.lid.position.y = 0.0
		var d: float = deer.distance_to(spot.p)
		if d>1.6:
			spot.contact = false
		elif simulate and d<0.76 and not spot.contact:
			spot.contact = true
			if not due.has(spot.key):
				_impact(spot,spot.p)
