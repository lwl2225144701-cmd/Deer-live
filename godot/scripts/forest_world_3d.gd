class_name ForestWorld3D
extends Node3D

# True 3D Forward+ woodland world for DeerLive (林间小鹿).
# Loads all 14 .glb models and 5 1K PBR terrain textures at runtime via Model3DLibrary,
# sculpts the 6-zone 22x9 forest valley, and stays 100% synced with CoreClient & StorybookHUD.

signal cell_clicked(gx: int, gy: int)
signal cell_hovered(gx: int, gy: int)
signal zone_changed(zone_name: String)

const TILE_SIZE := 3.0
const WATER_LEVEL := -0.22
const TERRAIN_MARGIN := 18.0
const GRID_DEFAULT_W := 22
const GRID_DEFAULT_H := 9

const Model3DLibraryScript = preload("res://scripts/model_3d_library.gd")
const FawnActor3DScript = preload("res://scripts/fawn_actor_3d.gd")

var left_drag_pan_enabled: bool = true

var _lib: RefCounted
var _ui_font: Font

# World dimensions & snapshot state
var _world_w: int = GRID_DEFAULT_W
var _world_h: int = GRID_DEFAULT_H
var _is_expedition: bool = true
var _last_snapshot: Dictionary = {}
var _current_zone: String = "小屋草地"

# Environment & Lighting
var _world_env: WorldEnvironment
var _env_res: Environment
var _sky_mat: ProceduralSkyMaterial
var _sun_light: DirectionalLight3D
var _fill_light: DirectionalLight3D
var _terrain_mat: ShaderMaterial
var _water_mat: ShaderMaterial

# Target vs current atmosphere state
var _target_daylight: String = "day"
var _target_weather: String = "clear"
var _target_season: String = "spring"
var _cottage_lamp_on: bool = false
var _night_blend: float = 0.0
var _dusk_blend: float = 0.0
var _rain_blend: float = 0.0
var _snow_blend: float = 0.0
var _autumn_blend: float = 0.0

# Scene containers
var _static_props_root: Node3D
var _places_root: Node3D
var _critters_root: Node3D
var _offers_root: Node3D
var _fx_root: Node3D
var _overlay_root: Node3D

# Dynamic lights & emissive materials
var _lamp_lights: Array[OmniLight3D] = []
var _lamp_mats: Array[StandardMaterial3D] = []
var _cottage_lights: Array[OmniLight3D] = []
var _cottage_glow_mats: Array[StandardMaterial3D] = []
var _place_nodes: Dictionary = {}      # place_id -> Dictionary { node, kind, berry_meshes }
var _offer_nodes: Dictionary = {}      # key -> Node3D
var _pulse_rings: Array[Dictionary] = []
var _sway_nodes: Array[Dictionary] = []

# Wooden Footbridge Geometry (for accurate walkable deck & slope alignment)
var _bridge_pos: Vector3 = Vector3.ZERO
var _bridge_yaw: float = 0.0
var _bridge_scale: Vector3 = Vector3(1.18, 1.05, 1.62)
var _bridge_ready: bool = false

# Hero Fawn 3D Actor (dedicated FawnActor3D controller)
var _fawn: FawnActor3D
var _fawn_last_tick: int = -1
var _fawn_trail_points: Array[Vector3] = []

# Visitor 3D Lantern Presence & Active Goal Ring
var _visitor_node: Node3D
var _visitor_lantern_light: OmniLight3D
var _visitor_lantern_mat: StandardMaterial3D
var _visitor_ring_mat: StandardMaterial3D
var _visitor_present: bool = false
var _visitor_posture: String = "quiet"
var _visitor_call_accum: float = 0.0
var _goal_ring: MeshInstance3D

# Critters (ducklings, robins, squirrels)
var _critters: Array[Dictionary] = []
var _critter_rng: RandomNumberGenerator = RandomNumberGenerator.new()

# Weather, Golden Sun-Motes & Fireflies
var _rain_particles: GPUParticles3D
var _snow_particles: GPUParticles3D
var _pollen_particles: GPUParticles3D
var _fireflies: Array[Dictionary] = []

# Overlays (Grid, Vision, Trail, Selection, Hover)
var _show_grid: bool = false
var _show_vision: bool = false
var _show_trail: bool = true
var _show_hazards: bool = false
var _selected_cell: Vector2i = Vector2i(-1, -1)
var _hovered_cell: Vector2i = Vector2i(-1, -1)
var _grid_mesh: MeshInstance3D
var _selection_ring: MeshInstance3D
var _hover_ring: MeshInstance3D
var _vision_ring: MeshInstance3D
var _trail_mesh: MeshInstance3D

# 3D Orbit / Pan / Follow Camera
var _camera: Camera3D
var _cam_target: Vector3 = Vector3(10.0, 0.4, 12.0)
var _cam_yaw: float = 0.05
var _cam_pitch: float = -0.52 # ~-30 deg storybook 3/4 view
var _cam_dist: float = 18.0
var _cam_target_dist: float = 18.0
var _auto_follow: bool = true
var _is_left_dragging: bool = false
var _is_orbit_dragging: bool = false
var _drag_moved: bool = false
var _drag_start_pos: Vector2 = Vector2.ZERO
var _last_mouse_pos: Vector2 = Vector2.ZERO

var _time: float = 0.0


func setup(_art_registry: ArtRegistry, ui_font: Font) -> void:
	_ui_font = ui_font
	_lib = Model3DLibraryScript.new()
	_lib.setup()

	_static_props_root = Node3D.new()
	_static_props_root.name = "StaticProps"
	add_child(_static_props_root)

	_places_root = Node3D.new()
	_places_root.name = "DynamicPlaces"
	add_child(_places_root)

	_critters_root = Node3D.new()
	_critters_root.name = "Critters"
	add_child(_critters_root)

	_offers_root = Node3D.new()
	_offers_root.name = "VisitorOffers"
	add_child(_offers_root)

	_fx_root = Node3D.new()
	_fx_root.name = "FX"
	add_child(_fx_root)

	_overlay_root = Node3D.new()
	_overlay_root.name = "Overlays"
	add_child(_overlay_root)

	_setup_environment_and_lights()
	_setup_camera()
	_build_terrain_mesh()
	_build_water_mesh()
	_populate_static_woodland()
	_setup_fawn_actor()
	_spawn_critters()
	_setup_weather_and_fireflies()
	_setup_overlays()

	# Place default landmarks before first backend snapshot arrives
	_sync_places_from_list(_default_places())
	recenter_camera()


func _exit_tree() -> void:
	if _lib != null:
		_lib.dispose()


# ---------------------------------------------------------------------------
# Analytical 3D Woodland Terrain & Stream Heightfield
# ---------------------------------------------------------------------------

func grid_to_world_xz(gx: float, gy: float) -> Vector2:
	return Vector2((gx + 0.5) * TILE_SIZE, (gy + 0.5) * TILE_SIZE)


func grid_to_world_3d(gx: float, gy: float, y_offset: float = 0.0) -> Vector3:
	var xz := grid_to_world_xz(gx, gy)
	return Vector3(xz.x, sample_height(xz.x, xz.y) + y_offset, xz.y)


func world_xz_to_grid(wx: float, wz: float) -> Vector2i:
	var gx := int(floor(wx / TILE_SIZE))
	var gy := int(floor(wz / TILE_SIZE))
	if gx < 0 or gx >= _world_w or gy < 0 or gy >= _world_h:
		return Vector2i(-1, -1)
	return Vector2i(gx, gy)


func stream_center_x(wz: float) -> float:
	# Winds gently through gx ~ 4.8 (wx ~ 15.9)
	return 4.85 * TILE_SIZE + sin(wz * 0.145 + 0.4) * 2.15 + cos(wz * 0.072 - 0.3) * 0.95


func stream_half_width(wz: float) -> float:
	return 2.65 + 0.45 * sin(wz * 0.19 + 1.1)


func sample_height(wx: float, wz: float) -> float:
	var gx := wx / TILE_SIZE - 0.5
	var gy := wz / TILE_SIZE - 0.5

	# Gentle natural woodland base undulation
	var h := 0.38
	h += 0.24 * sin(wx * 0.095 + 0.3) * cos(wz * 0.115 - 0.2)
	h += 0.11 * sin(wx * 0.23 - wz * 0.19 + 1.2)

	# 1. Cottage meadow terrace (gx 0..3): calm, nearly level clearing
	var cottage_w := 1.0 - smoothstep(1.8, 3.6, gx)
	h = lerpf(h, 0.36 + 0.05 * sin(wz * 0.2), cottage_w * 0.72)

	# 2. Berry & Pine rising woodland hills (gx 7..15)
	var mid_rise := smoothstep(6.2, 13.8, gx) * 0.88
	h += mid_rise

	# 3. Cave valley rocky hillside (gx 15.5..18.8, especially northern ridge gy < 3.6)
	var cave_x := exp(-pow((gx - 17.2) / 2.2, 2.0))
	var cave_north := 1.0 - smoothstep(0.6, 3.8, gy)
	h += cave_x * cave_north * 2.35

	# 4. Highland flower plateau (gx 18.5..21.5)
	var highland := smoothstep(17.8, 20.2, gx) * 0.75
	h += highland

	# 5. Sunken stream channel carved cleanly through zone 2 (gx ~ 4.8)
	var scx := stream_center_x(wz)
	var hw := stream_half_width(wz)
	var dist_stream := absf(wx - scx)
	var carve := 1.0 - smoothstep(hw * 0.35, hw * 1.65, dist_stream)
	h = lerpf(h, -1.02 + 0.08 * sin(wz * 0.45), carve)

	# 6. Outer framing hills so horizon always looks surrounded by deep forest
	var max_wx := float(_world_w) * TILE_SIZE
	var max_wz := float(_world_h) * TILE_SIZE
	var edge_d := 0.0
	if wx < 0.0:
		edge_d = maxf(edge_d, -wx)
	elif wx > max_wx:
		edge_d = maxf(edge_d, wx - max_wx)
	if wz < 0.0:
		edge_d = maxf(edge_d, -wz)
	elif wz > max_wz:
		edge_d = maxf(edge_d, wz - max_wz)
	if edge_d > 0.0:
		# Don't block the stream channel at north/south edges
		var not_stream := smoothstep(hw * 0.9, hw * 2.1, dist_stream)
		h += smoothstep(0.0, 14.0, edge_d) * 3.4 * not_stream

	return h


