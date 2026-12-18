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
const TERRAIN_MARGIN := 85.0
const GRID_DEFAULT_W := 22
const GRID_DEFAULT_H := 9

const Model3DLibraryScript = preload("res://scripts/model_3d_library.gd")
const WoodlandHydrology = preload("res://scripts/woodland_hydrology.gd")
const WoodlandTraces = preload("res://scripts/woodland_traces.gd")
const MeadowButterfly = preload("res://scripts/meadow_butterfly.gd")
const FawnActor3DScript = preload("res://scripts/fawn_actor_3d.gd")
const WoodlandAudio3DScript = preload("res://scripts/woodland_audio_3d.gd")

var left_drag_pan_enabled: bool = true:
	set(value):
		left_drag_pan_enabled = value
		_update_cell_rings()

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
var _grass_mat: ShaderMaterial
# Bounded histories shared by all patches. Each entry stores x, z, age and strength.
const CONTACT_LIMIT := 12
const CONTACT_LIFETIME := 1.15
var _hoofprints := PackedVector4Array()
var _splashes := PackedVector4Array()
var _pending_pick := ""
var _pick_timeout := 0.0
var _grove_mist: ShaderMaterial
var _river_mist: FogMaterial

# Target vs current atmosphere state
var _target_daylight: String = "day"
var _target_weather: String = "clear"
var _target_season: String = "spring"
var _cottage_lamp_on: bool = false
var _lamps_lit: bool = true
var _night_blend: float = 0.0
var _dusk_blend: float = 0.0
var _water_cycle := WoodlandHydrology.new()
var _traces := WoodlandTraces.new()
var _trace_cell := Vector2i(-1, -1)
var _trace_action := ""
var _applied_cover := Vector3(-1.0, -1.0, -1.0)
var _applied_surface_count := 0
var _rain_blend: float = 0.0
var _snow_blend: float = 0.0
var _spring_blend: float = 1.0
var _summer_blend: float = 0.0
var _autumn_blend: float = 0.0
var _winter_blend: float = 0.0

# Scene containers
var _static_props_root: Node3D
var _places_root: Node3D
var _critters_root: Node3D
var _offers_root: Node3D
var _keepsakes_root: Node3D
var _fx_root: Node3D
var _overlay_root: Node3D

# Dynamic lights & emissive materials
var _lamp_lights: Array[OmniLight3D] = []
var _lamp_mats: Array[StandardMaterial3D] = []
var _cottage_lights: Array[OmniLight3D] = []
var _cottage_glow_mats: Array[StandardMaterial3D] = []
var _place_nodes: Dictionary = {}      # place_id -> Dictionary { node, kind, berry_meshes }
var _offer_nodes: Dictionary = {}      # key -> Node3D
var _keepsake_nodes: Dictionary = {}   # keepsake_id -> Node3D
var _meeting_spot_ring: MeshInstance3D
var _pulse_rings: Array[Dictionary] = []
var _sway_nodes: Array[Dictionary] = []
var _wildflower_nodes: Array[Dictionary] = []
var _drift_origins: Array[Vector3] = []
var _drift_mesh: MultiMeshInstance3D
var _fallen_leaves_nodes: Array[MultiMeshInstance3D] = []

# Wooden Footbridge Geometry (for accurate walkable deck & slope alignment)
var _bridge_pos: Vector3 = Vector3.ZERO
var _bridge_yaw: float = 0.0
var _bridge_scale: Vector3 = Vector3(1.18, 1.05, 1.62)
var _bridge_ready: bool = false

# Hero Fawn 3D Actor (dedicated FawnActor3D controller)
var _fawn: FawnActor3D
var _fawn_last_tick: int = -1

# 3D Spatial Soundscape Manager
var _audio: WoodlandAudio3D
var _cottage_world_pos: Vector3 = Vector3(6.5, 0.5, 7.5)
var _lamp_state_initialized: bool = false
var _sim_paused: bool = true

# Visitor 3D Lantern Presence
var _visitor_node: Node3D
var _visitor_lantern_light: OmniLight3D
var _visitor_lantern_mat: StandardMaterial3D
var _visitor_ring_mat: StandardMaterial3D
var _visitor_present: bool = false
var _visitor_posture: String = "quiet"
var _visitor_call_accum: float = 0.0

# Critters (ducklings, robins, squirrels)
var _critters: Array[Dictionary] = []
var _familiar_trails_world: Array[Vector2] = []
var _last_ecology_sig: String = ""
var _critter_rng: RandomNumberGenerator = RandomNumberGenerator.new()

# Weather, Golden Sun-Motes & Fireflies
var _rain_particles: GPUParticles3D
var _snow_particles: GPUParticles3D
var _pollen_particles: GPUParticles3D
var _fireflies: Array[Dictionary] = []
var _butterflies_3d: Array[Dictionary] = []
var _bf_fade: float = 0.0
var _ff_fade: float = 0.0
var _last_season_visual: Vector4 = Vector4(-1.0, -1.0, -1.0, -1.0)

# Overlays (Grid, Vision, Selection, Hover)
var _show_grid: bool = false
var _show_vision: bool = false
var _show_hazards: bool = false
var _selected_cell: Vector2i = Vector2i(-1, -1)
var _hovered_cell: Vector2i = Vector2i(-1, -1)
var _grid_mesh: MeshInstance3D
var _selection_ring: MeshInstance3D
var _hover_ring: MeshInstance3D
var _vision_ring: MeshInstance3D

# 3D Orbit / Pan / Follow Camera
var _camera: Camera3D
var _cam_target: Vector3 = Vector3(10.0, 0.4, 12.0)
# A slight diagonal keeps the muzzle visible on north/south paths.
var _cam_yaw: float = 0.43
var _cam_pitch: float = -0.46
var _clearance_lift := 0.0
var _tree_bounds: Dictionary[MeshInstance3D, AABB] = {}
var _tree_groups: Array[Dictionary] = []
var _landmark_bounds: Dictionary[MeshInstance3D, AABB] = {}
var _landmark_fades: Dictionary[MeshInstance3D, float] = {}
const FOLLOW_DISTANCE := 9.25
var _cam_dist: float = FOLLOW_DISTANCE
var _cam_target_dist: float = FOLLOW_DISTANCE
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

	_keepsakes_root = Node3D.new()
	_keepsakes_root.name = "FawnKeepsakes"
	add_child(_keepsakes_root)

	_fx_root = Node3D.new()
	_fx_root.name = "FX"
	add_child(_fx_root)

	_overlay_root = Node3D.new()
	_overlay_root.name = "Overlays"
	add_child(_overlay_root)

	_setup_environment_and_lights()
	_setup_woodland_mist()
	_setup_camera()
	_populate_static_woodland()
	_populate_ground_cover()
	_build_terrain_mesh()
	_traces.setup(Vector2i(_world_w, _world_h) * int(TILE_SIZE), _terrain_mat, _grass_mat)
	_build_water_mesh()
	_setup_fawn_actor()
	_setup_audio()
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
		# Rolling distant woodland hills that gently embrace the valley (no chopped-off slab edge)
		var not_stream := smoothstep(hw * 0.9, hw * 2.4, dist_stream)
		var ridge_var := 0.80 + 0.30 * sin(wx * 0.045 + 0.8) * cos(wz * 0.052 - 0.5)
		h += smoothstep(0.0, 18.0, edge_d) * 3.6 * not_stream
		h += smoothstep(14.0, 72.0, edge_d) * 11.5 * ridge_var * not_stream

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


func stream_level() -> float:
	return WATER_LEVEL + _water_cycle.rise()


func ground_is_dry() -> bool:
	return _water_cycle.wetness < 0.17 and _water_cycle.snow < 0.10


func sample_walk_height(wx: float, wz: float) -> float:
	var br := _bridge_deck_sample(wx, wz)
	if bool(br["on_bridge"]):
		return float(br["y"])
	# Gentle shallow-wading floor if crossing stream away from footbridge (never chest-deep underwater)
	return maxf(sample_height(wx, wz), stream_level() - 0.32)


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
	return sample_height(wx, wz) < (stream_level() - 0.05)


func sample_surface_type(wx: float, wz: float) -> String:
	var br := _bridge_deck_sample(wx, wz)
	if bool(br["on_bridge"]):
		return "wood"
	if sample_height(wx, wz) < (stream_level() - 0.05):
		return "water"
	return "grass"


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
	_sky_mat.sky_top_color = Color(0.32, 0.52, 0.74)
	_sky_mat.sky_horizon_color = Color(0.74, 0.81, 0.78)
	_sky_mat.ground_bottom_color = Color(0.32, 0.40, 0.32)
	_sky_mat.ground_horizon_color = Color(0.74, 0.81, 0.78)
	_sky_mat.sun_angle_max = 24.0
	_sky_mat.sun_curve = 0.10

	var sky := Sky.new()
	sky.sky_material = _sky_mat

	_env_res = Environment.new()
	_env_res.background_mode = Environment.BG_SKY
	_env_res.sky = sky
	_env_res.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	_env_res.ambient_light_sky_contribution = 0.75
	_env_res.ambient_light_color = Color(0.79, 0.83, 0.87)
	_env_res.ambient_light_energy = 0.72
	_env_res.tonemap_mode = Environment.TONE_MAPPER_FILMIC
	_env_res.tonemap_exposure = 1.02
	_env_res.tonemap_white = 4.0
	_env_res.ssao_enabled = true
	_env_res.ssao_radius = 0.62
	_env_res.ssao_intensity = 0.88
	_env_res.glow_enabled = true
	_env_res.glow_intensity = 0.34
	_env_res.glow_bloom = 0.04
	_env_res.glow_hdr_threshold = 1.65
	_env_res.volumetric_fog_enabled = true
	_env_res.volumetric_fog_density = 0.0028
	_env_res.volumetric_fog_albedo = Color(0.74, 0.81, 0.78)
	_env_res.fog_enabled = true
	_env_res.fog_mode = Environment.FOG_MODE_DEPTH
	_env_res.fog_depth_begin = 17.0
	_env_res.fog_depth_end = 88.0
	_env_res.fog_depth_curve = 1.30
	_env_res.fog_light_color = Color(0.74, 0.81, 0.78)
	_env_res.adjustment_enabled = true
	_env_res.adjustment_brightness = 1.0
	_env_res.adjustment_contrast = 0.99
	_env_res.adjustment_saturation = 0.94

	_world_env = WorldEnvironment.new()
	_world_env.name = "WorldEnvironment"
	_world_env.environment = _env_res
	add_child(_world_env)

	_sun_light = DirectionalLight3D.new()
	_sun_light.name = "SunLight"
	_sun_light.light_color = Color(1.0, 0.93, 0.80)
	_sun_light.light_energy = 1.08
	_sun_light.shadow_enabled = true
	_sun_light.light_angular_distance = 0.65
	_sun_light.shadow_blur = 1.05
	_sun_light.shadow_bias = 0.035
	_sun_light.shadow_normal_bias = 1.15
	_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_2_SPLITS
	_sun_light.directional_shadow_blend_splits = false
	_sun_light.directional_shadow_max_distance = 52.0
	_sun_light.rotation_degrees = Vector3(-42.0, -35.0, 0.0)
	add_child(_sun_light)

	_fill_light = DirectionalLight3D.new()
	_fill_light.name = "SkyFillLight"
	_fill_light.light_color = Color(0.72, 0.80, 0.88)
	_fill_light.light_energy = 0.14
	_fill_light.shadow_enabled = false
	_fill_light.rotation_degrees = Vector3(-55.0, 145.0, 0.0)
	add_child(_fill_light)


func _setup_woodland_mist() -> void:
	# The directional shadow map also masks the light scattered inside each grove.
	_env_res.volumetric_fog_length = 58.0
	_env_res.volumetric_fog_anisotropy = 0.34
	_env_res.volumetric_fog_ambient_inject = 0.16
	_fill_light.light_volumetric_fog_energy = 0.0
	_grove_mist = ShaderMaterial.new()
	_grove_mist.shader = preload("res://shaders/grove_mist.gdshader")
	_river_mist = FogMaterial.new()
	_river_mist.albedo = Color("d3e1d6")
	_river_mist.edge_fade = 0.80
	for p: Vector2 in [Vector2(5, 8), Vector2(26, 8), Vector2(42, 14), Vector2(59, 8)]:
		var pos := Vector3(p.x, sample_height(p.x, p.y) + 3.3, p.y)
		_add_mist(pos, Vector3(18, 10, 16), _grove_mist)
	for z in range(-4, 32, 9):
		_add_mist(Vector3(stream_center_x(z), WATER_LEVEL + 0.3, z), Vector3(10, 2.2, 15), _river_mist)


