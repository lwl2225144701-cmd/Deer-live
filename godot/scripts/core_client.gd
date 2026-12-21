class_name CoreClient
extends Node

# Connects Godot 4 to DeerLive's headless Node/TS Core via SSE (/api/events) + REST POSTs.
# Zero polling: receives instant snapshot/thinking/tick/visitor/environment/control events.

signal connected_changed(is_connected: bool, status_text: String)
signal state_received(event_type: String, snapshot: Dictionary)
signal action_error(message: String)
signal local_core_launching(message: String)

@export var host: String = "127.0.0.1"
@export var port: int = 4317
@export var auto_launch_local_core: bool = true

var is_connected: bool = false
var last_snapshot: Dictionary = {}
var _sse_highest_tick: int = -1

var _sse := HTTPClient.new()
var _sse_requested: bool = false
var _sse_bytes := PackedByteArray()
var _reconnect_timer: float = 0.0
var _reconnect_delay: float = 1.0
var _disconnect_grace: float = 0.0
var _ever_connected: bool = false
var _managed_core_pid: int = -1
var _auto_launch_attempted: bool = false
var _auto_launch_expedition: bool = true


func _ready() -> void:
	_sse.read_chunk_size = 65536
	_apply_runtime_overrides()
	_start_sse_connection()


func _exit_tree() -> void:
	_sse.close()
	stop_managed_core()


func _apply_runtime_overrides() -> void:
	var env_port := OS.get_environment("DEER_LIVE_PORT")
	if env_port.is_valid_int():
		var parsed := env_port.to_int()
		if parsed >= 1 and parsed <= 65535:
			port = parsed
	var no_auto_env := OS.get_environment("DEER_LIVE_NO_AUTO_CORE").strip_edges().to_lower()
	if no_auto_env == "1" or no_auto_env == "true":
		auto_launch_local_core = false
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--port="):
			var v := arg.substr(7)
			if v.is_valid_int():
				port = clampi(v.to_int(), 1, 65535)
		elif arg.begins_with("--host="):
			host = arg.substr(7)
		elif arg == "--no-auto-core":
			auto_launch_local_core = false
		elif arg == "--riverside":
			_auto_launch_expedition = false
		elif arg == "--expedition":
			_auto_launch_expedition = true


func base_url() -> String:
	return "http://%s:%d" % [host, port]


func _process(delta: float) -> void:
	if _disconnect_grace > 0.0:
		_disconnect_grace -= delta
		if _disconnect_grace <= 0.0 and not is_connected:
			connected_changed.emit(false, "等待森林内核连接 (%s:%d)" % [host, port])

	if _reconnect_timer > 0.0:
		_reconnect_timer -= delta
		if _reconnect_timer <= 0.0:
			_start_sse_connection()
		return

	var poll_err := _sse.poll()
	if poll_err != OK:
		if poll_err == ERR_BUSY:
			return
		_schedule_reconnect("等待森林内核连接 (%s:%d)" % [host, port])
		return

	var status := _sse.get_status()
	match status:
		HTTPClient.STATUS_DISCONNECTED, HTTPClient.STATUS_CANT_CONNECT, HTTPClient.STATUS_CANT_RESOLVE, HTTPClient.STATUS_CONNECTION_ERROR, HTTPClient.STATUS_TLS_HANDSHAKE_ERROR:
			_schedule_reconnect("未连接到森林内核 (%s:%d)" % [host, port])
		HTTPClient.STATUS_CONNECTED:
			if not _sse_requested:
				var headers := PackedStringArray([
					"Accept: text/event-stream",
					"Cache-Control: no-cache",
				])
				var req_err := _sse.request(HTTPClient.METHOD_GET, "/api/events", headers)
				if req_err != OK:
					_schedule_reconnect("订阅实时事件流失败")
				else:
					_sse_requested = true
		HTTPClient.STATUS_BODY:
			if not is_connected:
				var code := _sse.get_response_code()
				if code != 200:
					_schedule_reconnect("内核事件流返回 HTTP %d" % code)
					return
				_set_connected(true, "已连接森林内核")
				_reconnect_delay = 1.0
			_drain_sse_chunks()


func _start_sse_connection() -> void:
	_sse.close()
	_sse_requested = false
	_sse_bytes.clear()
	var err := _sse.connect_to_host(host, port)
	if err != OK:
		_schedule_reconnect("无法连接 %s:%d" % [host, port])


