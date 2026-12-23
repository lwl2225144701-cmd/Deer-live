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
var steps := 0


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


func test_branches(stage: String = "fawn") -> void:
	var initial_touches: int = touches
	var path := ProjectSettings.globalize_path("res://").path_join("../config/world-forest-expedition.json")
	var config: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))
	var tested := 0
	for place in config.places:
		if not ("果" in place.name or "莓" in place.name or "菇" in place.name):
			continue
		var cell := Vector2i(place.x, place.y)
		for yaw in [0.0, PI, PI / 2.0, -PI / 2.0]:
			fawn._yaw = yaw
			var start: Dictionary = snapshot(0, cell, "idle", config.places)
			start.growthStage = stage
			forest.apply_snapshot(start)
			advance(30)
			var picked := place.duplicate(true) as Dictionary
			picked.food -= 1
			var event := snapshot(1, cell, "explore", [picked])
			event.growthStage = stage
			var original := event.duplicate(true)
			var before := touches
			forest.apply_snapshot(event)
			advance(6)
			forest.apply_snapshot(event)
			advance(60)
			var info: Dictionary = forest._place_nodes["food_%d_%d" % [cell.x, cell.y]]
			var visible: int = info.berry_meshes.filter(func(m): return m.visible).size()
			check(visible == ceili(7.0 * picked.food / picked.capacity), "Fruit stock mismatch")
			check(not info.tip.visible, "Picked tip still visible")
			check(touches == before + 1, "Expected one contact at %s yaw %.2f" % [place.name, yaw])
			check(event == original, "Rendering mutated world snapshot")
			tested += 1
	check(tested > 0, "No berry places tested")
	print(stage, " branch contacts ", touches - initial_touches, " / ", tested)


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
	# Exclude autonomous drinking splashes while measuring hoof contacts.
	fawn._micro_cooldown = 9.0
	forest.apply_snapshot(snapshot(0, Vector2i(4, row), "idle"))
	advance(10)
	forest.apply_snapshot(snapshot(1, Vector2i(5, row), "move"))
	advance(175)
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


func check_paths() -> void:
	var total: int = 0
	for y in 9:
		for x in 22:
			var start: Vector2 = forest.solids.landing(Vector2(x,y))
			for d: Vector2 in [Vector2.RIGHT,Vector2.DOWN]:
				var dest: Vector2 = Vector2(x,y)+d
				if dest.x >= 22 or dest.y >= 9:
					continue
				var goal: Vector2 = forest.solids.landing(dest)
				var route: Array[Vector2] = forest.solids.path(start,goal)
				check(not route.is_empty() and route.back().distance_to(goal) < 0.01, "Unreachable cell %s to %s" % [start,goal])
				var p: Vector2 = (start+Vector2.ONE*0.5)*3.0
				for point in route:
					var q: Vector2 = (point+Vector2.ONE*0.5)*3.0
					check(forest.solids._clear(p,q), "Blocked segment %s to %s" % [p,q])
					p = q
				total += 1
	print("Checked ",total," adjacent paths")


func test_drinking() -> void:
	forest.apply_snapshot(snapshot(0,Vector2i(5,2),"idle"))
	fawn._thirst = 1.0
	fawn._rng.seed = 762
	for i in 50:
		fawn._micro_cooldown = 0
		fawn._micro_pose = ""
		fawn._update_drives_and_micro_actions(DT)
		if fawn._micro_pose == "drink":
			break
	check(fawn._micro_pose == "drink","No drink from water")
	var before: int = splashes
	advance(78)
	check(splashes > before, "Muzzle never touched water")
	fawn.sense_cat(fawn.position+Vector3.RIGHT,true)
	check(fawn._micro_pose != "drink", "Still drinking near a threat")
	fawn.sense_cat(Vector3.ZERO,false)


