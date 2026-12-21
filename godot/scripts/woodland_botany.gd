extends RefCounted

# Small botanical studies baked once per variant. All lobes share one vertex-colour surface.
var meshes: Dictionary = {}
var paint: StandardMaterial3D = StandardMaterial3D.new()
var mud: StandardMaterial3D = StandardMaterial3D.new()
var haze: StandardMaterial3D = StandardMaterial3D.new()
var mist_card: QuadMesh = QuadMesh.new()
var brush: SurfaceTool
var vertex_count: int = 0
var unit: SphereMesh = SphereMesh.new()

func _init() -> void:
	mud.vertex_color_use_as_albedo = true
	mud.vertex_color_is_srgb = true
	mud.roughness = 0.26
	var wash: GradientTexture2D = GradientTexture2D.new()
	wash.fill = GradientTexture2D.FILL_RADIAL
	wash.fill_from = Vector2(0.5,0.5)
	wash.fill_to = Vector2(1.0,0.5)
	wash.gradient = Gradient.new()
	wash.gradient.colors = PackedColorArray([Color(1,1,1,0.48), Color(1,1,1,0)])
	haze.albedo_texture = wash
	haze.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	haze.billboard_mode = BaseMaterial3D.BILLBOARD_PARTICLES
	haze.vertex_color_use_as_albedo = true
	haze.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	paint.vertex_color_use_as_albedo = true
	paint.vertex_color_is_srgb = true
	paint.roughness = 0.82
	unit.radial_segments = 7
	unit.rings = 4
	unit.radius = 1.0
	unit.height = 2.0

func dab(p: Vector3, radius: Vector3, tint: String, rot: Vector3 = Vector3.ZERO) -> void:
	var b: Basis = Basis.from_euler(rot).scaled_local(radius)
	var arrays: Array = unit.get_mesh_arrays()
	var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	var normals: PackedVector3Array = arrays[Mesh.ARRAY_NORMAL]
	var n: Basis = b.inverse().transposed()
	var color: Color = Color(tint)
	var start: int = vertex_count
	vertex_count += vertices.size()
	for i in vertices.size():
		brush.set_color(color)
		brush.set_normal((n * normals[i]).normalized())
		brush.add_vertex(p + b * vertices[i])
	for index: int in arrays[Mesh.ARRAY_INDEX]:
		brush.add_index(start + index)

func twig(a: Vector3, b: Vector3, width: float, tint: String) -> void:
	var dir: Vector3 = b - a
	dab((a+b)*0.5, Vector3(width, dir.length()*0.62, width), tint, Quaternion(Vector3.UP, dir.normalized()).get_euler())

