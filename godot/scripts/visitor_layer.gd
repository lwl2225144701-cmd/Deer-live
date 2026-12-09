class_name VisitorLayer
extends Node2D

# Renders multi-point visitor berry offers (using watercolor visitor_offer_1/2.png),
# the quiet visitor's warm wooden lantern + real PointLight2D, acoustic call ripples,
# and immediate click watercolor pulses. Nodes live inside ForestWorld's YSort container!

var _art: ArtRegistry
var _ui_font: Font
var _ysort_parent: Node2D
var _pulse_layer: _ClickPulseLayer

var _offer_nodes: Dictionary = {} # "x,y" -> Node2D
var _lantern_node: _VisitorLanternNode


func setup(art: ArtRegistry, ysort_parent: Node2D, ground_fx_parent: Node2D, ui_font: Font) -> void:
	_art = art
	_ysort_parent = ysort_parent
	_ui_font = ui_font

	_pulse_layer = _ClickPulseLayer.new()
	ground_fx_parent.add_child(_pulse_layer)

	_lantern_node = _VisitorLanternNode.new()
	_lantern_node.setup(_art.get_extra("light_radial"), _ui_font)
	_lantern_node.visible = false
	_ysort_parent.add_child(_lantern_node)


func pulse_spot(gx: int, gy: int, kind: String) -> void:
	if _pulse_layer != null:
		_pulse_layer.add_pulse(WorldCoords.grid_to_world(gx, gy), kind)


func apply_snapshot(snapshot: Dictionary) -> void:
	var vis: Dictionary = snapshot.get("visitorView", {})
	var env: Dictionary = snapshot.get("environmentView", {})
	var daylight := String(env.get("daylight", "day"))

	# 1. Sync multi-point visitor offers (persist after visitor leaves)
	var offers: Array = vis.get("offers", [])
	var seen_keys: Dictionary = {}
	var vis_present := bool(vis.get("present", false)) and vis.get("x") != null and vis.get("y") != null
	var vis_cell := Vector2i(int(vis.get("x", -99)), int(vis.get("y", -99))) if vis_present else Vector2i(-99, -99)

	for item in offers:
		if typeof(item) != TYPE_DICTIONARY:
			continue
		var ox := int(item.get("x", 0))
		var oy := int(item.get("y", 0))
		var food := int(item.get("food", 1))
		if food <= 0:
			continue
		var k := "%d,%d" % [ox, oy]
		seen_keys[k] = true
		var offer_node: _OfferNode
		if _offer_nodes.has(k):
			offer_node = _offer_nodes[k]
		else:
			offer_node = _OfferNode.new()
			offer_node.setup(_art, _ui_font)
			_ysort_parent.add_child(offer_node)
			_offer_nodes[k] = offer_node
		offer_node.position = WorldCoords.grid_to_world(ox, oy)
		offer_node.update_offer(food, vis_present and vis_cell == Vector2i(ox, oy))

	for existing_key in _offer_nodes.keys():
		if not seen_keys.has(existing_key):
			var dead_node: Node2D = _offer_nodes[existing_key]
			dead_node.queue_free()
			_offer_nodes.erase(existing_key)

	# 2. Sync visitor lantern presence, posture & light strength
	if vis_present:
		_lantern_node.visible = true
		_lantern_node.set_target(WorldCoords.grid_to_world(vis_cell.x, vis_cell.y), String(vis.get("posture", "quiet")), daylight)
	else:
		_lantern_node.visible = false