func _sample_normal(wx: float, wz: float) -> Vector3:
	var eps := 0.35
	var hL := sample_height(wx - eps, wz)
	var hR := sample_height(wx + eps, wz)
	var hD := sample_height(wx, wz - eps)
	var hU := sample_height(wx, wz + eps)
	return Vector3(hL - hR, 2.0 * eps, hD - hU).normalized()


func _bridge_deck_sample(wx: float, wz: float) -> Dictionary:
	if not _bridge_ready:
		return {"on_bridge": false, "y": 0.0}
	var dx := wx - _bridge_pos.x
	var dz := wz - _bridge_pos.z
	var c := cos(_bridge_yaw)
	var s := sin(_bridge_yaw)
	# Inverse Y-rotation into footbridge local axes (local Z spans across the stream)
	var lx := dx * c - dz * s
	var lz := dx * s + dz * c
	var half_w := 1.42
	var half_len := 2.15 * _bridge_scale.z
	if absf(lx) > half_w or absf(lz) > half_len + 0.45:
		return {"on_bridge": false, "y": 0.0}
	var u := clampf(absf(lz) / maxf(half_len, 0.1), 0.0, 1.0)
	var arch_local_y := lerpf(0.74, 0.36, u * u) * _bridge_scale.y
	var deck_y := _bridge_pos.y + arch_local_y
	var edge_blend := 1.0 - smoothstep(half_len - 0.35, half_len + 0.45, absf(lz))
	var side_blend := 1.0 - smoothstep(half_w - 0.32, half_w, absf(lx))
	var terrain_y := sample_height(wx, wz)
	var w := edge_blend * side_blend
	return {"on_bridge": w > 0.18, "y": lerpf(terrain_y, maxf(terrain_y, deck_y), w)}


func sample_walk_height(wx: float, wz: float) -> float:
	var br := _bridge_deck_sample(wx, wz)
	if bool(br["on_bridge"]):
		return float(br["y"])
	# Gentle shallow-wading floor if crossing stream away from footbridge (never chest-deep underwater)
	return maxf(sample_height(wx, wz), WATER_LEVEL - 0.32)


func sample_walk_normal(wx: float, wz: float) -> Vector3:
	var eps := 0.32
	var hL := sample_walk_height(wx - eps, wz)
	var hR := sample_walk_height(wx + eps, wz)
	var hD := sample_walk_height(wx, wz - eps)
	var hU := sample_walk_height(wx, wz + eps)
	return Vector3(hL - hR, 2.0 * eps, hD - hU).normalized()


func grid_to_walk_3d(gx: float, gy: float) -> Vector3:
	var xz := grid_to_world_xz(gx, gy)
	return Vector3(xz.x, sample_walk_height(xz.x, xz.y), xz.y)


func is_in_water(wx: float, wz: float) -> bool:
	var br := _bridge_deck_sample(wx, wz)
	if bool(br["on_bridge"]):
		return false
	return sample_height(wx, wz) < (WATER_LEVEL - 0.05)


func distance_to_stream_edge(wx: float, wz: float) -> float:
	return maxf(0.0, absf(wx - stream_center_x(wz)) - stream_half_width(wz))


func _sample_biome_splat(wx: float, wz: float) -> Color:
	var gx := wx / TILE_SIZE - 0.5
	var scx := stream_center_x(wz)
	var hw := stream_half_width(wz)
	var dist_stream := absf(wx - scx)

	# r = meadow grass, g = forest floor, b = pine needles, a = riverbed pebbles
	var w_pebble := 1.0 - smoothstep(hw * 0.55, hw * 1.48, dist_stream)
	var w_pine := smoothstep(10.8, 12.6, gx) * (1.0 - smoothstep(15.6, 17.6, gx))
	var w_forest := smoothstep(6.0, 8.0, gx) * (1.0 - smoothstep(17.5, 19.6, gx))
	w_forest = maxf(w_forest - w_pine * 0.72, 0.0)
	var w_meadow := clampf(1.0 - w_pebble - w_pine - w_forest, 0.0, 1.0)

	# Keep highland flower meadow lush and grassy
	var highland := smoothstep(18.0, 19.8, gx)
	w_meadow = maxf(w_meadow, highland * 0.88)

	var total := maxf(w_meadow + w_forest + w_pine + w_pebble, 0.001)
	return Color(w_meadow / total, w_forest / total, w_pine / total, w_pebble / total)


# ---------------------------------------------------------------------------
# Environment, Sky, Volumetric Fog & Lighting
# ---------------------------------------------------------------------------

func _setup_environment_and_lights() -> void:
	_sky_mat = ProceduralSkyMaterial.new()
	_sky_mat.sky_top_color = Color(0.32, 0.58, 0.88)
	_sky_mat.sky_horizon_color = Color(0.76, 0.86, 0.92)
	_sky_mat.ground_bottom_color = Color(0.18, 0.24, 0.16)
	_sky_mat.ground_horizon_color = Color(0.55, 0.65, 0.54)
	_sky_mat.sun_angle_max = 28.0
	_sky_mat.sun_curve = 0.08

	var sky := Sky.new()
	sky.sky_material = _sky_mat

	_env_res = Environment.new()
	_env_res.background_mode = Environment.BG_SKY
	_env_res.sky = sky
	_env_res.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	_env_res.ambient_light_sky_contribution = 0.78
	_env_res.ambient_light_energy = 0.65
	_env_res.tonemap_mode = Environment.TONE_MAPPER_ACES
	_env_res.tonemap_exposure = 1.05
	_env_res.ssao_enabled = true
	_env_res.ssao_radius = 1.25
	_env_res.ssao_intensity = 1.45
	_env_res.glow_enabled = true
	_env_res.glow_intensity = 0.52
	_env_res.glow_bloom = 0.22
	_env_res.glow_hdr_threshold = 1.05
	_env_res.volumetric_fog_enabled = true
	_env_res.volumetric_fog_density = 0.008
	_env_res.volumetric_fog_albedo = Color(0.88, 0.92, 0.86)
	_env_res.volumetric_fog_length = 95.0
	_env_res.fog_enabled = true
	_env_res.fog_density = 0.0032
	_env_res.fog_light_color = Color(0.84, 0.90, 0.86)

	_world_env = WorldEnvironment.new()
	_world_env.name = "WorldEnvironment"
	_world_env.environment = _env_res
	add_child(_world_env)

	_sun_light = DirectionalLight3D.new()
	_sun_light.name = "SunLight"
	_sun_light.light_color = Color(1.0, 0.95, 0.86)
	_sun_light.light_energy = 1.65
	_sun_light.shadow_enabled = true
	_sun_light.shadow_bias = 0.035
	_sun_light.shadow_normal_bias = 1.15
	_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
	_sun_light.directional_shadow_blend_splits = true
	_sun_light.directional_shadow_max_distance = 115.0
	_sun_light.rotation_degrees = Vector3(-42.0, -35.0, 0.0)
	add_child(_sun_light)

	_fill_light = DirectionalLight3D.new()
	_fill_light.name = "SkyFillLight"
	_fill_light.light_color = Color(0.68, 0.82, 0.96)
	_fill_light.light_energy = 0.28
	_fill_light.shadow_enabled = false
	_fill_light.rotation_degrees = Vector3(-55.0, 145.0, 0.0)
	add_child(_fill_light)


func _setup_camera() -> void:
	_camera = Camera3D.new()
	_camera.name = "ForestCamera3D"
	_camera.fov = 42.0
	_camera.near = 0.15
	_camera.far = 220.0
	add_child(_camera)
	_camera.make_current()


# ---------------------------------------------------------------------------
# Sculpted Terrain & Flowing Stream Mesh Builders
# ---------------------------------------------------------------------------

func _build_terrain_mesh() -> void:
	var min_x := -TERRAIN_MARGIN
	var max_x := float(_world_w) * TILE_SIZE + TERRAIN_MARGIN
	var min_z := -TERRAIN_MARGIN
	var max_z := float(_world_h) * TILE_SIZE + TERRAIN_MARGIN

	var seg_x := 124
	var seg_z := 74
	var dx := (max_x - min_x) / float(seg_x)
	var dz := (max_z - min_z) / float(seg_z)

	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)

	for iz in range(seg_z + 1):
		var wz := min_z + float(iz) * dz
		for ix in range(seg_x + 1):
			var wx := min_x + float(ix) * dx
			var wy := sample_height(wx, wz)
			st.set_normal(_sample_normal(wx, wz))
			st.set_color(_sample_biome_splat(wx, wz))
			st.set_uv(Vector2(wx * 0.2, wz * 0.2))
			st.add_vertex(Vector3(wx, wy, wz))

	var stride := seg_x + 1
	for iz in range(seg_z):
		for ix in range(seg_x):
			var i0 := iz * stride + ix
			var i1 := i0 + 1
			var i2 := i0 + stride
			var i3 := i2 + 1
			st.add_index(i0)
			st.add_index(i1)
			st.add_index(i2)
			st.add_index(i1)
			st.add_index(i3)
			st.add_index(i2)

	var mesh := st.commit()
	var terrain_mi := MeshInstance3D.new()
	terrain_mi.name = "WoodlandTerrain"
	terrain_mi.mesh = mesh
	terrain_mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	_terrain_mat = ShaderMaterial.new()
	_terrain_mat.shader = load("res://shaders/terrain_3d.gdshader")
	_terrain_mat.set_shader_parameter("tex_meadow", _lib.load_terrain_texture("terrain_meadow_grass"))
	_terrain_mat.set_shader_parameter("tex_forest", _lib.load_terrain_texture("terrain_forest_floor"))
	_terrain_mat.set_shader_parameter("tex_pine",   _lib.load_terrain_texture("terrain_pine_needles"))
	_terrain_mat.set_shader_parameter("tex_pebble", _lib.load_terrain_texture("terrain_riverbed_pebbles"))
	_terrain_mat.set_shader_parameter("tex_rock",   _lib.load_terrain_texture("terrain_mossy_rock"))
	_terrain_mat.set_shader_parameter("water_level", WATER_LEVEL)
	terrain_mi.material_override = _terrain_mat
	add_child(terrain_mi)


