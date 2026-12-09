class_name TerrainLayer
extends Node2D

# Builds the continuous 6-region Woodland Storybook watercolor terrain:
# seamless mirrored biome washes, feathered stream_floor, curved river + bank,
# winding dirt trail, forest light dapples, animated stream ripples, and footbridge.

const MIRROR_SHADER := preload("res://shaders/mirrored_terrain.gdshader")
const SOFT_FLOOR_SHADER := preload("res://shaders/soft_edge_floor.gdshader")
const RIVER_SHIMMER_SHADER := preload("res://shaders/river_shimmer.gdshader")

const STREAM_RIPPLES: Array[Vector2] = [
	Vector2(4.83, 0.90),
	Vector2(4.94, 1.84),
	Vector2(5.19, 3.93),
	Vector2(5.17, 4.72),
	Vector2(4.55, 6.11),
	Vector2(4.89, 7.50),
]

const STREAM_TREES: Array[Array] = [
	["oak", 0.16, 0.82, 0.33], ["oak", 1.02, 0.30, 0.27], ["sapling", 1.44, 1.28, 0.15],
	["stream_old_grove", 2.85, 1.45, 0.55], ["pine", 2.82, -0.80, 0.34],
	["oak", 6.25, 0.05, 0.31], ["willow", 7.12, 1.13, 0.29], ["oak", 8.06, 0.23, 0.37],
	["sapling", 7.78, 1.73, 0.15],
	["oak", 1.26, 5.48, 0.37], ["oak", 2.06, 6.06, 0.34], ["pine", 0.42, 6.02, 0.31],
	["sapling", 2.82, 5.76, 0.14],
	["willow", 5.97, 6.18, 0.31], ["oak", 6.86, 6.69, 0.36], ["oak", 7.69, 6.13, 0.31],
	["sapling", 7.90, 5.73, 0.17],
]

var _art: ArtRegistry
var _ripple_sprites: Array[Sprite2D] = []
var _shimmer_mat: ShaderMaterial
var _bridge_shadow: Sprite2D
var _bridge_water_shadow: Sprite2D
var _bridge_pos: Vector2 = Vector2.ZERO
var _time: float = 0.0


