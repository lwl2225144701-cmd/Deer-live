class_name VisualPalette
extends RefCounted

# Centralized visual tuning constants for DeerLive's Woodland Storybook look.
# Tweak foliage warmth, breeze skew, contact shadows, river shimmer, deer rim light,
# pollen motes, and all 3 daylight presets from one file.

const FOLIAGE_GRADE_SHADER := preload("res://shaders/foliage_grade.gdshader")
const CONTACT_SHADOW_SHADER := preload("res://shaders/contact_shadow.gdshader")
const DEER_RIM_SHADER := preload("res://shaders/deer_rim_light.gdshader")

# --- 1. Scattered Trees & Shrubs Color Grading ---
# Aligns pale/cool scattered foliage with the warm olive-gold grove beside the cottage,
# without tinting stream_old_grove, stream_bank_group, cottage, bridge, deer, or ground.
const FOLIAGE_TINT := Color("#DFD9B0")
const FOLIAGE_TINT_MIX := 0.72
const FOLIAGE_BRIGHTNESS := 0.94
const FOLIAGE_CONTRAST := 1.13
const FOLIAGE_SATURATION := 1.22
const FOLIAGE_HUE_SHIFT_DEG := -4.0
const FOLIAGE_JITTER_BRIGHTNESS := 0.05 # ±5% deterministic brightness variation
const FOLIAGE_JITTER_HUE_DEG := 4.5     # ±5% deterministic hue variation

# Harmonized warm-moss watercolor ground tints so all 6 regions blend seamlessly with stream_floor.webp
const GROUND_LAWN_TINT := Color("#CFCF9E")
const GROUND_GRASS_TINT := Color("#C6C793")
const GROUND_PINE_TINT := Color("#C2B88C")
const GROUND_ROCK_TINT := Color("#C8C1A0")
const PROP_WARM_TINT := Color("#EFE6C8")
const PROP_WARM_TINT_MIX := 0.42
const PROP_WARM_BRIGHTNESS := 0.94
const PROP_WARM_CONTRAST := 1.08
const PROP_WARM_SATURATION := 1.12
const WARM_PROP_KEYS: Array[String] = ["cottage", "fence", "moss_rock", "log", "roots"]

# --- 1b. Gentle Woodland Breeze Sway (root-anchored horizontal skewX) ---
const BREEZE_SKEW_TREE_DEG := 0.80      # ±0.8 deg horizontal shear for trees
const BREEZE_SKEW_SHRUB_DEG := 1.05     # Slightly livelier breeze on shrubs/ferns/flowers
const BREEZE_PERIOD_MIN := 4.2          # 4–6 second cycle, staggered per instance
const BREEZE_PERIOD_MAX := 5.8

const GRADED_FOLIAGE_KEYS: Array[String] = [
	"oak", "willow", "pine", "sapling",
	"berry_empty", "berry_sparse", "berry_full",
	"fern", "flowers", "flowers_pink", "reeds", "grass",
]
const BREEZE_FOLIAGE_KEYS: Array[String] = [
	"oak", "willow", "pine", "sapling", "stream_old_grove", "stream_bank_group",
	"berry_empty", "berry_sparse", "berry_full",
	"fern", "flowers", "flowers_pink", "meadow_blossoms", "reeds", "grass",
]

# --- 2. Grounded Contact Shadows (Multiply, Deep Olive-Brown) ---
const SHADOW_COLOR := Color("#383B1B")
const SHADOW_ALPHA_TREE := 0.44
const SHADOW_ALPHA_SHRUB := 0.41
const SHADOW_ALPHA_DEER := 0.43
const SHADOW_ALPHA_BRIDGE := 0.42
const SHADOW_ALPHA_BRIDGE_WATER := 0.50 # Slightly deeper bridge shadow cast onto stream water
const SHADOW_ALPHA_PROP := 0.40
const SHADOW_OFFSET_RATIO := Vector2(0.09, 0.09)
const SHADOW_DUSK_STRETCH_X := 1.48     # Elongated low-sun shadows at dusk
const SHADOW_DUSK_OFFSET_MULT := 1.55

# --- 3. River Shimmer & Deer Rim Highlight ---
const RIVER_SHIMMER_COLOR := Color(1.0, 0.9725, 0.8784) # Soft warm-white glint
const RIVER_SHIMMER_ALPHA_DAY := 0.21                   # Subtle 0.15–0.25 flowing sheen
const RIVER_SHIMMER_ALPHA_DUSK := 0.18
const RIVER_SHIMMER_ALPHA_NIGHT := 0.08
const RIVER_SHIMMER_SPEED := 0.22

