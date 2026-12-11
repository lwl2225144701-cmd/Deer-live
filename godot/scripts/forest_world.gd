class_name ForestWorld
extends Node2D

# Complete 2.5D Woodland Storybook forest scene:
# - TerrainLayer (seamless 6-region watercolor ground + river + trail + bridge)
# - Y-Sorted entities (trees, understory, places, cottage warm lamp, DeerActor, VisitorLayer)
# - Interactive WorldOverlay (grid, vision, trail, active goal, known hazards, hover/selection)
# - Smooth damping Camera2D (auto-follow deer, drag pan, wheel zoom, recenter)

signal cell_clicked(gx: int, gy: int)
signal cell_hovered(gx: int, gy: int)
signal zone_changed(zone_name: String)

# Scattered foliage grading + sway & grounded contact shadows are centralized in VisualPalette.

const STREAM_UNDERSTORY: Array[Array] = [
	["fern", 0.75, 1.33, 0.085], ["berry_empty", 1.52, 1.01, 0.085], ["flowers", 1.13, 1.65, 0.049],
	["fern", 2.84, 0.05, 0.079], ["moss_rock", 2.47, 0.60, 0.060],
	["berry_empty", 6.45, 0.73, 0.087], ["fern", 7.24, 1.56, 0.083], ["moss_rock", 7.92, 1.08, 0.074],
	["flowers_pink", 7.03, 1.88, 0.059], ["grass", 8.20, 1.41, 0.060],
	["moss_rock", 1.46, 5.08, 0.069], ["fern", 1.91, 5.38, 0.095], ["log", 2.30, 5.84, 0.077],
	["berry_empty", 2.38, 5.28, 0.082], ["flowers", 2.77, 5.01, 0.065],
	["fern", 6.41, 5.77, 0.074], ["log", 7.05, 6.18, 0.100], ["berry_empty", 7.34, 5.81, 0.082],
	["fern", 7.77, 6.47, 0.076], ["flowers", 6.85, 5.37, 0.065], ["flowers_pink", 8.18, 5.65, 0.063],
	["fence", 1.49, 1.98, 0.086], ["fence", 0.49, 2.25, 0.079],
	["picnic_basket", 2.25, 2.55, 0.088], ["lantern_post", 3.55, 2.35, 0.145],
	["flowers", 2.79, 2.20, 0.042], ["grass", 3.05, 2.94, 0.037],
	["grass", 3.69, 3.24, 0.041], ["flowers", 6.19, 3.57, 0.049],
	["grass", 7.05, 3.23, 0.043], ["flowers_pink", 7.76, 4.03, 0.059],
	["lantern_post", 7.85, 2.55, 0.138],
	["reeds", 4.47, 0.98, 0.088], ["moss_rock", 5.27, 1.46, 0.061], ["reeds", 5.65, 1.50, 0.076],
	["lily_pads", 4.95, 1.38, 0.082],
	["flowers_pink", 4.05, 2.16, 0.062], ["moss_rock", 4.65, 2.11, 0.050],
	["reeds", 5.45, 2.65, 0.051], ["moss_rock", 5.69, 3.55, 0.062],
	["reeds", 4.75, 3.85, 0.072], ["moss_rock", 5.19, 4.30, 0.078],
	["lily_pads", 5.12, 4.48, 0.088],
	["stream_bank_group", 5.97, 4.89, 0.220],
	["flowers_pink", 4.43, 4.90, 0.061], ["moss_rock", 4.72, 5.47, 0.072],
	["reeds", 4.18, 5.75, 0.087], ["reeds", 5.22, 6.25, 0.062],
	["lily_pads", 4.72, 6.28, 0.085],
	["fern", 4.47, 7.00, 0.078], ["flowers", 5.82, 7.29, 0.058],
]

# Lush western & north/south woodland framing around zones 1–2 so no bare edges ever appear
const WEST_EDGE_DECOR: Array[Array] = [
	["oak", -1.45, 0.35, 0.38], ["pine", -0.85, -0.35, 0.36], ["oak", -0.95, 1.55, 0.35],
	["willow", -1.55, 2.95, 0.33], ["oak", -0.90, 4.15, 0.37], ["pine", -1.35, 5.25, 0.36],
	["oak", -0.55, 5.85, 0.36], ["oak", -1.20, 6.75, 0.38], ["sapling", -0.25, 1.05, 0.17],
	["berry_empty", -0.45, 1.75, 0.095], ["fern", -0.65, 2.35, 0.09], ["flowers", -0.15, 2.65, 0.06],
	["fern", -0.50, 3.65, 0.095], ["moss_rock", -0.75, 4.55, 0.08], ["berry_empty", -0.30, 4.95, 0.09],
	["fern", -0.95, 5.65, 0.10], ["flowers_pink", -0.20, 5.35, 0.065], ["log", -0.60, 6.35, 0.095],
	# North & south borders of Cottage & Stream zones
	["oak", 1.85, -0.95, 0.35], ["oak", 4.10, -1.05, 0.34], ["pine", 5.85, -0.95, 0.33],
	["oak", 7.40, -0.85, 0.35], ["pine", 0.15, -1.10, 0.35],
	["oak", 0.35, 7.25, 0.36], ["oak", 3.10, 7.35, 0.36], ["willow", 5.65, 7.65, 0.33],
	["oak", 7.25, 7.55, 0.36], ["fern", 2.15, 7.05, 0.09], ["flowers_pink", 3.65, 6.75, 0.065],
]