func build(art: ArtRegistry) -> void:
	_art = art
	for child in get_children():
		child.queue_free()
	_ripple_sprites.clear()

	# 1. Base lawn wash covering entire expedition world + warm-olive tint matched to stream_floor.webp
	var base_rect := PackedVector2Array([
		WorldCoords.grid_to_world(-10.0, -14.0),
		WorldCoords.grid_to_world(34.0, -14.0),
		WorldCoords.grid_to_world(34.0, 26.0),
		WorldCoords.grid_to_world(-10.0, 26.0),
	])
	_add_feathered_area("ground_lawn", base_rect, 0.0, 1.0, false, 4.4, VisualPalette.GROUND_LAWN_TINT)

	# 2. Organic smooth-curved watercolor biome washes with wide soft feathering (zero vertical stripe seams!)
	#    Berry woodland floor (x ≈ 6.5..13.5)
	_add_feathered_area("ground_grass", _grid_poly([
		[6.4, -4.5], [10.8, -4.8], [13.4, -3.0], [13.8, 0.4], [13.0, 2.8], [13.7, 5.6],
		[12.8, 8.8], [11.2, 12.2], [6.6, 12.0], [7.4, 7.6], [6.5, 5.2], [7.1, 2.6], [6.2, 0.2],
	]), 1.35, 0.88, true, 4.8, VisualPalette.GROUND_GRASS_TINT)

	#    Pine forest needle floor (x ≈ 11.4..17.2)
	_add_feathered_area("ground_pine", _grid_poly([
		[11.6, -4.5], [16.4, -4.4], [17.4, -1.2], [16.5, 1.8], [17.3, 4.6], [16.2, 7.6],
		[16.8, 12.0], [12.0, 12.0], [12.8, 8.2], [11.6, 5.6], [12.5, 3.2], [11.4, 0.6],
	]), 1.55, 0.86, true, 5.2, VisualPalette.GROUND_PINE_TINT)

	#    Cave valley rocky outcrop (organic oval basin around (16, 3), NOT a vertical full-height strip!)
	_add_feathered_area("ground_rock", _grid_poly([
		[15.4, 0.6], [17.0, 0.0], [18.5, 0.8], [19.1, 2.6], [18.6, 4.9],
		[17.7, 6.6], [16.1, 6.8], [15.0, 5.4], [15.4, 3.3], [14.9, 1.8],
	]), 1.35, 0.85, true, 3.8, VisualPalette.GROUND_ROCK_TINT)

	#    Highland meadow warm sunlit grass wash (x ≈ 18.2..24.5)
	_add_feathered_area("ground_grass", _grid_poly([
		[18.6, -4.0], [25.0, -4.0], [25.0, 12.0], [18.8, 12.0],
		[19.4, 7.8], [18.4, 4.8], [19.2, 2.0], [18.5, -0.8],
	]), 1.45, 0.55, true, 4.6, VisualPalette.GROUND_LAWN_TINT)

	# 3. Hand-painted stream_floor.webp extended smoothly west so no pale seam ever appears on the left edge
	var stream_tex := _art.get_texture("stream_floor")
	if stream_tex != null:
		var floor_sprite := Sprite2D.new()
		floor_sprite.texture = stream_tex
		floor_sprite.centered = false
		var top_left := WorldCoords.grid_to_world(-3.2, -3.2)
		var bot_right := WorldCoords.grid_to_world(11.6, 10.9)
		var span := bot_right - top_left
		floor_sprite.position = top_left
		floor_sprite.scale = Vector2(span.x / stream_tex.get_size().x, span.y / stream_tex.get_size().y)
		var floor_mat := ShaderMaterial.new()
		floor_mat.shader = SOFT_FLOOR_SHADER
		floor_mat.set_shader_parameter("edge_fade", 0.12)
		floor_sprite.material = floor_mat
		add_child(floor_sprite)

	# 4. Winding shallow forest stream (bank wash -> outer water -> deeper water core)
	var river: Array[Array] = [
		[2.0, -8.0, 0.30, 0.37], [3.35, -1.7, 0.48, 0.38], [4.38, 0.10, 0.58, 0.42],
		[5.05, 1.40, 0.39, 0.43], [5.10, 2.20, 0.30, 0.40], [4.92, 3.05, 0.36, 0.40],
		[5.33, 4.34, 0.48, 0.60], [5.06, 5.27, 0.51, 0.39], [4.41, 6.48, 0.51, 0.33],
		[4.88, 7.85, 0.33, 0.52], [6.02, 9.48, 0.48, 0.52], [6.20, 20.0, 0.40, 0.42],
	]
	_add_feathered_area("ground_grass", _river_shape(river, 0.24, 0.0), 0.14, 0.61, true, 4.4)
	_add_feathered_area("ground_water", _river_shape(river, 0.10, 0.0), 0.06, 0.73, true, 2.9)
	_add_feathered_area("ground_water", _river_shape(river, -0.035, 0.035), 0.05, 1.0, true, 3.8)
	# Subtle flowing warm-white river shimmer over the water surface
	_add_river_shimmer(_river_shape(river, -0.02, 0.02))

	# 5. Winding woodland dirt path (west of bridge & east of bridge)
	var trail_west := _grid_poly([
		[-4.0, 2.8], [1.0, 2.4], [2.1, 2.2], [4.19, 3.0],
	])
	var trail_east := _grid_poly([
		[5.68, 3.08], [8.4, 3.87], [10.6, 3.48], [12.5, 4.18], [14.3, 3.45],
		[15.65, 3.5], [17.2, 3.25], [18.75, 4.36], [20.8, 4.05], [24.0, 4.6],
	])
	for seg in [trail_west, trail_east]:
		_add_feathered_path("ground_dirt", seg, 0.63, 0.12, 0.50, 2.8)
		_add_feathered_path("ground_dirt", seg, 0.43, 0.04, 0.85, 2.6)

	# 6. Forest dappled sunlight clearings + soft tree cast shadows across all 6 woodland regions
	var light_node := _StreamGroundLight.new()
	light_node.trees = STREAM_TREES
	add_child(light_node)

	# 7. Animated water ripples along the shallow stream
	var ripple_tex := _art.get_texture("water_ripple", 0)
	if ripple_tex != null:
		for cell in STREAM_RIPPLES:
			var sp := Sprite2D.new()
			_art.configure_sprite(sp, "water_ripple", WorldCoords.TILE_W * 0.38, 0)
			sp.position = WorldCoords.grid_vec_to_world(cell)
			sp.modulate = Color(1.0, 1.0, 1.0, 0.56)
			sp.set_meta("phase", cell.y)
			add_child(sp)
			_ripple_sprites.append(sp)

	# 8. Wooden footbridge crossing the stream at (4.94, 3.05):
	#    deeper under-bridge water shadow + soft bank contact shadow for grounded spatial depth
	var bridge_meta := _art.get_asset_meta("footbridge")
	if not bridge_meta.is_empty():
		var bw := float(bridge_meta.get("width", 443.0))
		var bh := float(bridge_meta.get("height", 259.0))
		var target_w := WorldCoords.TILE_W * 1.75
		var target_h := target_w * bh / maxf(1.0, bw)
		_bridge_pos = WorldCoords.grid_to_world(4.94, 3.05)

		_bridge_water_shadow = VisualPalette.create_contact_shadow(
			target_w * 0.34,
			target_h * 0.28,
			VisualPalette.SHADOW_ALPHA_BRIDGE_WATER,
			Vector2(target_w * 0.04, target_h * 0.28)
		)
		_bridge_water_shadow.position += _bridge_pos
		add_child(_bridge_water_shadow)

		_bridge_shadow = VisualPalette.create_contact_shadow(
			target_w * 0.46,
			target_h * 0.24,
			VisualPalette.SHADOW_ALPHA_BRIDGE,
			Vector2(target_w * VisualPalette.SHADOW_OFFSET_RATIO.x, target_h * 0.22)
		)
		_bridge_shadow.position += _bridge_pos
		add_child(_bridge_shadow)

		var bridge := Sprite2D.new()
		_art.configure_sprite(bridge, "footbridge", target_h, 0)
		bridge.position = _bridge_pos
		add_child(bridge)