class _OfferNode:
	extends Node2D

	var _art: ArtRegistry
	var _shadow: Sprite2D
	var _sprite: Sprite2D
	var _pill: PanelContainer
	var _label: Label

	func setup(art: ArtRegistry, ui_font: Font) -> void:
		_art = art
		_shadow = VisualPalette.create_contact_shadow(24.0, 9.5, 0.44, Vector2(3.5, 6.0))
		add_child(_shadow)

		_sprite = Sprite2D.new()
		_sprite.centered = true
		_sprite.position = Vector2(0.0, -4.0)
		_sprite.material = VisualPalette.create_offer_material()
		add_child(_sprite)

		_pill = PanelContainer.new()
		_pill.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_pill.z_index = 12
		var style := StyleBoxFlat.new()
		style.bg_color = Color(0.96, 0.94, 0.86, 0.88)
		style.border_color = Color(0.71, 0.35, 0.32, 0.45)
		style.set_border_width_all(1)
		style.set_corner_radius_all(9)
		style.content_margin_left = 7
		style.content_margin_right = 7
		style.content_margin_top = 2
		style.content_margin_bottom = 2
		_pill.add_theme_stylebox_override("panel", style)

		_label = Label.new()
		_label.add_theme_color_override("font_color", Color("#6e3b34"))
		_label.add_theme_font_size_override("font_size", 11)
		if ui_font != null:
			_label.add_theme_font_override("font", ui_font)
		_pill.add_child(_label)
		add_child(_pill)

	func update_offer(food: int, visitor_here: bool) -> void:
		var tex := _art.get_extra("visitor_offer_2" if food > 1 else "visitor_offer_1")
		if tex != null:
			_sprite.texture = tex
			var target_h := 62.0 if food > 1 else 54.0
			var s := target_h / maxf(1.0, tex.get_size().y)
			_sprite.scale = Vector2(s, s)
		_label.text = "留果 ×%d" % food if food > 1 else "留果"
		_pill.visible = not visitor_here
		if _pill.visible:
			var sz := _pill.get_combined_minimum_size()
			_pill.size = sz
			_pill.position = Vector2(-sz.x * 0.5, 16.0)


class _VisitorLanternNode:
	extends Node2D

	var _light: PointLight2D
	var _pill: PanelContainer
	var _label: Label
	var _posture: String = "quiet"
	var _daylight: String = "day"
	var _time: float = 0.0
	var _target_pos: Vector2 = Vector2.ZERO
	var _has_pos: bool = false

	func setup(light_tex: Texture2D, ui_font: Font) -> void:
		_light = PointLight2D.new()
		if light_tex != null:
			_light.texture = light_tex
		_light.color = Color("#ffda92")
		_light.texture_scale = 2.0
		_light.energy = 0.45
		_light.position = Vector2(0.0, -18.0)
		add_child(_light)

		_pill = PanelContainer.new()
		_pill.mouse_filter = Control.MOUSE_FILTER_IGNORE
		_pill.z_index = 20
		var style := StyleBoxFlat.new()
		style.bg_color = Color(0.96, 0.94, 0.86, 0.92)
		style.border_color = Color(0.55, 0.47, 0.39, 0.52)
		style.set_border_width_all(1)
		style.set_corner_radius_all(10)
		style.content_margin_left = 8
		style.content_margin_right = 8
		style.content_margin_top = 2
		style.content_margin_bottom = 2
		_pill.add_theme_stylebox_override("panel", style)

		_label = Label.new()
		_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
		_label.add_theme_font_size_override("font_size", 12)
		if ui_font != null:
			_label.add_theme_font_override("font", ui_font)
		_pill.add_child(_label)
		add_child(_pill)

	func set_target(world_pos: Vector2, posture: String, daylight: String) -> void:
		_posture = posture
		_daylight = daylight
		_target_pos = world_pos
		if not _has_pos:
			position = world_pos
			_has_pos = true
		match posture:
			"call": _label.text = "访客 · 轻唤"
			"offer-food": _label.text = "访客 · 留果"
			_: _label.text = "访客 · 静候"

	func _process(delta: float) -> void:
		if not visible:
			return
		_time += delta
		position = position.lerp(_target_pos, minf(1.0, delta * 9.0))
		var base_energy := 1.25 if _daylight == "night" else (0.78 if _daylight == "dusk" else 0.32)
		_light.energy = base_energy + sin(_time * 5.2) * 0.08 + sin(_time * 11.3) * 0.04
		var bob := sin(_time * 2.1) * 2.2
		var sz := _pill.get_combined_minimum_size()
		_pill.size = sz
		_pill.position = Vector2(-sz.x * 0.5, -56.0 + bob)
		queue_redraw()

	func _draw() -> void:
		var pulse := 0.5 + 0.5 * sin(_time * (3.4 if _posture == "call" else 1.7))
		var bob := sin(_time * 2.1) * 2.2
		var ly := -18.0 + bob

		# Soft warm ground glow
		draw_set_transform(Vector2(0.0, 2.0), 0.0, Vector2(40.0, 21.0))
		draw_circle(Vector2.ZERO, 1.0, Color(0.96, 0.93, 0.80, 0.24))
		draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)

		# Ground presence ring (+ acoustic call ripples)
		var base_r := (32.0 + pulse * 18.0) if _posture == "call" else (24.0 + pulse * 6.0)
		var ring_col := Color(0.56, 0.71, 0.68, 0.90) if _posture == "call" else Color(0.51, 0.59, 0.51, 0.80)
		_draw_ellipse_ring(Vector2(0.0, 5.0), base_r, base_r * 0.54, ring_col, 2.4 if _posture == "call" else 1.8)
		if _posture == "call":
			for ring_i in range(1, 3):
				var outer := base_r + float(ring_i) * 16.0
				var alpha := maxf(0.12, 0.72 - float(ring_i) * 0.22 - pulse * 0.2)
				_draw_ellipse_ring(Vector2(0.0, 5.0), outer, outer * 0.54, Color(0.85, 0.69, 0.68, alpha), 1.8)

		# Contact shadow
		draw_set_transform(Vector2(0.0, 5.0), 0.0, Vector2(14.0, 6.2))
		draw_circle(Vector2.ZERO, 1.0, Color(0.24, 0.29, 0.20, 0.34))
		draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)

		# Storybook wooden lantern (handle, cap, glass panes, candle flame, base)
		draw_arc(Vector2(0.0, ly - 13.0), 6.0, PI, TAU, 16, Color("#6f5c49"), 2.2)
		draw_rect(Rect2(-10.0, ly - 12.0, 20.0, 4.0), Color("#8d7965"), true)
		draw_rect(Rect2(-9.0, ly + 11.0, 18.0, 4.0), Color("#8d7965"), true)
		draw_rect(Rect2(-8.0, ly - 8.0, 16.0, 19.0), Color("#f5f0dc"), true)
		draw_rect(Rect2(-8.0, ly - 8.0, 16.0, 19.0), Color("#8d7965"), false, 1.8)
		draw_line(Vector2(0.0, ly - 8.0), Vector2(0.0, ly + 11.0), Color(0.55, 0.47, 0.39, 0.45), 1.2)
		# Candle flame
		draw_set_transform(Vector2(0.0, ly + 2.0), 0.0, Vector2(3.8, 5.6))
		draw_circle(Vector2.ZERO, 1.0, Color("#d48d4e"))
		draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)
		draw_circle(Vector2(0.0, ly + 3.0), 2.0, Color("#fff9df"))

	func _draw_ellipse_ring(center: Vector2, rx: float, ry: float, col: Color, width: float) -> void:
		var pts := PackedVector2Array()
		var segs := 36
		for i in range(segs + 1):
			var a := TAU * float(i) / float(segs)
			pts.append(center + Vector2(cos(a) * rx, sin(a) * ry))
		draw_polyline(pts, col, width, true)


