class_name Model3DLibrary
extends RefCounted

# Runtime loader for DeerLive's 15 .glb 3D models and 5 1K PBR terrain textures.
# Uses Godot 4's GLTFDocument + Image.load_from_file directly so assets work
# immediately on first launch with zero pre-imported .import files required.

var foliage_materials: Array[ShaderMaterial] = []
var weather_materials: Array[ShaderMaterial] = []
var _templates: Dictionary = {} # model_name -> Node3D
var _textures: Dictionary = {}  # tex_name -> ImageTexture
var _models_dir: String = ""
var _textures_dir: String = ""


func setup() -> void:
	var project_dir := ProjectSettings.globalize_path("res://")
	_models_dir = project_dir.path_join("assets/world3d/models").simplify_path()
	_textures_dir = project_dir.path_join("assets/world3d/textures").simplify_path()


func load_terrain_texture(base_name: String) -> Texture2D:
	if _textures.has(base_name):
		return _textures[base_name]
	var res_path := "res://assets/world3d/textures/%s_albedo.jpg" % base_name
	if ResourceLoader.exists(res_path):
		var loaded: Resource = ResourceLoader.load(res_path)
		if loaded is Texture2D:
			_textures[base_name] = _with_mipmaps(loaded as Texture2D)
			return _textures[base_name]
	var fs_path := _textures_dir.path_join("%s_albedo.jpg" % base_name)
	if not FileAccess.file_exists(fs_path):
		push_warning("Model3DLibrary: missing terrain texture %s" % fs_path)
		return null
	var img := Image.new()
	if img.load(fs_path) != OK:
		return null
	img.generate_mipmaps()
	var tex := ImageTexture.create_from_image(img)
	_textures[base_name] = tex
	return tex


func _with_mipmaps(texture: Texture2D) -> Texture2D:
	# Runtime GLBs and textures initially imported as 2D can lack a mip chain.
	var image := texture.get_image()
	if image == null or image.has_mipmaps():
		return texture
	if image.is_compressed() and image.decompress() != OK:
		return texture
	if image.detect_alpha() != Image.ALPHA_NONE:
		image.fix_alpha_edges()
	if image.generate_mipmaps() != OK:
		return texture
	return ImageTexture.create_from_image(image)


func instantiate(model_name: String) -> Node3D:
	if not _templates.has(model_name):
		var loaded := _load_glb(model_name)
		if loaded == null:
			return null
		_templates[model_name] = loaded
	var tpl: Node3D = _templates[model_name]
	if tpl == null:
		return null
	return tpl.duplicate() as Node3D


func dispose() -> void:
	for tpl in _templates.values():
		if is_instance_valid(tpl):
			(tpl as Node).free()
	foliage_materials.clear()
	weather_materials.clear()
	_templates.clear()
	_textures.clear()


func _load_glb(model_name: String) -> Node3D:
	var fs_path := _models_dir.path_join("%s.glb" % model_name)
	if not FileAccess.file_exists(fs_path):
		push_warning("Model3DLibrary: missing glb %s" % fs_path)
		return null
	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	var err := doc.append_from_file(fs_path, state)
	if err != OK:
		push_warning("Model3DLibrary: failed to parse %s (err=%d)" % [fs_path, err])
		return null
	var scene := doc.generate_scene(state)
	if not (scene is Node3D):
		if scene != null:
			scene.free()
		return null
	_polish_imported_materials(scene as Node3D, model_name)
	return scene as Node3D


func weather_surface(base: StandardMaterial3D, sheltered: bool = false) -> ShaderMaterial:
	var mat := ShaderMaterial.new()
	mat.resource_name = base.resource_name
	mat.shader = preload("res://shaders/weathered_surface.gdshader")
	mat.set_shader_parameter("albedo_map", base.albedo_texture)
	mat.set_shader_parameter("tint", base.albedo_color)
	mat.set_shader_parameter("dry_roughness", base.roughness)
	mat.set_shader_parameter("shelter", 0.79 if sheltered else 0.0)
	weather_materials.append(mat)
	return mat