func apply_daylight(daylight: String) -> void:
	if _shimmer_mat != null:
		var s_alpha := VisualPalette.RIVER_SHIMMER_ALPHA_NIGHT if daylight == "night" else (VisualPalette.RIVER_SHIMMER_ALPHA_DUSK if daylight == "dusk" else VisualPalette.RIVER_SHIMMER_ALPHA_DAY)
		_shimmer_mat.set_shader_parameter("intensity", s_alpha)
	VisualPalette.update_shadow_for_daylight(_bridge_shadow, daylight, _bridge_pos)
	VisualPalette.update_shadow_for_daylight(_bridge_water_shadow, daylight, _bridge_pos)


func _process(delta: float) -> void:
	if _ripple_sprites.is_empty() or _art == null:
		return
	_time += delta
	for sp in _ripple_sprites:
		var phase := float(sp.get_meta("phase", 0.0))
		var idx := int(floor(_time * 3.7 + phase)) % 4
		var tex := _art.get_texture("water_ripple", idx)
		if tex != null:
			sp.texture = tex


func _grid_poly(coords: Array) -> PackedVector2Array:
	var out := PackedVector2Array()
	for pair in coords:
		out.append(WorldCoords.grid_to_world(float(pair[0]), float(pair[1])))
	return out


func _river_shape(river: Array[Array], margin: float, inset_east: float) -> PackedVector2Array:
	var pts := PackedVector2Array()
	for row in river:
		var gx := float(row[0]) - float(row[2]) - margin
		var gy := float(row[1])
		pts.append(WorldCoords.grid_to_world(gx, gy))
	for i in range(river.size() - 1, -1, -1):
		var row := river[i]
		var gx := float(row[0]) + float(row[3]) + margin - inset_east
		var gy := float(row[1])
		pts.append(WorldCoords.grid_to_world(gx, gy))
	return pts


