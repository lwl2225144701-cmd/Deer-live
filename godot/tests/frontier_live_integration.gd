extends SceneTree

# Headless Godot 4.7 integration check for V5.0 FrontierWorld3D + StorybookHUD:
# 1. Verifies legacy 22x9 snapshots stay in classic non-streaming mode ("六区地图").
# 2. Verifies live transition from 22x9 -> 40x20 + 4,096x4,096 Frontier snapshot:
#    - activates 48m terrain streaming (7x7 = 49) & 16m understory streaming (5x5 = 25),
#    - spawns core-authoritative crocodile, boar family, pit lid, and 4 squirrels,
#    - switches HUD map bar to "林域地图".
# 3. Verifies negative outer coordinates (-18, -6) and distant east coordinates (64, 14):
#    - dynamic 12m local clearance grid (161x161) activates outside core valley,
#    - pit collapse animation, crocodile/boar alert & lunge animations, and spring oak seedlings work with zero errors.

const FrontierWorldScript = preload("res://scripts/frontier_world_3d.gd")

var _failed: bool = false


func _initialize() -> void:
	call_deferred("_run")


func _check(cond: bool, msg: String) -> void:
	if not cond:
		push_error("FAIL: " + msg)
		_failed = true


func _make_legacy_snapshot() -> Dictionary:
	return {
		"world": {
			"version": 2,
			"tick": 0,
			"width": 22,
			"height": 9,
			"agent": {"name": "小鹿", "x": 2, "y": 2, "hunger": 20, "energy": 80, "curiosity": 40, "food": 0, "health": 100},
			"places": [
				{"x": 2, "y": 2, "name": "林间小屋", "food": 0, "capacity": 0},
				{"x": 5, "y": 1, "name": "上游溪流", "food": 0, "capacity": 0},
				{"x": 5, "y": 3, "name": "渡溪浅滩", "food": 0, "capacity": 0},
				{"x": 5, "y": 5, "name": "回水池塘", "food": 0, "capacity": 0},
				{"x": 9, "y": 4, "name": "林间红莓丛", "food": 3, "capacity": 3},
				{"x": 12, "y": 3, "name": "松林入口", "food": 1, "capacity": 1},
				{"x": 16, "y": 3, "name": "岩洞口", "food": 0, "capacity": 0},
				{"x": 19, "y": 4, "name": "高地花甸草莓丛", "food": 3, "capacity": 3},
			],
			"visits": {"2,2": 1},
		},
		"environmentView": {"daylight": "day", "weather": "clear", "season": "spring", "wind": "west", "cottageLampOn": false},
		"simulation": {"running": true, "busy": false},
		"events": [],
		"eventViews": [],
	}


