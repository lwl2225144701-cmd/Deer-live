extends "res://tests/frontier_fauna.gd"

# Real-time choreography for the independent frontier study. Positions and
# ranges are in metres. The caller owns cooldowns and the test deer's body.
const PATROL: int = 0
const WATCH: int = 1
const STRIKE: int = 2
const RETURN: int = 3
const WARN: int = 1
const CONTACT: int = 2
const MISS: int = 3
# Patrol ellipse radii, angular speed, alert radius, wind-up, strike duration,
# and reach from the shoulders. The tiger is a single seeded individual.
enum Attr { LONG_AXIS, SHORT_AXIS, PACE, NOTICE, WINDUP, DURATION, REACH }
const PROFILE: Dictionary = {
	"wolf":    [2.85,1.22,0.52,5.6,1.48,0.66,0.96],
	"bear":    [0.81,0.46,0.36,3.9,1.76,0.83,1.11],
	"leopard":[0.42,0.22,0.30,4.8,1.34,0.55,0.94],
	"tiger":   [1.66,0.92,0.38,6.1,1.92,0.81,1.37]
}
var kind: String
var center: Vector2
var axis: Vector2
var params: Array
var state: int = PATROL
var point: Vector2
var facing: Vector2
var mark: Vector2
var launch: Vector2
var started: float
var phase: float
var on_route: float
var aim: Vector2
var target: Vector2
var hit: bool = false
var stride: float = 0.0
var gait: float = 0.0
var crouch: float = 0.0
var rearing: float = 0.0
var spring: float = 0.0
var tail: Array[Node3D] = []
var spine_height: float
var sockets: Dictionary[String,Vector3] = {}
var pads: Dictionary[String,float] = {}


func _init(world: ForestWorld3D, zone: Node3D, place: Dictionary, coat: ShaderMaterial, now: float) -> void:
	kind = place.kind
	super(world,zone,kind,1.0,coat)
	center = place.p
	axis = place.axis
	params = PROFILE[kind]
	phase = place.seed_phase
	spine_height = parts.Spine.position.y
	for limb: String in ["ForeL","ForeR","HindL","HindR"]:
		sockets[limb] = parts[limb].position
		pads[limb] = (parts.Spine.transform*parts[limb].transform*parts[limb+"Shin"].transform*parts[limb+"Paw"].transform).origin.y
	for i in 10:
		if parts.has("Tail%d"%i):
			tail.append(parts["Tail%d"%i])
	reset(now)


func _route(t: float) -> Vector2:
	return center + axis*(sin(t)*params[Attr.LONG_AXIS]) + axis.orthogonal()*(cos(t)*params[Attr.SHORT_AXIS])


func reset(now: float) -> void:
	state = PATROL
	on_route = phase + now*params[Attr.PACE]
	point = _route(on_route)
	facing = point.direction_to(_route(on_route+0.01))
	hit = false
	crouch = 0.0
	rearing = 0.0
	spring = 0.0
	stride = 0.0
	gait = now*4.1


func _turn(direction: Vector2, dt: float) -> void:
	if direction.length_squared() > 0.00001:
		facing = facing.rotated(clampf(facing.angle_to(direction),-dt*4.6,dt*4.6))


func _retreat(now: float) -> void:
	state = RETURN
	started = now


func advance(now: float, dt: float, deer: Vector2, night: bool, resting: bool, concealed: bool = false) -> int:
	if dt<=0.0:
		return 0
	var event: int = 0
	var before: Vector2 = point
	var gap: float = deer.distance_to(point)
	var within: float = center.distance_to(deer)
	var nocturnal: bool = kind == "leopard"
	var can_hunt: bool = (not nocturnal or night) and not resting and not concealed
	var ready: float = 0.0
	var lift: float = 0.0
	spring = 0.0
	match state:
		PATROL:
			# A hidden leopard waits low in cover. Wolves continuously follow
			# the long axis of the clearing. Patrol never depends on the camera.
			on_route = fposmod(on_route+dt*params[Attr.PACE],TAU)
			point = _route(on_route)
			_turn(_route(on_route+0.06)-point,dt)
			if can_hunt and within<4.65 and gap<params[Attr.NOTICE]:
				started = now
				state = WATCH
				mark = point
				hit = false
				event = WARN
		WATCH:
			var wait: float = (now-started)/params[Attr.WINDUP]
			_turn(deer-point,dt)
			if not can_hunt or within>4.95 or gap>params[Attr.NOTICE]+0.6:
				_retreat(now)
			else:
				if kind=="bear":
					lift = smoothstep(0.04,0.39,wait)*(1.0-smoothstep(0.64,0.98,wait))
				else:
					ready = smoothstep(0.05,0.72,wait)
				# Only the tiger sets its paws forward while stalking. A
				# moon bear holds its ground unless approached at close range.
				if kind=="tiger" and wait<0.85 and gap>2.25:
					point = point.move_toward(deer,0.83*dt)
				if wait>=1.0 and within <= (2.55 if kind=="bear" else 3.6):
					state = STRIKE
					started = now
					launch = point
					aim = facing if gap < 0.001 else point.direction_to(deer)
					target = point + aim*maxf(0.0,gap-float(params[Attr.REACH])*0.925)
				elif wait>1.7:
					_retreat(now)
					event = MISS
		STRIKE:
			var t: float = clampf((now-started)/params[Attr.DURATION],0.0,1.0)
			# Never retarget a leap in flight. A side step, dawn or a
			# withdrawal can prevent the hit even after the warning.
			point = launch.lerp(target,smoothstep(0.0,1.0,t))
			facing = aim
			spring = sin(PI*t)
			if not hit and t>=0.78 and can_hunt and point.distance_to(deer)<=params[Attr.REACH] and point.direction_to(deer).dot(aim)>0.66:
				hit = true
				event = CONTACT
			# Finish the arc even when the leading paw has already connected.
			if t>=1.0:
				if not hit:
					event = MISS
				_retreat(now)
		RETURN:
			# Turn, walk back, then resume the interrupted stretch. No
			# backwards slide or snap to a different point on the ellipse.
			if now-started>0.42:
				var heading: Vector2 = point.direction_to(mark)
				_turn(heading,dt)
				if facing.dot(heading)>0.68:
					point = point.move_toward(mark,dt*1.21)
				if point.distance_to(mark)<0.012:
					state = PATROL
	var distance: float = before.distance_to(point)
	var coefficient: float = 4.9 if kind=="tiger" else (5.7 if kind=="bear" else 6.4)
	gait += distance*coefficient
	stride = move_toward(stride,minf(distance/dt,1.0),dt*6.0)
	crouch = move_toward(crouch,maxf(ready,0.63 if nocturnal and state==PATROL else 0.0),dt*3.7)
	rearing = move_toward(rearing,lift,dt*4.4)
	return event


