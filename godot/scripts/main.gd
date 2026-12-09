class_name DeerLiveMain
extends Node

# Root scene coordinator wiring CoreClient <-> ForestWorld <-> AtmosphereLayer <-> StorybookHUD.
# Keeps all simulation, memory, SQLite persistence, and LLM logic inside Node/TS Core (src/).

var art: ArtRegistry
var core: CoreClient
var world: ForestWorld
var atmosphere: AtmosphereLayer
var hud: StorybookHUD

var _last_snapshot: Dictionary = {}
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

	art = ArtRegistry.new()
	if not art.load_all():
		push_error("DeerLive: 加载森林素材失败，请确认仓库存在 web/assets/storybook/manifest.json")

	hud = StorybookHUD.new()
	add_child(hud)
	hud.setup()

	world = ForestWorld.new()
	add_child(world)
	world.setup(art, hud.ui_font)

	atmosphere = AtmosphereLayer.new()
	atmosphere.setup(art, world, self)
	add_child(atmosphere)

	core = CoreClient.new()
	add_child(core)

	# Wire CoreClient -> Scene & HUD
	core.connected_changed.connect(_on_connected_changed)
	core.state_received.connect(_on_state_received)
	core.action_error.connect(func(msg: String) -> void: hud.show_toast(msg, 4.0))

	# Wire ForestWorld -> Main / HUD
	world.zone_changed.connect(func(zone_name: String) -> void: hud.set_zone_name(zone_name))
	world.cell_clicked.connect(_on_cell_clicked)

	# Wire HUD -> CoreClient / ForestWorld
	hud.control_requested.connect(func(action: String) -> void: core.send_control(action))
	hud.tool_selected.connect(func(tool_name: String) -> void:
		world.left_drag_pan_enabled = (tool_name == "inspect")
		if tool_name != "inspect":
			world.set_selected_cell(Vector2i(-1, -1))
			hud.set_selected_cell(Vector2i(-1, -1))
	)
	hud.lamp_toggle_requested.connect(func() -> void: core.send_visitor({"type": "toggle-lamp"}))
	hud.visitor_leave_requested.connect(func() -> void: core.send_visitor({"type": "leave"}))
	hud.environment_patch_requested.connect(func(patch: Dictionary) -> void: core.send_environment(patch))
	hud.overlay_changed.connect(func(g: bool, v: bool, t: bool, h: bool) -> void: world.set_overlays(g, v, t, h))
	hud.preview_action_requested.connect(func(pose: String) -> void: world.deer.preview_action(pose))
	hud.recenter_requested.connect(func() -> void: world.recenter_camera())
	hud.zone_jump_requested.connect(func(gx: float, gy: float) -> void: world.focus_cell(gx, gy))
	hud.launch_core_requested.connect(func() -> void:
		if core.launch_local_core(true):
			hud.show_toast("正在启动本地森林内核（22×9 六区森林）…", 4.0)
	)


func _process(delta: float) -> void:
	if _smoke_exit_timer > 0.0:
		_smoke_exit_timer -= delta
		if _smoke_exit_timer <= 0.0:
			var env: Dictionary = _last_snapshot.get("environmentView", {})
			var offers: Array = _last_snapshot.get("visitorView", {}).get("offers", [])
			print("SMOKE_OK assets=%d extra=%d connected=%s snapshot=%s tick=%d offers=%d lamp=%s daylight=%s weather=%s events=%s" % [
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
		KEY_SPACE:
			var running := bool(_last_snapshot.get("simulation", {}).get("running", false))
			core.send_control("pause" if running else "run")
		KEY_PERIOD:
			core.send_control("step")
		KEY_1:
			hud.set_active_tool("inspect")
			world.left_drag_pan_enabled = true
		KEY_2:
			hud.set_active_tool("quiet")
			world.left_drag_pan_enabled = false
		KEY_3:
			hud.set_active_tool("offer-food")
			world.left_drag_pan_enabled = false
		KEY_4:
			hud.set_active_tool("call")
			world.left_drag_pan_enabled = false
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
			world.recenter_camera()
		KEY_ESCAPE:
			hud.close_drawers()
			hud.set_active_tool("inspect")
			world.left_drag_pan_enabled = true
			world.set_selected_cell(Vector2i(-1, -1))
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
	world.apply_snapshot(snapshot)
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
		world.set_selected_cell(cell)
		hud.set_selected_cell(cell)
		return

	world.pulse_visitor_spot(gx, gy, tool)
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
