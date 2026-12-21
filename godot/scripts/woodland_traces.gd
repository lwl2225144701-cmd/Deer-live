extends RefCounted

# Session-local field in world metres. Red stores trail wear, green stores bedding.
# Footprints use their own short history, so dry grass never turns into a mud stamp.
const DENSITY := 8
const MAX_PRINTS := 128
const PRINT_RADIUS := 0.115
const HYDROLOGY := preload("res://scripts/woodland_hydrology.gd")

var field: Image
var _field_tex: ImageTexture
var _index: Image
var _index_tex: ImageTexture
var _terrain: ShaderMaterial
var _pixels: Dictionary[Vector2i, Vector2] = {}
var _pass: Dictionary[Vector2i, float] = {}
var _marks := PackedVector4Array()
var _regrowth := 0.0
var _erosion := 0.0
var _field_dirty := false
var _index_dirty := false

func setup(size: Vector2i, terrain: ShaderMaterial, grass: ShaderMaterial) -> void:
	_terrain = terrain
	field = Image.create_empty(size.x * DENSITY, size.y * DENSITY, false, Image.FORMAT_RG8)
	_field_tex = ImageTexture.create_from_image(field)
	# Four nearby indices per 25 cm cell. The shader never scans the full history.
	_index = Image.create_empty(size.x * 4, size.y * 4, false, Image.FORMAT_RGBA8)
	_index_tex = ImageTexture.create_from_image(_index)
	terrain.set_shader_parameter("track_index", _index_tex)
	for material: ShaderMaterial in [terrain, grass]:
		material.set_shader_parameter("trace_field", _field_tex)
		material.set_shader_parameter("trace_extent", Vector2(size))
	clear()


func clear() -> void:
	_pixels.clear()
	_pass.clear()
	_marks.clear()
	_regrowth = 0.0
	_erosion = 0.0
	field.fill(Color(0, 0, 0, 0))
	_field_dirty = true
	_index_dirty = true
	_flush()


func begin_pass() -> void:
	_pass.clear()


func _write(cell: Vector2i, value: Vector2) -> void:
	if value == Vector2.ZERO:
		_pixels.erase(cell)
	else:
		_pixels[cell] = value
	field.set_pixelv(cell, Color(value.x, value.y, 0.0))
	_field_dirty = true


func _press(p: Vector2, angle: float, depth: float, bed: bool) -> void:
	var forward := Vector2(sin(angle), cos(angle))
	var radius := Vector2(0.44, 0.72) if bed else Vector2(0.46, 0.42)
	var span := ceili(maxf(radius.x, radius.y) * DENSITY)
	var center := Vector2i((p * DENSITY).floor())
	for y in range(maxi(0, center.y - span), mini(field.get_height(), center.y + span + 1)):
		for x in range(maxi(0, center.x - span), mini(field.get_width(), center.x + span + 1)):
			var cell := Vector2i(x, y)
			var d := (Vector2(cell) + Vector2.ONE * 0.5) / DENSITY - p
			var local := Vector2(d.dot(forward.orthogonal()), d.dot(forward)) / radius
			var pressure := depth * (1.0 - smoothstep(0.28 if bed else 0.06, 1.0, local.length()))
			if pressure <= 0.0:
				continue
			var value: Vector2 = _pixels.get(cell, Vector2.ZERO)
			if bed:
				value.y = minf(1.0, value.y + pressure)
			else:
				# Four legs and multiple strides count as one traversal of each patch.
				var prior: float = _pass.get(cell, 0.0)
				if pressure <= prior:
					continue
				value.x = minf(1.0, value.x + pressure - prior)
				_pass[cell] = pressure
			_write(cell, value)


func press_paw(p: Vector2, angle: float) -> void:
	_press(p, angle, 0.14, false)


func bed_down(p: Vector2, angle: float) -> void:
	_press(p, angle, 0.58, true)