# Full storybook composition for the 4 eastern regions (keeping central trail y≈3–4.3 & all named places clear):
# Zone 3: 浆果林 (8.5–11.8) | Zone 4: 针叶松林 (11.8–15.6) | Zone 5: 岩洞谷口 (15.6–18.8) | Zone 6: 高地花甸 (18.8–23.0)
const EAST_DECOR: Array[Array] = [
	# --- Zone 3: 浆果林 (warm oak & berry understory clearing) ---
	["oak", 8.75, 0.25, 0.36], ["stream_old_grove", 10.65, 0.55, 0.48], ["oak", 9.65, -0.65, 0.35],
	["sapling", 8.95, 1.55, 0.16], ["sapling", 11.15, 1.75, 0.17], ["oak", 11.45, 0.35, 0.34],
	["berry_empty", 8.65, 2.05, 0.09], ["fern", 9.35, 1.65, 0.085], ["flowers_pink", 8.85, 2.65, 0.065],
	["moss_rock", 9.75, 2.15, 0.065], ["fern", 10.55, 2.25, 0.08], ["grass", 8.55, 3.15, 0.055],
	["flowers", 9.55, 4.35, 0.06], ["berry_empty", 10.35, 4.55, 0.09], ["grass", 10.75, 2.85, 0.055],
	["oak", 8.85, 6.15, 0.38], ["willow", 9.85, 6.55, 0.33], ["oak", 10.75, 6.95, 0.40],
	["oak", 9.15, 7.65, 0.36], ["pine", 11.45, 7.45, 0.35], ["sapling", 10.25, 5.45, 0.16],
	["log", 9.65, 5.55, 0.105], ["fern", 8.55, 5.15, 0.09], ["fern", 9.35, 5.85, 0.088],
	["berry_empty", 10.45, 6.05, 0.088], ["flowers_pink", 8.95, 4.95, 0.06], ["moss_rock", 10.15, 6.35, 0.07],
	["moss_stump", 9.15, 4.75, 0.105], ["moss_stump", 10.85, 2.35, 0.098],
	["flowers", 11.25, 6.15, 0.065],

	# --- Zone 4: 针叶松林 (layered conifer canopy, fallen logs, roots & shady ferns) ---
	["pine", 12.15, 0.25, 0.36], ["pine", 12.95, -0.55, 0.38], ["pine", 13.75, 0.35, 0.37],
	["pine", 14.65, -0.35, 0.39], ["pine", 15.25, 0.75, 0.36], ["pine", 12.45, 1.55, 0.32],
	["pine", 13.35, 2.05, 0.31], ["pine", 15.35, 2.15, 0.33], ["sapling", 14.35, 1.15, 0.16],
	["lantern_post", 12.35, 2.75, 0.135], ["moss_stump", 14.65, 2.35, 0.095],
	["fern", 12.15, 2.15, 0.085], ["moss_rock", 12.75, 2.45, 0.068], ["roots", 13.75, 2.65, 0.095],
	["fern", 14.85, 2.65, 0.082], ["grass", 12.95, 3.15, 0.055], ["flowers", 13.65, 4.55, 0.055],
	["pine", 12.35, 6.45, 0.37], ["pine", 13.25, 6.05, 0.34], ["pine", 14.25, 6.75, 0.38],
	["pine", 15.15, 7.25, 0.36], ["pine", 12.75, 7.85, 0.37], ["pine", 13.95, 7.95, 0.35],
	["sapling", 12.05, 5.25, 0.16], ["moss_stump", 13.15, 5.15, 0.105], ["roots", 14.35, 5.35, 0.105], ["log", 13.65, 5.65, 0.10],
	["fern", 12.45, 5.45, 0.09], ["fern", 14.55, 6.05, 0.092], ["fern", 15.25, 5.35, 0.08],
	["moss_rock", 12.85, 6.05, 0.075], ["moss_rock", 14.95, 5.15, 0.07], ["berry_empty", 12.25, 4.75, 0.082],

	# --- Zone 5: 岩洞谷口 (mossy boulders, cliffside pines & shaded fern basin framing cave (16,3)) ---
	["pine", 16.05, 0.15, 0.37], ["oak", 16.95, -0.45, 0.35], ["pine", 17.75, 0.35, 0.36],
	["pine", 18.45, -0.25, 0.34], ["oak", 18.65, 0.85, 0.32],
	["moss_rock", 15.75, 1.55, 0.15], ["moss_rock", 16.45, 1.25, 0.18], ["moss_rock", 17.25, 1.55, 0.16],
	["cairn_stones", 16.35, 2.45, 0.105], ["cairn_stones", 17.95, 5.15, 0.098],
	["moss_rock", 17.75, 3.65, 0.15], ["moss_rock", 16.95, 3.25, 0.11], ["roots", 15.75, 4.35, 0.11],
	["log", 16.45, 4.55, 0.105], ["fern", 16.15, 5.25, 0.095], ["fern", 17.55, 4.45, 0.085],
	["moss_rock", 16.25, 6.25, 0.12], ["moss_rock", 18.15, 5.85, 0.11], ["moss_rock", 17.35, 6.45, 0.10],
	["fern", 17.85, 6.35, 0.095], ["pine", 16.15, 7.15, 0.36], ["oak", 17.25, 7.45, 0.35],
	["pine", 18.35, 7.15, 0.34], ["berry_empty", 18.45, 4.95, 0.085], ["flowers_pink", 18.55, 2.85, 0.068],

	# --- Zone 6: 高地花甸 (sunlit golden wildflower meadow framed by warm oaks & willows) ---
	["oak", 19.45, -0.45, 0.36], ["willow", 20.55, 0.25, 0.33], ["oak", 21.65, 0.45, 0.37],
	["oak", 22.45, 1.35, 0.36], ["willow", 22.65, 2.75, 0.34], ["oak", 22.35, 4.25, 0.36],
	["oak", 22.55, 5.75, 0.37], ["pine", 22.85, 0.15, 0.35], ["sapling", 19.25, 0.85, 0.17],
	["sapling", 21.35, 1.55, 0.16], ["sapling", 21.85, 5.15, 0.16],
	# Wildflower meadow carpets (keeping clearings open for (19,4), (20,2), (21,6))
	["meadow_blossoms", 19.35, 2.25, 0.115], ["meadow_blossoms", 20.75, 4.35, 0.120],
	["meadow_blossoms", 21.45, 2.15, 0.108], ["meadow_blossoms", 19.85, 6.15, 0.115],
	["picnic_basket", 20.15, 3.85, 0.086],
	["flowers_pink", 19.15, 1.55, 0.075], ["flowers", 19.65, 2.35, 0.085], ["flowers_pink", 20.65, 1.55, 0.072],
	["flowers", 21.15, 2.45, 0.082], ["grass", 21.35, 2.95, 0.06], ["flowers_pink", 19.35, 3.15, 0.068],
	["flowers", 20.35, 3.15, 0.078], ["flowers_pink", 21.05, 3.65, 0.074], ["grass", 20.05, 4.45, 0.058],
	["flowers", 19.45, 5.45, 0.095], ["flowers_pink", 20.25, 5.15, 0.085], ["flowers", 20.65, 5.85, 0.098],
	["fern", 19.15, 6.15, 0.088], ["flowers_pink", 21.45, 4.55, 0.075], ["grass", 21.85, 3.85, 0.065],
	["flowers", 20.95, 6.75, 0.095], ["flowers_pink", 19.95, 6.65, 0.082], ["moss_rock", 21.55, 3.15, 0.07],
	["oak", 19.35, 7.25, 0.36], ["willow", 20.55, 7.55, 0.34], ["oak", 21.85, 7.35, 0.37],
	["berry_empty", 19.65, 6.15, 0.085], ["fern", 21.25, 6.55, 0.088],
]

