# 基准音级

所有发声的输入都从这里来，不允许凭感觉写频率。

## 十二平均律

`f = A4 · 2^((midi − 69) / 12)`，默认 A4 = 440 Hz。

| 音名 | midi | 频率（A4=440） |
|---|---|---|
| C4 | 60 | 261.63 Hz |
| A4 | 69 | 440.00 Hz |
| C5 | 72 | 523.25 Hz |

音名写法：`C4`、`F#5`、`Bb0`，大小写不敏感，`#` 升、`b` 降。

## 音分

`cents = 1200 · log2(f2 / f1)`。一个半音 = 100 音分，一个八度 = 1200。

音分是唯一统一的误差单位：合成音、采样、录音都用它比较。

## 音阶

| 名称 | 音程（半音） |
|---|---|
| major | 0 2 4 5 7 9 11 |
| minor | 0 2 3 5 7 8 10 |
| harmonicMinor | 0 2 3 5 7 8 11 |
| dorian | 0 2 3 5 7 9 10 |
| mixolydian | 0 2 4 5 7 9 10 |
| pentatonic | 0 2 4 7 9 |
| blues | 0 3 5 6 7 10 |

## 和弦

`maj` `min` `dim` `aug` `maj7` `min7` `dom7` `sus2` `sus4`，根音 + 音程（半音）叠加。

## 命令

```bash
node scripts/pitch.mjs freq C4
node scripts/pitch.mjs cents 261.63 440
node scripts/pitch.mjs scale D major
node scripts/pitch.mjs chord D maj7
node scripts/pitch.mjs transpose C4 3
node scripts/pitch.mjs list
```

## 规则

- 写谱面时只写音名，频率由 `synth.mjs` 用同一套公式算，避免手算误差。
- 换基准（A4 ≠ 440）只在 `pitch.mjs` 里改一处，所有输出跟着变。
- 任何“听起来差不多”的描述都不算数，最终以 `pitch-check` 的音分数为准。