func _polish_imported_materials(root: Node, model_name: String) -> void:
	# Replace the template surface, otherwise the original unmipped image remains
	# resident alongside its override. Materials shared by GLB primitives stay shared.
	var mipmaps: Dictionary = {}
	var surfaces: Dictionary = {}
	var is_foliage := model_name.contains("tree") or model_name.contains("bush") or model_name.contains("fern")
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is MeshInstance3D:
			var mi := n as MeshInstance3D
			mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_ON
			if mi.mesh != null:
				for s in range(mi.mesh.get_surface_count()):
					var mat := mi.get_active_material(s)
					if mat is StandardMaterial3D:
						if surfaces.has(mat):
							mi.mesh.surface_set_material(s, surfaces[mat])
							continue
						var dup := mat.duplicate() as StandardMaterial3D
						if dup.albedo_texture != null:
							if not mipmaps.has(mat.albedo_texture):
								mipmaps[mat.albedo_texture] = _with_mipmaps(mat.albedo_texture)
							dup.albedo_texture = mipmaps[mat.albedo_texture]
							dup.texture_filter = BaseMaterial3D.TEXTURE_FILTER_LINEAR_WITH_MIPMAPS_ANISOTROPIC
						if is_foliage and dup.transparency != BaseMaterial3D.TRANSPARENCY_DISABLED:
							var leaves := ShaderMaterial.new()
							leaves.shader = preload("res://shaders/canopy_3d.gdshader")
							leaves.resource_name = dup.resource_name
							leaves.set_shader_parameter("leaf_texture", dup.albedo_texture)
							leaves.set_shader_parameter("tint", dup.albedo_color)
							if model_name.contains("pine"):
								leaves.set_shader_parameter("flexibility", 0.055)
								leaves.set_shader_parameter("autumn_tint", 0.08)
							elif model_name.contains("willow"):
								leaves.set_shader_parameter("flexibility", 0.235)
								leaves.set_shader_parameter("leaf_drop", 0.96)
							elif model_name.contains("oak"):
								leaves.set_shader_parameter("flexibility", 0.125)
								leaves.set_shader_parameter("leaf_drop", 0.91)
							elif model_name.contains("bush"):
								leaves.set_shader_parameter("leaf_drop", 0.52)
							foliage_materials.append(leaves)
							surfaces[mat] = leaves
							mi.mesh.surface_set_material(s, leaves)
							continue
						# Only outdoor wood, moss and masonry. Keep glass, light sources,
						# cave interiors, interactive berries and animal materials intact.
						if dup.resource_name.to_lower() in ["mossy_cedar_shakes", "cedar_shakes",
								"weathered_timber", "split_wood", "granite", "living_moss", "trim_oak",
								"pine_bark", "furrowed_bark", "root_moss"]:
							var under_eaves := model_name == "cottage_3d" and not dup.resource_name.ends_with("Shakes")
							surfaces[mat] = weather_surface(dup, under_eaves)
						else:
							surfaces[mat] = dup
						mi.mesh.surface_set_material(s, surfaces[mat])
		for child in n.get_children():
			stack.append(child)


static func find_materials_matching(root: Node, keyword: String) -> Array[StandardMaterial3D]:
	var result: Array[StandardMaterial3D] = []
	var lower_kw := keyword.to_lower()
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is MeshInstance3D:
			var mi := n as MeshInstance3D
			if mi.mesh != null:
				for s in range(mi.mesh.get_surface_count()):
					var mat := mi.get_active_material(s)
					if mat is StandardMaterial3D:
						var mname := mat.resource_name.to_lower()
						if mname.contains(lower_kw):
							var dup := mat.duplicate() as StandardMaterial3D
							mi.set_surface_override_material(s, dup)
							result.append(dup)
		for child in n.get_children():
			stack.append(child)
	return result


static func find_meshes_matching_material(root: Node, keyword: String) -> Array[MeshInstance3D]:
	var result: Array[MeshInstance3D] = []
	var lower_kw := keyword.to_lower()
	var stack: Array[Node] = [root]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n is MeshInstance3D:
			var mi := n as MeshInstance3D
			if mi.mesh != null:
				for s in range(mi.mesh.get_surface_count()):
					var mat := mi.get_active_material(s)
					if mat != null and mat.resource_name.to_lower().contains(lower_kw):
						result.append(mi)
						break
		for child in n.get_children():
			stack.append(child)
	return result