func test_solids_and_map() -> void:
	var home: Vector2i = Vector2i(2,2)
	var places: Array = [{"name":"林间小屋","x":2,"y":2},{"name":"岩洞口","x":16,"y":3}]
	var fixed := snapshot(0,home,"idle",places)
	fixed.passageView = {"x":5,"bridge":3,"ford":2}
	forest.apply_snapshot(fixed)
	check_paths()
	var count: int = 0
	for side: Vector2i in [Vector2i.LEFT,Vector2i.RIGHT,Vector2i.UP,Vector2i.DOWN]:
		forest.apply_snapshot(snapshot(0, home+side,"idle",places))
		var cottage: Node3D = forest._place_nodes.cottage_2_2.node
		for tick in [1,2]:
			var goal: Vector2i = home if tick == 1 else home+side
			forest.apply_snapshot(snapshot(tick,goal,"move",places))
			var landed: bool = false
			for frame in range(360):
				advance(1)
				var p: Vector3 = cottage.to_local(fawn.position)
				if absf(p.x) < 2.45 and p.z > -2.51 and p.z < 1.44:
					check(false, "Wall crossed from %s at %s" % [side,p])
					break
				if frame == 6:
					forest.apply_snapshot(snapshot(tick,goal,"move",places))
				if fawn._footpath.is_empty():
					landed = fawn.get_grid_pos().distance_to(forest.solids.landing(Vector2(goal))) < 0.025
					if tick == 1:
						check(p.z > 2.82 and absf(p.x) < 0.55, "Did not arrive in front of steps")
					break
			check(landed, "Stuck along wall %s" % side)
			count += 1
	print("Checked ", count, " paths entering/leaving cottage")
	var state: Dictionary = snapshot(0, Vector2i(9,3),"idle",[{"name":"风铃小屋","x":2,"y":5}])
	state.terrainView = {"home":{"x":2,"y":5},"stream":{"x":7,"y":1},"crossing":{"x":7,"y":3},
		"pond":{"x":7,"y":6},"cave":{"x":17,"y":2},"pine":{"x":13,"y":3},"meadow":{"x":20,"y":5},"variation":2026}
	state.passageView = {"x":7,"bridge":3,"ford":2}
	state.perception = {"lynx":{"seen":true,"close":true}}
	state.world.predators = [{"x":10,"y":3,"mode":"stalk"}]
	state.world.predatorTrails = [{"x":11,"y":3,"dx":-1,"dy":0}]
	state.hazards = [{"position":"6,4"}]
	forest.set_light_quality(true)
	forest.apply_snapshot(state)
	check_paths()
	var terrain: ShaderMaterial = forest._terrain_mat
	forest.apply_snapshot(state.duplicate(true))
	check(terrain == forest._terrain_mat, "Duplicate snapshot rebuilt terrain")
	check(forest._lynx.visible and fawn._cat_near and forest._lynx.prints.multimesh.visible_instance_count == 4,"Missing lynx cue or prints")
	check(not forest._scars["6,4"].visible,"Old injury exposed by default")
	forest.set_overlays(false,false,false,true)
	check(forest._scars["6,4"].visible and forest._scars.size()==1,"Wrong known scars")
	check(not forest._env_res.ssao_enabled and not forest._env_res.volumetric_fog_enabled,"Quality not applied")
	check(root.msaa_3d == Viewport.MSAA_DISABLED and root.screen_space_aa == Viewport.SCREEN_SPACE_AA_DISABLED, "Light AA budget")
	var tuft: Mesh = forest._grass_groups[0].mesh
	check(tuft.surface_get_array_len(0) == 60 and tuft.surface_get_array_index_len(0) == 108, "Grass blade indexing changed topology")
	check(forest._grass_groups[0].visible_instance_count < forest._grass_groups[0].instance_count,"No grass thinning")
	check(absf(forest._bridge_pos.x - 22.5) < 0.01 and absf(forest._bridge_pos.z-10.5)<0.01,"Bridge misaligned")
	check(absf(forest.sample_height(7.5,16.5)-0.41)<0.01, "Wrong home clearing")
	check(forest.sample_height(52.5,7.5)>2.3, "Missing cave ridge")
	check(forest.stream_half_width(19.5)>forest.stream_half_width(10.5),"Missing pond")
	forest.set_light_quality(false)
	forest.apply_snapshot(snapshot(0,home,"idle",places))
	check(forest._env_res.ssao_enabled and forest._env_res.volumetric_fog_enabled,"Could not restore fine quality")
	check(root.msaa_3d == Viewport.MSAA_DISABLED and root.screen_space_aa == Viewport.SCREEN_SPACE_AA_SMAA, "Fine AA not restored")
	check(not forest._lynx.visible and not fawn._cat_near and forest._scars.is_empty(),"Stale wildlife or injuries")
	check(forest._layout.is_empty() and forest._terrain_mat!=terrain,"Fixed map did not reset")
	print("Checked map rebuild, bridge, cottage, ridge, pond, quality, wildlife, old injuries")


func test_hazard_pick() -> void:
	var cell: Vector2i = Vector2i(10,1)
	var p: Dictionary = {"name":"暗隙菌菇圈","x":10,"y":1,"food":1,"capacity":1,"hazard":{"energy":4}}
	forest.apply_snapshot(snapshot(0,cell,"idle",[p.duplicate(true)]))
	advance(30)
	p.food = 0
	var state: Dictionary = snapshot(1,cell,"explore",[p])
	state.events[0].effects = {"hazard":{"energyLoss":4}}
	state.eventViews[0].damage = {"energyLoss":4}
	var prior: int = touches
	forest.apply_snapshot(state)
	advance(45)
	check(touches == prior+1 and fawn._base_pose == "hurt","Simultaneous pluck and hazard not synchronized")
	forest.apply_snapshot(state)
	advance(72)
	check(touches == prior+1 and fawn._base_pose != "hurt","Repeated injury")


func test_hazard_reactions() -> void:
	var cell: Vector2i = Vector2i(6,4)
	check(forest.sample_surface_type(16.5,10.5) == "wood", "Ford is missing its bridge")
	check(not forest._bridge_deck_sample(19.5,13.5).on_bridge, "Bridge hides the bog")
	for pair: Array in [["湿地莓丛","bog"],["刺藤果丛","thorn"],["阴湿蘑菇圈","spores"]]:
		var places: Array = [{"x":6,"y":4,"name":pair[0],"hazard":{"energy":6},"food":0,"capacity":2}]
		forest.apply_snapshot(snapshot(0,cell,"idle",places))
		var next: Dictionary = snapshot(1,cell,"eat",places)
		next.events[0].effects = {"hazard":{"place":pair[0],"energyLoss":2}}
		next.eventViews[0].cause = "遇险"
		forest.apply_snapshot(next)
		advance(12)
		check(fawn._injury_kind == pair[1] and fawn._base_pose == "hurt","Wrong contact response")
		var remaining: float = fawn._pose_timer
		forest.apply_snapshot(next)
		check(fawn._pose_timer == remaining, "Duplicate snapshot replayed injury")
		advance(46)
		check(fawn._resolve_active_pose() == "recover","Missing recovery")
		advance(17)
		check(fawn._resolve_active_pose() == "eat","Injury cancelled eating")
	print("Checked ford, mud, briars, spores, repeated snapshots and recovery")