var terrain: TerrainLayer
var deer: DeerActor
var visitor_layer: VisitorLayer
var camera: Camera2D

var overlay_grid: bool = false
var overlay_vision: bool = false
var overlay_trail: bool = true
var overlay_hazards: bool = true
var left_drag_pan_enabled: bool = true
var selected_cell: Vector2i = Vector2i(-1, -1)
var hovered_cell: Vector2i = Vector2i(-1, -1)

var _art: ArtRegistry
var _ui_font: Font
var _ground_fx: Node2D
var _overlay: _WorldOverlay
var _ysort: Node2D
var _static_shadows: Array[Sprite2D] = []
var _lantern_lights: Array[Dictionary] = []
var _place_nodes: Dictionary = {} # "x,y" -> Dictionary {root, sprite, shadow, key, glow, light}
var _cottage_world_pos: Vector2 = Vector2(-9999.0, -9999.0)
var _has_cottage: bool = false
var _snapshot: Dictionary = {}
var _world_width: int = 22
var _world_height: int = 9
var _is_expedition: bool = true
var _last_zone: String = ""

var _camera_manual_offset: Vector2 = Vector2.ZERO
var _dragging_camera: bool = false
var _left_pressing: bool = false
var _left_dragged: bool = false
var _left_press_pos: Vector2 = Vector2.ZERO
var _drag_last_pos: Vector2 = Vector2.ZERO
var _target_zoom: float = 1.0
var _time: float = 0.0


