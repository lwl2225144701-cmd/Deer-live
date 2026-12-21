class_name WoodlandAudio3D
extends Node3D

# Restrained 3D spatial woodland soundscape manager for DeerLive (林间小鹿).
# - Supports drop-in field recordings (.ogg preferred over .wav) in res://assets/audio/
# - Spatializes brook water along the stream valley and cottage lamp latch at the cottage porch
# - Crossfades wind, rain, and night crickets smoothly from backend environment snapshots
# - Plays distance-attenuated pooled 3D hoofsteps (grass / wood / water), fawn micro-SFX, and visitor chimes
# - Automatically ducks when paused or unfocused, and supports clean mute toggling (hotkey N)

const SFX_POOL_SIZE := 8
const SILENT_DB := -60.0

var _audio_dir: String = ""
var _streams: Dictionary = {} # base_name -> AudioStream
var _rng: RandomNumberGenerator = RandomNumberGenerator.new()

# Ambient loops
var _stream_player: AudioStreamPlayer3D
var _wind_player: AudioStreamPlayer
var _rain_player: AudioStreamPlayer
var _night_player: AudioStreamPlayer

# Dedicated cottage spatial SFX player + pooled world 3D SFX players
var _cottage_player: AudioStreamPlayer3D
var _sfx_pool: Array[AudioStreamPlayer3D] = []
var _sfx_cursor: int = 0

# Smooth crossfade & ducking state
var _target_daylight: String = "day"
var _target_weather: String = "clear"
var _target_season: String = "spring"
var _is_paused: bool = false
var _is_focused: bool = true
var _is_muted: bool = false
var _is_active: bool = true

var _wind_gain: float = 0.0
var _rain_gain: float = 0.0
var _night_gain: float = 0.0
var _stream_gain: float = 0.0
var _master_gain: float = 1.0


func setup(stream_pos: Vector3, cottage_pos: Vector3) -> void:
	name = "WoodlandAudio3D"
	_rng.seed = 20261212
	var project_dir: String = ProjectSettings.globalize_path("res://")
	_audio_dir = project_dir.path_join("assets/audio").simplify_path()

	# Preload all ambient loops and one-shot SFX (prefers .ogg if user replaces assets, else .wav)
	for loop_name in ["stream_loop", "wind_loop", "rain_loop", "night_crickets_loop"]:
		_load_stream(String(loop_name), true)
	for sfx_name in [
		"hoof_grass", "hoof_wood", "hoof_water", "pluck", "bramble", "sink", "twig", "lynx",
		"fawn_drink", "fawn_eat", "fawn_shake",
		"visitor_call", "visitor_offer", "lamp_toggle",
	]:
		_load_stream(String(sfx_name), false)

	# 1. Spatialized woodland brook centered in the stream valley
	_stream_player = AudioStreamPlayer3D.new()
	_stream_player.name = "StreamAmbient3D"
	_stream_player.position = stream_pos
	_stream_player.unit_size = 8.5
	_stream_player.max_distance = 38.0
	_stream_player.attenuation_model = AudioStreamPlayer3D.ATTENUATION_INVERSE_DISTANCE
	_stream_player.volume_db = SILENT_DB
	_stream_player.stream = _get_stream("stream_loop")
	add_child(_stream_player)

	# 2. Global crossfaded atmospheric beds
	_wind_player = _make_ambient_player("WindAmbient", "wind_loop")
	_rain_player = _make_ambient_player("RainAmbient", "rain_loop")
	_night_player = _make_ambient_player("NightCricketsAmbient", "night_crickets_loop")

	# 3. Dedicated cottage porch spatial player for lamp toggle
	_cottage_player = AudioStreamPlayer3D.new()
	_cottage_player.name = "CottageLampSFX3D"
	_cottage_player.position = cottage_pos
	_cottage_player.unit_size = 10.0
	_cottage_player.max_distance = 44.0
	_cottage_player.attenuation_model = AudioStreamPlayer3D.ATTENUATION_INVERSE_DISTANCE
	add_child(_cottage_player)

	# 4. Pooled 3D one-shot SFX players for footsteps, fawn actions, and visitor chimes
	for i in range(SFX_POOL_SIZE):
		var p := AudioStreamPlayer3D.new()
		p.name = "WoodlandSFX_%d" % i
		p.unit_size = 9.0
		p.max_distance = 40.0
		p.attenuation_model = AudioStreamPlayer3D.ATTENUATION_INVERSE_DISTANCE
		add_child(p)
		_sfx_pool.append(p)

	_ensure_loops_playing()


func _make_ambient_player(node_name: String, stream_key: String) -> AudioStreamPlayer:
	var p := AudioStreamPlayer.new()
	p.name = node_name
	p.volume_db = SILENT_DB
	p.stream = _get_stream(stream_key)
	add_child(p)
	return p


