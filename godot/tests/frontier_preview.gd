extends SceneTree

# Model-only 3D study. This scene has its own ecological clock and test animal.
# It never creates a controller, reads a save or issues an agent action.
const Wildlife = preload("res://tests/frontier_wildlife.gd")
const LAST_STEP: int = 479
const Forest = preload("res://tests/frontier_range.gd")
const CAMERAS: Array[Vector4] = [
	Vector4(21, 6, -0.94, 8.4), Vector4(31, 5, 2.68, 43),
	Vector4(5, 13, 0.0, 12), Vector4(29, 14, 0.46, 14),
	Vector4(18, 9, 0.12, 78),
	Vector4(372, -105, 0.1, 38), Vector4(-748, 468, -0.68, 46),
	Vector4(1326, 1652, -2.24, 34), Vector4(-1970, -1908, 1.43, 42)
]
var forest: Forest
var wildlife: Wildlife
var sites: Dictionary[String,Dictionary] = {}
var watching: Dictionary = {}
var hideouts: Dictionary[String,Dictionary] = {}
var refuge_index: int = -1
var settle_after: float = -1.0
var retreat_to: Vector2 = Vector2.INF
var data: Dictionary
var residents: Array[Node3D] = []
var sprouts: Array[Node3D] = []
var paths: Array[Curve3D] = []
var stock: Array[Dictionary] = []
var moment: int = 0
var sun_offset: int = 0
var track_hunter: bool = false
var playing: bool = true
var elapsed: float = 0
var recording: bool = false
var failed: bool = false
var walking: bool = false
var demo_x: int = 20
var goal_x: int = 26
var walk_tick: int = 0


func _initialize() -> void:
	call_deferred("_run")


func _run() -> void:
	var args: PackedStringArray = OS.get_cmdline_user_args()
	data = JSON.parse_string(FileAccess.get_file_as_string(args[0]))
	var out: String = ""
	for argument in args:
		if argument.begins_with("--out="):
			out = argument.trim_prefix("--out=")
	recording = not out.is_empty() or args.has("--check") or args.has("--bench")
	forest = Forest.new()
	forest.configure(data.seed)
	root.add_child(forest)
	forest.setup(ThemeDB.fallback_font, args.has("--light"))
	forest.set_audio_active(not recording)
	for p: Dictionary in data.world.places:
		if p.capacity > 0 and not p.has("hazard"):
			stock.append(p)
	_snapshot(0)
	forest.start_stream()
	wildlife = Wildlife.new(forest)
	for c: Dictionary in forest._critters:
		if c.type == "squirrel":
			c.node.hide()
	forest._critters = forest._critters.filter(func(item:Dictionary)->bool: return item.type != "squirrel")
	for i in 4:
		var squirrel: Node3D = forest._lib.instantiate("squirrel_3d")
		forest.add_child(squirrel)
		squirrel.scale = Vector3.ONE * 1.40
		residents.append(squirrel)
		paths.append(Curve3D.new())
		var home: Array = data.frames[0][3][i]
		var pt: Vector2 = forest.grid_to_world_xz(home[0],home[1]) + Vector2(-0.63,0.91)
		var sprout: Node3D = forest._place_model("oak_tree_3d", forest, pt.x, pt.y, 40.0, 0.19, 0.03)
		sprouts.append(sprout)
	_set_time(15)
	_view(0)
	if recording:
		forest.set_process(false)
		forest._fawn.set_process(false)
		if args.has("--check"):
			_verify()
		elif args.has("--bench"):
			await _benchmark()
		else:
			DirAccess.make_dir_recursive_absolute(out)
			await _capture(out,args.has("--movie"))
		forest.queue_free()
		await process_frame
		quit(1 if failed else 0)
	else:
		root.title = "DeerLive · 林地推演    F1–F6 兽群与险地    F7–F10 狼 熊 豹 虎    H 藏身所    G 就近躲藏    N 昼夜    E 接近    Q 退回    1–9 森林    X 出谷    T 换季    M 静音    Esc 退出"
		root.window_input.connect(_controls)


func _snapshot(step: int, pos: Vector2 = Vector2.INF, action: String = "move") -> void:
	settle_after = -1.0
	if not pos.is_finite():
		pos = Vector2(demo_x,6)
	data.world.tick = step
	data.world.agent = {"x":pos.x,"y":pos.y,"health":wildlife.health if wildlife else 100,
		"energy":wildlife.energy if wildlife else 90,"hunger":35}
	forest.apply_snapshot({"world":data.world,"terrainView":data.terrainView,"passageView":data.passageView,
		"growthStage":"yearling","simulation":{"running":true},
		"events":[{"tick":step,"action":{"type":action}}],"eventViews":[{"tick":step,"actionType":action}]})
	forest._fawn._bubble.hide()
	if not residents.is_empty():
		forest._sync_places_from_list(data.world.places, moment)


func _view(i: int) -> void:
	track_hunter = false
	watching = {}
	retreat_to = Vector2.INF
	var pose: Vector4 = CAMERAS[i]
	forest.focus_cell(pose.x,pose.y)
	forest._cam_yaw = pose.z
	forest._cam_pitch = [-0.20,-0.56,-0.23,-0.23,-0.64,-0.42,-0.50,-0.33,-0.40][i]
	forest._env_res.fog_depth_begin = 68 if i==4 else 42
	forest._env_res.fog_depth_end = 180 if i==4 else 128
	forest._cam_target_dist = pose.w
	forest._cam_dist = pose.w
	if i == 0:
		forest._auto_follow = true
		forest._cam_target = forest._fawn.get_world_pos() + Vector3.UP * 0.69
	forest._update_camera(0.1)


# Keep the visible light and the leopard's activity on the same clock.
# N changes the local light phase without seeking, respawning or moving deer.
func _daylight() -> void:
	var hour: int = posmod(moment+sun_offset,48)
	forest._target_daylight = "night" if hour>=32 else ("dusk" if hour>=25 else "day")


func _set_time(t: int) -> void:
	moment = t
	_daylight()
	elapsed = 0
	var state: Array = data.frames[t]
	forest._target_season = state[0]
	forest._target_weather = state[1]
	forest.season_at(t)
	for i in stock.size():
		stock[i].food = state[2][i]
	forest._sync_places_from_list(data.world.places, t)
	for i in residents.size():
		var a: Array = state[3][i]
		var b: Array = data.frames[mini(t+1,LAST_STEP)][3][i]
		var start: Vector2 = forest.home.landing(Vector2(a[0],a[1]))
		var goal: Vector2 = forest.home.landing(Vector2(b[0],b[1]))
		sprouts[i].visible = a[5] > 0
		var curve: Curve3D = paths[i]
		curve.clear_points()
		curve.add_point(forest.grid_to_walk_3d(start.x,start.y))
		if start != goal:
			for p: Vector2 in forest.home.path(start,goal):
				curve.add_point(forest.grid_to_walk_3d(p.x,p.y))
	_pose_residents(0.0)


