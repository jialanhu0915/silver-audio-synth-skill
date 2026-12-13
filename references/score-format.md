# 谱面格式

```json
{
  "title": "示例",
  "bpm": 100,
  "tracks": [
    { "instrument": "piano", "gain": 0.5, "notes": [["C4", 1], ["D4", 1], ["E4", 1], ["R", 1]] },
    { "instrument": "tone",  "gain": 0.3, "notes": [["C3", 4]] }
  ]
}
```

## 字段

| 字段 | 说明 |
|---|---|
| `title` | 可选，曲名 |
| `bpm` | 每分钟拍数，四分音符 = 1 拍 |
| `tracks[]` | 音轨数组 |
| `tracks[].instrument` | `presets/instruments.json` 里的 preset 名（现有 piano / strings / flute 等，都是示例，可以自己加） |
| `tracks[].gain` | 0–1，默认 0.5 |
| `tracks[].dynamic` | 拟合音色的轨道力度 `pp`、`mf`（默认）、`ff`，不等于混音增益 |
| `tracks[].legato` | `fit-flute` 默认连接相邻单音；`false` 时每个音独立起音。休止或和弦两侧不连。见 [拟合乐器](fitted.md) |
| `tracks[].notes` | `[音名, 拍数]` 或 `["R", 拍数]` 表示休止 |
| `tracks[].pitchCheck` | 设 `false` 时跳过音准检查（打击乐用） |

## 音名

`C4`、`A#3`、`Bb0`、`C8` 这种写法都行；大小写不敏感，升号用 `#`，降号用 `b`。

和弦写成 `"D4+F#4+A4"`，一个事件里同时发声；也可以拆成多条轨。

## 节奏

- 四分音符 = 1 拍，八分 = 0.5，二分 = 2，全音符 = 4。
- 附点、三连音用小数表示（如 0.75、0.333）。
- 同一个轨里音符首尾相接，休止用 `R` 占位。

## 多轨

- 旋律一条轨，低音一条轨，和声层可以再分几条轨。
- **同一轨内音符按顺序播放**；要同时发声的和弦用 `+` 写在一个事件里（`"D4+F#4+A4"`），或拆成多条轨。
- 总长度取所有轨的最大值；尾部自动留 1 秒余音。
- `piano` 是击弦后自然衰减的参考音色，写的时值决定下一次触键的位置，不会在音符结束时强行静音；`tone` 会按时值释放。
- 可选处理：`"pan": -0.4`（-1 左 / 1 右）、`"highpass": 250`、`"lowpass": 4000`（Hz，12 dB/oct）。
- 输出立体声 WAV；`pitch-check` / `sfx-check` 分析时会合并成单声道。

## 循环

```json
{ "loopBars": 8, "beatsPerBar": 4 }
```

- `loopBars`：循环小节数；`synth.mjs` 渲染后会按这个长度折回尾音，输出正好是循环长度。
- `beatsPerBar`：每小节拍数，默认 4。
- 不用 `loopBars` 时输出是「音乐长度 + 1 秒尾音」，循环需要再用 `loop.mjs` 折返。

## 音效

```json
{ "sfx": [
  { "type": "noise", "at": 0.0, "duration": 0.25, "gain": 0.5, "color": "bright" },
  { "type": "sweep", "at": 0.6, "duration": 0.45, "gain": 0.4, "from": 300, "to": 2500 },
  { "type": "impact", "at": 1.4, "duration": 0.7, "gain": 0.55 }
] }
```

- `at` 单位秒，`duration` 单位秒；可以和 `tracks` 同时存在。
- 音效不参与音准检查，用 `sfx-check.mjs` 验收（时长/峰值/起音/频谱重心）。
