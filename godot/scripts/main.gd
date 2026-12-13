class_name DeerLiveMain
extends Node

# Root scene coordinator wiring CoreClient <-> ForestWorld3D (default) / ForestWorld (2D) <-> StorybookHUD.
# Keeps all simulation, memory, SQLite persistence, and LLM logic inside Node/TS Core (src/).

const ForestWorld3DScript = preload("res://scripts/forest_world_3d.gd")

var art: ArtRegistry
var core: CoreClient
var world3d: Node3D
var world2d: ForestWorld
var atmosphere: AtmosphereLayer
var hud: StorybookHUD

var _use_3d: bool = true
var _audio_muted: bool = false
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
		elif arg == "--mode=2d":
			_use_3d = false
		elif arg == "--mode=3d":
			_use_3d = true

	art = ArtRegistry.new()
	if not art.load_all():
		push_warning("DeerLive: 2D绘本素材未能完整加载（3D模式不受影响）")

	hud = StorybookHUD.new()
	add_child(hud)
	hud.setup()

	_set_world_mode(_use_3d, false)

	core = CoreClient.new()
	add_child(core)

	# Wire CoreClient -> Scene & HUD
	core.connected_changed.connect(_on_connected_changed)
	core.state_received.connect(_on_state_received)
	core.action_error.connect(func(msg: String) -> void: hud.show_toast(msg, 4.0))
	core.local_core_launching.connect(func(msg: String) -> void: hud.show_toast(msg, 3.5))

	# Wire HUD -> CoreClient / Active World
	hud.control_requested.connect(func(action: String) -> void: core.send_control(action))
	hud.tool_selected.connect(func(tool_name: String) -> void:
		var pan_ok := (tool_name == "inspect")
		if world3d != null:
			world3d.left_drag_pan_enabled = pan_ok
		if world2d != null:
			world2d.left_drag_pan_enabled = pan_ok
		if tool_name != "inspect":
			_set_selected_cell(Vector2i(-1, -1))
			hud.set_selected_cell(Vector2i(-1, -1))
	)
	hud.lamp_toggle_requested.connect(func() -> void: core.send_visitor({"type": "toggle-lamp"}))
	hud.visitor_leave_requested.connect(func() -> void: core.send_visitor({"type": "leave"}))
	hud.environment_patch_requested.connect(func(patch: Dictionary) -> void: core.send_environment(patch))
	hud.overlay_changed.connect(func(g: bool, v: bool, t: bool, h: bool) -> void:
		_overlays = [g, v, t, h]
		if world3d != null:
			world3d.set_overlays(g, v, t, h)
		if world2d != null:
			world2d.set_overlays(g, v, t, h)
	)
	hud.preview_action_requested.connect(func(pose: String) -> void:
		if _use_3d and world3d != null:
			world3d.preview_action(pose)
		elif world2d != null and world2d.deer != null:
			world2d.deer.preview_action(pose)
	)
	hud.recenter_requested.connect(func() -> void:
		if _use_3d and world3d != null:
			world3d.recenter_camera()
		elif world2d != null:
			world2d.recenter_camera()
	)
	hud.zone_jump_requested.connect(func(gx: float, gy: float) -> void:
		if _use_3d and world3d != null:
			world3d.focus_cell(gx, gy)
		elif world2d != null:
			world2d.focus_cell(gx, gy)
	)
	hud.launch_core_requested.connect(func() -> void:
		if core.launch_local_core(true):
			hud.show_toast("正在启动本地森林内核（22×9 六区森林）…", 4.0)
	)
	hud.audio_mute_toggled.connect(func(muted: bool) -> void:
		_audio_muted = muted
		if world3d != null and world3d.has_method("set_audio_muted"):
			world3d.call("set_audio_muted", muted)
		hud.show_toast("已静音林间声景（按 N 恢复）" if muted else "已开启林间空间声景", 2.0)
	)


