class_name StorybookHUD
extends CanvasLayer

# Minimal Woodland Storybook UI strictly following ART_STYLE.md:
# - Warm ivory (#F5F0DC) paper pills & drawers with subtle trunk-brown borders
# - Bottom-left minimalist visitor toolbar (观察 / 走去 / 留果 n/6 / 轻唤 / 小屋暖灯 / 离开)
# - Collapsible right-side paper drawers (小鹿 / 日记 / 档案 / 天色图层) so the forest breathes
# - Zero chatbox, zero fabricated affinity score

signal control_requested(action: String)
signal tool_selected(tool_name: String)
signal lamp_toggle_requested()
signal visitor_leave_requested()
signal environment_patch_requested(patch: Dictionary)
signal overlay_changed(grid_on: bool, vision_on: bool, trail_on: bool, hazards_on: bool)
signal preview_action_requested(pose: String)
signal recenter_requested()
signal zone_jump_requested(gx: float, gy: float)
signal launch_core_requested()
signal audio_mute_toggled(muted: bool)

var ui_font: Font
var active_tool: String = "inspect"

var _region_label: Label
var _conn_dot: ColorRect
var _conn_label: Label
var _launch_btn: Button

var _status_label: Label
var _error_banner: PanelContainer
var _error_label: Label
var _last_error_text: String = ""
var _step_btn: Button
var _run_btn: Button
var _pause_btn: Button

var _tool_buttons: Dictionary = {}
var _offer_btn: Button
var _lamp_btn: Button
var _leave_btn: Button

var _drawer_panel: PanelContainer
var _drawer_title: Label
var _drawer_scroll: ScrollContainer
var _drawer_body: VBoxContainer
var _active_drawer: String = ""
var _preview_3d := false
var _nav_buttons: Dictionary = {}
var _zone_bar: PanelContainer
var _map_btn: Button
var _audio_btn: Button
var _audio_muted: bool = false
var _zone_buttons: Dictionary = {}

var _cell_card: PanelContainer
var _cell_label: Label
var _toast_panel: PanelContainer
var _toast_label: Label
var _toast_timer: float = 0.0

var _grid_on: bool = false
var _vision_on: bool = false
var _trail_on: bool = true
var _hazards_on: bool = true

var _snapshot: Dictionary = {}
var _selected_cell: Vector2i = Vector2i(-1, -1)


func setup() -> void:
	layer = 10
	ui_font = _create_storybook_font()
	_build_ui()


func show_toast(msg: String, duration: float = 3.2) -> void:
	_toast_label.text = msg
	_toast_panel.visible = true
	_toast_timer = duration


func set_zone_name(zone_name: String) -> void:
	if _region_label != null:
		_region_label.text = "DeerLive  ·  %s" % zone_name
	for z_name in _zone_buttons.keys():
		(_zone_buttons[z_name] as Button).button_pressed = (z_name == zone_name)


func set_connection_state(is_conn: bool, text: String, can_launch: bool) -> void:
	_conn_dot.color = Color("#5d8b58") if is_conn else Color("#c2674a")
	_conn_label.text = text
	_launch_btn.visible = (not is_conn) and can_launch


func set_active_tool(tool_name: String) -> void:
	active_tool = tool_name
	for k in _tool_buttons.keys():
		var btn: Button = _tool_buttons[k]
		btn.button_pressed = (k == tool_name)


func set_selected_cell(cell: Vector2i) -> void:
	_selected_cell = cell
	_update_cell_card()


func set_audio_muted(muted: bool) -> void:
	_audio_muted = muted
	if _audio_btn != null:
		_audio_btn.button_pressed = not muted
		_audio_btn.text = "静音" if muted else "声景"


func toggle_overlay(kind: String) -> void:
	match kind:
		"grid": _grid_on = not _grid_on
		"vision": _vision_on = not _vision_on
		"trail":
			if _preview_3d:
				return
			_trail_on = not _trail_on
		"hazards": _hazards_on = not _hazards_on
	overlay_changed.emit(_grid_on, _vision_on, _trail_on, _hazards_on)
	if _active_drawer == "settings":
		_rebuild_drawer_content()


func close_drawers() -> void:
	_open_drawer("")
	if _zone_bar != null:
		_zone_bar.visible = false
	if _map_btn != null:
		_map_btn.button_pressed = false