func setup(art: ArtRegistry, ui_font: Font) -> void:
	_art = art
	_ui_font = ui_font

	terrain = TerrainLayer.new()
	terrain.z_index = 0
	add_child(terrain)
	terrain.build(_art)

	_ground_fx = Node2D.new()
	_ground_fx.z_index = 4
	add_child(_ground_fx)

	_overlay = _WorldOverlay.new()
	_overlay.z_index = 6
	add_child(_overlay)

	_ysort = Node2D.new()
	_ysort.y_sort_enabled = true
	_ysort.z_index = 10
	add_child(_ysort)

	_build_static_decor()

	deer = DeerActor.new()
	deer.setup(_art, _ui_font)
	_ysort.add_child(deer)

	visitor_layer = VisitorLayer.new()
	visitor_layer.setup(_art, _ysort, _ground_fx, _ui_font)
	add_child(visitor_layer)

	camera = Camera2D.new()
	camera.position = WorldCoords.grid_to_world(4.8, 3.3)
	camera.position_smoothing_enabled = true
	camera.position_smoothing_speed = 4.2
	# Keep camera tightly framed inside painted woodland bounds (zero bare pale strip on any side)
	camera.limit_left = int(WorldCoords.TILE_W * -0.55)
	camera.limit_top = int(WorldCoords.TILE_H * -1.05)
	camera.limit_right = int(WorldCoords.TILE_W * 22.3)
	camera.limit_bottom = int(WorldCoords.TILE_H * 9.55)
	add_child(camera)
	if is_inside_tree():
		camera.make_current()


func apply_snapshot(snapshot: Dictionary) -> void:
	_snapshot = snapshot
	var world: Dictionary = snapshot.get("world", {})
	if world.is_empty():
		return
	_world_width = int(world.get("width", 22))
	_world_height = int(world.get("height", 9))
	_is_expedition = String(snapshot.get("scene", "expedition")) == "expedition"

	var env: Dictionary = snapshot.get("environmentView", {})
	var daylight := String(env.get("daylight", "day"))
	var weather := String(env.get("weather", "clear"))
	if terrain != null:
		terrain.apply_daylight(daylight)
	for sh in _static_shadows:
		VisualPalette.update_shadow_for_daylight(sh, daylight)
	var lantern_lit := daylight == "night" or daylight == "dusk" or weather != "clear"
	var lantern_base := 1.35 if daylight == "night" else (0.85 if daylight == "dusk" else 0.45)
	for l_entry in _lantern_lights:
		var lnode: PointLight2D = l_entry.get("light", null)
		if lnode != null:
			lnode.visible = lantern_lit
		l_entry["light_base"] = lantern_base

	_sync_places(world, env)
	deer.apply_snapshot(snapshot)
	visitor_layer.apply_snapshot(snapshot)
	_refresh_overlay()


func get_cottage_lamp_world_pos() -> Variant:
	return _cottage_world_pos if _has_cottage else null


func get_deer_glow_world_pos() -> Variant:
	if deer == null:
		return null
	return deer.position + Vector2(0.0, -DeerActor.DEER_HEIGHT * 0.42)


func add_critter_node(node: Node2D, on_water: bool = false) -> void:
	if on_water and _ground_fx != null:
		_ground_fx.add_child(node)
	elif _ysort != null:
		_ysort.add_child(node)
	else:
		add_child(node)


func set_overlays(grid_on: bool, vision_on: bool, trail_on: bool, hazards_on: bool) -> void:
	overlay_grid = grid_on
	overlay_vision = vision_on
	overlay_trail = trail_on
	overlay_hazards = hazards_on
	_refresh_overlay()


func set_selected_cell(cell: Vector2i) -> void:
	selected_cell = cell
	_refresh_overlay()


func recenter_camera() -> void:
	_camera_manual_offset = Vector2.ZERO
	_target_zoom = 1.0


func focus_cell(gx: float, gy: float) -> void:
	if deer == null:
		return
	var anchor := _camera_follow_anchor()
	_camera_manual_offset = WorldCoords.grid_to_world(gx, gy) - anchor
	_clamp_camera_offset()


func _clamp_camera_offset() -> void:
	if camera == null or deer == null:
		return
	var vp := get_viewport()
	var vp_size := vp.get_visible_rect().size if vp != null else Vector2(1360.0, 820.0)
	var half_view := (vp_size * 0.5) / maxf(0.1, camera.zoom.x)
	var min_x := float(camera.limit_left) + half_view.x
	var max_x := float(camera.limit_right) - half_view.x
	var min_y := float(camera.limit_top) + half_view.y
	var max_y := float(camera.limit_bottom) - half_view.y
	var anchor := _camera_follow_anchor()
	var desired := anchor + _camera_manual_offset
	if min_x <= max_x:
		desired.x = clampf(desired.x, min_x, max_x)
	else:
		desired.x = (float(camera.limit_left) + float(camera.limit_right)) * 0.5
	if min_y <= max_y:
		desired.y = clampf(desired.y, min_y, max_y)
	else:
		desired.y = (float(camera.limit_top) + float(camera.limit_bottom)) * 0.5
	_camera_manual_offset = desired - anchor