const DEER_RIM_COLOR := Color(1.0, 0.9412, 0.7451, 0.42) # rgba(255, 240, 190, 0.42)
const DEER_RIM_OFFSET_PX := Vector2(1.8, 1.8)
const DEER_BRIGHTEN := 1.04

# --- 4. Floating Mid-Ground Pollen / Sun Motes ---
const POLLEN_COUNT := 20                                # 15–25 slow drifting motes
const POLLEN_COLOR := Color(1.0, 0.949, 0.741, 1.0)     # Warm pale golden-yellow
const POLLEN_SIZE_MIN := 2.0                            # 2–4px diameter
const POLLEN_SIZE_MAX := 4.0

# --- 5. Multi-Time Global Lighting Presets ---
# (a) Clear Day (default)
const DAYLIGHT_SUN_ORIGIN := Vector2(0.18, 0.12)
const DAYLIGHT_SUN_CORE := Color(1.0, 0.9569, 0.8078, 0.22)    # rgba(255, 244, 206, 0.22)
const DAYLIGHT_SUN_MID := Color(1.0, 0.9569, 0.8078, 0.06)     # rgba(255, 244, 206, 0.06)
const DAYLIGHT_SUN_EDGE := Color(0.1765, 0.2275, 0.1412, 0.08) # rgba(45, 58, 36, 0.08)
# (b) Dusk Sunset
const DUSK_GRAD_WARM := Color(1.0, 0.5686, 0.3020, 0.25)       # rgba(255, 145, 77, 0.25)
const DUSK_GRAD_COOL := Color(0.4706, 0.2353, 0.3529, 0.18)    # rgba(120, 60, 90, 0.18)
# (c) Quiet Night + Warm Lamp Halos
const NIGHT_VEIL := Color(0.0784, 0.1255, 0.2667, 0.55)        # rgba(20, 32, 68, 0.55)
const LAMP_HALO_COLOR := Color(1.0, 0.8235, 0.4706, 0.45)      # rgba(255, 210, 120, 0.45)

static var _unit_white_tex: ImageTexture = null


static func should_grade_foliage(asset_key: String) -> bool:
	return GRADED_FOLIAGE_KEYS.has(asset_key)


static func should_sway_foliage(asset_key: String) -> bool:
	return BREEZE_FOLIAGE_KEYS.has(asset_key)


static func deterministic_unit(seed_a: float, seed_b: float, salt: float = 0.0) -> float:
	var h := sin(seed_a * 12.9898 + seed_b * 78.233 + salt * 37.719) * 43758.5453
	return (h - floor(h)) * 2.0 - 1.0


static func apply_foliage_material(sprite: Sprite2D, asset_key: String, gx: float, gy: float) -> void:
	var grade := should_grade_foliage(asset_key)
	var warm_prop := WARM_PROP_KEYS.has(asset_key)
	var sway := should_sway_foliage(asset_key)
	if not grade and not warm_prop and not sway:
		sprite.material = null
		return

	var mat := ShaderMaterial.new()
	mat.shader = FOLIAGE_GRADE_SHADER

	if grade:
		var b_jitter := deterministic_unit(gx, gy, 1.0) * FOLIAGE_JITTER_BRIGHTNESS
		var h_jitter := deterministic_unit(gx, gy, 2.0) * FOLIAGE_JITTER_HUE_DEG
		mat.set_shader_parameter("grade_enabled", true)
		mat.set_shader_parameter("tint_color", Vector3(FOLIAGE_TINT.r, FOLIAGE_TINT.g, FOLIAGE_TINT.b))
		mat.set_shader_parameter("tint_mix", FOLIAGE_TINT_MIX)
		mat.set_shader_parameter("brightness", FOLIAGE_BRIGHTNESS * (1.0 + b_jitter))
		mat.set_shader_parameter("contrast", FOLIAGE_CONTRAST)
		mat.set_shader_parameter("saturation", FOLIAGE_SATURATION)
		mat.set_shader_parameter("hue_shift_deg", FOLIAGE_HUE_SHIFT_DEG + h_jitter)
	elif warm_prop:
		mat.set_shader_parameter("grade_enabled", true)
		mat.set_shader_parameter("tint_color", Vector3(PROP_WARM_TINT.r, PROP_WARM_TINT.g, PROP_WARM_TINT.b))
		mat.set_shader_parameter("tint_mix", PROP_WARM_TINT_MIX)
		mat.set_shader_parameter("brightness", PROP_WARM_BRIGHTNESS)
		mat.set_shader_parameter("contrast", PROP_WARM_CONTRAST)
		mat.set_shader_parameter("saturation", PROP_WARM_SATURATION)
		mat.set_shader_parameter("hue_shift_deg", -2.0)
	else:
		mat.set_shader_parameter("grade_enabled", false)

	if sway:
		var is_large_tree := asset_key == "oak" or asset_key == "pine" or asset_key == "willow" or asset_key == "stream_old_grove" or asset_key == "stream_bank_group"
		var skew := BREEZE_SKEW_TREE_DEG if is_large_tree else BREEZE_SKEW_SHRUB_DEG
		if asset_key == "stream_old_grove":
			skew = 0.65
		var p01 := (deterministic_unit(gx, gy, 3.0) + 1.0) * 0.5
		var period := lerpf(BREEZE_PERIOD_MIN, BREEZE_PERIOD_MAX, p01)
		var phase := (deterministic_unit(gx, gy, 4.0) + 1.0) * PI
		mat.set_shader_parameter("skew_deg", skew)
		mat.set_shader_parameter("sway_period", period)
		mat.set_shader_parameter("sway_phase", phase)
	else:
		mat.set_shader_parameter("skew_deg", 0.0)

	sprite.material = mat