func apply_snapshot(snapshot: Dictionary) -> void:
	_snapshot = snapshot
	var world: Dictionary = snapshot.get("world", {})
	var sim: Dictionary = snapshot.get("simulation", {})
	var vis: Dictionary = snapshot.get("visitorView", {})
	var env: Dictionary = snapshot.get("environmentView", {})

	var tick_num := int(world.get("tick", 0))
	var running := bool(sim.get("running", false))
	var busy := bool(sim.get("busy", false))
	var dead := bool(world.get("dead", false))

	var state_text := "林间归于寂静" if dead else ("小鹿正在思考" if busy else ("世界运行中" if running else "世界已暂停"))
	var env_tag := "%s · %s · %s" % [_season_zh(String(env.get("season", "spring"))), _daylight_zh(String(env.get("daylight", "day"))), _weather_zh(String(env.get("weather", "clear")))]
	_status_label.text = "%s  |  第 %d 步  ·  %s" % [state_text, tick_num, env_tag]

	_run_btn.disabled = running or busy or dead
	_pause_btn.disabled = (not running) and (not busy)
	_step_btn.disabled = running or busy or dead

	var offers: Array = vis.get("offers", [])
	var max_spots := int(vis.get("maxSpots", 6))
	_offer_btn.text = "放果子 (%d/%d)" % [offers.size(), max_spots]

	var lamp_on := bool(env.get("cottageLampOn", false))
	_lamp_btn.text = "暖灯 · 亮" if lamp_on else "暖灯 · 灭"
	_lamp_btn.button_pressed = lamp_on
	_leave_btn.disabled = not bool(vis.get("present", false))

	var err_text := String(sim.get("error", "")) if sim.get("error") != null else ""
	if not err_text.is_empty():
		if _error_banner != null:
			var suffix := "" if running else "（点「开始生活」继续）"
			_error_label.text = "⚠ %s%s" % [err_text, suffix]
			_error_banner.visible = true
		if err_text != _last_error_text:
			_last_error_text = err_text
			show_toast("内核提示：" + err_text, 4.5)
	else:
		_last_error_text = ""
		if _error_banner != null:
			_error_banner.visible = false

	_update_cell_card()
	if not _active_drawer.is_empty():
		_rebuild_drawer_content()


func _process(delta: float) -> void:
	if _toast_timer > 0.0:
		_toast_timer -= delta
		if _toast_timer <= 0.0:
			_toast_panel.visible = false


func _create_storybook_font() -> Font:
	var sf := SystemFont.new()
	sf.font_names = PackedStringArray([
		"Songti SC", "STSong", "PingFang SC", "Hiragino Sans GB",
		"Noto Serif CJK SC", "Microsoft YaHei", "sans-serif",
	])
	sf.antialiasing = TextServer.FONT_ANTIALIASING_GRAY
	return sf


func _make_pill_style(bg: Color, border: Color, radius: int = 16, pad_x: int = 14, pad_y: int = 7) -> StyleBoxFlat:
	var sb := StyleBoxFlat.new()
	sb.bg_color = bg
	sb.border_color = border
	sb.set_border_width_all(1)
	sb.set_corner_radius_all(radius)
	sb.content_margin_left = pad_x
	sb.content_margin_right = pad_x
	sb.content_margin_top = pad_y
	sb.content_margin_bottom = pad_y
	sb.shadow_color = Color(0.24, 0.25, 0.18, 0.14)
	sb.shadow_size = 5
	sb.shadow_offset = Vector2(0, 2)
	return sb


func _style_button(btn: Button, toggle: bool = false, accent: Color = WorldCoords.COL_FOREST_GREEN) -> void:
	btn.toggle_mode = toggle
	btn.focus_mode = Control.FOCUS_NONE
	btn.add_theme_font_override("font", ui_font)
	btn.add_theme_font_size_override("font_size", 14)
	btn.add_theme_color_override("font_color", WorldCoords.COL_INK)
	btn.add_theme_color_override("font_hover_color", WorldCoords.COL_INK)
	btn.add_theme_color_override("font_pressed_color", WorldCoords.COL_WARM_IVORY)
	btn.add_theme_color_override("font_disabled_color", Color(0.45, 0.42, 0.35, 0.55))

	var normal := _make_pill_style(Color(0.96, 0.94, 0.86, 0.92), Color(0.55, 0.47, 0.39, 0.46), 14, 12, 6)
	var hover := _make_pill_style(Color(0.99, 0.97, 0.90, 0.98), Color(0.51, 0.59, 0.51, 0.85), 14, 12, 6)
	var pressed := _make_pill_style(accent, Color(0.32, 0.38, 0.31, 0.9), 14, 12, 6)
	var disabled := _make_pill_style(Color(0.92, 0.90, 0.84, 0.60), Color(0.55, 0.47, 0.39, 0.25), 14, 12, 6)
	btn.add_theme_stylebox_override("normal", normal)
	btn.add_theme_stylebox_override("hover", hover)
	btn.add_theme_stylebox_override("pressed", pressed)
	btn.add_theme_stylebox_override("hover_pressed", pressed)
	btn.add_theme_stylebox_override("disabled", disabled)