func pulse_visitor_spot(gx: int, gy: int, kind: String) -> void:
	if visitor_layer != null:
		visitor_layer.pulse_spot(gx, gy, kind)


func _process(delta: float) -> void:
	_time += delta
	if deer != null and camera != null:
		# Smooth keyboard pan (Arrow keys / WASD) across all 6 woodland zones
		var key_dir := Vector2.ZERO
		if Input.is_key_pressed(KEY_LEFT) or Input.is_key_pressed(KEY_A):
			key_dir.x -= 1.0
		if Input.is_key_pressed(KEY_RIGHT) or Input.is_key_pressed(KEY_D):
			key_dir.x += 1.0
		if Input.is_key_pressed(KEY_UP) or Input.is_key_pressed(KEY_W):
			key_dir.y -= 1.0
		if Input.is_key_pressed(KEY_DOWN) or Input.is_key_pressed(KEY_S):
			key_dir.y += 1.0
		if key_dir.length_squared() > 0.0:
			_camera_manual_offset += key_dir.normalized() * (640.0 / maxf(0.5, camera.zoom.x)) * delta
			_clamp_camera_offset()

		var z := lerpf(camera.zoom.x, _target_zoom, minf(1.0, delta * 8.0))
		camera.zoom = Vector2(z, z)
		_clamp_camera_offset()
		var target := _camera_follow_anchor() + _camera_manual_offset
		camera.position = target

		var view_grid_x := camera.get_screen_center_position().x / WorldCoords.TILE_W
		var zone := WorldCoords.zone_name_for_x(view_grid_x, _is_expedition)
		if zone != _last_zone:
			_last_zone = zone
			zone_changed.emit(zone)

	# Gentle candle flicker for any lit cottage lamp and trailside lantern posts
	for entry in _place_nodes.values():
		var light: PointLight2D = entry.get("light", null)
		if light != null and light.visible:
			var base_e := float(entry.get("light_base", 0.9))
			light.energy = base_e + sin(_time * 4.4) * 0.06 + sin(_time * 9.1) * 0.03
	for l_entry in _lantern_lights:
		var light: PointLight2D = l_entry.get("light", null)
		if light != null and light.visible:
			var base_e := float(l_entry.get("light_base", 0.85))
			var ph := float(l_entry.get("phase", 0.0))
			light.energy = base_e + sin(_time * 3.9 + ph) * 0.06 + sin(_time * 8.3 + ph) * 0.03


func _unhandled_input(event: InputEvent) -> void:
	if camera == null:
		return
	if event is InputEventPanGesture:
		# Native macOS two-finger trackpad pan across the full 6-region forest
		var pan := event as InputEventPanGesture
		_camera_manual_offset += pan.delta * (28.0 / maxf(0.5, camera.zoom.x))
		_clamp_camera_offset()
		return
	if event is InputEventMagnifyGesture:
		# Native macOS trackpad pinch-to-zoom
		var mag := event as InputEventMagnifyGesture
		_target_zoom = clampf(_target_zoom * mag.factor, 0.98, 1.80)
		return
	if event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_target_zoom = clampf(_target_zoom * 1.1, 0.98, 1.80)
			return
		if mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_target_zoom = clampf(_target_zoom / 1.1, 0.98, 1.80)
			return
		if mb.button_index == MOUSE_BUTTON_RIGHT or mb.button_index == MOUSE_BUTTON_MIDDLE:
			_dragging_camera = mb.pressed
			_drag_last_pos = mb.position
			return
		if mb.button_index == MOUSE_BUTTON_LEFT:
			if mb.pressed:
				if left_drag_pan_enabled:
					_left_pressing = true
					_left_dragged = false
					_left_press_pos = mb.position
					_drag_last_pos = mb.position
				else:
					var cell := _screen_to_grid()
					if cell.x >= 0:
						cell_clicked.emit(cell.x, cell.y)
			else:
				if _left_pressing:
					var was_drag := _left_dragged
					_left_pressing = false
					_left_dragged = false
					if not was_drag:
						var cell := _screen_to_grid()
						if cell.x >= 0:
							cell_clicked.emit(cell.x, cell.y)
			return
	elif event is InputEventMouseMotion:
		var mm := event as InputEventMouseMotion
		if _dragging_camera:
			var diff := (mm.position - _drag_last_pos) / maxf(0.1, camera.zoom.x)
			_drag_last_pos = mm.position
			_camera_manual_offset -= diff
			_clamp_camera_offset()
		elif _left_pressing:
			if not _left_dragged and mm.position.distance_to(_left_press_pos) >= 6.0:
				_left_dragged = true
			if _left_dragged:
				var diff := (mm.position - _drag_last_pos) / maxf(0.1, camera.zoom.x)
				_drag_last_pos = mm.position
				_camera_manual_offset -= diff
				_clamp_camera_offset()
		else:
			var cell := _screen_to_grid()
			if cell != hovered_cell:
				hovered_cell = cell
				cell_hovered.emit(cell.x, cell.y)
				_refresh_overlay()


