class_name AtmosphereLayer
extends Node

# Drives all 3 global daylight/weather lighting presets (Clear Day / Dusk Sunset / Quiet Night),
# warm screen-blended cottage & deer night lamp halos, mid-ground breathing pollen motes,
# butterflies / fireflies / falling leaves, rain/snow strokes, and watercolor paper grain.

const PAPER_SHADER := preload("res://shaders/paper_overlay.gdshader")
const SUNLIGHT_SHADER := preload("res://shaders/sunlight_wash.gdshader")

var _art: ArtRegistry
var _world_ref: ForestWorld
var _canvas_mod: CanvasModulate
var _world_ambient_parent: Node2D
var _screen_layer: CanvasLayer
var _tint_rect: ColorRect
var _precip_node: _PrecipitationCanvas
var _pollen_node: _PollenMotesCanvas
var _grade_rect: ColorRect
var _grade_mat: ShaderMaterial
var _paper_rect: ColorRect

var _daylight: String = "day"
var _weather: String = "clear"
var _season: String = "spring"
var _lamp_on: bool = false

var _target_mod: Color = Color.WHITE
var _target_tint: Color = Color(1.0, 1.0, 1.0, 0.0)
var _day_w: float = 1.0
var _dusk_w: float = 0.0
var _night_w: float = 0.0
var _lamp_w: float = 0.0
var _target_day_w: float = 1.0
var _target_dusk_w: float = 0.0
var _target_night_w: float = 0.0
var _target_lamp_w: float = 0.0

var _butterflies: Array[Dictionary] = []
var _fireflies: Array[Dictionary] = []
var _leaves: Array[Dictionary] = []
var _robins: Array[Dictionary] = []
var _squirrels: Array[Dictionary] = []
var _ducklings: Array[Dictionary] = []
var _time: float = 0.0


func setup(art: ArtRegistry, world_root: ForestWorld, host_root: Node) -> void:
	_art = art
	_world_ref = world_root

	_canvas_mod = CanvasModulate.new()
	_canvas_mod.color = Color.WHITE
	world_root.add_child(_canvas_mod)

	_world_ambient_parent = Node2D.new()
	_world_ambient_parent.z_index = 40
	world_root.add_child(_world_ambient_parent)
	_spawn_world_critters()

	# Screen-space weather tint, floating pollen motes, multi-time lighting wash, and paper grain
	# Placed at CanvasLayer 5 (above world, below StorybookHUD at layer 10)
	_screen_layer = CanvasLayer.new()
	_screen_layer.layer = 5
	host_root.add_child(_screen_layer)


func set_active(enabled: bool) -> void:
	if _screen_layer != null:
		_screen_layer.visible = enabled
	process_mode = Node.PROCESS_MODE_INHERIT if enabled else Node.PROCESS_MODE_DISABLED

	_tint_rect = ColorRect.new()
	_tint_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
	_tint_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_tint_rect.color = Color(1.0, 1.0, 1.0, 0.0)
	_screen_layer.add_child(_tint_rect)

	_pollen_node = _PollenMotesCanvas.new()
	_pollen_node.setup(VisualPalette.POLLEN_COUNT)
	_screen_layer.add_child(_pollen_node)

	_precip_node = _PrecipitationCanvas.new()
	_precip_node.art = _art
	_screen_layer.add_child(_precip_node)

	# Multi-time preset filter layer (Clear Day soft-light / Dusk warm sunset / Night multiply + warm lamp halos)
	_grade_rect = ColorRect.new()
	_grade_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
	_grade_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_grade_mat = ShaderMaterial.new()
	_grade_mat.shader = SUNLIGHT_SHADER
	_grade_mat.set_shader_parameter("sun_origin", VisualPalette.DAYLIGHT_SUN_ORIGIN)
	_grade_mat.set_shader_parameter("day_core", VisualPalette.DAYLIGHT_SUN_CORE)
	_grade_mat.set_shader_parameter("day_mid", VisualPalette.DAYLIGHT_SUN_MID)
	_grade_mat.set_shader_parameter("day_edge", VisualPalette.DAYLIGHT_SUN_EDGE)
	_grade_mat.set_shader_parameter("dusk_warm", VisualPalette.DUSK_GRAD_WARM)
	_grade_mat.set_shader_parameter("dusk_cool", VisualPalette.DUSK_GRAD_COOL)
	_grade_mat.set_shader_parameter("night_veil", VisualPalette.NIGHT_VEIL)
	_grade_mat.set_shader_parameter("lamp_halo_color", VisualPalette.LAMP_HALO_COLOR)
	_grade_rect.material = _grade_mat
	_screen_layer.add_child(_grade_rect)

	var grain_tex := _art.get_extra("paper_grain")
	if grain_tex != null:
		var bbc := BackBufferCopy.new()
		bbc.copy_mode = BackBufferCopy.COPY_MODE_VIEWPORT
		_screen_layer.add_child(bbc)

		_paper_rect = ColorRect.new()
		_paper_rect.set_anchors_preset(Control.PRESET_FULL_RECT)
		_paper_rect.mouse_filter = Control.MOUSE_FILTER_IGNORE
		var mat := ShaderMaterial.new()
		mat.shader = PAPER_SHADER
		mat.set_shader_parameter("grain_tex", grain_tex)
		mat.set_shader_parameter("strength", 0.22)
		_paper_rect.material = mat
		_screen_layer.add_child(_paper_rect)


