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
signal quality_changed(light: bool)
var light_quality: bool = false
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
var _restart_btn: Button

var _gameover_overlay: ColorRect
var _gameover_title: Label
var _gameover_cause_label: Label
var _gameover_outcome_label: Label
var _gameover_place_label: Label
var _gameover_stats_grid: GridContainer
var _was_dead: bool = false
var _gameover_dismissed: bool = false

var _tool_buttons: Dictionary = {}
var _offer_btn: Button
var _lamp_btn: Button
var _leave_btn: Button

var _drawer_panel: PanelContainer
var _drawer_title: Label
var _drawer_scroll: ScrollContainer
var _drawer_body: VBoxContainer
var _active_drawer: String = ""
var _nav_buttons: Dictionary = {}
var _zone_bar: PanelContainer
var _zone_bar_box: HBoxContainer
var _frontier_zone_mode: bool = false
var _last_online_rsi_gen: int = -1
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
var _hazards_on: bool = false

var _snapshot: Dictionary = {}
var _selected_cell: Vector2i = Vector2i(-1, -1)
var _last_drawer_sig: String = ""
var _last_cell_sig: String = ""
var _last_gameover_sig: String = ""

var _style_btn_normal: StyleBoxFlat
var _style_btn_hover: StyleBoxFlat
var _style_btn_disabled: StyleBoxFlat
var _style_btn_pressed_cache: Dictionary = {}
var _style_journal_card: StyleBoxFlat
var _style_stat_tile: StyleBoxFlat
var _style_bar_bg: StyleBoxFlat


func setup() -> void:
	layer = 10
	ui_font = _create_storybook_font()
	_style_btn_normal = _make_pill_style(Color(0.96, 0.94, 0.86, 0.92), Color(0.55, 0.47, 0.39, 0.46), 14, 12, 6)
	_style_btn_hover = _make_pill_style(Color(0.99, 0.97, 0.90, 0.98), Color(0.51, 0.59, 0.51, 0.85), 14, 12, 6)
	_style_btn_disabled = _make_pill_style(Color(0.92, 0.90, 0.84, 0.60), Color(0.55, 0.47, 0.39, 0.25), 14, 12, 6)
	_style_journal_card = _make_pill_style(Color(0.99, 0.97, 0.91, 0.9), Color(0.55, 0.47, 0.39, 0.30), 10, 10, 7)
	_style_stat_tile = _make_pill_style(Color(0.99, 0.97, 0.91, 0.92), Color(0.55, 0.47, 0.39, 0.28), 10, 10, 7)
	_style_bar_bg = StyleBoxFlat.new()
	_style_bar_bg.bg_color = Color(0.84, 0.81, 0.72, 0.8)
	_style_bar_bg.set_corner_radius_all(6)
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
		"hazards": _hazards_on = not _hazards_on
		_: return
	overlay_changed.emit(_grid_on, _vision_on, _trail_on, _hazards_on)
	if _active_drawer == "settings":
		_rebuild_drawer_content()


func is_gameover_open() -> bool:
	return _gameover_overlay != null and _gameover_overlay.visible


func dismiss_gameover() -> void:
	_gameover_dismissed = true
	if _gameover_overlay != null:
		_gameover_overlay.visible = false


func close_drawers() -> void:
	_open_drawer("")
	if _zone_bar != null:
		_zone_bar.visible = false
	if _map_btn != null:
		_map_btn.button_pressed = false