func _add_mist(pos: Vector3, size: Vector3, material: Material) -> void:
	var volume := FogVolume.new()
	volume.shape = RenderingServer.FOG_VOLUME_SHAPE_ELLIPSOID
	volume.size = size
	volume.position = pos
	volume.material = material
	add_child(volume)


func _setup_camera() -> void:
	_camera = Camera3D.new()
	_camera.name = "ForestCamera3D"
	_camera.fov = 42.0
	_camera.near = 0.15
	_camera.far = 220.0
	var listener := AudioListener3D.new()
	listener.name = "ForestAudioListener3D"
	_camera.add_child(listener)
	add_child(_camera)
	_camera.make_current()
	listener.make_current()


# ---------------------------------------------------------------------------
# Sculpted Terrain & Flowing Stream Mesh Builders
# ---------------------------------------------------------------------------

# Bake the root footprint into the terrain's second UV set once, in world metres.
func _root_coverage(origin: Vector2, step: Vector2, columns: int, rows: int) -> PackedFloat32Array:
	var coverage := PackedFloat32Array()
	coverage.resize(columns * rows)
	for tree in _tree_bounds:
		var center := Vector2(tree.global_position.x, tree.global_position.z)
		var cell := (center - origin) / step
		var radius := clampf(_tree_bounds[tree].size.y * 0.48, 1.6, 4.5)
		var span := Vector2.ONE * radius / step
		for z in range(maxi(0, floori(cell.y - span.y)), mini(rows, ceili(cell.y + span.y) + 1)):
			for x in range(maxi(0, floori(cell.x - span.x)), mini(columns, ceili(cell.x + span.x) + 1)):
				var dist := (Vector2(x, z) * step + origin).distance_to(center)
				var index := z * columns + x
				coverage[index] = maxf(coverage[index], 1.0 - smoothstep(0.0, radius, dist))
	return coverage


func _build_terrain_mesh() -> void:
	var min_x := -TERRAIN_MARGIN
	var max_x := float(_world_w) * TILE_SIZE + TERRAIN_MARGIN
	var min_z := -TERRAIN_MARGIN
	var max_z := float(_world_h) * TILE_SIZE + TERRAIN_MARGIN

	var seg_x := 184
	var seg_z := 138
	var dx := (max_x - min_x) / float(seg_x)
	var dz := (max_z - min_z) / float(seg_z)

	var roots := _root_coverage(Vector2(min_x, min_z), Vector2(dx, dz), seg_x + 1, seg_z + 1)
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)

	for iz in range(seg_z + 1):
		var wz := min_z + float(iz) * dz
		for ix in range(seg_x + 1):
			var wx := min_x + float(ix) * dx
			var wy := sample_height(wx, wz)
			st.set_normal(_sample_normal(wx, wz))
			st.set_color(_sample_biome_splat(wx, wz))
			# Bake local relief into UV2.y. Flat depressions collect water before ridges.
			var rim := (sample_height(wx + dx, wz) + sample_height(wx - dx, wz)
				+ sample_height(wx, wz + dz) + sample_height(wx, wz - dz)) * 0.25
			var basin := smoothstep(-0.012, 0.012, rim - wy)
			st.set_uv2(Vector2(roots[iz * (seg_x + 1) + ix], basin))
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
	var seg_z := 128
	var seg_x := 6
	var dz := (max_z - min_z) / float(seg_z)

	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)

	for iz in range(seg_z + 1):
		var wz := min_z + float(iz) * dz
		var scx := stream_center_x(wz)
		var hw := stream_half_width(wz) * 1.62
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
	water_mi.extra_cull_margin = WoodlandHydrology.MAX_RISE + 0.05
	water_mi.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF

	_water_mat = ShaderMaterial.new()
	_water_mat.shader = load("res://shaders/water_3d.gdshader")
	water_mi.material_override = _water_mat
	add_child(water_mi)


# ---------------------------------------------------------------------------
# Static Woodland Dressing (All Environment .glb Models)
# ---------------------------------------------------------------------------

func _place_model(model_name: String, parent: Node3D, wx: float, wz: float, yaw_deg: float, scale_factor: float = 1.0, sink: float = 0.10, cast_shadows: bool = true) -> Node3D:
	var inst: Node3D = _lib.instantiate(model_name)
	if inst == null:
		return null
	var wy := sample_height(wx, wz) - sink
	inst.position = Vector3(wx, wy, wz)
	inst.rotation_degrees = Vector3(0.0, yaw_deg, 0.0)
	inst.scale = Vector3.ONE * scale_factor
	parent.add_child(inst)
	if model_name.ends_with("_tree_3d"):
		var group_meshes: Array[MeshInstance3D] = []
		var has_bounds := false
		var merged_bounds := AABB()
		for child in inst.find_children("*", "MeshInstance3D", true, false):
			var mesh := child as MeshInstance3D
			if not cast_shadows:
				mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			# Cache the world bounds before the small wind animation starts.
			var wb := mesh.global_transform * mesh.get_aabb()
			_tree_bounds[mesh] = wb
			group_meshes.append(mesh)
			merged_bounds = wb if not has_bounds else merged_bounds.merge(wb)
			has_bounds = true
			mesh.tree_exiting.connect(func(): _tree_bounds.erase(mesh), CONNECT_ONE_SHOT)
		if has_bounds and cast_shadows:
			if model_name != "pine_tree_3d":
				_drift_origins.append(merged_bounds.get_center() + Vector3.UP * merged_bounds.size.y * 0.19)
			var group := {"root": inst, "bounds": merged_bounds, "meshes": group_meshes, "fade": 0.0}
			_tree_groups.append(group)
			inst.tree_exiting.connect(func(): _tree_groups.erase(group), CONNECT_ONE_SHOT)
	elif model_name in ["cave_arch_3d", "cottage_3d", "moss_stump_3d"]:
		# Keep solid landmarks separate from the tree canopy used for forest dressing.
		for child in inst.find_children("*", "MeshInstance3D", true, false):
			var mesh := child as MeshInstance3D
			_landmark_bounds[mesh] = mesh.get_aabb()
			_landmark_fades[mesh] = 0.0
			mesh.tree_exiting.connect(func():
				_landmark_bounds.erase(mesh)
				_landmark_fades.erase(mesh)
			, CONNECT_ONE_SHOT)
	return inst


func _set_tree_wind(tree: Node3D, flexibility: float, phase: float) -> void:
	if tree != null:
		for mesh in tree.find_children("*", "MeshInstance3D", true, false):
			mesh.set_instance_shader_parameter("canopy_delay", phase * 0.08)
			mesh.set_instance_shader_parameter("canopy_response", flexibility)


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


func _update_foliage_sway(dt: float) -> void:
	var wind_boost := 1.0 + _rain_blend * 1.15 + _snow_blend * 0.35 + _autumn_blend * 0.18 + _winter_blend * 0.14
	var weather := Vector4(wind_boost, _autumn_blend, _water_cycle.snow, _water_cycle.wetness)
	var season_vec := Vector4(_spring_blend, _summer_blend, _autumn_blend, _winter_blend)
	for material in _lib.foliage_materials:
		material.set_shader_parameter("woodland_weather", weather)
		material.set_shader_parameter("woodland_season", season_vec)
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
		if sw.has("tug_time"):
			var t := float(sw.tug_time) + dt
			# The low fruiting limb faces local +X. The stem stays planted.
			n.rotate_object_local(Vector3.BACK, -0.23 * sin(t * 14.0) * exp(-3.6 * t))
			if t > 1.5:
				sw.erase("tug_time")
			else:
				sw.tug_time = t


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
		_set_tree_wind(willow, rng.randf_range(0.85, 1.15), rng.randf_range(0.0, TAU))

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
		_set_tree_wind(oak, rng.randf_range(0.70, 0.95), rng.randf_range(0.0, TAU))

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
		_set_tree_wind(pine, rng.randf_range(0.65, 0.90), rng.randf_range(0.0, TAU))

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
		_place_model(tree_type, _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.92, 1.35), 0.18, false)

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
		var flower_scale := rng.randf_range(0.75, 1.35)
		var flower := _place_model("wildflower_fern_cluster_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), flower_scale, 0.06)
		if flower != null:
			_wildflower_nodes.append({"node": flower, "base_scale": flower.scale})
		_register_sway(flower, 0.032, rng.randf_range(1.25, 1.75), rng.randf_range(0.0, TAU))


	_sow_spring_borders()


func _sow_spring_borders() -> void:
	# Small drifts use the valley's flower species. Keep paths, ford and deck clear.
	var rng := RandomNumberGenerator.new()
	rng.seed = 220547
	for center: Vector2 in [Vector2(4.8, 12.4), Vector2(6.1, 10.9), Vector2(10.9, 10.3),
			Vector2(9.8, 15.6), Vector2(5.3, 16.2), Vector2(13.8, 7.4), Vector2(18.7, 9.4),
			Vector2(24.6, 8.5), Vector2(29.1, 13.1), Vector2(41.0, 9.9), Vector2(46.3, 5.2),
			Vector2(58.2, 10.4), Vector2(59.6, 13.6), Vector2(62.7, 8.5), Vector2(65.4, 12.6)]:
		var axis := Vector2.from_angle(rng.randf_range(0.0, PI))
		for i in range(rng.randi_range(4, 8)):
			var p := center + axis * rng.randfn(0.0, 0.93) + axis.orthogonal() * rng.randfn(0.0, 0.42)
			if _on_cottage_path(p) or sample_surface_type(p.x, p.y) != "grass" or sample_height(p.x, p.y) < WATER_LEVEL + 0.08:
				continue
			var size := rng.randf_range(0.36, 0.86)
			var plant := _place_model("wildflower_fern_cluster_3d", _static_props_root,
				p.x, p.y, rng.randf_range(0, 360), size, 0.027)
			if plant != null:
				_wildflower_nodes.append({"node": plant, "base_scale": plant.scale, "spring_only": true})
				_register_sway(plant, 0.046, 1.6, rng.randf_range(0, TAU))


# Ground cover is instanced independently of the simulation and its resource nodes.
func _grass_tuft(rng: RandomNumberGenerator) -> ArrayMesh:
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	for i in range(12):
		var direction := Vector3.FORWARD.rotated(Vector3.UP, rng.randf_range(0.0, TAU))
		var base := direction * rng.randf_range(0.0, 0.17)
		var side := direction.cross(Vector3.UP) * rng.randf_range(0.012, 0.028)
		var height := rng.randf_range(0.12, 0.34)
		var bend := direction * rng.randf_range(0.05, 0.20)
		var mid := base + Vector3.UP * height * 0.6 + bend * 0.26
		var tip := base + Vector3.UP * height + bend
		var blade := [base - side, base + side, mid - side * 0.6, mid + side * 0.6, tip]
		st.set_normal((Vector3.UP + direction * 0.38).normalized())
		for index in [0, 1, 2, 2, 1, 3, 2, 3, 4]:
			st.set_uv2(Vector2(base.x, base.z))
			st.set_uv(Vector2(0.0, blade[index].y / height))
			st.add_vertex(blade[index])
	var mat := ShaderMaterial.new()
	mat.shader = preload("res://shaders/meadow_3d.gdshader")
	_grass_mat = mat
	_lib.foliage_materials.append(mat)
	st.set_material(mat)
	return st.commit()


func _bank_stone() -> ArrayMesh:
	var stone := SphereMesh.new()
	stone.radial_segments = 12
	stone.rings = 6
	var arrays := stone.get_mesh_arrays()
	var vertices: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	for i in range(vertices.size()):
		var v := vertices[i]
		v *= 1.0 + 0.12 * sin(v.x * 8.0 + v.z * 4.0) * cos(v.y * 6.0)
		v.y = clampf(v.y, -0.34, 0.38)
		vertices[i] = v
	arrays[Mesh.ARRAY_VERTEX] = vertices
	var mat := StandardMaterial3D.new()
	mat.albedo_texture = _lib.load_terrain_texture("terrain_mossy_rock")
	mat.roughness = 0.90
	var mesh := ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays)
	mesh.surface_set_material(0, _lib.weather_surface(mat))
	return mesh


