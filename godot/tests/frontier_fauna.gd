extends RefCounted

# A shared rig per species, with small independent articulations on each actor.
# All measurements are in metres. The GLBs face +Z, hind feet point rearward.
var body: Node3D
var size: float
var parts: Dictionary[String,Node3D] = {}
var last_wake: int = -1


func _init(forest: ForestWorld3D, parent: Node3D, species: String, scale_m: float, hide: ShaderMaterial) -> void:
	size = scale_m
	body = forest._lib.instantiate(species+"_3d")
	parent.add_child(body)
	body.scale = Vector3.ONE*size
	for item: Node3D in body.find_children("*","Node3D",true,false):
		parts[item.name] = item
		if item is MeshInstance3D:
			for index in item.mesh.get_surface_count():
				var mat: StandardMaterial3D = item.get_active_material(index) as StandardMaterial3D
				if mat == null:
					continue
				if mat.resource_name in ["Coat","Scales"]:
					item.set_surface_override_material(index,hide)
				else:
					mat.vertex_color_use_as_albedo = true
					mat.vertex_color_is_srgb = false
					# Keep one shared pelt material per model, including
					# the moonlit edge on the leopard's dark coat.
					if species=="leopard" and mat.resource_name=="Fur":
						mat.rim_enabled = true
						mat.rim = 0.48
						mat.rim_tint = 0.18


func swim(forest: ForestWorld3D, p: Vector2, heading: Vector2, phase: float, alarm: float, surge: float) -> void:
	var waterline: float = forest.stream_level()
	var y: float = waterline - size*(0.275 + 0.017*sin(phase) - 0.09*surge)
	body.position = Vector3(p.x,y,p.y)
	body.rotation.y = atan2(heading.x,heading.y)
	parts.Skull.rotation.x = -0.11 - alarm*0.15
	parts.Mandible.rotation.x = 0.026 + alarm*0.37*(1.0-surge)
	for j in 7:
		parts["Tail%d"%j].rotation.y = sin(phase - j*0.52)*(0.115+0.11*surge)
	for leg: String in ["FrontL","FrontR","BackL","BackR"]:
		var sign_lr: float = 1.0 if leg.ends_with("R") else -1.0
		parts[leg].rotation.y = sign_lr*(0.32 + sin(phase+sign_lr)*0.16)
	var pulse: int = floori(phase/1.9)
	if pulse != last_wake:
		if last_wake >= 0 and body.position.distance_squared_to(forest._cam_target)<1600:
			forest._on_water_contact(body.position+Vector3(heading.x,0,heading.y)*size*0.51,0.56)
		last_wake = pulse


static func ground(forest: ForestWorld3D, p: Vector2) -> float:
	# Feet follow the two actual mesh triangles, including sloping clearings.
	var step_m: float = preload("res://tests/frontier_range.gd").STEP_M
	var uv: Vector2 = (p/step_m).floor()*step_m
	var f: Vector2 = (p-uv)/step_m
	var h: float
	var east: float = forest.sample_height(uv.x+step_m,uv.y)
	var south: float = forest.sample_height(uv.x,uv.y+step_m)
	if f.x+f.y<1.0:
		h = forest.sample_height(uv.x,uv.y)*(1.0-f.x-f.y)+east*f.x+south*f.y
	else:
		h = forest.sample_height(uv.x+step_m,uv.y+step_m)*(f.x+f.y-1.0)+east*(1.0-f.y)+south*(1.0-f.x)
	return h


func forage(forest: ForestWorld3D, p: Vector2, heading: Vector2, phase: float, stride: float, alarm: float, surge: float) -> void:
	var h: float = ground(forest,p)
	var up: Vector3 = forest._sample_normal(p.x,p.y)
	var facing: Basis = Basis(Quaternion(Vector3.UP,up))*Basis(Vector3.UP,atan2(heading.x,heading.y))
	body.transform = Transform3D(facing.scaled_local(Vector3.ONE*size),Vector3(p.x,h+size*(0.013*absf(sin(phase))*stride-0.011),p.y))
	var root: float = 0.32 + 0.15*sin(phase*0.83)
	parts.Poll.rotation.x = lerpf(root,-0.21,alarm) + 0.24*surge
	parts.Poll.rotation.y = 0.18*sin(phase*0.41)*(1.0-alarm)
	parts.Brush.rotation.z = sin(phase*1.7)*0.48
	parts.EarL.rotation.z = -0.14 - 0.23*alarm + 0.08*sin(phase)
	parts.EarR.rotation.z = 0.14 + 0.23*alarm + 0.08*cos(phase)
	var i: int = 0
	for leg: String in ["FrontL","BackR","FrontR","BackL"]:
		parts[leg].rotation.x = sin(phase + PI*float(i>=2) + 0.45*(i%2))*stride*0.34
		i += 1
