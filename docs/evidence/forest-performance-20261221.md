# 3D 森林分档实测 · 2026-12-21

[精致档改前截图](../forest-preview/creek-before.jpg) · [改后截图](../forest-preview/creek-after.jpg) · [回放脚本](../../godot/tests/forest_frame_time.gd)

Apple M4，Metal Forward+，Godot 4.7.2，窗口 1920×935。用固定远征图的春雨溪岸回放测量。精致档平均渲染速度提升约 50%，P95 帧间隔缩短约 32%。轻盈档速度基本持平，两次独立测量的进程峰值均低于 1 GB。

| 回放 | 档位 | 平均 FPS | P95 帧间隔 | 最长帧 | 超过 33.3 ms | 进程峰值 |
|---|---|---:|---:|---:|---:|---:|
| 日间改前 | 精致 | 37.7 | 29.20 ms | 30.47 ms | 0/240 | 1,051 MB |
| 日间改后 | 精致 | 56.5 | 19.75 ms | 21.73 ms | 0/240 | 1,027 MB |
| 日间改前 | 轻盈 | 105.7 | 10.81 ms | 12.25 ms | 0/240 | 879 MB |
| 日间改后 | 轻盈 | 106.8 | 10.47 ms | 12.64 ms | 0/240 | 868 MB |
| 雨夜改后 | 精致 | 57.9 | 18.97 ms | 20.84 ms | 0/240 | 1,014 MB |
| 雨夜改后 | 轻盈 | 114.1 | 9.87 ms | 11.77 ms | 0/240 | 891 MB |

## 取舍与测量范围

- 单独试换抗锯齿时，精致档从约 38 提升到 54 FPS。再减少阴影层数收益很小，最终保留四层阴影、体积雾、原有植被密度和分辨率，改用 SMAA 替代 2× MSAA。两者处理细枝和叶缘的方式不同，转镜时仍需观察细边闪烁。
- 草叶共享顶点，单簇从 108 个顶点降至 60 个，三角形数不变。溪水折射只采样原分辨率，去掉多级屏幕纹理生成。日间改前改后每帧平均绘制调用和图元计数相同，精致档为 908 次和 5,510,587 个，轻盈档为 556 次和 3,389,664 个。
- 对照使用同一回放和山猫更新，仅将 Godot 项目设置、森林渲染脚本和水面着色器恢复到 `ee30c8c`。两档分别以 1.00 和 0.78 的 3D 缩放运行。日间转镜时每 30 帧更新小鹿位置和界面。雨夜另在第 30 帧注入同一步扑击，并检查实际命中动画，105 至 179 帧切换长焦。雨夜只验改后表现。
- 每行单独启动进程，预热 90 帧后记录 240 帧。固定的是动画时间步，FPS 和帧间隔按实际耗时计算。进程峰值取系统的 `peak memory footprint`，每 MB 按一百万字节计算。截图来自另一次相同条件的回放，采样结束后才保存。
- 初测使用可变时间步，旧版轻盈档出现一次 227 ms 停顿，固定时间步复测时两版均未重现，原因未定。短测未覆盖持续运行、音频、后端通信和模型推理。正式轻盈档仍锁 30 FPS。

## 复测

在仓库根目录执行。回放使用构造快照，不打开正式存档。需要截图时在参数末尾加 `--capture`，控制台打印保存路径，同档位会覆盖上一次截图。

```sh
for quality in fine light; do
  for scenario in walk night; do
    /usr/bin/time -l godot --path godot --resolution 1920x935 --fixed-fps 30 --disable-vsync --script res://tests/forest_frame_time.gd -- --quality="$quality" --"$scenario"
  done
done
```

回归通过。Node 164/164，Godot 枝叶接触 56/56、涉水 8/8，固定图和种子 2028、2029 共检查 1,029 对合法相邻格。无窗口检查另覆盖草叶几何、切档恢复和山猫实时受击。

## 采样输出

以下依次为日间精致改前及改后、日间轻盈改前及改后、雨夜精致和轻盈。