func _add_ground_instances(mesh: Mesh, transforms: Array[Transform3D], label: String) -> void:
	if transforms.is_empty() or mesh.get_surface_count() == 0:
		return
	# MultiMesh culling is per batch. Keep neighbouring plants in one local patch.
	var patches := {}
	for placement in transforms:
		var p := placement.origin
		var key := Vector2i(floori(p.x / 10.0), floori(p.z / 10.0))
		if not patches.has(key):
			patches[key] = []
		patches[key].append(placement)
	for patch: Array in patches.values():
		var group := MultiMesh.new()
		group.transform_format = MultiMesh.TRANSFORM_3D
		group.mesh = mesh
		group.instance_count = patch.size()
		for i in range(patch.size()):
			group.set_instance_transform(i, patch[i])
		var instances := MultiMeshInstance3D.new()
		instances.name = label
		instances.multimesh = group
		instances.extra_cull_margin = 0.25
		if label in ["FallenLeaves", "WoodlandGrasses", "UnderstoryFerns", "BrambleThickets"]:
			instances.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		if label in ["WoodlandGrasses", "FallenLeaves", "WoodlandFungi"]:
			instances.visibility_range_end = 42.0
			instances.visibility_range_end_margin = 4.0
			instances.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF
		elif label in ["UnderstoryFerns", "BrambleThickets"]:
			instances.visibility_range_end = 56.0
			instances.visibility_range_end_margin = 5.0
			instances.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF
		_static_props_root.add_child(instances)
		if label == "FallenLeaves":
			_fallen_leaves_nodes.append(instances)


func _populate_treeline(rng: RandomNumberGenerator) -> void:
	# Broken treeline behind the cottage and the open slopes at either end of the valley.
	for group: Vector2 in [Vector2(1, -5), Vector2(9, -6), Vector2(22, -7), Vector2(34, -6),
			Vector2(46, -7), Vector2(61, -6), Vector2(72, 3), Vector2(73, 17)]:
		for i in range(3):
			var x := group.x + rng.randf_range(-3.6, 3.6)
			var z := group.y + rng.randf_range(-3.0, 3.0)
			if distance_to_stream_edge(x, z) < 1.0:
				continue
			var species := "pine_tree_3d" if i == 0 or x > 38.0 else "oak_tree_3d"
			_place_model(species, _static_props_root, x, z, rng.randf_range(0.0, 360.0), rng.randf_range(0.8, 1.26), 0.2, false)


func _populate_ferns(rng: RandomNumberGenerator) -> void:
	# Use just the fronds from the flower model for shaded undergrowth.
	var ferns: Array[Transform3D] = []
	for tree in _tree_bounds:
		var root := tree.global_position
		if root.z < -2.0 or root.z > 31.0 or root.x < -4.0 or root.x > 70.0:
			continue
		var angle := rng.randf_range(0.0, TAU)
		for i in range(rng.randi_range(3, 8)):
			var offset := Vector2.from_angle(angle + rng.randf_range(-1.3, 1.3)) * rng.randf_range(0.52, 1.8)
			var x := root.x + offset.x
			var z := root.z + offset.y
			var y := sample_height(x, z)
			if y > WATER_LEVEL:
				var basis := Basis(Vector3.UP, rng.randf_range(0.0, TAU)).scaled(Vector3.ONE * rng.randf_range(0.64, 1.42))
				ferns.append(Transform3D(basis, Vector3(x, y - 0.05, z)))
	var fronds := _botanical_mesh("wildflower_fern_cluster_3d", ["fern_pinnae"])
	_add_ground_instances(fronds, ferns, "UnderstoryFerns")


# Reuse botanical surfaces without the interactive fruit or place nodes.
func _botanical_mesh(model: String, parts: Array[String]) -> ArrayMesh:
	var result := ArrayMesh.new()
	var source: Node3D = _lib.instantiate(model)
	if source == null:
		return result
	for child in source.find_children("*", "MeshInstance3D", true, false):
		var instance := child as MeshInstance3D
		for index in range(instance.mesh.get_surface_count()):
			var mat := instance.get_active_material(index)
			if mat == null or mat.resource_name.to_lower() not in parts:
				continue
			result.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, instance.mesh.surface_get_arrays(index))
			result.surface_set_material(result.get_surface_count() - 1, mat)
	source.free()
	return result


func _populate_groves() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 472019
	# Young trees occupy gaps behind the clearings, away from the walking lanes.
	for p: Vector2 in [Vector2(0.6, 5.0), Vector2(8.1, 2.9), Vector2(11.0, 5.5),
			Vector2(22.3, 5.7), Vector2(29.8, 2.4), Vector2(34.6, 9.0), Vector2(40.5, 4.2),
			Vector2(48.6, 10.8), Vector2(55.3, 3.7), Vector2(64.8, 5.9), Vector2(66.2, 17.4)]:
		var species := "pine_tree_3d" if p.x > 32 and p.x < 56 else "oak_tree_3d"
		_place_model(species, _static_props_root, p.x, p.y, rng.randf_range(0, 360), rng.randf_range(0.31, 0.54), 0.055)

	var shrubs: Array[Transform3D] = []
	var rocks: Array[Transform3D] = []
	var litter: Array[Transform3D] = []
	for tree in _tree_bounds:
		var root := tree.global_position
		if not Rect2(-4, -6, 77, 38).has_point(Vector2(root.x, root.z)):
			continue
		var aspect := rng.randf_range(0, TAU)
		for i in range(30):
			var offset := Vector2.from_angle(aspect + rng.randfn(0, 1.12)) * rng.randf_range(0.6, 2.75)
			var x := root.x + offset.x
			var z := root.z + offset.y
			var y := sample_height(x, z)
			if y <= WATER_LEVEL + 0.08 or _on_cottage_path(Vector2(x, z)):
				continue
			var point := Vector3(x, y, z)
			var basis := Basis(Vector3.UP, rng.randf_range(0, TAU))
			if i < 2:
				var size := rng.randf_range(0.52, 1.18)
				basis = basis.scaled_local(Vector3(1.25, 0.81, 1.0) * size)
				shrubs.append(Transform3D(basis, point - Vector3.UP * 0.08))
			elif i < 5:
				var size := rng.randf_range(0.22, 0.95)
				basis = basis.scaled_local(Vector3(1.25, 0.7, 0.9) * size)
				rocks.append(Transform3D(basis, point - Vector3.UP * 0.04))
			else:
				var slope := Basis(Quaternion(Vector3.UP, _sample_normal(x, z)))
				basis = slope * basis.scaled(Vector3.ONE * rng.randf_range(0.56, 1.32))
				litter.append(Transform3D(basis, point + Vector3.UP * 0.016))
	var bramble := _botanical_mesh("berry_bush_3d", ["furrowed_bark", "serrated_bramble_leaves"])
	_add_ground_instances(bramble, shrubs, "BrambleThickets")
	_add_ground_instances(_bank_stone(), rocks, "MossyOutcrops")
	_add_ground_instances(_leaf_litter(), litter, "FallenLeaves")


# Reuse the oak's bare forked structure as deadwood. Align each fallen trunk to
# both terrain endpoints so its branches settle into the hillside.
func _populate_deadwood() -> void:
	var wood := _botanical_mesh("oak_tree_3d", ["furrowed_bark", "root_moss"])
	var logs: Array[Transform3D] = []
	var mushrooms: Array[Transform3D] = []
	var rng := RandomNumberGenerator.new()
	rng.seed = 943
	for span: Vector4 in [Vector4(2.5, 15.9, 0.2, 14.7), Vector4(23.5, 9.1, 20.9, 9.0),
			Vector4(37.6, 14.3, 40.4, 12.9), Vector4(51.2, 17.4, 53.6, 18.1),
			Vector4(61.8, 8.2, 64.8, 9.7), Vector4(29.6, 21.5, 32.2, 20.0)]:
		var a := Vector3(span.x, sample_height(span.x, span.y), span.y)
		var b := Vector3(span.z, sample_height(span.z, span.w), span.w)
		var direction := (b - a).normalized()
		var rotation := Basis(Quaternion(Vector3.UP, direction)) * Basis(Vector3.UP, rng.randf_range(0, TAU))
		var size := Vector3(0.38, a.distance_to(b) / 5.6, 0.38)
		logs.append(Transform3D(rotation.scaled_local(size), a + Vector3.UP * 0.13))
		for i in range(6):
			var spot := a.lerp(b, rng.randf_range(0.0, 0.45))
			spot.z += rng.randf_range(0.2, 0.53)
			spot.y = sample_height(spot.x, spot.z) - 0.015
			var tilt := Basis(Vector3.FORWARD, rng.randf_range(-0.24, 0.24))
			var scale_factor := rng.randf_range(0.52, 1.22)
			mushrooms.append(Transform3D(tilt.scaled(Vector3.ONE * scale_factor), spot))
	for p: Vector2 in [Vector2(-1, 1), Vector2(31, 0), Vector2(48, 3), Vector2(68, 11)]:
		var pos := Vector3(p.x, sample_height(p.x, p.y) - 0.1, p.y)
		var trunk := Basis(Vector3.UP, rng.randf_range(0, TAU)).scaled(Vector3(0.5, 0.8, 0.5))
		logs.append(Transform3D(trunk, pos))
	_add_ground_instances(wood, logs, "WeatheredOak")
	_add_ground_instances(_woodland_mushroom(), mushrooms, "WoodlandFungi")


func _woodland_mushroom() -> ArrayMesh:
	var profile := [Vector2(0.038, 0), Vector2(0.024, 0.13), Vector2(0.098, 0.12),
		Vector2(0.09, 0.15), Vector2(0.055, 0.188), Vector2(0.001, 0.20)]
	var colors := ["987150", "ead4a4", "deb079", "bc632e", "98451f", "79412a"]
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	for i in range(profile.size()):
		for j in range(10):
			var a := TAU * j / 10.0
			var radius: float = profile[i].x * (1.0 + 0.07 * sin(a * 3.0))
			st.set_color(Color(colors[i]))
			st.add_vertex(Vector3(radius * cos(a) + profile[i].y * 0.11, profile[i].y, radius * sin(a)))
			if i > 0:
				var index := i * 10 + j
				var next := i * 10 + (j + 1) % 10
				for k in [index - 10, next - 10, index, index, next - 10, next]:
					st.add_index(k)
	st.generate_normals()
	var mat := StandardMaterial3D.new()
	mat.vertex_color_use_as_albedo = true
	mat.vertex_color_is_srgb = true
	mat.roughness = 0.77
	st.set_material(mat)
	return st.commit()


func _on_cottage_path(p: Vector2) -> bool:
	var origin := Vector2(4.0, 9.15)
	var span := Vector2(9.7, 4.5)
	var t := clampf((p - origin).dot(span) / span.length_squared(), 0.0, 1.0)
	return p.distance_to(origin + span * t + Vector2(-0.55, 1.0) * sin(t * PI)) < 0.67


func _leaf_litter() -> ArrayMesh:
	var st := SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	# Fold each blade along its centre vein and curl the edges up from the soil.
	for side in [-1.0, 1.0]:
		var blade := [Vector3(0, 0.01, -0.11), Vector3(0, 0, 0), Vector3(0, 0.025, 0.098),
			Vector3(0.038 * side, 0.013, -0.036), Vector3(0.045 * side, 0.018, 0.018)]
		for index in [0, 1, 3, 3, 1, 4, 4, 1, 2]:
			st.set_normal(Vector3.UP)
			st.set_color(Color("82552d") if index < 3 else Color("c39348"))
			st.add_vertex(blade[index])
	var mat := StandardMaterial3D.new()
	mat.vertex_color_use_as_albedo = true
	mat.vertex_color_is_srgb = true
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mat.roughness = 0.94
	st.set_material(mat)
	return st.commit()


func _prepare_leaf_drift() -> void:
	var leaves := MultiMesh.new()
	leaves.transform_format = MultiMesh.TRANSFORM_3D
	leaves.mesh = _leaf_litter()
	leaves.instance_count = _drift_origins.size() * 3
	_drift_mesh = MultiMeshInstance3D.new()
	_drift_mesh.name = "Windfall"
	_drift_mesh.multimesh = leaves
	_drift_mesh.visible = false
	_drift_mesh.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_fx_root.add_child(_drift_mesh)