func apply_environment(env: Dictionary) -> void:
	_daylight = String(env.get("daylight", "day"))
	_weather = String(env.get("weather", "clear"))
	_season = String(env.get("season", "spring"))
	_lamp_on = bool(env.get("cottageLampOn", false))
	_precip_node.weather = _weather

	# World CanvasModulate works together with sunlight_wash.gdshader without double-crushing night
	var base_mod := Color.WHITE
	match _daylight:
		"dusk":
			base_mod = Color(0.98, 0.86, 0.74, 1.0)
		"night":
			base_mod = Color(0.84, 0.88, 0.96, 1.0)
		_:
			base_mod = Color(1.0, 1.0, 1.0, 1.0)

	if _season == "summer":
		base_mod = base_mod * Color(0.96, 1.03, 0.93, 1.0)
	elif _season == "autumn":
		base_mod = base_mod * Color(1.03, 0.94, 0.82, 1.0)
	elif _season == "winter":
		base_mod = base_mod * Color(0.90, 0.95, 1.04, 1.0)

	if _weather == "rain":
		base_mod = base_mod * Color(0.90, 0.94, 0.97, 1.0)
	elif _weather == "snow":
		base_mod = base_mod * Color(0.97, 0.99, 1.02, 1.0)

	_target_mod = base_mod

	if _weather == "snow":
		_target_tint = Color(1.0, 0.99, 0.96, 0.22)
	elif _weather == "rain":
		_target_tint = Color(0.66, 0.76, 0.75, 0.16)
	elif _season == "summer":
		_target_tint = Color(0.24, 0.46, 0.26, 0.06)
	elif _season == "autumn":
		_target_tint = Color(0.78, 0.59, 0.29, 0.10)
	elif _season == "winter":
		_target_tint = Color(0.86, 0.91, 0.96, 0.18)
	else:
		_target_tint = Color(1.0, 1.0, 1.0, 0.0)

	# 3 time-of-day preset weights
	_target_day_w = 1.0 if (_daylight == "day" and _weather == "clear") else 0.0
	_target_dusk_w = 1.0 if _daylight == "dusk" else 0.0
	_target_night_w = 1.0 if _daylight == "night" else 0.0
	_target_lamp_w = 1.0 if (_lamp_on and _daylight == "night") else (0.55 if (_lamp_on and _daylight == "dusk") else 0.0)

	# Floating golden pollen motes: lively on clear day, gentle at clear dusk, off at night/rain/snow
	if _pollen_node != null:
		_pollen_node.target_alpha = 1.0 if (_daylight == "day" and _weather == "clear") else (0.45 if (_daylight == "dusk" and _weather == "clear") else 0.0)


