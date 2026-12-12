# silver-audio-synth-skill

把谱面 JSON 渲染成 WAV，并用可复现的测量保证音准正确的音频生成 skill。v1。

## 能力

- **谱面**：JSON，音名 + 拍数，多轨，`piano`（模态钢琴）或 `tone`（简单谐波）。
- **渲染**：零依赖 Node 18+，44.1 kHz / 16-bit / 单声道 WAV。
- **验收**：`pitch-check` 逐音测音分误差，PASS 才算完成。

音色允许是合成器风格，音高必须对。

## 快速开始

```bash
node scripts/synth.mjs examples/scale.json out/scale.wav
node scripts/pitch-check.mjs --score examples/scale.json
```

## 验收标准

| 指标 | 阈值 |
|---|---|
| 中位误差 | ≤ 2c |
| 95 分位 | ≤ 5c |
| 最大误差 | ≤ 10c |
| 失败数 | 0 |

## v1 实测

- 音阶示例（20 音）：中位 0.12c、最大 0.38c，PASS。
- 子 agent 只读本 skill 生成：小星星 66 音 PASS（中位 0.16c、最大 0.66c）；Summer 108 音 PASS（中位 0.11c、最大 0.56c）。
- 合成器自检 30 音：中位 0.1c、最大 0.6c。

## 边界

- 参数化合成，不是真实乐器采样，不能声称等同原声乐器。
- 旋律需自己写或来自公有领域；不内置受版权保护的谱。
- 只测单音；和弦、颤音、强噪声不适用本方法。

## 结构

```
SKILL.md              工作流与硬规则
references/           谱面格式、合成模型、音准验收
scripts/synth.mjs     谱面 → WAV
scripts/pitch-check.mjs  逐音音准检查
examples/scale.json   最小示例
```