func _drift_leaves(autumn: float) -> void:
	_drift_mesh.visible = autumn > 0.05 and _snow_blend < 0.4
	if not _drift_mesh.visible:
		return
	var leaves := _drift_mesh.multimesh
	var n := 0
	for i in range(_drift_origins.size()):
		var start := _drift_origins[i]
		if start.distance_squared_to(_cam_target) > 28.0 * 28.0:
			continue
		for j in range(3):
			var phase := (3 * i + j) * 2.39996
			var age := fposmod(_time * (0.084 + 0.023 * sin(phase)) + phase, 1.0)
			var t := age * 1.75
			if t >= 1.0:
				continue
			var p := start + Vector3(cos(phase), 0.0, sin(phase)) * 1.13
			p.x += t * 1.2 + sin(phase + t * 10.0) * 0.45
			p.z += cos(phase + t * 7.0) * 0.52
			var ground := maxf(sample_height(p.x, p.z), WATER_LEVEL)
			p.y = lerpf(start.y, ground, t) + 0.085 * sin(phase + t * 21.0)
			var size := autumn * smoothstep(0.0, 0.11, t) * (1.0 - smoothstep(0.87, 1.0, t))
			var spin := Basis.from_euler(Vector3(t * 14.0 + phase, phase + t * 6.0, sin(t * 18.0)))
			leaves.set_instance_transform(n, Transform3D(spin.scaled(Vector3.ONE * size), p))
			n += 1
	leaves.visible_instance_count = n


func _populate_ground_cover() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 31204
	_populate_treeline(rng)
	_populate_groves()
	_populate_deadwood()
	_populate_ferns(rng)
	_prepare_leaf_drift()
	var stones: Array[Transform3D] = []
	var tufts: Array[Transform3D] = []
	for i in range(540):
		var center := Vector2(rng.randf_range(-3.0, 69.0), rng.randf_range(-5.0, 31.0))
		var bank := i < 65
		if bank:
			var side := -1.0 if i % 2 == 0 else 1.0
			var channel := stream_center_x(center.y)
			var width := stream_half_width(center.y)
			# Locate the actual shoreline on the sloped terrain.
			var low := 0.35 * width
			var high := 1.65 * width
			for step in range(7):
				var mid := (low + high) * 0.5
				if sample_height(channel + side * mid, center.y) < WATER_LEVEL:
					low = mid
				else:
					high = mid
			center.x = channel + side * high
			for j in range(rng.randi_range(2, 7)):
				var x := center.x + rng.randf_range(-0.56, 0.56)
				var z := center.y + rng.randf_range(-0.88, 0.88)
				var pos := Vector3(x, sample_height(x, z), z)
				var size := rng.randf_range(0.32, 1.0) * (1.0 if j == 0 else 0.55)
				var shape := Vector3(1.25, rng.randf_range(0.72, 1.0), 0.88) * size
				stones.append(Transform3D(Basis(Vector3.UP, rng.randf_range(0.0, TAU)).scaled_local(shape), pos))
			center.x += side * 0.52
		var radius := rng.randf_range(0.45, 1.48)
		for j in range(rng.randi_range(5, 14)):
			var p := center + Vector2.from_angle(rng.randf_range(0.0, TAU)) * rng.randf_range(0.0, radius)
			var y := sample_height(p.x, p.y)
			if y < WATER_LEVEL + 0.015 or _on_cottage_path(p) or _bridge_deck_sample(p.x, p.y)["on_bridge"]:
				continue
			var size := rng.randf_range(0.48, 1.27) * (1.28 if bank else 0.79)
			var basis := Basis(Vector3.UP, rng.randf_range(0.0, TAU)).scaled(Vector3.ONE * size)
			tufts.append(Transform3D(basis, Vector3(p.x, y - 0.028, p.y)))
	# Short blades fill the spaces between clumps. Vary density in swathes, not tiles.
	var tuft_mesh := _grass_tuft(rng)
	for i in range(8800):
		var p := Vector2(rng.randf_range(-1.0, 68.0), rng.randf_range(-1.0, 29.0))
		var lush := 0.5 + 0.28 * sin(p.x * 1.08 + cos(p.y)) + 0.22 * sin(p.y * 2.43 - p.x)
		if lush < rng.randf_range(0.0, 0.64) or _on_cottage_path(p):
			continue
		var height := sample_height(p.x, p.y)
		if height < WATER_LEVEL + 0.05 or _bridge_deck_sample(p.x, p.y)["on_bridge"]:
			continue
		var size := rng.randf_range(0.30, 0.65) + lush * 0.24
		var basis := Basis(Vector3.UP, rng.randf_range(0.0, TAU)).scaled_local(Vector3(1.35, 0.76, 1.35) * size)
		tufts.append(Transform3D(basis, Vector3(p.x, height - 0.015, p.y)))
	_add_ground_instances(tuft_mesh, tufts, "WoodlandGrasses")
	_add_ground_instances(_bank_stone(), stones, "ShorelineStones")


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


func _show_stock(info: Dictionary) -> void:
	var berries: Array = info.berry_meshes
	# Keep the low, accessible cluster until the final portion is taken.
	var visible_count := ceili(berries.size() * clampf(float(info.stock) / info.capacity, 0.0, 1.0))
	for i in range(berries.size()):
		berries[i].visible = i < visible_count
	var n: Node3D = info.get("node", null)
	if is_instance_valid(n):
		if not info.has("base_scale"):
			info["base_scale"] = n.scale
		var base_scale: Vector3 = info["base_scale"]
		var stage := String(info.get("ecology_stage", "normal"))
		var scale_mul := 1.0
		match stage:
			"lush":
				scale_mul = 1.10
			"recovering":
				scale_mul = 0.86
			"dormant":
				scale_mul = 0.78
		n.scale = base_scale * scale_mul


func _finish_pick() -> void:
	if _place_nodes.has(_pending_pick):
		_show_stock(_place_nodes[_pending_pick])
	_pending_pick = ""


func _on_branch_contact(muzzle: Vector3) -> void:
	if not _place_nodes.has(_pending_pick):
		return
	var info: Dictionary = _place_nodes[_pending_pick]
	var cluster := info.berry_meshes[0] as MeshInstance3D
	if muzzle.distance_to(cluster.to_global(cluster.get_aabb().get_center())) > 0.19:
		return
	_fawn.hold_picked_fruit(cluster)
	for sw in _sway_nodes:
		if sw.node == info.node:
			sw.tug_time = 0.0
			break
	_finish_pick()


func _wild_pick_cell(snapshot: Dictionary, tick: int) -> Vector2i:
	var none := Vector2i(-1, -1)
	for view in snapshot.get("eventViews", []):
		if not view is Dictionary or int(view.get("tick", -1)) != tick:
			continue
		if view.get("actionType") != "explore" or not view.get("collected", false):
			return none
		# Visitor offers and higher priority reactions have their own animations.
		if view.get("visitorFood", false) or view.get("damage") != null or view.get("visitorStartle") != null:
			return none
		var agent: Dictionary = snapshot.world.get("agent", {})
		return Vector2i(int(agent.get("x", -1)), int(agent.get("y", -1)))
	return none


func _sync_places_from_list(places: Array, tick_num: int = 0, picked_cell: Vector2i = Vector2i(-1, -1), ecology_stages: Dictionary = {}) -> void:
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
				info.stock = food_stock
				info.capacity = maxi(1, int(p.get("capacity", 4)))
				var cell_key := "%d,%d" % [int(gx), int(gy)]
				info["ecology_stage"] = String(ecology_stages.get(cell_key, "normal"))
				var is_fruit := not String(p.get("name", "")).contains("蘑菇")
				if is_fruit and picked_cell == Vector2i(int(gx), int(gy)) and not info.berry_meshes.is_empty():
					var cluster := info.berry_meshes[0] as MeshInstance3D
					if cluster.visible:
						_pending_pick = pid
						_pick_timeout = 1.65
						_fawn.reach_for_fruit(cluster.to_global(cluster.get_aabb().get_center()))
				if pid != _pending_pick:
					_show_stock(info)

	# Clean up removed places
	for pid in _place_nodes.keys():
		if not seen.has(pid):
			var info: Dictionary = _place_nodes[pid]
			if pid == _pending_pick:
				_pending_pick = ""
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
		_cottage_world_pos = cottage.position + Vector3(0.4, 1.4, 1.4)
		if _audio != null:
			_audio.set_cottage_position(_cottage_world_pos)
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
		_set_tree_wind(oak, 0.82, fmod(gx * 1.7 + gy * 2.3, TAU))
		return {"node": oak, "kind": "tree"}

	if kind == "stump":
		var stump := _place_model("moss_stump_3d", _places_root, xz.x, xz.y, fmod(gx * 37.0 + gy * 19.0, 360.0), 0.95, 0.10)
		if stump == null:
			return {}
		return {"node": stump, "kind": "stump"}

	if kind == "food" or kind == "berry":
		# Leave the centre walkable. Orient a reachable cluster toward the tile centre.
		var side := 1.0 if fmod(gx + gy, 2.0) > 0.5 else -1.0
		var offset := Vector2.ZERO
		# Keep the fruit within reach even on the steep bank by sampling both sides.
		var ground := sample_walk_height(xz.x, xz.y)
		var best := INF
		for direction in [Vector2(side, -1), Vector2(-side, -1), Vector2(side, 1), Vector2(-side, 1)]:
			var candidate: Vector2 = xz + direction * Vector2(0.78, 0.68)
			var slope := absf(sample_height(candidate.x, candidate.y) - ground)
			var cost := slope + (0.08 if direction.y > 0 else 0.0)
			if sample_surface_type(candidate.x, candidate.y) != "grass":
				cost += 1.0
			if cost < best:
				best = cost
				offset = candidate - xz
		var root := xz + offset
		var bush := _place_model("berry_bush_3d", _places_root, root.x, root.y, 0, 0.88, 0.045)
		if bush == null:
			return {}
		var berry_meshes: Array = Model3DLibraryScript.find_meshes_matching_material(bush, "berry")
		berry_meshes.sort_custom(func(a, b): return String(a.name) < String(b.name))
		if not berry_meshes.is_empty():
			var low := berry_meshes[0] as MeshInstance3D
			var limb := low.to_global(low.get_aabb().get_center()) - bush.global_position
			bush.rotation.y = atan2(-offset.x, -offset.y) - atan2(limb.x, limb.z)
		_register_sway(bush, 0.020, 1.18, fmod(gx * 2.1 + gy * 1.4, TAU))
		return {"node": bush, "kind": "food", "berry_meshes": berry_meshes}

	return {}


# ---------------------------------------------------------------------------
# Hero Fawn 3D Actor (Delegated to FawnActor3D)
# ---------------------------------------------------------------------------

func _setup_fawn_actor() -> void:
	_fawn = FawnActor3DScript.new()
	# Update fawn movement BEFORE ForestWorld3D camera follow so there is zero 1-frame camera judder.
	_fawn.process_priority = -10
	add_child(_fawn)
	_fawn.setup(_lib, _ui_font, self, _fx_root)
	_fawn.footstep_triggered.connect(_on_hoof_contact)
	_fawn.water_contact.connect(_on_water_contact)
	_fawn.branch_contact.connect(_on_branch_contact)


func _setup_audio() -> void:
	_audio = WoodlandAudio3DScript.new()
	add_child(_audio)
	var stream_mid_z: float = 4.5 * TILE_SIZE
	var stream_pos := Vector3(stream_center_x(stream_mid_z), WATER_LEVEL + 0.35, stream_mid_z)
	_audio.setup(stream_pos, _cottage_world_pos)
	if _fawn != null:
		_fawn.footstep_triggered.connect(_audio.play_footstep)
		_fawn.action_sfx_triggered.connect(_audio.play_action_sfx)


func set_audio_muted(muted: bool) -> void:
	if _audio != null:
		_audio.set_muted(muted)


func set_audio_active(active: bool) -> void:
	if _audio != null:
		_audio.set_active(active)


func set_window_focused(focused: bool) -> void:
	if _audio != null:
		_audio.set_window_focused(focused)


func _on_hoof_contact(surface: String, pos: Vector3, intensity: float) -> void:
	if surface == "grass":
		_record_contact(_hoofprints, pos, clampf(0.52 + intensity * 0.43, 0.0, 1.0))
		if _trace_action == "move" and _fawn.is_live_walk() and pos.y > stream_level():
			_traces.step_at(Vector2(pos.x, pos.z), _fawn.rotation.y, intensity, _water_cycle)