func _spawn_world_critters() -> void:
	var bf_spots := [
		Vector2(3.2, 2.8), Vector2(8.5, 3.2), Vector2(10.1, 3.5),
		Vector2(19.6, 3.4), Vector2(20.6, 4.6), Vector2(21.1, 2.5),
	]
	for i in range(bf_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "butterfly", 26.0, 0):
			_world_ambient_parent.add_child(sp)
			_butterflies.append({"sprite": sp, "home": WorldCoords.grid_vec_to_world(bf_spots[i]), "phase": float(i) * 2.1})

	var ff_spots := [
		Vector2(2.6, 3.0), Vector2(4.4, 2.4), Vector2(5.7, 4.1),
		Vector2(8.4, 2.8), Vector2(10.2, 3.4), Vector2(13.2, 4.0),
		Vector2(16.6, 3.7), Vector2(19.4, 3.4), Vector2(20.8, 4.5),
	]
	var unshaded := CanvasItemMaterial.new()
	unshaded.light_mode = CanvasItemMaterial.LIGHT_MODE_UNSHADED
	for i in range(ff_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "firefly", 18.0, 0):
			sp.material = unshaded
			sp.visible = false
			_world_ambient_parent.add_child(sp)
			_fireflies.append({"sprite": sp, "home": WorldCoords.grid_vec_to_world(ff_spots[i]), "phase": float(i) * 1.7})

	var leaf_spots := [Vector2(2.0, 1.8), Vector2(7.5, 2.2), Vector2(11.0, 3.0), Vector2(15.2, 2.4)]
	for i in range(leaf_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "falling_leaf", 22.0, 0):
			sp.visible = false
			_world_ambient_parent.add_child(sp)
			_leaves.append({"sprite": sp, "home": WorldCoords.grid_vec_to_world(leaf_spots[i]), "phase": float(i) * 1.9})

	# Woodland critters: robins (cottage / berry grove / meadow), squirrels (berry / pine), ducklings (stream)
	var robin_spots := [Vector2(2.65, 2.95), Vector2(9.35, 4.55), Vector2(19.75, 3.65)]
	for i in range(robin_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "robin_hop", 34.0, 0):
			var holder := Node2D.new()
			var home := WorldCoords.grid_vec_to_world(robin_spots[i])
			holder.position = home
			var sh := VisualPalette.create_contact_shadow(9.0, 3.2, 0.30)
			holder.add_child(sh)
			holder.add_child(sp)
			_world_ref.add_critter_node(holder, false)
			_robins.append({"root": holder, "sprite": sp, "home": home, "phase": float(i) * 2.35})

	var squirrel_spots := [Vector2(10.75, 2.28), Vector2(13.18, 5.05), Vector2(14.62, 2.28)]
	for i in range(squirrel_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "squirrel_idle", 38.0, 0):
			var holder := Node2D.new()
			var home := WorldCoords.grid_vec_to_world(squirrel_spots[i])
			holder.position = home
			var sh := VisualPalette.create_contact_shadow(11.0, 3.8, 0.32)
			holder.add_child(sh)
			holder.add_child(sp)
			_world_ref.add_critter_node(holder, false)
			_squirrels.append({"root": holder, "sprite": sp, "home": home, "phase": float(i) * 1.85})

	var duck_spots := [Vector2(4.98, 1.85), Vector2(5.08, 4.75)]
	for i in range(duck_spots.size()):
		var sp := Sprite2D.new()
		if _art.configure_sprite(sp, "duckling_swim", 36.0, 0):
			var holder := Node2D.new()
			var home := WorldCoords.grid_vec_to_world(duck_spots[i])
			holder.position = home
			holder.add_child(sp)
			_world_ref.add_critter_node(holder, true)
			_ducklings.append({"root": holder, "sprite": sp, "home": home, "phase": float(i) * 2.7})


func _world_to_screen_uv(world_pos: Variant) -> Vector2:
	if typeof(world_pos) != TYPE_VECTOR2 or _world_ref == null:
		return Vector2(-2.0, -2.0)
	var vp := _world_ref.get_viewport()
	if vp == null:
		return Vector2(-2.0, -2.0)
	var vp_size := vp.get_visible_rect().size
	if vp_size.x <= 1.0 or vp_size.y <= 1.0:
		return Vector2(-2.0, -2.0)
	var screen_pt := vp.get_canvas_transform() * (world_pos as Vector2)
	return Vector2(screen_pt.x / vp_size.x, screen_pt.y / vp_size.y)