func test_passage_maps(path: String) -> void:
	var cases: Array = JSON.parse_string(FileAccess.get_file_as_string(path))
	for sample: Dictionary in cases:
		forest.apply_snapshot(sample)
		var permitted: int = 0
		var river: Dictionary = sample.passageView
		for edge: Array in sample.links:
			var a: Vector2 = Vector2(edge[0],edge[1])
			var b: Vector2 = Vector2(edge[2],edge[3])
			var start: Vector2 = forest.solids.landing(a)
			var goal: Vector2 = forest.solids.landing(b)
			var route: Array[Vector2] = forest.solids.path(start,goal)
			var label: String = "%s -> %s" % [a,b]
			check(not route.is_empty() and route.back().distance_to(goal)<0.01, "Missing route "+label)
			var p: Vector2 = (start+Vector2.ONE*0.5)*3
			var dest: Vector2 = (goal+Vector2.ONE*0.5)*3
			if edge[4] == 1:
				permitted += 1
				check(forest.solids._clear(p,dest) and p.distance_to(dest)<=3.45, "Obstructed strike "+label)
			for stop in route:
				var q: Vector2 = (stop+Vector2.ONE*0.5)*3
				check(forest.solids._clear(p,q), "Blocked route "+label)
				var steps: int = ceili(p.distance_to(q)*10)
				for i in steps:
					var at: Vector2 = p.lerp(q,float(i)/steps)
					var offset: float = at.x-forest.stream_center_x(at.y)
					if absf(offset)<0.18:
						var on_bridge: bool = forest._bridge_deck_sample(at.x,at.y).on_bridge
						var in_ford: bool = absf(at.y-(float(river.ford)+0.5)*3)<0.82
						check(on_bridge or in_ford, "Deep crossing "+label)
						if a.x==river.x or b.x==river.x:
							check((a.y==river.bridge) == on_bridge, "Wrong crossing "+label)
						else:
							check(false,"Bank detour "+label)
						break
				p=q
		check(permitted>0,"No attack lanes")
		print("Checked ",sample.links.size()," legal edges and ",permitted," clear strikes in map ",forest._layout.get("variation",0))

func test_trunk_detour() -> void:
	var start := Vector2i(9,3)
	var end := Vector2i(10,3)
	var xz: Vector2 = forest.grid_to_world_xz(9.5,3)
	var trunk: Node3D = forest._place_model("willow_tree_3d",forest._static_props_root,xz.x,xz.y,0.0,0.9)
	forest._solids_dirty = true
	forest.apply_snapshot(snapshot(0,start,"idle"))
	forest.apply_snapshot(snapshot(1,end,"move"))
	check(fawn._footpath.size()>1, "Willow failed to interrupt direct step")
	var goal: Vector2 = forest.solids.landing(Vector2(end))
	for frame in 240:
		advance(1)
		var local: Vector3 = trunk.to_local(fawn.position)
		# Independent of path and raster calls. Check the scaled willow bark and
		# the 0.62 m reach of the rotating model, including the turn.
		check(Vector2(local.x,local.z).length()*0.9 >= 0.79*0.9+0.62, "Body entered willow")
		if fawn._footpath.is_empty():
			break
	check(fawn.get_grid_pos().distance_to(goal)<0.02,"Did not finish willow detour")
	trunk.free()
	forest._solids_dirty = true
	print("Checked moving body around a willow between adjacent cells")

func test_senses_and_gaits() -> void:
	var cell := Vector2i(9,3)
	var goal := Vector2i(9,2)
	var state := snapshot(0,cell,"idle")
	var cat := {"x":10,"y":3,"mode":"stalk"}
	state.world.predators = [cat]
	forest.apply_snapshot(state)
	check(not fawn._cat_near, "Unobserved predator leaked into pose")
	state.perception = {"lynx":{"heard":true,"dx":1,"dy":0}}
	forest.apply_snapshot(state)
	check(fawn._cat_near and not fawn._cat_seen and not fawn._cat_close, "Rustle should only orient ears")
	check(fawn._resolve_active_pose()=="alert","Missing alert")
	check(fawn._cat_point.distance_to(forest._lynx.target)>3.0,"Hearing tracked precise position")
	var moved := snapshot(1,goal,"move")
	moved.world.predators = [cat]
	forest.apply_snapshot(moved)
	var ran: bool = false
	for frame in 72:
		advance(1)
		ran = ran or fawn._resolve_active_pose()=="run"
		if frame == 7:
			forest.apply_snapshot(moved.duplicate(true))
	check(ran and fawn.get_grid_pos().distance_to(Vector2(goal))<0.03,"No run or wrong landing")
	state.perception = {"lynx":{"seen":true,"close":true,"poised":true}}
	forest.apply_snapshot(state)
	check(fawn._cat_seen and fawn._cat_close,"Visible lynx ignored")
	forest.apply_snapshot(moved)
	var landings: int = steps
	var top: float = 0.0
	var airborne: int = 0
	for frame in 75:
		var prior: int = steps
		advance(1)
		if fawn._resolve_active_pose() == "jump":
			airborne += 1
			top = maxf(top,fawn._pelvis_y_off)
			check(prior==steps and not fawn.is_live_walk(),"Footfall while airborne")
	check(steps == landings + 1,"Expected a single landing contact")
	check(top>0.22 and airborne>6, "No travelling bound")
	check(fawn.get_grid_pos().distance_to(Vector2(goal))<0.03,"Bound changed destination")
	check(not fawn._can_bound(Vector2(13.5,7.5),Vector2(16.5,7.5)), "Bound allowed across water")
	var prior: int = steps
	for pose in ["run","jump","alert"]:
		fawn.preview_action(pose)
		advance(18)
		check(fawn._resolve_active_pose()==pose,"Missing preview "+pose)
		advance(95)
		check(steps == prior and fawn.get_grid_pos().distance_to(Vector2(goal))<0.03,"Preview moved or stamped ground")
	print("Hearing, sight, run, bound and preview checked. Bound apex ",top)