func _sync_trace_action(snapshot: Dictionary, tick: int, agent: Dictionary) -> void:
	var here := Vector2i(int(agent.get("x", -1)), int(agent.get("y", -1)))
	if tick == _fawn_last_tick and here == _trace_cell:
		return
	var previous := _trace_cell
	_trace_cell = here
	_trace_action = ""
	_traces.begin_pass()
	# Never interpret a load, teleport, missed event or local pose preview as a walk.
	var events: Array = snapshot.get("events", [])
	if _fawn_last_tick < 0 or tick != _fawn_last_tick + 1 or events.is_empty():
		return
	var latest: Dictionary = events.back()
	if int(latest.get("tick", -1)) != tick:
		return
	var kind := String(latest.get("action", {}).get("type", ""))
	if kind == "move" and (here - previous).length_squared() == 1:
		_trace_action = "move"
	elif kind == "rest" and here == previous:
		_trace_action = "rest"


func _on_water_contact(pos: Vector3, strength: float) -> void:
	_record_contact(_splashes, pos, strength)


func _record_contact(history: PackedVector4Array, pos: Vector3, strength: float) -> void:
	if history.size() >= CONTACT_LIMIT:
		history.remove_at(0)
	history.append(Vector4(pos.x, pos.z, 0.0, strength))


func _age_contacts(history: PackedVector4Array, dt: float, mat: ShaderMaterial, points: StringName, count: StringName) -> void:
	if history.is_empty():
		return
	for i in range(history.size() - 1, -1, -1):
		var hit := history[i]
		hit.z += dt
		if hit.z >= CONTACT_LIFETIME:
			history.remove_at(i)
		else:
			history[i] = hit
	mat.set_shader_parameter(count, history.size())
	if not history.is_empty():
		mat.set_shader_parameter(points, history)


func _update_contacts(dt: float) -> void:
	var pos := _fawn.get_world_pos()
	if _trace_action == "rest" and _fawn.is_bedded():
		_trace_action = ""
		if sample_surface_type(pos.x, pos.z) == "grass" and pos.y > stream_level():
			_traces.bed_down(Vector2(pos.x, pos.z), _fawn.rotation.y)
	var recovery := 0.40 + 0.85 * _spring_blend + 0.65 * _summer_blend + 0.30 * _autumn_blend
	_traces.advance(dt, _target_weather, _water_cycle, recovery * (1.0 + 0.4 * _rain_blend))
	_grass_mat.set_shader_parameter("body_center", Vector2(pos.x, pos.z))
	_age_contacts(_hoofprints, dt, _grass_mat, &"hoofprints", &"print_count")
	_age_contacts(_splashes, dt, _water_mat, &"splashes", &"splash_count")
	if not _pending_pick.is_empty():
		if not _fawn.waiting_for_interaction():
			_pick_timeout -= dt
		if _pick_timeout <= 0.0:
			_finish_pick()


func preview_action(pose: String) -> void:
	if _fawn != null:
		_fawn.preview_action(pose)


# ---------------------------------------------------------------------------
# Woodland Critters (Organic Ducklings, Robins, Squirrels)
# ---------------------------------------------------------------------------

func _spawn_critters() -> void:
	_critter_rng.seed = 7731

	# Wake direction and amplitude follow each duck’s actual velocity.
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
				"wake": &"duck_a" if i == 0 else &"duck_b",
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


func _pick_critter_target(home: Vector2, radius: float, current_pos: Vector2 = Vector2.ZERO) -> Vector2:
	var min_step := minf(0.75, radius * 0.55)
	for _try in range(8):
		var ang := _critter_rng.randf_range(0.0, TAU)
		var dist := _critter_rng.randf_range(min_step, maxf(min_step + 0.2, radius))
		var cand := home + Vector2(cos(ang), sin(ang)) * dist
		if absf(cand.x - stream_center_x(cand.y)) <= stream_half_width(cand.y) + 0.7:
			continue
		if current_pos != Vector2.ZERO and cand.distance_to(current_pos) < min_step:
			continue
		return cand
	return home + Vector2(radius * 0.6, 0.0)


func _critter_anchor(base_home: Vector2, ctype: String) -> Vector2:
	if ctype != "robin" or _familiar_trails_world.is_empty():
		return base_home
	var best_trail := base_home
	var best_d2 := 144.0
	for pt in _familiar_trails_world:
		var d2 := base_home.distance_squared_to(pt)
		if d2 < best_d2:
			best_d2 = d2
			best_trail = pt
	return base_home.lerp(best_trail, 0.28) if best_d2 < 144.0 else base_home


func _update_critters(delta: float) -> void:
	var shelter_for_snow := _snow_blend > 0.45
	var night_roost := _night_blend > 0.55
	var rain_shelter := _rain_blend > 0.35
	var season_activity := 1.0
	match _target_season:
		"summer":
			season_activity = 1.08
		"autumn":
			season_activity = 1.12
		"winter":
			season_activity = 0.72
	for c in _critters:
		var node: Node3D = c["node"]
		if not is_instance_valid(node):
			continue
		var ctype: String = String(c["type"])
		if ((ctype == "duckling" or ctype == "robin") and shelter_for_snow) or (ctype == "robin" and night_roost):
			if ctype == "duckling":
				_water_mat.set_shader_parameter(c["wake"], Vector4.ZERO)
			node.visible = false
			continue
		node.visible = true
		var phase: float = float(c["phase"])
		var t := _time + phase

		if ctype == "duckling":
			var swim_span := 4.2 * season_activity * (0.72 if rain_shelter else 1.0)
			var wz: float = float(c["base_z"]) + sin(t * 0.28) * swim_span + sin(t * 0.62) * 0.6
			var wx: float = stream_center_x(wz) + float(c["offset_x"]) + cos(t * 0.58) * 0.52
			var bob := sin(t * 4.2) * 0.024
			var next_pos := Vector3(wx, stream_level() - 0.03 + bob, wz)
			var dir := next_pos - node.position
			if Vector2(dir.x, dir.z).length_squared() > 0.00008:
				node.rotation.y = lerp_angle(node.rotation.y, atan2(dir.x, dir.z), clampf(delta * 4.8, 0.0, 1.0))
			node.rotation.z = sin(t * 4.2) * 0.08
			node.position = next_pos

			# Analytic velocity avoids spikes when resuming after snow.
			var vz := (swim_span * 0.28) * cos(t * 0.28) + 0.372 * cos(t * 0.62)
			var slope := (stream_center_x(wz + 0.05) - stream_center_x(wz - 0.05)) * 10.0
			var vx := slope * vz - 0.3016 * sin(t * 0.58)
			_water_mat.set_shader_parameter(c["wake"], Vector4(wx, wz, vx, vz))
			continue

		var state: String = String(c["state"])
		var timer: float = float(c["timer"]) - delta
		var pos: Vector2 = c["pos"]
		var target: Vector2 = c["target"]
		var home: Vector2 = _critter_anchor(c["home"], ctype)
		var weather_mul := (0.65 if rain_shelter else 1.0) * (0.55 if (ctype == "squirrel" and night_roost) else 1.0)
		var radius: float = maxf(1.35, float(c["radius"]) * season_activity * weather_mul)
		var hop_y := 0.0
		var pitch_x := 0.0

		if ctype == "robin":
			if state == "hop":
				var to_t := target - pos
				var dist := to_t.length()
				if dist < 0.14 or timer <= 0.0:
					c["state"] = "peck" if _critter_rng.randf() < 0.58 else "pause"
					timer = _critter_rng.randf_range(0.85, 1.85)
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
					timer = _critter_rng.randf_range(0.55, 1.35)
					c["look_yaw"] = node.rotation.y + _critter_rng.randf_range(-1.1, 1.1)
			else:
				# pause: crisp little head-turn snaps
				var look_y: float = float(c["look_yaw"])
				node.rotation.y = lerp_angle(node.rotation.y, look_y, clampf(delta * 8.5, 0.0, 1.0))
				if timer <= 0.0:
					c["state"] = "hop"
					c["target"] = _pick_critter_target(home, radius, pos)
					timer = _critter_rng.randf_range(1.4, 2.8)
					c["hop_phase"] = 0.0
			c["timer"] = timer
		else:
			# Squirrel: brisk bounding scurry <-> upright alert freeze
			if state == "scurry":
				var to_t := target - pos
				var dist := to_t.length()
				if dist < 0.18 or timer <= 0.0:
					c["state"] = "freeze"
					timer = _critter_rng.randf_range(1.1, 2.4)
					c["look_yaw"] = node.rotation.y + _critter_rng.randf_range(-1.1, 1.1)
				else:
					var dir2 := to_t / dist
					var bound_p: float = float(c["hop_phase"]) + delta * 13.5
					c["hop_phase"] = bound_p
					var bound := maxf(0.0, sin(bound_p))
					hop_y = bound * 0.14
					var step := minf(dist, delta * 2.65)
					pos += dir2 * step
					c["pos"] = pos
					node.rotation.y = lerp_angle(node.rotation.y, atan2(dir2.x, dir2.y), clampf(delta * 11.0, 0.0, 1.0))
					pitch_x = -0.08 + sin(bound_p) * 0.24
			else:
				# freeze: upright vigilant twitching look
				pitch_x = -0.18 + sin(t * 5.2) * 0.05
				var look_y: float = float(c["look_yaw"])
				node.rotation.y = lerp_angle(node.rotation.y, look_y, clampf(delta * 7.5, 0.0, 1.0))
				if timer <= 0.0:
					c["state"] = "scurry"
					c["target"] = _pick_critter_target(home, radius, pos)
					timer = _critter_rng.randf_range(1.2, 2.4)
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
	_rain_particles.amount = 2600
	_rain_particles.lifetime = 1.15
	_rain_particles.emitting = false
	_rain_particles.visibility_aabb = AABB(Vector3(-30, -15, -30), Vector3(60, 35, 60))

	var rain_pm := ParticleProcessMaterial.new()
	rain_pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_BOX
	rain_pm.emission_box_extents = Vector3(17.0, 2.0, 17.0)
	rain_pm.direction = Vector3(-0.12, -1.0, 0.05)
	rain_pm.spread = 3.0
	rain_pm.initial_velocity_min = 16.0
	rain_pm.initial_velocity_max = 22.0
	rain_pm.gravity = Vector3(0.0, -9.8, 0.0)
	_rain_particles.process_material = rain_pm

	var rain_mesh := QuadMesh.new()
	rain_mesh.size = Vector2(0.017, 0.31)
	var rain_mat := ShaderMaterial.new()
	rain_mat.shader = preload("res://shaders/woodland_particles.gdshader")
	rain_mat.set_shader_parameter("rain", true)
	rain_mesh.material = rain_mat
	_rain_particles.draw_pass_1 = rain_mesh
	_fx_root.add_child(_rain_particles)

	# Snow GPUParticles3D
	_snow_particles = GPUParticles3D.new()
	_snow_particles.name = "Snow3D"
	_snow_particles.amount = 1250
	_snow_particles.lifetime = 4.5
	_snow_particles.emitting = false
	_snow_particles.visibility_aabb = AABB(Vector3(-30, -15, -30), Vector3(60, 35, 60))

	var snow_pm := ParticleProcessMaterial.new()
	snow_pm.emission_shape = ParticleProcessMaterial.EMISSION_SHAPE_BOX
	snow_pm.emission_box_extents = Vector3(17.0, 2.0, 17.0)
	snow_pm.direction = Vector3(0.18, -1.0, 0.08)
	snow_pm.spread = 18.0
	snow_pm.initial_velocity_min = 1.6
	snow_pm.initial_velocity_max = 2.8
	snow_pm.gravity = Vector3(0.0, -0.45, 0.0)
	_snow_particles.process_material = snow_pm

	var snow_mesh := QuadMesh.new()
	snow_mesh.size = Vector2(0.069, 0.069)
	var snow_mat := ShaderMaterial.new()
	snow_mat.shader = preload("res://shaders/woodland_particles.gdshader")
	snow_mat.set_shader_parameter("snow", true)
	snow_mesh.material = snow_mat
	_snow_particles.draw_pass_1 = snow_mesh
	_fx_root.add_child(_snow_particles)

	# Daytime / Dusk Golden Sunlit Pollen Motes (GPUParticles3D)
	_pollen_particles = GPUParticles3D.new()
	_pollen_particles.name = "PollenMotes3D"
	_pollen_particles.amount = 120
	_pollen_particles.lifetime = 5.5
	_pollen_particles.emitting = false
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

	var pol_mesh := QuadMesh.new()
	pol_mesh.size = Vector2(0.058, 0.058)
	var pol_mat := ShaderMaterial.new()
	pol_mat.shader = preload("res://shaders/woodland_particles.gdshader")
	pol_mesh.material = pol_mat
	_pollen_particles.draw_pass_1 = pol_mesh
	_fx_root.add_child(_pollen_particles)

	# Warm Glowing Fireflies for Dusk/Night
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
	for i in range(28):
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
			"index": i,
		})

	# 10 Delicate 3D Storybook Butterflies for Spring & Summer clear daytime
	var wing_mesh := MeadowButterfly.wing_mesh()
	var body_mesh := MeadowButterfly.body_mesh()
	var bf_spots: Array[Vector2] = [
		Vector2(2.4, 3.2), Vector2(3.6, 5.2), Vector2(6.5, 2.8), Vector2(8.8, 3.4),
		Vector2(10.2, 5.1), Vector2(18.9, 3.6), Vector2(19.8, 5.2), Vector2(20.6, 2.9),
		Vector2(21.0, 4.4), Vector2(1.8, 5.8),
	]
	for i in range(bf_spots.size()):
		var root := Node3D.new()
		root.visible = false
		var body := MeshInstance3D.new()
		body.mesh = body_mesh
		root.add_child(body)
		var lw := MeshInstance3D.new()
		var rw := MeshInstance3D.new()
		for wing: MeshInstance3D in [lw, rw]:
			wing.mesh = wing_mesh
			root.add_child(wing)
		_fx_root.add_child(root)
		var xz := grid_to_world_xz(bf_spots[i].x, bf_spots[i].y)
		_butterflies_3d.append({
			"root": root,
			"lw": lw,
			"rw": rw,
			"base": Vector3(xz.x, sample_height(xz.x, xz.y) + rng.randf_range(0.75, 1.45), xz.y),
			"phase": rng.randf_range(0.0, TAU),
			"index": i,
		})


