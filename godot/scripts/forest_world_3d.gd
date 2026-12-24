class_name ForestWorld3D
extends Node3D

# True 3D Forward+ woodland world for DeerLive (林间小鹿).
# Loads 15 .glb models and 5 1K PBR terrain textures at runtime via Model3DLibrary,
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
		if not value:
			_clear_camera_drag()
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
var _pending_hurt: Dictionary = {}
const Lynx = preload("res://scripts/woodland_lynx.gd")
var _lynx: Lynx
const Botany = preload("res://scripts/woodland_botany.gd")
var _botany: Botany = Botany.new()
var _scars: Dictionary = {}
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
var _has_clock_view: bool = false
var _clock_manual_override: bool = false
var _target_solar_elev: float = 0.65
var _target_hour_of_day: float = 10.0
var _solar_elev: float = 0.65
var _hour_of_day: float = 10.0
var _last_eco_tick: int = -1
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
var _claw_slashes: Array[Dictionary] = []
var _claw_slash_tex: ImageTexture
var _claw_slash_mesh: QuadMesh
class SwayEntry:
	var node: Node3D
	var pos: Vector3
	var base_rot: Vector3
	var amp: float
	var freq: float
	var phase: float
	var tug_time: float = -1.0

var _sway_nodes: Array[SwayEntry] = []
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
var _bf_hidden_all: bool = false
var _ff_hidden_all: bool = false
var _last_season_visual: Vector4 = Vector4(-1.0, -1.0, -1.0, -1.0)
var _last_atmo_sig: Array[float] = []
var _last_foliage_weather: Vector4 = Vector4(-1.0, -1.0, -1.0, -1.0)
var _last_foliage_season: Vector4 = Vector4(-1.0, -1.0, -1.0, -1.0)
var _last_foliage_mat_count: int = -1
var _last_grass_body: Vector2 = Vector2(-9999.0, -9999.0)
var _last_emitter_pos: Vector3 = Vector3(-9999.0, -9999.0, -9999.0)
var _last_sightline_eye: Vector3 = Vector3(-9999.0, -9999.0, -9999.0)
var _last_sightline_focus: Vector3 = Vector3(-9999.0, -9999.0, -9999.0)
var _last_sightline_auto: bool = true
var _sightline_settling: bool = true
var _last_offers_sig: String = ""
var _last_keepsakes_sig: String = ""
var _hitstop_timer: float = 0.0
var _shake_timer: float = 0.0
var _shake_duration: float = 0.26
var _shake_amp: float = 0.0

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
var _cam_attrs: CameraAttributesPractical
var _cinema_cam: bool = false
var _cam_target: Vector3 = Vector3(10.0, 0.4, 12.0)
# A slight diagonal keeps the muzzle visible on north/south paths.
const DEFAULT_CAM_YAW := 0.43
const DEFAULT_CAM_PITCH := -0.36
const FOLLOW_HEIGHT := 0.69
var _cam_yaw: float = DEFAULT_CAM_YAW
var _cam_pitch: float = DEFAULT_CAM_PITCH
var _clearance_lift := 0.0
var _tree_bounds: Dictionary[MeshInstance3D, AABB] = {}
var _tree_groups: Array[Dictionary] = []
var _landmark_bounds: Dictionary[MeshInstance3D, AABB] = {}
var _landmark_fades: Dictionary[MeshInstance3D, float] = {}
const FOLLOW_DISTANCE := 9.25
var _cam_dist: float = FOLLOW_DISTANCE
var _cam_target_dist: float = FOLLOW_DISTANCE
var _auto_follow: bool = true
var _recenter_guard: float = 0.0
var _is_left_dragging: bool = false
var _is_orbit_dragging: bool = false
var _drag_moved: bool = false
var _drag_start_pos: Vector2 = Vector2.ZERO
var _last_mouse_pos: Vector2 = Vector2.ZERO

var _time: float = 0.0


const Solids = preload("res://scripts/woodland_solids.gd")
var solids: Solids = Solids.new()
var _solids_dirty: bool = true
var _passage: Dictionary = {}
var _woodland: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(ProjectSettings.globalize_path("res://").path_join("../src/world/woodland.json")))
var _layout: Dictionary = {}
var _wet_bank: Vector2 = Vector2(19.5, 13.5)
var _home_cell: Vector2
var _cave_cell: Vector2
var _pine_cell: Vector2
var _meadow_cell: Vector2
var _stream_cell: Vector2
var _crossing_cell: Vector2
var _pond_cell: Vector2
var _bend_phase: float = 0.0
var _path_origin: Vector2 = Vector2(4.0,9.15)
var _path_span: Vector2 = Vector2.ZERO
var _light_quality: bool = false
var _grass_groups: Array[MultiMesh] = []
var _understory: Array[MultiMeshInstance3D] = []


func _scale_forest() -> void:
	# Stay sharp on Retina while bounding extreme physical pixel counts for smooth frame pacing.
	var viewport: Viewport = get_viewport()
	var size: Vector2i = get_window().size
	var pixels: float = maxf(1.0, size.x * size.y)
	var budget: float = 1450000.0 if _light_quality else 3200000.0
	var scale_3d: float = clampf(sqrt(budget / pixels), 0.60 if _light_quality else 0.86, 0.78 if _light_quality else 1.0)
	if not is_equal_approx(viewport.scaling_3d_scale, scale_3d):
		viewport.scaling_3d_scale = scale_3d


func _set_understory_range(patch: MultiMeshInstance3D) -> void:
	patch.visibility_range_end = 30.0 if _light_quality else 44.0
	patch.visibility_range_end_margin = 5.0
	patch.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF


func set_light_quality(light: bool) -> void:
	_light_quality = light
	_env_res.ssao_enabled = not light
	_env_res.ssil_enabled = false
	_env_res.ssr_enabled = false
	_env_res.volumetric_fog_enabled = not light
	_env_res.glow_enabled = not light
	if _cam_attrs != null:
		_cam_attrs.dof_blur_far_enabled = (not light) and _cinema_cam
		_cam_attrs.dof_blur_near_enabled = (not light) and _cinema_cam
	RenderingServer.directional_shadow_atlas_set_size(1024 if light else 2048, true)
	# A single post-process edge pass avoids multisampling the forest's alpha-cutout layers.
	get_viewport().screen_space_aa = Viewport.SCREEN_SPACE_AA_DISABLED if light else Viewport.SCREEN_SPACE_AA_SMAA
	_scale_forest()
	_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_ORTHOGONAL if light else DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
	_sun_light.directional_shadow_blend_splits = not light
	_sun_light.directional_shadow_max_distance = 28.0 if light else 58.0
	if _rain_particles != null:
		_rain_particles.amount_ratio = 0.6 if light else 1.0
		_snow_particles.amount_ratio = 0.6 if light else 1.0
	for patch in _understory:
		_set_understory_range(patch)
	for patch in _grass_groups:
		patch.visible_instance_count = ceili(patch.instance_count * 0.48) if light else -1


func setup(ui_font: Font, light: bool = false) -> void:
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
	get_viewport().size_changed.connect(_scale_forest)
	set_light_quality(light)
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
	if not _layout.is_empty():
		var z: float = wz - (_crossing_cell.y + 0.5) * TILE_SIZE
		var length_z: float = maxf(1.0, (_pond_cell.y - _stream_cell.y) * TILE_SIZE)
		return (_stream_cell.x + 0.5) * TILE_SIZE + 1.15 * sin(z * 2.8 / length_z) * cos(z * 0.12 + _bend_phase)
	# Keep the meander inside the logical stream column, even at the southern bend.
	return 5.5 * TILE_SIZE + sin(wz * 0.145 + 0.4) * 0.86 + cos(wz * 0.072 - 0.3) * 0.28


func stream_half_width(wz: float) -> float:
	if not _layout.is_empty():
		var dz: float = wz - (_pond_cell.y + 0.5) * TILE_SIZE
		return 2.12 + 0.22 * sin(wz * 0.32 + _bend_phase) + 1.22 * exp(-dz * dz / 14.0)
	return 2.65 + 0.45 * sin(wz * 0.19 + 1.1)


func sample_height(wx: float, wz: float) -> float:
	var gx := wx / TILE_SIZE - 0.5
	var gy := wz / TILE_SIZE - 0.5

	# Gentle natural woodland base undulation
	var h := 0.38
	h += 0.24 * sin(wx * 0.095 + 0.3) * cos(wz * 0.115 - 0.2)
	h += 0.11 * sin(wx * 0.23 - wz * 0.19 + 1.2)

	if _layout.is_empty():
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

	else:
		var cell: Vector2 = Vector2(gx, gy)
		h += smoothstep(_stream_cell.x + 1.0, _pine_cell.x, gx) * 0.84
		var ridge: Vector2 = cell - _cave_cell + Vector2(0,1.3)
		h += 2.12 * exp(-ridge.length_squared() / 4.5)
		h += 0.83 * exp(-cell.distance_squared_to(_meadow_cell) / 11.0)
		h = lerpf(0.41, h, smoothstep(1.05, 2.6, cell.distance_to(_home_cell)))
		h = lerpf(2.50, h, smoothstep(0.58, 1.6, cell.distance_to(_cave_cell)))

	# 5. Sunken stream channel carved cleanly through zone 2 (gx ~ 4.8)
	var scx := stream_center_x(wz)
	var hw := stream_half_width(wz)
	var dist_stream := absf(wx - scx)
	var carve := 1.0 - smoothstep(hw * 0.35, hw * 1.65, dist_stream)
	h = lerpf(h, -1.02 + 0.08 * sin(wz * 0.45), carve)
	# A shallow shelf joins the wetland food patch to the shore, also at high water.
	var bank_distance: float = Vector2(wx,wz).distance_squared_to(_wet_bank)
	if bank_distance < 4.84:
		h = lerpf(maxf(h, 0.035), h, smoothstep(0.81,4.84,bank_distance))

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
	if not _layout.is_empty():
		w_pine = 1.0 - smoothstep(1.2, 3.0, absf(gx - _pine_cell.x - 0.75))
		w_forest = smoothstep(_stream_cell.x, _stream_cell.x + 2.0, gx) * (1.0 - smoothstep(_cave_cell.x, _meadow_cell.x, gx))
	w_forest = maxf(w_forest - w_pine * 0.72, 0.0)
	var w_meadow := clampf(1.0 - w_pebble - w_pine - w_forest, 0.0, 1.0)

	# Keep highland flower meadow lush and grassy
	var highland := smoothstep(18.0, 19.8, gx)
	if not _layout.is_empty():
		highland = 1.0 - smoothstep(1.0, 4.0, Vector2(gx, wz / TILE_SIZE - 0.5).distance_to(_meadow_cell))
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
	_env_res.ambient_light_energy = 0.34
	_env_res.tonemap_mode = Environment.TONE_MAPPER_AGX
	_env_res.tonemap_exposure = 0.98
	_env_res.tonemap_white = 4.0
	_env_res.ssao_enabled = true
	_env_res.ssao_radius = 0.85
	_env_res.ssao_intensity = 1.35
	_env_res.ssao_detail = 0.6
	_env_res.ssao_horizon = 0.08
	_env_res.ssil_enabled = false
	_env_res.ssil_radius = 3.6
	_env_res.ssil_intensity = 0.38
	_env_res.ssil_normal_rejection = 0.88
	_env_res.ssr_enabled = false
	_env_res.ssr_max_steps = 48
	_env_res.ssr_fade_in = 0.15
	_env_res.ssr_fade_out = 1.6
	_env_res.ssr_depth_tolerance = 0.25
	_env_res.glow_enabled = true
	_env_res.glow_normalized = true
	_env_res.glow_intensity = 0.28
	_env_res.glow_bloom = 0.05
	_env_res.glow_hdr_threshold = 1.35
	_env_res.volumetric_fog_enabled = true
	_env_res.volumetric_fog_density = 0.0010
	_env_res.volumetric_fog_albedo = Color(0.74, 0.81, 0.78)
	_env_res.fog_enabled = true
	_env_res.fog_mode = Environment.FOG_MODE_DEPTH
	_env_res.fog_depth_begin = 34.0
	_env_res.fog_depth_end = 115.0
	_env_res.fog_depth_curve = 1.35
	_env_res.fog_light_color = Color(0.74, 0.81, 0.78)
	_env_res.adjustment_enabled = true
	_env_res.adjustment_brightness = 1.0
	_env_res.adjustment_contrast = 1.12
	_env_res.adjustment_saturation = 1.04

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
	_sun_light.shadow_blur = 1.25
	_sun_light.shadow_bias = 0.035
	_sun_light.shadow_normal_bias = 1.15
	_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
	_sun_light.directional_shadow_blend_splits = true
	_sun_light.directional_shadow_max_distance = 58.0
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
	_env_res.volumetric_fog_length = 64.0
	_env_res.volumetric_fog_anisotropy = 0.52
	_env_res.volumetric_fog_detail_spread = 1.6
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
	_static_props_root.add_child(volume)