func test_sprint_and_zero_lag_gait() -> void:
	# 1) 0-tick threat lag: lynx appears in snapshot.perception on the EXACT tick the fawn moves
	var start_cell := Vector2i(9, 3)
	var escape_cell := Vector2i(8, 3)
	var calm := snapshot(0, start_cell, "idle")
	calm.world.agent.energy = 60
	forest.apply_snapshot(calm)
	check(not fawn._cat_near and fawn._gait_mode == "walk", "Expected calm walk baseline")

	var sudden := snapshot(1, escape_cell, "move")
	sudden.world.agent.energy = 57
	sudden.world.predators = [{"x": 10, "y": 3, "mode": "stalk"}]
	sudden.perception = {"lynx": {"seen": true, "heard": false, "smelled": false, "scentIntensity": null, "close": true, "dx": 1, "dy": 0}}
	forest.apply_snapshot(sudden)
	check(fawn._gait_mode == "sprint" and fawn._sprint, "Current-tick lynx perception must trigger sprint with zero lag")
	var peak_speed: float = 0.0
	for frame in 45:
		advance(1)
		peak_speed = maxf(peak_speed, fawn._speed)
	check(peak_speed > 4.6, "Urgent sprint speed too slow: %.2f" % peak_speed)
	check(fawn.get_grid_pos().distance_to(Vector2(escape_cell)) < 0.03, "Zero-lag sprint missed destination")

	# 2) Explicit 2-tile sprint action crosses 6 m quickly in gallop ("run") without clobbering urgency
	var sprint_goal := Vector2i(6, 3)
	var burst := snapshot(2, sprint_goal, "sprint")
	burst.world.agent.energy = 48
	burst.world.predators = [{"x": 10, "y": 3, "mode": "miss"}]
	forest.apply_snapshot(burst)
	check(fawn._gait_mode == "sprint" and fawn._sprint_action, "Explicit sprint action did not engage sprint gait")
	var burst_ran: bool = false
	var burst_peak: float = 0.0
	for frame in 65:
		advance(1)
		burst_ran = burst_ran or fawn._resolve_active_pose() == "run"
		burst_peak = maxf(burst_peak, fawn._speed)
	check(burst_ran and burst_peak > 5.0, "2-tile sprint failed to gallop briskly (peak=%.2f)" % burst_peak)
	check(fawn.get_grid_pos().distance_to(Vector2(sprint_goal)) < 0.03, "2-tile sprint did not reach destination")

	# 3) Injury urgency is preserved on the immediate next 1-tile move (not clobbered by jump_dist < 1.65)
	fawn.react_to_injury("predator")
	check(fawn._hurry_move, "Injury did not set hurry flag")
	var post_hit := snapshot(3, Vector2i(6, 4), "move")
	post_hit.world.agent.energy = 40
	post_hit.world.startledUntilTick = 7
	forest.apply_snapshot(post_hit)
	check(fawn._gait_mode in ["sprint", "bound"] and fawn._sprint, "Post-injury move lost sprint urgency")
	advance(50)
	check(fawn.get_grid_pos().distance_to(Vector2(6, 4)) < 0.03, "Post-injury flee missed landing")
	print("Zero-lag threat sprint, 2-tile burst and post-injury urgency checked (burst peak %.2f m/s)" % burst_peak)

func test_meal() -> void:
	var cell := Vector2i(7,2)
	var plant := {"x":7,"y":2,"name":"野莓丛","food":2,"capacity":3}
	forest.apply_snapshot(snapshot(0,cell,"idle",[plant]))
	advance(35)
	var before: int = touches
	var eaten := plant.duplicate(true)
	eaten.food = 1
	var meal := snapshot(1,cell,"eat",[eaten])
	meal.events[0].effects = {"meal":{"source":"wild","hungerRelief":35}}
	meal.eventViews[0].meal = meal.events[0].effects.meal
	meal.eventViews[0].collected = true
	forest.apply_snapshot(meal)
	advance(8)
	forest.apply_snapshot(meal)
	advance(45)
	check(touches==before+1 and fawn._chew_weight>0.8,"Missing on-site bite or chew")
	advance(28)
	var visitor := snapshot(2,cell,"eat",[eaten])
	visitor.events[0].effects = {"meal":{"source":"visitor","hungerRelief":35}}
	visitor.eventViews[0].meal = visitor.events[0].effects.meal
	visitor.eventViews[0].collected = true
	forest.apply_snapshot(visitor)
	advance(55)
	check(touches==before+1 and fawn._base_pose=="eat","Visitor meal shook plant")
	print("On-site and visitor bites checked")