static func create_offer_material() -> ShaderMaterial:
	var mat := ShaderMaterial.new()
	mat.shader = FOLIAGE_GRADE_SHADER
	mat.set_shader_parameter("grade_enabled", true)
	mat.set_shader_parameter("tint_color", Vector3(0.98, 0.90, 0.80))
	mat.set_shader_parameter("tint_mix", 0.32)
	mat.set_shader_parameter("brightness", 0.92)
	mat.set_shader_parameter("contrast", 1.22)
	mat.set_shader_parameter("saturation", 1.48)
	mat.set_shader_parameter("hue_shift_deg", -6.0)
	mat.set_shader_parameter("skew_deg", 0.0)
	return mat


static func create_deer_rim_material() -> ShaderMaterial:
	var mat := ShaderMaterial.new()
	mat.shader = DEER_RIM_SHADER
	mat.set_shader_parameter("rim_color", DEER_RIM_COLOR)
	mat.set_shader_parameter("light_offset_px", DEER_RIM_OFFSET_PX)
	mat.set_shader_parameter("rim_strength", 1.0)
	mat.set_shader_parameter("brighten", DEER_BRIGHTEN)
	return mat


static func create_contact_shadow(rx: float, ry: float, center_alpha: float = SHADOW_ALPHA_PROP, offset_override: Variant = null) -> Sprite2D:
	if _unit_white_tex == null:
		var img := Image.create(2, 2, false, Image.FORMAT_RGBA8)
		img.fill(Color.WHITE)
		_unit_white_tex = ImageTexture.create_from_image(img)

	var sp := Sprite2D.new()
	sp.texture = _unit_white_tex
	sp.centered = true
	var base_scale := Vector2(rx, ry)
	var base_pos: Vector2 = (offset_override as Vector2) if typeof(offset_override) == TYPE_VECTOR2 else Vector2(rx * 2.0 * SHADOW_OFFSET_RATIO.x, ry * 2.0 * SHADOW_OFFSET_RATIO.y)
	sp.scale = base_scale
	sp.position = base_pos
	sp.set_meta("shadow_base_scale", base_scale)
	sp.set_meta("shadow_base_pos", base_pos)
	sp.set_meta("shadow_base_alpha", center_alpha)

	var mat := ShaderMaterial.new()
	mat.shader = CONTACT_SHADOW_SHADER
	mat.set_shader_parameter("shadow_color", Vector3(SHADOW_COLOR.r, SHADOW_COLOR.g, SHADOW_COLOR.b))
	mat.set_shader_parameter("center_alpha", center_alpha)
	sp.material = mat
	return sp


static func update_shadow_for_daylight(sp: Sprite2D, daylight: String, extra_origin: Vector2 = Vector2.ZERO) -> void:
	if sp == null or not sp.has_meta("shadow_base_scale"):
		return
	var base_scale: Vector2 = sp.get_meta("shadow_base_scale")
	var base_pos: Vector2 = sp.get_meta("shadow_base_pos")
	var base_alpha: float = float(sp.get_meta("shadow_base_alpha"))
	var stretch_x := SHADOW_DUSK_STRETCH_X if daylight == "dusk" else 1.0
	var offset_mult := SHADOW_DUSK_OFFSET_MULT if daylight == "dusk" else 1.0
	var alpha_mult := 0.85 if daylight == "night" else (1.08 if daylight == "dusk" else 1.0)
	sp.scale = Vector2(base_scale.x * stretch_x, base_scale.y)
	sp.position = extra_origin + base_pos * offset_mult
	if sp.material is ShaderMaterial:
		(sp.material as ShaderMaterial).set_shader_parameter("center_alpha", clampf(base_alpha * alpha_mult, 0.0, 0.72))
