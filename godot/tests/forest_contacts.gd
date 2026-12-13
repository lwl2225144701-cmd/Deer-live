# godot --headless --path godot --script res://tests/forest_contacts.gd
# Exercise the rendered poses without starting CoreClient or opening a save.
extends SceneTree

const DT := 1.0 / 30.0
var forest: ForestWorld3D
var fawn: FawnActor3D
var touches := 0
var wet_steps := 0
var splashes := 0
var failed := false


func _initialize() -> void:
	call_deferred("_run")


func check(ok: bool, message: String) -> void:
	if not ok:
		push_error(message)
		failed = true


func advance(frames: int) -> void:
	for i in range(frames):
		fawn._process(DT)
		forest._time += DT
		forest._update_foliage_sway(DT)
		forest._update_contacts(DT)
		check(forest._hoofprints.size() <= 12 and forest._splashes.size() <= 12, "Unbounded contact history")


func snapshot(tick: int, cell: Vector2i, action: String, places: Array = []) -> Dictionary:
	return {
		"world": {"width": 22, "height": 9, "tick": tick, "places": places,
			"agent": {"x": cell.x, "y": cell.y}},
		"events": [{"tick": tick, "action": {"type": action}}],
		"eventViews": [{"tick": tick, "actionType": action, "collected": action == "explore"}],
	}


func test_branches() -> void:
	var path := ProjectSettings.globalize_path("res://").path_join("../config/world-forest-expedition.json")
	var config: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))
	var tested := 0
	for place in config.places:
		if not ("果" in place.name or "莓" in place.name):
			continue
		var cell := Vector2i(place.x, place.y)
		for yaw in [0.0, PI, PI / 2.0, -PI / 2.0]:
			fawn._yaw = yaw
			forest.apply_snapshot(snapshot(0, cell, "idle", config.places))
			advance(30)
			var picked := place.duplicate(true) as Dictionary
			picked.food -= 1
			var event := snapshot(1, cell, "explore", [picked])
			var original := event.duplicate(true)
			var before := touches
			forest.apply_snapshot(event)
			advance(6)
			forest.apply_snapshot(event)
			advance(60)
			var info: Dictionary = forest._place_nodes["food_%d_%d" % [cell.x, cell.y]]
			var visible: int = info.berry_meshes.filter(func(m): return m.visible).size()
			check(visible == ceili(7.0 * picked.food / picked.capacity), "Fruit stock mismatch")
			check(touches == before + 1, "Expected one contact at %s yaw %.2f" % [place.name, yaw])
			check(event == original, "Rendering mutated world snapshot")
			tested += 1
	check(tested > 0, "No berry places tested")
	print("Branch contacts ", touches, " / ", tested)


func test_other_actions() -> void:
	var cell := Vector2i(7, 2)
	var plants := [{"kind": "food", "x": 7, "y": 2, "food": 2, "capacity": 3}]
	var before := touches
	forest.apply_snapshot(snapshot(0, cell, "idle", plants))
	for tick in range(1, 4):
		var event := snapshot(tick, cell, "eat" if tick == 3 else "explore", plants)
		event.eventViews[0].visitorFood = tick == 1
		event.eventViews[0].collected = tick == 1
		forest.apply_snapshot(event)
		advance(65)
	check(touches == before, "Visitor food, empty search or eating shook the bush")


func test_crossing(row: int) -> void:
	var prior := splashes
	forest.apply_snapshot(snapshot(0, Vector2i(4, row), "idle"))
	advance(10)
	forest.apply_snapshot(snapshot(1, Vector2i(5, row), "move"))
	advance(110)
	check((splashes > prior) == (row == 2), "Wrong water response on row %d" % row)
	check(splashes == wet_steps, "Expected one splash per water contact")
	check(forest._hoofprints.is_empty() and forest._splashes.is_empty(), "Contacts did not fade")