func _update_atmosphere(delta: float) -> void:
	# Frame-rate independent smooth exponential crossfades (gentler for seasons, responsive for daylight/weather)
	var k_sky := 1.0 - exp(-1.55 * delta)
	var k_season := 1.0 - exp(-1.15 * delta)
	_night_blend = lerpf(_night_blend, 1.0 if _target_daylight == "night" else 0.0, k_sky)
	_dusk_blend  = lerpf(_dusk_blend,  1.0 if _target_daylight == "dusk" else 0.0, k_sky)
	_rain_blend  = lerpf(_rain_blend,  1.0 if _target_weather == "rain" else 0.0, k_sky)
	var target_snow: float = 0.78 if _target_weather == "snow" else 0.0
	_snow_blend  = lerpf(_snow_blend, target_snow, k_sky)
	_spring_blend = lerpf(_spring_blend, 1.0 if _target_season == "spring" else 0.0, k_season)
	_summer_blend = lerpf(_summer_blend, 1.0 if _target_season == "summer" else 0.0, k_season)
	_autumn_blend = lerpf(_autumn_blend, 1.0 if _target_season == "autumn" else 0.0, k_season)
	_winter_blend = lerpf(_winter_blend, 1.0 if _target_season == "winter" else 0.0, k_season)

	# Normalized 4-season weights so direct transitions (e.g. autumn <-> winter) never dip through spring
	var w_sum := maxf(_spring_blend + _summer_blend + _autumn_blend + _winter_blend, 0.0001)
	var ws := _spring_blend / w_sum
	var wu := _summer_blend / w_sum
	var wa := _autumn_blend / w_sum
	var ww := _winter_blend / w_sum
	var daylight := clampf(1.0 - _night_blend - 0.55 * _dusk_blend, 0.0, 1.0)
	_water_cycle.advance(delta, _target_weather, wu, ww, daylight)

	# Four-season sky & horizon palettes (winter sunny is unmistakably crisp & cool even without snow)
	var day_top := Color(0.32, 0.52, 0.74) * ws + Color(0.22, 0.48, 0.78) * wu + Color(0.38, 0.50, 0.66) * wa + Color(0.42, 0.52, 0.64) * ww
	var day_hor := Color(0.74, 0.81, 0.78) * ws + Color(0.72, 0.84, 0.76) * wu + Color(0.84, 0.75, 0.62) * wa + Color(0.76, 0.82, 0.88) * ww

	var dusk_top := Color(0.24, 0.22, 0.42)
	var dusk_hor := Color(0.86, 0.52, 0.34)
	var night_top := Color(0.03, 0.06, 0.14)
	var night_hor := Color(0.08, 0.13, 0.22)

	var sky_top := day_top.lerp(dusk_top, _dusk_blend).lerp(night_top, _night_blend)
	var sky_hor := day_hor.lerp(dusk_hor, _dusk_blend).lerp(night_hor, _night_blend)
	if _rain_blend > 0.01:
		sky_top = sky_top.lerp(Color(0.30, 0.36, 0.42), _rain_blend * 0.65)
		sky_hor = sky_hor.lerp(Color(0.48, 0.54, 0.58), _rain_blend * 0.65)

	_sky_mat.sky_top_color = sky_top
	_sky_mat.sky_horizon_color = sky_hor
	_sky_mat.ground_horizon_color = sky_hor

	# Four-season Sun / Moon directional light (crisp cool winter, golden slanting autumn, high rich summer)
	var day_sun_col := Color(1.0, 0.93, 0.80) * ws + Color(1.0, 0.96, 0.84) * wu + Color(1.0, 0.82, 0.58) * wa + Color(0.88, 0.93, 1.0) * ww
	var sun_col := day_sun_col.lerp(Color(1.0, 0.60, 0.32), _dusk_blend).lerp(Color(0.50, 0.64, 0.88), _night_blend)
	var base_sun_energy := 1.24 * ws + 1.38 * wu + 1.20 * wa + 1.06 * ww
	var sun_energy := lerpf(base_sun_energy, 0.82, _dusk_blend)
	sun_energy = lerpf(sun_energy, 0.24, _night_blend)
	sun_energy *= (1.0 - _rain_blend * 0.38)
	sun_energy *= (1.0 - _snow_blend * 0.14)
	_sun_light.light_color = sun_col
	_sun_light.light_energy = sun_energy
	var day_pitch := -44.0 * ws - 52.0 * wu - 34.0 * wa - 30.0 * ww
	var sun_pitch := lerpf(day_pitch, -18.0, _dusk_blend)
	sun_pitch = lerpf(sun_pitch, -34.0, _night_blend)
	var day_yaw := -35.0 * ws - 41.0 * wu - 49.0 * wa - 25.0 * ww
	_sun_light.rotation_degrees = Vector3(sun_pitch, lerpf(day_yaw, -68.0, _dusk_blend), 0.0)

	var clear_light := (1.0 - _rain_blend) * (1.0 - _night_blend) * (1.0 - _snow_blend)
	_sun_light.light_volumetric_fog_energy = (0.75 + 2.45 * clear_light) * (1.15 * ws + 1.0 * wu + 1.0 * wa + 0.82 * ww)
	var toward_sun := _sun_light.global_basis.z
	var slope := Vector2(toward_sun.x, toward_sun.z) / maxf(toward_sun.y, 0.15)
	for material: ShaderMaterial in [_grove_mist, _terrain_mat]:
		material.set_shader_parameter("sun_slope", slope)
		material.set_shader_parameter("clear_light", clear_light)
	_river_mist.density = 0.024 * ws + 0.008 * wu + 0.012 * wa + 0.014 * ww + 0.035 * _rain_blend + 0.024 * _dusk_blend
	_sun_light.shadow_opacity = lerpf(0.86 * ws + 0.91 * wu + 0.86 * wa + 0.78 * ww, 0.52, _rain_blend)
	_env_res.ambient_light_energy = lerpf(0.64 - 0.06 * ww, 0.24, _night_blend)
	_env_res.adjustment_saturation = 0.94 * ws + 1.00 * wu + 0.98 * wa + 0.74 * ww
	_env_res.volumetric_fog_albedo = sky_hor
	var base_vol_fog := 0.0014 * ws + 0.0009 * wu + 0.0015 * wa + 0.0020 * ww
	_env_res.volumetric_fog_density = lerpf(base_vol_fog, 0.0065, maxf(_rain_blend, _dusk_blend * 0.55))
	_env_res.fog_light_color = sky_hor

	# Shader uniforms
	if _terrain_mat != null:
		_terrain_mat.set_shader_parameter("season_summer", wu)
		_terrain_mat.set_shader_parameter("season_autumn", wa)
		_terrain_mat.set_shader_parameter("season_winter", ww)
		_terrain_mat.set_shader_parameter("snow_amount", _water_cycle.snow)
		_terrain_mat.set_shader_parameter("wetness", _water_cycle.wetness)
		_terrain_mat.set_shader_parameter("standing_water", _water_cycle.puddles)
		_terrain_mat.set_shader_parameter("rainfall", _rain_blend)
		_terrain_mat.set_shader_parameter("water_level", stream_level())
	# Outdoor materials are shared by GLB instances. Skip uniform writes at equilibrium.
	var cover := Vector3(_water_cycle.snow, _water_cycle.wetness, stream_level())
	if cover != _applied_cover or _applied_surface_count != _lib.weather_materials.size():
		_applied_cover = cover
		_applied_surface_count = _lib.weather_materials.size()
		for surface in _lib.weather_materials:
			surface.set_shader_parameter("wetness", cover.y)
			surface.set_shader_parameter("snow_amount", cover.x)
			surface.set_shader_parameter("water_level", cover.z)
	if _water_mat != null:
		_water_mat.set_shader_parameter("rainfall", _rain_blend)
		_water_mat.set_shader_parameter("rise", _water_cycle.rise())
		_water_mat.set_shader_parameter("runoff", _water_cycle.runoff)
		_water_mat.set_shader_parameter("flow_time", _water_cycle.flow_time)
		_water_mat.set_shader_parameter("dusk_factor", _dusk_blend)
		_water_mat.set_shader_parameter("night_factor", _night_blend)

	_drift_leaves(wa)
	# Dirty-checked seasonal prop transforms (zero wasted scene-tree updates when season is steady)
	var season_sig := Vector4(ws, wu, wa, ww)
	if season_sig.distance_squared_to(_last_season_visual) > 0.000001:
		_last_season_visual = season_sig
		var wf_scale_y := 1.12 * ws + 0.85 * wu + 0.46 * wa
		var wf_scale_xz := 1.07 * ws + 0.94 * wu + 0.66 * wa
		for entry in _wildflower_nodes:
			var wf: Node3D = entry["node"]
			if is_instance_valid(wf):
				var bs: Vector3 = entry["base_scale"]
				var bloom := smoothstep(0.05, 0.95, ws) if entry.get("spring_only", false) else 1.0
				wf.visible = wf_scale_y * bloom > 0.08
				if wf.visible:
					wf.scale = Vector3(bs.x * wf_scale_xz, bs.y * wf_scale_y, bs.z * wf_scale_xz) * bloom

		# Fallen leaves fade smoothly in/out via gentle transparency instead of a 1-frame pop
		var fallen_w := smoothstep(0.08, 0.72, wa + ww)
		for fl in _fallen_leaves_nodes:
			if is_instance_valid(fl):
				fl.visible = fallen_w > 0.01
				fl.transparency = 1.0 - fallen_w

		# Autumn ripe berry plumpness (visual polish only; stock visibility stays backend-driven)
		var berry_scale := 1.0 + 0.12 * wa - 0.12 * ww
		for info in _place_nodes.values():
			if info is Dictionary and info.get("kind", "") == "food":
				for bm in info.get("berry_meshes", []):
					if is_instance_valid(bm):
						(bm as Node3D).scale = Vector3.ONE * berry_scale

	# Dynamic cottage & lantern night glow
	var lamp_power := maxf(_night_blend, _dusk_blend * 0.72)
	var cottage_power := 1.0 if _cottage_lamp_on else lamp_power
	var need_lamps := lamp_power > 0.01 or cottage_power > 0.01
	if need_lamps or _lamps_lit:
		_lamps_lit = need_lamps
		var flicker := 0.92 + 0.08 * sin(_time * 8.3) * cos(_time * 5.1) if need_lamps else 0.0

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
	_snow_particles.position = Vector3(_cam_target.x, _cam_target.y + 10.5, _cam_target.z)
	_rain_particles.emitting = (_target_weather == "rain")
	_snow_particles.emitting = (_target_weather == "snow")
	if _pollen_particles != null:
		_pollen_particles.position = Vector3(_cam_target.x, _cam_target.y + 2.4, _cam_target.z)
		_pollen_particles.amount_ratio = ws + 0.55 * wu + 0.27 * wa
		_pollen_particles.emitting = (_target_weather == "clear" and _night_blend < 0.45 and ww < 0.55)

	# 3D Butterflies fade smoothly in/out in clear daytime during Spring (most) & Summer
	var bf_active := (_target_weather == "clear" and _night_blend < 0.25 and _dusk_blend < 0.45 and (ws + wu) > 0.35)
	_bf_fade = lerpf(_bf_fade, 1.0 if bf_active else 0.0, 1.0 - exp(-2.8 * delta))
	var bf_limit := _butterflies_3d.size() if ws >= wu else int(ceil(_butterflies_3d.size() * 0.6))
	for bf in _butterflies_3d:
		var root: Node3D = bf["root"]
		if not is_instance_valid(root):
			continue
		var idx: int = int(bf["index"])
		var vis := _bf_fade > 0.02 and idx < bf_limit
		root.visible = vis
		if vis:
			var base: Vector3 = bf["base"]
			var ph: float = bf["phase"]
			var next_pos := base + Vector3(sin(_time * 0.72 + ph) * 1.65, sin(_time * 2.1 + ph * 1.7) * 0.32, cos(_time * 0.64 + ph * 1.2) * 1.45)
			var delta_p := next_pos - root.position
			if Vector2(delta_p.x, delta_p.z).length_squared() > 0.00005:
				root.rotation.y = lerp_angle(root.rotation.y, atan2(delta_p.x, delta_p.z), 1.0 - exp(-6.0 * delta))
			root.position = next_pos
			root.scale = Vector3.ONE * _bf_fade * (0.67 + 0.14 * sin(ph))
			root.rotation.x = 0.13 * cos(_time * 2.1 + ph)
			var flap := 0.50 + 0.78 * sin(_time * (27.0 + 2.0 * cos(ph)) + ph * 3.0)
			(bf["lw"] as Node3D).basis = Basis(Vector3.BACK, -flap).scaled_local(Vector3(-1, 1, 1))
			(bf["rw"] as Node3D).rotation.z = flap

	# Fireflies fade smoothly in/out (peak Summer dusk/night, moderate Spring, sparse Autumn, hidden Winter)
	var ff_season_ok := ww < 0.45
	var ff_visible := (lamp_power > 0.25 and _target_weather != "rain" and _target_weather != "snow" and ff_season_ok)
	_ff_fade = lerpf(_ff_fade, 1.0 if ff_visible else 0.0, 1.0 - exp(-2.4 * delta))
	var ff_limit := 28 if wu > 0.5 else (16 if ws > 0.5 else 8)
	var ff_scale_boost := 1.18 if wu > 0.5 else 0.92
	for ff in _fireflies:
		var mi: MeshInstance3D = ff["node"]
		if not is_instance_valid(mi):
			continue
		var idx: int = int(ff["index"])
		var vis := _ff_fade > 0.02 and idx < ff_limit
		mi.visible = vis
		if vis:
			var base: Vector3 = ff["base"]
			var ph: float = ff["phase"]
			mi.position = base + Vector3(sin(_time * 0.9 + ph) * 1.1, sin(_time * 1.7 + ph * 2.0) * 0.35, cos(_time * 0.8 + ph) * 1.1)
			var pulse := (0.55 + 0.45 * sin(_time * 3.2 + ph * 3.0)) * ff_scale_boost * _ff_fade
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

	_meeting_spot_ring = _make_ring_mesh(0.92, 1.06, Color(0.96, 0.88, 0.62, 0.34))
	_meeting_spot_ring.visible = false
	_overlay_root.add_child(_meeting_spot_ring)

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


