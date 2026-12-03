# 原始铃声素材

本目录保存用户提供的原始音频素材，已于 S2-a7 接入内置铃声注册表。
原始文件**保留在本目录**，由 `src-tauri/src/audio/library.rs` 通过 `include_bytes!`
直接嵌入二进制，不复制到 `sounds/` 根目录，避免仓库内重复存储。

| 文件 | 原始文件名 | 时长 | 格式 | 大小 | SHA-256 |
|---|---|---|---|---|---|
| `7054.mp3` | `7054.mp3` | 7.053 秒 | MP3，22.05 kHz，单声道，40 kbps | 39,523 B | `b6629ed3…8f8669` |
| `festive-classroom-bell-chime.mp3` | `ElevenLabs_Festive_classroom_bell_chime_announcing_a_special_school_event.mp3` | 10.057 秒 | MP3，44.1 kHz，立体声，128 kbps | 160,959 B | `16652800…f6e774` |

接入命名（S2-a7 已生效）：

| 文件 | key | id | 显示名 |
|---|---|---|---|
| `7054.mp3` | `bell-7054` | `builtin:bell-7054` | 老式课铃 |
| `festive-classroom-bell-chime.mp3` | `festive-chime` | `builtin:festive-chime` | 节日课堂铃 |

## 注意事项

- 素材由作者提供，作者已确认可随本应用公开分发；这两个 MP3 **不适用**仓库根目录的
  MIT 许可证，单独提取或再利用前请先联系作者。详见仓库根目录的 `NOTICE`。
- 不要直接删除或覆盖原始素材；若要替换，需同步更新 `library.rs` 中的声明时长与
  `BUILTIN_ASSETS`，并重跑契约一致性测试。
- 现有 5 个内置 WAV 由 `scripts/generate_sounds.py` 生成，保持不变；本目录的 MP3 是
  额外素材，不替代生成脚本。

