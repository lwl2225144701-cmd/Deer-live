# 山猫造型与捕捉动作参考

以用户提供的山猫正面照片为参考，使用内置图像生成工具生成以下三张概念图。灰褐斑纹、细腰、黑耳簇和短黑尾尖是三组动作的共同识别特征。草束用来说明前爪和嘴部如何先后接触目标。运行时使用独立的三维骨骼模型。

## 实机造型

| 上一版 | 同机位重做后 |
| --- | --- |
| ![原先的头部和腿根](../../forest-preview/lynx-before-coat.jpg) | ![新的耳簇与斑纹](../../forest-preview/lynx-profile.jpg) |

[巡游正面](../../forest-preview/lynx-walk.jpg) · [脸部近景](../../forest-preview/lynx-face.jpg) · [后侧短尾](../../forest-preview/lynx-tail.jpg) · [俯视](../../forest-preview/lynx-above.jpg)

Godot 4.7.2 的 Forward+ 画面来自独立森林回放，使用近景机位与景深。模型共 11,974 个三角面和五个材质分区。耳簇、颊毛、趾尖和短尾有独立轮廓，细毛主要依靠贴图。特写时胡须仍可能闪烁，扑出时肩胸的毛色会随蒙皮拉伸。

以四视图为参考，使用内置图像生成工具补画[正脸](mask.jpg)与[侧身](coat.jpg)。两张图分别提供眼线与颊毛、躯干斑点与黑色尾尖的纹理。背脊、胸口和四肢使用第二套 UV 坐标来减少斑纹拉伸。顶点色的透明通道控制两套坐标之间的混合，保留不透明材质。导入后用 [forest_contacts.gd](../../../godot/tests/forest_contacts.gd) 检查纹理绑定、混合权重、落爪和攻击时序。

## 动作与预览

- [巡游与潜伏回放](../../forest-preview/lynx-in-motion.mp4)展示迎面走近、侧后方尾部摆动、伏低和扑出。
- [11 秒演示](../../forest-preview/lynx-capture.mp4)依次展示正常速度命中、三分之一速度咬合近景和半速扑空。使用构造的场景快照，关闭声音。回放没有运行推理或读写正式存档。
- [独立 GLB](lynx_capture.glb) 带有 `Capture` 与 `Miss` 两个片段。每段包含起止姿势，共 110 个采样点，每秒 60 次。根骨包括示例跳跃位移，只含山猫。独立查看器不加载 Godot 专用着色器，额角、腿部及背部可能出现花纹变形。请以游戏中的预览为准。
- [游戏模型](../../../godot/assets/world3d/models/lynx_3d.glb)使用 [23 骨骼驱动](../../../godot/scripts/woodland_lynx.gd) 和 [捕捉时序](../../../godot/scripts/lynx_capture.gd)。不要同时播放烘焙片段。两个版本都只嵌入本页的两张新贴图。
- 每次扑击的视觉动作长 1.24 秒。前爪在进度 44% 时接触目标，命中后下颌合拢，短促侧拉，65% 时松口。扑空仅执行扑出、落地与回身。小鹿后撤为局部表现，实际结果由后端确定。没有持续锁定小鹿或追加伤害。爪、嘴接触使用骨骼姿势近似，在坡面或不同朝向下可能出现间隙或交叠。

从项目根目录执行以下命令可重新录制 [Godot 动作预览](../../../godot/tests/lynx_capture_preview.gd)。选择空目录保存 330 张 JPG 帧。

```sh
godot --path godot --resolution 1152x720 --fixed-fps 60 --disable-vsync --script res://tests/lynx_capture_preview.gd -- --out=/tmp/deerlive-lynx-frames
```

## 生成提示词

每张图使用共同描述和各自的分镜描述。

Adapt the supplied lynx photograph for DeerLive's realistic 3D wildlife production reference. Retain the SAME individual Eurasian lynx: lean, lithe long-legged runner, tucked abdomen, muscular haunches, high shoulder blades, compact feline head, pale amber eyes, black pointed ear brushes, white and charcoal side whisker ruff, warm grey fawn spotted fur, cream inner legs and undersides, large padded paws, and its distinctive short, full, slightly curved tawny bobtail with a solid velvety black tip. NOT a leopard, no long tail. Premium natural-history wildlife photography quality, naturalistic soft directional daylight from upper left, soft ground shadows, calm pale warm grey seamless neutral studio background, clean cinematic fur definition. No text or lettering anywhere, no captions, props, borders, overlays or watermarks. Leave safe margin at all sides, never crop paws or ears.

### [体型四视图](turnaround.png)

