# DeerLive · Woodland Storybook

DeerLive 的美术方向是经典欧洲童话绘本。整个世界以水彩和水粉同画，保留自然笔触、薄薄的色彩叠染和细微纸纹。场景留出空气和视线休息的地方，让小鹿与环境拥有相同的光线、尺度和空间关系。

## 参考与工作顺序

- 用户提供的小鹿森林水彩插画是美术方向的原始参考，项目副本位于 [reference.jpg](docs/art/woodland-storybook/reference.jpg)。[原始来源](https://images.openai.com/static-rsc-4/P4d4N5rPqqVipkAHmn6_8nVFs19h_vzPyA7wEwErHKoaxipzhipOl_8eLsw9KKVzqyzvq8aGZLZz60xRt-e3UETVNA_WMl2Cby79icdLR1i0EcZ5zJyIfUXtwarFrLo52w3MHhDJohu6xgXa_i4ldVQO_D4QcBweUjCk24TZa4Y?purpose=inline)
- 用户已确认 [森林概念图](docs/art/woodland-storybook/forest-concept.png) 为 DeerLive 后续所有美术素材的固定视觉基准。生成新素材和调整界面时，以该图校对水彩笔触、纸感、光色、留白和小鹿造型。
- 用户已确认 [2.5D 运行界面效果图](docs/art/woodland-storybook/exploration-ui-concept.png) 为最终视觉设计基准。后续生成素材时同时参考本文件与该图，并按该图验收运行界面。
- 溪边区域使用用户补充的[林下溪流](docs/art/woodland-storybook/stream-light-reference.png)与[小鹿受光](docs/art/woodland-storybook/deer-light-reference.png)作为局部灯光、植物群落和接地感的参考。保留已确认的探索镜头与整体画风。
- 后续生成任何美术素材或修改界面前，先读取本文件。图像生成请求须完整附上本文的英文风格提示词与禁止项。风格方向和固定配色的调整由用户确认。
- 当前阶段制作独立场景、角色、道具和氛围素材，并接入视觉表现层。保持现有数字生命运行、世界状态、行为决策和记忆系统。

## 2.5D 探索视角

- 固定约 40° 的三分之四斜俯视。画面能同时看见地面、木桥桥面、屋顶及部分树干和建筑立面。镜头随小鹿移动，角色与地点保持统一的场景比例。小鹿相对效果图放大 15%–20%，保持原有身体比例、蹄底锚点和遮挡顺序。
- 小路、溪流和草地自然延伸到画面边缘，为连续探索与地图扩展预留空间。桥头、小屋入口、果丛附近应留出可辨认的落脚区域。
- 地形、植被、建筑和角色可独立渲染。约定小鹿用蹄底、树木用树根、建筑用门槛附近的地面点作为位置参考，并按物体落地位置处理遮挡。可以将树冠等前景部分独立成层。
- 独立渲染层共用同一视角、纸纹、光向与边缘柔度。相邻区块用草色晕染、岸沿植物与自然地形衔接，避免规则拼缝。地图扩展时沿既有边缘的地势、水线和光色继续绘制。

## 固定色彩体系

| 名称 | 色值 | 主要用途 |
| --- | --- | --- |
| 森林绿 | `#819783` | 树冠、荫处植被与中景主色 |
| 鼠尾草绿 | `#A6B398` | 受光枝叶、薄雾后的远树 |
| 嫩草绿 | `#D6DDB7` | 林间空地、稀疏草坡 |
| 暖米白 | `#F5F0DC` | 纸底、留白、柔光 |
| 树干棕 | `#8D7965` | 树干、木构、林道暗部 |
| 溪水蓝 | `#A9C3BE` | 浅溪、池塘、远景灰蓝 |
| 小鹿棕 | `#B77B48` | 棕橙色被毛与角色暖色重点 |
| 野花粉 | `#D9B1AD` | 少量野花与柔和点色 |

色值是水彩叠染的基准。湿画法让邻近色自然渗化，水粉用于少量亮部与植物细节。远处色彩更浅、更灰，近景保留柔和的深浅变化。

## 森林与角色

| 元素 | 美术规范 |
| --- | --- |
| 草地与小路 | 苔藓、草茎和裸土以不规则斑块过渡。保留连续的活动空地，林道沿地形自然收窄与弯曲。 |
| 树木、灌木、花与果丛 | 树干粗细、枝条角度和树冠间距要有变化。野花与果实在视线焦点周围少量成簇。 |
| 溪流、池塘与木桥 | 浅水使用灰蓝洗色和低对比水纹，岸边以草根和缓坡过渡。桥头落在两岸小路上，与水面和地面共享透视。 |
| 小屋 | 简朴木石材质，比例由树木与小鹿共同校准。远处小屋的线条与明暗随空气透视减弱。 |
| 小鹿 | 自然幼鹿比例，细腿、细长口鼻、适度大小的眼睛、棕橙被毛与白斑。四蹄接地，体型、斑点分布和笔触在各方向和动作中保持一致。 |
| 动作 | 规划待机、行走、采集、进食、卧下、起身、受惊和恢复。不同朝向统一画布、基准比例、蹄底锚点及光向。进食画帧与果实附件同步。 |

空间按前景枝叶、中景小鹿与林间空地、远景雾林三层处理。采用统一的视角、透视与柔和光向。独立角色帧、道具及遮挡层采用真实透明背景，便于组合与深度排序。

## 天气、昼夜和季节

白昼使用柔和漫射光及暖米白留白。晨雾减弱远景边缘，雨景叠加轻柔灰蓝湿色与细雨纹。傍晚以温和棕赭淡洗递进，夜景压暗至柔和灰蓝与鼠尾草绿。季节主要通过叶色、地面颜色、野花与疏密表达，保持植物与角色一致的画法。

## 界面

保持极简。生命控制、当前状态和观察入口用小面积、可按需展开的界面呈现，给森林和小鹿留出主要画幅。文字与标记保持可读，颜色遵循固定体系。

## 固定英文风格提示词

```text
Vintage woodland storybook illustration, traditional hand-painted watercolor and gouache, soft watercolor washes, subtle paper grain, muted sage green and moss green palette, warm ivory highlights, gentle natural daylight, delicate botanical details, soft atmospheric haze, organic shapes, natural animal anatomy, poetic woodland atmosphere, timeless children's picture book aesthetic, peaceful and immersive, cohesive artistic direction.
```

## Negative prompt

```text
Photorealistic, 3D render, CGI, glossy plastic textures, neon colors, oversaturated green, harsh shadows, excessive contrast, hyper-detailed textures, exaggerated cartoon eyes, chibi proportions, artificial lighting, repetitive tiled textures, visible grid lines, rigid river banks, mismatched perspectives, generic mobile game assets.
```