func _setup_camera() -> void:
	_camera = Camera3D.new()
	_camera.name = "ForestCamera3D"
	_camera.fov = 38.0
	_camera.near = 0.15
	_camera.far = 220.0
	_cam_attrs = CameraAttributesPractical.new()
	_cam_attrs.dof_blur_far_enabled = false
	_cam_attrs.dof_blur_far_distance = FOLLOW_DISTANCE + 5.5
	_cam_attrs.dof_blur_far_transition = 6.5
	_cam_attrs.dof_blur_amount = 0.095
	_cam_attrs.dof_blur_near_enabled = false
	_camera.attributes = _cam_attrs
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

	_init_terrain_material()
	terrain_mi.material_override = _terrain_mat
	_static_props_root.add_child(terrain_mi)


func _init_terrain_material() -> void:
	_terrain_mat = ShaderMaterial.new()
	_terrain_mat.shader = load("res://shaders/terrain_3d.gdshader")
	_terrain_mat.set_shader_parameter("tex_meadow", _lib.load_terrain_texture("terrain_meadow_grass"))
	_terrain_mat.set_shader_parameter("tex_forest", _lib.load_terrain_texture("terrain_forest_floor"))
	_terrain_mat.set_shader_parameter("tex_pine",   _lib.load_terrain_texture("terrain_pine_needles"))
	_terrain_mat.set_shader_parameter("tex_pebble", _lib.load_terrain_texture("terrain_riverbed_pebbles"))
	_terrain_mat.set_shader_parameter("tex_rock",   _lib.load_terrain_texture("terrain_mossy_rock"))
	_terrain_mat.set_shader_parameter("water_level", WATER_LEVEL)
	_terrain_mat.set_shader_parameter("path_start", _path_origin)
	_terrain_mat.set_shader_parameter("path_span", _path_span)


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
	_static_props_root.add_child(water_mi)


# ---------------------------------------------------------------------------
# Static Woodland Dressing (All Environment .glb Models)
# ---------------------------------------------------------------------------

func _place_model(model_name: String, parent: Node3D, wx: float, wz: float, yaw_deg: float, scale_factor: float = 1.0, sink: float = 0.10, cast_shadows: bool = true, height_stretch: float = 1.0) -> Node3D:
	if parent == _static_props_root and (model_name.ends_with("_tree_3d") or model_name == "moss_stump_3d") and not _layout.is_empty():
		var cell: Vector2 = Vector2(wx,wz) / TILE_SIZE - Vector2(0.5,0.5)
		if cell.distance_to(_home_cell) < 1.52 or cell.distance_to(_cave_cell) < 1.26 or sample_height(wx,wz) <= WATER_LEVEL:
			return null
	# Reserve the actual step/forage point in every cell for the animal.
	if parent == _static_props_root and (model_name.ends_with("_tree_3d") or model_name in ["moss_stump_3d", "lantern_post_3d"]):
		var center: Vector2 = grid_to_world_xz(floorf(wx/TILE_SIZE), floorf(wz/TILE_SIZE))
		var offset: Vector2 = Vector2(wx,wz) - center
		var clearance: float = 1.1
		if model_name.ends_with("_tree_3d"):
			var trunk: float = 1.1 if model_name == "oak_tree_3d" else (0.79 if model_name == "willow_tree_3d" else 0.48)
			clearance = trunk * scale_factor + 0.98
		elif model_name == "moss_stump_3d":
			clearance = 1.64
		if offset.length() < clearance:
			offset = (offset.normalized() if not offset.is_zero_approx() else Vector2.RIGHT) * clearance
			wx = center.x + offset.x
			wz = center.y + offset.y
	var inst: Node3D = _lib.instantiate(model_name)
	if inst == null:
		return null
	var wy := sample_height(wx, wz) - sink
	inst.position = Vector3(wx, wy, wz)
	inst.rotation_degrees = Vector3(0.0, yaw_deg, 0.0)
	inst.scale = Vector3(scale_factor, scale_factor * height_stretch, scale_factor)
	parent.add_child(inst)
	if parent == _static_props_root:
		if model_name.ends_with("_tree_3d"):
			var bark: float = 1.1 if model_name == "oak_tree_3d" else (0.79 if model_name == "willow_tree_3d" else 0.48)
			inst.set_meta("solid_radius", bark)
		elif model_name == "moss_stump_3d":
			inst.set_meta("solid_radius", 0.56)
		elif model_name == "lantern_post_3d":
			inst.set_meta("solid_radius", 0.19)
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
			var center: Vector3 = merged_bounds.get_center()
			if model_name != "pine_tree_3d":
				_drift_origins.append(center + Vector3.UP * merged_bounds.size.y * 0.19)
			var crown: AABB = merged_bounds
			crown.position.y += merged_bounds.size.y * 0.30
			crown.size.y *= 0.70
			var trunk: AABB = AABB(center - Vector3(0.45, merged_bounds.size.y * 0.5, 0.45), Vector3(0.9, merged_bounds.size.y, 0.9))
			var group: Dictionary = {"root": inst, "bounds": merged_bounds, "center": center, "crown": crown, "trunk": trunk, "meshes": group_meshes, "fade": 0.0}
			_tree_groups.append(group)
			inst.tree_exiting.connect(func(): _tree_groups.erase(group), CONNECT_ONE_SHOT)
	elif model_name in ["cave_arch_3d", "cottage_3d", "moss_stump_3d", "lantern_post_3d"]:
		# Keep solid landmarks separate from the tree canopy used for forest dressing.
		for child in inst.find_children("*", "MeshInstance3D", true, false):
			var mesh := child as MeshInstance3D
			if model_name == "lantern_post_3d":
				mesh.set_meta("lamp", true)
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
	var sw: SwayEntry = SwayEntry.new()
	sw.node = node
	sw.pos = node.global_position if node.is_inside_tree() else node.position
	sw.base_rot = node.rotation
	sw.amp = amp
	sw.freq = freq
	sw.phase = phase
	_sway_nodes.append(sw)


func _update_foliage_sway(dt: float) -> void:
	var wind_boost: float = 1.0 + _rain_blend * 1.15 + _snow_blend * 0.35 + _autumn_blend * 0.18 + _winter_blend * 0.14
	var weather: Vector4 = Vector4(wind_boost, _autumn_blend, _water_cycle.snow, _water_cycle.wetness)
	var season_vec: Vector4 = Vector4(_spring_blend, _summer_blend, _autumn_blend, _winter_blend)
	var mat_count: int = _lib.foliage_materials.size()
	if mat_count != _last_foliage_mat_count or weather.distance_squared_to(_last_foliage_weather) > 0.000001 or season_vec.distance_squared_to(_last_foliage_season) > 0.000001:
		_last_foliage_mat_count = mat_count
		_last_foliage_weather = weather
		_last_foliage_season = season_vec
		for material in _lib.foliage_materials:
			material.set_shader_parameter("woodland_weather", weather)
			material.set_shader_parameter("woodland_season", season_vec)
	var gust_wind: float = wind_boost * (0.85 + 0.30 * sin(_time * 0.42))
	var cull_dist_sq: float = 324.0 if _light_quality else 576.0
	var cam_t: Vector3 = _cam_target
	var now: float = _time
	for i in range(_sway_nodes.size() - 1, -1, -1):
		var sw: SwayEntry = _sway_nodes[i]
		var n: Node3D = sw.node
		if not is_instance_valid(n):
			_sway_nodes.remove_at(i)
			continue
		var has_tug: bool = sw.tug_time >= 0.0
		if not has_tug and sw.pos.distance_squared_to(cam_t) > cull_dist_sq:
			continue
		var amp: float = sw.amp * gust_wind
		var tf: float = now * sw.freq
		var ph: float = sw.phase
		var sx: float = sin(tf + ph) * amp + sin(tf * 1.7 + ph * 1.3) * amp * 0.35
		var sz: float = cos(tf * 0.85 + ph * 0.7) * amp * 0.82
		var br: Vector3 = sw.base_rot
		n.rotation = Vector3(br.x + sx, br.y, br.z + sz)
		if has_tug:
			var t: float = sw.tug_time + dt
			# The low fruiting limb faces local +X. The stem stays planted.
			n.rotate_object_local(Vector3.BACK, -0.23 * sin(t * 14.0) * exp(-3.6 * t))
			sw.tug_time = -1.0 if t > 1.5 else t


# One short deflection per footfall, reusing the existing spring and sway loop.
func brush_past(point: Vector3) -> void:
	for sw: SwayEntry in _sway_nodes:
		if sw.pos.distance_squared_to(point) < 1.25 and sw.tug_time < 0.0:
			sw.tug_time = 0.0


