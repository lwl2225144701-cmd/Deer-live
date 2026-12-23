class_name DeerLiveMain
extends Node

# Root scene coordinator wiring CoreClient <-> ForestWorld3D <-> StorybookHUD.
# Keeps all simulation, memory, SQLite persistence, and LLM logic inside Node/TS Core (src/).

const ForestWorld3DScript = preload("res://scripts/frontier_world_3d.gd")

var core: CoreClient
var world3d: Node3D
var hud: StorybookHUD

var _audio_muted: bool = false
var _target_max_fps: int = 0
var _light_quality: bool = false
var _smoke_start: int = 0
var _smoke_frames: int = 0
var _smoke_previous_us: int = 0
var _smoke_intervals: Array[int] = []
var _last_snapshot: Dictionary = {}
var _overlays: Array[bool] = [false, false, true, false]
var _smoke_exit_timer: float = -1.0
var _smoke_live_test: bool = false
var _smoke_stage: int = 0
var _smoke_events_seen: PackedStringArray = []
var _smoke_got_snapshot: bool = false


func _ready() -> void:
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--smoke-seconds="):
			_smoke_exit_timer = maxf(0.5, arg.substr(16).to_float())
		elif arg == "--smoke-live-test":
			_smoke_live_test = true
			if _smoke_exit_timer < 0.0:
				_smoke_exit_timer = 5.0
		elif arg == "--quality=light":
			_light_quality = true
		elif arg.begins_with("--max-fps="):
			_target_max_fps = clampi(int(arg.substr(10)), 15, 120)
			Engine.max_fps = _target_max_fps

	hud = StorybookHUD.new()
	add_child(hud)
	hud.setup()
	hud.light_quality = _light_quality
	hud.quality_changed.connect(func(light: bool) -> void:
		_light_quality = light
		world3d.set_light_quality(light)
		_apply_frame_limit()
	)

	_setup_world3d()
	_apply_frame_limit()

	core = CoreClient.new()
	add_child(core)

	# Wire CoreClient -> Scene & HUD
	core.connected_changed.connect(_on_connected_changed)
	core.state_received.connect(_on_state_received)
	core.action_error.connect(func(msg: String) -> void: hud.show_toast(msg, 4.0))
	core.local_core_launching.connect(func(msg: String) -> void: hud.show_toast(msg, 3.5))

	# Wire HUD -> CoreClient / 3D World
	hud.control_requested.connect(func(action: String) -> void: core.send_control(action))
	hud.tool_selected.connect(func(tool_name: String) -> void:
		world3d.left_drag_pan_enabled = (tool_name == "inspect")
		if tool_name != "inspect":
			world3d.set_selected_cell(Vector2i(-1, -1))
			hud.set_selected_cell(Vector2i(-1, -1))
	)
	hud.lamp_toggle_requested.connect(func() -> void: core.send_visitor({"type": "toggle-lamp"}))
	hud.visitor_leave_requested.connect(func() -> void: core.send_visitor({"type": "leave"}))
	hud.environment_patch_requested.connect(func(patch: Dictionary) -> void: core.send_environment(patch))
	hud.overlay_changed.connect(func(g: bool, v: bool, t: bool, h: bool) -> void:
		_overlays = [g, v, t, h]
		world3d.set_overlays(g, v, t, h)
	)
	hud.preview_action_requested.connect(func(pose: String) -> void:
		world3d.preview_action(pose)
	)
	hud.recenter_requested.connect(func() -> void:
		world3d.recenter_camera()
	)
	hud.zone_jump_requested.connect(func(gx: float, gy: float) -> void:
		world3d.focus_cell(gx, gy)
	)
	hud.launch_core_requested.connect(func() -> void:
		if core.launch_local_core(true):
			hud.show_toast("正在启动本地森林内核（22×9 六区森林）…", 4.0)
	)
	hud.audio_mute_toggled.connect(func(muted: bool) -> void:
		_audio_muted = muted
		if world3d.has_method("set_audio_muted"):
			world3d.call("set_audio_muted", muted)
		hud.show_toast("已静音林间声景（按 N 恢复）" if muted else "已开启林间空间声景", 2.0)
	)