func _make_frontier_snapshot(tick_num: int, ax: int, ay: int, pit_state: String = "idle", croc_state: String = "alert", seedlings: int = 0) -> Dictionary:
	var places: Array = [
		{"x": 2, "y": 2, "name": "林间小屋", "food": 0, "capacity": 0},
		{"x": 5, "y": 1, "name": "上游溪流", "food": 0, "capacity": 0},
		{"x": 5, "y": 3, "name": "渡溪浅滩", "food": 0, "capacity": 0},
		{"x": 5, "y": 5, "name": "回水池塘", "food": 0, "capacity": 0},
		{"x": 5, "y": 13, "name": "南湾涉水滩", "food": 0, "capacity": 0},
		{"x": 9, "y": 4, "name": "林间红莓丛", "food": 3, "capacity": 3},
		{"x": 12, "y": 3, "name": "松林入口", "food": 1, "capacity": 1},
		{"x": 16, "y": 3, "name": "岩洞口", "food": 0, "capacity": 0},
		{"x": 19, "y": 4, "name": "高地花甸草莓丛", "food": 3, "capacity": 3},
		{"x": 28, "y": 4, "name": "避风崖下1", "food": 0, "capacity": 0, "sanctuary": {"radius": 1, "kind": "hollow"}},
		{"x": 11, "y": 14, "name": "柳树洼地1", "food": 0, "capacity": 0, "sanctuary": {"radius": 1, "kind": "cove"}},
		{"x": 30, "y": 14, "name": "倒木树洞1", "food": 0, "capacity": 0, "sanctuary": {"radius": 1, "kind": "glade"}},
		{"x": 26, "y": 5, "name": "覆叶陷坑·1-1", "food": 0, "capacity": 0, "hazardKind": "pit", "hazard": {"hunger": 2, "energy": 11, "health": 3}},
	]
	return {
		"world": {
			"version": 2,
			"tick": tick_num,
			"width": 40,
			"height": 20,
			"agent": {"name": "小鹿", "x": ax, "y": ay, "hunger": 25, "energy": 85, "curiosity": 40, "food": 0, "health": 100},
			"places": places,
			"visits": {"2,2": 1},
		},
		"frontierView": {
			"enabled": true,
			"seed": 2043,
			"bounds": {"minX": -2048, "maxX": 2047, "minY": -2048, "maxY": 2047},
			"regions": [
				{"id": "old-valley", "name": "旧林谷地", "x0": 0, "y0": 0, "x1": 21, "y1": 8},
				{"id": "wind-ridge", "name": "风口山脊", "x0": 22, "y0": 0, "x1": 39, "y1": 8},
				{"id": "south-bend", "name": "下游河湾", "x0": 0, "y0": 9, "x1": 21, "y1": 19},
				{"id": "shadow-pine", "name": "背阴松林", "x0": 22, "y0": 9, "x1": 39, "y1": 19},
			],
			"harvested": {"-12,-6": tick_num + 30},
			"nearbyEncounters": [
				{"id": "core-croc-1", "kind": "crocodile", "x": 6, "y": 11, "axisX": -1, "axisY": 0, "state": croc_state},
				{"id": "core-boar-1", "kind": "boar", "x": 29, "y": 5, "axisX": -1, "axisY": 0, "state": "alert"},
				{"id": "core-pit-26,5", "kind": "pit", "x": 26, "y": 5, "axisX": 1, "axisY": 0, "state": pit_state},
			],
			"squirrels": [
				{"id": 0, "regionIndex": 0, "x": 2, "y": 2, "homeX": 2, "homeY": 2, "reserve": 1, "seedlings": seedlings, "action": "在窝旁听风"},
				{"id": 1, "regionIndex": 1, "x": 28, "y": 4, "homeX": 28, "homeY": 4, "reserve": 2, "seedlings": seedlings, "action": "去找坚果"},
				{"id": 2, "regionIndex": 2, "x": 11, "y": 14, "homeX": 11, "homeY": 14, "reserve": 0, "seedlings": 0, "action": "在林下觅食"},
				{"id": 3, "regionIndex": 3, "x": 30, "y": 14, "homeX": 30, "homeY": 14, "reserve": 3, "seedlings": seedlings, "action": "将坚果埋在窝边"},
			],
		},
		"environmentView": {"daylight": "day", "weather": "clear", "season": "spring", "wind": "west", "cottageLampOn": false},
		"simulation": {"running": true, "busy": false},
		"events": [],
		"eventViews": [],
	}