func _load_stream(base_name: String, should_loop: bool) -> AudioStream:
	if _streams.has(base_name):
		return _streams[base_name] as AudioStream

	# Prefer .ogg drop-in replacement if present, otherwise load .wav directly without requiring .import files
	var ogg_path: String = _audio_dir.path_join("%s.ogg" % base_name)
	if FileAccess.file_exists(ogg_path):
		var ogg_stream: AudioStreamOggVorbis = AudioStreamOggVorbis.load_from_file(ogg_path)
		if ogg_stream != null:
			ogg_stream.loop = should_loop
			_streams[base_name] = ogg_stream
			return ogg_stream

	var wav_path: String = _audio_dir.path_join("%s.wav" % base_name)
	if FileAccess.file_exists(wav_path):
		var wav_stream: AudioStreamWAV = AudioStreamWAV.load_from_file(wav_path)
		if wav_stream != null:
			if should_loop:
				wav_stream.loop_mode = AudioStreamWAV.LOOP_FORWARD
				wav_stream.loop_begin = 0
				var sample_bytes: int = 2 if wav_stream.format == AudioStreamWAV.FORMAT_16_BITS else 1
				var channels: int = 2 if wav_stream.stereo else 1
				wav_stream.loop_end = int(wav_stream.data.size() / maxi(1, sample_bytes * channels))
			else:
				wav_stream.loop_mode = AudioStreamWAV.LOOP_DISABLED
			_streams[base_name] = wav_stream
			return wav_stream

	return null


func _get_stream(base_name: String) -> AudioStream:
	if _streams.has(base_name):
		return _streams[base_name] as AudioStream
	return null


func _ready() -> void:
	_ensure_loops_playing()


func _exit_tree() -> void:
	_streams.clear()


func _ensure_loops_playing() -> void:
	if not _is_active or not is_inside_tree():
		return
	if _stream_player != null and _stream_player.stream != null and not _stream_player.playing:
		_stream_player.play()
	if _wind_player != null and _wind_player.stream != null and not _wind_player.playing:
		_wind_player.play()
	if _rain_player != null and _rain_player.stream != null and not _rain_player.playing:
		_rain_player.play()
	if _night_player != null and _night_player.stream != null and not _night_player.playing:
		_night_player.play()


func set_active(active: bool) -> void:
	_is_active = active
	if not _is_active:
		for p in [_stream_player, _wind_player, _rain_player, _night_player, _cottage_player]:
			if p != null and p.playing:
				p.stop()
		for sp in _sfx_pool:
			if sp != null and sp.playing:
				sp.stop()
	else:
		_ensure_loops_playing()


func set_cottage_position(pos: Vector3) -> void:
	if _cottage_player != null:
		_cottage_player.position = pos


func set_muted(muted: bool) -> void:
	_is_muted = muted


func is_muted() -> bool:
	return _is_muted


func set_window_focused(focused: bool) -> void:
	_is_focused = focused


func update_atmosphere(daylight: String, weather: String, season: String, paused: bool) -> void:
	_target_daylight = daylight
	_target_weather = weather
	_target_season = season
	_is_paused = paused


func play_footstep(surface_type: String, world_pos: Vector3, intensity: float = 1.0) -> void:
	if not _is_active or _is_muted or _master_gain < 0.02:
		return
	var key: String = "hoof_grass"
	var base_db: float = -16.5
	if surface_type == "wood":
		key = "hoof_wood"
		base_db = -12.5
	elif surface_type == "water":
		key = "hoof_water"
		base_db = -13.0
	var vel_db: float = lerpf(-4.0, 2.0, clampf((intensity - 0.45) / 0.9, 0.0, 1.0))
	_play_spatial_sfx(key, world_pos, base_db + vel_db, _rng.randf_range(0.92, 1.08))


func play_action_sfx(kind: String, world_pos: Vector3) -> void:
	if not _is_active or _is_muted or _master_gain < 0.02:
		return
	match kind:
		"spores":
			_play_spatial_sfx("fawn_shake", world_pos, -15.5, _rng.randf_range(0.68, 0.76))
		"pluck", "bramble", "sink", "twig", "lynx":
			_play_spatial_sfx(kind, world_pos, -10.0 if kind == "lynx" else -13.0, _rng.randf_range(0.94, 1.05))
		"drink":
			_play_spatial_sfx("fawn_drink", world_pos, -13.5, _rng.randf_range(0.95, 1.06))
		"eat":
			_play_spatial_sfx("fawn_eat", world_pos, -14.0, _rng.randf_range(0.94, 1.07))
		"shake":
			_play_spatial_sfx("fawn_shake", world_pos, -11.5, _rng.randf_range(0.96, 1.05))
		"visitor_call":
			_play_spatial_sfx("visitor_call", world_pos, -10.5, _rng.randf_range(0.97, 1.03))
		"visitor_offer":
			_play_spatial_sfx("visitor_offer", world_pos, -12.5, _rng.randf_range(0.94, 1.06))