func _pose_residents(progress: float) -> void:
	for i in residents.size():
		var sq: Node3D = residents[i]
		var path: Curve3D = paths[i]
		if path.point_count < 2:
			sq.position = path.get_point_position(0)
			sq.rotation.x = 0.08 * sin(forest._time * 3.3 + i)
			continue
		var d: float = path.get_baked_length()*progress
		var pos: Vector3 = path.sample_baked(d)
		var dir: Vector3 = path.sample_baked(d+0.04) - path.sample_baked(d-0.04)
		sq.rotation.y = atan2(dir.x,dir.z)
		sq.rotation.x = 0.24 + 0.12 * sin(d*10)
		pos.y = forest.sample_walk_height(pos.x,pos.z) + 0.11 * absf(sin(d*5.5))
		sq.position = pos


func _controls(e: InputEvent) -> void:
	if not (e is InputEventKey and e.pressed and not e.echo):
		return
	if e.keycode >= KEY_F1 and e.keycode <= KEY_F10:
		_watch(e.keycode-KEY_F1)
	elif e.keycode in [KEY_W,KEY_A,KEY_S,KEY_D]:
		track_hunter = false
	elif e.keycode==KEY_H:
		_watch_refuge((refuge_index+1)%Wildlife.Refuges.KINDS.size())
	elif e.keycode==KEY_G:
		_seek_cover()
	elif e.keycode==KEY_N:
		sun_offset = (0 if forest._target_daylight=="night" else 32)-moment
		_daylight()
	elif e.keycode==KEY_E and not watching.is_empty():
		if watching.has("face"):
			_enter(watching,true)
		else:
			_approach()
	elif e.keycode==KEY_Q:
		_withdraw()
	elif e.keycode==KEY_M:
		forest._audio.set_muted(not forest._audio.is_muted())
	elif e.keycode >= KEY_1 and e.keycode <= KEY_9:
		_view(e.keycode - KEY_1)
	elif e.keycode == KEY_SPACE:
		if moment >= LAST_STEP:
			_set_time(0)
			playing = true
		else:
			playing = not playing
	elif e.keycode == KEY_T:
		var season_view: int = (floori(moment / 96.0) + 1) % 5
		_set_time([15,115,256,319,445][season_view])
	elif e.keycode == KEY_B:
		forest.sample_fruit(forest._cover_key)
	elif e.keycode == KEY_X:
		_start_walk(true)
	elif e.keycode == KEY_R:
		_start_walk()
	elif e.keycode == KEY_ESCAPE:
		quit()


func _start_walk(long_walk: bool = false) -> void:
	demo_x = 36 if long_walk else 20
	goal_x = 67 if long_walk else 26
	forest.clearance_at(Vector2i(demo_x,6))
	# Discontinuous tick identifies a new diagnostic replay to the actor.
	walk_tick += 10
	_snapshot(walk_tick)
	_view(0)
	walking = true


func _advance(dt: float) -> void:
	if walking and not forest._fawn.is_moving() and forest._fawn._footpath.is_empty():
		if demo_x < goal_x:
			demo_x += 1
			forest.clearance_at(Vector2i(demo_x,6))
			walk_tick += 1
			_snapshot(walk_tick)
		else:
			walking = false
	if playing and moment < LAST_STEP:
		elapsed += dt
		if elapsed >= 1.15:
			_set_time(moment+1)
		_pose_residents(elapsed/1.15)
	wildlife.advance(moment*1.15+elapsed,dt)
	# The E/G preview settles only on actual arrival. This is a local pose,
	# with no recovery, model input or extra simulation tick.
	if settle_after>=0.0 and not wildlife.hidden_in.is_empty() and not forest._fawn.is_moving() and forest._fawn._footpath.is_empty():
		settle_after -= dt
		if settle_after<=0.0:
			settle_after = -1.0
			forest._fawn._set_backend_pose("rest",0.0)
	if track_hunter:
		_follow_hunter()
	forest._fawn._bubble.hide()


func _process(dt: float) -> bool:
	if is_instance_valid(forest) and not recording and residents.size()==4:
		_advance(dt)
	return false


func _step(dt: float) -> void:
	_advance(dt)
	forest._fawn._process(dt)
	forest._process(dt)


func _verify() -> void:
	var broken: int = 0
	var crossings: int = 0
	for e: Array in data.edges:
		var start: Vector2 = forest.solids.landing(Vector2(e[0],e[1]))
		var goal: Vector2 = forest.solids.landing(Vector2(e[2],e[3]))
		var points: Array[Vector2] = forest.solids.path(start,goal)
		var ok: bool = not points.is_empty() and points.back().distance_to(goal)<0.01
		var prev: Vector2 = start
		for p in points:
			if not forest.solids._clear((prev+Vector2.ONE*0.5)*3,(p+Vector2.ONE*0.5)*3):
				ok = false
			prev = p
		if not ok:
			if broken < 8:
				print("Blocked ", e)
			broken += 1
		if (e[0]==21 and e[2]==22) or (e[1]==8 and e[3]==9):
			crossings += 1
	print("Physical clearance: ", data.edges.size()-broken, "/",data.edges.size()," adjacency pairs, ",crossings," region crossings")
	var rev: int = forest.solids.revision
	_start_walk()
	var prior: Vector3 = forest._fawn.get_world_pos()
	var longest: float = 0
	for i in 900:
		_step(1.0/30)
		var current: Vector3 = forest._fawn.get_world_pos()
		longest = maxf(longest, prior.distance_to(current))
		prior = current
		if not walking:
			print("Walk frames ",i,"  largest frame displacement ",longest)
			break
	var arrival: float = forest._fawn.get_grid_pos().distance_to(forest.solids.landing(Vector2(26,6)))
	print("Walk across old edge, offset in cells: ",arrival)
	for t: int in [107, 274, 321, LAST_STEP]:
		_set_time(t)
		forest._update_atmosphere(0.4)
		print("Ecology ",t," ",forest._target_season,"  seedlings ",sprouts.filter(func(n:Node3D)->bool: return n.visible).size())
	failed = longest>0.35 or broken>0 or walking or arrival>0.03 or rev!=forest.solids.revision or not sprouts[2].visible
	var key: InputEventKey = InputEventKey.new()
	key.pressed = true
	for k: int in [KEY_2,KEY_3,KEY_4,KEY_5,KEY_1,KEY_T,KEY_SPACE]:
		key.keycode = k
		_controls(key)
	var paused_at: int = moment
	_advance(2.0)
	if not forest._auto_follow or paused_at != 15 or moment != paused_at or playing:
		failed = true
	print("Camera, season and pause controls ", "FAILED" if failed else "OK")
	_verify_stream()
	_verify_wildlife()
	_verify_hunters()
	_verify_refuges()