func _populate_static_woodland() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 20260412 + int(_layout.get("variation", 0))

	# The original valley has a ford at (5,3). Its eastern bog is one row farther south.
	var crossing: Vector2 = Vector2(5, 3) if _layout.is_empty() else _crossing_cell
	var bridge_z: float = (crossing.y + 0.5) * TILE_SIZE
	var bridge_x := stream_center_x(bridge_z)
	var dx_stream := stream_center_x(bridge_z + 1.0) - stream_center_x(bridge_z - 1.0)
	var stream_angle := atan2(dx_stream, 2.0)
	_bridge_pos = Vector3(bridge_x, WATER_LEVEL + 0.16, bridge_z)
	_bridge_yaw = PI * 0.5 - stream_angle
	_bridge_scale = Vector3(1.18, 1.05, 1.62)
	_path_span = Vector2(bridge_x, bridge_z) - Vector2(sin(_bridge_yaw), cos(_bridge_yaw)) * 3.24 - _path_origin
	_bridge_ready = true
	var bridge: Node3D = _lib.instantiate("footbridge_3d")
	if bridge != null:
		bridge.set_meta("bridge_rails",true)
		bridge.position = _bridge_pos
		bridge.rotation = Vector3(0.0, _bridge_yaw, 0.0)
		bridge.scale = _bridge_scale
		_static_props_root.add_child(bridge)

	# 2. Lantern Posts along cottage path, stream bridge, and pine trailhead
	var lantern_spots: Array[Vector3] = [
		Vector3(3.1, 3.0, 20.0),
		Vector3(6.4, 3.38, -15.0),
		Vector3(11.6, 4.6, 12.0),
	]
	if not _layout.is_empty():
		lantern_spots = [Vector3(_home_cell.x + 0.86, _home_cell.y + 0.83, 20.0),
			Vector3(_crossing_cell.x + 1.13, _crossing_cell.y + 0.46, -15),
			Vector3(_pine_cell.x - 0.56, _pine_cell.y + 0.58, 12)]
	for sp in lantern_spots:
		var xz := grid_to_world_xz(sp.x, sp.y)
		var lamp := _place_model("lantern_post_3d", _static_props_root, xz.x, xz.y, sp.z, 0.86, 0.08)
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
	for pair: Array in _woodland.willow:
		var wc: Vector2 = Vector2(pair[0],pair[1])
		var xz := grid_to_world_xz(wc.x, wc.y)
		if not _layout.is_empty():
			xz.x = stream_center_x(xz.y) + signf(wc.x - 5.0) * (stream_half_width(xz.y) + 1.1)
		var willow := _place_model("willow_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.90, 1.16), 0.14, true, rng.randf_range(1.28, 1.44))
		_set_tree_wind(willow, rng.randf_range(0.85, 1.15), rng.randf_range(0.0, TAU))

	# 4. Mature Oaks across cottage clearing perimeter, berry woods, and highland edge
	for pair: Array in _woodland.oak:
		var oc: Vector2 = Vector2(pair[0],pair[1])
		var xz := grid_to_world_xz(oc.x, oc.y)
		var oak := _place_model("oak_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.92, 1.22), 0.15, true, rng.randf_range(1.38, 1.58))
		_set_tree_wind(oak, rng.randf_range(0.70, 0.95), rng.randf_range(0.0, TAU))

	# 5. Scots Pines in the conifer ridge (gx 12..16) and distant northern/southern backdrop
	for pair: Array in _woodland.pine:
		var pc: Vector2 = Vector2(pair[0],pair[1])
		var xz := grid_to_world_xz(pc.x, pc.y)
		var pine := _place_model("pine_tree_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.95, 1.25), 0.15, true, rng.randf_range(1.58, 1.85))
		_set_tree_wind(pine, rng.randf_range(0.65, 0.90), rng.randf_range(0.0, TAU))

	# Perimeter framing ring (inner treeline just outside playable 22x9 grid)
	for i in range(36):
		var side := i % 5
		var gx := 0.0
		var gy := 0.0
		if side == 0 or side == 1: # Dense North backdrop behind the clearing
			gx = rng.randf_range(-3.5, 25.5)
			gy = rng.randf_range(-3.6, -1.0)
		elif side == 2: # South framing (sparse so camera stays unobstructed)
			gx = rng.randf_range(-2.0, 24.0)
			gy = rng.randf_range(10.0, 12.6)
		elif side == 3: # West backdrop
			gx = rng.randf_range(-4.5, -1.3)
			gy = rng.randf_range(-2.0, 10.2)
		else: # East backdrop
			gx = rng.randf_range(22.6, 26.0)
			gy = rng.randf_range(-2.0, 10.2)
		var xz := grid_to_world_xz(gx, gy)
		if absf(xz.x - stream_center_x(xz.y)) < stream_half_width(xz.y) + 1.8:
			continue
		var tree_type := "pine_tree_3d" if (gx > 10.0 or rng.randf() < 0.56) else "oak_tree_3d"
		_place_model(tree_type, _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(1.18, 1.56), 0.22, false, rng.randf_range(1.55, 1.85))

	# Deep woodland canopy wall (second distant tier so the forest recedes instead of ending at a bare slope)
	for i in range(26):
		var gx := rng.randf_range(-7.5, 28.5)
		var gy := rng.randf_range(-8.4, -3.3)
		if i >= 20:
			gx = rng.randf_range(-8.2, -4.4) if (i % 2 == 0) else rng.randf_range(25.4, 29.2)
			gy = rng.randf_range(-4.0, 10.0)
		var xz := grid_to_world_xz(gx, gy)
		if absf(xz.x - stream_center_x(xz.y)) < stream_half_width(xz.y) + 2.4:
			continue
		var tree_type := "pine_tree_3d" if (gx > 9.0 or rng.randf() < 0.65) else "oak_tree_3d"
		_place_model(tree_type, _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(1.42, 1.92), 0.28, false, rng.randf_range(1.65, 2.00))

	# 6. Mossy Tree Stumps
	for pair: Array in _woodland.stump:
		var sc: Vector2 = Vector2(pair[0],pair[1])
		var xz := grid_to_world_xz(sc.x, sc.y)
		_place_model("moss_stump_3d", _static_props_root, xz.x, xz.y, rng.randf_range(0.0, 360.0), rng.randf_range(0.78, 1.02), 0.10)

	# 7. Wildflower & Fern Clusters (lush along cottage edge, stream banks, and highland flower meadow)
	for i in range(44):
		var gx := rng.randf_range(0.2, 21.4)
		var gy := rng.randf_range(0.3, 8.4)
		# Bias extra wildflowers into highland flower plateau (gx 18.8..21.4)
		if i >= 28:
			gx = rng.randf_range(18.6, 21.4)
			gy = rng.randf_range(1.2, 7.6)
			if not _layout.is_empty():
				gx = _meadow_cell.x + rng.randf_range(-1.9, 1.9)
				gy = _meadow_cell.y + rng.randf_range(-2.2, 2.2)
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
	# The three triangles of a blade share five vertices, including wind and hoof pressure.
	st.index()
	return st.commit()


var _stone_mesh: ArrayMesh

func _bank_stone() -> ArrayMesh:
	if _stone_mesh != null:
		return _stone_mesh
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
	_stone_mesh = mesh
	return mesh


func _add_ground_instances(mesh: Mesh, transforms: Array[Transform3D], label: String) -> void:
	if transforms.is_empty() or mesh.get_surface_count() == 0:
		return
	# MultiMesh culling is per batch. Keep neighbouring plants in one local patch.
	var patches := {}
	for placement in transforms:
		var p := placement.origin
		if label in ["MossyOutcrops","ShorelineStones"] and placement.basis.x.length()*0.56 >= 0.48:
			var d: Vector2 = Vector2(p.x,p.z) - grid_to_world_xz(floorf(p.x/TILE_SIZE),floorf(p.z/TILE_SIZE))
			if minf(absf(d.x),absf(d.y)) < 1.12 or _bridge_deck_sample(p.x,p.z).on_bridge:
				placement.basis = placement.basis.scaled(Vector3.ONE*0.62)
		var key := Vector2i(floori(p.x / 10.0), floori(p.z / 10.0))
		if not patches.has(key):
			patches[key] = []
		patches[key].append(placement)
	for patch: Array in patches.values():
		var group := MultiMesh.new()
		group.transform_format = MultiMesh.TRANSFORM_3D
		group.mesh = mesh
		group.instance_count = patch.size()
		if label == "WoodlandGrasses":
			_grass_groups.append(group)
			if _light_quality:
				group.visible_instance_count = ceili(patch.size() * 0.48)
		for i in range(patch.size()):
			group.set_instance_transform(i, patch[i])
		var instances := MultiMeshInstance3D.new()
		instances.name = label
		instances.multimesh = group
		if label in ["MossyOutcrops", "ShorelineStones", "WeatheredOak", "BrambleThickets"]:
			instances.set_meta("cover_kind", label)
		instances.extra_cull_margin = 0.25
		if label in ["FallenLeaves", "WoodlandGrasses", "UnderstoryFerns", "BrambleThickets"]:
			instances.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		if label in ["WoodlandGrasses", "FallenLeaves", "WoodlandFungi", "UnderstoryFerns", "BrambleThickets"]:
			_understory.append(instances)
			_set_understory_range(instances)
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
	for pair: Array in _woodland.saplings:
		var p: Vector2 = Vector2(pair[0],pair[1])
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
	for ends: Array in _woodland.logs:
		var span: Vector4 = Vector4(ends[0],ends[1],ends[2],ends[3])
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
	var origin: Vector2 = _path_origin
	var span: Vector2 = _path_span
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
	_static_props_root.add_child(_drift_mesh)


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
	if int(p.get("capacity", 0)) > 0:
		return "food"
	if pname.contains("洞口"):
		return "shelter"
	if pname.contains("林入口") or pname.ends_with("溪流") or pname.ends_with("浅滩") or pname.contains("塘") or pname.contains("池"):
		return ""
	if pname.contains("岩石") or pname.contains("石块") or pname.contains("苔岩"):
		return "stump"
	if pname.contains("树"):
		return "tree"
	return "stump" if p.has("hazard") else ""


func _arrange_tips(info: Dictionary) -> void:
	var clusters: Array = info.berry_meshes
	if clusters.is_empty():
		return
	var first: MeshInstance3D = clusters[0]
	var anchor: Vector3 = first.to_global(first.get_aabb().get_center())
	var side: Vector3 = (anchor - info.node.global_position).cross(Vector3.UP).normalized()
	var count: int = clusters.size()
	# Put the original low cluster last so the first bite keeps the exact original reach.
	clusters.reverse()
	info.tip = first
	for i in range(1, int(info.capacity)):
		var index: int = ceili(float(i) * count / info.capacity) - 1
		var tip: MeshInstance3D = clusters[index]
		var offset: float = (0.135 if i%2 else -0.135) * ceilf(i*0.5)
		tip.global_position += anchor + side*offset - tip.to_global(tip.get_aabb().get_center())


func _show_stock(info: Dictionary) -> void:
	var berries: Array = info.berry_meshes
	# A portion ends with one reachable tip. Contact removes that tip and its satellite fruit.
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
		if info.has("remnant"):
			var remnant: MeshInstance3D = info.remnant
			remnant.visible = visible_count == 0
			var detail: String = "bud" if info.species == "fungus" or stage == "dormant" else "calyx"
			remnant.mesh = _botany.study("shoot" if stage == "recovering" else detail)
			if info.species == "strawberry":
				remnant.position.y = -0.18 if detail == "calyx" and stage != "recovering" else 0.0
		match stage:
			"lush":
				scale_mul = 1.04
			"recovering":
				scale_mul = 0.86
			"dormant":
				scale_mul = 0.78
		n.scale = base_scale * scale_mul
		if info.species == "berry":
			n.scale.y *= 1.08 - 0.08 * float(info.stock) / info.capacity


func _finish_pick() -> void:
	if _place_nodes.has(_pending_pick):
		_show_stock(_place_nodes[_pending_pick])
	_pending_pick = ""
	if not _pending_hurt.is_empty():
		_react_to_injury(_pending_hurt)
		_pending_hurt = {}


func _on_branch_contact(muzzle: Vector3) -> void:
	if not _place_nodes.has(_pending_pick):
		return
	var info: Dictionary = _place_nodes[_pending_pick]
	var cluster: MeshInstance3D = info.tip
	if muzzle.distance_to(cluster.to_global(cluster.get_aabb().get_center())) > 0.19:
		return
	_fawn.hold_picked_fruit(cluster)
	_botany.burst(_fx_root, muzzle, "pluck")
	_audio.play_action_sfx("pluck", muzzle)
	for sw in _sway_nodes:
		if sw.node == info.node:
			sw.tug_time = 0.0
			break
	_finish_pick()


func _mud_bank(ground: Vector3) -> ArrayMesh:
	# Follow the bank slope. The ragged outside edge sinks into the grass.
	var st: SurfaceTool = SurfaceTool.new()
	st.begin(Mesh.PRIMITIVE_TRIANGLES)
	_botany.mud.albedo_texture = _lib.load_terrain_texture("terrain_forest_floor")
	st.set_material(_botany.mud)
	const STEPS: int = 32
	for ring in 5:
		for i in STEPS:
			var a: float = TAU * i / STEPS
			var r: float = ring * 0.266 * (1.0 + sin(3*a)*0.09 + cos(7*a)*0.07)
			var p: Vector3 = ground + Vector3(cos(a),0,sin(a)*0.84)*r
			p.y = sample_height(p.x,p.z) + (0.047 if ring < 4 else -0.032)
			st.set_normal(_sample_normal(p.x,p.z))
			st.set_uv(Vector2(p.x,p.z)*0.48)
			st.set_color(Color("987054").lerp(Color("dbb284"), smoothstep(0.6,1.05,r)))
			st.add_vertex(p-ground)
			if ring > 0:
				var left: int = (ring-1)*STEPS + i
				var right: int = (ring-1)*STEPS + (i+1)%STEPS
				for index: int in [left,left+STEPS,right+STEPS,left,right+STEPS,right]:
					st.add_index(index)
	return st.commit()


func _add_risk(info: Dictionary, ground: Vector3) -> void:
	# Ground clues share the plant lifetime but never sway or shrink with stock.
	var parent: Node3D = Node3D.new()
	info.node.add_child(parent)
	parent.top_level = true
	parent.global_position = ground
	var risk_mesh_key: String = "litter" if info.risk == "pit" else str(info.risk)
	var briar: MeshInstance3D = _botany.put(parent, _botany.study(risk_mesh_key), Vector3.ZERO)
	briar.basis = Basis(Quaternion(Vector3.UP, _sample_normal(ground.x,ground.z)))
	info.briar = briar
	if info.risk == "bog":
		_botany.put(parent, _mud_bank(ground), Vector3.ZERO).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	if info.risk != "thorn":
		var motes: CPUParticles3D = CPUParticles3D.new()
		motes.mesh = _botany.unit
		motes.material_override = _botany.paint
		motes.emission_shape = CPUParticles3D.EMISSION_SHAPE_SPHERE
		motes.emission_sphere_radius = 0.52 if info.risk == "spores" else 0.15
		motes.direction = Vector3.UP
		motes.lifetime = 3.0
		motes.gravity = Vector3.UP*0.06
		motes.initial_velocity_min = 0.04
		motes.initial_velocity_max = 0.16
		motes.amount = 18 if info.risk == "spores" else 5
		motes.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		motes.visibility_range_end = 22.0
		motes.color = Color("b3adbd" if info.risk == "spores" else "534638")
		motes.scale_amount_min = 0.009
		motes.scale_amount_max = 0.019 if info.risk == "spores" else 0.05
		if info.risk == "bog":
			motes.lifetime = 1.25
			motes.gravity = Vector3.UP*0.025
			motes.initial_velocity_max = 0.09
		parent.add_child(motes)
		motes.position = Vector3.UP * (0.04 if info.risk == "bog" else 0.48)


func _sync_risks(snapshot: Dictionary, fresh: bool) -> void:
	var known: Dictionary = {}
	for record: Dictionary in snapshot.get("hazards", []):
		var key: String = str(record.position)
		known[key] = true
		if not _scars.has(key):
			var xy: PackedStringArray = key.split(",")
			if xy.size() != 2:
				continue
			var ring: MeshInstance3D = _make_ring_mesh(0.89,0.951,Color(0.18,0.11,0.09,0.52))
			(ring.material_override as StandardMaterial3D).emission_enabled = false
			_overlay_root.add_child(ring)
			ring.position = grid_to_world_3d(float(xy[0]),float(xy[1]),0.065)
			ring.visible = _show_hazards
			_scars[key] = ring
	for key: String in _scars.keys():
		if not known.has(key):
			_scars[key].queue_free()
			_scars.erase(key)
	var events: Array = snapshot.get("events", [])
	if not fresh or events.is_empty():
		return
	var ev: Dictionary = events.back()
	if ev.tick != snapshot.world.tick or not ev.get("effects", {}).has("hazard"):
		return
	var haz: Dictionary = ev.get("effects", {}).get("hazard", {})
	var at: Dictionary = {"x": int(haz.x), "y": int(haz.y)} if haz.has("x") and haz.has("y") else ev.get("experience", {}).get("before", snapshot.world.agent)
	if _pending_pick != "":
		_pending_hurt = at
		return
	_react_to_injury(at)


func _react_to_injury(at: Dictionary) -> void:
	var cell: Vector2i = Vector2i(at.x, at.y)
	var info: Dictionary = {}
	for entry: Dictionary in _place_nodes.values():
		if entry.cell == cell and entry.risk != "":
			info = entry
			break
	var kind: String = info.get("risk", "thorn")
	var effect_kind: String = "bog" if kind == "pit" else kind
	_fawn.react_to_injury(effect_kind)
	var point: Vector3 = grid_to_walk_3d(at.x, at.y) + Vector3.UP * (0.25 if effect_kind == "spores" else 0.1)
	_botany.burst(_fx_root, point, effect_kind)
	_audio.play_action_sfx("sink" if effect_kind == "bog" else ("spores" if effect_kind == "spores" else "bramble"), point)
	if kind == "thorn" and info.has("briar"):
		var vine: MeshInstance3D = info.briar
		var snap: Tween = vine.create_tween()
		snap.tween_property(vine, "scale:y", 0.58, 0.09)
		snap.tween_property(vine, "scale:y", 1.0, 0.58).set_trans(Tween.TRANS_ELASTIC).set_ease(Tween.EASE_OUT)
	for sw: SwayEntry in _sway_nodes:
		if sw.node == info.get("node"):
			sw.tug_time = 0.0


func _wild_pick_cell(snapshot: Dictionary, tick: int) -> Vector2i:
	var none := Vector2i(-1, -1)
	for view in snapshot.get("eventViews", []):
		if not view is Dictionary or int(view.get("tick", -1)) != tick:
			continue
		if view.get("actionType") not in ["explore", "eat"] or not view.get("collected", false):
			return none
		# Visitor offers and higher priority reactions have their own animations.
		if view.get("meal", {}).get("source") == "visitor" or view.get("visitorFood", false) or view.get("visitorStartle") != null:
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
		var pname: String = str(p.get("name", ""))
		var cell_key: String = "%d,%d" % [int(gx), int(gy)]
		var view: Dictionary = ecology_stages.get(cell_key, {})
		var species: String = str(view.get("species", "fungus" if "菇" in pname or "菌" in pname else ("strawberry" if "草莓" in pname or "花甸" in pname else "berry")))
		var risk: String = ""
		if p.get("hazard") != null:
			risk = str(view.get("risk", "spores" if species == "fungus" else ("bog" if "湿" in pname or "泥" in pname or "沼" in pname else "thorn")))
		var food_stock := int(p.get("food", p.get("stock", 3)))
		var cycle: Variant = p.get("foodCycle", null)
		if typeof(cycle) == TYPE_DICTIONARY:
			var period := maxi(1, int(cycle.get("period", 1)))
			var open_ticks := int(cycle.get("open", period))
			var phase := int(cycle.get("phase", 0))
			if ((tick_num + phase) % period) >= open_ticks:
				food_stock = 0
		var stage: String = "normal"
		if food_stock == 0 and cycle is Dictionary and not (int(p.get("food",0)) == 0):
			stage = "dormant"
		elif tick_num < int(p.get("restUntilTick",0)):
			stage = "recovering"
		food_stock = int(view.get("harvestable", food_stock))
		seen[pid] = true
		var variant: String = species + "/" + risk
		if _place_nodes.has(pid) and _place_nodes[pid].variant != variant:
			_place_nodes[pid].node.queue_free()
			_place_nodes.erase(pid)
		if not _place_nodes.has(pid):
			var entry := _spawn_place_node(kind, gx, gy, species, risk)
			if not entry.is_empty():
				entry.cell = Vector2i(int(gx), int(gy))
				if entry.kind in ["cottage", "shelter", "tree", "stump", "food"]:
					_solids_dirty = true
				entry.variant = variant
				entry.species = species
				entry.risk = risk
				if risk != "":
					_add_risk(entry, grid_to_world_3d(gx, gy, 0.0))
				_place_nodes[pid] = entry

		if _place_nodes.has(pid):
			var info: Dictionary = _place_nodes[pid]
			if info.get("kind", "") == "food":
				var prior: int = int(info.get("stock", 0))
				info.stock = food_stock
				info.capacity = maxi(1, int(p.get("capacity", 4)))
				info["ecology_stage"] = str(view.get("stage", stage))
				if not info.has("tip"):
					_arrange_tips(info)
				if picked_cell == Vector2i(int(gx), int(gy)) and prior > 0 and not info.berry_meshes.is_empty():
					var cluster: MeshInstance3D = info.berry_meshes[ceili(float(prior) * info.berry_meshes.size() / info.capacity) - 1]
					info.tip = cluster
					if cluster.visible:
						_pending_pick = pid
						_pick_timeout = 1.65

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
			if info.kind in ["cottage", "shelter", "tree", "stump", "food"]:
				_solids_dirty = true
	if _solids_dirty:
		solids.rebuild(Vector2i(_world_w,_world_h), TILE_SIZE, _static_props_root, _place_nodes, self, _passage)
		_solids_dirty = false


func _spawn_place_node(kind: String, gx: float, gy: float, species: String, risk: String) -> Dictionary:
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
		if species != "berry":
			var mat: Node3D = Node3D.new()
			_places_root.add_child(mat)
			mat.position = Vector3(root.x, sample_height(root.x, root.y), root.y)
			mat.rotation.y = atan2(-offset.x, -offset.y)
			var fungus: bool = species == "fungus"
			_botany.put(mat, _botany.study("litter" if fungus else "rosette"), Vector3.ZERO)
			var portions: Array = []
			var fruit: Mesh = _botany.study(("spotted" if risk == "spores" else "cap") if fungus else "strawberry")
			for i in 7:
				var a: float = i * 2.4
				var pos: Vector3 = Vector3(sin(a)*0.47,0.21+0.025*sin(i),cos(a)*0.45)
				var part: MeshInstance3D = _botany.put(mat, fruit, pos)
				part.rotation.z = 0.14*sin(i)
				portions.append(part)
			_register_sway(mat, 0.009, 1.3, gx)
			return {"node":mat,"kind":"food","berry_meshes":portions,"remnant":_botany.put(mat,_botany.study("bud"),Vector3.ZERO)}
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
		return {"node": bush, "kind": "food", "berry_meshes": berry_meshes,"remnant":_botany.put(bush,_botany.study("calyx"),Vector3.ZERO)}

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
	_audio.setup(_bridge_pos, _cottage_world_pos)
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
	if not focused:
		_clear_camera_drag()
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
	var pos: Vector3 = _fawn.get_world_pos()
	if _trace_action == "rest" and _fawn.is_bedded():
		_trace_action = ""
		if sample_surface_type(pos.x, pos.z) == "grass" and pos.y > stream_level():
			_traces.bed_down(Vector2(pos.x, pos.z), _fawn.rotation.y)
	var recovery: float = 0.40 + 0.85 * _spring_blend + 0.65 * _summer_blend + 0.30 * _autumn_blend
	_traces.advance(dt, _target_weather, _water_cycle, recovery * (1.0 + 0.4 * _rain_blend))
	var body_xz: Vector2 = Vector2(pos.x, pos.z)
	if body_xz.distance_squared_to(_last_grass_body) > 0.0001:
		_last_grass_body = body_xz
		_grass_mat.set_shader_parameter("body_center", body_xz)
	if not _hoofprints.is_empty():
		_age_contacts(_hoofprints, dt, _grass_mat, &"hoofprints", &"print_count")
	if not _splashes.is_empty():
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

		# Scatter ambient squirrels and robins whenever the lynx prowls nearby (birds spot predators earlier!)
		if _lynx != null and _lynx.visible and not _lynx.den_rest:
			var lynx_xz: Vector2 = Vector2(_lynx.position.x, _lynx.position.z)
			var away_lynx: Vector2 = pos - lynx_xz
			var lynx_d: float = away_lynx.length()
			var alarm_radius: float = 7.8 if ctype == "robin" else 5.5
			if lynx_d < alarm_radius:
				var flee_dir := (away_lynx / maxf(lynx_d, 0.05)) if lynx_d > 0.05 else Vector2(1.0, 0.0)
				pos += flee_dir * delta * (3.8 if ctype == "squirrel" else 4.6)
				c["pos"] = pos
				c["target"] = pos + flee_dir * 3.5
				c["state"] = "scurry" if ctype == "squirrel" else "hop"
				c["timer"] = 0.75
				var wy_flee := sample_height(pos.x, pos.y)
				var panic_hop := absf(sin(_time * 18.0 + phase)) * (0.22 if ctype == "squirrel" else 0.42)
				node.position = Vector3(pos.x, wy_flee + panic_hop, pos.y)
				node.rotation.y = lerp_angle(node.rotation.y, atan2(flee_dir.x, flee_dir.y), clampf(delta * 14.0, 0.0, 1.0))
				node.rotation.x = -0.18
				continue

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
	for emitter: GPUParticles3D in [_rain_particles, _snow_particles, _pollen_particles]:
		emitter.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	_rain_particles.amount_ratio = 0.6 if _light_quality else 1.0
	_snow_particles.amount_ratio = 0.6 if _light_quality else 1.0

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
	var use_continuous_sun: bool = _has_clock_view and not _clock_manual_override
	if use_continuous_sun:
		_solar_elev = lerpf(_solar_elev, _target_solar_elev, k_sky)
		var dh := fposmod(_target_hour_of_day - _hour_of_day + 12.0, 24.0) - 12.0
		_hour_of_day = fposmod(_hour_of_day + dh * k_sky, 24.0)
		var target_night := clampf(inverse_lerp(0.04, -0.22, _solar_elev), 0.0, 1.0)
		var dusk_band := 1.0 - clampf(absf(_solar_elev - 0.08) / 0.24, 0.0, 1.0)
		var target_dusk := clampf(dusk_band * (1.0 - target_night * 0.72), 0.0, 1.0)
		_night_blend = lerpf(_night_blend, target_night, k_sky)
		_dusk_blend  = lerpf(_dusk_blend,  target_dusk,  k_sky)
	else:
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

	# Dirty-checked sky, sun, fog, terrain & water uniforms: avoids forcing ProceduralSkyMaterial
	# cubemap re-bakes and redundant shader writes once daylight/weather/season reach equilibrium.
	var sun_elev_q := snappedf(_solar_elev, 0.004) if use_continuous_sun else 0.0
	var sun_hour_q := snappedf(_hour_of_day, 0.02) if use_continuous_sun else 0.0
	var atmo_sig: Array[float] = [
		_night_blend, _dusk_blend, _rain_blend, _snow_blend,
		ws, wu, wa, ww,
		_water_cycle.snow, _water_cycle.wetness, _water_cycle.puddles, _water_cycle.rise(), _water_cycle.runoff,
		sun_elev_q, sun_hour_q, 1.0 if use_continuous_sun else 0.0,
	]
	var atmo_dirty: bool = _last_atmo_sig.size() != atmo_sig.size()
	if not atmo_dirty:
		for i in range(atmo_sig.size()):
			if absf(atmo_sig[i] - _last_atmo_sig[i]) > 0.0001:
				atmo_dirty = true
				break
	if atmo_dirty:
		_last_atmo_sig = atmo_sig
		# Four-season sky & horizon palettes (winter sunny is unmistakably crisp & cool even without snow)
		var day_top: Color = Color(0.32, 0.52, 0.74) * ws + Color(0.22, 0.48, 0.78) * wu + Color(0.38, 0.50, 0.66) * wa + Color(0.42, 0.52, 0.64) * ww
		var day_hor: Color = Color(0.74, 0.81, 0.78) * ws + Color(0.72, 0.84, 0.76) * wu + Color(0.84, 0.75, 0.62) * wa + Color(0.76, 0.82, 0.88) * ww
		var sky_top: Color = day_top.lerp(Color(0.24, 0.22, 0.42), _dusk_blend).lerp(Color(0.03, 0.06, 0.14), _night_blend)
		var sky_hor: Color = day_hor.lerp(Color(0.86, 0.52, 0.34), _dusk_blend).lerp(Color(0.08, 0.13, 0.22), _night_blend)
		if _rain_blend > 0.01:
			sky_top = sky_top.lerp(Color(0.30, 0.36, 0.42), _rain_blend * 0.65)
			sky_hor = sky_hor.lerp(Color(0.48, 0.54, 0.58), _rain_blend * 0.65)
		_sky_mat.sky_top_color = sky_top
		_sky_mat.sky_horizon_color = sky_hor
		_sky_mat.ground_horizon_color = sky_hor

		# Four-season Sun / Moon directional light
		var day_sun_col: Color = Color(1.0, 0.93, 0.80) * ws + Color(1.0, 0.96, 0.84) * wu + Color(1.0, 0.82, 0.58) * wa + Color(0.88, 0.93, 1.0) * ww
		var sun_col: Color = day_sun_col.lerp(Color(1.0, 0.60, 0.32), _dusk_blend).lerp(Color(0.50, 0.64, 0.88), _night_blend)
		var base_sun_energy: float = 1.24 * ws + 1.38 * wu + 1.20 * wa + 1.06 * ww
		var sun_energy: float = lerpf(lerpf(base_sun_energy, 0.82, _dusk_blend), 0.24, _night_blend) * (1.0 - _rain_blend * 0.38) * (1.0 - _snow_blend * 0.14)
		_sun_light.light_color = sun_col
		_sun_light.light_energy = sun_energy
		if use_continuous_sun:
			var elev_pos := clampf(_solar_elev, 0.0, 1.0)
			var arc_pitch := lerpf(-12.0, -56.0, elev_pos)
			var day_frac := clampf((_hour_of_day - 5.5) / 13.5, 0.0, 1.0)
			var arc_yaw := lerpf(62.0, -78.0, day_frac)
			_sun_light.rotation_degrees = Vector3(
				lerpf(arc_pitch, -32.0, _night_blend),
				lerpf(arc_yaw, -38.0, _night_blend),
				0.0
			)
		else:
			var day_pitch: float = -30.0 * ws - 28.0 * wu - 24.0 * wa - 22.0 * ww
			var sun_pitch: float = lerpf(lerpf(day_pitch, -16.0, _dusk_blend), -30.0, _night_blend)
			var day_yaw: float = -35.0 * ws - 41.0 * wu - 49.0 * wa - 25.0 * ww
			_sun_light.rotation_degrees = Vector3(sun_pitch, lerpf(day_yaw, -68.0, _dusk_blend), 0.0)

		var clear_light: float = (1.0 - _rain_blend) * (1.0 - _night_blend) * (1.0 - _snow_blend)
		_sun_light.light_volumetric_fog_energy = (0.55 + 1.45 * clear_light) * (1.10 * ws + 0.90 * wu + 0.95 * wa + 0.80 * ww)
		var toward_sun: Vector3 = _sun_light.global_basis.z
		var slope: Vector2 = Vector2(toward_sun.x, toward_sun.z) / maxf(toward_sun.y, 0.15)
		_grove_mist.set_shader_parameter("sun_slope", slope)
		_grove_mist.set_shader_parameter("clear_light", clear_light)
		_river_mist.density = 0.018 * ws + 0.006 * wu + 0.010 * wa + 0.012 * ww + 0.030 * _rain_blend + 0.020 * _dusk_blend
		_sun_light.shadow_opacity = lerpf(0.92 * ws + 0.94 * wu + 0.90 * wa + 0.84 * ww, 0.70, _rain_blend)
		var day_amb: float = lerpf(0.34 - 0.04 * ww, 0.26, _rain_blend * 0.65)
		_env_res.ambient_light_energy = lerpf(day_amb, 0.16, _night_blend)
		_env_res.adjustment_saturation = 1.02 * ws + 1.06 * wu + 1.08 * wa + 0.80 * ww
		_env_res.volumetric_fog_albedo = sky_hor
		var base_vol_fog: float = 0.0010 * ws + 0.0007 * wu + 0.0011 * wa + 0.0015 * ww
		_env_res.volumetric_fog_density = lerpf(base_vol_fog, 0.0052, maxf(_rain_blend, _dusk_blend * 0.55))
		_env_res.fog_light_color = sky_hor

		if _terrain_mat != null:
			_terrain_mat.set_shader_parameter("sun_slope", slope)
			_terrain_mat.set_shader_parameter("clear_light", clear_light)
			_terrain_mat.set_shader_parameter("season_summer", wu)
			_terrain_mat.set_shader_parameter("season_autumn", wa)
			_terrain_mat.set_shader_parameter("season_winter", ww)
			_terrain_mat.set_shader_parameter("snow_amount", _water_cycle.snow)
			_terrain_mat.set_shader_parameter("wetness", _water_cycle.wetness)
			_terrain_mat.set_shader_parameter("standing_water", _water_cycle.puddles)
			_terrain_mat.set_shader_parameter("rainfall", _rain_blend)
			_terrain_mat.set_shader_parameter("water_level", stream_level())
		if _water_mat != null:
			_water_mat.set_shader_parameter("rainfall", _rain_blend)
			_water_mat.set_shader_parameter("rise", _water_cycle.rise())
			_water_mat.set_shader_parameter("runoff", _water_cycle.runoff)
			_water_mat.set_shader_parameter("dusk_factor", _dusk_blend)
			_water_mat.set_shader_parameter("night_factor", _night_blend)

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
		_water_mat.set_shader_parameter("flow_time", _water_cycle.flow_time)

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

	# Weather & sunlit pollen emitters follow camera target (dirty-checked)
	if _cam_target.distance_squared_to(_last_emitter_pos) > 0.0004:
		_last_emitter_pos = _cam_target
		_rain_particles.position = Vector3(_cam_target.x, _cam_target.y + 15.0, _cam_target.z)
		_snow_particles.position = Vector3(_cam_target.x, _cam_target.y + 10.5, _cam_target.z)
		if _pollen_particles != null:
			_pollen_particles.position = Vector3(_cam_target.x, _cam_target.y + 2.4, _cam_target.z)
	var rain_on: bool = (_target_weather == "rain")
	if _rain_particles.emitting != rain_on:
		_rain_particles.emitting = rain_on
	var snow_on: bool = (_target_weather == "snow")
	if _snow_particles.emitting != snow_on:
		_snow_particles.emitting = snow_on
	if _pollen_particles != null:
		if atmo_dirty:
			_pollen_particles.amount_ratio = ws + 0.55 * wu + 0.27 * wa
		var pol_on: bool = (_target_weather == "clear" and _night_blend < 0.45 and ww < 0.55)
		if _pollen_particles.emitting != pol_on:
			_pollen_particles.emitting = pol_on

	# 3D Butterflies fade smoothly in/out in clear daytime during Spring (most) & Summer
	var bf_active: bool = (_target_weather == "clear" and _night_blend < 0.25 and _dusk_blend < 0.45 and (ws + wu) > 0.35)
	_bf_fade = lerpf(_bf_fade, 1.0 if bf_active else 0.0, 1.0 - exp(-2.8 * delta))
	if _bf_fade > 0.02 or not _bf_hidden_all:
		var bf_limit: int = _butterflies_3d.size() if ws >= wu else int(ceil(_butterflies_3d.size() * 0.6))
		var any_bf_vis: bool = false
		for bf in _butterflies_3d:
			var root: Node3D = bf["root"]
			if not is_instance_valid(root):
				continue
			var idx: int = int(bf["index"])
			var vis: bool = _bf_fade > 0.02 and idx < bf_limit
			root.visible = vis
			if vis:
				any_bf_vis = true
				var base: Vector3 = bf["base"]
				var ph: float = bf["phase"]
				var next_pos: Vector3 = base + Vector3(sin(_time * 0.72 + ph) * 1.65, sin(_time * 2.1 + ph * 1.7) * 0.32, cos(_time * 0.64 + ph * 1.2) * 1.45)
				var delta_p: Vector3 = next_pos - root.position
				if delta_p.x * delta_p.x + delta_p.z * delta_p.z > 0.00005:
					root.rotation.y = lerp_angle(root.rotation.y, atan2(delta_p.x, delta_p.z), 1.0 - exp(-6.0 * delta))
				root.position = next_pos
				root.scale = Vector3.ONE * _bf_fade * (0.67 + 0.14 * sin(ph))
				root.rotation.x = 0.13 * cos(_time * 2.1 + ph)
				var flap: float = 0.50 + 0.78 * sin(_time * (27.0 + 2.0 * cos(ph)) + ph * 3.0)
				(bf["lw"] as Node3D).basis = Basis(Vector3.BACK, -flap).scaled_local(Vector3(-1, 1, 1))
				(bf["rw"] as Node3D).rotation.z = flap
		_bf_hidden_all = not any_bf_vis

	# Fireflies fade smoothly in/out (peak Summer dusk/night, moderate Spring, sparse Autumn, hidden Winter)
	var ff_visible: bool = (lamp_power > 0.25 and _target_weather != "rain" and _target_weather != "snow" and ww < 0.45)
	_ff_fade = lerpf(_ff_fade, 1.0 if ff_visible else 0.0, 1.0 - exp(-2.4 * delta))
	if _ff_fade > 0.02 or not _ff_hidden_all:
		var ff_limit: int = 28 if wu > 0.5 else (16 if ws > 0.5 else 8)
		var ff_scale_boost: float = 1.18 if wu > 0.5 else 0.92
		var any_ff_vis: bool = false
		for ff in _fireflies:
			var mi: MeshInstance3D = ff["node"]
			if not is_instance_valid(mi):
				continue
			var idx: int = int(ff["index"])
			var vis: bool = _ff_fade > 0.02 and idx < ff_limit
			mi.visible = vis
			if vis:
				any_ff_vis = true
				var base: Vector3 = ff["base"]
				var ph: float = ff["phase"]
				mi.position = base + Vector3(sin(_time * 0.9 + ph) * 1.1, sin(_time * 1.7 + ph * 2.0) * 0.35, cos(_time * 0.8 + ph) * 1.1)
				var pulse: float = (0.55 + 0.45 * sin(_time * 3.2 + ph * 3.0)) * ff_scale_boost * _ff_fade
				mi.scale = Vector3.ONE * pulse
		_ff_hidden_all = not any_ff_vis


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
	for ring: MeshInstance3D in _scars.values():
		ring.visible = hazards_on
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
			leaf1.scale = Vector3(0.76, 0.85, 0.50)
			leaf1.rotation_degrees = Vector3(6.0, 22.0, -4.0)
			holder.add_child(leaf1)
			var leaf2 := MeshInstance3D.new()
			leaf2.mesh = leaf_mesh
			leaf2.scale = Vector3(0.68, 0.85, 0.44)
			leaf2.position = Vector3(0.04, 0.012, -0.03)
			leaf2.rotation_degrees = Vector3(-5.0, -48.0, 5.0)
			holder.add_child(leaf2)

			# Natural dark-crimson wild woodland berry cluster (no neon emission)
			var berry_mesh := SphereMesh.new()
			berry_mesh.radius = 0.072
			berry_mesh.height = 0.138
			var bmat := StandardMaterial3D.new()
			bmat.albedo_color = Color(0.56, 0.09, 0.10)
			bmat.emission_enabled = false
			bmat.roughness = 0.38
			bmat.metallic_specular = 0.36
			berry_mesh.material = bmat
			var offsets: Array[Vector3] = [
				Vector3(0.0, 0.068, -0.025),
				Vector3(0.095, 0.056, 0.048),
				Vector3(-0.088, 0.058, 0.055),
				Vector3(0.035, 0.096, 0.032),
				Vector3(-0.042, 0.052, -0.068),
			]
			var scales: Array[float] = [1.05, 0.92, 0.96, 0.84, 0.88]
			for i in range(offsets.size()):
				var mi := MeshInstance3D.new()
				mi.mesh = berry_mesh
				mi.position = offsets[i]
				mi.scale = Vector3.ONE * scales[i]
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


func _anchor(key: String) -> Vector2:
	var point: Dictionary = _layout[key]
	return Vector2(point.x, point.y)


func _reload_landscape(layout: Dictionary) -> void:
	_solids_dirty = true
	_layout = layout.duplicate(true)
	_wet_bank = grid_to_world_xz(6,4)
	_path_origin = Vector2(4.0, 9.15)
	if not _layout.is_empty():
		_wet_bank = Vector2.INF
		for place: Dictionary in _last_snapshot.get("world",{}).get("places",[]):
			var title: String = place.get("name", "")
			if "湿地莓" in title or "泥沼" in title or "湿滑" in title:
				_wet_bank = grid_to_world_xz(place.x,place.y)
				break
		_home_cell = _anchor("home")
		_cave_cell = _anchor("cave")
		_meadow_cell = _anchor("meadow")
		_pine_cell = _anchor("pine")
		_stream_cell = _anchor("stream")
		_crossing_cell = _anchor("crossing")
		_pond_cell = _anchor("pond")
		_bend_phase = float(int(layout.variation) % 628) * 0.01
		_path_origin = grid_to_world_xz(_home_cell.x, _home_cell.y) + Vector2(-0.25, 2.32)
	_fawn_last_tick = -1
	_fawn._last_tick = -1
	if _lynx != null:
		_lynx.last_tick = -1
		_lynx.last_pulse_seq = 0
	_pending_pick = ""
	_pending_hurt = {}
	_bridge_ready = false
	_lib.foliage_materials.erase(_grass_mat)
	for parent: Node3D in [_static_props_root, _places_root, _critters_root, _offers_root, _keepsakes_root]:
		for child in parent.get_children():
			child.free()
	for scar: Node in _scars.values():
		scar.free()
	for table: Dictionary in [_place_nodes, _offer_nodes, _keepsake_nodes, _scars]:
		table.clear()
	for entries: Array in [_sway_nodes, _grass_groups, _understory, _lamp_mats, _lamp_lights, _cottage_lights,
			_cottage_glow_mats, _fallen_leaves_nodes, _wildflower_nodes, _drift_origins, _critters, _familiar_trails_world]:
		entries.clear()
	_applied_cover = Vector3(-1,-1,-1)
	_last_season_visual = Vector4(-1,-1,-1,-1)
	_last_atmo_sig.clear()
	_last_foliage_mat_count = -1
	_last_grass_body = Vector2(-9999.0, -9999.0)
	_last_emitter_pos = Vector3(-9999.0, -9999.0, -9999.0)
	_sightline_settling = true
	_bf_hidden_all = false
	_ff_hidden_all = false
	_last_offers_sig = ""
	_last_keepsakes_sig = ""
	_hitstop_timer = 0.0
	_shake_timer = 0.0
	for cs: Dictionary in _claw_slashes:
		var raw_root: Variant = cs.get("root", null)
		if is_instance_valid(raw_root):
			(raw_root as Node).queue_free()
	_claw_slashes.clear()
	_setup_woodland_mist()
	_populate_static_woodland()
	_populate_ground_cover()
	_build_terrain_mesh()
	_traces.setup(Vector2i(_world_w, _world_h) * int(TILE_SIZE), _terrain_mat, _grass_mat)
	_build_water_mesh()
	_spawn_critters()
	_grid_mesh.free()
	_build_grid_overlay()
	_audio.set_stream_position(Vector3(_bridge_pos.x, WATER_LEVEL, _bridge_pos.z))


func apply_snapshot(snapshot: Dictionary) -> void:
	_last_snapshot = snapshot
	var world_data: Dictionary = snapshot.get("world", {})
	if world_data.is_empty():
		return
	var w: int = int(world_data.get("width", _world_w))
	var h: int = int(world_data.get("height", _world_h))
	var resized: bool = w != _world_w or h != _world_h
	if w > 0 and h > 0:
		_world_w = w
		_world_h = h
		_is_expedition = (_world_w >= 14)
		var raw_layout: Variant = snapshot.get("terrainView")
		var layout: Dictionary = raw_layout if raw_layout is Dictionary else {}
		var water: Dictionary = snapshot.passageView if snapshot.get("passageView") is Dictionary else {}
		if water != _passage:
			_passage = water.duplicate()
			_solids_dirty = true
		if resized or layout != _layout:
			_reload_landscape(layout)

	var tick_num: int = int(world_data.get("tick", 0))
	var agent_state: Dictionary = world_data.get("agent",{})
	if tick_num == _fawn_last_tick and not agent_state.is_empty() and _trace_cell != Vector2i(agent_state.x,agent_state.y):
		# A replacement save at the same tick is not a live walk.
		_fawn_last_tick = -1
		_fawn._last_tick = -1
	var fresh_event: bool = _fawn_last_tick >= 0 and tick_num == _fawn_last_tick + 1
	var is_reset := (_fawn_last_tick < 0 or tick_num < _fawn_last_tick)
	var picked_cell := Vector2i(-1, -1)
	_sync_trace_action(snapshot, tick_num, world_data.get("agent", {}))
	var eco_tick_num: int = int(world_data.get("clockEcoTicks", tick_num))
	var tick_changed: bool = (tick_num != _fawn_last_tick) or is_reset or resized
	var eco_changed: bool = tick_changed or (eco_tick_num != _last_eco_tick)
	_last_eco_tick = eco_tick_num
	if tick_num != _fawn_last_tick:
		if not fresh_event:
			_pending_hurt = {}
		_finish_pick()
		if fresh_event:
			picked_cell = _wild_pick_cell(snapshot, tick_num)
	_fawn_last_tick = tick_num

	if is_reset:
		_water_cycle = WoodlandHydrology.new()
		_traces.clear()
		_hoofprints.clear()
		_splashes.clear()
		_grass_mat.set_shader_parameter("print_count", 0)
		_water_mat.set_shader_parameter("splash_count", 0)
		for sw: SwayEntry in _sway_nodes:
			sw.tug_time = -1.0
		_last_offers_sig = ""
		_last_keepsakes_sig = ""
		_sightline_settling = true

	# Sync Stage 5 ecologyView & places when tick or real-time eco clock advanced (berries ripen smoothly even while resting)
	if eco_changed:
		var eco: Dictionary = snapshot.get("ecologyView", {})
		var ecology_stages: Dictionary = {}
		if not eco.is_empty():
			for ep in eco.get("places", []):
				if ep is Dictionary:
					ecology_stages["%d,%d" % [int(ep.get("x", 0)), int(ep.get("y", 0))]] = ep
			_sync_ecology_traces(eco, is_reset)

		var places: Array = world_data.get("places", [])
		if world_data.has("places"):
			_sync_places_from_list(places, tick_num, picked_cell, ecology_stages)

	if _fawn != null:
		_fawn.apply_snapshot(snapshot)
		if picked_cell.x >= 0 and _place_nodes.has(_pending_pick):
			var tip: MeshInstance3D = _place_nodes[_pending_pick].tip
			_fawn.reach_for_fruit(tip.to_global(tip.get_aabb().get_center()))
		if is_reset:
			recenter_camera()
	_sync_risks(snapshot, fresh_event)
	if _lynx == null and not world_data.get("predators",[]).is_empty():
		_lynx = Lynx.new()
		add_child(_lynx)
		_lynx.build(self, _lib)
	if _lynx != null:
		var history: Array = snapshot.get("events", [])
		var last: Dictionary = history.back() if not history.is_empty() else {}
		var fx: Dictionary = last.get("effects", {}) if fresh_event and int(last.get("tick",-1)) == tick_num else {}
		var raw_pulse: Variant = snapshot.get("predatorPulse", null)
		var pulse: Dictionary = raw_pulse if raw_pulse is Dictionary else {}
		var pulse_seq: int = int(pulse.get("seq", 0))
		var pulse_pred_raw: Variant = pulse.get("predator", null)
		var is_lynx_pulse: bool = (pulse_pred_raw is Dictionary) and not (pulse_pred_raw as Dictionary).has("species")
		if pulse_seq > _lynx.last_pulse_seq and int(pulse.get("tick", -1)) == tick_num and is_lynx_pulse:
			fx = {"predator": pulse_pred_raw}
		_lynx.sync(self,world_data,snapshot.get("environmentView",{}),fx,snapshot.get("perception",{}).get("lynx",{}),pulse_seq)
	# Sync visitor presence (3D hand lantern), leaf-bed berry offers, keepsakes, and meeting spot
	var vis: Dictionary = snapshot.get("visitorView", {})
	var offers: Array = vis.get("offers", [])
	var offers_sig: String = _array_pos_sig(offers, "food")
	if offers_sig != _last_offers_sig:
		_last_offers_sig = offers_sig
		_sync_visitor_offers(offers)
	var keepsake_list: Variant = snapshot.get("keepsakes", vis.get("keepsakes", []))
	if typeof(keepsake_list) == TYPE_ARRAY:
		var ks_arr: Array = keepsake_list as Array
		var ks_sig: String = _array_pos_sig(ks_arr, "id")
		if ks_sig != _last_keepsakes_sig:
			_last_keepsakes_sig = ks_sig
			_sync_keepsakes(ks_arr)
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
	var clk_raw: Variant = snapshot.get("clockView", null)
	if typeof(clk_raw) == TYPE_DICTIONARY and not (clk_raw as Dictionary).is_empty():
		var clk: Dictionary = clk_raw
		var first_clk := not _has_clock_view
		_has_clock_view = true
		_clock_manual_override = bool(clk.get("manualOverride", false))
		_target_solar_elev = clampf(float(clk.get("solarElevation", 0.65)), -1.0, 1.0)
		_target_hour_of_day = clampf(float(clk.get("hourOfDay", 10.0)), 0.0, 24.0)
		if first_clk or is_reset:
			_solar_elev = _target_solar_elev
			_hour_of_day = _target_hour_of_day
	else:
		_has_clock_view = false
		_clock_manual_override = false
	if _audio != null:
		_audio.update_atmosphere(_target_daylight, _target_weather, _target_season, _sim_paused)


# ---------------------------------------------------------------------------
# 3D Camera Controls & Terrain Raycast Clicking
# ---------------------------------------------------------------------------

func _clear_camera_drag() -> void:
	_is_left_dragging = false
	_is_orbit_dragging = false
	_drag_moved = false


func recenter_camera() -> void:
	_clear_camera_drag()
	_auto_follow = true
	_cinema_cam = false
	_recenter_guard = 0.45
	_cam_yaw = DEFAULT_CAM_YAW
	_cam_pitch = DEFAULT_CAM_PITCH
	_clearance_lift = 0.0
	_cam_target_dist = FOLLOW_DISTANCE
	_cam_dist = FOLLOW_DISTANCE
	var p := _fawn.get_world_pos() + Vector3.UP * FOLLOW_HEIGHT if _fawn != null else grid_to_walk_3d(2.0, 4.0) + Vector3.UP * FOLLOW_HEIGHT
	_cam_target = p
	if _camera != null:
		var horizontal := Vector3(sin(_cam_yaw), 0.0, cos(_cam_yaw))
		var offset := (horizontal * cos(_cam_pitch) - Vector3.UP * sin(_cam_pitch)) * _cam_dist
		_camera.look_at_from_position(_cam_target + offset, _cam_target, Vector3.UP)


func focus_cell(gx: float, gy: float) -> void:
	_clear_camera_drag()
	_auto_follow = false
	_cam_target = grid_to_walk_3d(gx, gy) + Vector3(0.0, 0.4, 0.0)
	_cam_target_dist = clampf(_cam_target_dist, 12.0, 24.0)


func _limit_camera_target() -> void:
	# Clamp camera target inside the playable forest bounds
	_cam_target.x = clampf(_cam_target.x, -2.0, float(_world_w) * TILE_SIZE + 2.0)
	_cam_target.z = clampf(_cam_target.z, -2.0, float(_world_h) * TILE_SIZE + 2.0)


func _update_camera(delta: float) -> void:
	if _recenter_guard > 0.0:
		_recenter_guard = maxf(0.0, _recenter_guard - delta)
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
		var desired := _fawn.get_world_pos() + Vector3.UP * FOLLOW_HEIGHT
		_cam_target = _cam_target.lerp(desired, 1.0 - exp(-6.2 * delta))
	else:
		_cam_target.y = lerpf(_cam_target.y, maxf(sample_height(_cam_target.x, _cam_target.z) + 0.45, 0.1), 1.0 - exp(-6.5 * delta))

	_limit_camera_target()

	_cam_dist = lerpf(_cam_dist, _cam_target_dist, 1.0 - exp(-10.0 * delta))
	var target_fov: float = 26.0 if _cinema_cam else 38.0
	_camera.fov = lerpf(_camera.fov, target_fov, 1.0 - exp(-6.0 * delta))
	if _cam_attrs != null and not _light_quality:
		_cam_attrs.dof_blur_far_enabled = _cinema_cam
		_cam_attrs.dof_blur_near_enabled = _cinema_cam
		if _cinema_cam:
			_cam_attrs.dof_blur_far_distance = _cam_dist + 5.5
			_cam_attrs.dof_blur_far_transition = 6.5
			_cam_attrs.dof_blur_amount = 0.095
			_cam_attrs.dof_blur_near_distance = maxf(1.5, _cam_dist - 4.2)
			_cam_attrs.dof_blur_near_transition = 2.8
	if _cinema_cam:
		_cam_pitch = lerpf(_cam_pitch, -0.22, 1.0 - exp(-4.5 * delta))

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
	var shake_off: Vector3 = Vector3.ZERO
	if _shake_timer > 0.0:
		_shake_timer = maxf(0.0, _shake_timer - delta)
		var decay: float = _shake_timer / maxf(_shake_duration, 0.001)
		var mag: float = _shake_amp * decay * decay
		shake_off = Vector3(sin(_time * 68.0) * mag, cos(_time * 83.0) * mag * 0.72, sin(_time * 54.0 + 1.3) * mag * 0.6)

	_camera.look_at_from_position(_cam_target + offset + shake_off, _cam_target + shake_off * 0.45, Vector3.UP)
	_update_sightline(delta)

	# Emit zone_changed when camera focus enters a new zone
	var focus_gx := _cam_target.x / TILE_SIZE - 0.5
	var zname := WorldCoords.zone_name_for_x(focus_gx, _is_expedition)
	if zname != _current_zone:
		_current_zone = zname
		zone_changed.emit(zname)


func _array_pos_sig(items: Array, extra_key: String) -> String:
	if items.is_empty():
		return ""
	var parts: PackedStringArray = []
	for item in items:
		if item is Dictionary:
			var d: Dictionary = item
			parts.append("%d,%d:%s" % [int(d.get("x", -1)), int(d.get("y", -1)), str(d.get(extra_key, ""))])
	return ";".join(parts)


func _update_sightline(delta: float) -> void:
	# Manual inspection keeps the selected landmark solid.
	var eye: Vector3 = _camera.global_position
	var focus: Vector3 = _fawn.get_world_pos() + Vector3.UP * 0.72 if _fawn != null else _cam_target
	if not _sightline_settling and _auto_follow == _last_sightline_auto and eye.distance_squared_to(_last_sightline_eye) < 0.000004 and focus.distance_squared_to(_last_sightline_focus) < 0.000004:
		return
	_last_sightline_eye = eye
	_last_sightline_focus = focus
	_last_sightline_auto = _auto_follow
	var active: bool = _auto_follow or _cam_target.distance_squared_to(focus) < 36.0
	var k_in: float = 1.0 - exp(-10.0 * delta)
	var k_out: float = 1.0 - exp(-9.0 * delta)
	var still_moving: bool = false

	for mesh in _landmark_bounds:
		var bounds: AABB = _landmark_bounds[mesh]
		var cur_fade: float = float(_landmark_fades.get(mesh, 0.0))
		var margin: float = 0.72 if cur_fade > 0.05 else 0.48
		var blocked: bool = false
		if _auto_follow or (active and mesh.has_meta("lamp")):
			var local_eye: Vector3 = mesh.to_local(eye)
			var local_focus: Vector3 = mesh.to_local(focus)
			var grown: AABB = bounds.grow(margin)
			blocked = grown.has_point(local_eye) or grown.intersects_segment(local_eye, local_focus) != null
		var target: float = 1.0 if blocked else 0.0
		var next_fade: float = lerpf(cur_fade, target, k_in if blocked else k_out)
		if absf(next_fade - target) < 0.004:
			next_fade = target
		else:
			still_moving = true
		if next_fade != cur_fade:
			_landmark_fades[mesh] = next_fade
			mesh.transparency = next_fade
			mesh.visible = next_fade < 1.0

	var reach_squared: float = (_cam_dist + 10.0) * (_cam_dist + 10.0)
	var lens_pad: float = 1.55
	for group in _tree_groups:
		var center: Vector3 = group["center"]
		var cur_fade: float = float(group["fade"])
		var blocked: bool = false
		if active and center.distance_squared_to(focus) < reach_squared:
			var crown: AABB = group["crown"]
			var trunk: AABB = group["trunk"]
			var margin: float = 0.55 if cur_fade > 0.05 else 0.32
			var cg: AABB = crown.grow(margin)
			var tg: AABB = trunk.grow(margin)
			# Also fade when zooming in places the camera lens inside or right next to a branch/trunk.
			blocked = (cg.has_point(eye) or tg.has_point(eye)
				or cg.grow(lens_pad).has_point(eye)
				or cg.intersects_segment(eye, focus) != null
				or tg.intersects_segment(eye, focus) != null)
		var target: float = 1.0 if blocked else 0.0
		var next_fade: float = lerpf(cur_fade, target, k_in if blocked else k_out)
		if absf(next_fade - target) < 0.004:
			next_fade = target
		else:
			still_moving = true
		if next_fade != cur_fade:
			group["fade"] = next_fade
			var tr: float = next_fade * 0.84
			for raw_mesh in (group["meshes"] as Array):
				var mesh: MeshInstance3D = raw_mesh as MeshInstance3D
				if is_instance_valid(mesh):
					mesh.transparency = tr
					mesh.set_instance_shader_parameter("sightline_fade", next_fade)
	_sightline_settling = still_moving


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
	if event is InputEventKey:
		var ke := event as InputEventKey
		if ke.pressed and not ke.echo and ke.keycode == KEY_C:
			_cinema_cam = not _cinema_cam
			if _cam_attrs != null and not _light_quality:
				_cam_attrs.dof_blur_near_enabled = _cinema_cam
			return

	if event is InputEventPanGesture:
		var pan := event as InputEventPanGesture
		if _recenter_guard > 0.0:
			return
		var vp := get_viewport()
		if vp != null and vp.gui_get_hovered_control() != null:
			return
		if pan.delta.length_squared() < 0.0004:
			return
		_auto_follow = false
		var forward := Vector3(-sin(_cam_yaw), 0.0, -cos(_cam_yaw))
		var right := Vector3(cos(_cam_yaw), 0.0, -sin(_cam_yaw))
		var pan_scale := _cam_dist * 0.042
		var dx := clampf(pan.delta.x, -2.5, 2.5)
		var dy := clampf(pan.delta.y, -2.5, 2.5)
		_cam_target += right * (dx * pan_scale) - forward * (dy * pan_scale)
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
		if _is_orbit_dragging and (mm.button_mask & (MOUSE_BUTTON_MASK_RIGHT | MOUSE_BUTTON_MASK_MIDDLE)) == 0:
			_is_orbit_dragging = false
		if _is_left_dragging and (mm.button_mask & MOUSE_BUTTON_MASK_LEFT) == 0:
			_is_left_dragging = false
			_drag_moved = false
		var delta_m := mm.relative
		_last_mouse_pos = mm.position

		if _is_orbit_dragging:
			_cam_yaw -= delta_m.x * 0.0065
			_cam_pitch = clampf(_cam_pitch - delta_m.y * 0.0055, -1.05, -0.22)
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

func _ensure_claw_slash_assets() -> void:
	if _claw_slash_tex != null and _claw_slash_mesh != null:
		return
	var w: int = 96
	var h: int = 32
	var img: Image = Image.create(w, h, false, Image.FORMAT_RGBA8)
	for y in range(h):
		var ny: float = (float(y) / float(h - 1)) * 2.0 - 1.0
		for x in range(w):
			var nx: float = (float(x) / float(w - 1)) * 2.0 - 1.0
			# Slight calligraphic arc & razor-sharp tapered ends
			var curve_y: float = ny - 0.24 * (1.0 - nx * nx)
			var half_w: float = maxf(0.04, 0.44 * pow(maxf(0.0, 1.0 - nx * nx), 0.72))
			var core: float = clampf(1.0 - absf(curve_y) / half_w, 0.0, 1.0)
			var tip_fade: float = clampf(1.0 - pow(absf(nx), 2.4), 0.0, 1.0)
			var alpha: float = pow(core, 1.35) * tip_fade
			var hot: float = pow(core, 2.6)
			var col: Color = Color(0.60, 0.46, 0.30, alpha).lerp(Color(0.94, 0.81, 0.62, alpha), hot * 0.65)
			img.set_pixel(x, y, col)
	_claw_slash_tex = ImageTexture.create_from_image(img)
	_claw_slash_mesh = QuadMesh.new()
	_claw_slash_mesh.size = Vector2(0.23, 0.035)


func _spawn_claw_slash(impact_pt: Vector3, attack_yaw: float) -> void:
	if _fx_root == null:
		return
	_ensure_claw_slash_assets()
	var pivot: Node3D = Node3D.new()
	pivot.position = impact_pt + Vector3.UP * 0.26
	pivot.rotation = Vector3(0.0, attack_yaw + 0.55, 0.0)
	var mat: StandardMaterial3D = StandardMaterial3D.new()
	mat.albedo_texture = _claw_slash_tex
	mat.albedo_color = Color(1.0, 0.94, 0.88, 0.96)
	mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mat.depth_draw_mode = BaseMaterial3D.DEPTH_DRAW_DISABLED
	mat.no_depth_test = false
	for i in range(3):
		var offset: float = float(i - 1)
		var streak: MeshInstance3D = MeshInstance3D.new()
		streak.mesh = _claw_slash_mesh
		streak.material_override = mat
		streak.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		streak.position = Vector3(offset * 0.02, offset * 0.030, offset * 0.01)
		streak.rotation = Vector3(0.18, 0.0, -0.46 + offset * 0.08)
		var len_mul: float = 1.08 if i == 1 else 0.86
		streak.scale = Vector3(len_mul, 1.0, 1.0)
		pivot.add_child(streak)
	pivot.scale = Vector3(0.32, 0.32, 0.32)
	_fx_root.add_child(pivot)
	_claw_slashes.append({"root": pivot, "mat": mat, "age": 0.0, "max_age": 0.16})


func trigger_predator_impact(impact_pt: Vector3, trigger_fawn_hit: bool = true, attack_yaw: float = 0.0) -> void:
	_hitstop_timer = 0.045
	_shake_amp = 0.085
	_shake_duration = 0.18
	_shake_timer = 0.30
	_spawn_claw_slash(impact_pt, attack_yaw)
	if trigger_fawn_hit and _fawn != null:
		_fawn.react_to_injury("predator", Vector3(sin(attack_yaw), 0, cos(attack_yaw)))


func is_in_hitstop() -> bool:
	return _hitstop_timer > 0.0


func _process(delta: float) -> void:
	if not visible:
		return
	var dt: float = minf(delta, 0.05)
	_time += dt
	var anim_dt: float = dt
	if _hitstop_timer > 0.0:
		_hitstop_timer = maxf(0.0, _hitstop_timer - dt)
		anim_dt = dt * 0.08
	_update_atmosphere(delta)
	_update_contacts(anim_dt)
	_update_foliage_sway(anim_dt)
	_update_critters(anim_dt)
	if _lynx != null:
		_lynx.animate(self, anim_dt)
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

	# Animate 3D predator claw-slash ribbons (real-time delta so flash pops crisply during hitstop)
	for i in range(_claw_slashes.size() - 1, -1, -1):
		var cs: Dictionary = _claw_slashes[i]
		cs["age"] = float(cs["age"]) + delta
		var ratio: float = float(cs["age"]) / float(cs["max_age"])
		var raw_root: Variant = cs.get("root", null)
		if not is_instance_valid(raw_root):
			_claw_slashes.remove_at(i)
			continue
		var root: Node3D = raw_root as Node3D
		if ratio >= 1.0:
			root.queue_free()
			_claw_slashes.remove_at(i)
		else:
			var pop: float = clampf(ratio / 0.28, 0.0, 1.0)
			var ease_pop: float = 1.0 - pow(1.0 - pop, 3.0)
			root.scale = Vector3(lerpf(0.32, 1.48, ease_pop), lerpf(0.32, 1.18, ease_pop), 1.0)
			var mat: StandardMaterial3D = cs.get("mat", null) as StandardMaterial3D
			if mat != null:
				var fade: float = 1.0 if ratio < 0.35 else (1.0 - (ratio - 0.35) / 0.65)
				mat.albedo_color.a = clampf(fade * fade * 0.42, 0.0, 1.0)