func _build_ui() -> void:
	var root := Control.new()
	root.set_anchors_preset(Control.PRESET_FULL_RECT)
	root.mouse_filter = Control.MOUSE_FILTER_IGNORE
	add_child(root)

	# --- TOP-LEFT: Region title + Connection pill ---
	var tl_box := HBoxContainer.new()
	tl_box.position = Vector2(18, 16)
	tl_box.add_theme_constant_override("separation", 10)
	root.add_child(tl_box)

	var region_pill := PanelContainer.new()
	region_pill.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.92), Color(0.55, 0.47, 0.39, 0.45)))
	_region_label = Label.new()
	_region_label.text = "DeerLive  ·  小屋草地"
	_region_label.add_theme_font_override("font", ui_font)
	_region_label.add_theme_font_size_override("font_size", 15)
	_region_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
	region_pill.add_child(_region_label)
	tl_box.add_child(region_pill)

	var conn_pill := PanelContainer.new()
	conn_pill.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.88), Color(0.55, 0.47, 0.39, 0.40), 14, 11, 6))
	var conn_h := HBoxContainer.new()
	conn_h.add_theme_constant_override("separation", 7)
	_conn_dot = ColorRect.new()
	_conn_dot.custom_minimum_size = Vector2(9, 9)
	_conn_dot.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_conn_dot.color = Color("#c2674a")
	_conn_label = Label.new()
	_conn_label.text = "连接森林内核中…"
	_conn_label.add_theme_font_override("font", ui_font)
	_conn_label.add_theme_font_size_override("font_size", 13)
	_conn_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
	conn_h.add_child(_conn_dot)
	conn_h.add_child(_conn_label)
	conn_pill.add_child(conn_h)
	tl_box.add_child(conn_pill)

	_launch_btn = Button.new()
	_launch_btn.text = "启动本地森林内核"
	_style_button(_launch_btn, false, WorldCoords.COL_DEER_BROWN)
	_launch_btn.visible = false
	_launch_btn.pressed.connect(func() -> void: launch_core_requested.emit())
	tl_box.add_child(_launch_btn)

	# --- TOP-RIGHT: Status pill ---
	var tr_anchor := MarginContainer.new()
	tr_anchor.set_anchors_preset(Control.PRESET_TOP_RIGHT)
	tr_anchor.grow_horizontal = Control.GROW_DIRECTION_BEGIN
	tr_anchor.add_theme_constant_override("margin_top", 16)
	tr_anchor.add_theme_constant_override("margin_right", 18)
	root.add_child(tr_anchor)

	var tr_v := VBoxContainer.new()
	tr_v.alignment = BoxContainer.ALIGNMENT_END
	tr_v.add_theme_constant_override("separation", 6)

	var status_pill := PanelContainer.new()
	status_pill.size_flags_horizontal = Control.SIZE_SHRINK_END
	status_pill.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.92), Color(0.55, 0.47, 0.39, 0.45)))
	_status_label = Label.new()
	_status_label.text = "等待森林状态…"
	_status_label.add_theme_font_override("font", ui_font)
	_status_label.add_theme_font_size_override("font_size", 14)
	_status_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
	status_pill.add_child(_status_label)
	tr_v.add_child(status_pill)

	_error_banner = PanelContainer.new()
	_error_banner.visible = false
	_error_banner.size_flags_horizontal = Control.SIZE_SHRINK_END
	_error_banner.add_theme_stylebox_override("panel", _make_pill_style(Color(0.97, 0.91, 0.86, 0.96), Color(0.76, 0.40, 0.29, 0.72), 14, 12, 6))
	_error_label = Label.new()
	_error_label.add_theme_font_override("font", ui_font)
	_error_label.add_theme_font_size_override("font_size", 13)
	_error_label.add_theme_color_override("font_color", Color("#7a3522"))
	_error_banner.add_child(_error_label)
	tr_v.add_child(_error_banner)
	tr_anchor.add_child(tr_v)

	# --- BOTTOM-LEFT: Minimal V0.2 Visitor Toolbar ---
	var bl_anchor := MarginContainer.new()
	bl_anchor.set_anchors_preset(Control.PRESET_BOTTOM_LEFT)
	bl_anchor.grow_vertical = Control.GROW_DIRECTION_BEGIN
	bl_anchor.add_theme_constant_override("margin_left", 18)
	bl_anchor.add_theme_constant_override("margin_bottom", 18)
	root.add_child(bl_anchor)

	var bar_bg := PanelContainer.new()
	bar_bg.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.90), Color(0.55, 0.47, 0.39, 0.48), 18, 10, 8))
	var bar_h := HBoxContainer.new()
	bar_h.add_theme_constant_override("separation", 6)

	var tools: Array[Array] = [
		["inspect", "观察", WorldCoords.COL_FOREST_GREEN],
		["quiet", "走去", WorldCoords.COL_FOREST_GREEN],
		["offer-food", "放果子 (0/6)", WorldCoords.COL_BERRY],
		["call", "轻唤", Color("#6a918b")],
	]
	for item in tools:
		var t_key: String = item[0]
		var btn := Button.new()
		btn.text = item[1]
		_style_button(btn, true, item[2])
		btn.button_pressed = (t_key == active_tool)
		btn.pressed.connect(func() -> void:
			set_active_tool(t_key)
			tool_selected.emit(t_key)
		)
		bar_h.add_child(btn)
		_tool_buttons[t_key] = btn
		if t_key == "offer-food":
			_offer_btn = btn

	_lamp_btn = Button.new()
	_lamp_btn.text = "暖灯 · 灭"
	_style_button(_lamp_btn, true, Color("#c78a42"))
	_lamp_btn.pressed.connect(func() -> void: lamp_toggle_requested.emit())
	bar_h.add_child(_lamp_btn)

	_leave_btn = Button.new()
	_leave_btn.text = "离开"
	_style_button(_leave_btn, false)
	_leave_btn.disabled = true
	_leave_btn.pressed.connect(func() -> void: visitor_leave_requested.emit())
	bar_h.add_child(_leave_btn)

	bar_bg.add_child(bar_h)
	bl_anchor.add_child(bar_bg)

	# --- BOTTOM-CENTER: Simulation Playback Controls ---
	var bc_anchor := MarginContainer.new()
	bc_anchor.set_anchors_preset(Control.PRESET_CENTER_BOTTOM)
	bc_anchor.grow_horizontal = Control.GROW_DIRECTION_BOTH
	bc_anchor.grow_vertical = Control.GROW_DIRECTION_BEGIN
	bc_anchor.add_theme_constant_override("margin_bottom", 18)
	root.add_child(bc_anchor)

	var play_h := HBoxContainer.new()
	play_h.add_theme_constant_override("separation", 8)

	_run_btn = Button.new()
	_run_btn.text = "▶ 开始生活"
	_style_button(_run_btn, false)
	_run_btn.pressed.connect(func() -> void: control_requested.emit("run"))

	_pause_btn = Button.new()
	_pause_btn.text = "❚❚ 暂停"
	_style_button(_pause_btn, false)
	_pause_btn.pressed.connect(func() -> void: control_requested.emit("pause"))

	_step_btn = Button.new()
	_step_btn.text = "▸ 走一步"
	_style_button(_step_btn, false)
	_step_btn.pressed.connect(func() -> void: control_requested.emit("step"))

	play_h.add_child(_run_btn)
	play_h.add_child(_pause_btn)
	play_h.add_child(_step_btn)
	bc_anchor.add_child(play_h)

	# --- BOTTOM-RIGHT: Collapsible Drawer Toggles ---
	var br_anchor := MarginContainer.new()
	br_anchor.set_anchors_preset(Control.PRESET_BOTTOM_RIGHT)
	br_anchor.grow_horizontal = Control.GROW_DIRECTION_BEGIN
	br_anchor.grow_vertical = Control.GROW_DIRECTION_BEGIN
	br_anchor.add_theme_constant_override("margin_right", 18)
	br_anchor.add_theme_constant_override("margin_bottom", 18)
	root.add_child(br_anchor)

	var nav_h := HBoxContainer.new()
	nav_h.add_theme_constant_override("separation", 6)
	var nav_specs: Array[Array] = [
		["deer", "小鹿"],
		["journal", "日记"],
		["archive", "档案"],
		["settings", "天色与图层"],
	]
	for spec in nav_specs:
		var key: String = spec[0]
		var btn := Button.new()
		btn.text = spec[1]
		_style_button(btn, true, WorldCoords.COL_FOREST_GREEN)
		btn.pressed.connect(func() -> void:
			_open_drawer("" if _active_drawer == key else key)
		)
		nav_h.add_child(btn)
		_nav_buttons[key] = btn

	_map_btn = Button.new()
	_map_btn.text = "六区地图"
	_style_button(_map_btn, true, WorldCoords.COL_FOREST_GREEN)
	_map_btn.pressed.connect(func() -> void:
		_zone_bar.visible = _map_btn.button_pressed
	)
	nav_h.add_child(_map_btn)

	var recenter_btn := Button.new()
	recenter_btn.text = "回焦"
	_style_button(recenter_btn, false)
	recenter_btn.pressed.connect(func() -> void: recenter_requested.emit())
	nav_h.add_child(recenter_btn)

	_audio_btn = Button.new()
	_audio_btn.text = "声景"
	_style_button(_audio_btn, true, WorldCoords.COL_FOREST_GREEN)
	_audio_btn.button_pressed = true
	_audio_btn.tooltip_text = "林间声景开关（快捷键 N）"
	_audio_btn.pressed.connect(func() -> void:
		var muted: bool = not _audio_btn.button_pressed
		set_audio_muted(muted)
		audio_mute_toggled.emit(muted)
	)
	nav_h.add_child(_audio_btn)
	br_anchor.add_child(nav_h)

	# --- TOP-CENTER COLLAPSIBLE 6-ZONE QUICK JUMP BAR ---
	var tc_anchor := MarginContainer.new()
	tc_anchor.set_anchors_preset(Control.PRESET_CENTER_TOP)
	tc_anchor.grow_horizontal = Control.GROW_DIRECTION_BOTH
	tc_anchor.add_theme_constant_override("margin_top", 16)
	root.add_child(tc_anchor)

	_zone_bar = PanelContainer.new()
	_zone_bar.visible = false
	_zone_bar.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.93), Color(0.55, 0.47, 0.39, 0.48), 16, 8, 6))
	var zone_h := HBoxContainer.new()
	zone_h.add_theme_constant_override("separation", 5)
	var zone_targets: Array[Array] = [
		["小屋草地", 2.2, 3.2],
		["溪边湿地", 5.2, 3.4],
		["浆果林", 9.6, 3.5],
		["针叶松林", 13.6, 3.6],
		["岩洞谷口", 16.8, 3.6],
		["高地花甸", 20.0, 3.6],
	]
	for zt in zone_targets:
		var z_name: String = String(zt[0])
		var zx: float = float(zt[1])
		var zy: float = float(zt[2])
		var zb := Button.new()
		zb.text = z_name
		_style_button(zb, true, WorldCoords.COL_DEER_BROWN)
		zb.pressed.connect(func() -> void: zone_jump_requested.emit(zx, zy))
		zone_h.add_child(zb)
		_zone_buttons[z_name] = zb
	_zone_bar.add_child(zone_h)
	tc_anchor.add_child(_zone_bar)

	# --- RIGHT COLLAPSIBLE PAPER DRAWER ---
	_drawer_panel = PanelContainer.new()
	_drawer_panel.set_anchors_preset(Control.PRESET_RIGHT_WIDE)
	_drawer_panel.offset_left = -372
	_drawer_panel.offset_right = -18
	_drawer_panel.offset_top = 64
	_drawer_panel.offset_bottom = -74
	_drawer_panel.visible = false
	_drawer_panel.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.95), Color(0.55, 0.47, 0.39, 0.55), 16, 16, 14))
	root.add_child(_drawer_panel)

	var drawer_v := VBoxContainer.new()
	drawer_v.add_theme_constant_override("separation", 10)
	_drawer_panel.add_child(drawer_v)

	var head_h := HBoxContainer.new()
	_drawer_title = Label.new()
	_drawer_title.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_drawer_title.add_theme_font_override("font", ui_font)
	_drawer_title.add_theme_font_size_override("font_size", 17)
	_drawer_title.add_theme_color_override("font_color", WorldCoords.COL_INK)
	var close_btn := Button.new()
	close_btn.text = "收起"
	_style_button(close_btn, false)
	close_btn.pressed.connect(func() -> void: _open_drawer(""))
	head_h.add_child(_drawer_title)
	head_h.add_child(close_btn)
	drawer_v.add_child(head_h)

	var sep := HSeparator.new()
	drawer_v.add_child(sep)

	_drawer_scroll = ScrollContainer.new()
	_drawer_scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_drawer_scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	drawer_v.add_child(_drawer_scroll)

	_drawer_body = VBoxContainer.new()
	_drawer_body.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_drawer_body.add_theme_constant_override("separation", 8)
	_drawer_scroll.add_child(_drawer_body)

	# --- SELECTED CELL TOOLTIP CARD (top-left below region pill) ---
	_cell_card = PanelContainer.new()
	_cell_card.position = Vector2(18, 66)
	_cell_card.visible = false
	_cell_card.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.86, 0.94), Color(0.55, 0.47, 0.39, 0.52), 14, 14, 10))
	_cell_label = Label.new()
	_cell_label.add_theme_font_override("font", ui_font)
	_cell_label.add_theme_font_size_override("font_size", 13)
	_cell_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
	_cell_card.add_child(_cell_label)
	root.add_child(_cell_card)

	# --- TOAST NOTIFICATION (above bottom controls) ---
	var toast_anchor := MarginContainer.new()
	toast_anchor.set_anchors_preset(Control.PRESET_CENTER_BOTTOM)
	toast_anchor.grow_horizontal = Control.GROW_DIRECTION_BOTH
	toast_anchor.grow_vertical = Control.GROW_DIRECTION_BEGIN
	toast_anchor.mouse_filter = Control.MOUSE_FILTER_IGNORE
	toast_anchor.add_theme_constant_override("margin_bottom", 76)
	root.add_child(toast_anchor)

	_toast_panel = PanelContainer.new()
	_toast_panel.visible = false
	_toast_panel.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_toast_panel.add_theme_stylebox_override("panel", _make_pill_style(Color(0.27, 0.25, 0.19, 0.88), Color(0.84, 0.87, 0.72, 0.55), 14, 16, 8))
	_toast_label = Label.new()
	_toast_label.add_theme_font_override("font", ui_font)
	_toast_label.add_theme_font_size_override("font_size", 14)
	_toast_label.add_theme_color_override("font_color", WorldCoords.COL_WARM_IVORY)
	_toast_panel.add_child(_toast_label)
	toast_anchor.add_child(_toast_panel)


