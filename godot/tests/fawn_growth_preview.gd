extends SceneTree

# Standalone review scene. No controller, inference, saves or ticks.
const STAGES: Array[String] = ["fawn", "yearling", "stag"]
var failed: bool = false


func _initialize() -> void:
	call_deferred("_run")


func _check(ok: bool, description: String) -> void:
	if not ok:
		push_error(description)
		failed = true


func _studio() -> void:
	var env: Environment = Environment.new()
	env.background_mode = Environment.BG_COLOR
	env.background_color = Color("e1d3c4")
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = Color("fff7f1")
	env.ambient_light_energy = 0.39
	env.ssao_enabled = true
	var studio: WorldEnvironment = WorldEnvironment.new()
	studio.environment = env
	root.add_child(studio)
	var ground: MeshInstance3D = MeshInstance3D.new()
	var plane: PlaneMesh = PlaneMesh.new()
	plane.size = Vector2(100.0, 100.0)
	ground.mesh = plane
	var paint: StandardMaterial3D = StandardMaterial3D.new()
	paint.albedo_color = Color("bcafa6")
	paint.roughness = 1.0
	ground.material_override = paint
	root.add_child(ground)
	for i in 2:
		var sun: DirectionalLight3D = DirectionalLight3D.new()
		sun.rotation_degrees = Vector3(-53, 39, 0) if i == 0 else Vector3(-28, -140, 0)
		sun.light_color = Color("fff2df") if i == 0 else Color("fff7e7")
		sun.light_energy = 1.10 if i == 0 else 0.65
		sun.shadow_enabled = i == 0
		sun.light_angular_distance = 3.0
		sun.directional_shadow_max_distance = 18
		root.add_child(sun)
	var camera: Camera3D = Camera3D.new()
	camera.keep_aspect = Camera3D.KEEP_WIDTH
	camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	camera.size = 6.77
	camera.position = Vector3(0, 1.70, 9)
	root.add_child(camera)
	camera.look_at(Vector3(0, 1.05, 0))
	root.msaa_3d = Viewport.MSAA_4X


# Optional in-place animation takes for artists opening the GLBs outside Godot.
func _sample(skeleton: Skeleton3D) -> Dictionary:
	var sample: Dictionary = {}
	for i in skeleton.get_bone_count():
		var pos: Vector3 = skeleton.get_bone_pose_position(i)
		var rot: Quaternion = skeleton.get_bone_pose_rotation(i)
		var scale_vec: Vector3 = skeleton.get_bone_pose_scale(i)
		sample[skeleton.get_bone_name(i)] = [[pos.x, pos.y, pos.z], [rot.x, rot.y, rot.z, rot.w], [scale_vec.x, scale_vec.y, scale_vec.z]]
	return sample


# Check the portable GLB take separately from the runtime procedural pose.
func _check_clip(library: Model3DLibrary, stage: String) -> void:
	var model: Node3D = library.instantiate(FawnActor3D.GROWTH_MODELS[stage])
	if model == null:
		_check(false, "Cannot open " + stage)
		return
	root.add_child(model)
	var player: AnimationPlayer = model.find_child("AnimationPlayer", true, false) as AnimationPlayer
	var rig: Skeleton3D = model.find_child("Skeleton3D", true, false) as Skeleton3D
	var clip: String = "AntlerJab" if stage == "yearling" else "AntlerSweep"
	if player == null or rig == null or not player.has_animation(clip):
		_check(false, "Missing " + clip)
	else:
		player.play(clip)
		player.advance(0.68 if stage == "yearling" else 0.87)
		var head: Transform3D = rig.get_bone_global_pose(rig.find_bone("Head"))
		_check(head.basis.y.z > 0.85, "Invalid head movement in " + clip)
	model.free()


func _run() -> void:
	var clips: String = ""
	var takes: Dictionary = {"yearling": [], "stag": []}
	var out: String = ""
	var movie: bool = false
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
		if arg.begins_with("--clips="):
			clips = arg.trim_prefix("--clips=")
		movie = movie or arg == "--movie"
	if not out.is_empty():
		DirAccess.make_dir_recursive_absolute(out)
		_studio()
	var library: Model3DLibrary = Model3DLibrary.new()
	library.setup()
	# During a rebuild the GLBs are intentionally static until we export the samples.
	if clips.is_empty():
		_check_clip(library, "yearling")
		_check_clip(library, "stag")
	var actors: Array[FawnActor3D] = []
	for i in 3:
		var actor: FawnActor3D = FawnActor3D.new()
		root.add_child(actor)
		actor.setup(library, ThemeDB.fallback_font, null, actor)
		actor.set_process(false)
		actor._set_growth_stage(STAGES[i])
		actor.position = Vector3([-2.53, -0.65, 1.43][i], 0, 0)
		actor.rotation.y = 0.91
		actor._bubble.hide()
		_check(actor.growth_stage == STAGES[i] and actor._bones.size() == 23, "Wrong rig")
		var antlers: Array = Model3DLibrary.find_meshes_matching_material(actor._visual, "Antler")
		_check(antlers.is_empty() == (i == 0), "Wrong antler presence")
		actors.append(actor)
	for frame in 87:
		for i in 3:
			var deer: FawnActor3D = actors[i]
			if frame == 18:
				deer.preview_action("defend")
				_check((deer._preview_pose == "defend") == (i > 0), "Wrong action")
			deer._anim_t += 1.0 / 30.0
			deer._update_preview_and_pose_timers(1.0 / 30.0)
			deer._update_skeleton(1.0 / 30.0, deer._resolve_active_pose())
			if i > 0 and not clips.is_empty() and frame >= 17 and frame <= (58 if i == 1 else 68):
				takes[STAGES[i]].append(_sample(deer._skel))
			var head: Transform3D = deer._skel.get_bone_global_pose(deer._bones.Head)
			_check(head.is_finite(), "Non-finite pose")
			if i > 0 and frame == (35 if i == 1 else 40):
				_check(head.basis.y.z > 0.85, "Antlers must point forward on contact")
			if frame == 86 and i > 0:
				_check(deer._preview_pose.is_empty(), "Actor failed to recover")
		if not out.is_empty() and (movie or frame in [12, 38]):
			await process_frame
			await RenderingServer.frame_post_draw
			var path: String = out.path_join("frame%03d.jpg" % frame)
			_check(root.get_texture().get_image().save_jpg(path, 0.98) == OK, "Cannot write " + path)
	if not clips.is_empty() and not failed:
		var file: FileAccess = FileAccess.open(clips, FileAccess.WRITE)
		if file != null:
			file.store_string(JSON.stringify(takes, "", false, true))
			file.close()
		else:
			_check(false, "Cannot write " + clips)
	actors[2]._set_growth_stage("fawn")
	_check(actors[2].growth_stage == "fawn", "Failed to restore juvenile")
	for actor in actors:
		actor.queue_free()
	await process_frame
	library.dispose()
	print("Fawn growth preview ", "FAILED" if failed else "OK")
	quit(1 if failed else 0)