Landscape 3:2 canvas. Four clearly separate views in a precise two by two model turnaround contact sheet, no dividing lines. Top left full frontal walk with tail held up just like source. Top right full true side profile standing facing right showing slender waist and shoulders. Bottom left rear three-quarter walking away head gently turned left showing full arched short raised black-tipped tail. Bottom right three-quarter view of entire animal creeping forward. Match the same individual and scale in all quadrants.

### [扑捕六个关键姿势](hunt.png)

Wide landscape canvas, 3 columns by 2 rows, exactly SIX full-body action poses of only this same lynx, side-on, consistently facing RIGHT like sequential high-speed wildlife photography. One animal per cell, space between each. Top row: low stalking with near forepaw lifted; tightly crouched before spring with legs coiled and focused gaze; launching diagonally with back toes just leaving ground and forelegs stretched ahead. Bottom row: forward airborne stretched pounce with both front paws reaching right; lands low catching an implied target with both paws around empty space and mouth just open; head lowered with jaws closing on implied target between paws, shoulders braced, neck turning a little. Distinct realistic body mechanics, short tail for balance. No target animal in frame, no injury or blood.

### [抓握、咬合与释放](bite.png)

Wide landscape 3:2 canvas, exactly FOUR separate closeup head, neck and foreleg studies, 2 by 2 equal quadrants, for the grip and release animation. Natural wildlife documentary high-speed closeup, profile facing right, identical camera and consistent proportions across shots. Forepaws catching a single small loose bundle of dry meadow grass as a harmless training lure below the mouth. Top left chin poised, alert gaze down, lips still closed. Top right jaws opening, real feline small canines visible, forepaws reaching to clasp the bundle. Bottom left jaw closing on the straw and shoulders bracing, forepaws clasp it, head tugging slightly sideways in a short pull. Bottom right releases straw and draws back, chin lifting, ears coming up. Show authentic lower jaw pivot. Keep the entire head, ear tufts, paws and grass bundle in each frame. No blood, no wounds or prey.

## 毛色贴图的参考图生成记录

以下两次均使用上方四视图作为图像输入。

### [正脸](mask.jpg)

Create a single high-resolution photographic detail reference from this approved character turnaround. Match EXACTLY the SAME real athletic young Eurasian lynx in the reference for a realistic 3D wildlife production. Identical expressive pale amber eye shape, white and charcoal flared cheek ruffs, black eyeliner and two parallel dark lines arching back across the cheeks, long black ear brushes, light tawny brown winter fur with soft golden highlights, creamy white underside, distinct dark brown-black spots. Soft, even, color-neutral diffuse daylight for mapping, no cast shadows on the body. Exquisite sharp in-focus high-frequency individual hair detail everywhere. Plain seamless neutral light beige studio background. No captions, no text, no panels, no borders, NO additional views, no accessories. ONE single straight-on head portrait of this exact lynx, like in the TOP LEFT quadrant. Very tight square crop framing just the face and ears with a little upper chest below the chin. Center the head absolutely straight, symmetric. Eyes in one horizontal line, chin at rest, closed mouth, ears forward including the full BLACK EAR TUFTS. Natural narrow feline tawny irises with distinct dark pupils and catchlights, long white cheek sideburns flaring out and down, strong dark cheek stripes extending to the sideburns, ginger nose bridge, clear black freckles on white muzzle. Fill the whole square with this one head, no legs, no extra body, no other views.

### [侧身](coat.jpg)

Create a single high-resolution photographic detail reference from this approved character turnaround. Match EXACTLY the SAME real athletic young Eurasian lynx in the reference for a realistic 3D wildlife production. Identical expressive pale amber eye shape, white and charcoal flared cheek ruffs, black eyeliner and two parallel dark lines arching back across the cheeks, long black ear brushes, light tawny brown winter fur with soft golden highlights, creamy white underside, distinct dark brown-black spots. Soft, even, color-neutral diffuse daylight for mapping, no cast shadows on the body. Exquisite sharp in-focus high-frequency individual hair detail everywhere. Plain seamless neutral light beige studio background. No captions, no text, no panels, no borders, NO additional views, no accessories. ONE single full side view. Reproduce just the UPPER RIGHT quadrant, maximally enlarged true broadside standing lynx facing exactly RIGHT, natural long slim athletic tucked waist, short full raised black-tipped tail, near foreleg straight, visible near rear leg with natural hock bend. Very distinct dark spots on the flanks, thighs, forearms and all legs. Legs slightly staggered, horizontal spine and head gently lifted and looking right. Landscape 3:2 canvas. Fill the frame as large as possible with the entire cat in view, most important that no part of the paws, tail or ear tufts is cropped.