func _open_drawer(name_key: String) -> void:
	_active_drawer = name_key
	for k in _nav_buttons.keys():
		(_nav_buttons[k] as Button).button_pressed = (k == name_key)
	_drawer_panel.visible = not name_key.is_empty()
	if _drawer_panel.visible:
		_rebuild_drawer_content()


func _rebuild_drawer_content() -> void:
	for child in _drawer_body.get_children():
		child.queue_free()
	match _active_drawer:
		"deer":
			_drawer_title.text = "林间小鹿"
			_build_deer_drawer()
		"journal":
			_drawer_title.text = "森林日记"
			_build_journal_drawer()
		"archive":
			_drawer_title.text = "记忆与成长档案"
			_build_archive_drawer()
		"settings":
			_drawer_title.text = "天色与观察图层"
			_build_settings_drawer()


func _add_note(text: String, size: int = 13, color: Color = WorldCoords.COL_INK) -> Label:
	var lbl := Label.new()
	lbl.text = text
	lbl.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	lbl.add_theme_font_override("font", ui_font)
	lbl.add_theme_font_size_override("font_size", size)
	lbl.add_theme_color_override("font_color", color)
	_drawer_body.add_child(lbl)
	return lbl


func _add_section_heading(title: String) -> void:
	var lbl := _add_note(title, 14, Color("#59493a"))
	lbl.add_theme_color_override("font_color", Color("#59493a"))