func _setup_world3d() -> void:
	world3d = ForestWorld3DScript.new()
	add_child(world3d)
	world3d.setup(hud.ui_font, _light_quality)
	world3d.zone_changed.connect(func(zone_name: String) -> void:
		hud.set_zone_name(zone_name)
	)
	world3d.cell_clicked.connect(_on_cell_clicked)
	if world3d.has_method("set_audio_active"):
		world3d.call("set_audio_active", true)
	if world3d.has_method("set_audio_muted"):
		world3d.call("set_audio_muted", _audio_muted)
	world3d.left_drag_pan_enabled = (hud.active_tool == "inspect")
	world3d.set_overlays(_overlays[0], _overlays[1], _overlays[2], _overlays[3])


func _apply_frame_limit() -> void:
	var limit: int = _target_max_fps
	if _light_quality and limit <= 0:
		limit = 30
	Engine.max_fps = limit


func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_CLOSE_REQUEST and core != null:
		core.stop_managed_core()
	elif what == NOTIFICATION_APPLICATION_FOCUS_OUT or what == NOTIFICATION_WM_WINDOW_FOCUS_OUT:
		Engine.max_fps = 15
		if world3d != null and world3d.has_method("set_window_focused"):
			world3d.call("set_window_focused", false)
	elif what == NOTIFICATION_APPLICATION_FOCUS_IN or what == NOTIFICATION_WM_WINDOW_FOCUS_IN:
		_apply_frame_limit()
		if world3d != null and world3d.has_method("set_window_focused"):
			world3d.call("set_window_focused", true)


func _process(delta: float) -> void:
	if _smoke_exit_timer > 0.0:
		if _smoke_got_snapshot:
			var now_us: int = Time.get_ticks_usec()
			if _smoke_previous_us > 0:
				_smoke_intervals.append(now_us - _smoke_previous_us)
			_smoke_previous_us = now_us
			if _smoke_start == 0:
				_smoke_start = Time.get_ticks_msec()
			_smoke_frames += 1
		_smoke_exit_timer -= delta
		if _smoke_exit_timer <= 0.0:
			var env: Dictionary = _last_snapshot.get("environmentView", {})
			var offers: Array = _last_snapshot.get("visitorView", {}).get("offers", [])
			if _smoke_start > 0:
				print("SMOKE_RENDER fps=", snappedf((_smoke_frames - 1) * 1000.0 / maxi(1, Time.get_ticks_msec() - _smoke_start), 0.1), " light=", _light_quality)
				if not _smoke_intervals.is_empty():
					_smoke_intervals.sort()
					var p95: int = ceili(_smoke_intervals.size() * 0.95) - 1
					print("SMOKE_FRAME_MS p95=", _smoke_intervals[p95] / 1000.0, " max=", _smoke_intervals.back() / 1000.0, " samples=", _smoke_intervals.size())
			print("SMOKE_OK mode=3d connected=%s snapshot=%s tick=%d offers=%d lamp=%s daylight=%s weather=%s events=%s" % [
				str(core.is_connected),
				str(_smoke_got_snapshot),
				int(_last_snapshot.get("world", {}).get("tick", -1)),
				offers.size(),
				str(bool(env.get("cottageLampOn", false))),
				String(env.get("daylight", "")),
				String(env.get("weather", "")),
				",".join(_smoke_events_seen),
			])
			get_tree().quit(0)


