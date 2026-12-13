# silver-audio-synth-skill

Node.js 18+ · 零第三方运行时依赖 · [Apache-2.0](LICENSE)

**[在线试听四幕重奏](https://jialanhu0915.github.io/silver-audio-synth-skill/#works) · [在浏览器里试弹四件乐器](https://jialanhu0915.github.io/silver-audio-synth-skill/#lab)**

[Live demo](https://jialanhu0915.github.io/silver-audio-synth-skill/) — Play synthesized instruments, switch between arrangements and download the stereo WAVs or JSON scores. No install required.

```bash
git clone https://github.com/jialanhu0915/silver-audio-synth-skill.git
cd silver-audio-synth-skill
node scripts/synth.mjs examples/fitted.json fitted.wav
node scripts/pitch-check.mjs --score examples/fitted.json --wav fitted.wav
node scripts/mix-check.mjs fitted.wav
```

本仓库不分发参考录音。录音来源和拟合方法见[拟合乐器说明](references/fitted.md)，外部录音的使用遵循各来源的条款。

展示站：`node site/build.mjs` 从正式合成器、参数和 `site/scores/` 生成 `out/pages/`，用静态 HTTP 服务预览该目录。键盘在浏览器内合成，作品按需加载谱面并在 Web Worker 中渲染。完整 WAV 用于下载和兼容回退。GitHub Actions 仅发布构建产物，不将 WAV 提交进 Git。

教 AI 写出音高准确的音频：先建立**基准音级**，再组织成 BGM / 旋律，最后才合成发声；音色分层、乐器家族、配器、混音和音效各有可测指标。v2.6。

新增 [四件拟合乐器与建模方法](references/fitted.md)。运行 `node scripts/synth.mjs examples/fitted.json out/fitted.wav` 试听，`node scripts/fitted-check.mjs` 检查起音、换音和旧谱兼容性。不需要下载采样库。

钢琴只是校准用的参考音色，不是目标；产出可以是 BGM、游戏配乐、提示音。

## 三层

| 层 | 内容 | 入口 |
|---|---|---|
| 基准音级 | 十二平均律、音名 ↔ 频率、音分、音阶、和弦、移调 | `scripts/pitch.mjs` |
| 组织 | 场景设计、动机与变奏、和声连接、节奏织体、段落与循环 | `references/composition.md` |
| 声音 | 参数化 preset（struck / sustain / membrane / fitted） | `scripts/synth.mjs` + `presets/instruments.json` |
| 配器 | 音区、角色、家族分工 | `references/orchestration.md` |
| 音效 | 噪声 / 扫频 / 冲击（无稳定音高） | `scripts/sfx-check.mjs` |
| 混音 | 频段分工、声像、立体声、混音体检 | `scripts/mix-check.mjs` |

## 快速开始

```bash
node scripts/pitch.mjs freq C4
node scripts/pitch.mjs scale D major
node scripts/pitch.mjs chord D maj7
node scripts/pitch.mjs transpose C4 3

node scripts/synth.mjs examples/bgm-loop.json out/bgm.wav
node scripts/pitch-check.mjs --score examples/bgm-loop.json
node scripts/pitch-check.mjs --score examples/bgm-loop.json --wav out/bgm.wav
node scripts/loop.mjs out/bgm.wav out/bgm-loop.wav 21.33

node scripts/synth.mjs examples/sfx.json out/sfx.wav
node scripts/sfx-check.mjs examples/sfx.json out/sfx.wav

node scripts/synth.mjs examples/layered.json out/layered.wav
node scripts/mix-check.mjs out/layered.wav

node scripts/synth.mjs examples/orchestra.json out/orchestra.wav
```

## 验收标准

| 指标 | 阈值 |
|---|---|
| 中位误差 | ≤ 2c |
| 95 分位 | ≤ 5c |
| 最大误差 | ≤ 10c |
| 失败数 | 0 |

音高是门槛；音色可以换，音高不能错。

## v2.2 实测

- 音阶示例（20 音）：中位 0.12c、最大 0.38c，PASS。
- BGM 循环示例（8 小节 / 22.3 秒，103 音，旋律 + 低音 + 和声 + 琶音）：独奏中位 0.04c / 最大 8.21c，混音中位 0.03c / 最大 5.13c，PASS。
- 和弦单轨（`D4+F#4+A4` / `G4+B4+D5`）：独奏 6 音最大 0.21c；混音最大 0.96c，PASS。
- `pitch.mjs`：`freq` / `scale` / `chord` / `transpose` / `cents` 均按 12-TET 计算。
- 调号拼写：F 大调输出 `Bb4`，F# 大调输出 `E#5`。
- `loopBars`：8 小节直接输出 21.333 s 循环，接缝级差 0.0072，小于文件内部最大级差 0.102。
- 音效示例（点击 / 扫频 / 冲击）：峰值 0.53 / 0.40 / 0.60，起音 0–1 ms，重心 11608 / 398 / 1184 Hz，全部 PASS。
- 音色分层对照：120–500 Hz 浑浊区从旧版 55% 降到 48%（BGM）/ 41%（layered），1 kHz 以上从 6% 升到 15% / 11%，重心从 419 Hz 升到 778 / 559 Hz，立体声宽度从 0 到 0.10 / 0.16。
- 分层版 layered（101 音）：独奏中位 0.04c / 最大 8.21c；混音中位 0.30c / 最大 6.64c，PASS。
- 两个新示例的 `mix-check` 都 PASS；旧的单声道测试混音仍然 FAIL（55% 浑浊、重心 419 Hz）。
- 乐器家族合奏（orchestra，113 音）：弦乐三层（低音二分音符 / 中音八分流动 / 高音对位）+ 长笛 + 铜管 + 定音鼓，独奏中位 1.16c / 最大 8.07c，混音中位 1.48c / 最大 9.69c，PASS；`mix-check` 也 PASS。

## 边界

- 参数化合成，不是真实乐器采样，不能声称等同原声乐器。
- 旋律需自己写或来自公有领域；不内置受版权保护的谱。
- 和弦用 `+` 写在一个事件里，检查时逐个音测；颤音、强噪声不适用本方法。
- 音效是合成的，不是采样；不做混响和 3D 空间化。

## 结构

```
SKILL.md                 三层定位、工作流、硬规则
references/
  pitch-system.md        基准音级：12-TET、音名、音分、音阶、和弦
  composition.md         从音级到曲子：和声、旋律、节奏、BGM 结构
  synthesis.md           参数化发声与 preset
  orchestration.md       乐器家族、配器与音区分工
  （另见 score-format 的 pan / highpass / lowpass）
  sfx.md                 音效设计与验收
  pitch.md              音频音准验收方法
  score-format.md        谱面 JSON 格式
scripts/
  pitch.mjs              音级计算
  synth.mjs              谱面 → WAV
  pitch-check.mjs        逐音音准检查
  loop.mjs               循环折返
  sfx-check.mjs          音效验收（时长/峰值/起音/重心）
  mix-check.mjs          混音体检（频段/重心/crest/宽度）
examples/
  scale.json, bgm-loop.json, sfx.json, layered.json, orchestra.json
presets/
  instruments.json       乐器参数表
  fitted/                四种拟合乐器参数，算法见 scripts/fitted/
```