func _smooth_closed(pts: PackedVector2Array, steps_per_seg: int = 4) -> PackedVector2Array:
	var n := pts.size()
	if n < 3:
		return pts
	var out := PackedVector2Array()
	for i in range(n):
		var p0 := pts[(i - 1 + n) % n]
		var p1 := pts[i]
		var p2 := pts[(i + 1) % n]
		var a := (p0 + p1) * 0.5
		var b := (p1 + p2) * 0.5
		for s in range(steps_per_seg):
			var t := float(s) / float(steps_per_seg)
			var omt := 1.0 - t
			out.append(omt * omt * a + 2.0 * omt * t * p1 + t * t * b)
	return out


func _smooth_open(pts: PackedVector2Array, steps_per_seg: int = 5) -> PackedVector2Array:
	var n := pts.size()
	if n < 3:
		return pts
	var out := PackedVector2Array()
	out.append(pts[0])
	var prev_end := pts[0]
	for i in range(1, n - 1):
		var ctrl := pts[i]
		var next_mid := (pts[i] + pts[i + 1]) * 0.5 if i < n - 2 else pts[i + 1]
		for s in range(1, steps_per_seg + 1):
			var t := float(s) / float(steps_per_seg)
			var omt := 1.0 - t
			out.append(omt * omt * prev_end + 2.0 * omt * t * ctrl + t * t * next_mid)
		prev_end = next_mid
	return out


func _add_feathered_area(asset_key: String, raw_pts: PackedVector2Array, feather_tiles: float, opacity: float, smooth: bool, texture_size: float, tint: Color = Color.WHITE) -> void:
	var tex := _art.get_texture(asset_key)
	if tex == null or raw_pts.size() < 3:
		return
	var pts := _smooth_closed(raw_pts, 4) if smooth else raw_pts
	var indices := Geometry2D.triangulate_polygon(pts)
	if indices.is_empty():
		return

	var uv_scale := Vector2(WorldCoords.TILE_W * texture_size, WorldCoords.TILE_H * texture_size)
	var verts := PackedVector2Array()
	var uvs := PackedVector2Array()
	var cols := PackedColorArray()

	# Core opaque interior
	for idx in indices:
		var p := pts[idx]
		verts.append(p)
		uvs.append(Vector2(p.x / uv_scale.x, p.y / uv_scale.y))
		cols.append(Color(1.0, 1.0, 1.0, 1.0))

	# Soft watercolor alpha-feathered skirt around perimeter
	var feather_px := feather_tiles * WorldCoords.TILE_W
	if feather_px > 1.0:
		var area := 0.0
		var n := pts.size()
		for i in range(n):
			var a := pts[i]
			var b := pts[(i + 1) % n]
			area += a.x * b.y - b.x * a.y
		var sign_out := -1.0 if area > 0.0 else 1.0

		var outer := PackedVector2Array()
		for i in range(n):
			var prev := pts[(i - 1 + n) % n]
			var curr := pts[i]
			var nxt := pts[(i + 1) % n]
			var e1 := (curr - prev).normalized()
			var e2 := (nxt - curr).normalized()
			var n1 := Vector2(-e1.y, e1.x) * sign_out
			var n2 := Vector2(-e2.y, e2.x) * sign_out
			var avg := n1 + n2
			if avg.length_squared() < 0.0001:
				avg = n1
			else:
				avg = avg.normalized()
			outer.append(curr + avg * feather_px)

		for i in range(n):
			var j := (i + 1) % n
			var i0 := pts[i]
			var i1 := pts[j]
			var o0 := outer[i]
			var o1 := outer[j]
			_push_tri(verts, uvs, cols, i0, i1, o1, 1.0, 1.0, 0.0, uv_scale)
			_push_tri(verts, uvs, cols, i0, o1, o0, 1.0, 0.0, 0.0, uv_scale)

	_spawn_mesh(tex, verts, uvs, cols, opacity, tint)


