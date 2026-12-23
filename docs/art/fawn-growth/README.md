# 林间小鹿的三个成长阶段

![同机位实机对照](growth-godot.jpg)

[看三个阶段的动作](growth.mp4) · [看林间近身防御](defense.mp4) · [成熟鹿近景](stag-forest.jpg) · [鹿角与山猫的接触帧](antlers-godot.jpg)

## 成熟鹿近景

| 精修前 | 精修后 |
| --- | --- |
| ![成熟鹿初版](stag-before.jpg) | ![同机位精修](stag-portrait.jpg) |

同一机位下可以比较眼睑、鼻翼和耳廓。成长鹿和成熟鹿的眼睑随眨眼闭合，眼睛保留湿润的反光。鹿角的细纹沿角枝延伸，根部有一圈隆起，尖端逐渐变浅。肩胛和后腿的体积随年龄增加，幼鹿沿用原模型。

## 造型和行为

| 阶段 | 已生活步数 | 独立模型 | 造型和动作 |
| --- | --- | --- | --- |
| 幼年 | 0–383 | [原幼鹿](../../../godot/assets/world3d/models/fawn_3d_hero.glb) | 斑纹鲜亮，无角，保留原有警戒、逃离等动作 |
| 成长 | 384–767 | [成长鹿](../../../godot/assets/world3d/models/fawn_3d_yearling.glb) | 体躯拉长，短直角，前顶后收步，内置 AntlerJab |
| 成熟 | 768 及以后 | [成熟鹿](../../../godot/assets/world3d/models/fawn_3d_stag.glb) | 颈肩厚实，背毛加深，两侧各四尖，压头后侧挑，内置 AntlerSweep |

三套模型共用原来的斑点纹理和 23 根骨骼的命名。成长鹿和成熟鹿分别有 11,246 和 11,930 个三角面。两个 GLB 都可独立打开播放，游戏中由同一套骨骼动作实时适应地形。点击「小鹿」可看年龄，在下方本地预览对应阶段的动作。预览不改变世界状态。

目前以四季各 96 个生命步为一年，满一岁、两岁分别换模型。阶段取自 world.tick，手动换季、同一步的追击和暂停都不催熟。已有存档直接沿用当前步数，无需新增存档字段。当前采用阶段切换，没有逐步长角、换茸或老年期。

## 自卫条件

小鹿长出角后，只有亲眼看到正伏击或扑击的山猫、相距一格、路径和攻击空间畅通、处于庇护区外且精力足够时，才有机会选择 defend。移动等其他合法动作继续保留。成长鹿消耗 10 点精力，山猫进入 1 步退却冷却。成熟鹿消耗 8 点，退却冷却为 3 步。这些数值是第一版设定。

成功防御打断本次扑击和连续追击，不给山猫扣生命值。山猫在原地收势，随后沿已有通行路径撤离。思考期间已受到的伤害继续保留。若此时顶角不再合法，系统改为收势歇息，并记录原因。

## 回放与验证

对照板和林间视频使用 Godot 4.7.2 Forward+ 在 Apple M4 上渲染，以固定每秒 30 帧录制。林间视频分两段，先成长后成熟。成长测试会分别打开两份 GLB，检查内置动画在出角时的头部朝向。林间测试向真实角色节点输入构造的近身事件，检查鹿角朝向、回弹、重复快照和恢复。测试没有向推理服务发请求，不能据此推断实际模型选择自卫的概率或生存率。

在项目根目录运行以下检查。forest_contacts 覆盖每个阶段 14 个采食点的四个起始朝向，要求每次只发生一次口鼻接触。

```sh
npm test
godot --headless --path godot --script res://tests/fawn_growth_preview.gd
godot --headless --path godot --script res://tests/fawn_defense.gd
godot --headless --path godot --script res://tests/forest_contacts.gd
```

如需从幼鹿重新生成完整模型，先使用 Python 3 和 NumPy 创建静态骨架，再从 Godot 采样并写回独立动画。以下命令会覆盖两个成长模型。

```sh
python3 scripts/generate-fawn-growth.py
godot --headless --path godot --script res://tests/fawn_growth_preview.gd -- --clips=/tmp/deer-clips.json
python3 scripts/generate-fawn-growth.py --clips /tmp/deer-clips.json
```

使用以下命令可在不打开生活存档的情况下重录帧序列。

```sh
godot --path godot --resolution 1560x680 --fixed-fps 30 --script res://tests/fawn_growth_preview.gd -- --out=/tmp/deer-growth --movie
godot --path godot --resolution 1216x684 --fixed-fps 30 --script res://tests/fawn_defense.gd -- --out=/tmp/deer-defense
```

## 美术参考

[成长设定图](lineup.png)以原幼鹿的两张 Godot 实机图为参考。[防御动作图](defense.png)沿用成长设定。两张设计图均通过内置图像生成工具制作。实际三维模型来自原幼鹿网格、重算的骨架、独立鹿角网格和骨骼动画。

<details>
<summary>成长设定图使用的英文提示词</summary>

