class_name DeerActor
extends Node2D

# Woodland Storybook fawn actor:
# - All 12 hand-painted animation clips via AnimatedSprite2D + exact hoof anchor [0.5, 0.945]
# - Event-driven playback queue (move / gather / eat / rest / rise / hurt / recover)
# - Synced berry_bite mouth attachment during gather & eat
# - Ground contact shadow, hurt/care feedback particles, and floating parchment micro-bubble

const DEER_HEIGHT := 132.0
const HURT_DURATION := 0.62
const RECOVERY_DURATION := 0.50
const RISE_DURATION := 0.48
const ACTION_DURATIONS := {
	"move": 0.73,
	"explore": 1.08,
	"eat": 1.56,
	"rest": 1.35,
}
const ACTION_POSES := {
	"move": "walk",
	"explore": "gather",
	"eat": "eat",
	"rest": "rest",
}

var grid_pos: Vector2 = Vector2(2.0, 2.0)

var _art: ArtRegistry
var _sprite: AnimatedSprite2D
var _rim_mat: ShaderMaterial
var _lamp_light: PointLight2D
var _berry_sprite: Sprite2D
var _shadow: Sprite2D
var _fx: _ActionFx
var _bubble_panel: PanelContainer
var _bubble_label: Label

var _facing: float = 1.0 # 1.0 = facing left (native sprite orientation), -1.0 = flipped right
var _heading: String = "side"
var _last_tick: int = -1
var _last_pose: String = "idle"
var _current_clip: Dictionary = {}
var _queued_clips: Array[Dictionary] = []
var _elapsed: float = 0.0
var _time: float = 0.0
var _thinking: bool = false
var _bubble_text: String = ""
var _preview_pose: String = ""
var _preview_timer: float = 0.0


func setup(art: ArtRegistry, ui_font: Font) -> void:
	_art = art

	# Grounded multiply contact shadow tight beneath the fawn's four hooves (#383B1B, ~9% bottom-right)
	var shadow_rx := DEER_HEIGHT * 0.29
	var shadow_ry := DEER_HEIGHT * 0.082
	_shadow = VisualPalette.create_contact_shadow(
		shadow_rx,
		shadow_ry,
		VisualPalette.SHADOW_ALPHA_DEER,
		Vector2(shadow_rx * 2.0 * VisualPalette.SHADOW_OFFSET_RATIO.x, 3.0)
	)
	add_child(_shadow)

	_sprite = AnimatedSprite2D.new()
	_sprite.sprite_frames = _art.build_deer_sprite_frames()
	_sprite.centered = false
	var base_scale := DEER_HEIGHT / 256.0
	_sprite.scale = Vector2(base_scale, base_scale)
	_sprite.offset = Vector2(-256.0 * 0.5, -256.0 * 0.945)
	_sprite.animation = "idle"
	_rim_mat = VisualPalette.create_deer_rim_material()
	_sprite.material = _rim_mat
	add_child(_sprite)

	# Soft warm glow light around the fawn when the night cottage lamp is lit
	var rad_tex := _art.get_extra("light_radial")
	if rad_tex != null:
		_lamp_light = PointLight2D.new()
		_lamp_light.texture = rad_tex
		_lamp_light.color = Color("#ffd278")
		_lamp_light.texture_scale = 2.1
		_lamp_light.position = Vector2(0.0, -DEER_HEIGHT * 0.42)
		_lamp_light.energy = 0.0
		_lamp_light.visible = false
		add_child(_lamp_light)

	_berry_sprite = Sprite2D.new()
	_berry_sprite.visible = false
	add_child(_berry_sprite)

	_fx = _ActionFx.new()
	add_child(_fx)

	# Floating storybook micro-thought bubble above deer
	_bubble_panel = PanelContainer.new()
	_bubble_panel.mouse_filter = Control.MOUSE_FILTER_IGNORE
	_bubble_panel.z_index = 25
	var style := StyleBoxFlat.new()
	style.bg_color = Color(0.96, 0.94, 0.86, 0.92)
	style.border_color = Color(0.55, 0.47, 0.39, 0.48)
	style.set_border_width_all(1)
	style.set_corner_radius_all(12)
	style.content_margin_left = 10
	style.content_margin_right = 10
	style.content_margin_top = 4
	style.content_margin_bottom = 4
	_bubble_panel.add_theme_stylebox_override("panel", style)

	_bubble_label = Label.new()
	_bubble_label.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	_bubble_label.add_theme_color_override("font_color", WorldCoords.COL_INK)
	_bubble_label.add_theme_font_size_override("font_size", 13)
	if ui_font != null:
		_bubble_label.add_theme_font_override("font", ui_font)
	_bubble_panel.add_child(_bubble_label)
	_bubble_panel.visible = false
	add_child(_bubble_panel)