func _capture(out: String, movie: bool) -> void:
	for i in 12:
		_step(0.1)
	if OS.get_cmdline_user_args().has("--refuges"):
		await _capture_refuges(out,movie)
		return
	if OS.get_cmdline_user_args().has("--hunters"):
		await _capture_hunters(out,movie)
		return
	if OS.get_cmdline_user_args().has("--wildlife"):
		await _capture_wildlife(out,movie)
		return
	if movie:
		_start_walk(OS.get_cmdline_user_args().has("--long"))
		var after: int = 0
		for frame in (2300 if goal_x > 26 else 480):
			if not walking:
				after += 1
				if after>24:
					break
			_step(1.0/30)
			await process_frame
			await RenderingServer.frame_post_draw
			root.get_texture().get_image().save_jpg(out.path_join("frame%03d.jpg"%frame),0.94)
		return
	for i in 11:
		if i == 7:
			_set_time(15)
			for n in 12:
				forest._update_atmosphere(0.7)
		if i in [5,6]:
			_set_time(266 if i==5 else 319)
			for n in 12:
				forest._update_atmosphere(0.7)
			forest._update_foliage_sway(0.03)
		_view(i if i<5 else (2 if i<7 else i-2))
		forest.stream_at(Vector2(forest._cam_target.x,forest._cam_target.z),true)
		for n in 28:
			_step(0.026)
		for n in 4:
			await process_frame
		await RenderingServer.frame_post_draw
		root.get_texture().get_image().save_jpg(out.path_join("grove%d.jpg"%i),0.98)


func _fingerprint(key: Vector2i) -> int:
	var patch: Node3D = forest.ranges[key]
	var arrays: Array = patch.get_child(0).mesh.surface_get_arrays(0)
	return hash([arrays[Mesh.ARRAY_VERTEX],arrays[Mesh.ARRAY_NORMAL],forest._trees(key)])


func _verify_stream() -> void:
	_start_walk(true)
	var prior: Vector3 = forest._fawn.get_world_pos()
	var jump: float = 0.0
	var bad: int = 0
	var inspected: int = 0
	var occluded: int = 0
	for i in 4300:
		_step(1.0/30.0)
		var here: Vector3 = forest._fawn.get_world_pos()
		jump = maxf(jump,here.distance_to(prior))
		if not forest.solids._clear(Vector2(prior.x,prior.z),Vector2(here.x,here.z)):
			bad += 1
		if forest.solids != forest.home:
			inspected += 1
			if forest.solids.grid.region.size != Vector2i.ONE*161:
				failed = true
		for trees: Forest.Canopy in forest._near_trees:
			if not trees._views.is_empty():
				occluded += 1
				break
		prior = here
		if not walking:
			break
	var miss: float = forest._fawn.get_grid_pos().distance_to(forest.solids.landing(Vector2(goal_x,6)))
	print("Long walk end ",prior," missing cells ",miss," max frame travel ",jump," blocked frames ",bad," local frames ",inspected," peak stream ms ",forest.max_work_us*0.001)
	print("Follow frames with individual tree fades ",occluded)
	if occluded == 0 or walking or miss > 0.03 or jump > 0.35 or bad > 0 or inspected == 0:
		failed = true
	var first: Vector2 = Vector2(-321.4,214.7)
	var key: Vector2i = Vector2i((first/Forest.SIDE).floor())
	forest.stream_at(first,true)
	# Reverse while distant batches are pending. A cancelled job must never
	# repopulate a region that has already been released.
	for i in 24:
		forest.stream_at(first + Vector2(49 if i%2 else -49, 0))
		if forest.ranges.size()>49 or forest.understory.size()>25:
			failed = true
	forest.stream_at(first,true)
	var original: int = _fingerprint(key)
	var handle: WeakRef = weakref(forest.ranges[key])
	var harvested: Vector2i = Forest.UNSET
	for tile: Vector2i in forest.understory:
		if forest.sample_fruit(tile):
			harvested = tile
			break
	if harvested == Forest.UNSET or forest.sample_fruit(harvested):
		failed = true
		return
	var samples: Array = []
	for i in 9:
		var target: Vector2 = Vector2(-5600.0 + 1400.0*i, 5200.0 if i%2 else -5200.0)
		forest.stream_at(target,true)
		if forest.ranges.size()!=49 or forest.understory.size()!=25 or handle.get_ref()!=null:
			failed = true
		samples.append(roundi(OS.get_static_memory_usage()/1048576.0))
	forest.stream_at(first,true)
	var same: bool = original == _fingerprint(key)
	var fruit: Node3D = forest.understory[harvested].get_node("Fruit")
	if fruit.visible:
		failed = true
	forest.stream_at(Vector2(4890,-5110),true)
	_set_time(moment+Forest.RECOVERY)
	forest.stream_at(first,true)
	var grown: bool = forest.understory[harvested].get_node("Fruit").visible
	if not grown or not forest._fruit_due.is_empty():
		failed = true
	print("Harvest survived unload, regrowth after ",Forest.RECOVERY," steps: ",grown)
	var seams: int = 0
	for k: Vector2i in forest.ranges:
		var a: Array = forest.ranges[k].get_child(0).mesh.surface_get_arrays(0)
		for dir: Vector2i in [Vector2i.RIGHT,Vector2i.DOWN]:
			if not forest.ranges.has(k+dir):
				continue
			var b: Array = forest.ranges[k+dir].get_child(0).mesh.surface_get_arrays(0)
			var width: int = Forest.SEG + 1
			for j in width:
				var index: int = j * width if dir.x else j
				var end: int = index + Forest.SEG*(1 if dir.x else width)
				for field: int in [Mesh.ARRAY_VERTEX, Mesh.ARRAY_NORMAL, Mesh.ARRAY_COLOR, Mesh.ARRAY_TEX_UV2]:
					if a[field][end] != b[field][index]:
						failed = true
				seams += 1
	print("Streaming checks: ",seams," seam samples, identical return ",same,", active ",forest.ranges.size(),"+",forest.understory.size(),", loaded ",forest.built,", retired ",forest.retired,", static memory MiB ",samples)
	if not same or forest.built-forest.retired != 74 or seams != 2772:
		failed = true
	# Take a camera cut while the actor is outside; then restore its local view.
	_view(8)
	if forest._range_key.x > -100 or forest._range_key.y > -100:
		failed = true
	_view(0)
	_start_walk()
	if forest.solids != forest.home or not forest._auto_follow:
		failed = true
	print("3D frontier ", "FAILED" if failed else "OK")