func _camera_follow_anchor() -> Vector2:
	var clamped_x := clampf(deer.grid_pos.x, 2.0, maxf(2.0, float(_world_width) - 3.0))
	var clamped_y := clampf(deer.grid_pos.y, 1.5, maxf(1.5, float(_world_height) - 2.5))
	return WorldCoords.grid_to_world(clamped_x, clamped_y)


func _screen_to_grid() -> Vector2i:
	var world_pos := get_global_mouse_position()
	return WorldCoords.world_to_grid(world_pos, _world_width, _world_height)


func _build_static_decor() -> void:
	var all_decor: Array[Array] = []
	all_decor.append_array(WEST_EDGE_DECOR)
	all_decor.append_array(TerrainLayer.STREAM_TREES)
	all_decor.append_array(STREAM_UNDERSTORY)
	all_decor.append_array(EAST_DECOR)

	for row in all_decor:
		var key: String = String(row[0])
		var gx: float = float(row[1])
		var gy: float = float(row[2])
		var size_ratio: float = float(row[3])
		if not _art.has_asset(key):
			continue
		var holder := Node2D.new()
		holder.position = WorldCoords.grid_to_world(gx, gy)
		var target_h := WorldCoords.PROPS_REF_H * size_ratio

		# Grounded multiply contact shadow (#383B1B, offset bottom-right ~9%)
		var is_water_flat := key == "water_ripple" or key == "pond" or key == "lily_pads"
		if not is_water_flat:
			var is_tree := key == "oak" or key == "willow" or key == "pine" or key == "stream_old_grove"
			var rx := target_h * (0.24 if is_tree else 0.29)
			var ry := rx * 0.34
			var shadow_alpha := VisualPalette.SHADOW_ALPHA_TREE if is_tree else VisualPalette.SHADOW_ALPHA_SHRUB
			var sh := VisualPalette.create_contact_shadow(rx, ry, shadow_alpha)
			holder.add_child(sh)
			_static_shadows.append(sh)

		var sp := Sprite2D.new()
		_art.configure_sprite(sp, key, target_h, 0)
		VisualPalette.apply_foliage_material(sp, key, gx, gy)
		holder.add_child(sp)

		if key == "lantern_post":
			var rad_tex := _art.get_extra("light_radial")
			if rad_tex != null:
				var lamp := PointLight2D.new()
				lamp.texture = rad_tex
				lamp.color = Color("#ffd278")
				lamp.texture_scale = 2.4
				lamp.position = Vector2(0.0, -target_h * 0.66)
				lamp.visible = false
				holder.add_child(lamp)
				_lantern_lights.append({"light": lamp, "light_base": 0.85, "phase": gx * 1.7 + gy * 0.9})

		if key == "lily_pads":
			_ground_fx.add_child(holder)
		else:
			_ysort.add_child(holder)