func _ensure_world3d() -> void:
	if world3d != null:
		return
	world3d = ForestWorld3DScript.new()
	add_child(world3d)
	world3d.setup(art, hud.ui_font)
	world3d.zone_changed.connect(func(zone_name: String) -> void:
		if _use_3d:
			hud.set_zone_name(zone_name)
	)
	world3d.cell_clicked.connect(_on_cell_clicked)


func _ensure_world2d() -> void:
	if world2d != null:
		return
	world2d = ForestWorld.new()
	add_child(world2d)
	world2d.setup(art, hud.ui_font)
	atmosphere = AtmosphereLayer.new()
	atmosphere.setup(art, world2d, self)
	add_child(atmosphere)
	if world2d.deer != null:
		world2d.deer.set_atmosphere(atmosphere)
	world2d.zone_changed.connect(func(zone_name: String) -> void:
		if not _use_3d:
			hud.set_zone_name(zone_name)
	)
	world2d.cell_clicked.connect(_on_cell_clicked)


func _set_world_mode(enable_3d: bool, show_hint: bool = true) -> void:
	_use_3d = enable_3d
	hud.set_preview_3d(enable_3d)
	if _use_3d:
		_ensure_world3d()
		world3d.visible = true
		world3d.process_mode = Node.PROCESS_MODE_INHERIT
		if world3d.has_method("set_audio_active"):
			world3d.call("set_audio_active", true)
		if world3d.has_method("set_audio_muted"):
			world3d.call("set_audio_muted", _audio_muted)
		world3d.left_drag_pan_enabled = (hud.active_tool == "inspect")
		world3d.set_overlays(_overlays[0], _overlays[1], _overlays[2], _overlays[3])
		if not _last_snapshot.is_empty():
			world3d.apply_snapshot(_last_snapshot)
		if world2d != null:
			world2d.visible = false
			world2d.process_mode = Node.PROCESS_MODE_DISABLED
		if atmosphere != null:
			atmosphere.set_active(false)
		if show_hint:
			hud.show_toast("已切换至 3D 森林实景（右键旋转视角，滚轮缩放，按 M 切回 2D）", 3.2)
	else:
		_ensure_world2d()
		world2d.visible = true
		world2d.process_mode = Node.PROCESS_MODE_INHERIT
		world2d.left_drag_pan_enabled = (hud.active_tool == "inspect")
		world2d.set_overlays(_overlays[0], _overlays[1], _overlays[2], _overlays[3])
		if atmosphere != null:
			atmosphere.set_active(true)
		if not _last_snapshot.is_empty():
			world2d.apply_snapshot(_last_snapshot)
			if atmosphere != null:
				atmosphere.apply_environment(_last_snapshot.get("environmentView", {}))
		if world3d != null:
			if world3d.has_method("set_audio_active"):
				world3d.call("set_audio_active", false)
			world3d.visible = false
			world3d.process_mode = Node.PROCESS_MODE_DISABLED
		if show_hint:
			hud.show_toast("已切换至 2D 绘本森林（按 M 切回 3D 实景）", 2.8)


func _set_selected_cell(cell: Vector2i) -> void:
	if world3d != null:
		world3d.set_selected_cell(cell)
	if world2d != null:
		world2d.set_selected_cell(cell)


func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_CLOSE_REQUEST and core != null:
		core.stop_managed_core()
	elif what == NOTIFICATION_APPLICATION_FOCUS_OUT or what == NOTIFICATION_WM_WINDOW_FOCUS_OUT:
		if world3d != null and world3d.has_method("set_window_focused"):
			world3d.call("set_window_focused", false)
	elif what == NOTIFICATION_APPLICATION_FOCUS_IN or what == NOTIFICATION_WM_WINDOW_FOCUS_IN:
		if world3d != null and world3d.has_method("set_window_focused"):
			world3d.call("set_window_focused", true)


