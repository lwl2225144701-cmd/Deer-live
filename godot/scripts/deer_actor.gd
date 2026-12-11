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
var _atmosphere: AtmosphereLayer
var _rng := RandomNumberGenerator.new()
var _time: float = 0.0
var _idle_time: float = 0.0
var _rest_idle_time: float = 0.0
var _micro_anim: String = ""
var _micro_elapsed: float = 0.0
var _micro_duration: float = 0.0
var _next_micro_in: float = 3.8
var _last_micro_anim: String = ""
var _pending_micro_anim: String = ""
var _cluster_left: int = 0
var _critter_cooldown: float = 0.0

# 连续内在情绪与生理需求（0.0 ~ 1.0），驱动自然而非固定规则的肢体语言
var _arousal: float = 0.20      # 警觉/紧张度（陌生人、深林、受惊拉高，安全后平滑衰减）
var _comfort: float = 0.65      # 惬意/愉悦度（吃饱、熟人安抚、小屋旁拉高）
var _wetness: float = 0.0       # 潮湿感（淋雨/涉水累积，抖毛后释放清零）
var _groom_need: float = 0.25   # 理毛欲（悠闲时间与进食后累积，理毛后清零）
var _thirst: float = 0.35       # 饮水欲（随活动累积，溪边喝水后清零）

var _daylight: String = "day"
var _weather: String = "clear"
var _energy: float = 80.0
var _hunger: float = 20.0
var _health: float = 100.0
var _relationship_stage: String = "stranger"
var _visitor_intent: String = ""
var _visitor_nearby: bool = false
var _was_visitor_nearby: bool = false
var _near_water: bool = false
var _was_in_stream: bool = false
var _thinking: bool = false
var _thinking_elapsed: float = 0.0
var _bubble_text: String = ""
var _preview_pose: String = ""
var _preview_timer: float = 0.0


func set_atmosphere(atmo: AtmosphereLayer) -> void:
	_atmosphere = atmo