func _sync_places(world: Dictionary, env: Dictionary) -> void:
	var places: Array = world.get("places", [])
	var tick_num: int = int(world.get("tick", 0))
	var lamp_on: bool = bool(env.get("cottageLampOn", false))
	var daylight: String = String(env.get("daylight", "day"))
	var weather: String = String(env.get("weather", "clear"))
	var seen_keys: Dictionary = {}
	_has_cottage = false

	for p in places:
		if typeof(p) != TYPE_DICTIONARY:
			continue
		var px := int(p.get("x", 0))
		var py := int(p.get("y", 0))
		var pname := String(p.get("name", ""))
		if _is_expedition and (pname.ends_with("溪流") or pname.ends_with("浅滩")):
			continue
		var food := int(p.get("food", 0))
		var cycle: Variant = p.get("foodCycle", null)
		if typeof(cycle) == TYPE_DICTIONARY:
			var period := maxi(1, int(cycle.get("period", 1)))
			var open_ticks := int(cycle.get("open", period))
			var phase := int(cycle.get("phase", 0))
			if ((tick_num + phase) % period) >= open_ticks:
				food = 0

		var prop_spec := _place_sprite_spec(pname, food)
		if prop_spec.is_empty():
			continue
		var sprite_key: String = prop_spec[0]
		var size_ratio: float = float(prop_spec[1])
		var cell_key := "%d,%d" % [px, py]
		seen_keys[cell_key] = true

		var pos_grid := Vector2(float(px), float(py))
		if sprite_key == "cottage":
			pos_grid = Vector2(float(px) - 1.1, float(py) - 0.46)
		elif sprite_key.begins_with("berry_") or sprite_key == "oak":
			pos_grid = Vector2(float(px), float(py) - 0.28)
		var target_h := WorldCoords.PROPS_REF_H * size_ratio * WorldCoords.depth_scale(float(py), _world_height)

		var entry: Dictionary
		if _place_nodes.has(cell_key):
			entry = _place_nodes[cell_key]
		else:
			var holder := Node2D.new()
			holder.position = WorldCoords.grid_vec_to_world(pos_grid)
			var sh: Sprite2D = null
			if sprite_key != "pond":
				var rx := target_h * (0.30 if sprite_key == "cottage" else 0.28)
				var ry := rx * 0.34
				var alpha := VisualPalette.SHADOW_ALPHA_PROP if sprite_key == "cottage" else VisualPalette.SHADOW_ALPHA_SHRUB
				sh = VisualPalette.create_contact_shadow(rx, ry, alpha)
				holder.add_child(sh)
			var sp := Sprite2D.new()
			holder.add_child(sp)

			var glow_sp: Sprite2D = null
			var lamp_light: PointLight2D = null
			if sprite_key == "cottage":
				var glow_tex := _art.get_extra("cottage_window_glow")
				if glow_tex != null:
					glow_sp = Sprite2D.new()
					glow_sp.texture = glow_tex
					glow_sp.centered = false
					var unshaded := CanvasItemMaterial.new()
					unshaded.light_mode = CanvasItemMaterial.LIGHT_MODE_UNSHADED
					glow_sp.material = unshaded
					glow_sp.visible = false
					holder.add_child(glow_sp)
				var rad_tex := _art.get_extra("light_radial")
				if rad_tex != null:
					lamp_light = PointLight2D.new()
					lamp_light.texture = rad_tex
					lamp_light.color = Color("#ffd278")
					lamp_light.texture_scale = 3.4
					lamp_light.position = Vector2(4.0, -target_h * 0.34)
					lamp_light.visible = false
					holder.add_child(lamp_light)

			_ysort.add_child(holder)
			entry = {"root": holder, "sprite": sp, "shadow": sh, "key": "", "glow": glow_sp, "light": lamp_light, "light_base": 0.9, "height": target_h}
			_place_nodes[cell_key] = entry

		if sprite_key == "cottage":
			_has_cottage = true
			_cottage_world_pos = (entry["root"] as Node2D).position + Vector2(4.0, -target_h * 0.38)

		if entry.get("shadow") != null:
			VisualPalette.update_shadow_for_daylight(entry["shadow"], daylight)

		if String(entry["key"]) != sprite_key:
			var sp: Sprite2D = entry["sprite"]
			_art.configure_sprite(sp, sprite_key, target_h, 0)
			VisualPalette.apply_foliage_material(sp, sprite_key, float(px), float(py))
			entry["key"] = sprite_key
			if entry["glow"] != null:
				var gsp: Sprite2D = entry["glow"]
				gsp.scale = sp.scale
				gsp.offset = sp.offset

		# Sync cottage warm window glow & PointLight2D with World.environment.cottageLampOn
		if entry["glow"] != null:
			var gsp: Sprite2D = entry["glow"]
			gsp.visible = lamp_on
			gsp.modulate = Color(1.0, 0.96, 0.88, 1.0 if daylight == "night" else (0.85 if daylight == "dusk" or weather != "clear" else 0.42))
		if entry["light"] != null:
			var lnode: PointLight2D = entry["light"]
			lnode.visible = lamp_on
			var base_e := 1.45 if daylight == "night" else (0.95 if daylight == "dusk" else (0.72 if weather != "clear" else 0.34))
			entry["light_base"] = base_e

	for old_key in _place_nodes.keys():
		if not seen_keys.has(old_key):
			var old_root: Node2D = _place_nodes[old_key]["root"]
			old_root.queue_free()
			_place_nodes.erase(old_key)


func _place_sprite_spec(pname: String, food: int) -> Array:
	if pname.ends_with("小屋") or pname.ends_with("木屋") or pname.ends_with("住所"):
		return ["cottage", 0.22]
	if pname.contains("林入口"):
		return []
	if pname.contains("洞口"):
		return ["cave_landmark", 0.25]
	if pname.contains("塘") or pname.contains("池"):
		return ["pond", 0.087]
	if pname.contains("岩石") or pname.contains("石块") or pname.contains("苔岩"):
		return ["moss_rock", 0.055]
	if pname.contains("蘑菇"):
		return ["mushrooms" if food > 0 else "grass", 0.053]
	if pname.contains("树"):
		return ["oak", 0.20]
	var bush_key := "berry_empty" if food <= 0 else ("berry_sparse" if food == 1 else "berry_full")
	return [bush_key, 0.105]


func _refresh_overlay() -> void:
	if _overlay == null:
		return
	_overlay.snapshot = _snapshot
	_overlay.show_grid = overlay_grid
	_overlay.show_vision = overlay_vision
	_overlay.show_trail = overlay_trail
	_overlay.show_hazards = overlay_hazards
	_overlay.selected_cell = selected_cell
	_overlay.hovered_cell = hovered_cell
	_overlay.queue_redraw()


