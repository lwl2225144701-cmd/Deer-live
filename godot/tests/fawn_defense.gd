extends SceneTree

var failed: bool = false

func _initialize() -> void:
	call_deferred("_run")


func check(condition: bool, message: String) -> void:
	if not condition:
		push_error(message)
		failed = true


func scene_snapshot(stage: String, tick: int, defended: bool) -> Dictionary:
	var cat: Dictionary = {"x":11, "y":3, "mode":"retreat" if defended else "stalk", "hunger":70}
	if not defended:
		cat.lastSeen = {"x":10, "y":3, "tick":tick}
	var event: Dictionary = {"tick":tick, "action":{"type":"defend"}, "effects":{"defense":{"stage":stage, "x":11, "y":3}}}
	return {
		"world":{"tick":tick,"width":22,"height":9,"agent":{"x":10,"y":3,"energy":80,"health":100},"places":[],"predators":[cat]},
		"growthStage":stage, "events":[event] if defended else [],
		"perception":{"lynx":{"seen":true,"close":true,"poised":not defended,"dx":1,"dy":0}},
		"environmentView":{"season":"spring","weather":"clear","daylight":"day"},
	}


func _run() -> void:
	var out: String = ""
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--out="):
			out = arg.trim_prefix("--out=")
	if not out.is_empty():
		DirAccess.make_dir_recursive_absolute(out)
	var f: ForestWorld3D = ForestWorld3D.new()
	root.add_child(f)
	f.setup(ThemeDB.fallback_font)
	f.set_audio_active(false)
	f.set_process(false)
	var deer: FawnActor3D = f._fawn
	deer.set_process(false)
	var cam: Camera3D = f._camera
	f._cam_attrs.dof_blur_far_enabled = true
	f._cam_attrs.dof_blur_far_distance = 6.5
	f._cam_attrs.dof_blur_far_transition = 4.0
	f._cam_attrs.dof_blur_amount = 0.046
	cam.fov = 27
	var tick: int = 384
	var sequence: int = 0
	for stage: String in ["yearling", "stag"]:
		f.apply_snapshot(scene_snapshot(stage, tick, false))
		deer._yaw = PI * 0.5
		for k in 45:
			deer._process(1.0 / 30.0)
			f._lynx.animate(f, 1.0 / 30.0)
		var center: Vector3 = (deer.position + f._lynx.position) * 0.5 + Vector3.UP * 0.87
		cam.global_position = center + Vector3(0.96, 0.85, 5.42)
		cam.look_at(center)
		var peak: float = 0.0
		var origin: Vector3 = deer.position
		for i in 80:
			if i in [16, 25, 72]:
				f.apply_snapshot(scene_snapshot(stage, tick+1, true))
			deer._process(1.0 / 30.0)
			f._lynx.animate(f, 1.0 / 30.0)
			deer._bubble.hide()
			f._time += 1.0 / 30.0
			f._update_foliage_sway(1.0 / 30.0)
			peak = maxf(peak, f._lynx.body_root.position.z)
			if i == 31:
				check(deer._resolve_active_pose() == "defend", "Missing guard")
				check(deer.defense_phase() > 0.30, "Duplicate snapshot restarted guard")
			check(not f._lynx.strike_hit, "Blocked pounce still hit")
			if not out.is_empty():
				await process_frame
				await RenderingServer.frame_post_draw
				var path: String = out.path_join("frame%03d.jpg" % sequence)
				check(root.get_texture().get_image().save_jpg(path,0.96) == OK, "Failed to write " + path)
			sequence += 1
		check(peak > 0.1, "Missing counter animation")
		check(deer.defense_phase() < 0.0, "Guard failed to finish")
		check(deer.position.distance_to(origin) < 0.05, "Guard moved the deer")
		print(stage, " approach ", peak, " m")
		tick *= 2
	f.queue_free()
	await process_frame
	quit(1 if failed else 0)