func check_lynx_coat(skin: MeshInstance3D) -> void:
	var found: int = 0
	for i in skin.mesh.get_surface_count():
		var source: Material = skin.mesh.surface_get_material(i)
		if source == null or source.resource_name not in ["Facial_Markings", "Winter_Coat"]:
			continue
		found += 1
		var material: ShaderMaterial = skin.get_active_material(i) as ShaderMaterial
		check(material != null, "Missing coat shader on " + source.resource_name)
		if material == null:
			continue
		var base: Texture2D = material.get_shader_parameter("markings") as Texture2D
		var fur: Texture2D = material.get_shader_parameter("fur") as Texture2D
		check(base != null and fur != null, "Missing lynx texture")
		check((base == fur) == (source.resource_name == "Winter_Coat"), "Mixed up lynx texture charts")
		var arrays: Array = skin.mesh.surface_get_arrays(i)
		check(arrays[Mesh.ARRAY_TEX_UV2] != null, "Missing wrap UVs on " + source.resource_name)
		if arrays[Mesh.ARRAY_COLOR] == null:
			check(false, "Missing fur blend weights")
			continue
		var low: float = 1.0
		var high: float = 0.0
		for color: Color in arrays[Mesh.ARRAY_COLOR]:
			low = minf(low, color.a)
			high = maxf(high, color.a)
		check(low < 0.05 and high > 0.95, "Lost fur blend range on " + source.resource_name)
	check(found == 2, "Lynx needs both face and body coat surfaces")


func test_lynx_gaits() -> void:
	var at := Vector2i(9,3)
	var state := snapshot(0,at,"idle")
	state.world.predators = [{"x":10,"y":3,"mode":"watch"}]
	forest.apply_snapshot(state)
	var cat: Node = forest._lynx
	var rig: Skeleton3D = cat.skeleton
	check(rig != null and cat.paws.size() == 4, "Lynx GLB missing its four paw chains")
	if rig == null:
		return
	var skins: Array[Node] = rig.find_children("*", "MeshInstance3D", true, false)
	check(skins.size() == 1 and skins[0].skin != null, "Lynx has no skinned coat")
	if skins.size() == 1:
		check_lynx_coat(skins[0] as MeshInstance3D)
	check(cat.iris != null and cat.iris.emission_energy_multiplier == 0.0, "Missing daylight iris")
	var sniff: float = 0.0
	for frame in 120:
		cat.animate(forest,DT)
		sniff = maxf(sniff,cat.sniff_w)
	check(sniff>0.5,"No scent sampling during watch")
	for paw: int in cat.paws:
		# The pad lies 6 cm below the ankle in local coordinates.
		var pad: Vector3 = rig.get_bone_global_pose(paw) * (Vector3.DOWN * 0.06)
		check(absf(pad.y) < 0.01, "Lynx paw not grounded at rest")
	var stride_range: float = 0.0
	state.world.tick = 1
	state.world.predators = [{"x":10,"y":2,"mode":"retreat","steppedAtTick":1}]
	forest.apply_snapshot(state)
	var bound: float = 0.0
	for frame in 80:
		cat.animate(forest,DT)
		bound = maxf(bound,cat.bound_w)
		var forepaw: Transform3D = rig.get_bone_global_pose(cat.paws[0])
		stride_range = maxf(stride_range, absf(forepaw.origin.z - 0.26))
	check(stride_range > 0.08, "Retreat did not drive the lynx skeleton")
	check(bound>0.35 and cat.position.distance_to(cat.target)<0.05,"Missing lynx retreat or wrong landing")
	print("Checked lynx scent sampling and bounding retreat")

func tail_height(rig: Skeleton3D, base: int, tip: int) -> float:
	# Sample the end of the black brush in the tip bone's local frame.
	var end: Vector3 = rig.get_bone_global_pose(tip) * Vector3(0, 0.087, -0.054)
	return end.y - rig.get_bone_global_pose(base).origin.y


func test_lynx_tail() -> void:
	var state: Dictionary = snapshot(10, Vector2i(9, 3), "idle")
	state.world.predators = [{"x":10, "y":2, "mode":"patrol"}]
	forest.apply_snapshot(state)
	var cat: Node = forest._lynx
	var rig: Skeleton3D = cat.skeleton
	if rig == null:
		return # Already reported by test_lynx_gaits.
	var base: int = rig.find_bone("Tail")
	var mid: int = rig.find_bone("TailMid")
	var tip: int = rig.find_bone("TailTip")
	if base < 0 or mid < 0 or tip < 0:
		check(false, "Missing lynx tail bones")
		return
	check(rig.get_bone_parent(tip) == mid and rig.get_bone_parent(mid) == base, "Broken lynx tail chain")
	state.world.tick = 11
	state.world.predators[0].y = 3
	forest.apply_snapshot(state)
	var raised: float = 0.0
	for frame in 75:
		cat.animate(forest, DT)
		raised = maxf(raised, tail_height(rig, base, tip))
	check(raised > 0.23, "Lynx did not lift its brush on patrol")
	state.world.tick = 12
	state.world.predators[0].mode = "stalk"
	forest.apply_snapshot(state)
	var previous: Quaternion = rig.get_bone_pose_rotation(tip)
	var left: float = INF
	var right: float = -INF
	var largest: float = 0.0
	for frame in 200:
		cat.animate(forest, DT)
		var current: Quaternion = rig.get_bone_pose_rotation(tip)
		largest = maxf(largest, previous.angle_to(current))
		previous = current
		if frame >= 35:
			var yaw: float = current.get_euler().y
			left = minf(left, yaw)
			right = maxf(right, yaw)
	var low: float = tail_height(rig, base, tip)
	check(low < 0.12, "Tail remained upright while stalking")
	check(right - left > 0.15 and largest < 0.25, "Tail tip frozen or snapping")
	print("Lynx tail lift %.3f m, stalking %.3f m, tip range %.3f rad" % [raised, low, right - left])