func _process(delta: float) -> void:
	_time += delta
	var rate := minf(1.0, delta * 3.0)
	if _canvas_mod != null:
		_canvas_mod.color = _canvas_mod.color.lerp(_target_mod, rate)
	if _tint_rect != null:
		_tint_rect.color = _tint_rect.color.lerp(_target_tint, rate)

	if _grade_mat != null:
		_day_w = lerpf(_day_w, _target_day_w, rate)
		_dusk_w = lerpf(_dusk_w, _target_dusk_w, rate)
		_night_w = lerpf(_night_w, _target_night_w, rate)
		var pulse := 1.0 + sin(_time * 3.6) * 0.04 if _target_lamp_w > 0.01 else 1.0
		_lamp_w = lerpf(_lamp_w, _target_lamp_w, rate)

		_grade_mat.set_shader_parameter("day_weight", _day_w)
		_grade_mat.set_shader_parameter("dusk_weight", _dusk_w)
		_grade_mat.set_shader_parameter("night_weight", _night_w)
		_grade_mat.set_shader_parameter("lamp_glow_weight", _lamp_w * pulse)

		if _world_ref != null and _world_ref.get_viewport() != null:
			var vp_size := _world_ref.get_viewport().get_visible_rect().size
			if vp_size.y > 1.0:
				_grade_mat.set_shader_parameter("aspect_ratio", vp_size.x / vp_size.y)
			_grade_mat.set_shader_parameter("cottage_uv", _world_to_screen_uv(_world_ref.get_cottage_lamp_world_pos()))
			_grade_mat.set_shader_parameter("deer_uv", _world_to_screen_uv(_world_ref.get_deer_glow_world_pos()))
		_grade_rect.visible = (_day_w + _dusk_w + _night_w + _lamp_w) > 0.005

	var show_butterflies := _daylight == "day" and _weather == "clear" and (_season == "spring" or _season == "summer")
	for item in _butterflies:
		var sp: Sprite2D = item["sprite"]
		sp.visible = show_butterflies
		if show_butterflies:
			var ph := float(item["phase"])
			var home: Vector2 = item["home"]
			sp.position = home + Vector2(sin(_time * 0.9 + ph) * 42.0, cos(_time * 1.3 + ph) * 22.0)
			sp.texture = _art.get_texture("butterfly", int(floor(_time * 6.0 + ph)) % 4)

	var show_fireflies := _daylight != "day" and _weather != "snow" and _season != "winter"
	var ff_season_boost := 1.0 if _season == "summer" else (0.72 if _season == "spring" else 0.42)
	for item in _fireflies:
		var sp: Sprite2D = item["sprite"]
		sp.visible = show_fireflies
		if show_fireflies:
			var ph := float(item["phase"])
			var home: Vector2 = item["home"]
			sp.position = home + Vector2(sin(_time * 0.7 + ph) * 34.0, cos(_time * 1.1 + ph) * 20.0)
			var glow := 0.35 + 0.65 * (0.5 + 0.5 * sin(_time * 2.4 + ph * 2.0))
			sp.modulate = Color(1.0, 0.96, 0.78, glow * ff_season_boost * (1.0 if _daylight == "night" else 0.55))
			sp.texture = _art.get_texture("firefly", int(floor(_time * 4.0 + ph)) % 4)

	var show_leaves := _season == "autumn" or _weather == "rain"
	for item in _leaves:
		var sp: Sprite2D = item["sprite"]
		sp.visible = show_leaves
		if show_leaves:
			var ph := float(item["phase"])
			var home: Vector2 = item["home"]
			var fall := fmod(_time * 0.25 + ph, 1.0)
			sp.position = home + Vector2(sin(_time * 1.2 + ph) * 36.0 + fall * 52.0, -50.0 + fall * 130.0)
			sp.modulate = Color(1.0, 1.0, 1.0, sin(fall * PI) * 0.75)
			sp.texture = _art.get_texture("falling_leaf", int(floor(_time * 3.0 + ph)) % 4)

	var show_day_critters := _daylight != "night" and _weather != "snow"
	for item in _robins:
		var root: Node2D = item["root"]
		var sp: Sprite2D = item["sprite"]
		root.visible = show_day_critters
		if show_day_critters:
			var ph := float(item["phase"])
			var home: Vector2 = item["home"]
			var fidx := _art.sample_timed_frame("robin_hop", _time + ph, true, 4)
			sp.texture = _art.get_texture("robin_hop", fidx)
			var hop_y := -5.5 if fidx == 1 else 0.0
			var drift_x := sin(_time * 0.35 + ph) * 18.0
			sp.flip_h = cos(_time * 0.35 + ph) > 0.0
			root.position = home + Vector2(drift_x, cos(_time * 0.28 + ph) * 5.0)
			sp.position = Vector2(0.0, hop_y)

	var show_squirrels := _daylight != "night"
	for item in _squirrels:
		var root: Node2D = item["root"]
		var sp: Sprite2D = item["sprite"]
		root.visible = show_squirrels
		if show_squirrels:
			var ph := float(item["phase"])
			var fidx := _art.sample_timed_frame("squirrel_idle", _time + ph, true, 4)
			sp.texture = _art.get_texture("squirrel_idle", fidx)
			sp.flip_h = sin(_time * 0.14 + ph) > 0.35

	for item in _ducklings:
		var root: Node2D = item["root"]
		var sp: Sprite2D = item["sprite"]
		root.visible = show_day_critters
		if show_day_critters:
			var ph := float(item["phase"])
			var home: Vector2 = item["home"]
			var fidx := _art.sample_timed_frame("duckling_swim", _time + ph, true, 4)
			sp.texture = _art.get_texture("duckling_swim", fidx)
			var sx := sin(_time * 0.42 + ph) * 14.0
			var sy := sin(_time * 0.26 + ph * 1.4) * 26.0
			sp.flip_h = cos(_time * 0.42 + ph) > 0.0
			root.position = home + Vector2(sx, sy)