func setup(art: ArtRegistry, ui_font: Font) -> void:
	_art = art
	_rng.randomize()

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
	var was_thinking := _thinking
	_thinking = bool(sim.get("busy", false))
	if _thinking and not was_thinking:
		_thinking_elapsed = 0.0
	elif not _thinking:
		_thinking_elapsed = 0.0
	_energy = float(agent.get("energy", 80.0))
	_hunger = float(agent.get("hunger", 20.0))
	_health = float(agent.get("health", 100.0))
	_relationship_stage = String(snapshot.get("relationshipView", {}).get("stage", "stranger"))
	var env: Dictionary = snapshot.get("environmentView", {})
	var daylight := String(env.get("daylight", "day"))
	_daylight = daylight
	_weather = String(env.get("weather", "clear"))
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
				var ev_view: Dictionary = view_by_tick.get(ev_tick, {})
				_visitor_intent = String(ev_view.get("visitorIntent", "") if ev_view.get("visitorIntent") != null else "")
				_queued_clips.append(_make_clip(ev, ev_view, agent))
		if _queued_clips.size() > 4:
			_queued_clips = _queued_clips.slice(_queued_clips.size() - 4)
		_preview_pose = ""
	elif tick_num < _last_tick:
		_queued_clips.clear()
		_current_clip.clear()
		grid_pos = Vector2(float(agent.get("x", 2)), float(agent.get("y", 2)))
		position = WorldCoords.grid_vec_to_world(grid_pos)

	_last_tick = tick_num

	# 感知涉水/上岸与访客关系（驱动连续内在情绪与自然反应）
	var ax := int(agent.get("x", 0))
	var ay := int(agent.get("y", 0))
	var in_stream := (ax == 5)
	if in_stream:
		_wetness = minf(1.0, _wetness + 0.42)
	elif _was_in_stream and _wetness >= 0.35 and _pending_micro_anim.is_empty():
		_pending_micro_anim = "shake"
	_was_in_stream = in_stream

	_near_water = (ax >= 4 and ax <= 6)
	var places: Array = world.get("places", [])
	for p in places:
		if typeof(p) == TYPE_DICTIONARY:
			var pname := String(p.get("name", ""))
			if ("溪" in pname or "塘" in pname or "池" in pname or "河" in pname):
				if maxi(absi(int(p.get("x", -99)) - ax), absi(int(p.get("y", -99)) - ay)) <= 1:
					_near_water = true
					break

	var vis: Dictionary = snapshot.get("visitorView", {})
	var vision_r: int = int(snapshot.get("perception", {}).get("visionRadius", 3))
	_was_visitor_nearby = _visitor_nearby
	_visitor_nearby = false
	if bool(vis.get("present", false)) and vis.get("x") != null and vis.get("y") != null:
		var vx := int(vis["x"])
		var vy := int(vis["y"])
		if maxi(absi(vx - ax), absi(vy - ay)) <= vision_r:
			_visitor_nearby = true
			if _current_clip.is_empty() and _queued_clips.is_empty() and vx != ax:
				_facing = -1.0 if vx > ax else 1.0
				_heading = "side"
	if _visitor_nearby and not _was_visitor_nearby:
		if _relationship_stage == "familiar" or _visitor_intent == "approach-visitor":
			_comfort = minf(1.0, _comfort + 0.30)
			_arousal = maxf(0.0, _arousal - 0.15)
			if _pending_micro_anim.is_empty():
				_pending_micro_anim = "happy"
		else:
			_arousal = minf(1.0, _arousal + 0.45)
			if _pending_micro_anim.is_empty():
				_pending_micro_anim = "alert"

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
		var was_resting := _last_pose == "rest" or _last_pose == "rest_idle" or _last_pose == "sleep"
		_current_clip = _queued_clips.pop_front()
		var clip_type := String(_current_clip["type"])
		_elapsed = -RISE_DURATION if (was_resting and clip_type != "rest") else 0.0
		_micro_anim = ""
		_micro_elapsed = 0.0
		# 根据刚发生的真实事件调节内在情绪，并触发自然衔接动作
		if bool(_current_clip.get("hurt", false)):
			_arousal = minf(1.0, _arousal + 0.65)
			_comfort = maxf(0.0, _comfort - 0.35)
		if bool(_current_clip.get("care", false)):
			_comfort = minf(1.0, _comfort + 0.45)
			_arousal = maxf(0.0, _arousal - 0.30)
			_pending_micro_anim = "happy"
		elif was_resting and clip_type != "rest":
			_comfort = minf(1.0, _comfort + 0.15)
			_pending_micro_anim = "stretch"
		elif clip_type == "eat":
			_comfort = minf(1.0, _comfort + 0.28)
			_groom_need = minf(1.0, _groom_need + 0.38)
			if _energy >= 45.0:
				_pending_micro_anim = "happy" if _rng.randf() < 0.55 else "groom"
		elif clip_type == "move":
			_thirst = minf(1.0, _thirst + 0.08)
		var b: Vector2 = _current_clip["before"]
		var a: Vector2 = _current_clip["after"]
		if not is_equal_approx(b.x, a.x):
			_facing = -1.0 if a.x > b.x else 1.0
		# 统一保持 3/4 侧面绘本视角，避免切回旧版正/背面画风造成割裂
		_heading = "side"
		# 用连续活力分（精力+惬意-警觉+访客亲近意图）平滑决定小跑 vs 慢步
		if clip_type == "move" and _sprite.sprite_frames.has_animation("trot"):
			var liveliness := (_energy / 100.0) * 0.55 + _comfort * 0.35 - _arousal * 0.30
			if _visitor_intent == "approach-visitor":
				liveliness += 0.25
			elif _visitor_intent == "keep-distance" or _daylight == "night":
				liveliness -= 0.30
			if liveliness >= 0.52 or not _queued_clips.is_empty():
				_current_clip["pose"] = "trot"
				_current_clip["duration"] = 0.58
				_current_clip["total"] = 0.58 + (HURT_DURATION + RECOVERY_DURATION if bool(_current_clip["hurt"]) else 0.0)

	# 连续演化内在情绪与生理需求（累积 -> 触发 -> 释放）
	_update_internal_drives(delta)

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
			elif active:
				pose = String(_current_clip["pose"])
				progress = clampf(_elapsed / maxf(0.01, dur), 0.0, 1.0)
			elif String(_current_clip["type"]) == "rest":
				if _daylight == "night" and _rest_idle_time >= 7.5 and _sprite.sprite_frames.has_animation("sleep"):
					pose = "sleep"
				else:
					pose = "rest_idle" if _sprite.sprite_frames.has_animation("rest_idle") else "rest"
				progress = 1.0
			else:
				pose = "idle"
				progress = 1.0
			care_active = bool(_current_clip.get("care", false)) and active

	if not _preview_pose.is_empty() and _current_clip.is_empty():
		pose = _preview_pose
		progress = clampf(1.0 - _preview_timer / 2.4, 0.0, 1.0)

	# 连续需求 + 场景微事件（蝴蝶/萤火虫飞近）+ 聚簇有机节奏
	var waiting_for_model := _thinking and not active and _queued_clips.is_empty()
	if waiting_for_model:
		_thinking_elapsed += delta
	if _critter_cooldown > 0.0:
		_critter_cooldown = maxf(0.0, _critter_cooldown - delta)

	if pose == "idle":
		_idle_time += delta
		_rest_idle_time = 0.0
		if _heading != "side" and (_idle_time >= 0.9 or waiting_for_model or not _pending_micro_anim.is_empty()):
			_heading = "side"
		if not _micro_anim.is_empty():
			_micro_elapsed += delta
			if _micro_elapsed >= _micro_duration:
				_on_micro_finished(_micro_anim, waiting_for_model)
		else:
			# 1) 真实画面刺激：蝴蝶或萤火虫飞到附近时，转头抬头看一眼
			var triggered_by_critter := false
			if _pending_micro_anim.is_empty() and _critter_cooldown <= 0.0 and _atmosphere != null and _idle_time >= 1.2:
				var critter_pos: Variant = _atmosphere.get_nearest_critter_pos(position + Vector2(0.0, -DEER_HEIGHT * 0.45), 165.0)
				if typeof(critter_pos) == TYPE_VECTOR2 and _sprite.sprite_frames.has_animation("look_up"):
					var cp := critter_pos as Vector2
					if absf(cp.x - position.x) > 8.0:
						_facing = -1.0 if cp.x > position.x else 1.0
					_start_micro_anim("look_up")
					_critter_cooldown = _rng.randf_range(9.0, 16.0)
					triggered_by_critter = true
			# 2) 内在需求爆发或自然聚簇节奏
			if not triggered_by_critter:
				var urgent_wet := _wetness >= 0.72 and _last_micro_anim != "shake"
				var trigger_at := 0.25 if (not _pending_micro_anim.is_empty() or urgent_wet) else (1.7 if waiting_for_model else _next_micro_in)
				if _idle_time >= trigger_at:
					var chosen := _pick_next_micro_anim(waiting_for_model)
					if not chosen.is_empty() and _sprite.sprite_frames.has_animation(chosen):
						_start_micro_anim(chosen)
	elif pose == "rest_idle" or pose == "sleep":
		_rest_idle_time += delta
		_idle_time = 0.0
		_micro_anim = ""
		_micro_elapsed = 0.0
	else:
		_idle_time = 0.0
		_rest_idle_time = 0.0
		_micro_anim = ""
		_micro_elapsed = 0.0

	var render_pose := _micro_anim if (pose == "idle" and not _micro_anim.is_empty()) else pose
	_last_pose = pose
	position = WorldCoords.grid_vec_to_world(grid_pos)

	var use_dir := (render_pose == "walk" or render_pose == "idle") and _heading != "side"
	var anim_name := render_pose + ("_" + _heading if use_dir else "")
	if not _sprite.sprite_frames.has_animation(anim_name):
		anim_name = render_pose if _sprite.sprite_frames.has_animation(render_pose) else "idle"

	_sprite.animation = anim_name
	var frame_count := maxi(1, _sprite.sprite_frames.get_frame_count(anim_name))
	var frame_idx := mini(frame_count - 1, int(floor(progress * float(frame_count))))
	if anim_name == "idle":
		frame_idx = _art.sample_timed_frame("deer_idle", _idle_time, true, frame_count)
	elif anim_name == "rest_idle":
		frame_idx = _art.sample_timed_frame("deer_rest_idle", _rest_idle_time, true, frame_count)
	elif anim_name == "sleep":
		frame_idx = _art.sample_timed_frame("deer_sleep", _rest_idle_time, true, frame_count)
	elif anim_name == "trot" or anim_name == "walk":
		frame_idx = _art.sample_timed_frame("deer_" + anim_name, _elapsed, true, frame_count)
	elif pose == "idle" and not _micro_anim.is_empty():
		frame_idx = _art.sample_timed_frame("deer_" + anim_name, _micro_elapsed, false, frame_count)
	_sprite.frame = frame_idx

	var base_scale := DEER_HEIGHT / 256.0
	var breath := 1.0
	if (anim_name == "idle_south" or anim_name == "idle_north" or (pose == "rest" and not active)) and frame_count <= 1:
		breath = 1.0 + 0.010 * sin(_time * 2.0)
	var flip_x := 1.0 if use_dir else _facing
	_sprite.scale = Vector2(base_scale * flip_x, base_scale * breath)

	_update_berry_attachment(pose, active, frame_idx, progress)
	_fx.set_state(hurt_active, care_active, progress, DEER_HEIGHT)

	# Keep floating micro-bubble centered gently above fawn's head
	if _bubble_panel.visible:
		if _thinking:
			var dots := ".".repeat(1 + (int(floor(_time * 2.0)) % 3))
			var sec := int(floor(_thinking_elapsed))
			_bubble_label.text = "竖起耳朵思考中%s (%ds)" % [dots, sec] if sec >= 4 else "竖起耳朵思考中%s" % dots
		var bob := sin(_time * 2.8) * 2.0 if _thinking else 0.0
		var sz := _bubble_panel.get_combined_minimum_size()
		_bubble_panel.size = sz
		_bubble_panel.position = Vector2(-sz.x * 0.5, -DEER_HEIGHT * 0.94 - sz.y - 6.0 + bob)


