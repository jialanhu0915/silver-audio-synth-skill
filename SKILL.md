---
name: silver-audio-synth-skill
description: 'Use when asked to generate audio with accurate pitch — BGM, game audio, or synthesized instrument parts. Establish base pitch levels in 12-TET, build scales/chords/melodies on top, render a WAV with the included synth, and gate delivery on a measurable pitch check. The piano preset is only a reference timbre, not the goal.'
---

# 音高正确的音频生成

核心不是“输出 WAV”，而是：**先写准基准音级，再基于音级组织音乐，最后才发声**。音频可以是 BGM、游戏配乐、提示音，不限于曲子。钢琴只是一个参考音色，不是标准。

## 三层

1. **基准音级层**：`scripts/pitch.mjs`。十二平均律、音名 ↔ 频率、音分、音阶、和弦、移调。所有发声的输入都从这里来。
2. **组织层**：`references/composition.md`。调性、和弦进行、旋律、节奏、BGM 循环结构，最终写成谱面 JSON。
3. **声音层**：`scripts/synth.mjs` + `presets/instruments.json` + `references/synthesis.md`。新谱要自然的钢琴、长笛、古典吉他、小提琴时，优先试 `fit-piano`、`fit-flute`、`fit-guitar`、`fit-violin`。旧谱保留原预设。拟合新乐器、力度和换气规则见 `references/fitted.md`；每轨可加 `pan` / `highpass` / `lowpass`，输出立体声。
4. **音效层**（可选）：`sfx` 数组 + `references/sfx.md`。噪声、扫频、冲击，没有稳定音高，用 `sfx-check.mjs` 验收。

配器（谁负责低音、谁负责旋律、音区怎么分）见 `references/orchestration.md`。

## 工作流

**原创场景音乐**先读 `references/composition.md`。把场景里的动作、空间和情绪变化变成节奏、音区和段落选择。定一个能认出的短动机，安排它何时回来、回来时改变什么。先用主线和低音试写，再决定是否加声部。用户给定谱面时优先照谱，不为展示创作技巧改音。纯音效走音效流程。

1. **定基准**：A4 = 440 Hz，选调性和音阶（`pitch.mjs scale`）。
2. **算音级**：不常见或拿不准的音，用 `pitch.mjs freq` 算出来，不许手写频率。
3. **写谱面**：按 `references/score-format.md` 写 JSON。先定主线；加声部前说明它补什么、何时进退。独奏可以不加层，配器对照见 `references/orchestration.md`。
4. **渲染**：`node scripts/synth.mjs <score.json> <out.wav>`
5. **验音准**：先 `node scripts/pitch-check.mjs --score <score.json>`（逐音），再 `--wav <交付.wav>` 复核混音；都必须 PASS。
6. **混音体检**：`node scripts/mix-check.mjs <交付.wav>`，看频段占比、重心、crest、立体声宽度。
7. **循环**（可选）：谱面写 `"loopBars": 8` 直接输出循环长度；或 `node scripts/loop.mjs <in.wav> <out.wav> <循环秒数>`。
8. **交付**：WAV + 调性 / BPM / 音准统计 + “音色是合成的”这一边界。

音效单独交付时：`node scripts/sfx-check.mjs <score.json> <out.wav>`，不跑音准检查。

## 硬规则

- 音高由 `pitch.mjs` 的公式推出，不靠感觉写 Hz。
- 音准是门槛：中位 ≤ 2c、95 分位 ≤ 5c、最大 ≤ 10c、失败 0，缺一条不算通过。
- 以 PASS/FAIL 为准，不用“听起来差不多”代替测量。
- 音色是合成器风格，不要声称等同真实乐器。
- 旋律自己写或来自公有领域；不凭空编造“某首曲子的官方谱”。
- 音效没有稳定音高，用 `sfx-check` 验收，不套用音分阈值。

## 命令

```bash
node scripts/pitch.mjs freq C4
node scripts/pitch.mjs scale D major
node scripts/pitch.mjs chord D maj7
node scripts/synth.mjs examples/scale.json out/scale.wav
node scripts/pitch-check.mjs --score examples/scale.json
node scripts/pitch-check.mjs --score examples/bgm-loop.json --wav out/bgm.wav
node scripts/mix-check.mjs out/bgm.wav
node scripts/loop.mjs out/bgm.wav out/bgm-loop.wav 21.33
node scripts/sfx-check.mjs examples/sfx.json out/sfx.wav
node scripts/synth.mjs examples/orchestra.json out/orchestra.wav
```

## 验收清单

- [ ] 谱面能解析，渲染无报错
- [ ] pitch-check 输出 PASS
- [ ] mix-check 输出 PASS（不糊、不闷、不削波）
- [ ] 每轨每小节拍数对齐（同一轨内无重叠音符）
- [ ] 循环结尾能接回开头：末小节停在 V/I，长尾音截断或折返
- [ ] 交付说明写清楚调性、BPM、音准统计和“合成音色”的边界
