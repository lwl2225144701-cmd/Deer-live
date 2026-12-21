# Isolated capture study. Uses the real actors with synthetic hit/miss snapshots.
# godot --path godot --script res://tests/lynx_capture_preview.gd -- --out=/tmp/lynx
extends SceneTree

const DT: float = 1.0 / 60.0
var forest: ForestWorld3D
var frames: int = 0
var directory: String = ""
var failed: bool = false


func _initialize() -> void:
	call_deferred("_run")


func advance() -> void:
	forest._fawn._process(DT)
	forest._process(DT)


func _shot(detail: bool) -> void:
	var cat: Node3D = forest._lynx
	var camera: Camera3D = forest._camera
	var center: Vector3 = cat.global_transform * Vector3(0, 0.65, 1.62)
	var offset: Vector3 = cat.global_basis * Vector3(-4.72, 1.29, 0.58)
	if detail:
		center = cat.body_root.global_transform * Vector3(0, 0.55, 0.425)
		offset = cat.global_basis * Vector3(-2.16, 0.39, 0.12)
	camera.fov = 26.0 if detail else 35.0
	camera.global_position = center + offset
	camera.look_at(center)
	forest._cam_attrs.dof_blur_far_enabled = true
	forest._cam_attrs.dof_blur_far_distance = offset.length() + 0.68
	forest._cam_attrs.dof_blur_far_transition = 3.5
	forest._cam_attrs.dof_blur_amount = 0.045
	forest._fawn._bubble.visible = false
	if not directory.is_empty():
		await process_frame
		await RenderingServer.frame_post_draw
		var jpg: Image = root.get_texture().get_image()
		if jpg.save_jpg(directory.path_join("frame%03d.jpg" % frames), 0.96) != OK:
			failed = true
	frames += 1


func _take(hit: bool, detail: bool) -> void:
	var w: Dictionary = {"tick":0, "width":22, "height":9,
		"agent":{"x":9, "y":3 if hit else 2, "energy":80, "health":100},
		"places":[], "predators":[{"x":10,"y":3,"mode":"stalk","lastSeen":{"x":9,"y":3}}]}
	var state: Dictionary = {"world":w,"environmentView":{"season":"spring","weather":"clear","daylight":"day"}}
	if forest._lynx != null:
		forest._lynx.last_tick = -1
	forest.apply_snapshot(state)
	for i in 90:
		advance()
	for i in 110:
		if i == 15:
			w.predators[0].mode = "pounce" if hit else "miss"
			state.predatorPulse = {"seq":1,"tick":0,"predator":{"healthLoss":14,"energyLoss":10}}
			if not hit:
				# Misses are normally recorded on a life step.
				state.erase("predatorPulse")
				w.tick = 1
				state.events = [{"tick":1,"action":{"type":"move"},"effects":{"predatorMiss":{"x":9,"y":3}}}]
			forest.apply_snapshot(state)
		advance()
		await _shot(detail)
		if failed:
			return
	if not forest._lynx.strike_impacted or forest._lynx.strike_hit != hit:
		push_error("Capture preview missed the expected outcome")
		failed = true


func _run() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			directory = arg.trim_prefix("--out=")
	if not directory.is_empty() and DirAccess.make_dir_recursive_absolute(directory) != OK:
		quit(1)
		return
	forest = ForestWorld3D.new()
	root.add_child(forest)
	forest.setup(ThemeDB.fallback_font)
	forest.set_audio_active(false)
	forest.set_process(false)
	forest._fawn.set_process(false)
	await _take(true, false)
	await _take(true, true)
	await _take(false, false)
	print("Lynx capture preview frames ", frames)
	forest.queue_free()
	for i in 4:
		await process_frame
	quit(1 if failed or frames != 330 else 0)