func preview_action(pose: String) -> void:
	if pose != "drink" and pose != "sleep":
		return
	_preview_pose = pose
	_preview_timer = 2.4


func apply_snapshot(snapshot: Dictionary) -> void:
	var world: Dictionary = snapshot.get("world", {})
	if world.is_empty():
		return
	var agent: Dictionary = world.get("agent", {})
	var tick_num: int = int(world.get("tick", 0))
	var events: Array = snapshot.get("events", [])
	var event_views: Array = snapshot.get("eventViews", [])
	var view_by_tick: Dictionary = {}
	for v in event_views:
		if typeof(v) == TYPE_DICTIONARY and v.has("tick"):
			view_by_tick[int(v["tick"])] = v

	var sim: Dictionary = snapshot.get("simulation", {})
	_thinking = bool(sim.get("busy", false))
	var env: Dictionary = snapshot.get("environmentView", {})
	var daylight := String(env.get("daylight", "day"))
	var lamp_on := bool(env.get("cottageLampOn", false))
	VisualPalette.update_shadow_for_daylight(_shadow, daylight)
	if _rim_mat != null:
		var rim_s := 1.0 if daylight == "day" else (1.15 if daylight == "dusk" else (0.85 if lamp_on else 0.30))
		_rim_mat.set_shader_parameter("rim_strength", rim_s)
	if _lamp_light != null:
		var night_lamp := lamp_on and daylight != "day"
		_lamp_light.visible = night_lamp
		_lamp_light.energy = 0.95 if (lamp_on and daylight == "night") else (0.45 if night_lamp else 0.0)

	if _last_tick < 0:
		grid_pos = Vector2(float(agent.get("x", 2)), float(agent.get("y", 2)))
		position = WorldCoords.grid_vec_to_world(grid_pos)
		if not events.is_empty():
			var latest: Dictionary = events.back()
			if int(latest.get("tick", -1)) == tick_num and String(latest.get("action", {}).get("type", "")) == "rest":
				_current_clip = _make_clip(latest, view_by_tick.get(tick_num, {}), agent)
				_elapsed = float(_current_clip["total"])
	elif tick_num > _last_tick:
		for ev in events:
			if typeof(ev) != TYPE_DICTIONARY:
				continue
			var ev_tick := int(ev.get("tick", -1))
			if ev_tick > _last_tick and ev_tick <= tick_num:
				_queued_clips.append(_make_clip(ev, view_by_tick.get(ev_tick, {}), agent))
		if _queued_clips.size() > 4:
			_queued_clips = _queued_clips.slice(_queued_clips.size() - 4)
		_preview_pose = ""
	elif tick_num < _last_tick:
		_queued_clips.clear()
		_current_clip.clear()
		grid_pos = Vector2(float(agent.get("x", 2)), float(agent.get("y", 2)))
		position = WorldCoords.grid_vec_to_world(grid_pos)

	_last_tick = tick_num

	# Idle curiosity facing toward nearby visitor
	if _current_clip.is_empty() and _queued_clips.is_empty():
		var vis: Dictionary = snapshot.get("visitorView", {})
		var vision_r: int = int(snapshot.get("perception", {}).get("visionRadius", 3))
		if bool(vis.get("present", false)) and vis.get("x") != null and vis.get("y") != null:
			var vx := int(vis["x"])
			var vy := int(vis["y"])
			var ax := int(agent.get("x", 0))
			var ay := int(agent.get("y", 0))
			if vx != ax and maxi(absi(vx - ax), absi(vy - ay)) <= vision_r:
				_facing = -1.0 if vx > ax else 1.0
				_heading = "side"

	_update_bubble_text(snapshot, view_by_tick)