func play_lamp_toggle(world_pos: Vector3) -> void:
	if not _is_active or _is_muted or _master_gain < 0.02 or _cottage_player == null or not is_inside_tree():
		return
	var s: AudioStream = _get_stream("lamp_toggle")
	if s == null:
		return
	_cottage_player.position = world_pos
	_cottage_player.stream = s
	_cottage_player.pitch_scale = _rng.randf_range(0.96, 1.04)
	_cottage_player.volume_db = _apply_master_db(-11.0)
	_cottage_player.play()


func _play_spatial_sfx(stream_key: String, world_pos: Vector3, base_db: float, pitch: float) -> void:
	if not is_inside_tree():
		return
	var s: AudioStream = _get_stream(stream_key)
	if s == null or _sfx_pool.is_empty():
		return
	var chosen: AudioStreamPlayer3D = null
	for i in range(_sfx_pool.size()):
		var idx: int = (_sfx_cursor + i) % _sfx_pool.size()
		if not _sfx_pool[idx].playing:
			chosen = _sfx_pool[idx]
			_sfx_cursor = (idx + 1) % _sfx_pool.size()
			break
	if chosen == null:
		chosen = _sfx_pool[_sfx_cursor]
		_sfx_cursor = (_sfx_cursor + 1) % _sfx_pool.size()

	chosen.position = world_pos
	chosen.stream = s
	chosen.pitch_scale = pitch
	chosen.volume_db = _apply_master_db(base_db)
	chosen.play()


func _apply_master_db(base_db: float) -> float:
	if _is_muted or _master_gain <= 0.002:
		return SILENT_DB
	return clampf(base_db + linear_to_db(_master_gain), SILENT_DB, 0.0)


func _gain_to_db(gain: float, peak_db: float) -> float:
	var effective: float = gain * _master_gain
	if _is_muted or effective <= 0.002:
		return SILENT_DB
	return clampf(peak_db + linear_to_db(effective), SILENT_DB, 0.0)


func _process(delta: float) -> void:
	if not _is_active:
		return
	var dt: float = minf(delta, 0.1)
	var k_env: float = clampf(dt * 1.45, 0.0, 1.0)
	var k_master: float = clampf(dt * 4.5, 0.0, 1.0)

	# Master auto-ducking: quiet when paused or when window loses focus; silent when muted
	var desired_master: float = 1.0
	if _is_muted:
		desired_master = 0.0
	else:
		if not _is_focused:
			desired_master *= 0.28
		if _is_paused:
			desired_master *= 0.52
	_master_gain = lerpf(_master_gain, desired_master, k_master)

	# Target ambient mix weights (storybook restraint: warm, soft, never fatiguing)
	var tgt_stream: float = 0.92 if _target_weather != "snow" else 0.55
	var tgt_wind: float = 0.45
	if _target_weather == "rain":
		tgt_wind = 0.88
	elif _target_weather == "snow" or _target_season == "winter":
		tgt_wind = 0.72
	elif _target_daylight == "night":
		tgt_wind = 0.34

	var tgt_rain: float = 1.0 if _target_weather == "rain" else (0.18 if _target_weather == "snow" else 0.0)

	var tgt_night: float = 0.0
	if _target_weather != "rain" and _target_weather != "snow" and _target_season != "winter":
		var cricket_season: float = 1.15 if _target_season == "summer" else (0.75 if _target_season == "autumn" else 0.92)
		if _target_daylight == "night":
			tgt_night = clampf(0.85 * cricket_season, 0.0, 1.0)
		elif _target_daylight == "dusk":
			tgt_night = clampf(0.32 * cricket_season, 0.0, 1.0)

	_stream_gain = lerpf(_stream_gain, tgt_stream, k_env)
	_wind_gain = lerpf(_wind_gain, tgt_wind, k_env)
	_rain_gain = lerpf(_rain_gain, tgt_rain, k_env)
	_night_gain = lerpf(_night_gain, tgt_night, k_env)

	if _stream_player != null:
		_stream_player.volume_db = _gain_to_db(_stream_gain, -11.5)
	if _wind_player != null:
		_wind_player.volume_db = _gain_to_db(_wind_gain, -16.5)
	if _rain_player != null:
		_rain_player.volume_db = _gain_to_db(_rain_gain, -14.5)
	if _night_player != null:
		_night_player.volume_db = _gain_to_db(_night_gain, -17.0)


func set_stream_position(pos: Vector3) -> void:
	_stream_player.position = pos