func _build_water_mesh() -> void:
	var min_z := -TERRAIN_MARGIN
	var max_z := float(_world_h) * TILE_SIZE + TERRAIN_MARGIN
	var seg_z := 84
	var seg_x := 10
	var dz := (max_z - min_z) / float(seg_z)

	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)

	for iz in range(seg_z + 1):
		var wz := min_z + float(iz) * dz
		var scx := stream_center_x(wz)
		var hw := stream_half_width(wz) * 1.38
		var v_coord := float(iz) / float(seg_z)
		for ix in range(seg_x + 1):
			var u_coord := float(ix) / float(seg_x)
			var wx := scx + (u_coord * 2.0 - 1.0) * hw
			st.set_normal(Vector3.UP)
			st.set_uv(Vector2(u_coord, v_coord * 14.0))
			st.add_vertex(Vector3(wx, WATER_LEVEL, wz))

	var stride := seg_x + 1
	for iz in range(seg_z):
		for ix in range(seg_x):
			var i0 := iz * stride + ix
			var i1 := i0 + 1
			var i2 := i0 + stride
			var i3 := i2 + 1
			st.add_index(i0)
			st.add_index(i1)
			st.add_index(i2)
			st.add_index(i1)
			st.add_index(i3)
			st.add_index(i2)

	var water_mi := MeshInstance3D.new()
	water_mi.name = "ForestStream"
	water_mi.mesh = st.commit()
	water_mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	_water_mat = ShaderMaterial.new()
	_water_mat.shader = load("res://shaders/water_3d.gdshader")
	water_mi.material_override = _water_mat
	add_child(water_mi)


# ---------------------------------------------------------------------------
# Static Woodland Dressing (All Environment .glb Models)
# ---------------------------------------------------------------------------

func _place_model(model_name: String, parent: Node3D, wx: float, wz: float, yaw_deg: float, scale_factor: float = 1.0, sink: float = 0.10) -> Node3D:
	var inst: Node3D = _lib.instantiate(model_name)
	if inst == null:
		return null
	var wy := sample_height(wx, wz) - sink
	inst.position = Vector3(wx, wy, wz)
	inst.rotation_degrees = Vector3(0.0, yaw_deg, 0.0)
	inst.scale = Vector3.ONE * scale_factor
	parent.add_child(inst)
	return inst


func _register_sway(node: Node3D, amp: float, freq: float, phase: float) -> void:
	if node == null:
		return
	_sway_nodes.append({
		"node": node,
		"base_rot": node.rotation,
		"amp": amp,
		"freq": freq,
		"phase": phase,
	})


func _update_foliage_sway() -> void:
	var wind_boost := 1.0 + _rain_blend * 1.15 + _snow_blend * 0.35
	var gust := 0.85 + 0.30 * sin(_time * 0.42)
	for i in range(_sway_nodes.size() - 1, -1, -1):
		var sw: Dictionary = _sway_nodes[i]
		var raw_n: Variant = sw["node"]
		if not is_instance_valid(raw_n):
			_sway_nodes.remove_at(i)
			continue
		var n: Node3D = raw_n as Node3D
		var base_rot: Vector3 = sw["base_rot"]
		var amp: float = float(sw["amp"]) * wind_boost * gust
		var freq: float = float(sw["freq"])
		var ph: float = float(sw["phase"])
		var sx := sin(_time * freq + ph) * amp + sin(_time * freq * 1.7 + ph * 1.3) * amp * 0.35
		var sz := cos(_time * freq * 0.85 + ph * 0.7) * amp * 0.82
		n.rotation = Vector3(base_rot.x + sx, base_rot.y, base_rot.z + sz)