# Trail is a 2D-only overlay. In 3D, hoof contacts leave marks on the terrain.
func set_overlays(grid_on: bool, vision_on: bool, _trail_on: bool, hazards_on: bool) -> void:
	_show_grid = grid_on
	_show_vision = vision_on
	_show_hazards = hazards_on
	if _grid_mesh != null:
		_grid_mesh.visible = _show_grid
	if _vision_ring != null:
		_vision_ring.visible = _show_vision
	_update_cell_rings()


func set_selected_cell(cell: Vector2i) -> void:
	_selected_cell = cell
	if _selection_ring != null and cell.x >= 0 and cell.y >= 0:
		_selection_ring.position = grid_to_world_3d(float(cell.x), float(cell.y), 0.12)
	_update_cell_rings()


func _update_cell_rings() -> void:
	# Keep free observation clear. Visitor tools still need a pointing aid.
	if _selection_ring != null:
		_selection_ring.visible = _show_grid and _selected_cell.x >= 0 and _selected_cell.y >= 0
	if _hover_ring != null:
		_hover_ring.visible = (_show_grid or not left_drag_pan_enabled) and _hovered_cell.x >= 0 and _hovered_cell.y >= 0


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
	if _audio != null:
		if kind == "call":
			_audio.play_action_sfx("visitor_call", spot_pos + Vector3(0.0, 0.8, 0.0))
		elif kind == "offer-food":
			_audio.play_action_sfx("visitor_offer", spot_pos + Vector3(0.0, 0.3, 0.0))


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
			var raw_n: Variant = _offer_nodes[key]
			if is_instance_valid(raw_n):
				(raw_n as Node3D).queue_free()
			_offer_nodes.erase(key)


func _build_keepsake_node(kind: String) -> Node3D:
	var holder := Node3D.new()
	# Delicate mossy base speck
	var moss_mesh := CylinderMesh.new()
	moss_mesh.top_radius = 0.22
	moss_mesh.bottom_radius = 0.25
	moss_mesh.height = 0.025
	var moss_mat := StandardMaterial3D.new()
	moss_mat.albedo_color = Color(0.30, 0.44, 0.24)
	moss_mat.roughness = 0.86
	moss_mesh.material = moss_mat
	var moss_mi := MeshInstance3D.new()
	moss_mi.mesh = moss_mesh
	holder.add_child(moss_mi)

	if kind == "pinecone":
		var cone_mat := StandardMaterial3D.new()
		cone_mat.albedo_color = Color(0.46, 0.30, 0.18)
		cone_mat.emission_enabled = true
		cone_mat.emission = Color(0.65, 0.42, 0.20)
		cone_mat.emission_energy_multiplier = 0.35
		cone_mat.roughness = 0.72
		var tiers: Array[Vector3] = [
			Vector3(0.13, 0.14, 0.08),
			Vector3(0.11, 0.15, 0.16),
			Vector3(0.08, 0.12, 0.23),
		]
		for tier in tiers:
			var sm := SphereMesh.new()
			sm.radius = tier.x
			sm.height = tier.y
			sm.material = cone_mat
			var mi := MeshInstance3D.new()
			mi.mesh = sm
			mi.position = Vector3(0.0, tier.z, 0.0)
			mi.rotation_degrees = Vector3(16.0, 0.0, 12.0)
			holder.add_child(mi)
	elif kind == "pebble":
		var stone_mesh := SphereMesh.new()
		stone_mesh.radius = 0.17
		stone_mesh.height = 0.18
		var stone_mat := StandardMaterial3D.new()
		stone_mat.albedo_color = Color(0.66, 0.74, 0.72)
		stone_mat.emission_enabled = true
		stone_mat.emission = Color(0.74, 0.84, 0.82)
		stone_mat.emission_energy_multiplier = 0.38
		stone_mat.roughness = 0.24
		stone_mat.metallic = 0.08
		stone_mesh.material = stone_mat
		var stone_mi := MeshInstance3D.new()
		stone_mi.mesh = stone_mesh
		stone_mi.scale = Vector3(1.22, 0.56, 0.96)
		stone_mi.position = Vector3(0.0, 0.075, 0.0)
		holder.add_child(stone_mi)
	else:
		# Delicate storybook wildflower blossom (cream-gold petals + sunlit heart)
		var stem_mesh := CylinderMesh.new()
		stem_mesh.top_radius = 0.016
		stem_mesh.bottom_radius = 0.020
		stem_mesh.height = 0.22
		var stem_mat := StandardMaterial3D.new()
		stem_mat.albedo_color = Color(0.32, 0.50, 0.24)
		stem_mat.roughness = 0.75
		stem_mesh.material = stem_mat
		var stem_mi := MeshInstance3D.new()
		stem_mi.mesh = stem_mesh
		stem_mi.position = Vector3(0.0, 0.11, 0.0)
		stem_mi.rotation_degrees = Vector3(18.0, 0.0, 10.0)
		holder.add_child(stem_mi)

		var petal_mesh := SphereMesh.new()
		petal_mesh.radius = 0.068
		petal_mesh.height = 0.055
		var petal_mat := StandardMaterial3D.new()
		petal_mat.albedo_color = Color(0.99, 0.94, 0.76)
		petal_mat.emission_enabled = true
		petal_mat.emission = Color(1.0, 0.90, 0.62)
		petal_mat.emission_energy_multiplier = 0.52
		petal_mat.roughness = 0.40
		petal_mesh.material = petal_mat
		var blossom := Node3D.new()
		blossom.position = Vector3(0.03, 0.22, 0.04)
		for p_i in range(5):
			var ang: float = float(p_i) / 5.0 * TAU
			var p_mi := MeshInstance3D.new()
			p_mi.mesh = petal_mesh
			p_mi.position = Vector3(cos(ang) * 0.085, 0.0, sin(ang) * 0.085)
			blossom.add_child(p_mi)
		var heart_mesh := SphereMesh.new()
		heart_mesh.radius = 0.052
		heart_mesh.height = 0.06
		var heart_mat := StandardMaterial3D.new()
		heart_mat.albedo_color = Color(0.96, 0.74, 0.24)
		heart_mat.emission_enabled = true
		heart_mat.emission = Color(1.0, 0.80, 0.30)
		heart_mat.emission_energy_multiplier = 0.65
		heart_mesh.material = heart_mat
		var heart_mi := MeshInstance3D.new()
		heart_mi.mesh = heart_mesh
		blossom.add_child(heart_mi)
		holder.add_child(blossom)

	return holder


func _sync_keepsakes(keepsakes: Array) -> void:
	var seen: Dictionary = {}
	var slot_by_cell: Dictionary = {}
	var fan_offsets: Array[Vector3] = [
		Vector3(0.68, 0.03, 0.72),
		Vector3(-0.62, 0.03, 0.76),
		Vector3(0.84, 0.03, -0.35),
		Vector3(-0.76, 0.03, -0.40),
	]
	for raw in keepsakes:
		if not (raw is Dictionary):
			continue
		var ks: Dictionary = raw
		var raw_id: Variant = ks.get("id", "")
		var kid: String = str(raw_id) if raw_id != null else ""
		if kid.is_empty():
			continue
		seen[kid] = true
		var gx: int = int(ks.get("x", 0))
		var gy: int = int(ks.get("y", 0))
		var cell_key := "%d_%d" % [gx, gy]
		var slot_idx: int = int(slot_by_cell.get(cell_key, 0))
		slot_by_cell[cell_key] = slot_idx + 1
		if not _keepsake_nodes.has(kid):
			var raw_kind: Variant = ks.get("kind", "wildflower")
			var kind: String = str(raw_kind) if raw_kind != null else "wildflower"
			var node := _build_keepsake_node(kind)
			var base_pos := grid_to_walk_3d(float(gx), float(gy))
			var off := fan_offsets[slot_idx % fan_offsets.size()]
			var wx: float = base_pos.x + off.x
			var wz: float = base_pos.z + off.z
			node.position = Vector3(wx, sample_walk_height(wx, wz) + off.y, wz)
			node.rotation.y = float(slot_idx) * 1.35
			_keepsakes_root.add_child(node)
			_keepsake_nodes[kid] = node

	for kid in _keepsake_nodes.keys():
		if not seen.has(kid):
			var raw_n: Variant = _keepsake_nodes[kid]
			if is_instance_valid(raw_n):
				(raw_n as Node3D).queue_free()
			_keepsake_nodes.erase(kid)