Create a premium wildlife character MODEL SHEET. The two supplied screenshots show the same newborn hero deer in the game and give its identity. Reinterpret that deer anatomically like a real small male spotted sika, improve the face including almond shaped wet eyes with tear ducts, slender muzzle and fine pale chin. Preserve orange chestnut fur, broken rows of distinctive ivory spots, creamy throat, ivory belly, dark nose, black split hooves, short dark edged tail with white underside. Demonstrate one individual growing up. Exactly THREE deer side by side in ONE panoramic horizontal lineup with generous gaps, all on the same ground baseline and the SAME physical scale. Landscape 2.3:1. Uniform warm light gray matte studio background, diffuse shadows, no scenery or studio seams. Each deer stands naturally and independently in full body three-quarter profile facing right, slightly toward the viewer, alert with head gently raised. All 12 hooves and all antler tips in frame with margins. No typography, text, diagram, logos or borders. LEFT, the littlest, unarmed fawn, delicate, vivid copper coat, large bright white spots, slim legs and large pink-lined ears. CENTER, an adolescent male 15 percent taller at the shoulder, lithe youthful build, slightly darker clear warm rich cinnamon, softer cream spot rows, each antler is a short straight spike with ONE small forward tine, 2 tips per side, slightly taller than the ears. RIGHT the SAME mature stag, 32 percent taller at the shoulder than the fawn, athletic with strong thick darker neck, deep brisket, power in his haunches and fine dark dorsal stripe, rich umber chestnut, pale spot rows still faintly visible. An elegant pair of natural ridged hazel and ivory tipped adult sika antlers, each sweeping upwards outward and back in a lyre shape with one brow tine, a second forward tine, then a terminal fork, FOUR points per side. No giant fantasy rack. Crisp detail throughout and recognizable face of the same deer across ages. DeerLive. Natural-history production study for the current lifelike 3D forest, as in the project's lynx character design sheets. The accompanying legacy Woodland Storybook art direction applies to the 2D edition only. Retain its warm palette, gentle light and organic anatomy while making THIS sheet a very realistic wildlife study with lifelike, fine natural short fur and an elegant silhouette, for the 3D edition. 2D heritage brief: Vintage woodland storybook illustration, traditional hand-painted watercolor and gouache, soft watercolor washes, subtle paper grain, muted sage green and moss green palette, warm ivory highlights, gentle natural daylight, delicate botanical details, soft atmospheric haze, organic shapes, natural animal anatomy, poetic woodland atmosphere, timeless children's picture book aesthetic, peaceful and immersive, cohesive artistic direction. 2D-only negative prompt: Photorealistic, 3D render, CGI, glossy plastic textures, neon colors, oversaturated green, harsh shadows, excessive contrast, hyper-detailed textures, exaggerated cartoon eyes, chibi proportions, artificial lighting, repetitive tiled textures, visible grid lines, rigid river banks, mismatched perspectives, generic mobile game assets.

</details>

<details>
<summary>防御动作图使用的英文提示词</summary>

Use the attached growth lineup as the strict identity and aging model. Produce a wildlife animation key pose sheet for natural deer self-defense, focusing on antlers, the neck and weight shift. Clean wide 16:9 studio canvas, 3 columns x 2 rows with invisible gutters. Exactly SIX full-body views, facing RIGHT in pure side view, clear empty negative space between all animals, neutral warm ivory gray background, gentle shadows at hooves. Each row has a consistent scale and deer, and reads as an action from left to right. TOP row is only the lean subadult in the middle of the reference, two very SHORT nearly straight spike antlers, light chestnut spotted coat. First wary ears angled back, weight pulling back. Next front hooves braced, chin tucked close to throat, neck bent strongly, nose pointing down, short spike antlers pointing horizontally FORWARD. Then a restrained short defensive jab and lifting head as it disengages, foreleg folding under shoulder. BOTTOM row is ONLY the fully mature muscular stag from the right of the reference, dark chestnut with visible pale spots and the same branching antlers, 4 tines per side. First sets hind legs, widening forefoot stance. Next thrusts forward powered by haunches, withers low, neck horizontal, brow very low and muzzle down under chest, antler tips aiming FORWARD like a stag sparring. Last hooks UP and slightly sideways in recovery, shoulder lifting. Detailed anatomically convincing joints, antlers firmly follow the skull, no galloping, no rearing, no different animal, no prey, blood, injuries, props, text, icons, or lines. Keep every antler tip and every hoof in the frame. DeerLive. Natural-history production study for the current lifelike 3D forest, as in the project's lynx character design sheets. The accompanying legacy Woodland Storybook art direction applies to the 2D edition only. Retain its warm palette, gentle light and organic anatomy while making THIS sheet a very realistic wildlife study with lifelike, fine natural short fur and an elegant silhouette, for the 3D edition. 2D heritage brief: Vintage woodland storybook illustration, traditional hand-painted watercolor and gouache, soft watercolor washes, subtle paper grain, muted sage green and moss green palette, warm ivory highlights, gentle natural daylight, delicate botanical details, soft atmospheric haze, organic shapes, natural animal anatomy, poetic woodland atmosphere, timeless children's picture book aesthetic, peaceful and immersive, cohesive artistic direction. 2D-only negative prompt: Photorealistic, 3D render, CGI, glossy plastic textures, neon colors, oversaturated green, harsh shadows, excessive contrast, hyper-detailed textures, exaggerated cartoon eyes, chibi proportions, artificial lighting, repetitive tiled textures, visible grid lines, rigid river banks, mismatched perspectives, generic mobile game assets.

</details>