func test_strikes() -> void:
	for hit in [false,true]:
		var at := Vector2i(9,3)
		var start := snapshot(0,at,"idle")
		start.world.predators = [{"x":10,"y":3,"mode":"stalk"}]
		forest.apply_snapshot(start)
		var cat: Node = forest._lynx
		var step := snapshot(1,at if hit else at+Vector2i.UP,"rest" if hit else "move")
		step.world.predators = [{"x":10,"y":3,"mode":"pounce" if hit else "miss"}]
		step.events[0].effects = {"predator":{"healthLoss":18,"energyLoss":14}} if hit else {"predatorMiss":{"x":9,"y":3}}
		forest.apply_snapshot(step)
		var marks: int = forest._claw_slashes.size()
		var shook: bool = false
		var rig: Skeleton3D = cat.skeleton
		var jaw: int = rig.find_bone("Jaw")
		if jaw < 0 or rig.get_bone_parent(jaw) != rig.find_bone("Head"):
			check(false, "Missing hinged lynx mandible")
			return
		var opened: bool = false
		var clasped: bool = false
		var closed: bool = false
		var pulled: bool = false
		var released: bool = false
		var recoil: float = 0.0
		for frame in 100:
			advance(1)
			cat.animate(forest,DT)
			var angle: float = rig.get_bone_pose_rotation(jaw).get_angle()
			opened = opened or (angle > 0.54 and not cat.strike_impacted)
			clasped = clasped or cat.capture.grasp > 0.8
			closed = closed or (cat.strike_impacted and clasped and angle < 0.17 and cat.capture.bite > 0.9)
			pulled = pulled or (closed and cat.capture.tug > 0.7)
			released = released or (pulled and angle > 0.24)
			recoil = maxf(recoil, fawn._recoil_offset.length())
			shook = shook or cat.miss_time > 0.0
			if frame==9:
				forest.apply_snapshot(step)
			var pos: Vector3 = cat.body_root.global_position
			check(not forest.solids.blocked(Vector2(pos.x,pos.z)),"Body crossed solid during strike")
		check(opened and rig.get_bone_pose_rotation(jaw).get_angle() < 0.01, "Jaw did not open and reset")
		check(clasped == hit and closed == hit and pulled == hit and released == hit, "Incorrect grip sequence")
		check((recoil > 0.2) == hit, "Release recoil did not match hit")
		check(shook != hit,"Miss reaction did not match strike outcome")
		check(cat.strike_impacted,"Strike animation missing")
		check(forest._claw_slashes.size()-marks == int(hit),"Repeated or fabricated hit")
		check(cat.strike_point.distance_to(forest.grid_to_walk_3d(at.x,at.y))<0.05,"Homing strike")
		print("Verified single strike, hit = ",hit)