```text
FOREST (1920, 935) scale=1.0 light=false walk=true fps=37.6604452657211 p95_ms=29.202 max_ms=30.469 over_33ms=0 draws=908 primitives=5510587 video_bytes=442630144.0 worst_frame=1 draw_compiles=2.0
          1051346576  peak memory footprint
FOREST (1920, 935) scale=1.0 light=false walk=true fps=56.5311497234567 p95_ms=19.747 max_ms=21.727 over_33ms=0 draws=908 primitives=5510587 video_bytes=416940032.0 worst_frame=1 draw_compiles=2.0
          1026950728  peak memory footprint
FOREST (1920, 935) scale=0.77999997138977 light=true walk=true fps=105.661427327391 p95_ms=10.809 max_ms=12.245 over_33ms=0 draws=556 primitives=3389664 video_bytes=317702144.0 worst_frame=1 draw_compiles=2.0
           878560888  peak memory footprint
FOREST (1920, 935) scale=0.77999997138977 light=true walk=true fps=106.78550707098 p95_ms=10.474 max_ms=12.64 over_33ms=0 draws=556 primitives=3389664 video_bytes=309313536.0 worst_frame=1 draw_compiles=2.0
           867518048  peak memory footprint
FOREST (1920, 935) scale=1.0 light=false walk=true night=true fps=57.9000938705272 p95_ms=18.974 max_ms=20.839 over_33ms=0 draws=865 primitives=5361908 video_bytes=417431552.0 worst_frame=1 draw_compiles=0.0
          1013646944  peak memory footprint
FOREST (1920, 935) scale=0.77999997138977 light=true walk=true night=true fps=114.110961498962 p95_ms=9.873 max_ms=11.774 over_33ms=0 draws=514 primitives=3197970 video_bytes=309805056.0 worst_frame=1 draw_compiles=0.0
           890619464  peak memory footprint
```

## 山猫初次换模后的雨夜复测（20 根骨骼）

沿用同一窗口和回放命令，仅复测 `--night`。山猫实际扑中，长焦切换完成。两档各 240 帧，无帧超过 33.3 ms。平均帧率变化不到 1%，单次测量无法区分小幅波动和模型本身带来的开销。进程峰值有所上升。没有同时运行推理。

| 档位 | 换模前后平均 FPS | 换模后 P95 | 换模后最长帧 | 进程峰值变化 |
|---|---:|---:|---:|---:|
| 精致 | 57.9 → 57.7 | 19.02 ms | 21.08 ms | 1,014 → 1,039 MB |
| 轻盈 | 114.1 → 113.7 | 10.04 ms | 11.50 ms | 891 → 939 MB |

[林间动作回放](../forest-preview/lynx-in-motion.mp4) 使用独立的白天近景镜头和模拟快照。画面按每秒 30 帧导出，关闭声音和头顶气泡。帧率测试使用上面的正常雨夜脚本。

## 收腰与短尾更新后的雨夜复测（22 根骨骼）

使用相同雨夜脚本和启动参数，Godot 本轮报告视口为 1920×936。两档各采样 240 帧，均未超过 33.3 ms。轻盈档的 P95 从 10.04 ms 升至 16.80 ms，单次短测无法归因。未同时运行 8B 推理。

| 档位 | 平均 FPS | P95 帧间隔 | 最长帧 | 进程峰值 |
|---|---:|---:|---:|---:|
| 精致 | 60.4 | 18.11 ms | 20.08 ms | 1,108 MB |
| 轻盈 | 107.9 | 16.80 ms | 19.84 ms | 946 MB |

[收腰前](../forest-preview/lynx-before-slim.jpg)和[收腰后](../forest-preview/lynx-profile.jpg)使用同一机位和步态，后者打开远景景深。按绑定姿态下的毛皮网格取 Z = −0.06 ± 0.016 m、Y > 0.28 m 的截面，横宽由 27.5 cm 收至 21.1 cm，腹部最低点由 37.2 cm 升至 43.1 cm。独立动作回放包含两遍不同角度的巡游、警戒、潜伏和扑击。
