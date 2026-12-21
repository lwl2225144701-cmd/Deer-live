# Real window, no CoreClient, model or save. Run one quality per process for memory comparisons.
# godot --path godot --resolution 1920x935 --fixed-fps 30 --disable-vsync --script res://tests/forest_frame_time.gd -- --quality=fine --walk
extends SceneTree

const SAMPLES: int = 240
const WALK_ROWS: Array[int] = [3, 2, 3, 4]


func _initialize() -> void:
	call_deferred("_run")


func _run() -> void:
	var args: PackedStringArray = OS.get_cmdline_user_args()
	var modes: Array[bool] = [false, true]
	if "--quality=light" in args:
		modes = [true]
	elif "--quality=fine" in args:
		modes = [false]
	var night: bool = "--night" in args
	var walking: bool = "--walk" in args or night
	if night and modes.size() != 1:
		push_error("Choose --quality=fine or --quality=light for the night replay")
		quit(1)
		return
	var hud: StorybookHUD
	if walking:
		hud = StorybookHUD.new()
		root.add_child(hud)
		hud.setup()
		hud.set_connection_state(false, "离线回放", false)
	var forest: ForestWorld3D = ForestWorld3D.new()
	root.add_child(forest)
	if walking:
		forest.zone_changed.connect(hud.set_zone_name)
	forest.setup(hud.ui_font if walking else ThemeDB.fallback_font, modes[0])
	forest.set_audio_active(false)
	var path: String = ProjectSettings.globalize_path("res://../config/world-forest-expedition.json")
	var world: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))
	world.agent = {"x": 6, "y": 4, "energy": 70 if walking else 2, "health": 100}
	world.tick = 14
	var state: Dictionary = {"world": world, "environmentView": {"season": "spring", "weather": "rain", "daylight": "day"}}
	if night:
		state.environmentView.daylight = "night"
		state.environmentView.cottageLampOn = true
		world.agent.x = 9
		world.predators = [{"x":10, "y":3, "mode":"stalk"}]
		state.perception = {"lynx":{"seen":true, "close":true}}
	if walking:
		state.simulation = {"running": true}
		hud.apply_snapshot(state)
	forest.apply_snapshot(state)
	forest._cam_target_dist = 13.0
	for light: bool in modes:
		forest._cam_yaw = 0.43
		if light != forest._light_quality:
			forest.set_light_quality(light)
		for i in 90:
			await process_frame
		var intervals: Array[int] = []
		var slow: int = 0
		var draws: float = 0.0
		var primitives: float = 0.0
		var compiled: float = Performance.get_monitor(Performance.PIPELINE_COMPILATIONS_DRAW)
		var worst_frame: int = -1
		var worst_usec: int = 0
		var impact_seen: bool = false
		var start: int = Time.get_ticks_usec()
		var last: int = start
		for i in SAMPLES:
			forest._cam_yaw = 0.35 * sin(i * TAU / SAMPLES)
			if night:
				forest._cinema_cam = i >= 105 and i < 180
				impact_seen = impact_seen or forest._lynx.strike_impacted
			if night and i == 30:
				# At (9,3) there is a clear strike lane to (10,3). No new deer action.
				state = state.duplicate(true)
				state.world.agent.health -= 14
				state.world.agent.energy -= 10
				state.world.predators[0].mode = "pounce"
				state.predatorPulse = {"tick": state.world.tick, "seq": 1, "predator":{"healthLoss":14,"energyLoss":10}}
				hud.apply_snapshot(state)
				forest.apply_snapshot(state)
			elif i % 30 == 0:
				if walking:
					state = state.duplicate(true)
					state.world.tick += 1
					var step: int = floori(i / 30.0) - (1 if night and i > 30 else 0)
					state.world.agent.y = WALK_ROWS[step % WALK_ROWS.size()]
					if night and i > 30:
						state.world.predators[0].mode = "watch"
					state.events = [{"tick": state.world.tick, "action": {"type": "move"}}]
					state.eventViews = [{"tick": state.world.tick, "actionType": "move", "summary": "沿着溪岸走"}]
					hud.apply_snapshot(state)
				forest.apply_snapshot(state)
			await process_frame
			var now: int = Time.get_ticks_usec()
			intervals.append(now - last)
			if now - last > worst_usec:
				worst_usec = now - last
				worst_frame = i
			if now - last > 33333:
				slow += 1
			last = now
			draws += Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME)
			primitives += Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME)
		intervals.sort()
		if night and not impact_seen:
			push_error("Night replay missed the lynx impact")
			quit(1)
			return
		print("FOREST ", root.size, " scale=", root.scaling_3d_scale, " light=", light, " walk=", walking, " night=", night,
			" fps=", SAMPLES * 1000000.0 / (last - start), " p95_ms=", intervals[ceili(SAMPLES * 0.95) - 1] / 1000.0,
			" max_ms=", intervals.back() / 1000.0, " over_33ms=", slow, " draws=", roundi(draws / SAMPLES),
			" primitives=", roundi(primitives / SAMPLES), " video_bytes=", Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED),
			" worst_frame=", worst_frame, " draw_compiles=", Performance.get_monitor(Performance.PIPELINE_COMPILATIONS_DRAW) - compiled)
		if "--capture" in args:
			await RenderingServer.frame_post_draw
			var file: String = "user://forest-%s.jpg" % ("light" if light else "fine")
			var result: Error = root.get_texture().get_image().save_jpg(file, 0.94)
			if result != OK:
				push_error("Failed to save " + file)
				quit(1)
				return
			print("FRAME ", ProjectSettings.globalize_path(file))
	forest.queue_free()
	if walking:
		hud.queue_free()
	for i in 4:
		await process_frame
	quit()