func get_nearest_critter_pos(world_pos: Vector2, max_dist: float = 170.0) -> Variant:
	var best_pos: Variant = null
	var best_d := max_dist
	for list in [_butterflies, _fireflies]:
		for item in list:
			var sp: Sprite2D = item["sprite"]
			if sp != null and sp.visible:
				var d := world_pos.distance_to(sp.position)
				if d < best_d:
					best_d = d
					best_pos = sp.position
	for list in [_robins, _squirrels, _ducklings]:
		for item in list:
			var root: Node2D = item["root"]
			if root != null and root.visible:
				var d := world_pos.distance_to(root.position)
				if d < best_d:
					best_d = d
					best_pos = root.position
	return best_pos


class _PollenMotesCanvas:
	extends Node2D

	var target_alpha: float = 1.0
	var _current_alpha: float = 1.0
	var _motes: Array[Dictionary] = []
	var _time: float = 0.0

	func setup(count: int) -> void:
		_motes.clear()
		for i in range(count):
			var fi := float(i)
			var u0 := fposmod(fi * 0.6180339 + 0.13, 1.0)
			var v0 := fposmod(fi * 0.3819660 + 0.27, 1.0)
			var r_frac := fposmod(fi * 0.731, 1.0)
			var radius := lerpf(VisualPalette.POLLEN_SIZE_MIN * 0.5, VisualPalette.POLLEN_SIZE_MAX * 0.5, r_frac)
			_motes.append({
				"u": u0,
				"v": v0,
				"vx": lerpf(0.005, 0.013, fposmod(fi * 0.41, 1.0)),
				"vy": lerpf(-0.004, 0.005, fposmod(fi * 0.59, 1.0)),
				"radius": radius,
				"phase": fi * 1.93,
				"breath": lerpf(0.75, 1.45, fposmod(fi * 0.29, 1.0)),
			})

	func _process(delta: float) -> void:
		_current_alpha = lerpf(_current_alpha, target_alpha, minf(1.0, delta * 2.5))
		if _current_alpha <= 0.005:
			if visible:
				visible = false
			return
		visible = true
		_time += delta
		queue_redraw()

	func _draw() -> void:
		var vp := get_viewport_rect().size
		if vp.x <= 1.0 or vp.y <= 1.0:
			return
		var base := VisualPalette.POLLEN_COLOR
		for m in _motes:
			var ph := float(m["phase"])
			var u := fposmod(float(m["u"]) + _time * float(m["vx"]) + sin(_time * 0.45 + ph) * 0.018, 1.0)
			var v := fposmod(float(m["v"]) + _time * float(m["vy"]) + cos(_time * 0.38 + ph) * 0.022, 1.0)
			var breath := 0.22 + 0.78 * (0.5 + 0.5 * sin(_time * float(m["breath"]) + ph))
			var alpha := breath * 0.56 * _current_alpha
			var pos := Vector2(u * vp.x, v * vp.y)
			var rad := float(m["radius"])
			draw_circle(pos, rad * 2.2, Color(base.r, base.g, base.b, alpha * 0.28))
			draw_circle(pos, rad, Color(base.r, base.g, base.b, alpha))


class _PrecipitationCanvas:
	extends Node2D

	var art: ArtRegistry
	var weather: String = "clear"
	var _time: float = 0.0

	func _process(delta: float) -> void:
		if weather == "clear":
			if visible:
				visible = false
			return
		visible = true
		_time += delta
		queue_redraw()

	func _draw() -> void:
		if art == null or weather == "clear":
			return
		var vp := get_viewport_rect().size
		if vp.x <= 1.0 or vp.y <= 1.0:
			return
		var snow := weather == "snow"
		var frames := art.get_frames("snowflake" if snow else "rainstroke")
		if frames.is_empty():
			return
		var now_ms := _time * 1000.0
		var count := 48
		for i in range(count):
			var fi := float(i)
			var x := fposmod(fi * 127.13 + now_ms * (0.017 if snow else -0.055), vp.x)
			var y := fposmod(fi * 61.7 + now_ms * (0.038 if snow else 0.42), vp.y)
			var sz := (26.0 + float(i % 3) * 11.0) if snow else (50.0 + float(i % 3) * 12.0)
			var drift := sin(fi + _time * 0.7) * 9.0 if snow else 0.0
			var tex: Texture2D = frames[i % frames.size()]
			var col := Color(1.0, 1.0, 1.0, 0.78 if snow else 0.68)
			draw_texture_rect(tex, Rect2(x + drift, y, sz, sz), false, col)
