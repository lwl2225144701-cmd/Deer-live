class_name WorldCoords
extends RefCounted

# Shared Woodland Storybook zone metadata and fixed palette for DeerLive 3D.

const ZONES: Array[Dictionary] = [
	{"name": "小屋草地", "start": 0.0},
	{"name": "溪边湿地", "start": 4.0},
	{"name": "浆果林", "start": 7.0},
	{"name": "针叶松林", "start": 12.0},
	{"name": "岩洞谷口", "start": 16.0},
	{"name": "高地花甸", "start": 19.0},
]

# Fixed Woodland Storybook palette from ART_STYLE.md
const COL_FOREST_GREEN: Color = Color("#819783")
const COL_SAGE_GREEN: Color = Color("#A6B398")
const COL_FRESH_GRASS: Color = Color("#D6DDB7")
const COL_WARM_IVORY: Color = Color("#F5F0DC")
const COL_TRUNK_BROWN: Color = Color("#8D7965")
const COL_STREAM_BLUE: Color = Color("#A9C3BE")
const COL_DEER_BROWN: Color = Color("#B77B48")
const COL_WILDFLOWER_PINK: Color = Color("#D9B1AD")
const COL_INK: Color = Color("#433C2E")
const COL_BERRY: Color = Color("#B45A52")


static func zone_name_for_x(gx: float, is_expedition: bool = true) -> String:
	var limit: int = ZONES.size() if is_expedition else mini(3, ZONES.size())
	var chosen: String = String(ZONES[0]["name"])
	for i in range(limit):
		if gx >= float(ZONES[i]["start"]) - 0.5:
			chosen = String(ZONES[i]["name"])
	return chosen