func _add_feathered_path(asset_key: String, raw_pts: PackedVector2Array, width_tiles_h: float, feather_tiles: float, opacity: float, texture_size: float) -> void:
	var tex := _art.get_texture(asset_key)
	if tex == null or raw_pts.size() < 2:
		return
	var pts := _smooth_open(raw_pts, 6)
	var n := pts.size()
	if n < 2:
		return

	var half_w := WorldCoords.TILE_H * width_tiles_h * 0.5
	var feather := maxf(2.0, feather_tiles * WorldCoords.TILE_W)
	var uv_scale := Vector2(WorldCoords.TILE_W * texture_size, WorldCoords.TILE_H * texture_size)

	var left_in := PackedVector2Array()
	var right_in := PackedVector2Array()
	var left_out := PackedVector2Array()
	var right_out := PackedVector2Array()

	for i in range(n):
		var tangent := Vector2.ZERO
		if i == 0:
			tangent = (pts[1] - pts[0]).normalized()
		elif i == n - 1:
			tangent = (pts[n - 1] - pts[n - 2]).normalized()
		else:
			tangent = ((pts[i] - pts[i - 1]).normalized() + (pts[i + 1] - pts[i]).normalized()).normalized()
		if tangent.length_squared() < 0.0001:
			tangent = Vector2.RIGHT
		var normal := Vector2(-tangent.y, tangent.x)
		var p := pts[i]
		left_in.append(p + normal * half_w)
		right_in.append(p - normal * half_w)
		left_out.append(p + normal * (half_w + feather))
		right_out.append(p - normal * (half_w + feather))

	var verts := PackedVector2Array()
	var uvs := PackedVector2Array()
	var cols := PackedColorArray()

	for i in range(n - 1):
		# Solid center ribbon
		_push_tri(verts, uvs, cols, left_in[i], right_in[i], right_in[i + 1], 1.0, 1.0, 1.0, uv_scale)
		_push_tri(verts, uvs, cols, left_in[i], right_in[i + 1], left_in[i + 1], 1.0, 1.0, 1.0, uv_scale)
		# Left feather edge
		_push_tri(verts, uvs, cols, left_out[i], left_in[i], left_in[i + 1], 0.0, 1.0, 1.0, uv_scale)
		_push_tri(verts, uvs, cols, left_out[i], left_in[i + 1], left_out[i + 1], 0.0, 1.0, 0.0, uv_scale)
		# Right feather edge
		_push_tri(verts, uvs, cols, right_in[i], right_out[i], right_out[i + 1], 1.0, 0.0, 0.0, uv_scale)
		_push_tri(verts, uvs, cols, right_in[i], right_out[i + 1], right_in[i + 1], 1.0, 0.0, 1.0, uv_scale)

	# Rounded feathered end caps
	_push_cap(verts, uvs, cols, pts[0], (pts[0] - pts[1]).normalized(), half_w, feather, uv_scale)
	_push_cap(verts, uvs, cols, pts[n - 1], (pts[n - 1] - pts[n - 2]).normalized(), half_w, feather, uv_scale)

	_spawn_mesh(tex, verts, uvs, cols, opacity, Color.WHITE)


func _push_cap(verts: PackedVector2Array, uvs: PackedVector2Array, cols: PackedColorArray, center: Vector2, dir: Vector2, half_w: float, feather: float, uv_scale: Vector2) -> void:
	var base_angle := dir.angle() - PI * 0.5
	var segs := 8
	for i in range(segs):
		var a0 := base_angle + PI * float(i) / float(segs)
		var a1 := base_angle + PI * float(i + 1) / float(segs)
		var d0 := Vector2(cos(a0), sin(a0))
		var d1 := Vector2(cos(a1), sin(a1))
		var i0 := center + d0 * half_w
		var i1 := center + d1 * half_w
		var o0 := center + d0 * (half_w + feather)
		var o1 := center + d1 * (half_w + feather)
		_push_tri(verts, uvs, cols, center, i0, i1, 1.0, 1.0, 1.0, uv_scale)
		_push_tri(verts, uvs, cols, i0, o0, o1, 1.0, 0.0, 0.0, uv_scale)
		_push_tri(verts, uvs, cols, i0, o1, i1, 1.0, 0.0, 1.0, uv_scale)


