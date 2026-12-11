class_name ArtRegistry
extends RefCounted

# Loads DeerLive's shared web/assets/storybook/manifest.json + textures directly
# without duplicating binaries or writing .import files into web/assets/.

var meta: Dictionary = {}
var textures: Dictionary = {} # key -> Array[Texture2D]
var extra: Dictionary = {}    # name -> Texture2D
var web_root_fs: String = ""
var loaded: bool = false


func load_all() -> bool:
	if loaded:
		return true

	# Locate web/ directory next to godot/ (or bundled inside res://assets if exported).
	var project_dir := ProjectSettings.globalize_path("res://")
	web_root_fs = project_dir.path_join("../web").simplify_path()

	var storybook_manifest_path := web_root_fs.path_join("assets/storybook/manifest.json")
	var base_manifest_path := web_root_fs.path_join("assets/manifest.json")

	var combined_assets: Dictionary = {}
	var base_data := _read_json(base_manifest_path)
	if base_data.has("assets") and typeof(base_data["assets"]) == TYPE_DICTIONARY:
		for k in base_data["assets"].keys():
			combined_assets[k] = base_data["assets"][k]

	var sb_data := _read_json(storybook_manifest_path)
	if sb_data.has("assets") and typeof(sb_data["assets"]) == TYPE_DICTIONARY:
		for k in sb_data["assets"].keys():
			combined_assets[k] = sb_data["assets"][k]

	if combined_assets.is_empty():
		push_error("ArtRegistry: 未找到 storybook manifest.json (%s)" % storybook_manifest_path)
		return false

	meta = combined_assets
	for key in meta.keys():
		var item: Dictionary = meta[key]
		var paths: Array = item.get("paths", [])
		var frames: Array[Texture2D] = []
		for rel_path in paths:
			var tex := _load_web_texture(String(rel_path))
			if tex != null:
				frames.append(tex)
		if not frames.is_empty():
			textures[key] = frames

	# Load Godot-specific helper textures from res://assets/extra/
	for name_key in ["cottage_window_glow", "light_radial", "paper_grain", "visitor_offer_1", "visitor_offer_2"]:
		var extra_fs := ProjectSettings.globalize_path("res://assets/extra/%s.png" % name_key)
		var tex := _load_fs_texture(extra_fs)
		if tex != null:
			extra[name_key] = tex

	loaded = true
	return true


func has_asset(key: String) -> bool:
	return textures.has(key) and not (textures[key] as Array).is_empty()


func get_texture(key: String, frame_index: int = 0) -> Texture2D:
	if not textures.has(key):
		return null
	var arr: Array = textures[key]
	if arr.is_empty():
		return null
	return arr[clampi(frame_index, 0, arr.size() - 1)]


func get_frames(key: String) -> Array:
	if not textures.has(key):
		return []
	return textures[key]


func get_extra(name_key: String) -> Texture2D:
	return extra.get(name_key, null)


func get_anchor(key: String) -> Vector2:
	if meta.has(key):
		var a: Array = meta[key].get("anchor", [0.5, 0.95])
		if a.size() >= 2:
			return Vector2(float(a[0]), float(a[1]))
	return Vector2(0.5, 0.95)


func get_asset_meta(key: String) -> Dictionary:
	return meta.get(key, {})


func configure_sprite(sprite: Sprite2D, key: String, target_height: float, frame_index: int = 0) -> bool:
	var tex := get_texture(key, frame_index)
	if tex == null:
		return false
	sprite.texture = tex
	sprite.centered = false
	var sz := tex.get_size()
	if sz.y <= 0.0:
		return false
	var s := target_height / sz.y
	sprite.scale = Vector2(s, s)
	var anchor := get_anchor(key)
	sprite.offset = Vector2(-sz.x * anchor.x, -sz.y * anchor.y)
	return true


