# Run with a real window. No CoreClient, model, HUD or save.
# godot --path godot --resolution 2194x1510 --disable-vsync --script res://tests/forest_frame_time.gd
extends SceneTree

const SAMPLES: int = 240


func _initialize() -> void:
	call_deferred("_run")


func _run() -> void:
	var forest: ForestWorld3D = ForestWorld3D.new()
	root.add_child(forest)
	forest.setup(ThemeDB.fallback_font)
	forest.set_audio_active(false)
	var path: String = ProjectSettings.globalize_path("res://../config/world-forest-expedition.json")
	var world: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))
	world.agent = {"x": 6, "y": 4, "energy": 2, "health": 100}
	world.tick = 14
	var state: Dictionary = {"world": world, "environmentView": {"season": "spring", "weather": "rain", "daylight": "day"}}
	forest.apply_snapshot(state)
	forest._cam_target_dist = 13.0
	for light: bool in [false, true]:
		forest.set_light_quality(light)
		for i in 90:
			await process_frame
		var intervals: Array[int] = []
		var start: int = Time.get_ticks_usec()
		var last: int = start
		for i in SAMPLES:
			forest._cam_yaw = 0.35 * sin(i * TAU / SAMPLES)
			if i % 30 == 0:
				forest.apply_snapshot(state)
			await process_frame
			var now: int = Time.get_ticks_usec()
			intervals.append(now - last)
			last = now
		intervals.sort()
		print("FOREST ", root.size, " scale=", root.scaling_3d_scale, " light=", light,
			" fps=", SAMPLES * 1000000.0 / (last - start), " p95_ms=", intervals[floori(SAMPLES * 0.95)] / 1000.0,
			" max_ms=", intervals.back() / 1000.0, " video_bytes=", Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED))
	forest.queue_free()
	for i in 4:
		await process_frame
	quit()
