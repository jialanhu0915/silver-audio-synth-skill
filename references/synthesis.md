# 参数化发声

音高由基准音级层给定；音色由 `presets/instruments.json` 的数据决定。渲染器只认参数，不认识“钢琴”“长笛”这些名字。

## 四种渲染器（kind）

| kind | 用于 | 关键参数 |
|---|---|---|
| `struck` | 击弦、敲击（钢琴） | 非谐性、击弦点、逐模态衰减、两段包络、击弦噪声 |
| `sustain` | 持续音（弦乐 / 管乐 / 合成器 / pad） | 谐波表、起音/衰减/释放、颤音、失谐、气声噪声 |
| `membrane` | 膜振动（定音鼓） | 非谐模态比例、各模态衰减、冲击噪声 |
| `fitted` | [真实录音参数拟合](fitted.md) | `model` 选择算法及参数，`level` 匹配其他预设电平 |

## 参数轴

| 维度 | 参数 | 作用 |
|---|---|---|
| 频谱 | `harmonics: { count, tilt }`、`odd/even`、`boost`、`inharmonicity` | 亮/暗、木质/金属、非谐 |
| 包络 | `attack`、`decay`、`decayCurve`、`release`、`tail`、`sustainLevel` | 硬起音/慢起音、长短 |
| 调制 | `vibrato { rate, depth }`、`detune[]`、`pitchEnvelope` | 颤音、合唱、上滑 |
| 噪声 | `noise { level, cutoff }` | 气声、击弦、膜噪声 |
| 电平 | `gain` | preset 内部相对电平 |

## 现有 preset（示例，不是能力边界）

| preset | kind | 参数特征 |
|---|---|---|
| `piano` | struck | 非谐性随音高增大，逐模态衰减 + 击弦噪声 |
| `tone` | sustain | 6 个谐波、4 ms 起音、音符结束释放 |
| `bass` | sustain | 基频为主、指数衰减 0.55 s |
| `pad` | sustain | 8 谐波、三声部 ±0.3% 失谐、250 ms 起音 |
| `pluck` | sustain | 12 谐波、3 ms 起音、0.22 s 衰减 |
| `strings` | sustain | 9 谐波、双声部失谐、120 ms 起音、轻颤音 |
| `brass` | sustain | 2–5 次谐波加强、30 ms 硬起音、轻微上滑 |
| `flute` | sustain | 5 谐波、气声噪声、颤音 |
| `clarinet` | sustain | 奇次谐波为主 |
| `timpani` | membrane | 非谐模态 [1, 1.59, 2.14, 2.3, 2.65] |

## 新增乐器

复用现有算法时只改数据。在 `presets/instruments.json` 里加一条：

```json
"glass": {
  "kind": "sustain",
  "params": {
    "harmonics": { "count": 4, "tilt": 2.2 },
    "envelope": { "attack": 0.005, "expDecay": 0.8, "fixedLength": 1.2 },
    "gain": 0.3
  }
}
```

然后在谱面里写 `"instrument": "glass"` 即可。

## 验证

- 改 preset 数据后，重跑 `pitch-check` 和 `mix-check`。
- 打击乐这类不适合音分验收的，在 preset 里写 `"pitchCheck": false`，或在轨上覆盖。

## 边界

- 这是合成，不是采样；参数能做出“像某类乐器”，不等于真实乐器。
- 颤音深度建议 ≤ ±5 音分，再深会把音高测量带偏。