func _update_bubble_text(snapshot: Dictionary, view_by_tick: Dictionary) -> void:
	var world: Dictionary = snapshot.get("world", {})
	if bool(world.get("dead", false)):
		_bubble_text = "倒在林间草地上…"
	elif _thinking:
		_bubble_text = "竖起耳朵思考中…"
	else:
		var events: Array = snapshot.get("events", [])
		if events.is_empty():
			_bubble_text = "初到林间，四处张望"
		else:
			var latest: Dictionary = events.back()
			var ev_tick := int(latest.get("tick", -1))
			var view: Dictionary = view_by_tick.get(ev_tick, {})
			var summary := String(view.get("summary", latest.get("outcome", "")))
			if summary.length() > 26:
				summary = summary.substr(0, 25) + "…"
			_bubble_text = summary
	_bubble_label.text = _bubble_text
	_bubble_panel.visible = not _bubble_text.is_empty()


func _make_clip(event: Dictionary, view: Dictionary, fallback_agent: Dictionary) -> Dictionary:
	var exp_dict: Dictionary = event.get("experience", {}) if typeof(event.get("experience")) == TYPE_DICTIONARY else {}
	var after_dict: Dictionary = exp_dict.get("after", fallback_agent) if typeof(exp_dict.get("after")) == TYPE_DICTIONARY else fallback_agent
	var action_dict: Dictionary = event.get("action", {}) if typeof(event.get("action")) == TYPE_DICTIONARY else {}
	var action_type := String(action_dict.get("type", "rest"))
	var after_pos := Vector2(float(after_dict.get("x", 2)), float(after_dict.get("y", 2)))
	var before_pos := after_pos
	if typeof(exp_dict.get("before")) == TYPE_DICTIONARY:
		var bd: Dictionary = exp_dict["before"]
		before_pos = Vector2(float(bd.get("x", after_pos.x)), float(bd.get("y", after_pos.y)))
	elif action_type == "move":
		before_pos = Vector2(after_pos.x - float(action_dict.get("dx", 0)), after_pos.y - float(action_dict.get("dy", 0)))

	var dur := float(ACTION_DURATIONS.get(action_type, 0.48))
	var pose := String(ACTION_POSES.get(action_type, "idle"))
	var hurt_reaction := (view.get("damage") != null) or (view.get("visitorStartle") != null)
	var care_reaction := view.get("visitorCare") != null
	return {
		"type": action_type,
		"pose": pose,
		"before": before_pos,
		"after": after_pos,
		"duration": dur,
		"hurt": hurt_reaction,
		"care": care_reaction,
		"collected": int(view.get("collectedAmount", 0)),
		"total": dur + (HURT_DURATION + RECOVERY_DURATION if hurt_reaction else 0.0),
	}


