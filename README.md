# magpie-musicbuddy

MusicBuddy provider plugin for magpie. Text chat, music generation, and a client-executed tool bridge for computer-wide files, browser interaction, commands, and GitHub workflows. Provider id: `musicbuddy`.

Install:

```powershell
magpie plugin add github:nircikt/magpie-musicbuddy#36e8891c32f4bba2089881c08ffe1cfb395973b4
magpie plugin login musicbuddy
magpie provider on musicbuddy
```

Verify: `magpie plugin list`, `magpie providers`, `magpie provider test musicbuddy`, `magpie quota musicbuddy --json`, `magpie models`.

The bridge uses the tools actually supplied by the host, including namespaced Magpie/DSH names. It preserves conversation history across turns, opens and reads pages through `browser_exec`, and performs GitHub edits/commits/pushes only when requested. Execution and approvals remain with the host; the plugin does not bypass them.

Music generation uses `/v1/audio/speech` with `tme-standard`, `mureka_9.5`, or `mureka_8`. Confirmation charges points (about 300 per song) and is not retried automatically. Image/file attachments are not sent to MusicBuddy; use the host's file tools instead.

## 额度卡洞察按钮

| 按钮 | id |
|---|---|
| 消费明细 | `points` |
| 热点选题 | `hotspot` |
| 作品数据 | `works` |
| 领邀请奖励 | `referral-claim` |

邀请进度**不在窗口里**；邀请奖励仅由按钮手点读取/领取，不自动轮询。

Development: `node --test "test*.mjs"` and `node scripts/check.mjs`. Protocol details and maintenance constraints are in `AGENTS.md`; release history is in `CHANGELOG.md`.