func _rebuild_zone_bar(frontier_on: bool) -> void:
	_frontier_zone_mode = frontier_on
	if _map_btn != null:
		_map_btn.text = "林域地图" if frontier_on else "六区地图"
	if _zone_bar_box == null:
		return
	for child in _zone_bar_box.get_children():
		child.queue_free()
	_zone_buttons.clear()
	var zone_targets: Array = [
		["小屋草地", 2.2, 3.2],
		["溪边湿地", 5.2, 3.4],
		["风口山脊", 30.5, 4.5],
		["下游河湾", 10.0, 14.0],
		["背阴松林", 30.5, 14.5],
		["外林湖湾", 120.0, -35.0],
		["远山松岭", -180.0, 140.0],
	] if frontier_on else [
		["小屋草地", 2.2, 3.2],
		["溪边湿地", 5.2, 3.4],
		["浆果林", 9.6, 3.5],
		["针叶松林", 13.6, 3.6],
		["岩洞谷口", 16.8, 3.6],
		["高地花甸", 20.0, 3.6],
	]
	for zt in zone_targets:
		var z_name: String = str(zt[0])
		var zx: float = float(zt[1])
		var zy: float = float(zt[2])
		var zb := Button.new()
		zb.text = z_name
		_style_button(zb, true, WorldCoords.COL_DEER_BROWN)
		zb.pressed.connect(func() -> void: zone_jump_requested.emit(zx, zy))
		_zone_bar_box.add_child(zb)
		_zone_buttons[z_name] = zb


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
	var wind_text := _wind_zh(str(env.get("wind", "west")))
	var clk_raw: Variant = snapshot.get("clockView", null)
	if typeof(clk_raw) == TYPE_DICTIONARY and not (clk_raw as Dictionary).is_empty():
		var clk: Dictionary = clk_raw
		if not dead and bool(clk.get("sleeping", false)):
			var sleep_mode := str(clk.get("sleepMode", "sanctuary"))
			var scale_f := float(clk.get("timeScale", 4.0))
			var scale_txt := ("%d" % int(round(scale_f))) if is_equal_approx(scale_f, round(scale_f)) else ("%.1f" % scale_f)
			state_text = ("林间浅眠中（×%s）" % scale_txt) if sleep_mode == "light" else ("安全区安眠中（×%s）" % scale_txt)
		var yr_n := int(clk.get("year", 1))
		var season_lbl := str(clk.get("seasonLabel", _season_zh(str(env.get("season", "spring")))))
		var solar_term := str(clk.get("solarTerm", ""))
		var time_txt := str(clk.get("timeText", "06:30"))
		var temp_c := int(round(float(clk.get("ambientTempC", 15.0))))
		var term_seg := (" · " + solar_term) if not solar_term.is_empty() else ""
		_status_label.text = "%s  |  第 %d 年 · %s%s · %s · %d°C · %s · %s" % [
			state_text,
			yr_n,
			season_lbl,
			term_seg,
			time_txt,
			temp_c,
			_weather_zh(str(env.get("weather", "clear"))),
			wind_text,
		]
	else:
		var rhythm_raw: Variant = snapshot.get("timeRhythmView", null)
		var day_phase_text := _daylight_zh(str(env.get("daylight", "day")))
		var day_prefix := ""
		if typeof(rhythm_raw) == TYPE_DICTIONARY:
			var rd: Dictionary = rhythm_raw
			var p_lbl := str(rd.get("phaseLabel", ""))
			if not p_lbl.is_empty():
				day_phase_text = p_lbl
			var d_num := int(rd.get("dayNumber", 0))
			if d_num >= 1:
				day_prefix = "第 %d 天 · " % d_num
		var env_tag := "%s · %s · %s · %s" % [_season_zh(str(env.get("season", "spring"))), day_phase_text, _weather_zh(str(env.get("weather", "clear"))), wind_text]
		var annual_raw: Variant = snapshot.get("annualView", null)
		var year_prefix := ""
		if typeof(annual_raw) == TYPE_DICTIONARY:
			var yr := int((annual_raw as Dictionary).get("year", 1))
			if yr >= 2:
				year_prefix = "第 %d 年 · " % yr
		_status_label.text = "%s  |  %s%s第 %d 步  ·  %s" % [state_text, year_prefix, day_prefix, tick_num, env_tag]

	_run_btn.disabled = running or busy or dead
	_pause_btn.disabled = (not running) and (not busy)
	_step_btn.disabled = running or busy or dead
	if _restart_btn != null:
		_restart_btn.visible = dead
	_sync_gameover_state(snapshot, world, dead)

	var offers: Array = vis.get("offers", [])
	var max_spots := int(vis.get("maxSpots", 6))
	_offer_btn.text = "放果子 (%d/%d)" % [offers.size(), max_spots]

	var fv_raw: Variant = snapshot.get("frontierView", null)
	var frontier_on: bool = (fv_raw is Dictionary) and bool((fv_raw as Dictionary).get("enabled", false))
	if frontier_on != _frontier_zone_mode:
		_rebuild_zone_bar(frontier_on)

	var orsi_raw: Variant = snapshot.get("onlineRsiView", null)
	if orsi_raw is Dictionary:
		var orsi: Dictionary = orsi_raw
		var orsi_gen: int = int(orsi.get("generation", 0))
		if _last_online_rsi_gen < 0:
			_last_online_rsi_gen = orsi_gen
		elif str(orsi.get("status", "")) == "promoted" and orsi_gen > _last_online_rsi_gen:
			_last_online_rsi_gen = orsi_gen
			show_toast("夜间梦境巩固：法典晋升至第 %d 代并已热重载生效" % orsi_gen, 4.5)

	var lamp_on := bool(env.get("cottageLampOn", false))
	_lamp_btn.text = "暖灯 · 亮" if lamp_on else "暖灯 · 灭"
	_lamp_btn.button_pressed = lamp_on
	_lamp_btn.disabled = dead
	_leave_btn.disabled = dead or not bool(vis.get("present", false))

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
		var sig: String = _drawer_signature(_active_drawer)
		if sig != _last_drawer_sig:
			_last_drawer_sig = sig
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

	var accent_key: String = accent.to_html(true)
	var pressed: StyleBoxFlat
	if _style_btn_pressed_cache.has(accent_key):
		pressed = _style_btn_pressed_cache[accent_key] as StyleBoxFlat
	else:
		pressed = _make_pill_style(accent, Color(0.32, 0.38, 0.31, 0.9), 14, 12, 6)
		_style_btn_pressed_cache[accent_key] = pressed
	btn.add_theme_stylebox_override("normal", _style_btn_normal)
	btn.add_theme_stylebox_override("hover", _style_btn_hover)
	btn.add_theme_stylebox_override("pressed", pressed)
	btn.add_theme_stylebox_override("hover_pressed", pressed)
	btn.add_theme_stylebox_override("disabled", _style_btn_disabled)


