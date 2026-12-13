extends RefCounted

# Share the open-wing painting with the 2D client. Both wings hinge at
# the thorax; UVs follow the slightly angled body in the source image.
const PAINTING := "res://assets/world3d/textures/meadow_butterfly.webp"

static func wing_mesh() -> ArrayMesh:
	var tex := Image.load_from_file(ProjectSettings.globalize_path(PAINTING))
	tex.fix_alpha_edges()
	tex.generate_mipmaps()
	var mat := StandardMaterial3D.new()
	mat.albedo_texture = ImageTexture.create_from_image(tex)
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
	mat.alpha_scissor_threshold = 0.38
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mat.roughness = 0.84
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	st.set_material(mat)
	# Two shallow, curved lobes with a lower hindwing.
	for j in range(6):
		for i in range(4):
			for corner in [Vector2.ZERO, Vector2.RIGHT, Vector2.ONE, Vector2.ZERO, Vector2.ONE, Vector2.DOWN]:
				var u: float = (i + corner.x) / 4.0
				var v: float = (j + corner.y) / 6.0
				var span := u + (1.0 - u) * maxf(0.0, 0.34 - v)
				st.set_uv(Vector2(0.53 - 0.065 * v + 0.30 * span, 0.35 + 0.38 * v))
				st.add_vertex(Vector3(0.103 * span, 0.016 * span * sin(v * TAU), 0.14 * (0.52 - v)))
	st.generate_normals()
	return st.commit()


static func body_mesh() -> ArrayMesh:
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var mat := StandardMaterial3D.new()
	mat.albedo_color = Color("513c25")
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	st.set_material(mat)
	for side in [-1.0, 1.0]:
		for j in range(6):
			for pt in [Vector2.ZERO, Vector2.RIGHT, Vector2.ONE, Vector2.ZERO, Vector2.ONE, Vector2.DOWN]:
				var t: float = (j + pt.y) / 6.0
				st.add_vertex(Vector3(side * (0.003 + 0.023 * t * t + 0.0016 * pt.x), 0.018 * t, 0.028 + 0.036 * t))
	st.generate_normals()
	var thorax := SphereMesh.new()
	thorax.radial_segments = 8
	thorax.rings = 5
	st.append_from(thorax, 0, Transform3D(Basis.from_scale(Vector3(0.012, 0.006, 0.084)), Vector3.ZERO))
	return st.commit()