func test_same_tick_pursuit() -> void:
	var state: Dictionary = snapshot(30, Vector2i(9, 3), "rest")
	state.world.predators = [{"x":11, "y":3, "mode":"stalk"}]
	forest.apply_snapshot(state)
	var cat: Node = forest._lynx
	var start_pos: Vector3 = cat.position
	var near: Dictionary = state.duplicate(true)
	near.world.predators[0].x = 10
	near.predatorPulse = {"seq":1, "tick":30}
	forest.apply_snapshot(near)
	check(cat.position.is_equal_approx(start_pos), "Pulse teleported the lynx")
	for frame in 42:
		advance(1)
		cat.animate(forest, DT)
	check(cat.position.distance_to(cat.target) < 0.05, "Lynx failed to close distance")
	var hit: Dictionary = near.duplicate(true)
	hit.world.predators[0].mode = "pounce"
	hit.predatorPulse = {"seq":2, "tick":30, "predator":{"healthLoss":14, "energyLoss":10}}
	var marks: int = forest._claw_slashes.size()
	forest.apply_snapshot(hit)
	for frame in 75:
		advance(1)
		cat.animate(forest, DT)
		if frame == 6 or frame == 35:
			forest.apply_snapshot(near)
			forest.apply_snapshot(hit)
	check(cat.last_pulse_seq == 2 and cat.strike_impacted, "Lost same-tick impact")
	check(forest._claw_slashes.size() == marks + 1, "Duplicate pulse replayed a hit")
	var client: CoreClient = CoreClient.new()
	client._handle_sse_frame("event: tick\ndata: " + JSON.stringify(hit))
	client._handle_sse_frame("event: tick\ndata: " + JSON.stringify(near))
	check(client._pulse_seq(client.last_snapshot) == 2, "Stale snapshot rewound live health")
	check(client._older_than_live_state(state), "Late pre-pulse response accepted")
	client._handle_sse_frame("event: snapshot\ndata: " + JSON.stringify(state))
	check(client._pulse_seq(client.last_snapshot) == 0, "Fresh connection inherited old pulse")
	client.free()
	var hud: StorybookHUD = StorybookHUD.new()
	root.add_child(hud)
	hud.setup()
	var entries: Array = []
	for i in 25:
		entries.append({"tick":6+i, "seq":0, "summary":"休息"})
	near.journalViews = entries
	hud.apply_snapshot(near)
	hud._open_drawer("journal")
	var sig: String = hud._drawer_signature("journal")
	hit.journalViews = entries.slice(1)
	hit.journalViews.append({"tick":30, "seq":2, "actionLabel":"遭遇山猫", "summary":"精力-10，健康-14"})
	hit.annualView = {"year": 2, "tickInYear": 45, "yearProgress": 0.12, "ageStage": "yearling", "ageLabel": "亚成林鹿"}
	hit.timeRhythmView = {"dayNumber": 2, "stepInDay": 12, "phase": "late_afternoon", "phaseLabel": "午后日斜", "approachingNight": true, "cue": "第 2 天·午后日斜（太阳西沉，距黄昏 2 步、距天黑 6 步）"}
	hit.territoryView = {
		"inVerifiedSafe": true,
		"nearPredatorHotspot": false,
		"verifiedSafe": [{"summary": "避风石凹(7,4)｜脚下｜安稳休息 3 次，0 次遇猫"}],
		"predatorHotspots": [{"summary": "岩洞口(16,3)｜东 9 格｜曾遇山猫 3 次（被咬 1 次）"}],
	}
	hit.thinking = {
		"enabled": true,
		"metaGeneration": 3,
		"metaActive": [{"id": "m1", "statement": "黄昏残血优先回安全区休整", "category": "routine_habitat"}],
		"active": [{"statement": "夜晚山猫更活跃，宜在安全区安眠", "confidence": 0.9, "scope": "routine"}],
	}
	hud.apply_snapshot(hit)
	check(hud._status_label.text.contains("第 2 天") and hud._status_label.text.contains("午后日斜"), "HUD status pill missing timeRhythmView dayNumber/phaseLabel")
	check(sig != hud._drawer_signature("journal"), "Full journal skipped same-tick injury")
	check(hud._last_drawer_sig == hud._drawer_signature("journal"), "Open journal failed to refresh")
	hud._open_drawer("deer")
	hud._open_drawer("archive")
	check(hud._codex_category_zh("routine_habitat") == "作息栖息", "Missing routine_habitat label")
	hud.queue_free()
	print("Checked same-tick approach, single impact, stale snapshots and full journal")


func test_recenter_camera_guard() -> void:
	forest.apply_snapshot(snapshot(40, Vector2i(8, 3), "idle"))
	advance(8)
	# Simulate stuck drag + tilted orbit + zoomed out before clicking Recenter
	forest._is_left_dragging = true
	forest._drag_moved = true
	forest._is_orbit_dragging = true
	forest._cam_yaw = 1.65
	forest._cam_pitch = -0.82
	forest._cam_dist = 20.0
	forest._cam_target_dist = 20.0
	forest._cam_target = Vector3(45.0, 0.5, 22.0)
	forest._auto_follow = false

	forest.recenter_camera()
	check(forest._auto_follow, "Recenter did not re-enable auto follow")
	check(not forest._is_left_dragging and not forest._is_orbit_dragging and not forest._drag_moved, "Recenter failed to clear stuck drag flags")
	check(absf(forest._cam_yaw - ForestWorld3D.DEFAULT_CAM_YAW) < 0.001, "Recenter did not reset yaw")
	check(absf(forest._cam_pitch - ForestWorld3D.DEFAULT_CAM_PITCH) < 0.001, "Recenter did not reset pitch")
	check(absf(forest._cam_dist - ForestWorld3D.FOLLOW_DISTANCE) < 0.001, "Recenter did not reset distance")
	var expected_target: Vector3 = fawn.get_world_pos() + Vector3.UP * ForestWorld3D.FOLLOW_HEIGHT
	check(forest._cam_target.distance_to(expected_target) < 0.05, "Recenter did not snap target onto fawn")

	# Trailing macOS pan inertia right after recenter must be ignored
	var inertia := InputEventPanGesture.new()
	inertia.delta = Vector2(1.4, -0.9)
	forest._unhandled_input(inertia)
	check(forest._auto_follow, "Trailing pan inertia broke recenter auto-follow")
	check(forest._cam_target.distance_to(expected_target) < 0.05, "Trailing pan inertia drifted recenter target")

	# Stuck left-drag without left button held must self-heal without drifting camera
	forest._is_left_dragging = true
	forest._drag_moved = true
	var drift_motion := InputEventMouseMotion.new()
	drift_motion.button_mask = 0
	drift_motion.relative = Vector2(120.0, -80.0)
	forest._unhandled_input(drift_motion)
	check(not forest._is_left_dragging and forest._auto_follow, "Released mouse motion failed to clear stuck drag")
	check(forest._cam_target.distance_to(expected_target) < 0.05, "Stuck drag drifted camera on hover")

	# After guard window expires, deliberate pan works again
	for _i in range(20):
		forest._update_camera(DT)
	var deliberate_pan := InputEventPanGesture.new()
	deliberate_pan.delta = Vector2(1.0, 0.0)
	forest._unhandled_input(deliberate_pan)
	check(not forest._auto_follow, "Deliberate pan after guard failed to release auto-follow")
	print("Checked recenter snap, stuck-drag self-heal and pan inertia guard")