func _run() -> void:
	var hud: StorybookHUD = StorybookHUD.new()
	root.add_child(hud)
	hud.setup()

	var world3d = FrontierWorldScript.new()
	root.add_child(world3d)
	world3d.setup(hud.ui_font, true)
	world3d.set_audio_active(false)

	# 1) Legacy 22x9 mode
	var legacy: Dictionary = _make_legacy_snapshot()
	world3d.apply_snapshot(legacy)
	hud.apply_snapshot(legacy)
	_check(not world3d.is_frontier_active(), "22x9 snapshot must keep frontier mode inactive")
	_check(world3d.ranges.is_empty(), "22x9 snapshot must not stream outer chunks")
	_check(hud._map_btn.text == "六区地图", "22x9 HUD map button must stay 六区地图")

	# 2) Live transition into 40x20 + 4,096x4,096 Frontier mode
	var f0: Dictionary = _make_frontier_snapshot(0, 2, 2, "idle", "alert", 0)
	world3d.apply_snapshot(f0)
	hud.apply_snapshot(f0)
	_check(world3d.is_frontier_active(), "40x20 Frontier snapshot must activate streaming mode")
	_check(world3d.ranges.size() == 49, "Expected 7x7=49 streamed terrain chunks, got %d" % world3d.ranges.size())
	_check(world3d.understory.size() == 25, "Expected 5x5=25 streamed understory chunks, got %d" % world3d.understory.size())
	_check(world3d.active_encounter_count() == 3, "Expected 3 authoritative encounters (croc/boar/pit), got %d" % world3d.active_encounter_count())
	_check(world3d.active_squirrel_count() == 4, "Expected 4 core squirrels, got %d" % world3d.active_squirrel_count())
	_check(hud._map_btn.text == "林域地图", "Frontier HUD map button must switch to 林域地图")
	_check(world3d.solids == world3d.home, "Deer inside core valley must use home solids")

	# Advance animation & trigger pit collapse + crocodile lunge + spring seedlings
	var f1: Dictionary = _make_frontier_snapshot(1, 26, 5, "cooldown", "lunge", 2)
	world3d.apply_snapshot(f1)
	hud.apply_snapshot(f1)
	for i in 12:
		world3d._process(1.0 / 30.0)
	_check(world3d._frontier_squirrels[0].sprout.visible, "Oak seedling must become visible when seedlings > 0")

	# 3) Place & walk deer in negative outer coordinates (-18, -6 -> -17, -6) and distant east (64, 14 -> 65, 14)
	var f_neg: Dictionary = _make_frontier_snapshot(10, -18, -6, "cooldown", "idle", 2)
	world3d.apply_snapshot(f_neg)
	_check(world3d.solids != world3d.home, "Deer at (-18, -6) must activate 12m dynamic local solids grid")
	_check(world3d.solids.grid.region.size == Vector2i.ONE * 161, "Local clearance grid must be 161x161")
	var f_neg_step: Dictionary = _make_frontier_snapshot(11, -17, -6, "cooldown", "idle", 2)
	world3d.apply_snapshot(f_neg_step)
	for i in 12:
		world3d._process(1.0 / 30.0)
	world3d.focus_cell(-17.0, -6.0)
	world3d._update_camera(0.05)
	_check(world3d.ranges.size() == 49, "Streaming must keep 49 active chunks in negative outer forest")

	var f_east: Dictionary = _make_frontier_snapshot(20, 64, 14, "idle", "idle", 2)
	world3d.apply_snapshot(f_east)
	var f_east_step: Dictionary = _make_frontier_snapshot(21, 65, 14, "idle", "idle", 2)
	world3d.apply_snapshot(f_east_step)
	for i in 12:
		world3d._process(1.0 / 30.0)
	world3d.focus_cell(65.0, 14.0)
	world3d._update_camera(0.05)
	_check(world3d.ranges.size() == 49, "Streaming must keep 49 active chunks in distant east forest")
	var far_zone: String = world3d._zone_name_for_world_pos(65.0 * 3.0, 14.0 * 3.0)
	_check("东" in far_zone, "Outer east zone label should indicate 东 direction, got: " + far_zone)

	# 4) Cross-engine TS <-> Godot outer elevation parity & continuous outer-forest walk without freeze
	_check(absf(world3d._outer_elevation_m(2044, 58.5, 100.5) - 2.2526973696) < 0.0001, "TS/Godot outer elevation parity mismatch at (19,33)")
	_check(absf(world3d._outer_elevation_m(2044, -52.5, -43.5) - 3.1105530214) < 0.0001, "TS/Godot outer elevation parity mismatch at (-18,-15)")
	_check(absf(world3d._outer_elevation_m(2044, 193.5, 43.5) - 4.3959046623) < 0.0001, "TS/Godot outer elevation parity mismatch at (64,14)")
	_check(world3d._outer_elevation_m(2044, 16.5, 151.5) > world3d.WATER_LEVEL - 0.18, "Shallow outer river ford (5,50) must remain above solid water cutoff")
	_check(world3d._outer_elevation_m(2044, 16.5, 166.5) < world3d.WATER_LEVEL - 0.18, "Deep outer river channel (5,55) must stay below solid water cutoff")

	var walk_cells: Array[Vector2i] = [
		Vector2i(20, 29), Vector2i(19, 29), Vector2i(18, 29),
		Vector2i(17, 29), Vector2i(17, 30), Vector2i(17, 31),
	]
	for i in walk_cells.size():
		var snap_walk: Dictionary = _make_frontier_snapshot(40 + i, walk_cells[i].x, walk_cells[i].y, "idle", "idle", 0)
		snap_walk["frontierView"]["seed"] = 2044
		world3d.apply_snapshot(snap_walk)
		for f in 60:
			world3d._process(1.0 / 60.0)
			world3d._fawn._process(1.0 / 60.0)
	var final_dist: float = (world3d._fawn._grid_pos as Vector2).distance_to(Vector2(17.0, 31.0))
	_check(final_dist < 0.9, "Fawn must walk smoothly through outer forest without freezing (dist=%.2f)" % final_dist)

	# 5) V5.2 Outer hunters (wolf/bear/leopard/tiger) + streamed natural refuges (rock/roots/willow) + night moonlight
	var f_v52: Dictionary = _make_frontier_snapshot(60, 20, 32, "idle", "idle", 0)
	f_v52["frontierView"]["seed"] = 2044
	f_v52["frontierView"]["nearbyEncounters"] = [
		{"id": "outer-wolf-1,2", "kind": "wolf", "x": 22, "y": 32, "axisX": 1, "axisY": 0, "state": "alert"},
		{"id": "outer-bear-1,2", "kind": "bear", "x": 25, "y": 34, "axisX": 0, "axisY": 1, "state": "alert"},
		{"id": "outer-leopard-1,2", "kind": "leopard", "x": 18, "y": 35, "axisX": -1, "axisY": 0, "state": "lunge"},
		{"id": "outer-tiger-2,2", "kind": "tiger", "x": 28, "y": 36, "axisX": 0, "axisY": -1, "state": "alert"},
	]
	f_v52["frontierView"]["nearbyRefuges"] = [
		{"id": "outer-refuge-rock", "kind": "rock", "name": "苔岩洞", "x": 20, "y": 32, "faceX": 0, "faceY": 1, "nearHunter": true},
		{"id": "outer-refuge-roots", "kind": "roots", "name": "盘根树洞", "x": 14, "y": 30, "faceX": 1, "faceY": 0, "nearHunter": false},
		{"id": "outer-refuge-willow", "kind": "willow", "name": "垂柳密丛", "x": 26, "y": 30, "faceX": -1, "faceY": 0, "nearHunter": false},
	]
	f_v52["frontierView"]["concealedRefuge"] = {"concealed": true, "name": "苔岩洞", "kind": "rock"}
	f_v52["environmentView"]["daylight"] = "night"
	world3d.apply_snapshot(f_v52)
	hud.apply_snapshot(f_v52)
	for f in 18:
		world3d._process(1.0 / 30.0)
	_check(world3d.active_encounter_count() == 4, "Expected 4 outer hunters (wolf/bear/leopard/tiger), got %d" % world3d.active_encounter_count())
	_check(world3d.active_refuge_count() == 3, "Expected 3 natural refuges (rock/roots/willow), got %d" % world3d.active_refuge_count())

	world3d.queue_free()
	hud.queue_free()
	await process_frame
	print("FRONTIER_LIVE_INTEGRATION ", "FAILED" if _failed else "OK")
	quit(1 if _failed else 0)