func seed_persistent_traces(trails: Array, nests: Array) -> void:
	var changed := false
	for raw in trails:
		if not (raw is Dictionary):
			continue
		var pos: Vector2 = raw.get("pos", Vector2.ZERO)
		var strength: float = clampf(float(raw.get("strength", 0.35)), 0.15, 0.85)
		var radius := 0.58
		var span := ceili(radius * DENSITY)
		var center := Vector2i((pos * DENSITY).floor())
		for y in range(maxi(0, center.y - span), mini(field.get_height(), center.y + span + 1)):
			for x in range(maxi(0, center.x - span), mini(field.get_width(), center.x + span + 1)):
				var cell := Vector2i(x, y)
				var d := ((Vector2(cell) + Vector2.ONE * 0.5) / DENSITY - pos).length() / radius
				var wear := strength * (1.0 - smoothstep(0.15, 1.0, d))
				if wear <= 0.01:
					continue
				var value: Vector2 = _pixels.get(cell, Vector2.ZERO)
				if wear > value.x:
					value.x = wear
					_write(cell, value)
					changed = true
	for raw in nests:
		if not (raw is Dictionary):
			continue
		var pos: Vector2 = raw.get("pos", Vector2.ZERO)
		var strength: float = clampf(float(raw.get("strength", 0.55)), 0.25, 0.92)
		var radius := 0.72
		var span := ceili(radius * DENSITY)
		var center := Vector2i((pos * DENSITY).floor())
		for y in range(maxi(0, center.y - span), mini(field.get_height(), center.y + span + 1)):
			for x in range(maxi(0, center.x - span), mini(field.get_width(), center.x + span + 1)):
				var cell := Vector2i(x, y)
				var d := ((Vector2(cell) + Vector2.ONE * 0.5) / DENSITY - pos).length() / radius
				var bed := strength * (1.0 - smoothstep(0.22, 1.0, d))
				if bed <= 0.01:
					continue
				var value: Vector2 = _pixels.get(cell, Vector2.ZERO)
				if bed > value.y:
					value.y = bed
					_write(cell, value)
					changed = true
	if changed:
		_flush()


func step_at(p: Vector2, angle: float, force: float, water: HYDROLOGY) -> void:
	var pressure := clampf(0.64 + force * 0.36, 0.65, 1.0)
	_press(p, angle, 0.21 * pressure * (1.0 - water.snow * 0.8), false)
	var snow := smoothstep(0.10, 0.56, water.snow)
	var mud := smoothstep(0.17, 0.78, water.wetness)
	if maxf(snow, mud) < 0.05:
		return
	# Positive impressions belong to the snow pack, negative ones to damp soil.
	var strength := pressure * (snow if snow >= 0.05 else -mud)
	if absf(strength) < 0.02:
		return
	if _marks.size() >= MAX_PRINTS:
		_marks.remove_at(0)
	_marks.append(Vector4(p.x, p.y, angle, strength))
	_index_dirty = true


func advance(dt: float, weather: String, water: HYDROLOGY, growth: float) -> void:
	_regrowth += dt * growth
	if _regrowth >= 2.0:
		var recovery := Vector2(_regrowth / 540.0, _regrowth / 225.0)
		for cell: Vector2i in _pixels.keys():
			_write(cell, (_pixels[cell] - recovery).max(Vector2.ZERO))
		_regrowth = 0.0
	_erosion += dt
	if _erosion >= 0.25:
		var snow_loss := 0.007 + (0.047 if weather == "snow" else 0.0)
		var mud_loss := 0.012 + 0.026 * (1.0 - water.wetness)
		var wash := 0.055 if weather == "rain" else 0.0
		for i in range(_marks.size() - 1, -1, -1):
			var m := _marks[i]
			var lost := water.snow < 0.025 if m.w > 0.0 else water.snow > 0.64
			m.w = move_toward(m.w, 0.0, _erosion * (wash + (snow_loss if m.w > 0.0 else mud_loss)))
			if lost or m.w == 0.0:
				_marks.remove_at(i)
				_index_dirty = true
			else:
				_marks[i] = m
		_erosion = 0.0
		if not _index_dirty:
			_upload_marks()
	_flush()


func _upload_marks() -> void:
	if not _marks.is_empty():
		var data := _marks.duplicate()
		data.resize(MAX_PRINTS)
		_terrain.set_shader_parameter("track_data", data)


func _flush() -> void:
	if _field_dirty:
		_field_tex.update(field)
		_field_dirty = false
	if not _index_dirty:
		return
	_index.fill(Color(0, 0, 0, 0))
	for i in range(_marks.size()):
		var m := _marks[i]
		var center := Vector2(m.x, m.y)
		var low := Vector2i(((center - Vector2.ONE * PRINT_RADIUS) * 4.0).floor())
		var high := Vector2i(((center + Vector2.ONE * PRINT_RADIUS) * 4.0).floor())
		for y in range(maxi(0, low.y), mini(_index.get_height(), high.y + 1)):
			for x in range(maxi(0, low.x), mini(_index.get_width(), high.x + 1)):
				var old := _index.get_pixel(x, y)
				_index.set_pixel(x, y, Color((i + 1) / 255.0, old.r, old.g, old.b))
	_index_tex.update(_index)
	_upload_marks()
	_index_dirty = false