func _process(delta: float) -> void:
	if _sprite == null:
		return
	_time += delta

	if _preview_timer > 0.0:
		_preview_timer = maxf(0.0, _preview_timer - delta)
		if _preview_timer <= 0.0:
			_preview_pose = ""

	if not _current_clip.is_empty():
		var speed := 1.6 if not _queued_clips.is_empty() else 1.0
		_elapsed = minf(float(_current_clip["total"]), _elapsed + minf(0.06, delta) * speed)

	if not _queued_clips.is_empty() and (_current_clip.is_empty() or _elapsed >= float(_current_clip["total"])):
		var was_resting := _last_pose == "rest" or _last_pose == "sleep"
		_current_clip = _queued_clips.pop_front()
		_elapsed = -RISE_DURATION if (was_resting and String(_current_clip["type"]) != "rest") else 0.0
		var b: Vector2 = _current_clip["before"]
		var a: Vector2 = _current_clip["after"]
		if not is_equal_approx(b.x, a.x):
			_facing = -1.0 if a.x > b.x else 1.0
			_heading = "side"
		elif not is_equal_approx(b.y, a.y):
			_heading = "south" if a.y > b.y else "north"

	var pose := "idle"
	var progress := 0.0
	var active := false
	var hurt_active := false
	var care_active := false

	if not _current_clip.is_empty():
		var dur := float(_current_clip["duration"])
		var total := float(_current_clip["total"])
		var has_hurt := bool(_current_clip["hurt"])
		var b: Vector2 = _current_clip["before"]
		var a: Vector2 = _current_clip["after"]
		if _elapsed < 0.0:
			grid_pos = b
			pose = "rise"
			progress = clampf(1.0 + _elapsed / RISE_DURATION, 0.0, 1.0)
		else:
			var is_hurt := has_hurt and _elapsed >= dur and _elapsed < total
			var react_t := _elapsed - dur
			var recovering := is_hurt and react_t >= HURT_DURATION
			active = _elapsed < dur
			var move_t := clampf(_elapsed / maxf(0.01, dur), 0.0, 1.0) if String(_current_clip["type"]) == "move" else 1.0
			# Smooth watercolor step easing
			var smooth_t := move_t * move_t * (3.0 - 2.0 * move_t)
			grid_pos = b.lerp(a, smooth_t)
			if recovering:
				pose = "recover"
				progress = clampf((react_t - HURT_DURATION) / RECOVERY_DURATION, 0.0, 1.0)
			elif is_hurt:
				pose = "hurt"
				progress = clampf(react_t / HURT_DURATION, 0.0, 1.0)
				hurt_active = true
			elif active or String(_current_clip["type"]) == "rest":
				pose = String(_current_clip["pose"])
				progress = clampf(_elapsed / maxf(0.01, dur), 0.0, 1.0)
			else:
				pose = "idle"
				progress = 1.0
			care_active = bool(_current_clip.get("care", false)) and active

	if not _preview_pose.is_empty() and _current_clip.is_empty():
		pose = _preview_pose
		progress = clampf(1.0 - _preview_timer / 2.4, 0.0, 1.0)

	_last_pose = pose
	position = WorldCoords.grid_vec_to_world(grid_pos)

	var use_dir := (pose == "walk" or pose == "idle") and _heading != "side"
	var anim_name := pose + ("_" + _heading if use_dir else "")
	if not _sprite.sprite_frames.has_animation(anim_name):
		anim_name = pose if _sprite.sprite_frames.has_animation(pose) else "idle"

	_sprite.animation = anim_name
	var frame_count := maxi(1, _sprite.sprite_frames.get_frame_count(anim_name))
	var frame_idx := mini(frame_count - 1, int(floor(progress * float(frame_count))))
	if pose == "idle":
		frame_idx = int(floor(_time * 2.0)) % frame_count
	_sprite.frame = frame_idx

	var base_scale := DEER_HEIGHT / 256.0
	var breath := 1.0 + 0.008 * sin(_time * 2.4) if pose == "idle" else 1.0
	var flip_x := 1.0 if use_dir else _facing
	_sprite.scale = Vector2(base_scale * flip_x, base_scale * breath)

	_update_berry_attachment(pose, active, frame_idx, progress)
	_fx.set_state(hurt_active, care_active, progress, DEER_HEIGHT)

	# Keep floating micro-bubble centered gently above fawn's head
	if _bubble_panel.visible:
		var bob := sin(_time * 2.8) * 2.0 if _thinking else 0.0
		var sz := _bubble_panel.get_combined_minimum_size()
		_bubble_panel.size = sz
		_bubble_panel.position = Vector2(-sz.x * 0.5, -DEER_HEIGHT * 0.94 - sz.y - 6.0 + bob)


