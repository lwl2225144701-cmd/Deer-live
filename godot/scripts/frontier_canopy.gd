class_name FrontierCanopy
extends MultiMeshInstance3D

# Only an obstructing tree needs an independent opacity. Its short-lived
# replacement shares the same mesh and transform. Physical trunks never move.
var _views: Dictionary[int, MeshInstance3D] = {}
var _bounds: Array[AABB] = []
var _poses: Array[Transform3D] = []


func register_trunks(poses: Array, offset: Transform3D) -> void:
	var box: AABB = multimesh.mesh.get_aabb()
	for i in multimesh.instance_count:
		var xf: Transform3D = poses[i] * offset
		_poses.append(xf)
		_bounds.append(xf * box)


func _restore(i: int) -> void:
	multimesh.set_instance_transform(i, _poses[i])
	_views[i].free()
	_views.erase(i)


func reset_view() -> void:
	for i: int in _views.keys():
		_restore(i)


func follow(eye: Vector3, focus: Vector3, dt: float) -> void:
	for i in _bounds.size():
		var box: AABB = _bounds[i]
		var crown: AABB = box
		crown.position.y += box.size.y * 0.30
		crown.size.y *= 0.70
		var trunk: AABB = AABB(box.get_center() - Vector3(0.45, box.size.y * 0.5, 0.45), Vector3(0.9, box.size.y, 0.9))
		var pad: float = 0.6 if _views.has(i) else 0.38
		var blocked: bool = crown.grow(1.35).has_point(eye) or crown.grow(pad).intersects_segment(eye, focus) != null or trunk.grow(pad).intersects_segment(eye, focus) != null
		if blocked and not _views.has(i):
			var view: MeshInstance3D = MeshInstance3D.new()
			view.mesh = multimesh.mesh
			view.transform = _poses[i]
			add_child(view)
			_views[i] = view
			var hidden: Transform3D = _poses[i]
			hidden.basis = hidden.basis.scaled(Vector3.ONE * 0.0001)
			multimesh.set_instance_transform(i, hidden)
		if not _views.has(i):
			continue
		var tree: MeshInstance3D = _views[i]
		var alpha: float = lerpf(tree.transparency, 0.86 if blocked else 0.0, 1.0 - exp(-11.0 * dt))
		if not blocked and alpha < 0.004:
			_restore(i)
		else:
			tree.transparency = alpha
			tree.set_instance_shader_parameter("sightline_fade", alpha / 0.86)