func _push_tri(verts: PackedVector2Array, uvs: PackedVector2Array, cols: PackedColorArray, a: Vector2, b: Vector2, c: Vector2, aa: float, ab: float, ac: float, uv_scale: Vector2) -> void:
	verts.append(a); verts.append(b); verts.append(c)
	uvs.append(Vector2(a.x / uv_scale.x, a.y / uv_scale.y))
	uvs.append(Vector2(b.x / uv_scale.x, b.y / uv_scale.y))
	uvs.append(Vector2(c.x / uv_scale.x, c.y / uv_scale.y))
	cols.append(Color(1.0, 1.0, 1.0, aa))
	cols.append(Color(1.0, 1.0, 1.0, ab))
	cols.append(Color(1.0, 1.0, 1.0, ac))


func _add_river_shimmer(raw_pts: PackedVector2Array) -> void:
	if raw_pts.size() < 3:
		return
	var pts := _smooth_closed(raw_pts, 4)
	var indices := Geometry2D.triangulate_polygon(pts)
	if indices.is_empty():
		return
	var uv_scale := Vector2(WorldCoords.TILE_W * 2.2, WorldCoords.TILE_H * 2.2)
	var verts := PackedVector2Array()
	var uvs := PackedVector2Array()
	var cols := PackedColorArray()
	for idx in indices:
		var p := pts[idx]
		verts.append(p)
		uvs.append(Vector2(p.x / uv_scale.x, p.y / uv_scale.y))
		cols.append(Color(1.0, 1.0, 1.0, 1.0))

	var arr := []
	arr.resize(Mesh.ARRAY_MAX)
	arr[Mesh.ARRAY_VERTEX] = verts
	arr[Mesh.ARRAY_TEX_UV] = uvs
	arr[Mesh.ARRAY_COLOR] = cols
	var mesh := ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arr)

	var mi := MeshInstance2D.new()
	mi.mesh = mesh
	_shimmer_mat = ShaderMaterial.new()
	_shimmer_mat.shader = RIVER_SHIMMER_SHADER
	_shimmer_mat.set_shader_parameter("shimmer_color", Vector3(VisualPalette.RIVER_SHIMMER_COLOR.r, VisualPalette.RIVER_SHIMMER_COLOR.g, VisualPalette.RIVER_SHIMMER_COLOR.b))
	_shimmer_mat.set_shader_parameter("intensity", VisualPalette.RIVER_SHIMMER_ALPHA_DAY)
	_shimmer_mat.set_shader_parameter("flow_speed", VisualPalette.RIVER_SHIMMER_SPEED)
	mi.material = _shimmer_mat
	add_child(mi)


func _spawn_mesh(tex: Texture2D, verts: PackedVector2Array, uvs: PackedVector2Array, cols: PackedColorArray, opacity: float, tint: Color = Color.WHITE) -> void:
	var arr := []
	arr.resize(Mesh.ARRAY_MAX)
	arr[Mesh.ARRAY_VERTEX] = verts
	arr[Mesh.ARRAY_TEX_UV] = uvs
	arr[Mesh.ARRAY_COLOR] = cols
	var mesh := ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arr)

	var mi := MeshInstance2D.new()
	mi.mesh = mesh
	var mat := ShaderMaterial.new()
	mat.shader = MIRROR_SHADER
	mat.set_shader_parameter("albedo_tex", tex)
	mat.set_shader_parameter("tint_color", Vector3(tint.r, tint.g, tint.b))
	mat.set_shader_parameter("opacity", opacity)
	mi.material = mat
	add_child(mi)