func _schedule_reconnect(reason: String) -> void:
	_sse.close()
	_sse_requested = false
	_sse_bytes.clear()
	if not _ever_connected and auto_launch_local_core and not _auto_launch_attempted and can_launch_local_core():
		_auto_launch_attempted = true
		if launch_local_core(_auto_launch_expedition):
			var scene_label := "22×9 六区森林" if _auto_launch_expedition else "溪边三区森林"
			local_core_launching.emit("正在自动启动本地森林内核（%s）…" % scene_label)
			_set_connected(false, "正在启动本地森林内核 (%s:%d)…" % [host, port])
			return
	_set_connected(false, reason)
	_reconnect_timer = _reconnect_delay
	_reconnect_delay = minf(_reconnect_delay * 1.5, 4.0)


func _set_connected(flag: bool, text: String) -> void:
	if flag:
		_ever_connected = true
		_disconnect_grace = 0.0
		if is_connected:
			return
		is_connected = true
		connected_changed.emit(true, text)
		return
	var was_connected := is_connected
	is_connected = false
	# Give a brief 2.5s silent auto-reconnect grace window if we were previously live
	if was_connected and _ever_connected:
		_disconnect_grace = 2.5
	else:
		connected_changed.emit(false, text)


func _drain_sse_chunks() -> void:
	var guard := 0
	while _sse.get_status() == HTTPClient.STATUS_BODY and guard < 16:
		guard += 1
		var chunk := _sse.read_response_body_chunk()
		if chunk.is_empty():
			break
		_sse_bytes.append_array(chunk)
	_parse_complete_sse_frames()


func _parse_complete_sse_frames() -> void:
	# Find double newline (\n\n = 10, 10) at byte level so multi-byte UTF-8 chars never tear across chunks.
	while true:
		var split_idx := _find_frame_boundary(_sse_bytes)
		if split_idx < 0:
			break
		var frame_bytes := _sse_bytes.slice(0, split_idx)
		var sep_len := 4 if (split_idx + 3 < _sse_bytes.size() and _sse_bytes[split_idx] == 13 and _sse_bytes[split_idx + 1] == 10 and _sse_bytes[split_idx + 2] == 13 and _sse_bytes[split_idx + 3] == 10) else 2
		_sse_bytes = _sse_bytes.slice(split_idx + sep_len)
		var frame_text := frame_bytes.get_string_from_utf8()
		_handle_sse_frame(frame_text)


func _find_frame_boundary(buf: PackedByteArray) -> int:
	var n := buf.size()
	for i in range(n - 1):
		if buf[i] == 10 and buf[i + 1] == 10:
			return i
		if i + 3 < n and buf[i] == 13 and buf[i + 1] == 10 and buf[i + 2] == 13 and buf[i + 3] == 10:
			return i
	return -1


func _pulse_seq(state: Dictionary) -> int:
	var pulse: Variant = state.get("predatorPulse")
	return int(pulse.get("seq", 0)) if pulse is Dictionary else 0


func _older_than_live_state(state: Dictionary) -> bool:
	var tick: int = int(state.get("world", {}).get("tick", -1))
	var previous: int = int(last_snapshot.get("world", {}).get("tick", -1))
	if tick < maxi(previous, _sse_highest_tick):
		return true
	return tick == previous and _pulse_seq(state) < _pulse_seq(last_snapshot)


func _handle_sse_frame(frame_text: String) -> void:
	var trimmed := frame_text.strip_edges()
	if trimmed.is_empty() or trimmed.begins_with(":"):
		return
	var event_type := "message"
	var data_lines: PackedStringArray = []
	for line in frame_text.split("\n"):
		var clean := line.strip_edges(false, true)
		if clean.begins_with("event:"):
			event_type = clean.substr(6).strip_edges()
		elif clean.begins_with("data:"):
			data_lines.append(clean.substr(5).strip_edges())
	if data_lines.is_empty():
		return
	var raw_json := "\n".join(data_lines)
	var parsed: Variant = JSON.parse_string(raw_json)
	if typeof(parsed) == TYPE_DICTIONARY:
		var t := int(parsed.get("world", {}).get("tick", -1))
		if event_type == "snapshot":
			_sse_highest_tick = t
		elif _older_than_live_state(parsed):
			return
		elif t > _sse_highest_tick:
			_sse_highest_tick = t
		last_snapshot = parsed
		state_received.emit(event_type, parsed)


# --- REST commands ---

func send_control(action: String) -> void:
	_post_json("/api/control", {"action": action}, "control")


func send_visitor(payload: Dictionary) -> void:
	_post_json("/api/visitor", payload, "visitor")


func send_environment(patch: Dictionary) -> void:
	_post_json("/api/environment", patch, "environment")