func _make_label(text: String = "", size: int = 13, color: Color = WorldCoords.COL_INK, align: HorizontalAlignment = HORIZONTAL_ALIGNMENT_LEFT, wrap: bool = false) -> Label:
	var lbl: Label = Label.new()
	lbl.text = text
	lbl.horizontal_alignment = align
	if wrap:
		lbl.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	lbl.add_theme_font_override("font", ui_font)
	lbl.add_theme_font_size_override("font_size", size)
	lbl.add_theme_color_override("font_color", color)
	return lbl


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
	_region_label = _make_label("DeerLive  ·  小屋草地", 15)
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
	_conn_label = _make_label("连接森林内核中…", 13)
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
	_status_label = _make_label("等待森林状态…", 14)
	status_pill.add_child(_status_label)
	tr_v.add_child(status_pill)

	_error_banner = PanelContainer.new()
	_error_banner.visible = false
	_error_banner.size_flags_horizontal = Control.SIZE_SHRINK_END
	_error_banner.add_theme_stylebox_override("panel", _make_pill_style(Color(0.97, 0.91, 0.86, 0.96), Color(0.76, 0.40, 0.29, 0.72), 14, 12, 6))
	_error_label = _make_label("", 13, Color("#7a3522"))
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

	_restart_btn = Button.new()
	_restart_btn.text = "↺ 重新开始"
	_style_primary_button(_restart_btn, Color("#4e7350"), Color("#3e5d40"))
	_restart_btn.visible = false
	_restart_btn.pressed.connect(_trigger_restart)

	play_h.add_child(_run_btn)
	play_h.add_child(_pause_btn)
	play_h.add_child(_step_btn)
	play_h.add_child(_restart_btn)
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
	_zone_bar_box = HBoxContainer.new()
	_zone_bar_box.add_theme_constant_override("separation", 5)
	_zone_bar.add_child(_zone_bar_box)
	_rebuild_zone_bar(false)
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
	_drawer_title = _make_label("", 17)
	_drawer_title.size_flags_horizontal = Control.SIZE_EXPAND_FILL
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
	_cell_label = _make_label("", 13)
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
	_toast_label = _make_label("", 14, WorldCoords.COL_WARM_IVORY)
	_toast_panel.add_child(_toast_label)
	toast_anchor.add_child(_toast_panel)

	# --- GAME OVER STORYBOOK MODAL OVERLAY ---
	_build_gameover_overlay(root)


func _style_primary_button(btn: Button, bg: Color, hover_bg: Color) -> void:
	btn.toggle_mode = false
	btn.focus_mode = Control.FOCUS_NONE
	btn.add_theme_font_override("font", ui_font)
	btn.add_theme_font_size_override("font_size", 14)
	btn.add_theme_color_override("font_color", WorldCoords.COL_WARM_IVORY)
	btn.add_theme_color_override("font_hover_color", WorldCoords.COL_WARM_IVORY)
	btn.add_theme_color_override("font_pressed_color", WorldCoords.COL_WARM_IVORY)
	btn.add_theme_color_override("font_disabled_color", Color(0.92, 0.90, 0.84, 0.65))
	var normal: StyleBoxFlat = _make_pill_style(bg, Color(0.24, 0.34, 0.25, 0.85), 14, 16, 7)
	var hover: StyleBoxFlat = _make_pill_style(hover_bg, Color(0.20, 0.30, 0.21, 0.95), 14, 16, 7)
	var pressed: StyleBoxFlat = _make_pill_style(hover_bg.darkened(0.12), Color(0.16, 0.24, 0.17, 0.95), 14, 16, 7)
	btn.add_theme_stylebox_override("normal", normal)
	btn.add_theme_stylebox_override("hover", hover)
	btn.add_theme_stylebox_override("pressed", pressed)
	btn.add_theme_stylebox_override("hover_pressed", pressed)


func _trigger_restart() -> void:
	_gameover_dismissed = false
	if _gameover_overlay != null:
		_gameover_overlay.visible = false
	show_toast("正在为小鹿开启新的林间生活…", 2.8)
	control_requested.emit("restart")