# ---------------------------------------------------------------------------
# Backend Snapshot Sync (CoreClient -> ForestWorld3D)
# ---------------------------------------------------------------------------

func _sync_ecology_traces(eco: Dictionary, force_seed: bool) -> void:
	var raw_trails: Array = eco.get("familiarTrails", [])
	var raw_nests: Array = eco.get("familiarNests", [])
	var sig := "%d:%d" % [raw_trails.size(), raw_nests.size()]
	if not force_seed and sig == _last_ecology_sig:
		return
	_last_ecology_sig = sig
	_familiar_trails_world.clear()
	var trail_seeds: Array = []
	for item in raw_trails:
		if item is Dictionary:
			var xz := grid_to_world_xz(float(item.get("x", 0)), float(item.get("y", 0)))
			_familiar_trails_world.append(xz)
			var visits := float(item.get("visits", 5))
			trail_seeds.append({"pos": xz, "strength": clampf(0.26 + (visits - 5.0) * 0.06, 0.26, 0.78)})
	var nest_seeds: Array = []
	for item in raw_nests:
		if item is Dictionary:
			var xz := grid_to_world_xz(float(item.get("x", 0)), float(item.get("y", 0)))
			var count := float(item.get("count", 3))
			nest_seeds.append({"pos": xz, "strength": clampf(0.45 + (count - 3.0) * 0.10, 0.45, 0.90)})
	_traces.seed_persistent_traces(trail_seeds, nest_seeds)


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
	var picked_cell := Vector2i(-1, -1)
	_sync_trace_action(snapshot, tick_num, world_data.get("agent", {}))
	if tick_num != _fawn_last_tick:
		_finish_pick()
		if not is_reset:
			picked_cell = _wild_pick_cell(snapshot, tick_num)
	_fawn_last_tick = tick_num

	if _fawn != null:
		_fawn.apply_snapshot(snapshot)
	if is_reset:
		_water_cycle = WoodlandHydrology.new()
		_traces.clear()
		_hoofprints.clear()
		_splashes.clear()
		_grass_mat.set_shader_parameter("print_count", 0)
		_water_mat.set_shader_parameter("splash_count", 0)
		for sw in _sway_nodes:
			sw.erase("tug_time")
		recenter_camera()

	# Sync Stage 5 ecologyView (botanical stages, familiar nests, familiar trails)
	var eco: Dictionary = snapshot.get("ecologyView", {})
	var ecology_stages: Dictionary = {}
	if not eco.is_empty():
		for ep in eco.get("places", []):
			if ep is Dictionary:
				ecology_stages["%d,%d" % [int(ep.get("x", 0)), int(ep.get("y", 0))]] = String(ep.get("stage", "normal"))
		_sync_ecology_traces(eco, is_reset)

	# Sync places (cottage, berry bushes, cave) using backend Chinese names & foodCycle
	var places: Array = world_data.get("places", [])
	if world_data.has("places"):
		_sync_places_from_list(places, tick_num, picked_cell, ecology_stages)

	# Sync visitor presence (3D hand lantern), leaf-bed berry offers, keepsakes, and meeting spot
	var vis: Dictionary = snapshot.get("visitorView", {})
	_sync_visitor_offers(vis.get("offers", []))
	var keepsake_list: Variant = snapshot.get("keepsakes", vis.get("keepsakes", []))
	if typeof(keepsake_list) == TYPE_ARRAY:
		_sync_keepsakes(keepsake_list as Array)
	if _meeting_spot_ring != null:
		var raw_ms: Variant = snapshot.get("meetingSpot", vis.get("meetingSpot", null))
		if typeof(raw_ms) == TYPE_DICTIONARY and (raw_ms as Dictionary).has("x") and (raw_ms as Dictionary).has("y"):
			var ms: Dictionary = raw_ms
			_meeting_spot_ring.visible = true
			_meeting_spot_ring.position = grid_to_walk_3d(float(ms["x"]), float(ms["y"])) + Vector3(0.0, 0.08, 0.0)
		else:
			_meeting_spot_ring.visible = false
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

	# Sync environment & spatial soundscape
	var sim: Dictionary = snapshot.get("simulation", {})
	_sim_paused = (not bool(sim.get("running", false))) and (not bool(sim.get("busy", false)))
	var env: Dictionary = snapshot.get("environmentView", {})
	if not env.is_empty():
		var prev_lamp: bool = _cottage_lamp_on
		_target_daylight = String(env.get("daylight", "day"))
		_target_weather = String(env.get("weather", "clear"))
		_target_season = String(env.get("season", "spring"))
		_cottage_lamp_on = bool(env.get("cottageLampOn", false))
		if _lamp_state_initialized and prev_lamp != _cottage_lamp_on:
			if _audio != null:
				_audio.play_lamp_toggle(_cottage_world_pos)
			if _cottage_lamp_on and _fawn != null and (_target_daylight != "day" or _target_weather != "clear"):
				_fawn.notify_lamp_lit(_cottage_world_pos)
		_lamp_state_initialized = true
	if _audio != null:
		_audio.update_atmosphere(_target_daylight, _target_weather, _target_season, _sim_paused)


# ---------------------------------------------------------------------------
# 3D Camera Controls & Terrain Raycast Clicking
# ---------------------------------------------------------------------------

func recenter_camera() -> void:
	_auto_follow = true
	var p := _fawn.get_world_pos() + Vector3(0.0, 0.55, 0.0) if _fawn != null else grid_to_walk_3d(2.0, 4.0)
	_cam_target = p
	_cam_target_dist = FOLLOW_DISTANCE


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
		# Follow the walk surface, including the bridge deck above the riverbed.
		var desired := _fawn.get_world_pos() + Vector3.UP * 0.69
		_cam_target = _cam_target.lerp(desired, 1.0 - exp(-6.2 * delta))
	else:
		_cam_target.y = lerpf(_cam_target.y, maxf(sample_height(_cam_target.x, _cam_target.z) + 0.45, 0.1), 1.0 - exp(-6.5 * delta))

	# Clamp camera target inside the playable forest bounds
	_cam_target.x = clampf(_cam_target.x, -2.0, float(_world_w) * TILE_SIZE + 2.0)
	_cam_target.z = clampf(_cam_target.z, -2.0, float(_world_h) * TILE_SIZE + 2.0)

	_cam_dist = lerpf(_cam_dist, _cam_target_dist, 1.0 - exp(-10.0 * delta))

	# Test the uncorrected ray so lifting never oscillates at a roof edge.
	var horizontal := Vector3(sin(_cam_yaw), 0.0, cos(_cam_yaw))
	var baseline := _cam_target + (horizontal * cos(_cam_pitch) - Vector3.UP * sin(_cam_pitch)) * _cam_dist
	var lift := 0.0
	if _auto_follow:
		for mesh in _landmark_bounds:
			var bounds := _landmark_bounds[mesh]
			if bounds.size.y > 1.2 and bounds.intersects_segment(mesh.to_local(baseline), mesh.to_local(_cam_target)) != null:
				lift = minf(0.22, 1.05 + _cam_pitch)
				break
	_clearance_lift = lerpf(_clearance_lift, lift, 1.0 - exp(-4.0 * delta))
	var pitch := _cam_pitch - _clearance_lift
	var offset := (horizontal * cos(pitch) - Vector3.UP * sin(pitch)) * _cam_dist

	_camera.look_at_from_position(_cam_target + offset, _cam_target, Vector3.UP)
	_update_sightline(delta)

	# Emit zone_changed when camera focus enters a new zone
	var focus_gx := _cam_target.x / TILE_SIZE - 0.5
	var zname := WorldCoords.zone_name_for_x(focus_gx, _is_expedition)
	if zname != _current_zone:
		_current_zone = zname
		zone_changed.emit(zname)


func _update_sightline(delta: float) -> void:
	# Manual inspection keeps the selected landmark solid.
	var eye := _camera.global_position
	var focus := _fawn.get_world_pos() + Vector3.UP * 0.72 if _fawn != null else _cam_target
	var active := _auto_follow or _cam_target.distance_squared_to(focus) < 36.0
	var k_in := 1.0 - exp(-10.0 * delta)
	var k_out := 1.0 - exp(-9.0 * delta)

	for mesh in _landmark_bounds:
		var bounds := _landmark_bounds[mesh]
		var cur_fade: float = float(_landmark_fades.get(mesh, 0.0))
		var margin := 0.72 if cur_fade > 0.05 else 0.48
		var blocked := false
		if _auto_follow:
			var local_eye := mesh.to_local(eye)
			var local_focus := mesh.to_local(focus)
			var grown := bounds.grow(margin)
			blocked = grown.has_point(local_eye) or grown.intersects_segment(local_eye, local_focus) != null
		var target := 1.0 if blocked else 0.0
		var next_fade := lerpf(cur_fade, target, k_in if blocked else k_out)
		if absf(next_fade - target) < 0.004:
			next_fade = target
		if next_fade != cur_fade:
			_landmark_fades[mesh] = next_fade
			mesh.transparency = next_fade
			mesh.visible = next_fade < 1.0

	var reach_squared := (_cam_dist + 10.0) * (_cam_dist + 10.0)
	var lens_pad := 1.55
	for group in _tree_groups:
		var bounds: AABB = group["bounds"]
		var cur_fade: float = float(group["fade"])
		var blocked := false
		if active and bounds.get_center().distance_squared_to(focus) < reach_squared:
			var crown := bounds
			crown.position.y += bounds.size.y * 0.30
			crown.size.y *= 0.70
			var trunk := AABB(bounds.get_center() - Vector3(0.45, bounds.size.y * 0.5, 0.45),
				Vector3(0.9, bounds.size.y, 0.9))
			var margin := 0.55 if cur_fade > 0.05 else 0.32
			var cg := crown.grow(margin)
			var tg := trunk.grow(margin)
			# Also fade when zooming in places the camera lens inside or right next to a branch/trunk.
			blocked = (cg.has_point(eye) or tg.has_point(eye)
				or cg.grow(lens_pad).has_point(eye)
				or cg.intersects_segment(eye, focus) != null
				or tg.intersects_segment(eye, focus) != null)
		var target := 1.0 if blocked else 0.0
		var next_fade := lerpf(cur_fade, target, k_in if blocked else k_out)
		if absf(next_fade - target) < 0.004:
			next_fade = target
		if next_fade != cur_fade:
			group["fade"] = next_fade
			var tr := next_fade * 0.84
			for raw_mesh in (group["meshes"] as Array):
				var mesh: MeshInstance3D = raw_mesh as MeshInstance3D
				if is_instance_valid(mesh):
					mesh.transparency = tr
					mesh.set_instance_shader_parameter("sightline_fade", next_fade)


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
	for i in range(1, 56):
		var t := float(i) * 2.2
		var p := origin + dir * t
		var diff := p.y - sample_height(p.x, p.z)
		if diff <= 0.0 and prev_diff >= 0.0:
			var lo := t_prev
			var hi := t
			for _b in range(7):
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
			_cam_target_dist = clampf(_cam_target_dist / mag.factor, 5.2, 26.0)
		return

	if event is InputEventMouseButton:
		var mb := event as InputEventMouseButton
		if mb.button_index == MOUSE_BUTTON_WHEEL_UP and mb.pressed:
			_cam_target_dist = clampf(_cam_target_dist - 1.5, 5.2, 26.0)
			return
		elif mb.button_index == MOUSE_BUTTON_WHEEL_DOWN and mb.pressed:
			_cam_target_dist = clampf(_cam_target_dist + 1.5, 5.2, 26.0)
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
			_cam_pitch = clampf(_cam_pitch - delta_m.y * 0.0055, -1.05, -0.28)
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
					_hover_ring.position = grid_to_world_3d(float(cell.x), float(cell.y), 0.10)
					cell_hovered.emit(cell.x, cell.y)
				_update_cell_rings()


# ---------------------------------------------------------------------------
# Frame Loop
# ---------------------------------------------------------------------------

func _process(delta: float) -> void:
	if not visible:
		return
	var dt := minf(delta, 0.05)
	_time += dt
	_update_atmosphere(delta)
	_update_contacts(dt)
	_update_foliage_sway(dt)
	_update_critters(dt)
	_update_visitor_presence(dt)
	_update_camera(dt)

	if _vision_ring != null and _vision_ring.visible and _fawn != null:
		_vision_ring.position = _fawn.get_world_pos() + Vector3(0.0, 0.14, 0.0)

	# Animate visitor pulse rings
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
