class_name WorldCoords
extends RefCounted

# Single source of truth for DeerLive's 2.5D ~40° oblique top-down coordinate system.
# Keeps grid selection, terrain curves, props, deer hooves, and visitor offers 100% aligned.

const TILE_W := 120.0
const OBLIQUE_ANGLE_DEG := 40.0
const TILE_H := 77.134513  # TILE_W * sin(40 deg)
const PROPS_REF_H := 744.0 # Matches web/world.js propsScale (~6.2 * tile)

const ZONES: Array[Dictionary] = [
	{"name": "小屋草地", "start": 0.0},
	{"name": "溪边湿地", "start": 4.0},
	{"name": "浆果林", "start": 7.0},
	{"name": "针叶松林", "start": 12.0},
	{"name": "岩洞谷口", "start": 16.0},
	{"name": "高地花甸", "start": 19.0},
]

# Fixed Woodland Storybook palette from ART_STYLE.md
const COL_FOREST_GREEN := Color("#819783")
const COL_SAGE_GREEN := Color("#A6B398")
const COL_FRESH_GRASS := Color("#D6DDB7")
const COL_WARM_IVORY := Color("#F5F0DC")
const COL_TRUNK_BROWN := Color("#8D7965")
const COL_STREAM_BLUE := Color("#A9C3BE")
const COL_DEER_BROWN := Color("#B77B48")
const COL_WILDFLOWER_PINK := Color("#D9B1AD")
const COL_INK := Color("#433C2E")
const COL_BERRY := Color("#B45A52")


static func grid_to_world(gx: float, gy: float) -> Vector2:
	return Vector2(gx * TILE_W, gy * TILE_H)


static func grid_vec_to_world(cell: Vector2) -> Vector2:
	return Vector2(cell.x * TILE_W, cell.y * TILE_H)


static func world_to_grid(pos: Vector2, width: int, height: int) -> Vector2i:
	var gx := roundi(pos.x / TILE_W)
	var gy := roundi(pos.y / TILE_H)
	if gx < 0 or gx >= width or gy < 0 or gy >= height:
		return Vector2i(-1, -1)
	return Vector2i(gx, gy)


static func cell_corners_world(gx: int, gy: int) -> PackedVector2Array:
	return PackedVector2Array([
		grid_to_world(gx - 0.5, gy - 0.5),
		grid_to_world(gx + 0.5, gy - 0.5),
		grid_to_world(gx + 0.5, gy + 0.5),
		grid_to_world(gx - 0.5, gy + 0.5),
	])


static func zone_name_for_x(gx: float, is_expedition: bool = true) -> String:
	var limit := ZONES.size() if is_expedition else mini(3, ZONES.size())
	var chosen: String = String(ZONES[0]["name"])
	for i in range(limit):
		if gx >= float(ZONES[i]["start"]) - 0.5:
			chosen = String(ZONES[i]["name"])
	return chosen


static func depth_scale(gy: float, world_height: int) -> float:
	var h := maxf(1.0, float(world_height))
	return 0.76 + 0.35 * (gy + 0.5) / h