func _build_gameover_overlay(root: Control) -> void:
	_gameover_overlay = ColorRect.new()
	_gameover_overlay.set_anchors_preset(Control.PRESET_FULL_RECT)
	_gameover_overlay.color = Color(0.11, 0.10, 0.08, 0.56)
	_gameover_overlay.mouse_filter = Control.MOUSE_FILTER_STOP
	_gameover_overlay.visible = false
	root.add_child(_gameover_overlay)

	var center: CenterContainer = CenterContainer.new()
	center.set_anchors_preset(Control.PRESET_FULL_RECT)
	_gameover_overlay.add_child(center)

	var card: PanelContainer = PanelContainer.new()
	card.custom_minimum_size = Vector2(460, 0)
	card.add_theme_stylebox_override("panel", _make_pill_style(Color(0.96, 0.94, 0.87, 0.98), Color(0.54, 0.44, 0.35, 0.65), 20, 28, 24))
	center.add_child(card)

	var box: VBoxContainer = VBoxContainer.new()
	box.add_theme_constant_override("separation", 12)
	card.add_child(box)

	box.add_child(_make_label("GAME OVER  ·  林间归于寂静", 12, Color("#8d4232"), HORIZONTAL_ALIGNMENT_CENTER))
	_gameover_title = _make_label("小鹿的这一生画上了句号", 21, WorldCoords.COL_INK, HORIZONTAL_ALIGNMENT_CENTER)
	box.add_child(_gameover_title)

	var cause_panel: PanelContainer = PanelContainer.new()
	cause_panel.add_theme_stylebox_override("panel", _make_pill_style(Color(0.95, 0.88, 0.84, 0.96), Color(0.75, 0.42, 0.34, 0.52), 12, 14, 9))
	_gameover_cause_label = _make_label("", 14, Color("#7c3322"), HORIZONTAL_ALIGNMENT_CENTER, true)
	cause_panel.add_child(_gameover_cause_label)
	box.add_child(cause_panel)

	_gameover_outcome_label = _make_label("", 13, Color("#4c4337"), HORIZONTAL_ALIGNMENT_CENTER, true)
	box.add_child(_gameover_outcome_label)

	_gameover_place_label = _make_label("", 12, Color("#746756"), HORIZONTAL_ALIGNMENT_CENTER)
	box.add_child(_gameover_place_label)

	box.add_child(HSeparator.new())

	_gameover_stats_grid = GridContainer.new()
	_gameover_stats_grid.columns = 3
	_gameover_stats_grid.add_theme_constant_override("h_separation", 10)
	_gameover_stats_grid.add_theme_constant_override("v_separation", 8)
	box.add_child(_gameover_stats_grid)

	box.add_child(HSeparator.new())

	var btn_row: HBoxContainer = HBoxContainer.new()
	btn_row.alignment = BoxContainer.ALIGNMENT_CENTER
	btn_row.add_theme_constant_override("separation", 10)

	var new_life_btn: Button = Button.new()
	new_life_btn.text = "开启新的一生"
	_style_primary_button(new_life_btn, Color("#4e7350"), Color("#3f6041"))
	new_life_btn.pressed.connect(_trigger_restart)

	var diary_btn: Button = Button.new()
	diary_btn.text = "查看森林日记"
	_style_button(diary_btn, false)
	diary_btn.pressed.connect(func() -> void:
		dismiss_gameover()
		_open_drawer("journal")
	)

	var stay_btn: Button = Button.new()
	stay_btn.text = "留在林间"
	_style_button(stay_btn, false)
	stay_btn.pressed.connect(dismiss_gameover)

	btn_row.add_child(new_life_btn)
	btn_row.add_child(diary_btn)
	btn_row.add_child(stay_btn)
	box.add_child(btn_row)


func _add_gameover_stat_tile(label_text: String, value_text: String) -> void:
	var tile: PanelContainer = PanelContainer.new()
	tile.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	tile.add_theme_stylebox_override("panel", _style_stat_tile)
	var col: VBoxContainer = VBoxContainer.new()
	col.add_theme_constant_override("separation", 2)
	col.add_child(_make_label(label_text, 11, Color("#766857"), HORIZONTAL_ALIGNMENT_CENTER))
	col.add_child(_make_label(value_text, 15, WorldCoords.COL_INK, HORIZONTAL_ALIGNMENT_CENTER))
	tile.add_child(col)
	_gameover_stats_grid.add_child(tile)


func _sync_gameover_state(snapshot: Dictionary, world: Dictionary, dead: bool) -> void:
	if _gameover_overlay == null:
		return
	if not dead:
		_was_dead = false
		_gameover_dismissed = false
		_last_gameover_sig = ""
		_gameover_overlay.visible = false
		return

	if not _was_dead:
		_was_dead = true
		_gameover_dismissed = false

	var raw_gov: Variant = snapshot.get("gameOverView", null)
	var gov: Dictionary = raw_gov if typeof(raw_gov) == TYPE_DICTIONARY else {}
	var survived: int = int(gov.get("survivedTicks", int(world.get("tick", 0))))
	var cause: String = String(gov.get("cause", "健康耗尽，倒在林间草地上"))
	var gov_sig: String = "%d|%s" % [survived, cause]
	if gov_sig != _last_gameover_sig:
		_last_gameover_sig = gov_sig
		var agent: Dictionary = world.get("agent", {})
		var deer_name: String = String(agent.get("name", "小鹿"))
		var outcome: String = String(gov.get("fatalOutcome", "这一生在林间画上了句号。"))
		var raw_pos: Variant = gov.get("finalPosition", null)
		var pos_dict: Dictionary = raw_pos if typeof(raw_pos) == TYPE_DICTIONARY else agent
		var fx: int = int(pos_dict.get("x", int(agent.get("x", 0))))
		var fy: int = int(pos_dict.get("y", int(agent.get("y", 0))))
		var raw_place: Variant = gov.get("finalPlace", null)
		var place_text: String = String(raw_place) if raw_place != null and not String(raw_place).is_empty() else WorldCoords.zone_name_for_x(float(fx))

		_gameover_title.text = "%s的这一生，停在了第 %d 步" % [deer_name, survived]
		_gameover_cause_label.text = "终局原因：%s" % cause
		_gameover_outcome_label.text = outcome
		_gameover_place_label.text = "倒下位置：(%d, %d) · %s" % [fx, fy, place_text]

		for child in _gameover_stats_grid.get_children():
			child.queue_free()
		var raw_stats: Variant = gov.get("stats", null)
		var stats: Dictionary = raw_stats if typeof(raw_stats) == TYPE_DICTIONARY else {}
		var visits_dict: Dictionary = world.get("visits", {})
		_add_gameover_stat_tile("踏足林地", "%d 格" % int(stats.get("visitedCells", visits_dict.size())))
		_add_gameover_stat_tile("采得野果", "%d 份" % int(stats.get("collectedFood", 0)))
		_add_gameover_stat_tile("进食次数", "%d 次" % int(stats.get("mealsEaten", 0)))
		_add_gameover_stat_tile("安稳休整", "%d 次" % int(stats.get("rests", 0)))
		_add_gameover_stat_tile("山猫扑击", "%d 次" % int(stats.get("predatorPounces", 0)))
		_add_gameover_stat_tile("险地负伤", "%d 次" % int(stats.get("hazardHits", 0)))

	_gameover_overlay.visible = not _gameover_dismissed