class _WorldOverlay:
	extends Node2D

	var snapshot: Dictionary = {}
	var show_grid: bool = false
	var show_vision: bool = false
	var show_trail: bool = true
	var show_hazards: bool = true
	var selected_cell: Vector2i = Vector2i(-1, -1)
	var hovered_cell: Vector2i = Vector2i(-1, -1)

	func _draw() -> void:
		var world: Dictionary = snapshot.get("world", {})
		if world.is_empty():
			return
		var w := int(world.get("width", 22))
		var h := int(world.get("height", 9))

		# Vision cells lookup
		var visible_set: Dictionary = {}
		var cells: Array = snapshot.get("perception", {}).get("cells", [])
		for c in cells:
			if typeof(c) == TYPE_DICTIONARY:
				visible_set["%d,%d" % [int(c.get("x", -1)), int(c.get("y", -1))]] = true

		# Grid / Vision / Hover / Selected cells
		for gy in range(h):
			for gx in range(w):
				var is_sel := selected_cell.x == gx and selected_cell.y == gy
				var is_hov := hovered_cell.x == gx and hovered_cell.y == gy
				if not is_sel and not is_hov and not show_grid and not show_vision:
					continue
				var poly := WorldCoords.cell_corners_world(gx, gy)
				if show_vision or is_sel or is_hov:
					var fill_col: Color
					if is_sel:
						fill_col = Color(1.0, 0.96, 0.67, 0.32)
					elif is_hov:
						fill_col = Color(0.96, 0.94, 0.86, 0.20)
					elif visible_set.has("%d,%d" % [gx, gy]):
						fill_col = Color(1.0, 0.95, 0.64, 0.16)
					else:
						fill_col = Color(0.04, 0.13, 0.11, 0.32)
					draw_colored_polygon(poly, fill_col)
				if show_grid or is_sel or is_hov:
					var line_col := Color("#fff3bd") if is_sel else (Color(0.96, 0.94, 0.86, 0.65) if is_hov else Color(1.0, 0.96, 0.80, 0.36))
					var closed := PackedVector2Array([poly[0], poly[1], poly[2], poly[3], poly[0]])
					draw_polyline(closed, line_col, 2.0 if is_sel else 1.2, true)

		# Recent movement trail
		if show_trail:
			var events: Array = snapshot.get("events", [])
			var move_events: Array = []
			for ev in events:
				if typeof(ev) == TYPE_DICTIONARY and String(ev.get("action", {}).get("type", "")) == "move" and typeof(ev.get("experience")) == TYPE_DICTIONARY:
					move_events.append(ev)
			var start_i := maxi(0, move_events.size() - 8)
			for i in range(start_i, move_events.size()):
				var exp_d: Dictionary = move_events[i]["experience"]
				var b: Dictionary = exp_d.get("before", {})
				var a: Dictionary = exp_d.get("after", {})
				var p0 := WorldCoords.grid_to_world(float(b.get("x", 0)), float(b.get("y", 0)))
				var p1 := WorldCoords.grid_to_world(float(a.get("x", 0)), float(a.get("y", 0)))
				var alpha := 0.25 + 0.55 * float(i - start_i + 1) / float(maxi(1, move_events.size() - start_i))
				draw_dashed_line(p0, p1, Color(1.0, 0.93, 0.75, alpha), 2.4, 7.0)

		# Active foraging goal marker
		var learning: Dictionary = snapshot.get("learning", {})
		var goal: Variant = learning.get("goal", null)
		if typeof(goal) == TYPE_DICTIONARY and goal.has("x") and goal.has("y"):
			var gp := WorldCoords.grid_to_world(float(goal["x"]), float(goal["y"]))
			var pts := PackedVector2Array()
			for s in range(33):
				var ang := TAU * float(s) / 32.0
				pts.append(gp + Vector2(cos(ang) * 30.0, sin(ang) * 14.0))
			draw_polyline(pts, Color("#ffec9b"), 2.4, true)

		# Known terrain hazards
		if show_hazards:
			var hazards: Array = snapshot.get("hazards", [])
			for item in hazards:
				if typeof(item) != TYPE_DICTIONARY:
					continue
				var parts := String(item.get("position", "")).split(",")
				if parts.size() != 2:
					continue
				var hp := WorldCoords.grid_to_world(parts[0].to_float(), parts[1].to_float()) + Vector2(18.0, 6.0)
				draw_circle(hp, 9.0, Color("#773e25"))
				draw_arc(hp, 9.0, 0.0, TAU, 16, Color("#fff2c7"), 1.5)
				draw_line(hp + Vector2(0.0, -4.5), hp + Vector2(0.0, 1.0), Color("#fff2c7"), 2.0)
				draw_circle(hp + Vector2(0.0, 4.0), 1.3, Color("#fff2c7"))