func _add_stat_row(title: String, value: int, fill_col: Color) -> void:
	var h := HBoxContainer.new()
	h.add_theme_constant_override("separation", 8)
	var lbl := Label.new()
	lbl.text = "%s  %d/100" % [title, value]
	lbl.custom_minimum_size = Vector2(106, 0)
	lbl.add_theme_font_override("font", ui_font)
	lbl.add_theme_font_size_override("font_size", 13)
	lbl.add_theme_color_override("font_color", WorldCoords.COL_INK)
	h.add_child(lbl)

	var bar := ProgressBar.new()
	bar.min_value = 0
	bar.max_value = 100
	bar.value = value
	bar.show_percentage = false
	bar.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	bar.custom_minimum_size = Vector2(0, 12)
	var bg := StyleBoxFlat.new()
	bg.bg_color = Color(0.84, 0.81, 0.72, 0.8)
	bg.set_corner_radius_all(6)
	var fg := StyleBoxFlat.new()
	fg.bg_color = fill_col
	fg.set_corner_radius_all(6)
	bar.add_theme_stylebox_override("background", bg)
	bar.add_theme_stylebox_override("fill", fg)
	h.add_child(bar)
	_drawer_body.add_child(h)


func _build_deer_drawer() -> void:
	var world: Dictionary = _snapshot.get("world", {})
	if world.is_empty():
		_add_note("等待森林快照…")
		return
	var agent: Dictionary = world.get("agent", {})
	var goal: Dictionary = _snapshot.get("goalView", {})
	var rel: Dictionary = _snapshot.get("relationshipView", {})
	var sim: Dictionary = _snapshot.get("simulation", {})

	_add_note("%s · 第 %d 步 · 位置 (%d, %d) · 随身果子 %d" % [
		String(agent.get("name", "小鹿")),
		int(world.get("tick", 0)),
		int(agent.get("x", 0)),
		int(agent.get("y", 0)),
		int(agent.get("food", 0)),
	], 14)

	_add_stat_row("饥饿", int(agent.get("hunger", 0)), Color("#c47c54"))
	_add_stat_row("精力", int(agent.get("energy", 0)), Color("#6f9474"))
	_add_stat_row("体力", int(agent.get("health", 100)), Color("#b76b64"))
	_add_stat_row("好奇", int(agent.get("curiosity", 0)), Color("#789ca0"))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("当前去向")
	_add_note(String(goal.get("label", "林间自由漫步")))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("林间访客关系（由真实经历自然演化）")
	var stage_map: Dictionary = {"stranger": "初遇陌生", "cautious": "慢慢熟悉", "wary": "谨慎观望", "familiar": "彼此熟络"}
	var raw_stage: Variant = rel.get("stage", "stranger")
	var stage_key: String = str(raw_stage) if raw_stage != null else "stranger"
	var stage_zh: String = String(stage_map.get(stage_key, "初遇陌生"))
	_add_note("阶段：%s · 曾取食留果 %d 次 · 受惊 %d 次 · 安静陪伴 %d 次" % [
		stage_zh,
		int(rel.get("foodReceived", rel.get("foodCount", 0))),
		int(rel.get("startledCount", rel.get("startleCount", 0))),
		int(rel.get("quietCount", 0)),
	])

	var raw_ms: Variant = _snapshot.get("meetingSpot", _snapshot.get("visitorView", {}).get("meetingSpot", null))
	var raw_ks: Variant = _snapshot.get("keepsakes", _snapshot.get("visitorView", {}).get("keepsakes", []))
	var ks_list: Array = raw_ks as Array if typeof(raw_ks) == TYPE_ARRAY else []
	if typeof(raw_ms) == TYPE_DICTIONARY or not ks_list.is_empty():
		_drawer_body.add_child(HSeparator.new())
		_add_section_heading("常遇地标与小鹿回赠")
		if typeof(raw_ms) == TYPE_DICTIONARY:
			var ms: Dictionary = raw_ms
			var ms_name: String = str(ms.get("name", "林间草地"))
			_add_note("常遇地标：%s（%d, %d） · 曾在此相遇 %d 次" % [
				ms_name, int(ms.get("x", 0)), int(ms.get("y", 0)), int(ms.get("count", 0))
			])
		if not ks_list.is_empty():
			for item in ks_list:
				if typeof(item) == TYPE_DICTIONARY:
					var kdict: Dictionary = item
					_add_note("· %s（第 %d 步，自%s → %s）" % [
						str(kdict.get("name", "林间小物")),
						int(kdict.get("placedAtTick", 0)),
						str(kdict.get("fromPlace", "林间")),
						str(kdict.get("dropPlace", "小屋门口")),
					])

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("本地动作预览（不影响世界步数）")
	_add_preview_row({"drink": "溪边饮水", "sleep": "草地小憩"})
	if _preview_3d:
		_add_preview_row({"gather": "低头采集", "eat": "进食咀嚼", "hurt": "受惊恢复"})
		_add_preview_row({"stretch": "伸懒腰", "shake": "抖水珠", "groom": "理毛"})
		_add_preview_row({"happy": "欢喜蹦跳", "alert": "警觉张望"})

	_add_note("心智模型：%s" % String(sim.get("model", "—")), 12, Color(0.42, 0.39, 0.31, 0.85))