func _update_berry_attachment(pose: String, active: bool, frame_idx: int, progress: float) -> void:
	_berry_sprite.visible = false
	if not active:
		return
	if pose != "eat" and not (pose == "gather" and int(_current_clip.get("collected", 0)) > 0):
		return
	var char_meta := _art.get_asset_meta("deer_" + pose)
	var attach: Variant = char_meta.get("foodAttachment", null)
	if typeof(attach) != TYPE_DICTIONARY:
		return
	var frames: Array = attach.get("frames", [])
	if frame_idx < 0 or frame_idx >= frames.size():
		return
	var item: Variant = frames[frame_idx]
	if typeof(item) != TYPE_DICTIONARY:
		return
	var mouth: Array = item.get("mouth", [0.15, 0.5])
	var anchor: Array = char_meta.get("anchor", [0.5, 0.945])
	var asset_name := String(attach.get("asset", "berry_bite"))
	var asset_frame := int(item.get("assetFrame", 0))
	var size_ratio := float(attach.get("size", 0.14))
	if not _art.configure_sprite(_berry_sprite, asset_name, DEER_HEIGHT * size_ratio, asset_frame):
		return
	var fx := _facing * (float(mouth[0]) - float(anchor[0]) - 0.052) * DEER_HEIGHT
	var fy := (float(mouth[1]) - float(anchor[1]) + 0.012) * DEER_HEIGHT
	_berry_sprite.position = Vector2(fx, fy)
	_berry_sprite.scale.x = absf(_berry_sprite.scale.x) * _facing
	var alpha := minf(1.0, (1.0 - progress) * 8.0) if frame_idx == frames.size() - 1 else 1.0
	_berry_sprite.modulate = Color(1.0, 1.0, 1.0, alpha)
	_berry_sprite.visible = true


class _ActionFx:
	extends Node2D

	var _hurt: bool = false
	var _care: bool = false
	var _progress: float = 0.0
	var _height: float = 132.0

	func set_state(hurt: bool, care: bool, progress: float, height: float) -> void:
		if _hurt == hurt and _care == care and is_equal_approx(_progress, progress):
			return
		_hurt = hurt
		_care = care
		_progress = progress
		_height = height
		queue_redraw()

	func _draw() -> void:
		if _hurt:
			var rad := _height * (0.16 + 0.14 * _progress)
			var alpha := clampf(0.9 - _progress * 0.65, 0.0, 1.0)
			draw_set_transform(Vector2(0.0, -2.0), 0.0, Vector2(rad, rad * 0.34))
			draw_arc(Vector2.ZERO, 1.0, 0.0, TAU, 28, Color(1.0, 0.69, 0.47, alpha), 2.2 / maxf(1.0, rad))
			draw_set_transform(Vector2.ZERO, 0.0, Vector2.ONE)
			for dir in [-1.0, 1.0]:
				var p := Vector2(dir * rad, -_height * (0.32 + 0.22 * _progress))
				draw_circle(p, 3.0, Color(1.0, 0.83, 0.68, alpha))
		elif _care:
			var alpha := sin(_progress * PI) * 0.85
			for i in range(5):
				var angle := float(i) * 1.25 + _progress * 2.4
				var r := 22.0 + float(i % 2) * 10.0
				var pos := Vector2(cos(angle) * r, -_height * (0.28 + _progress * 0.38) + sin(angle) * 6.0)
				draw_circle(pos, 2.8, Color(0.99, 0.91, 0.64, alpha))