func _update_internal_drives(delta: float) -> void:
	# 潮湿感：雨雪天缓慢累积，晴天慢慢风干
	if _weather == "rain":
		_wetness = minf(1.0, _wetness + delta * 0.065)
	elif _weather == "snow":
		_wetness = minf(1.0, _wetness + delta * 0.040)
	else:
		_wetness = maxf(0.0, _wetness - delta * 0.015)

	# 警觉度：深林/陌生访客拉高基线，安全草地逐渐平复
	var target_arousal := 0.12
	if grid_pos.x >= 11.0:
		target_arousal += 0.25
	if _visitor_nearby and _relationship_stage != "familiar":
		target_arousal += 0.28
	if _daylight == "night":
		target_arousal += 0.12
	_arousal = lerpf(_arousal, clampf(target_arousal, 0.0, 1.0), minf(1.0, delta * 0.08))

	# 惬意度：结合精力、饱腹、晴日与小屋附近平滑漂移
	var target_comfort := clampf((_energy / 100.0) * 0.45 + (1.0 - _hunger / 100.0) * 0.35, 0.0, 0.85)
	if grid_pos.x <= 3.5:
		target_comfort += 0.12
	if _visitor_nearby and _relationship_stage == "familiar":
		target_comfort += 0.18
	if _weather == "rain":
		target_comfort -= 0.15
	_comfort = lerpf(_comfort, clampf(target_comfort, 0.0, 1.0), minf(1.0, delta * 0.10))

	# 生理小需求缓慢累积
	_groom_need = minf(1.0, _groom_need + delta * (0.018 if _comfort >= 0.45 else 0.006))
	_thirst = minf(1.0, _thirst + delta * 0.010)