func set_preview_3d(enabled: bool) -> void:
	if _preview_3d == enabled:
		return
	_preview_3d = enabled
	if _active_drawer in ["deer", "settings"]:
		_rebuild_drawer_content()


func _add_preview_row(poses: Dictionary) -> void:
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 6)
	for pose in poses:
		var button := Button.new()
		button.text = poses[pose]
		_style_button(button, false)
		button.pressed.connect(preview_action_requested.emit.bind(pose))
		row.add_child(button)
	_drawer_body.add_child(row)


func _build_journal_drawer() -> void:
	var views: Array = _snapshot.get("eventViews", [])
	if views.is_empty():
		_add_note("森林还很安静，点击「走一步」或「开始生活」记录小鹿的第一步。")
		return
	var start_i := maxi(0, views.size() - 25)
	for i in range(views.size() - 1, start_i - 1, -1):
		var v: Dictionary = views[i]
		var card := PanelContainer.new()
		card.add_theme_stylebox_override("panel", _make_pill_style(Color(0.99, 0.97, 0.91, 0.9), Color(0.55, 0.47, 0.39, 0.30), 10, 10, 7))
		var cv := VBoxContainer.new()
		cv.add_theme_constant_override("separation", 2)
		var head := Label.new()
		head.text = "第 %d 步 · %s" % [int(v.get("tick", 0)), String(v.get("actionLabel", "行动"))]
		head.add_theme_font_override("font", ui_font)
		head.add_theme_font_size_override("font_size", 13)
		head.add_theme_color_override("font_color", Color("#5d4b3b"))
		var body := Label.new()
		body.text = String(v.get("summary", v.get("outcome", "")))
		body.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		body.add_theme_font_override("font", ui_font)
		body.add_theme_font_size_override("font_size", 13)
		body.add_theme_color_override("font_color", WorldCoords.COL_INK)
		cv.add_child(head)
		cv.add_child(body)
		card.add_child(cv)
		_drawer_body.add_child(card)