func _unhandled_key_input(event: InputEvent) -> void:
	if not (event is InputEventKey):
		return
	var ke: InputEventKey = event as InputEventKey
	if not ke.pressed or ke.echo:
		return
	match ke.keycode:
		KEY_N:
			_audio_muted = not _audio_muted
			hud.set_audio_muted(_audio_muted)
			if world3d.has_method("set_audio_muted"):
				world3d.call("set_audio_muted", _audio_muted)
			hud.show_toast("已静音林间声景（按 N 恢复）" if _audio_muted else "已开启林间空间声景", 2.0)
		KEY_SPACE:
			if bool(_last_snapshot.get("world", {}).get("dead", false)):
				hud.show_toast("这一生已画上句号，点击「重新开始」可开启新的林间生活", 2.8)
				return
			var running: bool = bool(_last_snapshot.get("simulation", {}).get("running", false))
			core.send_control("pause" if running else "run")
		KEY_PERIOD:
			if bool(_last_snapshot.get("world", {}).get("dead", false)):
				hud.show_toast("这一生已画上句号，点击「重新开始」可开启新的林间生活", 2.8)
				return
			core.send_control("step")
		KEY_1:
			hud.set_active_tool("inspect")
			world3d.left_drag_pan_enabled = true
		KEY_2:
			hud.set_active_tool("quiet")
			world3d.left_drag_pan_enabled = false
		KEY_3:
			hud.set_active_tool("offer-food")
			world3d.left_drag_pan_enabled = false
		KEY_4:
			hud.set_active_tool("call")
			world3d.left_drag_pan_enabled = false
		KEY_L:
			if bool(_last_snapshot.get("world", {}).get("dead", false)):
				return
			core.send_visitor({"type": "toggle-lamp"})
		KEY_G:
			hud.toggle_overlay("grid")
		KEY_V:
			hud.toggle_overlay("vision")
		KEY_H:
			hud.toggle_overlay("hazards")
		KEY_R:
			world3d.recenter_camera()
		KEY_ESCAPE:
			if hud.is_gameover_open():
				hud.dismiss_gameover()
			hud.close_drawers()
			hud.set_active_tool("inspect")
			world3d.left_drag_pan_enabled = true
			world3d.set_selected_cell(Vector2i(-1, -1))
			hud.set_selected_cell(Vector2i(-1, -1))


func _on_connected_changed(is_conn: bool, text: String) -> void:
	hud.set_connection_state(is_conn, text, core.can_launch_local_core())
	if is_conn:
		hud.show_toast("已接入森林内核实时流", 2.2)


func _on_state_received(event_type: String, snapshot: Dictionary) -> void:
	_smoke_got_snapshot = true
	if _smoke_live_test and not _smoke_events_seen.has(event_type):
		_smoke_events_seen.append(event_type)
	_last_snapshot = snapshot
	world3d.apply_snapshot(snapshot)
	hud.apply_snapshot(snapshot)
	if _smoke_live_test and _smoke_stage == 0 and event_type == "snapshot":
		_smoke_stage = 1
		core.send_visitor({"type": "offer-food", "x": 3, "y": 2})
		core.send_visitor({"type": "toggle-lamp"})
		core.send_environment({"daylight": "night", "weather": "rain"})
		core.send_control("step")
	elif _smoke_live_test and _smoke_stage == 1 and int(snapshot.get("world", {}).get("tick", 0)) >= 1:
		var env: Dictionary = snapshot.get("environmentView", {})
		var offers: Array = snapshot.get("visitorView", {}).get("offers", [])
		if bool(env.get("cottageLampOn", false)) and String(env.get("daylight", "")) == "night" and offers.size() >= 1:
			_smoke_stage = 2
			_smoke_exit_timer = minf(_smoke_exit_timer, 0.25)


func _on_cell_clicked(gx: int, gy: int) -> void:
	var tool: String = hud.active_tool
	if tool == "inspect":
		var cell: Vector2i = Vector2i(gx, gy)
		world3d.set_selected_cell(cell)
		hud.set_selected_cell(cell)
		return
	if bool(_last_snapshot.get("world", {}).get("dead", false)):
		hud.show_toast("林间已归于寂静，现在可以观察回顾或点击「重新开始」", 2.8)
		return

	world3d.pulse_visitor_spot(gx, gy, tool)
	core.send_visitor({"type": tool, "x": gx, "y": gy})

	var agent: Dictionary = _last_snapshot.get("world", {}).get("agent", {})
	var stage: String = String(_last_snapshot.get("relationshipView", {}).get("stage", "stranger"))
	var dist: int = absi(gx - int(agent.get("x", 0))) + absi(gy - int(agent.get("y", 0)))
	if tool == "offer-food":
		hud.show_toast("在 (%d, %d) 草地上留下一颗果子" % [gx, gy], 2.8)
	elif tool == "quiet":
		if stage != "familiar" and dist <= 1:
			hud.show_toast("走到 (%d, %d)（小鹿还怕生，贴太近可能会受惊）" % [gx, gy], 3.2)
		else:
			hud.show_toast("走到 (%d, %d) 静静等候" % [gx, gy], 2.6)
	elif tool == "call":
		if stage != "familiar" and dist <= 1:
			hud.show_toast("在 (%d, %d) 轻唤（离得太近可能会吓到小鹿）" % [gx, gy], 3.2)
		else:
			hud.show_toast("在 (%d, %d) 轻轻唤了一声" % [gx, gy], 2.6)