# Measure actual wall time in a Metal window, not the synthetic fixed-fps delta.
func _benchmark() -> void:
	for view: int in [0,8]:
		_view(view)
		forest.stream_at(Vector2(forest._cam_target.x,forest._cam_target.z),true)
		for i in 35:
			_step(1.0/30)
			await process_frame
		var intervals: Array[int] = []
		var loaded: int = forest.built
		var triangles: float = 0
		var worst_load: int = 0
		var start: int = Time.get_ticks_usec()
		var prior: int = start
		for i in 180:
			var before: int = forest.built
			if view == 0:
				forest._cam_yaw = -0.94 + sin(float(i)*TAU/180.0)*0.64
			else:
				forest._cam_target.x += 0.8
			_step(1.0/30)
			await process_frame
			var now: int = Time.get_ticks_usec()
			intervals.append(now-prior)
			if forest.built != before:
				worst_load = maxi(worst_load,now-prior)
			prior = now
			triangles += Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME)
		intervals.sort()
		print("3D profile: quality=", "light" if forest._light_quality else "fine",
			" view=",view+1," fps=",snappedf(180000000.0/(prior-start),0.1),
			" p95_ms=",intervals[170]/1000.0," worst_ms=",intervals.back()/1000.0,
			" worst_loading_ms=",worst_load/1000.0," new_batches=",forest.built-loaded,
			" primitives=",roundi(triangles/180.0),
			" static_MiB=",roundi(OS.get_static_memory_usage()/1048576.0),
			" video_MiB=",roundi(Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED)/1048576.0))


# Observation points are selected from the ordinary seeded habitat generator.
# A camera cut never spawns an encounter on top of the deer.
func _search() -> void:
	if not sites.is_empty():
		return
	if not wildlife.tiger.is_empty():
		sites.tiger = wildlife.tiger
	for radius in range(1,12):
		for y in range(-radius,radius+1):
			for x in range(-radius,radius+1):
				if maxi(absi(x),absi(y)) != radius:
					continue
				var site: Dictionary = wildlife.site(Vector2i(x,y))
				if site.is_empty() or sites.has(site.kind):
					continue
				sites[site.kind] = site
				print("Habitat ",site.kind," ",site.key," ",site.p)
				if sites.size()==Wildlife.KINDS.size():
					return


func _watch(i: int) -> void:
	_search()
	var kind: String = Wildlife.KINDS[i]
	if not sites.has(kind):
		push_error("No habitat found for "+kind)
		failed = true
		return
	watching = sites[kind]
	track_hunter = Wildlife.Hunter.PROFILE.has(kind)
	retreat_to = Vector2.INF
	var p: Vector2 = watching.p
	var axis: Vector2 = watching.axis
	var look: Vector2 = -axis*0.76 + axis.orthogonal()*0.65 if i==0 else axis*0.58+axis.orthogonal()*0.82
	if i==0:
		p += axis*2.53
	if i==1:
		p -= axis*0.53
	forest._auto_follow = false
	forest._cam_target = Vector3(p.x,maxf(forest.sample_height(p.x,p.y),forest.stream_level())+(0.37 if i==1 else 0.16),p.y)
	forest._cam_yaw = atan2(look.x,look.y)
	forest._cam_pitch = [-0.56,-0.29,-0.60,-0.50,-0.37,-0.58,-0.21,-0.22,-0.20,-0.21][i]
	forest._cam_target_dist = [9.0,6.4,5.9,5.8,5.3,5.8,4.15,4.56,4.02,5.09][i]
	forest._cam_dist = forest._cam_target_dist
	forest._update_camera(0.1)
	wildlife.advance(moment*1.15+elapsed,0.0,true)


func _follow_hunter() -> void:
	if watching.is_empty():
		return
	for spot: Dictionary in wildlife.active:
		if spot.key!=watching.key:
			continue
		var actor: Wildlife.Hunter = spot.hunter
		var aim: Vector2 = actor.point
		var shoulder: float = actor.spine_height*0.84
		forest._cam_target = Vector3(aim.x,Wildlife.Hunter.ground(forest,aim)+shoulder,aim.y)
		return


func _approach() -> bool:
	# Explicit diagnostic walk, isolated from the autonomous application.
	if watching.is_empty():
		return false
	track_hunter = false
	walking = false
	playing = true
	if moment==LAST_STEP:
		_set_time(0)
	var p: Vector2 = watching.p
	var axis: Vector2 = watching.axis
	var target: Vector2 = p
	if watching.kind=="crocodile":
		axis = -axis
		target = p+axis*0.31
	elif Wildlife.Hunter.PROFILE.has(watching.kind):
		# Approach from the empty side of the patrol ellipse. The strike
		# remains locked to the real animal, never to this camera position.
		for spot: Dictionary in wildlife.active:
			if spot.key==watching.key:
				var hunter: Wildlife.Hunter = spot.hunter
				axis = hunter.point.direction_to(p)
				break
		target = p+axis*1.52
	elif watching.kind=="boar":
		target = p+axis*1.62
	var goal: Vector2 = target/Forest.TILE_SIZE - Vector2.ONE*0.5
	forest.clearance_at(Vector2i(goal.floor()))
	var land: Vector2 = forest.solids.landing(goal)
	for angle: float in [0.0,0.47,-0.47,0.92,-0.92]:
		var start: Vector2 = (target+axis.rotated(angle)*3.3)/Forest.TILE_SIZE-Vector2.ONE*0.5
		var from: Vector2 = forest.solids.landing(start)
		if from.distance_to(start)>0.18 or forest.solids.path(from,land).is_empty():
			continue
		walk_tick += 10
		retreat_to = from
		_snapshot(walk_tick,from)
		walk_tick += 1
		_snapshot(walk_tick,goal)
		_encounter_camera(p,axis)
		if Wildlife.Hunter.PROFILE.has(watching.kind):
			forest._cam_target_dist = 7.35 if watching.kind!="wolf" else 8.4
			forest._cam_dist = forest._cam_target_dist
		return true
	return false


func _withdraw() -> void:
	if not retreat_to.is_finite():
		return
	walk_tick += 1
	_snapshot(walk_tick,retreat_to)
	retreat_to = Vector2.INF