class _StreamGroundLight:
	extends Node2D

	var trees: Array[Array] = []

	func _draw() -> void:
		var t := WorldCoords.TILE_W
		# Sunlit golden clearings across all 6 zones (cottage -> stream -> berry woods -> pine glade -> cave valley -> highland meadow)
		_draw_soft_ellipse(WorldCoords.grid_to_world(3.0, 3.76), t * 2.2, t * 1.0, 0.15, Color("#f0d69752"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(7.1, 3.70), t * 1.35, t * 0.83, -0.24, Color("#f8e4ad42"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(3.6, 1.86), t * 1.32, t * 0.15, -0.47, Color("#f8e5b15c"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(4.56, 2.94), t * 0.72, t * 0.16, -0.43, Color("#f9e7bc72"))
		# Berry woodland sunlit glade
		_draw_soft_ellipse(WorldCoords.grid_to_world(9.6, 3.55), t * 1.95, t * 1.05, 0.12, Color("#f2dc9e48"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(10.6, 2.1), t * 1.15, t * 0.22, -0.38, Color("#f8e6b44c"))
		# Pine forest cool-deep canopy shadows + slender sun shafts
		_draw_soft_ellipse(WorldCoords.grid_to_world(13.2, 1.3), t * 2.1, t * 1.15, 0.08, Color("#33442e38"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(13.8, 6.2), t * 2.3, t * 1.15, -0.06, Color("#33442e36"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(13.7, 3.6), t * 1.45, t * 0.55, -0.22, Color("#f5df9f44"))
		# Cave valley rocky shadow + mouth clearing
		_draw_soft_ellipse(WorldCoords.grid_to_world(16.6, 2.2), t * 1.8, t * 1.05, 0.10, Color("#3b443238"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(17.2, 4.1), t * 1.55, t * 0.78, -0.14, Color("#eed89c3c"))
		# Highland wildflower meadow golden sunlight bathe
		_draw_soft_ellipse(WorldCoords.grid_to_world(20.1, 3.4), t * 2.45, t * 1.45, 0.08, Color("#f6e3a854"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(20.8, 5.2), t * 1.85, t * 0.95, -0.18, Color("#f8e7b446"))
		_draw_soft_ellipse(WorldCoords.grid_to_world(19.6, 1.8), t * 1.4, t * 0.24, -0.40, Color("#faf0c848"))

		for row in trees:
			var key: String = String(row[0])
			var roots := WorldCoords.grid_to_world(float(row[1]), float(row[2]))
			var length := float(row[3]) * t * 2.4
			var shade := Color("#31493466") if key == "stream_old_grove" else Color("#3a4b3852")
			_draw_soft_ellipse(roots + Vector2(length * 0.35, length * 0.23), length, length * 0.42, 0.38, shade)
			if key != "sapling":
				_draw_soft_ellipse(roots + Vector2(length * 0.72, length * 0.46), length * 0.66, length * 0.26, 0.28, Color("#4a594728"))

		# Soft woodland canopy cast shadows for major eastern groves
		var east_canopies: Array[Array] = [
			[9.1, 0.4, 0.38], [10.4, 0.2, 0.36], [9.4, 6.4, 0.38], [10.8, 6.8, 0.40],
			[12.2, 0.7, 0.36], [13.5, 0.5, 0.37], [14.8, 0.6, 0.38], [12.6, 6.5, 0.37],
			[14.0, 6.4, 0.36], [15.4, 6.6, 0.35], [16.5, 0.6, 0.36], [17.9, 0.9, 0.35],
			[17.6, 6.8, 0.34], [19.8, 0.5, 0.36], [21.6, 0.9, 0.37], [22.2, 3.2, 0.36],
			[21.6, 6.6, 0.36], [19.8, 7.2, 0.35],
		]
		for row in east_canopies:
			var roots := WorldCoords.grid_to_world(float(row[0]), float(row[1]))
			var length := float(row[2]) * t * 2.35
			_draw_soft_ellipse(roots + Vector2(length * 0.35, length * 0.23), length, length * 0.42, 0.36, Color("#3a4b384a"))

	func _draw_soft_ellipse(center: Vector2, rx: float, ry: float, angle: float, col: Color) -> void:
		draw_set_transform(center, angle, Vector2(rx, ry))
		# Layered concentric soft watercolor ellipses
		for step_i in range(4):
			var frac := 1.0 - float(step_i) * 0.22
			var layer_col := Color(col.r, col.g, col.b, col.a * (0.28 if step_i == 0 else 0.32))
			draw_circle(Vector2.ZERO, frac, layer_col)
		draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)