func _drawer_signature(drawer_key: String) -> String:
	var world: Dictionary = _snapshot.get("world", {})
	var tick_num: int = int(world.get("tick", -1))
	match drawer_key:
		"deer":
			var a: Dictionary = world.get("agent", {})
			var rel: Dictionary = _snapshot.get("relationshipView", {})
			var raw_ks: Variant = _snapshot.get("keepsakes", _snapshot.get("visitorView", {}).get("keepsakes", []))
			var ks_len: int = (raw_ks as Array).size() if typeof(raw_ks) == TYPE_ARRAY else 0
			return "d:%d|%d,%d|%d|%d|%d|%s|%s|%d" % [
				tick_num, int(a.get("x", 0)), int(a.get("y", 0)), int(a.get("hunger", 0)), int(a.get("energy", 0)),
				int(a.get("health", 100)), str(_snapshot.get("goalView", {}).get("label", "")),
				str(rel.get("stage", "")), ks_len,
			]
		"journal":
			var views: Array = _snapshot.get("journalViews", _snapshot.get("eventViews", []))
			var last: Dictionary = views.back() if not views.is_empty() else {}
			return "j:%d|%d|%d|%d" % [tick_num, views.size(), int(last.get("tick", -1)), int(last.get("seq", 0))]
		"archive":
			var rel: Dictionary = _snapshot.get("relationshipView", {})
			var beliefs: Array = _snapshot.get("thinking", {}).get("active", [])
			var desires: Array = _snapshot.get("motivation", {}).get("active", [])
			var hazards: Array = _snapshot.get("hazards", [])
			var terr_raw: Variant = _snapshot.get("territoryView", null)
			var terr_count := 0
			if typeof(terr_raw) == TYPE_DICTIONARY:
				var td: Dictionary = terr_raw
				terr_count = (td.get("verifiedSafe", []) as Array).size() + (td.get("predatorHotspots", []) as Array).size()
			return "a:%d|%d|%d|%d|%d|%d" % [tick_num, (rel.get("recent", []) as Array).size(), beliefs.size(), desires.size(), hazards.size(), terr_count]
		"settings":
			var env: Dictionary = _snapshot.get("environmentView", {})
			return "s:%s|%s|%s|%s|%s|%s|%s|%s|%s" % [
				str(env.get("daylight", "")), str(env.get("weather", "")), str(env.get("season", "")),
				str(env.get("cottageLampOn", false)), str(env.get("manualOverride", false)),
				str(light_quality), str(_grid_on), str(_vision_on), str(_hazards_on),
			]
		_:
			return ""


func _open_drawer(name_key: String) -> void:
	_active_drawer = name_key
	for k in _nav_buttons.keys():
		(_nav_buttons[k] as Button).button_pressed = (k == name_key)
	_drawer_panel.visible = not name_key.is_empty()
	if _drawer_panel.visible:
		_last_drawer_sig = _drawer_signature(name_key)
		_rebuild_drawer_content()
	else:
		_last_drawer_sig = ""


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
	var lbl: Label = _make_label(text, size, color, HORIZONTAL_ALIGNMENT_LEFT, true)
	_drawer_body.add_child(lbl)
	return lbl


func _add_section_heading(title: String) -> void:
	_add_note(title, 14, Color("#59493a"))