func _start_micro_anim(anim_key: String) -> void:
	_heading = "side"
	_micro_anim = anim_key
	_micro_elapsed = 0.0
	_micro_duration = _art.get_clip_duration_sec("deer_" + anim_key, 2.2)
	if anim_key == "drink":
		_micro_duration = 1.6


func _on_micro_finished(finished_anim: String, waiting_for_model: bool) -> void:
	# 做完对应动作立刻释放内在需求，避免重复死板抽签
	match finished_anim:
		"shake":
			_wetness = 0.05
		"groom":
			_groom_need = 0.0
			_comfort = minf(1.0, _comfort + 0.08)
		"drink":
			_thirst = 0.0
			_comfort = minf(1.0, _comfort + 0.10)
		"stretch":
			_comfort = minf(1.0, _comfort + 0.06)
		"alert":
			_arousal = maxf(0.10, _arousal - 0.12)

	_last_micro_anim = finished_anim
	_micro_anim = ""
	_micro_elapsed = 0.0
	_idle_time = 0.0

	# 聚簇有机节奏：偶尔连做 2 个小动作（短停顿），随后进入一段安静发呆（长停顿）
	if waiting_for_model:
		_next_micro_in = _rng.randf_range(2.2, 4.2)
		if finished_anim == "sniff" or finished_anim == "alert":
			_facing = -_facing
	elif _cluster_left > 0:
		_cluster_left -= 1
		_next_micro_in = _rng.randf_range(0.9, 2.0)
	else:
		if _rng.randf() < 0.35:
			_cluster_left = 1
		_next_micro_in = _rng.randf_range(5.0, 12.5)