func _verify_wildlife() -> void:
	_set_time(15)
	playing = true
	var start_count: int = wildlife.impacts
	for i in 6:
		_watch(i)
		if watching.is_empty():
			return
		var before: int = wildlife.impacts
		var notice: int = wildlife.warnings
		var arrived: bool = _approach()
		for j in 180:
			_step(1.0/30)
		var count: int = wildlife.impacts-before
		print("Wildlife ",watching.kind," route=",arrived," contact=",count," warnings=",wildlife.warnings-notice," distance=",forest._fawn.get_world_pos().distance_to(forest._cam_target))
		if not arrived or count!=1 or (i<2 and wildlife.warnings<=notice) or wildlife.sectors.size()>18:
			failed = true
	if wildlife.impacts-start_count!=6 or wildlife.health>=100 or wildlife.energy>=90:
		failed = true
	# Move out of both warning areas before the wind-up can turn into a hit.
	_set_time(15)
	for i in 2:
		_watch(i)
		var before: int = wildlife.impacts
		var heard: int = wildlife.warnings
		if not _approach():
			failed = true
		for j in 22:
			_step(1.0/30.0)
		_withdraw()
		for j in 123:
			_step(1.0/30.0)
		if wildlife.impacts != before or wildlife.warnings <= heard:
			failed = true
		print("Withdraw ",watching.kind," warnings ",wildlife.warnings-heard," contacts ",wildlife.impacts-before)
	# A collapsed pit remains empty when both focus points leave and return.
	_watch(2)
	var pit_key: Vector2i = watching.key
	if not _approach():
		failed = true
	for j in 135:
		_step(1.0/30.0)
	var old: WeakRef = weakref(wildlife.sectors[pit_key])
	_start_walk()
	_view(8)
	wildlife.advance(moment*1.15+elapsed,0.0,true)
	if old.get_ref()!=null or not wildlife.due.has(pit_key):
		failed = true
	_watch(2)
	var pit: Dictionary = {}
	for feature: Dictionary in wildlife.active:
		if feature.key == pit_key:
			pit = feature
	if pit.is_empty() or pit.lid.visible:
		failed = true
	else:
		_set_time(moment+42)
		wildlife.advance(moment*1.15,0.0,true)
		if not pit.lid.visible or wildlife.due.has(pit_key):
			failed = true
	for i in 2:
		_verify_miss(i)
	_set_time(319)
	_watch(0)
	var quiet: int = wildlife.impacts
	if not _approach():
		failed = true
	for n in 120:
		_step(1.0/30)
	if quiet!=wildlife.impacts:
		failed = true
	print("Winter bank contacts ",wildlife.impacts-quiet)
	print("Wildlife checks ", "FAILED" if failed else "OK")


func _capture_wildlife(out: String, movie: bool) -> void:
	var frame: int = 0
	for i in 6:
		_watch(i)
		for j in 8:
			_step(1.0/30)
			await process_frame
		if OS.get_cmdline_user_args().has("--contacts"):
			if not _approach():
				failed = true
			for j in 90:
				_step(1.0/30)
				if j in [49,63,84]:
					for n in 3:
						await process_frame
					await RenderingServer.frame_post_draw
					root.get_texture().get_image().save_jpg(out.path_join("frame%03d.jpg"%frame),0.95)
					frame += 1
		elif movie:
			for j in 135:
				if j==28 and not _approach():
					failed = true
				_step(1.0/30)
				await process_frame
				await RenderingServer.frame_post_draw
				root.get_texture().get_image().save_jpg(out.path_join("frame%03d.jpg"%frame),0.94)
				frame += 1
		else:
			await RenderingServer.frame_post_draw
			root.get_texture().get_image().save_jpg(out.path_join(Wildlife.KINDS[i]+".jpg"),0.97)


# Prefer a clear side view of the approach. Probe both sides at the animal's
# shoulder and at the target so that a nearby crown cannot hide the encounter.
func _encounter_camera(p: Vector2, axis: Vector2) -> void:
	var focus: Vector3 = Vector3(p.x,maxf(0.0,forest.sample_height(p.x,p.y))+0.5,p.y)
	var side: Vector2 = axis.orthogonal()
	var best: float = INF
	var chosen: float = 0.0
	var pitch: float = 0.44
	for elevation: float in [0.40,0.55,0.72]:
		for angle: float in [0.0,0.41,-0.41,0.77,-0.77,PI,PI+0.41,PI-0.41,PI+0.77,PI-0.77]:
			var look: Vector2 = side.rotated(angle)
			var eye: Vector3 = focus+Vector3(look.x*cos(elevation),sin(elevation),look.y*cos(elevation))*8.4
			var score: float = elevation + absf(look.dot(axis))*0.35
			if score >= best:
				continue
			for batch: Forest.Canopy in forest._near_trees:
				for box: AABB in batch._bounds:
					if box.get_center().distance_squared_to(eye)>225.0:
						continue
					var crown: AABB = box
					crown.position.y += box.size.y*0.29
					crown.size.y *= 0.71
					var trunk: AABB = AABB(box.get_center()-Vector3(0.62,box.size.y*0.5,0.62),Vector3(1.24,box.size.y,1.24))
					for dist: float in [-1.0,0.0,1.8]:
						var target: Vector3 = focus + Vector3(axis.x,0,axis.y)*dist
						if crown.grow(0.3).intersects_segment(eye,target)!=null or trunk.intersects_segment(eye,target)!=null:
							score += 2.0
			if score<best:
				best = score
				chosen = atan2(look.x,look.y)
				pitch = elevation
	forest._cam_target = focus
	forest._cam_yaw = chosen
	forest._cam_pitch = -pitch
	forest._cam_target_dist = 8.4
	forest._cam_dist = 8.4


func _verify_miss(index: int) -> void:
	# An already committed attack must also miss a target outside its cone.
	_set_time(15)
	_watch(index)
	var before: int = wildlife.impacts
	if not _approach():
		failed = true
		return
	var spot: Dictionary = {}
	for site: Dictionary in wildlife.active:
		if site.key==watching.key:
			spot = site
	if spot.is_empty():
		failed = true
		return
	for n in 125:
		_step(1.0/30)
		if spot.rush>=0:
			break
	if spot.rush<0:
		failed = true
		return
	var locked: Vector2 = spot.offset
	# A synthetic probe isolates the contact volume from the walk animation.
	var beside: Vector2 = spot.launch + locked + locked.normalized().orthogonal()*0.88
	for n in 51:
		wildlife.clock += 1.0/30
		wildlife._herd(spot,beside,true)
		if spot.offset != locked:
			failed = true
	if before != wildlife.impacts:
		failed = true
	print("Side of committed strike ",watching.kind," contacts ",wildlife.impacts-before)
	_start_walk()
	_set_time(0)
	wildlife.advance(0.0,0.0,true)


func _watch_hunter(i: int, night: bool) -> void:
	# Fresh test body for each shot. Never reset the interactive deer on a camera cut.
	wildlife.health = 100
	wildlife.energy = 90
	_start_walk()
	walking = false
	sun_offset = 0
	_set_time(0)
	wildlife.advance(0.0,0.0,true)
	_set_time(32 if night else 5)
	_watch(i)
	forest._update_atmosphere(4.0)
	_follow_hunter()
	for spot: Dictionary in wildlife.active:
		if spot.key==watching.key:
			var hunter: Wildlife.Hunter = spot.hunter
			var look: Vector2 = hunter.facing.rotated(-1.03 if i==9 else 1.05)
			forest._cam_yaw = atan2(look.x,look.y)
	forest._update_camera(0.1)