func refresh_now() -> void:
	var req := HTTPRequest.new()
	add_child(req)
	req.request_completed.connect(func(result: int, code: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
		req.queue_free()
		if result != HTTPRequest.RESULT_SUCCESS or code != 200:
			return
		var parsed: Variant = JSON.parse_string(body.get_string_from_utf8())
		if typeof(parsed) == TYPE_DICTIONARY:
			if is_connected and _older_than_live_state(parsed):
				return
			_sse_highest_tick = int(parsed.get("world", {}).get("tick", -1))
			last_snapshot = parsed
			state_received.emit("snapshot", parsed)
	)
	req.request(base_url() + "/api/state")


func _post_json(path: String, payload: Dictionary, kind: String) -> void:
	var req := HTTPRequest.new()
	add_child(req)
	req.request_completed.connect(func(result: int, code: int, _headers: PackedStringArray, body: PackedByteArray) -> void:
		req.queue_free()
		if result != HTTPRequest.RESULT_SUCCESS:
			action_error.emit("无法发送请求到森林内核")
			return
		var parsed: Variant = JSON.parse_string(body.get_string_from_utf8())
		if code != 200:
			var err_msg := "操作失败 (HTTP %d)" % code
			if typeof(parsed) == TYPE_DICTIONARY and parsed.has("error"):
				err_msg = String(parsed["error"])
			action_error.emit(err_msg)
			return
		if typeof(parsed) == TYPE_DICTIONARY:
			var t: int = int(parsed.get("world", {}).get("tick", -1))
			var is_restart: bool = kind == "control" and String(payload.get("action", "")) == "restart"
			if is_restart:
				_sse_highest_tick = t
			# A pulse may have changed health without advancing the world tick.
			elif is_connected and _older_than_live_state(parsed):
				return
			last_snapshot = parsed
			state_received.emit("snapshot" if is_restart else kind, parsed)
	)
	var headers := PackedStringArray(["Content-Type: application/json"])
	var err := req.request(base_url() + path, headers, HTTPClient.METHOD_POST, JSON.stringify(payload))
	if err != OK:
		req.queue_free()
		action_error.emit("创建内核请求失败")


# --- Optional local Core lifecycle helper ---

func can_launch_local_core() -> bool:
	return host == "127.0.0.1" or host == "localhost"


func _resolve_node_binary() -> String:
	var env_node := OS.get_environment("DEER_LIVE_NODE_BIN").strip_edges()
	if not env_node.is_empty() and FileAccess.file_exists(env_node):
		return env_node
	var home := OS.get_environment("HOME")
	var candidates := PackedStringArray([
		"/opt/homebrew/bin/node",
		"/usr/local/bin/node",
		home.path_join(".volta/bin/node"),
		home.path_join(".nvm/current/bin/node"),
		home.path_join(".asdf/shims/node"),
		"/usr/bin/node",
	])
	for path in candidates:
		if not path.is_empty() and FileAccess.file_exists(path):
			return path
	var out: Array = []
	if OS.execute("zsh", PackedStringArray(["-lc", "which node"]), out, false) == 0 and out.size() > 0:
		var resolved := String(out[0]).strip_edges()
		if not resolved.is_empty() and FileAccess.file_exists(resolved):
			return resolved
	return "node"


func launch_local_core(expedition: bool = true) -> bool:
	if _managed_core_pid > 0 and OS.is_process_running(_managed_core_pid):
		return true
	var repo_dir := ProjectSettings.globalize_path("res://").path_join("..").simplify_path()
	var server_script := repo_dir.path_join("src/web/server.ts")
	if not FileAccess.file_exists(server_script):
		action_error.emit("未找到 src/web/server.ts，请在仓库根目录手动运行 npm run play")
		return false
	var node_bin := _resolve_node_binary()
	var mode_flag := "--expedition" if expedition else "--riverside"
	var escaped_dir := repo_dir.replace("\"", "\\\"")
	var escaped_node := node_bin.replace("\"", "\\\"")
	var cmd := "cd \"%s\" && DEER_LIVE_PORT=%d exec \"%s\" src/web/server.ts %s" % [escaped_dir, port, escaped_node, mode_flag]
	var pid := OS.create_process("sh", PackedStringArray(["-c", cmd]), false)
	if pid <= 0:
		action_error.emit("未能拉起 node 进程，请在终端运行 npm run play")
		return false
	_managed_core_pid = pid
	_reconnect_delay = 0.6
	_reconnect_timer = 0.6
	return true


func stop_managed_core() -> void:
	if _managed_core_pid <= 0:
		return
	var pid := _managed_core_pid
	_managed_core_pid = -1
	if not OS.is_process_running(pid):
		return
	var os_name := OS.get_name()
	if os_name == "macOS" or os_name == "Linux" or os_name == "FreeBSD":
		OS.execute("kill", PackedStringArray(["-TERM", str(pid)]))
		for _i in range(15):
			if not OS.is_process_running(pid):
				return
			OS.delay_msec(100)
	if OS.is_process_running(pid):
		OS.kill(pid)
