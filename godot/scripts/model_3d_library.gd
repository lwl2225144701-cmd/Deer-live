class_name Model3DLibrary
extends RefCounted

# Runtime loader for DeerLive's 14 .glb 3D models and 5 1K PBR terrain textures.
# Uses Godot 4's GLTFDocument + Image.load_from_file directly so assets work
# immediately on first launch with zero pre-imported .import files required.

var _templates: Dictionary = {} # model_name -> Node3D
var _textures: Dictionary = {}  # tex_name -> ImageTexture
var _models_dir: String = ""
var _textures_dir: String = ""


func setup() -> void:
	var project_dir := ProjectSettings.globalize_path("res://")
	_models_dir = project_dir.path_join("assets/world3d/models").simplify_path()
	_textures_dir = project_dir.path_join("assets/world3d/textures").simplify_path()


func load_terrain_texture(base_name: String) -> ImageTexture:
	if _textures.has(base_name):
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


func _polish_imported_materials(root: Node, model_name: String) -> void:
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
						var dup := mat.duplicate() as StandardMaterial3D
						if is_foliage:
							dup.cull_mode = BaseMaterial3D.CULL_DISABLED
							if dup.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA:
								dup.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
								dup.alpha_scissor_threshold = 0.42
							dup.roughness = maxf(dup.roughness, 0.72)
						mi.set_surface_override_material(s, dup)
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