func test_follow_and_rise() -> void:
	var cell := Vector2i(16, 2)
	var places := [{"name": "岩洞口", "x": 16, "y": 3}]
	forest.apply_snapshot(snapshot(0, cell, "idle", places))
	forest.recenter_camera()
	forest._cam_yaw = 0.05
	for i in range(20):
		forest._update_camera(DT)
	var cave: Node3D = forest._place_nodes["shelter_16_3"].node
	var mesh := cave.find_children("*", "MeshInstance3D", true, false)[0] as MeshInstance3D
	check(mesh.transparency == 1.0, "Cave blocks the following camera")
	check(forest._clearance_lift > 0.0, "Follow camera did not rise at the cave")
	forest.focus_cell(16, 3)
	for i in range(20):
		forest._update_camera(DT)
	check(mesh.transparency == 0.0, "Cave did not return in manual view")
	check(mesh.visible, "Manual inspection left cave hidden")
	forest.recenter_camera()
	forest.apply_snapshot(snapshot(1, cell, "rest", places))
	advance(50)
	forest.apply_snapshot(snapshot(2, cell, "eat", places))
	advance(15)
	check(fawn._resolve_active_pose() == "rise" and fawn._pose_timer == 2.5, "Rising used up eating time")
	advance(70)
	check(fawn._resolve_active_pose() == "eat", "Eating ended early")
	advance(30)
	check(fawn._base_pose == "idle", "Eating failed to finish")


func settle(season: String, weather: String = "clear") -> void:
	var state := snapshot(0, Vector2i(2, 4), "idle")
	state.environmentView = {"season": season, "daylight": "day", "weather": weather}
	forest.apply_snapshot(state)
	forest.recenter_camera()
	for i in range(10):
		forest._update_atmosphere(0.8)
	forest._update_foliage_sway(DT)
	forest._update_critters(DT)


func test_seasons() -> void:
	settle("spring")
	var in_bloom := func(entry): return entry.node.visible
	var flowers := forest._wildflower_nodes.filter(in_bloom).size()
	var wings := func(bf): return bf.root.visible
	check(forest._butterflies_3d.any(wings), "No butterflies in spring")
	settle("summer")
	check(forest._wildflower_nodes.filter(in_bloom).size() < flowers, "Spring borders never receded")
	check(forest._water_mat.get_shader_parameter("duck_a") != Vector4.ZERO, "Missing wake")
	settle("autumn")
	check(forest._drift_mesh.visible and forest._drift_mesh.multimesh.visible_instance_count > 0, "No autumn leaf drift")
	check(not forest._butterflies_3d.any(wings), "Autumn butterflies")
	settle("winter")
	check(not forest._wildflower_nodes.any(in_bloom), "Flowers in winter")
	check(not forest._drift_mesh.visible and forest._snow_blend < 0.01, "Clear winter has active snowfall or leaf drift")
	settle("winter", "snow")
	check(forest._water_mat.get_shader_parameter("duck_a") == Vector4.ZERO, "Wake left after ducks sheltered")
	settle("spring")
	check(forest._wildflower_nodes.filter(in_bloom).size() == flowers, "Spring did not recover")
	print("Checked four seasons, clear winter, snow and return to spring")