func _verify_hunters() -> void:
	var unique: int = 0
	for i in range(6,10):
		_watch_hunter(i,i==8)
		var actor: Wildlife.Hunter = null
		for spot: Dictionary in wildlife.active:
			if spot.key==watching.key:
				actor = spot.hunter
		if actor==null:
			failed = true
			return
		var p: Vector2 = actor.point
		var previous: Vector2 = p
		var moved: float = 0.0
		var first: int = wildlife.impacts
		var notice: int = wildlife.warnings
		var largest: float = 0.0
		for j in 90:
			_step(1.0/30)
			moved += previous.distance_to(actor.point)
			previous = actor.point
		if wildlife.warnings!=notice or wildlife.impacts!=first or (i==6 and moved<1.6):
			failed = true
		if not _approach():
			failed = true
		for j in 285:
			_step(1.0/30)
			largest = maxf(largest,previous.distance_to(actor.point))
			previous = actor.point
		var hits: int = wildlife.impacts-first
		print("Hunter ",actor.kind," patrol m=",snappedf(moved,0.01)," warn=",wildlife.warnings-notice," hit=",hits," peak step=",largest)
		if hits!=1 or wildlife.warnings-notice!=1 or largest>0.41 or wildlife.sectors.size()>18:
			failed = true
		if wildlife.health>=100 or wildlife.energy>=90 or wildlife.history.back().kind!=actor.kind:
			failed = true
		if i==9:
			for spot: Dictionary in wildlife.active:
				if spot.kind=="tiger":
					unique += 1
			var original: WeakRef = weakref(actor.body)
			var pos: Vector2 = watching.p
			_start_walk()
			walking = false
			_view(8)
			wildlife.advance(wildlife.clock,0.0,true)
			if original.get_ref()!=null:
				failed = true
			_watch(i)
			if wildlife.site(watching.key).p!=pos or not wildlife.due.has(watching.key) or unique!=1:
				failed = true
			print("Tiger unload + return ",unique," at ",pos)
		_watch_hunter(i,i==8)
		first = wildlife.impacts
		notice = wildlife.warnings
		if not _approach():
			failed = true
		for j in 48:
			_step(1.0/30)
			if wildlife.warnings>notice:
				break
		_withdraw()
		for j in 135:
			_step(1.0/30)
		if wildlife.impacts!=first or wildlife.warnings<=notice:
			failed = true
		print("Withdraw ",watching.kind," warn=",wildlife.warnings-notice," hit=",wildlife.impacts-first)
		_verify_hunter_miss(i)
	_watch_hunter(8,false)
	var before: int = wildlife.impacts
	var warnings: int = wildlife.warnings
	if not _approach():
		failed = true
	for j in 155:
		_step(1.0/30)
	print("Leopard by day warn=",wildlife.warnings-warnings," hit=",wildlife.impacts-before)
	if wildlife.impacts!=before or wildlife.warnings!=warnings:
		failed = true
	var key: InputEventKey = InputEventKey.new()
	key.pressed = true
	key.keycode = KEY_N
	_controls(key)
	for j in 120:
		_step(1.0/30)
	if wildlife.impacts!=before+1:
		failed = true
	print("Leopard after dark hit=",wildlife.impacts-before)
	print("Hunter checks ", "FAILED" if failed else "OK")


func _verify_hunter_miss(index: int) -> void:
	_watch_hunter(index,index==8)
	var actor: Wildlife.Hunter
	for spot: Dictionary in wildlife.active:
		if spot.key==watching.key:
			actor = spot.hunter
	if actor==null:
		failed = true
		return
	# The probe is a stationary synthetic position in the clearing, followed
	# by a sidestep. No action is supplied to the simulation or model.
	var probe: Vector2 = actor.center+actor.point.direction_to(actor.center)*1.5
	var now: float = wildlife.clock
	var dt: float = 1.0/30
	for j in 95:
		now += dt
		actor.advance(now,dt,probe,true,false)
		if actor.state==Wildlife.Hunter.STRIKE:
			break
	if actor.state!=Wildlife.Hunter.STRIKE:
		failed = true
		return
	var fixed: Vector2 = actor.target
	var before: Vector2 = actor.point
	actor.advance(now,0.0,probe,true,false)
	if actor.point!=before:
		failed = true
	var misses: int = 0
	for j in 50:
		now += dt
		var event: int = actor.advance(now,dt,fixed+actor.aim.orthogonal()*2.0,true,false)
		if event==Wildlife.Hunter.CONTACT or actor.target!=fixed:
			failed = true
		if event==Wildlife.Hunter.MISS:
			misses += 1
	if misses!=1:
		failed = true
	print("Committed ",actor.kind," sidestep misses=",misses)


func _capture_hunters(out: String, movie: bool) -> void:
	var frame: int = 0
	for i in range(6,10):
		_watch_hunter(i,i==8)
		for j in 21:
			_step(1.0/30)
			await process_frame
		for j in 186:
			if j==55 and not _approach():
				failed = true
			_step(1.0/30)
			if movie or j in [0,29,85,100,110,120,130,140,155]:
				await process_frame
				await RenderingServer.frame_post_draw
				var filename: String = "frame%03d.jpg"%frame if movie else "%s%03d.jpg"%[watching.kind,j]
				root.get_texture().get_image().save_jpg(out.path_join(filename),0.95)
				frame += 1


# H scouts without moving the deer. E starts a diagnostic walk in the
# selected clearing. G uses the present position, with no reset or warp.
func _find_refuges() -> void:
	if not hideouts.is_empty():
		return
	var refs: Wildlife.Refuges = wildlife.refuges
	var reserve: Dictionary = {}
	for r in range(1,13):
		for y in range(-r,r+1):
			for x in range(-r,r+1):
				if maxi(absi(x),absi(y))!=r:
					continue
				var key: Vector2i = Vector2i(x,y)
				var spot: Dictionary = wildlife.site(key)
				if not Wildlife.Hunter.PROFILE.has(spot.get("kind","")):
					continue
				var den: Dictionary = refs.plan(key,spot)
				if den.is_empty() or hideouts.has(den.kind) or not den.nearby:
					continue
				if spot.kind=="leopard":
					reserve[den.kind] = den
				else:
					hideouts[den.kind] = den
				if hideouts.size()==Wildlife.Refuges.KINDS.size():
					return
	hideouts.merge(reserve)


func _focus_den(den: Dictionary) -> void:
	var p: Vector2 = den.p
	var face: Vector2 = den.face
	track_hunter = false
	forest._auto_follow = false
	forest._cam_yaw = atan2(face.x,face.y)+0.30
	forest._cam_pitch = -0.23
	forest._cam_target_dist = 8.4
	forest._cam_dist = forest._cam_target_dist
	forest._cam_target = Vector3(p.x,forest.sample_height(p.x,p.y)+0.78,p.y)
	forest._update_camera(0.1)
	wildlife.advance(moment*1.15+elapsed,0.0,true)


func _watch_refuge(index: int) -> void:
	_find_refuges()
	refuge_index = index
	var kind: String = Wildlife.Refuges.KINDS[index]
	watching = hideouts.get(kind,{})
	retreat_to = Vector2.INF
	if watching.is_empty():
		push_error("No refuge found for "+kind)
		failed = true
		return
	_focus_den(watching)