class _ClickPulseLayer:
	extends Node2D

	var _pulses: Array[Dictionary] = []

	func add_pulse(world_pos: Vector2, kind: String) -> void:
		_pulses.append({"pos": world_pos, "kind": kind, "age": 0.0})
		if _pulses.size() > 8:
			_pulses.pop_front()
		queue_redraw()

	func _process(delta: float) -> void:
		if _pulses.is_empty():
			return
		for i in range(_pulses.size() - 1, -1, -1):
			_pulses[i]["age"] = float(_pulses[i]["age"]) + delta / 0.95
			if float(_pulses[i]["age"]) >= 1.0:
				_pulses.remove_at(i)
		queue_redraw()

	func _draw() -> void:
		for item in _pulses:
			var age := float(item["age"])
			var pos: Vector2 = item["pos"]
			var kind := String(item["kind"])
			var r := 16.0 + age * 46.0
			var col: Color
			if kind == "offer-food":
				col = Color(0.71, 0.35, 0.32, 0.85 * (1.0 - age))
			elif kind == "call":
				col = Color(0.66, 0.76, 0.75, 0.92 * (1.0 - age))
			else:
				col = Color(0.51, 0.59, 0.51, 0.85 * (1.0 - age))
			var pts := PackedVector2Array()
			for s in range(33):
				var a := TAU * float(s) / 32.0
				pts.append(pos + Vector2(cos(a) * r, sin(a) * r * 0.56))
			draw_polyline(pts, col, 2.8 * (1.0 - age * 0.5), true)