func build_deer_sprite_frames() -> SpriteFrames:
	var sf := SpriteFrames.new()
	if sf.has_animation("default"):
		sf.remove_animation("default")

	var anim_specs: Array[Array] = [
		["idle", "deer_idle", 2.0, true],
		["idle_south", "deer_idle_south", 2.0, true],
		["idle_north", "deer_idle_north", 2.0, true],
		["walk", "deer_walk", 8.0, true],
		["walk_south", "deer_walk_south", 8.0, true],
		["walk_north", "deer_walk_north", 8.0, true],
		["eat", "deer_eat", 6.0, false],
		["gather", "deer_gather", 6.0, false],
		["drink", "deer_drink", 5.0, false],
		["sleep", "deer_sleep", 4.0, true],
		["rest", "deer_rest", 4.0, false],
		["rest_idle", "deer_rest_idle", 1.0, true],
		["sniff", "deer_sniff", 2.0, false],
		["groom", "deer_groom", 2.0, false],
		["stretch", "deer_stretch", 2.0, false],
		["shake", "deer_shake", 4.0, false],
		["look_up", "deer_look_up", 2.0, false],
		["happy", "deer_happy", 3.0, false],
		["alert", "deer_alert", 2.0, false],
		["trot", "deer_trot", 9.0, true],
		["rise", "deer_rise", 6.0, false],
		["hurt", "deer_hurt", 7.0, false],
		["recover", "deer_recover", 7.0, false],
	]

	for spec in anim_specs:
		var anim_name: String = spec[0]
		var asset_key: String = spec[1]
		var default_fps: float = spec[2]
		var should_loop: bool = spec[3]
		var frames := get_frames(asset_key)
		if frames.is_empty():
			continue
		sf.add_animation(anim_name)
		var fps := float(get_asset_meta(asset_key).get("fps", default_fps))
		if fps <= 0.0:
			fps = default_fps
		sf.set_animation_speed(anim_name, fps)
		sf.set_animation_loop(anim_name, should_loop)
		for tex in frames:
			sf.add_frame(anim_name, tex)

	return sf


func get_clip_duration_sec(asset_key: String, fallback_sec: float = 2.0) -> float:
	var durations: Variant = get_asset_meta(asset_key).get("frameDurationsMs", null)
	if typeof(durations) != TYPE_ARRAY or (durations as Array).is_empty():
		return fallback_sec
	var total_ms := 0.0
	for ms in durations:
		total_ms += maxf(1.0, float(ms))
	return maxf(0.1, total_ms / 1000.0)


func sample_timed_frame(asset_key: String, elapsed_sec: float, should_loop: bool, fallback_count: int) -> int:
	var count := maxi(1, fallback_count)
	var durations: Variant = get_asset_meta(asset_key).get("frameDurationsMs", null)
	if typeof(durations) != TYPE_ARRAY or (durations as Array).size() != count:
		var fps := maxf(1.0, float(get_asset_meta(asset_key).get("fps", 2.0)))
		var idx := int(floor(maxf(0.0, elapsed_sec) * fps))
		return (idx % count) if should_loop else mini(count - 1, idx)
	var total_ms := 0.0
	for ms in durations:
		total_ms += maxf(1.0, float(ms))
	if total_ms <= 0.0:
		return 0
	var t_ms := maxf(0.0, elapsed_sec * 1000.0)
	if should_loop:
		t_ms = fposmod(t_ms, total_ms)
	else:
		t_ms = minf(t_ms, total_ms - 0.001)
	var acc := 0.0
	for i in range(count):
		acc += maxf(1.0, float(durations[i]))
		if t_ms < acc:
			return i
	return count - 1


func _read_json(path: String) -> Dictionary:
	if not FileAccess.file_exists(path):
		return {}
	var text := FileAccess.get_file_as_string(path)
	if text.is_empty():
		return {}
	var parsed: Variant = JSON.parse_string(text)
	return parsed if typeof(parsed) == TYPE_DICTIONARY else {}


func _load_web_texture(web_rel_path: String) -> Texture2D:
	var clean := web_rel_path.trim_prefix("/")
	var fs_path := web_root_fs.path_join(clean)
	return _load_fs_texture(fs_path)


func _load_fs_texture(fs_path: String) -> Texture2D:
	if not FileAccess.file_exists(fs_path):
		return null
	var img := Image.new()
	var err := img.load(fs_path)
	if err != OK:
		return null
	return ImageTexture.create_from_image(img)