func _pick_next_micro_anim(waiting_for_model: bool) -> String:
	if not _pending_micro_anim.is_empty():
		var forced := _pending_micro_anim
		_pending_micro_anim = ""
		if _sprite.sprite_frames.has_animation(forced):
			return forced

	# 基于连续需求与情绪分计算每个动作的软权重（概率抽样，而非硬切换）
	var weights: Dictionary = {}
	if waiting_for_model:
		weights["sniff"] = 1.6
		weights["alert"] = 0.8 + _arousal * 1.6
		weights["look_up"] = 0.9 + _comfort * 0.6
		if _wetness >= 0.45:
			weights["shake"] = _wetness * 2.2
	else:
		weights["sniff"] = 0.75 + _arousal * 0.4
		weights["look_up"] = (0.7 + _comfort * 0.6) if _daylight != "night" else 0.35
		weights["groom"] = maxf(0.05, _groom_need * 2.0 + _comfort * 0.6 - _arousal * 0.9)
		weights["stretch"] = maxf(0.05, _comfort * 0.75 - _arousal * 0.5)
		weights["alert"] = 0.15 + _arousal * 2.4
		weights["happy"] = maxf(0.0, (_comfort - 0.50) * 2.2 + (0.9 if (_visitor_nearby and _relationship_stage == "familiar") else 0.0))
		if _wetness >= 0.35:
			weights["shake"] = _wetness * 3.0
		if _near_water and _thirst >= 0.30:
			weights["drink"] = _thirst * 2.6 + 0.6

	# 降低刚做过的动作权重，防止机械重复
	if weights.has(_last_micro_anim):
		weights[_last_micro_anim] = float(weights[_last_micro_anim]) * 0.12

	var total_w := 0.0
	var candidates: Array[String] = []
	for key in weights.keys():
		var w := float(weights[key])
		if w > 0.01 and _sprite.sprite_frames.has_animation(key):
			candidates.append(key)
			total_w += w
	if total_w <= 0.0:
		return ""
	var roll := _rng.randf() * total_w
	var acc := 0.0
	for key in candidates:
		acc += float(weights[key])
		if roll <= acc:
			return key
	return candidates.back()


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
