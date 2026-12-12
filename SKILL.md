---
name: silver-audio-synth-skill
description: 'Use when asked to compose or generate music/audio from a score, synthesize instrument-like tones, or verify the pitch accuracy of generated audio: write a JSON score, render a WAV with the included modal synth, and gate delivery on a measurable pitch check.'
---

# 程序化音乐：谱面 → 合成 → 音准验收

你负责把一个乐谱想法变成能听的 WAV，并且**用数字证明音准是对的**。音色允许是合成器风格；音高错了就是错的。

## 工作流

1. **写谱面**：按 `references/score-format.md` 写 JSON。旋律一条轨、低音/和弦一条轨；BPM 和拍号自己定。
2. **渲染**：`node scripts/synth.mjs <score.json> <out.wav>`
3. **验音准**：`node scripts/pitch-check.mjs --score <score.json>`
4. **看结果**：PASS 才交付；FAIL 就回到谱面或参数，不许跳过。
5. **交付**：WAV + 一句说明（曲目、调性、BPM、音准统计、音色是合成的）。

## 硬规则

- 音准是门槛：中位 ≤ 2c、95 分位 ≤ 5c、最大 ≤ 10c、失败 0，缺一条都不算通过。
- 不要用「听起来差不多」代替测量；PASS/FAIL 以脚本输出为准。
- 不要声称音色等于真实乐器；这是参数化合成，只能近似。
- 旋律要自己写或从公有领域取；不要凭空编造“某首歌的官方谱”。
- 同一条轨里音符首尾相接，时值用拍数（四分音符 = 1）。

## 命令

```bash
node scripts/synth.mjs examples/scale.json out/scale.wav
node scripts/pitch-check.mjs --score examples/scale.json
```

## 参考

- `references/score-format.md`：谱面字段、音名、休止、多轨。
- `references/synthesis.md`：音高公式、谐波、非谐性、包络、失谐、击弦噪声。
- `references/pitch.md`：测量协议、阈值、常见失败原因。

## 验收清单

- [ ] 谱面能解析，渲染无报错
- [ ] pitch-check 输出 PASS
- [ ] WAV 时长、音量合理（无削波）
- [ ] 交付说明写清楚音准统计和“合成音色”的边界