func _process(delta: float) -> void:
	if _smoke_exit_timer > 0.0:
		_smoke_exit_timer -= delta
		if _smoke_exit_timer <= 0.0:
			var env: Dictionary = _last_snapshot.get("environmentView", {})
			var offers: Array = _last_snapshot.get("visitorView", {}).get("offers", [])
			print("SMOKE_OK mode=%s assets=%d extra=%d connected=%s snapshot=%s tick=%d offers=%d lamp=%s daylight=%s weather=%s events=%s" % [
				"3d" if _use_3d else "2d",
				art.textures.size(),
				art.extra.size(),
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
	var ke := event as InputEventKey
	if not ke.pressed or ke.echo:
		return
	match ke.keycode:
		KEY_M:
			_set_world_mode(not _use_3d, true)
		KEY_N:
			_audio_muted = not _audio_muted
			hud.set_audio_muted(_audio_muted)
			if world3d != null and world3d.has_method("set_audio_muted"):
				world3d.call("set_audio_muted", _audio_muted)
			hud.show_toast("已静音林间声景（按 N 恢复）" if _audio_muted else "已开启林间空间声景", 2.0)
		KEY_SPACE:
			var running := bool(_last_snapshot.get("simulation", {}).get("running", false))
			core.send_control("pause" if running else "run")
		KEY_PERIOD:
			core.send_control("step")
		KEY_1:
			hud.set_active_tool("inspect")
			if world3d != null:
				world3d.left_drag_pan_enabled = true
			if world2d != null:
				world2d.left_drag_pan_enabled = true
		KEY_2:
			hud.set_active_tool("quiet")
			if world3d != null:
				world3d.left_drag_pan_enabled = false
			if world2d != null:
				world2d.left_drag_pan_enabled = false
		KEY_3:
			hud.set_active_tool("offer-food")
			if world3d != null:
				world3d.left_drag_pan_enabled = false
			if world2d != null:
				world2d.left_drag_pan_enabled = false
		KEY_4:
			hud.set_active_tool("call")
			if world3d != null:
				world3d.left_drag_pan_enabled = false
			if world2d != null:
				world2d.left_drag_pan_enabled = false
		KEY_L:
			core.send_visitor({"type": "toggle-lamp"})
		KEY_G:
			hud.toggle_overlay("grid")
		KEY_V:
			hud.toggle_overlay("vision")
		KEY_T:
			hud.toggle_overlay("trail")
		KEY_H:
			hud.toggle_overlay("hazards")
		KEY_R:
			if _use_3d and world3d != null:
				world3d.recenter_camera()
			elif world2d != null:
				world2d.recenter_camera()
		KEY_ESCAPE:
			hud.close_drawers()
			hud.set_active_tool("inspect")
			if world3d != null:
				world3d.left_drag_pan_enabled = true
			if world2d != null:
				world2d.left_drag_pan_enabled = true
			_set_selected_cell(Vector2i(-1, -1))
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
	if _use_3d and world3d != null:
		world3d.apply_snapshot(snapshot)
	elif world2d != null:
		world2d.apply_snapshot(snapshot)
		if atmosphere != null:
			atmosphere.apply_environment(snapshot.get("environmentView", {}))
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
	var tool := hud.active_tool
	if tool == "inspect":
		var cell := Vector2i(gx, gy)
		_set_selected_cell(cell)
		hud.set_selected_cell(cell)
		return

	if _use_3d and world3d != null:
		world3d.pulse_visitor_spot(gx, gy, tool)
	elif world2d != null:
		world2d.pulse_visitor_spot(gx, gy, tool)
	core.send_visitor({"type": tool, "x": gx, "y": gy})

	var agent: Dictionary = _last_snapshot.get("world", {}).get("agent", {})
	var stage := String(_last_snapshot.get("relationshipView", {}).get("stage", "stranger"))
	var dist := absi(gx - int(agent.get("x", 0))) + absi(gy - int(agent.get("y", 0)))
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
