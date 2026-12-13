# 拟合乐器：从单音到演奏

只使用算法和 JSON 参数，不播放录音。参考来源为 [Iowa Musical Instrument Samples](https://theremin.music.uiowa.edu/MIS.html) 的 [长笛](https://theremin.music.uiowa.edu/MISflute.html)、[吉他](https://theremin.music.uiowa.edu/MISguitar.html)、[小提琴](https://theremin.music.uiowa.edu/MISviolin.html) 与此前的钢琴单音。录音不随 Skill 分发。拟合不是物理仿真；人耳验收针对已试听乐句，不代表全音域和任意速度都通过。

## 写谱

用 `examples/fitted.json` 起步。旧名 `piano`、`flute`、`strings`、`pluck` 不重定向。不要把独奏小提琴当作整组弦乐。换乐器后应重新匹配分轨能量，保留不需要换的声部。

| 预设 | 适用方式 | 当前边界 |
|---|---|---|
| `fit-piano` | 击键后多留 340 ms 的余音；只给残余噪声做低通和起音减量 | 训练音高跨度 C2–A6，非连续；只采一档，力度主要改变电平；没有踏板或同音多弦仿真 |
| `fit-flute` | 同轨相邻单音视作一口气，约 29 ms 交接。`R` 或和弦中断，`legato:false` 改为逐音起奏 | 中强奏训练跨度 C4–E6；反复同音要吐音时用独立起奏；不是持续气柱仿真 |
| `fit-guitar` | 逐谐波衰减，弹拨后多留 340 ms | 中强奏训练跨度 G2–E5，C3–B3 缺样，强弱奏参考只有 A2–B2，未模拟换弦指法 |
| `fit-violin` | 单弓音色、分区共振与弓噪；连续音有短尾音 | 中强奏训练跨度 A♯3–C6，有缺口；多力度主要是 D 弦，无真实换弓控制 |

`dynamic` 是轨道力度，取 `pp/mf/ff`；`gain` 是轨道混音电平。模型入口 `scripts/fitted/<model>.mjs`，演奏层 `scripts/fitted/play.mjs`，参数 `presets/fitted/<model>.json`。直接调用基础模型的 `render` 不含钢琴残余修正与长笛交接，作品必须走 `renderScore`。

## 离线拟合方法

1. 先确认录音使用权。记录来源、文件哈希、力度、弦位、音高和切点。按实际发声次数切分，不要用文件名强推半音数量。去掉前置静音而保留起音，宜保留 2.5 秒；转换为标准 44 字节头、44.1 kHz、单声道 PCM16 WAV，避免削波。批量录音的切分和重采样不在本工具内。
2. 按 MIDI 分组切分。一个音的所有力度、重复录制与不同弦位必须同组。中间留出插值音作 `test`，边缘 `edge` 另算，不用它们训练。以下是清单结构示例，路径相对清单：

```json
[
  {"file":"C4.wav","midi":60,"dynamic":"mf","split":"train"},
  {"file":"D4.wav","midi":62,"dynamic":"mf","split":"test"},
  {"file":"E4.wav","midi":64,"dynamic":"mf","split":"train"}
]
```

3. 在 Skill 目录运行 `node scripts/fit-instrument.mjs piano notes.json candidate.json`。第一项也可为 `flute`、`guitar` 或 `violin`。仅写不存在的候选文件，不自动替换参数。至少 2 个训练音高、1 个测试音高只是运行下限，不代表覆盖充分。
4. `scripts/fitted/measure.mjs` 以多个时窗检测基频；时长 ≤0.42 秒、置信度 ≤0.15 或偏差 ≥48 音分先复核，不能为过检调整标签。取 35/90/180/350/650/1000/1500/2000 ms 的 RMS、前 16 个分音振幅和谱外能量。后者包含漏谱与非谐分音，不能当作等量白噪声。
5. `fit(trainRows)` 只接收训练组；输出可序列化的参数。`render(model,midi,dynamic,seconds,sr)` 返回确定性的 Float32 单声道。训练工具对留出音测基础模型的音分和逐帧平均谐波余弦距离（越小越好）。再比较旧预设和近邻基准、起音和衰减，不能把单个距离当作真实度。新乐器若无法由现有模型表达，新增同接口模块，注册到训练命令的允许列表、演奏层的映射和预设表，不要用近似名称暗换旧声部。
6. 在隔离副本里试候选。先跑 `node scripts/fitted-check.mjs`，再用同谱同速度单音、上行音阶、短句、休止与合奏对照。分别运行 `pitch-check` 独奏和带 `--wav` 的整曲，以及 `mix-check`。音准中位 ≤2、P95 ≤5、最大 ≤10 音分且失败为 0。对照响度要匹配；听起音有没有额外敲击、换音是否塌陷、休止是否正确。人耳确认后才替换交付参数。