func pose(world: ForestWorld3D, now: float) -> void:
	var up: Vector3 = world._sample_normal(point.x,point.y)
	var h: float = ground(world,point)
	var orientation: Basis = Basis(Quaternion(Vector3.UP,up))*Basis(Vector3.UP,atan2(facing.x,facing.y))
	var cat: bool = kind=="leopard" or kind=="tiger"
	var flight: float = spring if cat else (0.44*spring if kind=="wolf" else 0.0)
	var alert: bool = state==WATCH or state==STRIKE
	var breath: float = sin(now*2.5+phase)
	var rise: float = flight*(0.375 if kind=="leopard" else 0.30)
	var dip: float = (0.103 if cat else 0.054)*crouch
	body.transform = Transform3D(orientation,Vector3(point.x,h-0.008+rise,point.y))
	parts.Spine.position.y = spine_height - dip + 0.012*stride*absf(sin(gait)) + 0.004*breath
	parts.Spine.rotation.x = 0.046*crouch - 0.94*rearing - 0.085*flight
	parts.Skull.rotation.x = -0.11*crouch + 0.66*rearing + 0.042*breath + 0.16*spring
	parts.Skull.rotation.y = 0.0 if alert else 0.19*sin(now*1.29+phase)
	parts.Jaw.rotation.x = 0.39*rearing + 0.24*spring + (0.09 if alert else 0.0)
	parts.EarL.rotation.z = 0.21*crouch + 0.058*breath
	parts.EarR.rotation.z = -0.21*crouch - 0.053*cos(now*3.4)
	for j in tail.size():
		tail[j].rotation.y = 0.084*sin(now*1.94+phase-0.51*j) + 0.047*sin(gait*0.5-j*0.52)*stride
		tail[j].rotation.x = (0.12*spring + 0.083*crouch)/(1.0+0.6*j)
	var i: int = 0
	for leg: String in ["ForeL","HindR","ForeR","HindL"]:
		var front: bool = i%2==0
		var swing: float = gait+PI*float(i>=2)+0.37*(i%2)
		var step: float = (1.0-flight)*stride
		var flex: float = maxf(0.0,cos(swing))*step
		var thigh: float = -0.38*sin(swing)*step + 0.045*cos(gait+float(i)*1.62)*(1.0-step)
		var shin: float = 0.0
		if front:
			thigh += 0.66*crouch-1.12*flight+0.3*rearing
			shin = -1.29*crouch+0.26*flight+0.64*rearing-0.32*flex
		else:
			thigh += -0.50*crouch+0.86*flight+0.94*rearing
			shin = 1.02*crouch-0.15*flight+0.43*flex
		parts[leg].position = sockets[leg]
		parts[leg].rotation.x = thigh
		parts[leg+"Shin"].rotation.x = shin
		parts[leg+"Paw"].rotation.x = -thigh-shin-parts.Spine.rotation.x+0.52*flex-0.7*flight
		# Compress the shoulder/hip slightly against the actual terrain
		# under each paw. Never pin front paws during a rear or a pounce.
		var planted: float = (1.0-flight)*(1.0-rearing if front else 1.0)
		if planted>0.01 and world._cam_target.distance_squared_to(body.position)<625.0:
			var paw: Vector3 = parts[leg+"Paw"].global_position
			var level: float = ground(world,Vector2(paw.x,paw.z))+pads[leg]
			var correction: float = clampf(level-paw.y+0.058*flex,-0.084,0.086)
			parts[leg].position.y += correction*planted
		i += 1