func test_weather_history() -> void:
	var cycle := preload("res://scripts/woodland_hydrology.gd")
	var winter := cycle.new()
	var summer := cycle.new()
	for climate in [winter, summer]:
		climate.advance(35.0, "snow", 0.0, 1.0, 1.0)
		check(climate.snow == 1.0 and climate.wetness == 0.0, "Snow should accumulate before melting")
	winter.advance(15.0, "clear", 0.0, 1.0, 1.0)
	summer.advance(15.0, "clear", 1.0, 0.0, 1.0)
	check(winter.snow > summer.snow and summer.snow > 0.0, "Melt rate should depend on season")
	check(winter.wetness > 0.0 and summer.runoff > winter.runoff, "Missing meltwater")
	var shower := cycle.new()
	shower.advance(2.0, "rain", 1.0, 0.0, 1.0)
	check(shower.wetness > 0.0 and shower.puddles == 0.0, "Water pooled before ground was wet")
	shower.advance(38.0, "rain", 1.0, 0.0, 1.0)
	var fine := cycle.new()
	for i in range(2400):
		fine.advance(1.0 / 60.0, "rain", 1.0, 0.0, 1.0)
	check(absf(shower.rise() - fine.rise()) < 0.001, "Frame-dependent creek level")
	check(shower.rise() > 0.1 and shower.rise() <= cycle.MAX_RISE, "Creek overflow")
	shower.advance(8.0, "clear", 1.0, 0.0, 1.0)
	check(shower.puddles > 0.0 and shower.puddles < 1.0, "Rain stopped without residual pools")
	shower.advance(24.0, "clear", 1.0, 0.0, 1.0)
	check(shower.puddles == 0.0 and shower.wetness > 0.0, "Wet soil should outlast puddles")
	shower.advance(180.0, "clear", 1.0, 0.0, 1.0)
	check(shower.wetness == 0.0 and shower.rise() == 0.0, "Creek and soil did not recover")

	var state := snapshot(5, Vector2i(5, 4), "idle")
	state.environmentView = {"season": "summer", "weather": "rain", "daylight": "day"}
	forest.apply_snapshot(state)
	forest._update_atmosphere(40.0)
	var high := forest.stream_level()
	var bridge := forest._bridge_pos
	check(forest.sample_walk_height(bridge.x, bridge.z) > high and not forest.is_in_water(bridge.x, bridge.z), "Bridge flooded")
	check(is_equal_approx(forest._terrain_mat.get_shader_parameter("water_level"), high), "Bank waterline mismatch")
	state.environmentView.weather = "clear"
	forest.apply_snapshot(state)
	check(forest.stream_level() == high, "Duplicate tick erased weather history")
	forest._update_atmosphere(6.0)
	check(forest._terrain_mat.get_shader_parameter("standing_water") > 0.0, "Missing residual water")
	forest.apply_snapshot(snapshot(0, Vector2i(2, 4), "idle"))
	check(forest.stream_level() == forest.WATER_LEVEL, "Reset carried runoff to a different world")
	print("Checked weather retention, melt, drainage, bridge and reset")