func study(key: String) -> Mesh:
	if meshes.has(key):
		return meshes[key]
	vertex_count = 0
	brush = SurfaceTool.new()
	brush.begin(Mesh.PRIMITIVE_TRIANGLES)
	brush.set_material(paint)
	match key:
		"cap", "spotted":
			dab(Vector3(0,-0.067,0),Vector3(0.031,0.107,0.032),"e6d5ae")
			dab(Vector3.ZERO,Vector3(0.119,0.034,0.11),"e5ceb1")
			dab(Vector3.UP*0.033,Vector3(0.125,0.071,0.116),"786080" if key=="spotted" else "bc693c")
			for i in 6:
				var a: float = i * 2.4
				dab(Vector3(cos(a)*0.071,0.09,sin(a)*0.065),Vector3(0.013,0.006,0.012),"bfced3" if key=="spotted" else "eec290")
		"strawberry":
			for i in 3:
				var p: Vector3 = Vector3(i*0.048-0.05,sin(i*4.0)*0.02,cos(i*4.0)*0.045)
				dab(p,Vector3(0.044,0.059,0.042),"cd3721" if i!=1 else "ec5833")
				dab(p+Vector3.UP*0.055,Vector3(0.046,0.011,0.046),"73843d")
				for j in 5:
					dab(p+Vector3(0.043*cos(j*2.4),sin(j*4.0)*0.012,0.043*sin(j*2.4)),Vector3.ONE*0.004,"f4d392")
		"rosette", "litter":
			dab(Vector3.ZERO,Vector3(0.72,0.088,0.56),"5c6237")
			for i in 36:
				var a: float = i*2.4
				var d: Vector3 = Vector3(cos(a),0,sin(a))
				var r: float = 0.12 + (i%8)*0.073
				var leaf: bool = key=="rosette"
				dab(d*r+Vector3.UP*(0.07+0.095*float(leaf)+0.025*sin(i)),Vector3(0.153,0.018,0.081),["526932","769040","466138"][i%3] if leaf else ["775232","948044","584428"][i%3],Vector3(0,-a,0.28+sin(a)*0.32))
				if leaf and i%5==0:
					var c: Vector3 = d*r+Vector3.UP*0.24
					for j in 5:
						dab(c+Vector3(cos(j*1.257),0,sin(j*1.257))*0.031,Vector3(0.025,0.009,0.025),"fff2d5")
					dab(c+Vector3.UP*0.008,Vector3.ONE*0.021,"e8ad39")
		"bog", "thorn", "spores":
			for i in 10:
				var a: float = i*2.4
				var d: Vector3 = Vector3(cos(a),0,sin(a))
				var p: Vector3 = d*(0.71+0.18*sin(a*4.0))
				dab(p-Vector3.UP*0.035,Vector3(0.16,0.081+0.027*cos(i),0.11),"434448" if i%2 else "58534c",Vector3(0.23*sin(a),a,0.34*cos(a)))
				if key=="thorn":
					for j in 4:
						var v: Vector3 = p+Vector3.UP*0.136*j+d*0.09*sin(j*3.0+a)
						var b: Vector3 = p+Vector3.UP*0.136*(j+1)+d*0.09*sin((j+1)*3.0+a)
						twig(v,b,0.031,"392b25")
						twig(v.lerp(b,0.6),v+d*0.15+Vector3.UP*0.19,0.016,"946e50")
						if j == i%3:
							twig(v, p.rotated(Vector3.UP,0.61)+Vector3.UP*0.27,0.023,"503425")
				elif key=="spores" and i%2==0:
					# Tiny non-harvestable spotted buttons around the damp fissure.
					dab(p+Vector3.UP*0.112, Vector3(0.09,0.054,0.082),"7e6587")
					dab(p+Vector3.UP*0.163, Vector3(0.023,0.009,0.019),"d7c6bf")
				elif key=="bog":
					twig(p,p+d*0.20+Vector3.UP*(0.11+0.17*sin(a)),0.032,"543e28")
					for j in 4:
						var shoot: Vector3 = p + d*0.064*j
						twig(shoot,shoot+d*0.08+Vector3.UP*(0.15+0.1*cos(a+j)),0.012,"77753e")
		"bud", "calyx", "shoot":
			for i in 12:
				var a: float = i*2.4
				var p: Vector3 = Vector3(cos(a)*0.51,0.105,sin(a)*0.46)
				if key=="calyx": p.y += 0.29+sin(i)*0.075
				dab(p,Vector3(0.041,0.091 if key=="shoot" else 0.031,0.039),"a9b85a" if key=="shoot" else ("b5a793" if key=="bud" else "dfc68e"))
	meshes[key] = brush.commit()
	return meshes[key]

func put(parent: Node3D, mesh: Mesh, pos: Vector3) -> MeshInstance3D:
	var part: MeshInstance3D = MeshInstance3D.new()
	part.mesh = mesh
	parent.add_child(part)
	part.position = pos
	return part

func burst(parent: Node3D, pos: Vector3, kind: String) -> void:
	var fx: CPUParticles3D = CPUParticles3D.new()
	fx.one_shot = true
	fx.amount = 2 if kind=="pluck" else 18
	fx.lifetime = 0.55 if kind=="pluck" else 0.86
	fx.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	fx.explosiveness = 0.98
	fx.direction = Vector3.UP
	fx.spread = 48.0
	fx.initial_velocity_min = 0.55
	fx.initial_velocity_max = 1.4
	fx.gravity = Vector3.DOWN*5.6
	fx.scale_amount_min = 0.009
	fx.scale_amount_max = 0.025 if kind=="pluck" else 0.048
	fx.mesh = unit
	fx.color = Color("bfdada" if kind=="pluck" else ("c4afc5" if kind=="spores" else "694933"))
	fx.material_override = paint
	if kind == "spores":
		fx.lifetime = 1.8
		fx.mesh = mist_card
		fx.material_override = haze
		fx.initial_velocity_min = 0.38
		fx.initial_velocity_max = 0.96
		fx.gravity = Vector3(0.09, -0.15, 0)
		fx.scale_amount_min = 0.43
		fx.scale_amount_max = 0.95
		fx.color_ramp = Gradient.new()
		fx.color_ramp.colors = PackedColorArray([Color(1,1,1,0.56), Color(1,1,1,0)])
	elif kind == "thorn":
		fx.color = Color("a28a4b")
		fx.scale_amount_max = 0.058
		fx.initial_velocity_max = 2.8
	elif kind == "bog":
		fx.spread = 64.0
		fx.initial_velocity_max = 2.3
	parent.add_child(fx)
	fx.global_position = pos
	fx.finished.connect(fx.queue_free)
	fx.restart()