func _seek_cover(focus: bool = true) -> bool:
	var pos: Vector3 = forest._fawn.get_world_pos()
	var here: Vector2 = Vector2(pos.x,pos.z)
	var refs: Wildlife.Refuges = wildlife.refuges
	if not refs.shelter_at(here).is_empty():
		return false
	var nearest: Dictionary = {}
	var distance: float = 8.0
	for den: Dictionary in refs.live.values():
		var gap: float = here.distance_to(den.p)
		if gap<=distance:
			nearest = den
			distance = gap
	if nearest.is_empty() or not _enter(nearest,false):
		return false
	watching = nearest
	if focus:
		_focus_den(nearest)
	return true


func _enter(den: Dictionary, place_outside: bool) -> bool:
	if den.is_empty():
		return false
	var p: Vector2 = den.p
	var face: Vector2 = den.face
	var target: Vector2 = (p+face*Wildlife.Refuges.REST)/Forest.TILE_SIZE-Vector2.ONE*0.5
	var start: Vector2 = (p+face*2.02)/Forest.TILE_SIZE-Vector2.ONE*0.5 if place_outside else forest._fawn.get_grid_pos()
	forest.clearance_at(Vector2i(target.floor()))
	var grid: Forest.Solids = forest.solids
	if grid.path(start,target).is_empty():
		forest.clearance_at(Vector2i(forest._fawn.get_grid_pos().floor()))
		return false
	walking = false
	playing = true
	if moment==LAST_STEP:
		_set_time(0)
	if place_outside:
		walk_tick += 10
		_snapshot(walk_tick,start)
	retreat_to = start
	walk_tick += 1
	_snapshot(walk_tick,target,"sprint")
	settle_after = 1.13
	return true


func _verify_refuge_sites() -> void:
	var refs: Wildlife.Refuges = wildlife.refuges
	var counts: Dictionary = {"rock":0,"roots":0,"willow":0}
	var approaches: int = 0
	var hunting: int = 0
	var close: int = 0
	var reachable: int = 0
	for z in range(-8,9):
		for x in range(-8,9):
			var key: Vector2i = Vector2i(x,z)
			var encounter: Dictionary = wildlife.site(key)
			var refuge: Dictionary = refs.plan(key,encounter)
			if Wildlife.Hunter.PROFILE.has(encounter.get("kind","")):
				hunting += 1
			if refuge.is_empty():
				continue
			counts[refuge.kind] += 1
			var mouth: Vector2 = refuge.p+refuge.face*Wildlife.Refuges.REST
			forest.clearance_at(Vector2i((mouth/Forest.TILE_SIZE-Vector2.ONE*0.5).floor()))
			if forest.solids._clear(mouth,refuge.p+refuge.face*3.25):
				approaches += 1
			else:
				print("Blocked mouth ",key," ",refuge.kind)
				failed = true
			if Wildlife.Hunter.PROFILE.has(encounter.get("kind","")) and encounter.p.distance_to(refuge.p)<=8.0:
				if refuge.nearby:
					close += 1
				var start: Vector2 = encounter.p/Forest.TILE_SIZE-Vector2.ONE*0.5
				var finish: Vector2 = mouth/Forest.TILE_SIZE-Vector2.ONE*0.5
				if not forest.solids.path(start,finish).is_empty():
					reachable += 1
				var profile: Array = Wildlife.Hunter.PROFILE[encounter.kind]
				for j in 36:
					var angle: float = TAU*j/36.0
					var pos: Vector2 = encounter.p+encounter.axis*(sin(angle)*profile[0])+encounter.axis.orthogonal()*(cos(angle)*profile[1])
					if forest.solids.blocked(pos):
						print("Obstructed patrol ",key," ",refuge.kind)
						failed = true
						break
			if refs.cache.size()>Wildlife.Refuges.CACHE_SIZE:
				failed = true
	print("Refuge distribution over 289 sectors ",counts," clear entrances ",approaches," near patrols ", close," reachable within 8 m ",reachable,"/",hunting)
	if counts.values().min()<=0 or close==0 or reachable<close:
		failed = true


func _verify_refuges() -> void:
	_verify_refuge_sites()
	var refs: Wildlife.Refuges = wildlife.refuges
	var checked_leap: bool = false
	for i in Wildlife.Refuges.KINDS.size():
		_start_walk()
		walking = false
		_set_time(0)
		wildlife.advance(0.0,0.0,true)
		sun_offset = 0
		_watch_refuge(i)
		if watching.is_empty():
			return
		var den: Dictionary = watching
		var face: Vector2 = den.face
		var p: Vector2 = den.p
		var kind: String = wildlife.site(den.key).kind
		_set_time(32 if kind=="leopard" else 5)
		wildlife.advance(moment*1.15,0.0,true)
		var old: WeakRef = weakref(wildlife.sectors[den.key].get_node("Refuge"))
		var observed: int = wildlife.warnings
		var before: int = wildlife.impacts
		var ok: bool = _enter(den,true)
		var grid: Forest.Solids = forest.solids
		var goal: Vector2 = p+face*Wildlife.Refuges.REST
		ok = ok and not refs.shelter_at(goal).is_empty() and refs.shelter_at(p+face*1.5).is_empty()
		ok = ok and refs.shelter_at(p-face*2.25).is_empty() and refs.shelter_at(p+face.orthogonal()*2.5).is_empty()
		ok = ok and grid._clear(goal,p+face*2.02)
		match den.kind:
			"rock":
				ok = ok and grid.blocked(p-face*1.4) and grid.blocked(p+face.orthogonal()*2.02)
			"roots":
				ok = ok and grid.blocked(p+face.orthogonal()*1.99) and grid._clear(goal,p-face*2.05)
			"willow":
				ok = ok and grid.blocked(p-face*1.97) and grid.speed_at(p+face.orthogonal()*1.51)<1.0
		var last: Vector2 = p+face*2.02
		for j in 145:
			_step(1.0/30)
			var xyz: Vector3 = forest._fawn.get_world_pos()
			var here: Vector2 = Vector2(xyz.x,xyz.z)
			if not grid._clear(last,here) or last.distance_to(here)>0.36:
				ok = false
			last = here
		print("Refuge ",den.kind," vs ",kind," ",den.key," at ",p," gate warning=",wildlife.warnings-observed," hits=",wildlife.impacts-before," inside=",wildlife.hidden_in.get("kind","none")," offset=",goal.distance_to(last)," geometry=",ok," bedded=",forest._fawn.is_bedded())
		if not ok or not forest._fawn.is_bedded() or wildlife.warnings<=observed or wildlife.impacts!=before or wildlife.hidden_in!=den or goal.distance_to(last)>0.04:
			failed = true
		observed = wildlife.warnings
		_withdraw()
		for j in 81:
			_step(1.0/30)
		print("Exit ",den.kind," warnings=",wildlife.warnings-observed," inside=",wildlife.hidden_in.get("kind","none"))
		if not wildlife.hidden_in.is_empty() or wildlife.warnings<=observed:
			failed = true
		var origin: Vector3 = forest._fawn.get_world_pos()
		var walked: bool = _seek_cover() and forest._fawn.get_world_pos().is_equal_approx(origin)
		last = Vector2(origin.x,origin.z)
		for j in 80:
			_step(1.0/30)
			var xyz: Vector3 = forest._fawn.get_world_pos()
			var here: Vector2 = Vector2(xyz.x,xyz.z)
			if not grid._clear(last,here) or last.distance_to(here)>0.36:
				walked = false
			last = here
		print("Re-entry ",den.kind," walked=",walked," offset=",goal.distance_to(last))
		if not walked or wildlife.hidden_in!=den or goal.distance_to(last)>0.04 or _seek_cover():
			failed = true
		if kind!="bear":
			_verify_late_cover(den,goal)
			checked_leap = true
		# Jump both observation windows away, force a cache miss and return.
		_start_walk()
		walking = false
		_view(8)
		wildlife.advance(wildlife.clock,0.0,true)
		if old.get_ref()!=null or refs.live.has(den.key) or refs.live.size()>18:
			failed = true
		refs.cache.erase(den.key)
		_watch_refuge(i)
		if refs.live.get(den.key,{})!=den or refs.cache.size()>Wildlife.Refuges.CACHE_SIZE:
			failed = true
	if not checked_leap:
		failed = true
	_verify_tiger_escape()
	print("Refuge checks ", "FAILED" if failed else "OK")