func _build_archive_drawer() -> void:
	var rel: Dictionary = _snapshot.get("relationshipView", {})
	var recent_enc: Array = rel.get("recent", [])
	_add_section_heading("访客记忆")
	if recent_enc.is_empty():
		_add_note("还没有和访客的互动记忆。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for item in recent_enc:
			if typeof(item) == TYPE_DICTIONARY:
				_add_note("· 第 %d 步：%s" % [int(item.get("tick", 0)), String(item.get("summary", item.get("outcome", "")))])

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("自我判断（信念）")
	var beliefs: Array = _snapshot.get("thinking", {}).get("active", [])
	if beliefs.is_empty():
		_add_note("小鹿还在摸索这片森林。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for b in beliefs:
			if typeof(b) == TYPE_DICTIONARY:
				_add_note("· %s" % String(b.get("statement", "")))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("活跃心愿")
	var desires: Array = _snapshot.get("motivation", {}).get("active", [])
	if desires.is_empty():
		_add_note("暂无长期心愿记录。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for d in desires:
			if typeof(d) == TYPE_DICTIONARY:
				_add_note("· %s" % String(d.get("statement", "")))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("已知地形旧伤")
	var hazards: Array = _snapshot.get("hazards", [])
	if hazards.is_empty():
		_add_note("尚未遇到危险地形。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for hz in hazards:
			if typeof(hz) == TYPE_DICTIONARY:
				_add_note("· (%s) 曾受伤 %d 次" % [String(hz.get("position", "")), int(hz.get("count", 1))])


func _build_settings_drawer() -> void:
	var env: Dictionary = _snapshot.get("environmentView", {})
	var cur_day := String(env.get("daylight", "day"))
	var cur_weather := String(env.get("weather", "clear"))
	var cur_season := String(env.get("season", "spring"))
	var manual := bool(env.get("manualOverride", false))

	_add_section_heading("时段氛围预设（联动天色与小屋暖灯）")
	var preset_row := HBoxContainer.new()
	preset_row.add_theme_constant_override("separation", 6)
	var cur_lamp := bool(env.get("cottageLampOn", false))
	var presets: Array[Array] = [
		["日间·晴朗", cur_day == "day" and cur_weather == "clear" and not cur_lamp, {"daylight": "day", "weather": "clear", "cottageLampOn": false}],
		["黄昏·落日", cur_day == "dusk" and cur_weather == "clear", {"daylight": "dusk", "weather": "clear"}],
		["夜晚·静谧", cur_day == "night" and cur_lamp, {"daylight": "night", "weather": "clear", "cottageLampOn": true}],
	]
	for p_item in presets:
		var p_btn := Button.new()
		p_btn.text = String(p_item[0])
		p_btn.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		_style_button(p_btn, true, WorldCoords.COL_DEER_BROWN)
		p_btn.button_pressed = bool(p_item[1])
		var p_patch: Dictionary = p_item[2]
		p_btn.pressed.connect(func() -> void: environment_patch_requested.emit(p_patch))
		preset_row.add_child(p_btn)
	_drawer_body.add_child(preset_row)

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("真实世界天色（同步至 Core 存档）")
	_add_choice_row("光线", [["day", "日间"], ["dusk", "黄昏"], ["night", "夜晚"]], cur_day, func(v: String) -> void:
		environment_patch_requested.emit({"daylight": v})
	)
	_add_choice_row("天气", [["clear", "晴朗"], ["rain", "细雨"], ["snow", "落雪"]], cur_weather, func(v: String) -> void:
		environment_patch_requested.emit({"weather": v})
	)
	_add_choice_row("季节", [["spring", "春绿"], ["summer", "盛夏"], ["autumn", "秋色"], ["winter", "冬白"]], cur_season, func(v: String) -> void:
		environment_patch_requested.emit({"season": v})
	)
	if manual:
		var auto_btn := Button.new()
		auto_btn.text = "恢复昼夜、天气与四季自然节律"
		_style_button(auto_btn, false)
		auto_btn.pressed.connect(func() -> void: environment_patch_requested.emit({"manualOverride": false}))
		_drawer_body.add_child(auto_btn)
	else:
		_add_note("当前按步数自然轮转（24 步一昼夜 · 36 步一天气 · 96 步一季节）", 12, Color(0.42, 0.39, 0.31, 0.85))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("观察图层")
	var layers: Array[Array] = [
		["grid", "世界格网 (G)", _grid_on],
		["vision", "小鹿视野 (V)", _vision_on],
		["trail", "最近足迹 (T)", _trail_on],
		["hazards", "旧伤标记 (H)", _hazards_on],
	]
	for item in layers:
		var k: String = item[0]
		if _preview_3d and k == "trail":
			continue
		var cb := CheckButton.new()
		cb.text = item[1]
		cb.button_pressed = bool(item[2])
		cb.focus_mode = Control.FOCUS_NONE
		cb.add_theme_font_override("font", ui_font)
		cb.add_theme_font_size_override("font_size", 13)
		cb.add_theme_color_override("font_color", WorldCoords.COL_INK)
		cb.toggled.connect(func(_v: bool) -> void: toggle_overlay(k))
		_drawer_body.add_child(cb)

	_drawer_body.add_child(HSeparator.new())
	_add_note("快捷键：左键拖拽/触控板双指滑动/方向键 游览六大区 · 滚轮/捏合缩放 · R 回焦 · 空格 开始/暂停 · . 走一步 · 1–4 切换工具 · L 暖灯 · N 声景开关 · M 切换 2D/3D", 12, Color(0.42, 0.39, 0.31, 0.85))


func _add_choice_row(title: String, options: Array, active_val: String, on_pick: Callable) -> void:
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 6)
	var lbl := Label.new()
	lbl.text = title
	lbl.custom_minimum_size = Vector2(44, 0)
	lbl.add_theme_font_override("font", ui_font)
	lbl.add_theme_font_size_override("font_size", 13)
	lbl.add_theme_color_override("font_color", WorldCoords.COL_INK)
	row.add_child(lbl)
	for opt in options:
		var val: String = opt[0]
		var btn := Button.new()
		btn.text = opt[1]
		btn.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		_style_button(btn, true)
		btn.button_pressed = (val == active_val)
		btn.pressed.connect(func() -> void: on_pick.call(val))
		row.add_child(btn)
	_drawer_body.add_child(row)


func _update_cell_card() -> void:
	if _selected_cell.x < 0 or _snapshot.is_empty():
		_cell_card.visible = false
		return
	var world: Dictionary = _snapshot.get("world", {})
	var env: Dictionary = _snapshot.get("environmentView", {})
	var lines: PackedStringArray = ["格位 (%d, %d) · %s" % [_selected_cell.x, _selected_cell.y, WorldCoords.zone_name_for_x(float(_selected_cell.x))]]
	for p in world.get("places", []):
		if typeof(p) == TYPE_DICTIONARY and int(p.get("x", -1)) == _selected_cell.x and int(p.get("y", -1)) == _selected_cell.y:
			var pname: String = String(p.get("name", ""))
			var line: String = pname
			if int(p.get("capacity", 0)) > 0:
				line += " · 野果 %d/%d" % [int(p.get("food", 0)), int(p.get("capacity", 0))]
			lines.append(line)
			if (pname.ends_with("小屋") or pname.ends_with("木屋") or pname.ends_with("住所")) and bool(env.get("cottageLampOn", false)):
				lines.append("小屋暖灯：已点亮（夜晚或雨雪时旁歇可避风）")
	for offer in _snapshot.get("visitorView", {}).get("offers", []):
		if typeof(offer) == TYPE_DICTIONARY and int(offer.get("x", -1)) == _selected_cell.x and int(offer.get("y", -1)) == _selected_cell.y:
			lines.append("访客留下的果子 ×%d" % int(offer.get("food", 1)))
	var raw_ms: Variant = _snapshot.get("meetingSpot", _snapshot.get("visitorView", {}).get("meetingSpot", null))
	if typeof(raw_ms) == TYPE_DICTIONARY:
		var ms: Dictionary = raw_ms
		if int(ms.get("x", -1)) == _selected_cell.x and int(ms.get("y", -1)) == _selected_cell.y:
			lines.append("常遇地标：%s（曾在此相遇 %d 次）" % [str(ms.get("name", "林间草地")), int(ms.get("count", 0))])
	var raw_ks: Variant = _snapshot.get("keepsakes", _snapshot.get("visitorView", {}).get("keepsakes", []))
	if typeof(raw_ks) == TYPE_ARRAY:
		for item in (raw_ks as Array):
			if typeof(item) == TYPE_DICTIONARY:
				var ks: Dictionary = item
				if int(ks.get("x", -1)) == _selected_cell.x and int(ks.get("y", -1)) == _selected_cell.y:
					lines.append("小鹿回赠：%s（第 %d 步从%s衔回）" % [
						str(ks.get("name", "林间小物")),
						int(ks.get("placedAtTick", 0)),
						str(ks.get("fromPlace", "林间")),
					])
	var pos_key := "%d,%d" % [_selected_cell.x, _selected_cell.y]
	for hz in _snapshot.get("hazards", []):
		if typeof(hz) == TYPE_DICTIONARY and String(hz.get("position", "")) == pos_key:
			lines.append("小鹿曾在此受过环境伤害（%d 次）" % int(hz.get("count", 1)))
	_cell_label.text = "\n".join(lines)
	_cell_card.visible = true


func _daylight_zh(d: String) -> String:
	match d:
		"dusk": return "黄昏"
		"night": return "夜晚"
		_: return "日间"


func _weather_zh(w: String) -> String:
	match w:
		"rain": return "细雨"
		"snow": return "落雪"
		_: return "晴朗"


func _season_zh(s: String) -> String:
	match s:
		"summer": return "盛夏"
		"autumn": return "金秋"
		"winter": return "冬日"
		_: return "春日"