func _populate_static_woodland() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 20260412

	# 1. Wooden Footbridge spanning ACROSS the stream near gy = 4.2 (local Z aligned perpendicular to stream)
	var bridge_z := (4.2 + 0.5) * TILE_SIZE
	var bridge_x := stream_center_x(bridge_z)
	var dx_stream := stream_center_x(bridge_z + 1.0) - stream_center_x(bridge_z - 1.0)
	var stream_angle := atan2(dx_stream, 2.0)
	_bridge_pos = Vector3(bridge_x, WATER_LEVEL + 0.16, bridge_z)
	_bridge_yaw = PI * 0.5 - stream_angle
	_bridge_scale = Vector3(1.18, 1.05, 1.62)
	_bridge_ready = true
	var bridge: Node3D = _lib.instantiate("footbridge_3d")
	if bridge != null:
		bridge.position = _bridge_pos
		bridge.rotation = Vector3(0.0, _bridge_yaw, 0.0)
		bridge.scale = _bridge_scale
		_static_props_root.add_child(bridge)

	# 2. Lantern Posts along cottage path, stream bridge, and pine trailhead
	var lantern_spots: Array[Vector3] = [
		Vector3(3.1, 3.0, 20.0),
		Vector3(6.1, 4.3, -15.0),
		Vector3(11.6, 4.6, 12.0),
	]
	for sp in lantern_spots:
		var xz := grid_to_world_xz(sp.x, sp.y)
		var lamp := _place_model("lantern_post_3d", _static_props_root, xz.x, xz.y, sp.z, 1.0, 0.08)
		if lamp != null:
			for m in Model3DLibraryScript.find_materials_matching(lamp, "flame"):
				_lamp_mats.append(m)
			for m in Model3DLibraryScript.find_materials_matching(lamp, "glass"):
				_lamp_mats.append(m)
			var light := OmniLight3D.new()
			light.position = Vector3(0.0, 2.15, 0.0)
			light.light_color = Color(1.0, 0.74, 0.36)
			light.light_energy = 0.0
			light.omni_range = 10.5
			light.omni_attenuation = 1.6
			lamp.add_child(light)
			_lamp_lights.append(light)

	# 3. Weeping Willows overhanging the stream banks
	var willow_coords: Array[Vector2] = [
		Vector2(3.8, 0.8), Vector2(6.0, 1.5),
		Vector2(3.9, 6.9), Vector2(6.1, 7.6),
		Vector2(3.7, -1.5), Vector2(6.2, 9.8),
	]
	for wc in willow_coords:
		var xz := grid_to_world_xz(wc.x, wc.y)
		var willow := _place_model("willow_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.88, 1.16), 0.14)
		_register_sway(willow, 0.022, rng.randf_range(0.85, 1.15), rng.randf_range(0.0, TAU))

	# 4. Mature Oaks across cottage clearing perimeter, berry woods, and highland edge
	var oak_coords: Array[Vector2] = [
		Vector2(-0.8, 0.4), Vector2(0.4, 7.8), Vector2(2.6, 8.2),
		Vector2(7.4, 0.6), Vector2(9.2, 1.2), Vector2(10.8, 0.5),
		Vector2(7.6, 7.4), Vector2(9.8, 7.9), Vector2(11.3, 6.8),
		Vector2(19.6, 0.8), Vector2(21.4, 1.8), Vector2(20.8, 7.8),
	]
	for oc in oak_coords:
		var xz := grid_to_world_xz(oc.x, oc.y)
		var oak := _place_model("oak_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.86, 1.22), 0.15)
		_register_sway(oak, 0.013, rng.randf_range(0.70, 0.95), rng.randf_range(0.0, TAU))

	# 5. Scots Pines in the conifer ridge (gx 12..16) and distant northern/southern backdrop
	var pine_coords: Array[Vector2] = [
		Vector2(12.2, 0.7), Vector2(13.6, 1.3), Vector2(14.9, 0.6),
		Vector2(12.8, 6.9), Vector2(14.3, 7.7), Vector2(15.5, 6.6),
		Vector2(13.9, 3.2), Vector2(15.2, 2.0), Vector2(16.2, 0.4),
		Vector2(18.4, 0.6), Vector2(18.6, 7.8),
	]
	for pc in pine_coords:
		var xz := grid_to_world_xz(pc.x, pc.y)
		var pine := _place_model("pine_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.90, 1.25), 0.15)
		_register_sway(pine, 0.010, rng.randf_range(0.65, 0.90), rng.randf_range(0.0, TAU))

	# Perimeter framing ring (outer treeline beyond playable 22x9 grid)
	for i in range(38):
		var side := i % 4
		var gx := 0.0
		var gy := 0.0
		if side == 0: # North backdrop
			gx = rng.randf_range(-2.5, 24.5)
			gy = rng.randf_range(-3.5, -1.1)
		elif side == 1: # South framing (sparse so camera stays unobstructed)
			gx = rng.randf_range(-2.0, 24.0)
			gy = rng.randf_range(9.8, 12.2)
		elif side == 2: # West backdrop
			gx = rng.randf_range(-4.0, -1.3)
			gy = rng.randf_range(-1.5, 10.0)
		else: # East backdrop
			gx = rng.randf_range(22.6, 25.5)
			gy = rng.randf_range(-1.5, 10.0)
		var xz := grid_to_world_xz(gx, gy)
		if absf(xz.x - stream_center_x(xz.y)) < stream_half_width(xz.y) + 1.8:
			continue
		var tree_type := "pine_tree_3d" if (gx > 11.0 or rng.randf() < 0.48) else "oak_tree_3d"
		_place_model(tree_type, _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.92, 1.35), 0.18)

	# 6. Mossy Tree Stumps
	var stump_coords: Array[Vector2] = [
		Vector2(2.4, 5.6), Vector2(8.3, 4.9), Vector2(13.2, 5.1),
		Vector2(16.1, 5.8), Vector2(19.4, 4.2),
	]
	for sc in stump_coords:
		var xz := grid_to_world_xz(sc.x, sc.y)
		_place_model("moss_stump_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.85, 1.15), 0.10)

	# 7. Wildflower & Fern Clusters (lush along cottage edge, stream banks, and highland flower meadow)
	for i in range(44):
		var gx := rng.randf_range(0.2, 21.4)
		var gy := rng.randf_range(0.3, 8.4)
		# Bias extra wildflowers into highland flower plateau (gx 18.8..21.4)
		if i >= 28:
			gx = rng.randf_range(18.6, 21.4)
			gy = rng.randf_range(1.2, 7.6)
		var xz := grid_to_world_xz(gx, gy)
		if absf(xz.x - stream_center_x(xz.y)) < stream_half_width(xz.y) + 0.5:
			continue
		var flower := _place_model("wildflower_fern_cluster_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.75, 1.35), 0.06)
		_register_sway(flower, 0.032, rng.randf_range(1.25, 1.75), rng.randf_range(0.0, TAU))


# ---------------------------------------------------------------------------
# Dynamic Places (Cottage, Cave Arch, Berry Bushes synced to Backend Snapshot)
# ---------------------------------------------------------------------------

func _default_places() -> Array:
	return [
		{"id": "cottage", "kind": "cottage", "x": 1, "y": 2},
		{"id": "berry-1", "kind": "food", "x": 8, "y": 3, "food": 4},
		{"id": "berry-2", "kind": "food", "x": 10, "y": 5, "food": 4},
		{"id": "cave", "kind": "shelter", "x": 17, "y": 2},
	]


func _classify_place_kind(p: Dictionary) -> String:
	var explicit_kind := String(p.get("kind", "")).to_lower()
	if not explicit_kind.is_empty():
		return explicit_kind
	var pname := String(p.get("name", ""))
	if pname.ends_with("小屋") or pname.ends_with("木屋") or pname.ends_with("住所"):
		return "cottage"
	if pname.contains("洞口"):
		return "shelter"
	if pname.contains("林入口") or pname.ends_with("溪流") or pname.ends_with("浅滩") or pname.contains("塘") or pname.contains("池"):
		return ""
	if pname.contains("岩石") or pname.contains("石块") or pname.contains("苔岩"):
		return "stump"
	if pname.contains("树"):
		return "tree"
	return "food"


func _sync_places_from_list(places: Array, tick_num: int = 0) -> void:
	var seen: Dictionary = {}
	for raw in places:
		if not (raw is Dictionary):
			continue
		var p: Dictionary = raw
		var kind := _classify_place_kind(p)
		if kind.is_empty():
			continue
		var gx := float(p.get("x", 0))
		var gy := float(p.get("y", 0))
		var pid := "%s_%d_%d" % [kind, int(gx), int(gy)]
		var food_stock := int(p.get("food", p.get("stock", 3)))
		var cycle: Variant = p.get("foodCycle", null)
		if typeof(cycle) == TYPE_DICTIONARY:
			var period := maxi(1, int(cycle.get("period", 1)))
			var open_ticks := int(cycle.get("open", period))
			var phase := int(cycle.get("phase", 0))
			if ((tick_num + phase) % period) >= open_ticks:
				food_stock = 0
		seen[pid] = true

		if not _place_nodes.has(pid):
			var entry := _spawn_place_node(kind, gx, gy)
			if not entry.is_empty():
				_place_nodes[pid] = entry

		if _place_nodes.has(pid):
			var info: Dictionary = _place_nodes[pid]
			if info.get("kind", "") == "food":
				var has_berries := food_stock > 0
				for bm in info.get("berry_meshes", []):
					if is_instance_valid(bm):
						(bm as MeshInstance3D).visible = has_berries

	# Clean up removed places
	for pid in _place_nodes.keys():
		if not seen.has(pid):
			var info: Dictionary = _place_nodes[pid]
			var n: Node3D = info.get("node", null)
			if is_instance_valid(n):
				n.queue_free()
			_place_nodes.erase(pid)


func _spawn_place_node(kind: String, gx: float, gy: float) -> Dictionary:
	var xz := grid_to_world_xz(gx, gy)
	if kind == "cottage" or kind == "home":
		var cottage := _place_model("cottage_3d", _places_root, xz.x - 1.2, xz.y - 0.8, 18.0, 1.05, 0.12)
		if cottage == null:
			return {}
		for m in Model3DLibraryScript.find_materials_matching(cottage, "window"):
			_cottage_glow_mats.append(m)
		for m in Model3DLibraryScript.find_materials_matching(cottage, "flame"):
			_cottage_glow_mats.append(m)
		var porch_light := OmniLight3D.new()
		porch_light.position = Vector3(0.4, 1.9, 1.8)
		porch_light.light_color = Color(1.0, 0.72, 0.34)
		porch_light.light_energy = 0.0
		porch_light.omni_range = 14.0
		porch_light.omni_attenuation = 1.45
		cottage.add_child(porch_light)
		_cottage_lights.append(porch_light)
		return {"node": cottage, "kind": "cottage"}

	if kind == "shelter" or kind == "cave":
		var cave := _place_model("cave_arch_3d", _places_root, xz.x, xz.y, -12.0, 1.15, 0.18)
		if cave == null:
			return {}
		return {"node": cave, "kind": "shelter"}

	if kind == "tree":
		var oak := _place_model("oak_tree_3d", _places_root, xz.x, xz.y, fmod(gx * 47.0 + gy * 29.0, 360.0), 0.96, 0.14)
		if oak == null:
			return {}
		_register_sway(oak, 0.013, 0.82, fmod(gx * 1.7 + gy * 2.3, TAU))
		return {"node": oak, "kind": "tree"}

	if kind == "stump":
		var stump := _place_model("moss_stump_3d", _places_root, xz.x, xz.y, fmod(gx * 37.0 + gy * 19.0, 360.0), 0.95, 0.10)
		if stump == null:
			return {}
		return {"node": stump, "kind": "stump"}

	if kind == "food" or kind == "berry":
		var bush := _place_model("berry_bush_3d", _places_root, xz.x, xz.y, fmod(gx * 57.0 + gy * 31.0, 360.0), 1.15, 0.08)
		if bush == null:
			return {}
		_register_sway(bush, 0.020, 1.18, fmod(gx * 2.1 + gy * 1.4, TAU))
		var berry_meshes: Array = Model3DLibraryScript.find_meshes_matching_material(bush, "berry")
		return {"node": bush, "kind": "food", "berry_meshes": berry_meshes}

	return {}


# ---------------------------------------------------------------------------
# Hero Fawn 3D Actor (Delegated to FawnActor3D)
# ---------------------------------------------------------------------------

func _setup_fawn_actor() -> void:
	_fawn = FawnActor3DScript.new()
	add_child(_fawn)
	_fawn.setup(_lib, _ui_font, self, _fx_root)
	_fawn.trail_point_added.connect(_on_fawn_trail_point)


func _on_fawn_trail_point(pos: Vector3) -> void:
	_fawn_trail_points.append(pos)
	if _fawn_trail_points.size() > 72:
		_fawn_trail_points.pop_front()
	_rebuild_trail_mesh()


func preview_action(pose: String) -> void:
	if _fawn != null:
		_fawn.preview_action(pose)


# ---------------------------------------------------------------------------
# Woodland Critters (Organic Ducklings, Robins, Squirrels)
# ---------------------------------------------------------------------------

func _spawn_critters() -> void:
	_critter_rng.seed = 7731

	# 2 Ducklings paddling organically along the stream with subtle wake rings
	for i in range(2):
		var duck: Node3D = _lib.instantiate("duckling_3d")
		if duck != null:
			duck.scale = Vector3.ONE * 1.35
			_critters_root.add_child(duck)
			var start_z := 7.5 + float(i) * 9.5
			var start_x := stream_center_x(start_z) + (-0.55 if i == 0 else 0.65)
			duck.position = Vector3(start_x, WATER_LEVEL - 0.03, start_z)
			_critters.append({
				"node": duck,
				"type": "duckling",
				"phase": float(i) * 2.4,
				"base_z": start_z,
				"offset_x": -0.55 if i == 0 else 0.65,
				"wake_t": float(i) * 0.45,
			})

	# 3 Robins hopping, pausing, and pecking around cottage meadow, berry woods, and highland flowers
	var robin_homes: Array[Vector2] = [Vector2(2.8, 3.6), Vector2(9.0, 3.8), Vector2(20.1, 4.5)]
	for i in range(robin_homes.size()):
		var robin: Node3D = _lib.instantiate("robin_3d")
		if robin != null:
			robin.scale = Vector3.ONE * 1.45
			_critters_root.add_child(robin)
			var xz := grid_to_world_xz(robin_homes[i].x, robin_homes[i].y)
			robin.position = Vector3(xz.x, sample_height(xz.x, xz.y), xz.y)
			_critters.append({
				"node": robin,
				"type": "robin",
				"phase": float(i) * 1.9,
				"home": xz,
				"pos": xz,
				"target": xz + Vector2(1.1, 0.5),
				"radius": 2.6,
				"state": "pause",
				"timer": _critter_rng.randf_range(0.6, 1.8),
				"hop_phase": 0.0,
				"look_yaw": _critter_rng.randf_range(0.0, TAU),
			})

	# 2 Squirrels darting and pausing upright near pine ridge and mossy stumps
	var sq_homes: Array[Vector2] = [Vector2(13.0, 4.8), Vector2(8.2, 5.2)]
	for i in range(sq_homes.size()):
		var sq: Node3D = _lib.instantiate("squirrel_3d")
		if sq != null:
			sq.scale = Vector3.ONE * 1.30
			_critters_root.add_child(sq)
			var xz := grid_to_world_xz(sq_homes[i].x, sq_homes[i].y)
			sq.position = Vector3(xz.x, sample_height(xz.x, xz.y), xz.y)
			_critters.append({
				"node": sq,
				"type": "squirrel",
				"phase": float(i) * 3.1,
				"home": xz,
				"pos": xz,
				"target": xz + Vector2(-1.2, 0.8),
				"radius": 3.0,
				"state": "freeze",
				"timer": _critter_rng.randf_range(0.9, 2.2),
				"hop_phase": 0.0,
				"look_yaw": _critter_rng.randf_range(0.0, TAU),
			})


func _pick_critter_target(home: Vector2, radius: float) -> Vector2:
	for _try in range(6):
		var ang := _critter_rng.randf_range(0.0, TAU)
		var dist := _critter_rng.randf_range(0.65, radius)
		var cand := home + Vector2(cos(ang), sin(ang)) * dist
		if absf(cand.x - stream_center_x(cand.y)) > stream_half_width(cand.y) + 0.7:
			return cand
	return home


func _update_critters(delta: float) -> void:
	for c in _critters:
		var node: Node3D = c["node"]
		if not is_instance_valid(node):
			continue
		var ctype: String = String(c["type"])
		var phase: float = float(c["phase"])
		var t := _time + phase

		if ctype == "duckling":
			var wz: float = float(c["base_z"]) + sin(t * 0.28) * 4.2 + sin(t * 0.62) * 0.6
			var wx: float = stream_center_x(wz) + float(c["offset_x"]) + cos(t * 0.58) * 0.52
			var bob := sin(t * 4.2) * 0.024
			var next_pos := Vector3(wx, WATER_LEVEL - 0.03 + bob, wz)
			var dir := next_pos - node.position
			if Vector2(dir.x, dir.z).length_squared() > 0.00008:
				node.rotation.y = lerp_angle(node.rotation.y, atan2(dir.x, dir.z), clampf(delta * 4.8, 0.0, 1.0))
			node.rotation.z = sin(t * 4.2) * 0.08
			node.position = next_pos

			# Gentle trailing water wake ring
			var wt: float = float(c["wake_t"]) + delta
			if wt >= 0.92:
				wt = 0.0
				var wake := _make_ring_mesh(0.16, 0.23, Color(0.88, 0.96, 0.98, 0.42))
				wake.position = Vector3(wx, WATER_LEVEL + 0.02, wz)
				_fx_root.add_child(wake)
				_pulse_rings.append({"node": wake, "age": 0.0, "max_age": 1.15, "expand": 2.1, "base_alpha": 0.42})
			c["wake_t"] = wt
			continue

		var state: String = String(c["state"])
		var timer: float = float(c["timer"]) - delta
		var pos: Vector2 = c["pos"]
		var target: Vector2 = c["target"]
		var home: Vector2 = c["home"]
		var radius: float = float(c["radius"])
		var hop_y := 0.0
		var pitch_x := 0.0

		if ctype == "robin":
			if state == "hop":
				var to_t := target - pos
				var dist := to_t.length()
				if dist < 0.14 or timer <= 0.0:
					c["state"] = "peck" if _critter_rng.randf() < 0.58 else "pause"
					c["timer"] = _critter_rng.randf_range(0.85, 1.85)
					c["look_yaw"] = node.rotation.y
				else:
					var dir2 := to_t / dist
					var hop_p: float = float(c["hop_phase"]) + delta * 9.5
					c["hop_phase"] = hop_p
					var hop_wave := maxf(0.0, sin(hop_p))
					hop_y = hop_wave * 0.16
					var step := minf(dist, delta * (1.25 + hop_wave * 1.15))
					pos += dir2 * step
					c["pos"] = pos
					node.rotation.y = lerp_angle(node.rotation.y, atan2(dir2.x, dir2.y), clampf(delta * 10.0, 0.0, 1.0))
					pitch_x = -0.10 + hop_wave * 0.16
			elif state == "peck":
				var peck_wave := maxf(0.0, sin(t * 11.5))
				pitch_x = peck_wave * 0.56
				if timer <= 0.0:
					c["state"] = "pause"
					c["timer"] = _critter_rng.randf_range(0.55, 1.35)
					c["look_yaw"] = node.rotation.y + _critter_rng.randf_range(-1.1, 1.1)
			else:
				# pause: crisp little head-turn snaps
				var look_y: float = float(c["look_yaw"])
				node.rotation.y = lerp_angle(node.rotation.y, look_y, clampf(delta * 8.5, 0.0, 1.0))
				if timer <= 0.0:
					c["state"] = "hop"
					c["target"] = _pick_critter_target(home, radius)
					c["timer"] = _critter_rng.randf_range(1.4, 2.8)
					c["hop_phase"] = 0.0
			c["timer"] = timer
		else:
			# Squirrel: brisk bounding scurry <-> upright alert freeze
			if state == "scurry":
				var to_t := target - pos
				var dist := to_t.length()
				if dist < 0.18 or timer <= 0.0:
					c["state"] = "freeze"
					c["timer"] = _critter_rng.randf_range(1.1, 2.5)
					c["look_yaw"] = node.rotation.y + _critter_rng.randf_range(-0.9, 0.9)
				else:
					var dir2 := to_t / dist
					var bound_p: float = float(c["hop_phase"]) + delta * 13.0
					c["hop_phase"] = bound_p
					var bound := maxf(0.0, sin(bound_p))
					hop_y = bound * 0.11
					var step := minf(dist, delta * 2.55)
					pos += dir2 * step
					c["pos"] = pos
					node.rotation.y = lerp_angle(node.rotation.y, atan2(dir2.x, dir2.y), clampf(delta * 11.0, 0.0, 1.0))
					pitch_x = sin(bound_p) * 0.22
			else:
				# freeze: upright vigilant twitching look
				pitch_x = -0.18 + sin(t * 5.2) * 0.04
				var look_y: float = float(c["look_yaw"])
				node.rotation.y = lerp_angle(node.rotation.y, look_y, clampf(delta * 7.0, 0.0, 1.0))
				if timer <= 0.0:
					c["state"] = "scurry"
					c["target"] = _pick_critter_target(home, radius)
					c["timer"] = _critter_rng.randf_range(1.0, 2.2)
					c["hop_phase"] = 0.0
			c["timer"] = timer

		node.rotation.x = lerpf(node.rotation.x, pitch_x, clampf(delta * 14.0, 0.0, 1.0))
		node.position = Vector3(pos.x, sample_height(pos.x, pos.y) + hop_y, pos.y)


# ---------------------------------------------------------------------------
# 3D Weather (Rain / Snow) & Dusk/Night Fireflies
# ---------------------------------------------------------------------------

func _setup_weather_and_fireflies() -> void:
	# Rain GPUParticles3D
	_rain_particles = GPUParticles3D.new()
	_rain_particles.name = "Rain3D"
	_rain_particles.amount = 750
	_rain_particles.lifetime = 1.15
	_rain_particles.emitting = false
	_rain_particles.visibility_aabb = AABB(Vector3(-30, -15, -30), Vector3(60, 35, 60))

	var rain_pm := ParticleProcessMaterial.new()
	rain_pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_BOX
	rain_pm.emission_box_extents = Vector3(24.0, 2.0, 24.0)
	rain_pm.direction = Vector3(-0.12, -1.0, 0.05)
	rain_pm.spread = 3.0
	rain_pm.initial_velocity_min = 16.0
	rain_pm.initial_velocity_max = 22.0
	rain_pm.gravity = Vector3(0.0, -9.8, 0.0)
	_rain_particles.process_material = rain_pm

	var rain_mesh := QuadMesh.new()
	rain_mesh.size = Vector2(0.025, 0.65)
	var rain_mat := StandardMaterial3D.new()
	rain_mat.albedo_color = Color(0.76, 0.86, 0.96, 0.42)
	rain_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	rain_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	rain_mat.billboard_mode = BaseMaterial3D.BILLBOARD_FIXED_Y
	rain_mesh.material = rain_mat
	_rain_particles.draw_pass_1 = rain_mesh
	_fx_root.add_child(_rain_particles)

	# Snow GPUParticles3D
	_snow_particles = GPUParticles3D.new()
	_snow_particles.name = "Snow3D"
	_snow_particles.amount = 650
	_snow_particles.lifetime = 4.5
	_snow_particles.emitting = false
	_snow_particles.visibility_aabb = AABB(Vector3(-30, -15, -30), Vector3(60, 35, 60))

	var snow_pm := ParticleProcessMaterial.new()
	snow_pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_BOX
	snow_pm.emission_box_extents = Vector3(24.0, 2.0, 24.0)
	snow_pm.direction = Vector3(0.18, -1.0, 0.08)
	snow_pm.spread = 18.0
	snow_pm.initial_velocity_min = 1.6
	snow_pm.initial_velocity_max = 2.8
	snow_pm.gravity = Vector3(0.0, -0.45, 0.0)
	_snow_particles.process_material = snow_pm

	var snow_mesh := SphereMesh.new()
	snow_mesh.radius = 0.045
	snow_mesh.height = 0.09
	snow_mesh.radial_segments = 6
	snow_mesh.rings = 4
	var snow_mat := StandardMaterial3D.new()
	snow_mat.albedo_color = Color(0.96, 0.98, 1.0, 0.82)
	snow_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	snow_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	snow_mesh.material = snow_mat
	_snow_particles.draw_pass_1 = snow_mesh
	_fx_root.add_child(_snow_particles)

	# Daytime / Dusk Golden Sunlit Pollen Motes (GPUParticles3D)
	_pollen_particles = GPUParticles3D.new()
	_pollen_particles.name = "PollenMotes3D"
	_pollen_particles.amount = 120
	_pollen_particles.lifetime = 5.5
	_pollen_particles.emitting = true
	_pollen_particles.visibility_aabb = AABB(Vector3(-26, -6, -26), Vector3(52, 16, 52))

	var pol_pm := ParticleProcessMaterial.new()
	pol_pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_BOX
	pol_pm.emission_box_extents = Vector3(18.0, 3.2, 16.0)
	pol_pm.direction = Vector3(0.45, 0.16, 0.20)
	pol_pm.spread = 35.0
	pol_pm.initial_velocity_min = 0.25
	pol_pm.initial_velocity_max = 0.65
	pol_pm.gravity = Vector3(0.0, 0.02, 0.0)
	_pollen_particles.process_material = pol_pm

	var pol_mesh := SphereMesh.new()
	pol_mesh.radius = 0.030
	pol_mesh.height = 0.060
	pol_mesh.radial_segments = 5
	pol_mesh.rings = 3
	var pol_mat := StandardMaterial3D.new()
	pol_mat.albedo_color = Color(1.0, 0.94, 0.68, 0.72)
	pol_mat.emission_enabled = true
	pol_mat.emission = Color(1.0, 0.90, 0.52)
	pol_mat.emission_energy_multiplier = 2.0
	pol_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	pol_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	pol_mesh.material = pol_mat
	_pollen_particles.draw_pass_1 = pol_mesh
	_fx_root.add_child(_pollen_particles)

	# 20 Warm Glowing Fireflies for Dusk/Night
	var ff_mesh := SphereMesh.new()
	ff_mesh.radius = 0.055
	ff_mesh.height = 0.11
	ff_mesh.radial_segments = 6
	ff_mesh.rings = 4
	var ff_mat := StandardMaterial3D.new()
	ff_mat.albedo_color = Color(1.0, 0.92, 0.45)
	ff_mat.emission_enabled = true
	ff_mat.emission = Color(1.0, 0.86, 0.35)
	ff_mat.emission_energy_multiplier = 4.5
	ff_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	ff_mesh.material = ff_mat

	var rng := RandomNumberGenerator.new()
	rng.seed = 9091
	for i in range(20):
		var mi := MeshInstance3D.new()
		mi.mesh = ff_mesh
		mi.visible = false
		_fx_root.add_child(mi)
		var wx := rng.randf_range(4.0, float(_world_w - 2) * TILE_SIZE)
		var wz := rng.randf_range(3.0, float(_world_h - 1) * TILE_SIZE)
		_fireflies.append({
			"node": mi,
			"base": Vector3(wx, sample_height(wx, wz) + rng.randf_range(0.6, 2.0), wz),
			"phase": rng.randf_range(0.0, TAU),
		})


func _update_atmosphere(delta: float) -> void:
	var k := clampf(delta * 2.2, 0.0, 1.0)
	_night_blend = lerpf(_night_blend, 1.0 if _target_daylight == "night" else 0.0, k)
	_dusk_blend  = lerpf(_dusk_blend,  1.0 if _target_daylight == "dusk" else 0.0, k)
	_rain_blend  = lerpf(_rain_blend,  1.0 if _target_weather == "rain" else 0.0, k)
	_snow_blend  = lerpf(_snow_blend,  1.0 if (_target_weather == "snow" or _target_season == "winter") else 0.0, k)
	_autumn_blend = lerpf(_autumn_blend, 1.0 if _target_season == "autumn" else 0.0, k)

	# Sky & Fog colors
	var day_top := Color(0.30, 0.56, 0.88)
	var day_hor := Color(0.76, 0.86, 0.92)
	var dusk_top := Color(0.24, 0.22, 0.44)
	var dusk_hor := Color(0.92, 0.54, 0.34)
	var night_top := Color(0.03, 0.06, 0.14)
	var night_hor := Color(0.08, 0.14, 0.24)

	var sky_top := day_top.lerp(dusk_top, _dusk_blend).lerp(night_top, _night_blend)
	var sky_hor := day_hor.lerp(dusk_hor, _dusk_blend).lerp(night_hor, _night_blend)
	if _rain_blend > 0.01:
		sky_top = sky_top.lerp(Color(0.32, 0.38, 0.44), _rain_blend * 0.65)
		sky_hor = sky_hor.lerp(Color(0.52, 0.58, 0.62), _rain_blend * 0.65)

	_sky_mat.sky_top_color = sky_top
	_sky_mat.sky_horizon_color = sky_hor
	_sky_mat.ground_horizon_color = sky_hor.lerp(Color(0.18, 0.24, 0.16), 0.35)

	# Sun / Moon directional light
	var sun_col := Color(1.0, 0.95, 0.86).lerp(Color(1.0, 0.62, 0.34), _dusk_blend).lerp(Color(0.52, 0.66, 0.92), _night_blend)
	var sun_energy := lerpf(1.65, 0.95, _dusk_blend)
	sun_energy = lerpf(sun_energy, 0.28, _night_blend)
	sun_energy *= (1.0 - _rain_blend * 0.42)
	_sun_light.light_color = sun_col
	_sun_light.light_energy = sun_energy
	var sun_pitch := lerpf(-44.0, -18.0, _dusk_blend)
	sun_pitch = lerpf(sun_pitch, -34.0, _night_blend)
	_sun_light.rotation_degrees = Vector3(sun_pitch, lerpf(-35.0, -68.0, _dusk_blend), 0.0)

	_env_res.ambient_light_energy = lerpf(0.68, 0.34, _night_blend)
	_env_res.volumetric_fog_albedo = sky_hor
	_env_res.volumetric_fog_density = lerpf(0.007, 0.014, maxf(_rain_blend, _dusk_blend * 0.6))
	_env_res.fog_light_color = sky_hor

	# Shader uniforms
	if _terrain_mat != null:
		_terrain_mat.set_shader_parameter("season_autumn", _autumn_blend)
		_terrain_mat.set_shader_parameter("snow_amount", _snow_blend)
		_terrain_mat.set_shader_parameter("wetness", _rain_blend)
	if _water_mat != null:
		_water_mat.set_shader_parameter("dusk_factor", _dusk_blend)
		_water_mat.set_shader_parameter("night_factor", _night_blend)

	# Dynamic cottage & lantern night glow
	var flicker := 0.92 + 0.08 * sin(_time * 8.3) * cos(_time * 5.1)
	var lamp_power := maxf(_night_blend, _dusk_blend * 0.72)
	var cottage_power := 1.0 if _cottage_lamp_on else lamp_power

	for l in _lamp_lights:
		if is_instance_valid(l):
			l.light_energy = lamp_power * 3.4 * flicker
	for m in _lamp_mats:
		if m != null:
			m.emission_enabled = lamp_power > 0.05
			m.emission = Color(1.0, 0.76, 0.32)
			m.emission_energy_multiplier = lamp_power * 4.2 * flicker

	for cl in _cottage_lights:
		if is_instance_valid(cl):
			cl.light_energy = cottage_power * 4.5 * flicker
	for cm in _cottage_glow_mats:
		if cm != null:
			cm.emission_enabled = cottage_power > 0.05
			cm.emission = Color(1.0, 0.74, 0.30)
			cm.emission_energy_multiplier = cottage_power * 3.8 * flicker

	# Weather & sunlit pollen emitters follow camera target
	_rain_particles.position = Vector3(_cam_target.x, _cam_target.y + 15.0, _cam_target.z)
	_snow_particles.position = Vector3(_cam_target.x, _cam_target.y + 15.0, _cam_target.z)
	_rain_particles.emitting = (_target_weather == "rain")
	_snow_particles.emitting = (_target_weather == "snow")
	if _pollen_particles != null:
		_pollen_particles.position = Vector3(_cam_target.x, _cam_target.y + 2.4, _cam_target.z)
		_pollen_particles.emitting = (_target_weather == "clear" and _night_blend < 0.45)

	# Fireflies glow at dusk & night
	var ff_visible := (lamp_power > 0.25 and _target_weather != "rain")
	for ff in _fireflies:
		var mi: MeshInstance3D = ff["node"]
		if not is_instance_valid(mi):
			continue
		mi.visible = ff_visible
		if ff_visible:
			var base: Vector3 = ff["base"]
			var ph: float = ff["phase"]
			mi.position = base + Vector3(sin(_time * 0.9 + ph) * 1.1, sin(_time * 1.7 + ph * 2.0) * 0.35, cos(_time * 0.8 + ph) * 1.1)
			var pulse := 0.55 + 0.45 * sin(_time * 3.2 + ph * 3.0)
			mi.scale = Vector3.ONE * pulse


# ---------------------------------------------------------------------------
# 3D Overlays, Visitor Offerings & Pulse Rings
# ---------------------------------------------------------------------------

func _make_ring_mesh(inner_r: float, outer_r: float, col: Color) -> MeshInstance3D:
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	var segs := 32
	for i in range(segs):
		var a0 := float(i) / float(segs) * TAU
		var a1 := float(i + 1) / float(segs) * TAU
		var p0 := Vector3(cos(a0) * inner_r, 0.0, sin(a0) * inner_r)
		var p1 := Vector3(cos(a0) * outer_r, 0.0, sin(a0) * outer_r)
		var p2 := Vector3(cos(a1) * outer_r, 0.0, sin(a1) * outer_r)
		var p3 := Vector3(cos(a1) * inner_r, 0.0, sin(a1) * inner_r)
		st.add_vertex(p0); st.add_vertex(p1); st.add_vertex(p2)
		st.add_vertex(p0); st.add_vertex(p2); st.add_vertex(p3)
	var mi := MeshInstance3D.new()
	mi.mesh = st.commit()
	var mat := StandardMaterial3D.new()
	mat.albedo_color = col
	mat.emission_enabled = true
	mat.emission = col
	mat.emission_energy_multiplier = 1.4
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mi.material_override = mat
	mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	return mi


func _setup_overlays() -> void:
	_selection_ring = _make_ring_mesh(1.05, 1.28, Color(0.98, 0.84, 0.42, 0.88))
	_selection_ring.visible = false
	_overlay_root.add_child(_selection_ring)

	_hover_ring = _make_ring_mesh(1.12, 1.24, Color(0.96, 0.94, 0.84, 0.45))
	_hover_ring.visible = false
	_overlay_root.add_child(_hover_ring)

	_vision_ring = _make_ring_mesh(8.6, 8.9, Color(0.55, 0.88, 0.72, 0.35))
	_vision_ring.visible = false
	_overlay_root.add_child(_vision_ring)

	_build_visitor_presence()

	_goal_ring = _make_ring_mesh(0.82, 1.02, Color(1.0, 0.92, 0.56, 0.72))
	_goal_ring.visible = false
	_overlay_root.add_child(_goal_ring)

	_trail_mesh = MeshInstance3D.new()
	_trail_mesh.name = "FawnTrail3D"
	var tmat := StandardMaterial3D.new()
	tmat.albedo_color = Color(0.95, 0.86, 0.56, 0.55)
	tmat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	tmat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	_trail_mesh.material_override = tmat
	_trail_mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_overlay_root.add_child(_trail_mesh)

	_build_grid_overlay()


func _build_grid_overlay() -> void:
	var im := ImmediateMesh.new()
	im.surface_begin(Mesh.PRIMITIVE_LINES)
	for gx in range(_world_w + 1):
		var wx := float(gx) * TILE_SIZE
		for gy in range(_world_h):
			var z0 := float(gy) * TILE_SIZE
			var z1 := float(gy + 1) * TILE_SIZE
			im.surface_add_vertex(Vector3(wx, sample_height(wx, z0) + 0.06, z0))
			im.surface_add_vertex(Vector3(wx, sample_height(wx, z1) + 0.06, z1))
	for gy in range(_world_h + 1):
		var wz := float(gy) * TILE_SIZE
		for gx in range(_world_w):
			var x0 := float(gx) * TILE_SIZE
			var x1 := float(gx + 1) * TILE_SIZE
			im.surface_add_vertex(Vector3(x0, sample_height(x0, wz) + 0.06, wz))
			im.surface_add_vertex(Vector3(x1, sample_height(x1, wz) + 0.06, wz))
	im.surface_end()

	_grid_mesh = MeshInstance3D.new()
	_grid_mesh.mesh = im
	var gmat := StandardMaterial3D.new()
	gmat.albedo_color = Color(0.96, 0.94, 0.84, 0.24)
	gmat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	gmat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	_grid_mesh.material_override = gmat
	_grid_mesh.visible = _show_grid
	_grid_mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_overlay_root.add_child(_grid_mesh)


func _rebuild_trail_mesh() -> void:
	if _trail_mesh == null or _fawn_trail_points.size() < 2:
		return
	var im := ImmediateMesh.new()
	im.surface_begin(Mesh.PRIMITIVE_LINE_STRIP)
	for p in _fawn_trail_points:
		im.surface_add_vertex(p)
	im.surface_end()
	_trail_mesh.mesh = im
	_trail_mesh.visible = _show_trail


func set_overlays(grid_on: bool, vision_on: bool, trail_on: bool, hazards_on: bool) -> void:
	_show_grid = grid_on
	_show_vision = vision_on
	_show_trail = trail_on
	_show_hazards = hazards_on
	if _grid_mesh != null:
		_grid_mesh.visible = _show_grid
	if _vision_ring != null:
		_vision_ring.visible = _show_vision
	if _trail_mesh != null:
		_trail_mesh.visible = _show_trail


func set_selected_cell(cell: Vector2i) -> void:
	_selected_cell = cell
	if _selection_ring == null:
		return
	if cell.x < 0 or cell.y < 0:
		_selection_ring.visible = false
	else:
		_selection_ring.visible = true
		_selection_ring.position = grid_to_world_3d(float(cell.x), float(cell.y), 0.12)


func _build_visitor_presence() -> void:
	_visitor_node = Node3D.new()
	_visitor_node.name = "VisitorPresence3D"
	_visitor_node.visible = false
	_overlay_root.add_child(_visitor_node)

	# Ground halo ring
	var ring := _make_ring_mesh(0.56, 0.78, Color(0.68, 0.90, 0.78, 0.78))
	ring.position = Vector3(0.0, 0.04, 0.0)
	_visitor_ring_mat = ring.material_override as StandardMaterial3D
	_visitor_node.add_child(ring)

	# Crafted rustic wood-and-glass hand lantern
	var wood_mat := StandardMaterial3D.new()
	wood_mat.albedo_color = Color(0.36, 0.25, 0.16)
	wood_mat.roughness = 0.85

	var base_mesh := CylinderMesh.new()
	base_mesh.top_radius = 0.20
	base_mesh.bottom_radius = 0.24
	base_mesh.height = 0.10
	base_mesh.material = wood_mat
	var base_mi := MeshInstance3D.new()
	base_mi.mesh = base_mesh
	base_mi.position = Vector3(0.0, 0.08, 0.0)
	_visitor_node.add_child(base_mi)

	var core_mesh := CylinderMesh.new()
	core_mesh.top_radius = 0.14
	core_mesh.bottom_radius = 0.15
	core_mesh.height = 0.34
	_visitor_lantern_mat = StandardMaterial3D.new()
	_visitor_lantern_mat.albedo_color = Color(1.0, 0.88, 0.58)
	_visitor_lantern_mat.emission_enabled = true
	_visitor_lantern_mat.emission = Color(1.0, 0.78, 0.36)
	_visitor_lantern_mat.emission_energy_multiplier = 2.6
	_visitor_lantern_mat.roughness = 0.22
	core_mesh.material = _visitor_lantern_mat
	var core_mi := MeshInstance3D.new()
	core_mi.mesh = core_mesh
	core_mi.position = Vector3(0.0, 0.30, 0.0)
	_visitor_node.add_child(core_mi)

	var cap_mesh := CylinderMesh.new()
	cap_mesh.top_radius = 0.04
	cap_mesh.bottom_radius = 0.25
	cap_mesh.height = 0.14
	cap_mesh.material = wood_mat
	var cap_mi := MeshInstance3D.new()
	cap_mi.mesh = cap_mesh
	cap_mi.position = Vector3(0.0, 0.54, 0.0)
	_visitor_node.add_child(cap_mi)

	_visitor_lantern_light = OmniLight3D.new()
	_visitor_lantern_light.position = Vector3(0.0, 0.42, 0.0)
	_visitor_lantern_light.light_color = Color(1.0, 0.78, 0.40)
	_visitor_lantern_light.light_energy = 1.6
	_visitor_lantern_light.omni_range = 7.5
	_visitor_lantern_light.omni_attenuation = 1.65
	_visitor_node.add_child(_visitor_lantern_light)


func _update_visitor_presence(delta: float) -> void:
	if _visitor_node == null or not _visitor_present:
		return
	var flicker := 0.90 + 0.10 * sin(_time * 7.4) * cos(_time * 4.6)
	var night_boost := lerpf(1.0, 2.35, maxf(_night_blend, _dusk_blend * 0.65))
	var is_calling := (_visitor_posture == "call")
	if _visitor_lantern_light != null:
		_visitor_lantern_light.light_energy = (1.8 if is_calling else 1.2) * night_boost * flicker
	if _visitor_lantern_mat != null:
		_visitor_lantern_mat.emission_energy_multiplier = (3.4 if is_calling else 2.2) * (0.85 + 0.15 * sin(_time * 3.8))
	if _visitor_ring_mat != null:
		var col := Color(1.0, 0.84, 0.42, 0.85) if is_calling else Color(0.66, 0.90, 0.78, 0.72)
		_visitor_ring_mat.albedo_color = col
		_visitor_ring_mat.emission = col
	if is_calling:
		_visitor_call_accum += delta
		if _visitor_call_accum >= 1.35:
			_visitor_call_accum = 0.0
			var wave := _make_ring_mesh(0.55, 0.70, Color(1.0, 0.86, 0.46, 0.72))
			wave.position = _visitor_node.position + Vector3(0.0, 0.12, 0.0)
			_fx_root.add_child(wave)
			_pulse_rings.append({"node": wave, "age": 0.0, "max_age": 1.45, "expand": 4.2, "base_alpha": 0.68})
	else:
		_visitor_call_accum = 0.0


func pulse_visitor_spot(gx: int, gy: int, kind: String) -> void:
	var col := Color(0.95, 0.45, 0.38, 0.9)
	if kind == "quiet":
		col = Color(0.62, 0.88, 0.78, 0.9)
	elif kind == "call":
		col = Color(0.98, 0.84, 0.44, 0.9)
	var ring := _make_ring_mesh(0.45, 0.65, col)
	var spot_pos := grid_to_walk_3d(float(gx), float(gy))
	ring.position = spot_pos + Vector3(0.0, 0.14, 0.0)
	_fx_root.add_child(ring)
	_pulse_rings.append({"node": ring, "age": 0.0, "max_age": 1.15, "expand": 2.8, "base_alpha": 0.85})
	if _fawn != null:
		_fawn.notify_visitor_stimulus(spot_pos, kind)


func _sync_visitor_offers(offers: Array) -> void:
	var seen: Dictionary = {}
	for raw in offers:
		if not (raw is Dictionary):
			continue
		var o: Dictionary = raw
		var gx: int = int(o.get("x", 0))
		var gy: int = int(o.get("y", 0))
		var key := "%d_%d" % [gx, gy]
		seen[key] = true
		if not _offer_nodes.has(key):
			var holder := Node3D.new()
			holder.position = grid_to_walk_3d(float(gx), float(gy)) + Vector3(0.0, 0.06, 0.0)

			# Fresh woodland green leaf bed beneath the berries
			var leaf_mesh := CylinderMesh.new()
			leaf_mesh.top_radius = 0.36
			leaf_mesh.bottom_radius = 0.34
			leaf_mesh.height = 0.03
			var leaf_mat := StandardMaterial3D.new()
			leaf_mat.albedo_color = Color(0.28, 0.44, 0.21)
			leaf_mat.roughness = 0.72
			leaf_mesh.material = leaf_mat
			var leaf1 := MeshInstance3D.new()
			leaf1.mesh = leaf_mesh
			leaf1.scale = Vector3(1.25, 1.0, 0.78)
			leaf1.rotation_degrees = Vector3(0.0, 22.0, 0.0)
			holder.add_child(leaf1)
			var leaf2 := MeshInstance3D.new()
			leaf2.mesh = leaf_mesh
			leaf2.scale = Vector3(1.15, 1.0, 0.72)
			leaf2.position = Vector3(0.06, 0.015, -0.04)
			leaf2.rotation_degrees = Vector3(0.0, -48.0, 0.0)
			holder.add_child(leaf2)

			# Glossy warm crimson berries nestled on the leaf bed
			var berry_mesh := SphereMesh.new()
			berry_mesh.radius = 0.15
			berry_mesh.height = 0.28
			var bmat := StandardMaterial3D.new()
			bmat.albedo_color = Color(0.88, 0.20, 0.22)
			bmat.emission_enabled = true
			bmat.emission = Color(0.92, 0.32, 0.24)
			bmat.emission_energy_multiplier = 0.72
			bmat.roughness = 0.26
			berry_mesh.material = bmat
			var offsets: Array[Vector3] = [
				Vector3(0.0, 0.14, -0.04),
				Vector3(0.19, 0.11, 0.10),
				Vector3(-0.16, 0.11, 0.13),
			]
			for off in offsets:
				var mi := MeshInstance3D.new()
				mi.mesh = berry_mesh
				mi.position = off
				holder.add_child(mi)

			_offers_root.add_child(holder)
			_offer_nodes[key] = holder

	for key in _offer_nodes.keys():
		if not seen.has(key):
			var n: Node3D = _offer_nodes[key]
			if is_instance_valid(n):
				n.queue_free()
			_offer_nodes.erase(key)


# ---------------------------------------------------------------------------
# Backend Snapshot Sync (CoreClient -> ForestWorld3D)
# ---------------------------------------------------------------------------

func apply_snapshot(snapshot: Dictionary) -> void:
	_last_snapshot = snapshot
	var world_data: Dictionary = snapshot.get("world", {})
	if world_data.is_empty():
		return
	var w: int = int(world_data.get("width", _world_w))
	var h: int = int(world_data.get("height", _world_h))
	if w > 0 and h > 0:
		_world_w = w
		_world_h = h
		_is_expedition = (_world_w >= 14)

	var tick_num: int = int(world_data.get("tick", 0))
	var is_reset := (_fawn_last_tick < 0 or tick_num < _fawn_last_tick)
	_fawn_last_tick = tick_num

	if _fawn != null:
		_fawn.apply_snapshot(snapshot)
	if is_reset:
		_fawn_trail_points.clear()
		if _trail_mesh != null:
			_trail_mesh.mesh = null
		recenter_camera()

	# Sync places (cottage, berry bushes, cave) using backend Chinese names & foodCycle
	var places: Array = world_data.get("places", [])
	if not places.is_empty():
		_sync_places_from_list(places, tick_num)

	# Sync visitor presence (3D hand lantern) & leaf-bed berry offers
	var vis: Dictionary = snapshot.get("visitorView", {})
	_sync_visitor_offers(vis.get("offers", []))
	_visitor_present = bool(vis.get("present", false)) and vis.get("x") != null and vis.get("y") != null
	var raw_posture: Variant = vis.get("posture", null)
	_visitor_posture = str(raw_posture).to_lower() if raw_posture != null else "quiet"
	if _visitor_node != null:
		if _visitor_present:
			var vx: float = float(vis["x"])
			var vy: float = float(vis["y"])
			_visitor_node.visible = true
			_visitor_node.position = grid_to_walk_3d(vx, vy)
		else:
			_visitor_node.visible = false

	# Sync active foraging goal ring
	if _goal_ring != null:
		var goal: Variant = snapshot.get("learning", {}).get("goal", null)
		if typeof(goal) == TYPE_DICTIONARY and goal.has("x") and goal.has("y"):
			_goal_ring.visible = true
			_goal_ring.position = grid_to_walk_3d(float(goal["x"]), float(goal["y"])) + Vector3(0.0, 0.12, 0.0)
		else:
			_goal_ring.visible = false

	# Sync environment
	var env: Dictionary = snapshot.get("environmentView", {})
	if not env.is_empty():
		_target_daylight = String(env.get("daylight", "day"))
		_target_weather = String(env.get("weather", "clear"))
		_target_season = String(env.get("season", "spring"))
		_cottage_lamp_on = bool(env.get("cottageLampOn", false))


# ---------------------------------------------------------------------------
# 3D Camera Controls & Terrain Raycast Clicking
# ---------------------------------------------------------------------------

func recenter_camera() -> void:
	_auto_follow = true
	var p := _fawn.get_world_pos() + Vector3(0.0, 0.55, 0.0) if _fawn != null else grid_to_walk_3d(2.0, 4.0)
	_cam_target = p
	_cam_target_dist = 17.5


func focus_cell(gx: float, gy: float) -> void:
	_auto_follow = false
	_cam_target = grid_to_walk_3d(gx, gy) + Vector3(0.0, 0.4, 0.0)
	_cam_target_dist = clampf(_cam_target_dist, 12.0, 24.0)


func _update_camera(delta: float) -> void:
	# Keyboard WASD / Arrows panning
	var move := Vector2.ZERO
	if Input.is_key_pressed(KEY_W) or Input.is_key_pressed(KEY_UP):
		move.y -= 1.0
	if Input.is_key_pressed(KEY_S) or Input.is_key_pressed(KEY_DOWN):
		move.y += 1.0
	if Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT):
		move.x -= 1.0
	if Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT):
		move.x += 1.0

	if move.length_squared() > 0.01:
		_auto_follow = false
		move = move.normalized()
		var forward := Vector3(-sin(_cam_yaw), 0.0, -cos(_cam_yaw))
		var right := Vector3(cos(_cam_yaw), 0.0, -sin(_cam_yaw))
		var speed := _cam_dist * 0.95 * delta
		_cam_target += (right * move.x - forward * move.y) * speed

	if _auto_follow and _fawn != null:
		var desired := _fawn.get_world_pos() + Vector3(0.0, 0.65, 0.0)
		_cam_target = _cam_target.lerp(desired, clampf(delta * 3.8, 0.0, 1.0))

	# Clamp camera target inside the playable forest bounds
	_cam_target.x = clampf(_cam_target.x, -2.0, float(_world_w) * TILE_SIZE + 2.0)
	_cam_target.z = clampf(_cam_target.z, -2.0, float(_world_h) * TILE_SIZE + 2.0)
	_cam_target.y = lerpf(_cam_target.y, maxf(sample_height(_cam_target.x, _cam_target.z) + 0.45, 0.1), clampf(delta * 6.0, 0.0, 1.0))

	_cam_dist = lerpf(_cam_dist, _cam_target_dist, clampf(delta * 8.0, 0.0, 1.0))

	var offset := Vector3(
		sin(_cam_yaw) * cos(_cam_pitch),
		-sin(_cam_pitch),
		cos(_cam_yaw) * cos(_cam_pitch)
	) * _cam_dist

	_camera.look_at_from_position(_cam_target + offset, _cam_target, Vector3.UP)

	# Emit zone_changed when camera focus enters a new zone
	var focus_gx := _cam_target.x / TILE_SIZE - 0.5
	var zname := WorldCoords.zone_name_for_x(focus_gx, _is_expedition)
	if zname != _current_zone:
		_current_zone = zname
		zone_changed.emit(zname)


func _raycast_terrain(screen_pos: Vector2) -> Dictionary:
	if _camera == null:
		return {"hit": false}
	var origin := _camera.project_ray_origin(screen_pos)
	var dir := _camera.project_ray_normal(screen_pos)
	if dir.y >= -0.02:
		return {"hit": false}

	# March ray along t until it dips below analytical terrain heightfield, then refine by binary search
	var t_prev := 0.5
	var prev_diff := (origin.y + dir.y * t_prev) - sample_height(origin.x + dir.x * t_prev, origin.z + dir.z * t_prev)
	for i in range(1, 95):
		var t := float(i) * 1.4
		var p := origin + dir * t
		var diff := p.y - sample_height(p.x, p.z)
		if diff <= 0.0 and prev_diff >= 0.0:
			var lo := t_prev
			var hi := t
			for _b in range(8):
				var mid := (lo + hi) * 0.5
				var pm := origin + dir * mid
				if pm.y - sample_height(pm.x, pm.z) > 0.0:
					lo = mid
				else:
					hi = mid
			var hit_pos := origin + dir * ((lo + hi) * 0.5)
			return {"hit": true, "pos": hit_pos}
		t_prev = t
		prev_diff = diff
	return {"hit": false}


func _unhandled_input(event: InputEvent) -> void:
	if not visible:
		return

	if event is InputEventPanGesture:
		var pan := event as InputEventPanGesture
		_auto_follow = false
		var forward := Vector3(-sin(_cam_yaw), 0.0, -cos(_cam_yaw))
		var right := Vector3(cos(_cam_yaw), 0.0, -sin(_cam_yaw))
		var pan_scale := _cam_dist * 0.042
		_cam_target += right * (pan.delta.x * pan_scale) - forward * (pan.delta.y * pan_scale)
		return
	if event is InputEventMagnifyGesture:
		var mag := event as InputEventMagnifyGesture
		if mag.factor > 0.0:
			_cam_target_dist = clampf(_cam_target_dist / mag.factor, 7.0, 42.0)
		return

	if event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_cam_target_dist = clampf(_cam_target_dist - 1.8, 7.0, 42.0)
			return
		elif mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_cam_target_dist = clampf(_cam_target_dist + 1.8, 7.0, 42.0)
			return
		elif mb.button_index == MOUSE_BUTTON_RIGHT or mb.button_index == MOUSE_BUTTON_MIDDLE:
			_is_orbit_dragging = mb.pressed
			_last_mouse_pos = mb.position
			return
		elif mb.button_index == MOUSE_BUTTON_LEFT:
			if mb.pressed:
				_is_left_dragging = true
				_drag_moved = false
				_drag_start_pos = mb.position
				_last_mouse_pos = mb.position
			else:
				_is_left_dragging = false
				if not _drag_moved:
					var hit := _raycast_terrain(mb.position)
					if hit.get("hit", false):
						var pos: Vector3 = hit["pos"]
						var cell := world_xz_to_grid(pos.x, pos.z)
						if cell.x >= 0 and cell.y >= 0:
							cell_clicked.emit(cell.x, cell.y)
			return

	elif event is InputEventMouseMotion:
		var mm := event as InputEventMouseMotion
		var delta_m := mm.position - _last_mouse_pos
		_last_mouse_pos = mm.position

		if _is_orbit_dragging:
			_cam_yaw -= delta_m.x * 0.0065
			_cam_pitch = clampf(_cam_pitch - delta_m.y * 0.0055, -1.25, -0.22)
			return

		if _is_left_dragging:
			if mm.position.distance_to(_drag_start_pos) > 6.0:
				_drag_moved = true
			if _drag_moved and left_drag_pan_enabled:
				_auto_follow = false
				var forward := Vector3(-sin(_cam_yaw), 0.0, -cos(_cam_yaw))
				var right := Vector3(cos(_cam_yaw), 0.0, -sin(_cam_yaw))
				var pan_scale := _cam_dist * 0.0018
				_cam_target -= right * (delta_m.x * pan_scale)
				_cam_target += forward * (delta_m.y * pan_scale)
			return

		# Hover highlight on terrain
		var hit := _raycast_terrain(mm.position)
		if hit.get("hit", false):
			var pos: Vector3 = hit["pos"]
			var cell := world_xz_to_grid(pos.x, pos.z)
			if cell != _hovered_cell:
				_hovered_cell = cell
				if cell.x >= 0 and cell.y >= 0:
					_hover_ring.visible = true
					_hover_ring.position = grid_to_world_3d(float(cell.x), float(cell.y), 0.10)
					cell_hovered.emit(cell.x, cell.y)
				else:
					_hover_ring.visible = false


# ---------------------------------------------------------------------------
# Frame Loop
# ---------------------------------------------------------------------------

func _process(delta: float) -> void:
	if not visible:
		return
	_time += delta
	_update_foliage_sway()
	_update_critters(delta)
	_update_visitor_presence(delta)
	_update_atmosphere(delta)
	_update_camera(delta)

	if _vision_ring != null and _vision_ring.visible and _fawn != null:
		_vision_ring.position = _fawn.get_world_pos() + Vector3(0.0, 0.14, 0.0)

	# Animate visitor pulse rings & duckling water wakes
	for i in range(_pulse_rings.size() - 1, -1, -1):
		var pr: Dictionary = _pulse_rings[i]
		pr["age"] = float(pr["age"]) + delta
		var ratio := float(pr["age"]) / float(pr["max_age"])
		var raw_ring: Variant = pr["node"]
		if not is_instance_valid(raw_ring):
			_pulse_rings.remove_at(i)
			continue
		var ring: MeshInstance3D = raw_ring as MeshInstance3D
		if ratio >= 1.0:
			ring.queue_free()
			_pulse_rings.remove_at(i)
		else:
			var expand: float = float(pr.get("expand", 2.8))
			var base_a: float = float(pr.get("base_alpha", 0.85))
			ring.scale = Vector3.ONE * (1.0 + ratio * expand)
			var mat := ring.material_override as StandardMaterial3D
			if mat != null:
				mat.albedo_color.a = (1.0 - ratio) * base_a