func _add_stat_row(title: String, value: int, fill_col: Color) -> void:
	var h := HBoxContainer.new()
	h.add_theme_constant_override("separation", 8)
	var lbl: Label = _make_label("%s  %d/100" % [title, value], 13)
	lbl.custom_minimum_size = Vector2(106, 0)
	h.add_child(lbl)

	var bar := ProgressBar.new()
	bar.min_value = 0
	bar.max_value = 100
	bar.value = value
	bar.show_percentage = false
	bar.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	bar.custom_minimum_size = Vector2(0, 12)
	var fg := StyleBoxFlat.new()
	fg.bg_color = fill_col
	fg.set_corner_radius_all(6)
	bar.add_theme_stylebox_override("background", _style_bar_bg)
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

	var stage: String = str(_snapshot.get("growthStage", "fawn"))
	var stage_name: String = {"fawn": "幼年", "yearling": "成长", "stag": "成熟"}.get(stage, "幼年")
	_add_note("%s · %s期 · 第 %d 步 · 位置 (%d, %d)" % [
		str(agent.get("name", "小鹿")), stage_name,
		int(world.get("tick", 0)),
		int(agent.get("x", 0)),
		int(agent.get("y", 0)),
	], 14)
	var gv_raw: Variant = _snapshot.get("growthView", null)
	if gv_raw is Dictionary and not (gv_raw as Dictionary).is_empty():
		var gv: Dictionary = gv_raw
		var next_s: Variant = gv.get("nextStage", null)
		var next_lbl := "一岁成长鹿" if str(next_s) == "yearling" else ("成熟公鹿" if str(next_s) == "stag" else "")
		var next_part := (" → %s(%d%%)" % [next_lbl, int(gv.get("progressPct", 0))]) if not next_lbl.is_empty() else "（已完全成熟）"
		_add_note("月龄发育：%.1f 月龄（%.1f 有效天）%s · %s" % [
			float(gv.get("ageMonths", 0.0)),
			float(gv.get("growthDays", 0.0)),
			next_part,
			str(gv.get("nutritionLabel", "营养充沛")),
		], 12, Color("#4c6444"))
	var fv_raw: Variant = _snapshot.get("frontierView", null)
	if fv_raw is Dictionary:
		var cr_raw: Variant = (fv_raw as Dictionary).get("concealedRefuge", null)
		if cr_raw is Dictionary and bool((cr_raw as Dictionary).get("concealed", false)):
			var rname: String = str((cr_raw as Dictionary).get("name", "天然藏身所"))
			_add_note("藏身遮蔽：已伏入 %s，外界捕食者难以察觉" % rname, 12, Color("#3f6b4b"))
	var clk_v: Variant = _snapshot.get("clockView", null)
	if typeof(clk_v) == TYPE_DICTIONARY and not (clk_v as Dictionary).is_empty():
		var cd: Dictionary = clk_v
		var sleep_note := ""
		if bool(cd.get("sleeping", false)):
			var sm := str(cd.get("sleepMode", "sanctuary"))
			var sf := float(cd.get("timeScale", 4.0))
			var st := ("%d" % int(round(sf))) if is_equal_approx(sf, round(sf)) else ("%.1f" % sf)
			sleep_note = (" · 林间浅眠 ×%s" % st) if sm == "light" else (" · 安眠快进 ×%s" % st)
		_add_note("节气与体感：第 %d 年 · %s·%s（第 %d/365 日）· %s · 气温 %d°C（体感 %d°C）%s" % [
			int(cd.get("year", 1)),
			str(cd.get("seasonLabel", "春日")),
			str(cd.get("solarTerm", "立春")),
			int(cd.get("calendarDay365", 1)),
			str(cd.get("timeText", "06:30")),
			int(round(float(cd.get("ambientTempC", 15.0)))),
			int(round(float(cd.get("feltTempC", 15.0)))),
			sleep_note,
		], 12, Color("#5f5546"))
	else:
		var rhythm_v: Variant = _snapshot.get("timeRhythmView", null)
		if typeof(rhythm_v) == TYPE_DICTIONARY:
			var cue_txt := str((rhythm_v as Dictionary).get("cue", ""))
			if not cue_txt.is_empty():
				_add_note("林间时序：%s" % cue_txt, 12, Color("#5f5546"))

	_add_stat_row("饥饿", int(agent.get("hunger", 0)), Color("#c47c54"))
	_add_stat_row("精力", int(agent.get("energy", 0)), Color("#6f9474"))
	_add_stat_row("健康", int(agent.get("health", 100)), Color("#b76b64"))
	_add_stat_row("好奇", int(agent.get("curiosity", 0)), Color("#789ca0"))
	var views: Array = _snapshot.get("journalViews", _snapshot.get("eventViews", []))
	if not views.is_empty():
		var last: Dictionary = views.back()
		if last.get("tick") == world.get("tick") and last.has("injury"):
			_add_note(str(last.injury), 14)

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
	_add_preview_row({"gather": "低头采集", "eat": "进食咀嚼", "hurt": "受惊恢复"})
	_add_preview_row({"stretch": "伸懒腰", "shake": "抖水珠", "groom": "理毛"})
	_add_preview_row({"happy": "欢喜蹦跳", "alert": "警觉张望"})
	var movement: Dictionary = {"run": "林间奔跑", "jump": "腾身跳跃"}
	if stage in ["yearling", "stag"]:
		movement["defend"] = "短角前顶" if stage == "yearling" else "挑角自卫"
	_add_preview_row(movement)

	_add_note("心智模型：%s" % String(sim.get("model", "—")), 12, Color(0.42, 0.39, 0.31, 0.85))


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
	var views: Array = _snapshot.get("journalViews", _snapshot.get("eventViews", []))
	if views.is_empty():
		_add_note("森林还很安静，点击「走一步」或「开始生活」记录小鹿的第一步。")
		return
	var start_i := maxi(0, views.size() - 25)
	for i in range(views.size() - 1, start_i - 1, -1):
		var v: Dictionary = views[i]
		var card := PanelContainer.new()
		card.add_theme_stylebox_override("panel", _style_journal_card)
		var cv := VBoxContainer.new()
		cv.add_theme_constant_override("separation", 2)
		var step: int = int(v.get("tick", 0))
		var when_text: String = "第 %d 步" % step
		if int(v.get("seq", 0)) > 0:
			when_text = "迈出第一步前" if step == 0 else "第 %d 步后" % step
		cv.add_child(_make_label("%s · %s" % [when_text, String(v.get("actionLabel", "行动"))], 13, Color("#5d4b3b")))
		cv.add_child(_make_label(String(v.get("summary", v.get("outcome", ""))), 13, WorldCoords.COL_INK, HORIZONTAL_ALIGNMENT_LEFT, true))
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
	var thinking_block: Dictionary = _snapshot.get("thinking", {})
	var meta_rules: Array = thinking_block.get("metaActive", [])
	var meta_gen: int = int(thinking_block.get("metaGeneration", 0))
	_add_section_heading("林间生存法典（第 %d 代 · 跨生死传承）" % meta_gen)
	if meta_rules.is_empty():
		_add_note("尚未沉淀跨生死法宝，随历练与 Mind-RSI 自动积累。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for rule in meta_rules:
			if typeof(rule) == TYPE_DICTIONARY:
				var cat_tag := _codex_category_zh(str(rule.get("category", "survival_balance")))
				var stats_raw: Variant = rule.get("lifesaveStats", null)
				var stat_suffix := ""
				if typeof(stats_raw) == TYPE_DICTIONARY:
					var st: Dictionary = stats_raw
					if int(st.get("total", 0)) > 0:
						stat_suffix = "（死局救命 %d/%d）" % [int(st.get("saved", 0)), int(st.get("total", 0))]
				_add_note("· [%s] %s%s" % [cat_tag, str(rule.get("statement", "")), stat_suffix])
	var orsi_drawer_raw: Variant = _snapshot.get("onlineRsiView", null)
	if orsi_drawer_raw is Dictionary and bool((orsi_drawer_raw as Dictionary).get("enabled", false)):
		var od: Dictionary = orsi_drawer_raw
		_add_note("夜间梦境巩固：%s" % str(od.get("summary", "待命")), 12, Color("#4c6444"))

	_drawer_body.add_child(HSeparator.new())
	var annual_v: Variant = _snapshot.get("annualView", null)
	if typeof(annual_v) == TYPE_DICTIONARY:
		var ad: Dictionary = annual_v
		_add_section_heading("生命年轮 · 第 %d 年（%s）" % [int(ad.get("year", 1)), str(ad.get("ageLabel", "林间幼鹿"))])
		var clk_arch: Variant = _snapshot.get("clockView", null)
		if typeof(clk_arch) == TYPE_DICTIONARY and not (clk_arch as Dictionary).is_empty():
			var cad: Dictionary = clk_arch
			_add_note("本年进度：%d%%（第 %d / 365 日 · %s·%s）" % [
				int(round(float(ad.get("yearProgress", 0.0)) * 100.0)),
				int(cad.get("calendarDay365", 1)),
				str(cad.get("seasonLabel", "春日")),
				str(cad.get("solarTerm", "立春")),
			], 13, Color(0.45, 0.41, 0.34, 0.85))
		else:
			_add_note("本年进度：%d%%（第 %d / 384 步）" % [int(round(float(ad.get("yearProgress", 0.0)) * 100.0)), int(ad.get("tickInYear", 0))], 13, Color(0.45, 0.41, 0.34, 0.85))
		_drawer_body.add_child(HSeparator.new())

	_add_section_heading("领地认知（经验自然涌现）")
	var terr_v: Variant = _snapshot.get("territoryView", null)
	var has_terr := false
	if typeof(terr_v) == TYPE_DICTIONARY:
		var td: Dictionary = terr_v
		var safe_list: Array = td.get("verifiedSafe", [])
		var hot_list: Array = td.get("predatorHotspots", [])
		for item in safe_list:
			if typeof(item) == TYPE_DICTIONARY:
				has_terr = true
				_add_note("· [自认安全区] %s" % str((item as Dictionary).get("summary", "")), 13, Color("#3d6140"))
		for item in hot_list:
			if typeof(item) == TYPE_DICTIONARY:
				has_terr = true
				_add_note("· [山猫高频区] %s" % str((item as Dictionary).get("summary", "")), 13, Color("#8a4337"))
	if not has_terr:
		_add_note("尚未通过足够经历认定安全栖息区或山猫高频区。", 13, Color(0.45, 0.41, 0.34, 0.8))

	_drawer_body.add_child(HSeparator.new())
	_add_section_heading("本局自我判断（信念与作息）")
	var beliefs: Array = thinking_block.get("active", [])
	if beliefs.is_empty():
		_add_note("小鹿还在摸索这片森林。", 13, Color(0.45, 0.41, 0.34, 0.8))
	else:
		for b in beliefs:
			if typeof(b) == TYPE_DICTIONARY:
				var bd: Dictionary = b
				var scope_tag := "[作息] " if str(bd.get("scope", "")) == "routine" else ""
				_add_note("· %s%s" % [scope_tag, str(bd.get("statement", ""))])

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
				_add_note("· (%s) %s" % [str(hz.get("position", "")), _old_injury(hz)])

	var fv_raw: Variant = _snapshot.get("frontierView", null)
	if fv_raw is Dictionary and bool((fv_raw as Dictionary).get("enabled", false)):
		var fv: Dictionary = fv_raw
		var sq_list: Variant = fv.get("squirrels", [])
		if sq_list is Array and not (sq_list as Array).is_empty():
			_drawer_body.add_child(HSeparator.new())
			_add_section_heading("林间生态 · 四区松鼠")
			var region_names: Array[String] = ["旧林谷地", "风口山脊", "下游河湾", "背阴松林"]
			for sq_raw in (sq_list as Array):
				if sq_raw is Dictionary:
					var sq: Dictionary = sq_raw
					var ridx: int = int(sq.get("regionIndex", 0))
					var rname: String = region_names[ridx] if ridx >= 0 and ridx < region_names.size() else "林间"
					_add_note("· %s：%s（藏果 %d，发芽 %d）" % [
						rname,
						str(sq.get("action", "听风")),
						int(sq.get("reserve", 0)),
						int(sq.get("seedlings", 0)),
					], 12)


func _old_injury(hz: Dictionary) -> String:
	var losses: PackedStringArray = []
	for entry: Array in [["healthLoss", "健康-"], ["energyLoss", "精力-"], ["extraHunger", "饥饿+"]]:
		var amount: int = int(hz.get(entry[0], 0))
		if amount > 0:
			losses.append(str(entry[1], amount))
	return "第 %d 步 · %s" % [int(hz.get("tick", 0)), "，".join(losses)]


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
	_add_choice_row("画质", [["fine", "绘本精致"], ["light", "轻盈流畅"]], "light" if light_quality else "fine", func(v: String) -> void:
		light_quality = v == "light"
		quality_changed.emit(light_quality)
		_rebuild_drawer_content.call_deferred()
	)
	_add_section_heading("观察图层")
	var layers: Array[Array] = [
		["grid", "世界格网 (G)", _grid_on],
		["vision", "小鹿视野 (V)", _vision_on],
		["hazards", "旧伤标记 (H)", _hazards_on],
	]
	for item in layers:
		var k: String = item[0]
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
	_add_note("快捷键：左键拖拽/触控板双指滑动/方向键 游览六大区 · 滚轮/捏合缩放 · R 回焦 · 空格 开始/暂停 · . 走一步 · 1–4 切换工具 · L 暖灯 · N 声景开关", 12, Color(0.42, 0.39, 0.31, 0.85))


func _add_choice_row(title: String, options: Array, active_val: String, on_pick: Callable) -> void:
	var row := HBoxContainer.new()
	row.add_theme_constant_override("separation", 6)
	var lbl: Label = _make_label(title, 13)
	lbl.custom_minimum_size = Vector2(44, 0)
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
		_last_cell_sig = ""
		return
	var world: Dictionary = _snapshot.get("world", {})
	var env: Dictionary = _snapshot.get("environmentView", {})
	var vis: Dictionary = _snapshot.get("visitorView", {})
	var offers: Array = vis.get("offers", [])
	var cell_sig: String = "%d,%d|%d|%s|%d|%d" % [
		_selected_cell.x, _selected_cell.y, int(world.get("tick", 0)),
		str(env.get("cottageLampOn", false)), offers.size(), (_snapshot.get("hazards", []) as Array).size(),
	]
	if cell_sig == _last_cell_sig and _cell_card.visible:
		return
	_last_cell_sig = cell_sig
	var lines: PackedStringArray = ["格位 (%d, %d) · %s" % [_selected_cell.x, _selected_cell.y, WorldCoords.zone_name_for_x(float(_selected_cell.x))]]
	for p in world.get("places", []):
		if typeof(p) == TYPE_DICTIONARY and int(p.get("x", -1)) == _selected_cell.x and int(p.get("y", -1)) == _selected_cell.y:
			var pname: String = String(p.get("name", ""))
			var line: String = pname
			if int(p.get("capacity", 0)) > 0:
				var food: int = int(p.get("food", 0))
				var label: String = "野果"
				for view: Dictionary in _snapshot.get("ecologyView", {}).get("places", []):
					if Vector2i(view.x,view.y) == _selected_cell:
						var fk: String = str(view.get("foodKind", "")) if view.get("foodKind") != null else ""
						var fk_map := {"spring_sprout": "春芽早果", "summer_berry": "林间浆果", "autumn_nut": "秋实坚果", "winter_forage": "耐寒冬食", "hazard_forage": "林间野果"}
						label = str(fk_map.get(fk, {"fungus":"菌菇","strawberry":"草莓"}.get(view.get("species",""),"浆果")))
						food = int(view.get("harvestable",food))
						if view.stage == "recovering":
							label += " · 休养中"
						elif view.stage == "dormant":
							label += " · 休眠中"
						break
				line += " · %s %d/%d" % [label, food, int(p.get("capacity", 0))]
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
			lines.append(_old_injury(hz))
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


func _wind_zh(w: String) -> String:
	match w:
		"east": return "东风"
		"north": return "北风"
		"south": return "南风"
		_: return "西风"


func _codex_category_zh(cat: String) -> String:
	match cat:
		"early_warning": return "预警避险"
		"predator_escape": return "照面逃生"
		"hazard_escape": return "险地脱困"
		"routine_habitat": return "作息栖息"
		_: return "体能续航"