func _verify_tiger_escape() -> void:
	# Repeat the F10 approach. Request G from the actual path partway
	# through the warning, then check every frame until the deer settles.
	_watch_hunter(9,false)
	var warnings: int = wildlife.warnings
	var hits: int = wildlife.impacts
	if not _approach():
		failed = true
		return
	for j in 75:
		_step(1.0/30)
		if wildlife.warnings>warnings:
			break
	for j in 20:
		_step(1.0/30)
	var pos: Vector3 = forest._fawn.get_world_pos()
	var last: Vector2 = Vector2(pos.x,pos.z)
	if wildlife.warnings==warnings or not _seek_cover() or not wildlife.hidden_in.is_empty():
		print("Tiger escape unavailable at ",last)
		failed = true
		return
	var distance: float = last.distance_to(watching.p)
	for j in 160:
		_step(1.0/30)
		pos = forest._fawn.get_world_pos()
		var here: Vector2 = Vector2(pos.x,pos.z)
		if not forest.solids._clear(last,here) or last.distance_to(here)>0.36:
			failed = true
		last = here
	print("Tiger escape from ",distance," m to ",wildlife.hidden_in.get("kind","none")," hits=",wildlife.impacts-hits," bedded=",forest._fawn.is_bedded())
	if wildlife.hidden_in!=watching or wildlife.impacts!=hits or not forest._fawn.is_bedded():
		failed = true


# A control at the identical point must actually be in reach. Enable cover
# only after the predator has committed to the same leap in both simulations.
func _verify_late_cover(den: Dictionary, goal: Vector2) -> void:
	var actor: Wildlife.Hunter
	for spot: Dictionary in wildlife.active:
		if spot.key==den.key:
			actor = spot.hunter
			break
	if actor==null:
		failed = true
		return
	var hits: Array[int] = [0,0]
	var misses: Array[int] = [0,0]
	var launches: Array[Vector2] = []
	for run in 2:
		actor.reset(0.0)
		var flying: bool = false
		for tick in range(1,301):
			var cover: bool = run==1 and flying and not wildlife.refuges.shelter_at(goal).is_empty()
			var result: int = actor.advance(tick/30.0,1.0/30,goal,true,false,cover)
			if not flying and actor.state==Wildlife.Hunter.STRIKE:
				flying = true
				launches.append(actor.launch)
			if result==Wildlife.Hunter.CONTACT:
				hits[run] += 1
			if result==Wildlife.Hunter.MISS:
				misses[run] += 1
			if actor.state==Wildlife.Hunter.RETURN:
				break
	print("Concealment during strike: launches=",launches," hits=",hits," misses=",misses)
	if launches.size()!=2 or launches[0]!=launches[1] or hits!=[1,0] or misses!=[0,1]:
		failed = true
	actor.reset(wildlife.clock)


func _capture_refuges(out: String, movie: bool) -> void:
	var frame: int = 0
	for i in Wildlife.Refuges.KINDS.size()+1:
		var tiger: bool = i==Wildlife.Refuges.KINDS.size()
		var label: String
		var hideout: Dictionary
		if tiger:
			_watch_hunter(9,false)
			if not _approach():
				failed = true
				return
			hideout = wildlife.refuges.live.get(watching.key,{})
			if hideout.is_empty():
				failed = true
				return
			_focus_den(hideout)
			label = "tiger"
		else:
			_watch_refuge(i)
			if watching.is_empty():
				return
			label = watching.kind
			var hunter: String = wildlife.site(watching.key).kind
			_set_time(32 if hunter=="leopard" else (7 if hunter=="wolf" else 5))
			forest._update_atmosphere(4.0)
			wildlife.advance(moment*1.15,0.0,true)
		for j in 10:
			await process_frame
		if not tiger and not _enter(watching,true):
			failed = true
			return
		var observed: int = wildlife.warnings
		var flee_frame: int = -1
		for j in 207:
			if tiger:
				# Show the escape from the flank, then look into the cave.
				var pan: float = smoothstep(54.0,185.0,float(j))
				var mid: Vector2 = hideout.p+hideout.face*lerpf(3.56,1.35,pan)
				forest._cam_target = Vector3(mid.x,forest.sample_height(mid.x,mid.y)+0.74,mid.y)
				forest._cam_yaw = atan2(hideout.face.x,hideout.face.y)+lerpf(1.50,0.34,pan)
				forest._cam_pitch = lerpf(-0.45,-0.26,pan)
				forest._cam_target_dist = lerpf(10.6,9.2,pan)
				forest._cam_dist = forest._cam_target_dist
				if flee_frame<0 and wildlife.warnings>observed:
					flee_frame = j+20
				if j==flee_frame and not _seek_cover(false):
					failed = true
					return
			elif j==118:
				_withdraw()
			_step(1.0/30)
			if movie or j in [0,47,105,201]:
				await process_frame
				await RenderingServer.frame_post_draw
				var filename: String = "frame%03d.jpg"%frame if movie else "%s%03d.jpg"%[label,j]
				if root.get_texture().get_image().save_jpg(out.path_join(filename),0.95)!=OK:
					failed = true
					return
				frame += 1
		if tiger and (flee_frame<0 or wildlife.hidden_in.is_empty() or not forest._fawn.is_bedded()):
			failed = true