func test_ground_traces() -> void:
	var traces := forest._traces
	var a := Vector2i(1, 5)
	var b := Vector2i(2, 5)
	# A same-tick correction is a new anchor, not a traversal.
	forest.apply_snapshot(snapshot(0, b, "idle"))
	forest.apply_snapshot(snapshot(0, a, "idle"))
	advance(10)
	fawn.preview_action("rest")
	advance(182)
	check(traces._pixels.is_empty(), "Pose preview flattened real grass")

	var rest := snapshot(1, a, "rest")
	forest.apply_snapshot(rest)
	advance(12)
	check(traces._pixels.is_empty(), "Bed appeared before the body settled")
	advance(35)
	var center := Vector2i(36, 132)
	var bed := traces.field.get_pixelv(center).g
	check(bed > 0.4 and bed < 0.65, "Rest failed to make one bed")
	for i in range(6):
		forest.apply_snapshot(rest)
		forest.focus_cell(7, 2)
		forest._update_camera(DT)
		advance(5)
	check(traces.field.get_pixelv(center).g <= bed, "Refresh or camera added a bed")
	forest.apply_snapshot(snapshot(2, a, "rest"))
	advance(5)
	check(traces.field.get_pixelv(center).g > bed, "Repeat rest did not deepen bed")

	forest.recenter_camera()
	forest.apply_snapshot(snapshot(3, b, "move"))
	advance(110)
	var middle := Vector2i(48, 132)
	var first := traces.field.get_pixelv(middle).r
	check(first > 0.0 and first <= 0.22 and traces._marks.is_empty(), "Dry pass left too much wear or mud")
	check(traces.field.get_pixelv(center).g > 0.0, "Bed lost on rising")
	for i in range(4, 10):
		forest.apply_snapshot(snapshot(i, a if i % 2 == 0 else b, "move"))
		advance(75)
	check(traces.field.get_pixelv(middle).r > first * 2.0, "Repeated walks failed to wear a path")
	traces.advance(650.0, "clear", forest._water_cycle, 1.0)
	check(traces._pixels.is_empty(), "Grass did not grow back")

	forest._water_cycle.advance(34.0, "snow", 0, 1, 1)
	var walking := snapshot(10, a, "move")
	walking["learning"] = {"goal": {"x": 8, "y": 3}}
	forest.set_overlays(false, false, true, false)
	forest.set_selected_cell(a)
	forest.apply_snapshot(walking)
	advance(90)
	for overlay in forest._overlay_root.get_children():
		if overlay is MeshInstance3D:
			check(not overlay.visible, "Unexpected overlay in observation mode: " + str(overlay.name))
	forest.set_overlays(true, false, true, false)
	check(forest._selection_ring.visible, "Grid lost the inspected cell")
	forest.set_overlays(false, false, true, false)
	check(not forest._selection_ring.visible, "Selection persisted after closing grid")
	forest.set_selected_cell(Vector2i(-1, -1))
	check(traces._marks.size() > 5 and traces._marks[0].w > 0, "No snow impressions")
	var count := traces._marks.size()
	forest.apply_snapshot(snapshot(10, a, "move"))
	advance(10)
	check(traces._marks.size() == count, "Duplicate tick left extra tracks")
	traces.advance(25.0, "snow", forest._water_cycle, 0.4)
	check(traces._marks.is_empty(), "New snow did not fill tracks")
	forest._water_cycle.advance(35.0, "rain", 1, 0, 1)
	forest.apply_snapshot(snapshot(11, b, "move"))
	advance(90)
	check(traces._marks.size() > 5 and traces._marks[0].w < 0, "No mud impressions")
	for i in range(160):
		traces.step_at(Vector2(6.0, 16.5), 0.2, 0.9, forest._water_cycle)
	check(traces._marks.size() == traces.MAX_PRINTS, "Unbounded track history")
	traces.advance(24.0, "rain", forest._water_cycle, 1.0)
	check(traces._marks.is_empty(), "Rain failed to erase mud marks")
	forest.apply_snapshot(snapshot(0, a, "idle"))
	check(traces._pixels.is_empty() and traces._marks.is_empty(), "New world inherited old wear")
	forest._water_cycle.advance(35.0, "snow", 0, 1, 1)
	forest.apply_snapshot(snapshot(4, b, "move"))
	advance(100)
	check(traces._pixels.is_empty(), "Reconnect drew an invented route")
	forest.apply_snapshot(snapshot(5, a, "move"))
	advance(12)
	check(fawn.is_live_walk(), "Expected an active stride for surface checks")
	var before_surface := traces._marks.size()
	forest._on_hoof_contact("wood", Vector3(16.5, 0.8, 13.5), 1.0)
	forest._on_hoof_contact("water", Vector3(16.5, -0.4, 7.5), 1.0)
	check(traces._marks.size() == before_surface, "Water or bridge produced earth marks")
	forest.apply_snapshot(snapshot(0, a, "idle"))
	check(traces._index.get_used_rect().size == Vector2i.ZERO, "Reset left stale footprint indices")
	print("Checked ground traces, rest, recovery, preview, duplicate ticks, reset and reconnect")


func _run() -> void:
	forest = ForestWorld3D.new()
	root.add_child(forest)
	forest.setup(null, ThemeDB.fallback_font)
	forest.set_audio_active(false)
	fawn = forest._fawn
	fawn.branch_contact.connect(func(_p): touches += 1)
	fawn.water_contact.connect(func(_p, _s): splashes += 1)
	fawn.footstep_triggered.connect(func(kind, _p, _s):
		if kind == "water":
			wet_steps += 1
	)
	test_branches()
	test_other_actions()
	test_crossing(4)
	test_crossing(2)
	test_follow_and_rise()
	test_seasons()
	test_weather_history()
	test_ground_traces()
	print("Water contacts ", splashes, " / ", wet_steps)
	forest.queue_free()
	for i in range(6):
		await process_frame
	quit(1 if failed else 0)