func test_v4_world_clock_sun_and_hud() -> void:
	# 1) Continuous solar elevation & azimuth arc driven by clockView
	var morning := snapshot(50, Vector2i(8, 3), "idle")
	morning.environmentView = {"season": "spring", "daylight": "day", "weather": "clear", "wind": "west", "cottageLampOn": false}
	morning.clockView = {
		"worldTimeMinutes": 450, "year": 1, "season": "spring", "seasonLabel": "春日",
		"dayInSeason": 6, "daysPerSeason": 8, "dayOfYear": 6, "daysPerYear": 32,
		"calendarDay365": 68, "solarTerm": "谷雨", "hour": 7, "minute": 30, "timeText": "07:30",
		"hourOfDay": 7.5, "solarElevation": 0.30, "daylight": "day", "phase": "dawn", "phaseLabel": "清晨",
		"approachingNight": false, "ambientTempC": 12, "feltTempC": 12, "manualOverride": false,
		"sleeping": false, "timeScale": 1, "realSecondsPerGameDay": 150,
	}
	forest.apply_snapshot(morning)
	for _i in range(80):
		forest._update_atmosphere(DT)
	var morning_rot: Vector3 = forest._sun_light.rotation_degrees

	var noon := morning.duplicate(true)
	noon.clockView.hour = 13
	noon.clockView.minute = 0
	noon.clockView.timeText = "13:00"
	noon.clockView.hourOfDay = 13.0
	noon.clockView.solarElevation = 0.88
	noon.clockView.ambientTempC = 17
	noon.clockView.feltTempC = 17
	forest.apply_snapshot(noon)
	for _i in range(120):
		forest._update_atmosphere(DT)
	var noon_rot: Vector3 = forest._sun_light.rotation_degrees
	check(noon_rot.x < morning_rot.x - 10.0, "Noon sun pitch should be steeper than morning (%s vs %s)" % [noon_rot, morning_rot])
	check(noon_rot.y < morning_rot.y - 20.0, "Sun azimuth should travel east->west from morning to noon (%s vs %s)" % [noon_rot, morning_rot])

	var midnight := morning.duplicate(true)
	midnight.environmentView.daylight = "night"
	midnight.clockView.hour = 23
	midnight.clockView.minute = 30
	midnight.clockView.timeText = "23:30"
	midnight.clockView.hourOfDay = 23.5
	midnight.clockView.solarElevation = -0.82
	midnight.clockView.daylight = "night"
	midnight.clockView.ambientTempC = -4
	midnight.clockView.feltTempC = 1
	midnight.clockView.sleeping = true
	midnight.clockView.timeScale = 4
	forest.apply_snapshot(midnight)
	for _i in range(160):
		forest._update_atmosphere(DT)
	check(forest._night_blend > 0.75, "Midnight clockView should smoothly darken to night (%f)" % forest._night_blend)

	# 2) HUD displays Year / Season / Solar Term / HH:MM / °C and sleep fast-forward state
	var hud: StorybookHUD = StorybookHUD.new()
	root.add_child(hud)
	hud.setup()
	hud.apply_snapshot(noon)
	check(hud._status_label.text.contains("第 1 年") and hud._status_label.text.contains("谷雨") and hud._status_label.text.contains("13:00") and hud._status_label.text.contains("17°C"), "HUD missing V4.0 calendar/time/temperature: " + hud._status_label.text)
	hud.apply_snapshot(midnight)
	check(hud._status_label.text.contains("安全区安眠中（×4）") and hud._status_label.text.contains("-4°C"), "HUD missing sanctuary sleep fast-forward indicator: " + hud._status_label.text)
	hud._open_drawer("deer")
	hud._open_drawer("archive")
	hud.queue_free()
	print("Checked V4.0 continuous solar arc, calendar/temperature HUD and sanctuary sleep badge")


func _run() -> void:
	forest = ForestWorld3D.new()
	root.add_child(forest)
	forest.setup(ThemeDB.fallback_font)
	forest.set_audio_active(false)
	fawn = forest._fawn
	fawn.branch_contact.connect(func(_p): touches += 1)
	fawn.water_contact.connect(func(_p, _s): splashes += 1)
	fawn.footstep_triggered.connect(func(kind, _p, _s):
		steps += 1
		if kind == "water":
			wet_steps += 1
	)
	test_branches("yearling")
	test_branches("stag")
	test_branches()
	test_other_actions()
	test_crossing(3)
	test_crossing(2)
	test_follow_and_rise()
	test_seasons()
	test_weather_history()
	test_ground_traces()
	test_solids_and_map()
	test_hazard_pick()
	test_hazard_reactions()
	print("Water contacts ", splashes, " / ", wet_steps)
	test_drinking()
	test_trunk_detour()
	test_meal()
	test_senses_and_gaits()
	test_sprint_and_zero_lag_gait()
	test_lynx_gaits()
	test_lynx_tail()
	test_strikes()
	test_same_tick_pursuit()
	test_recenter_camera_guard()
	test_v4_world_clock_sun_and_hud()
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--passages="):
			test_passage_maps(arg.trim_prefix("--passages="))
	forest.queue_free()
	for i in range(6):
		await process_frame
	quit(1 if failed else 0)
