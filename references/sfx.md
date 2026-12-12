# 音效

音效没有稳定音高，不能用音分验收。这一层只管“听起来像什么”，验收看时长、峰值、包络、频谱重心。

## 三类

| 类型 | 用途 | 参数 |
|---|---|---|
| `noise` | UI 点击、风声、沙沙声 | `color`: `bright` / `dark`，包络快起慢落 |
| `sweep` | whoosh、转场、上升提示 | `from` → `to`（Hz，指数滑音） |
| `impact` | 打击、落地、低频冲击 | 低频正弦下坠 + 短噪声 |

## 谱面

`sfx` 是独立数组，`at` 单位秒，可以和音乐轨同时存在：

```json
{
  "title": "UI 音效",
  "sfx": [
    { "type": "noise", "at": 0.0, "duration": 0.25, "gain": 0.5, "color": "bright" },
    { "type": "sweep", "at": 0.6, "duration": 0.45, "gain": 0.4, "from": 300, "to": 2500 },
    { "type": "impact", "at": 1.4, "duration": 0.7, "gain": 0.55 }
  ]
}
```

## 验收

```bash
node scripts/synth.mjs examples/sfx.json out/sfx.wav
node scripts/sfx-check.mjs examples/sfx.json out/sfx.wav
```

检查时会把每个音效单独渲染后测量（避免音乐/其他音效干扰），再核对交付文件里这一段确实有能量（峰值 ≥ 0.02）。

| 指标 | 条件 |
|---|---|
| 峰值 | 0.02–0.99（不削波） |
| 起音 | ≤ 120 ms |
| noise 重心 | 200–16000 Hz；`bright` > 2000，`dark` < 2500 |
| sweep 主频 | 末段 ≥ 起始 × 1.4 |
| impact 重心 | ≤ 1500 Hz |

## 边界

- 合成音效，不是采样；不做混响、3D 空间化。
- 音效与音乐可以同文件，但音效的时间用秒，音乐用拍，跨文件复用要自己换算。
