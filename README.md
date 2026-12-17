# magpie-musicbuddy

MusicBuddy provider plugin for magpie. Text chat, music generation, and a client-executed tool bridge for computer-wide files, browser interaction, commands, and GitHub workflows. Provider id: `musicbuddy`.

Install:

```powershell
magpie plugin add github:nircikt/magpie-musicbuddy#9b48999e12722598244346572effe3e1f0ba0333
magpie plugin login musicbuddy
magpie provider on musicbuddy
```

Verify: `magpie plugin list`, `magpie providers`, `magpie provider test musicbuddy`, `magpie quota musicbuddy --json`, `magpie models`.

The bridge uses the tools actually supplied by the host, including namespaced Magpie/DSH names. It preserves conversation history across turns, opens and reads pages through `browser_exec`, and performs GitHub edits/commits/pushes only when requested. Execution and approvals remain with the host; the plugin does not bypass them.

Music generation uses `/v1/audio/speech` with `tme-standard`, `mureka_9.5`, or `mureka_8`. Confirmation charges points (about 300 per song) and is not retried automatically. Image/file attachments are not sent to MusicBuddy; use the host's file tools instead.

If a generation succeeded but audio download failed, resume without re-charging:
`{"model":"mureka_9.5","task_id":"latest"}` or the exact task id from the error.
The last task per account is remembered across Magpie restarts; the “最近作歌任务” card button queries its current status.

## 能力边界

| 能力 | 状态 | 说明 |
|---|---|---|
| 文本聊天 / 流式 | 已验证 | 上游 SSE 翻译成 OpenAI chunk；终态后最多等待 45s 收尾计费帧 |
| 思考 / reasoning | 默认不展示 | 普通请求丢弃上游 reasoning；只有请求显式开启时才可能回传 `reasoning_content` |
| 图片 / 文件附件 | 不支持 | 上游 `attachments` 通道被忽略；请用宿主文件工具读取后再发文本 |
| 本机文件 / 命令工具桥 | 已验证（宿主执行） | 插件把动作 JSON 翻译成标准 `tool_calls`；权限、审批、沙箱仍在宿主 |
| 浏览器 | 已验证 | `browser_exec` 首次 `new_tab` → `wait_for_load` → `page_info`，后续复用标签页 |
| GitHub 读 / 写 | 已验证 | 使用宿主真实文件与 shell/git 工具；不猜仓库、路径、分支 |
| GitHub 推送 | 交给宿主显式工具 | 插件无法枚举目录真实文件，不再本地合成 `files` 列表 |
| 多轮上下文 | 已验证 | 每轮回放客户端历史并复用 `threadId`；单条用户消息受 8000 字符预算 |
| 作歌 | 已验证 | 确认后可能扣费；提交后失败返回 409，不自动重试整条生成链 |
| 额度 / 签到 / 洞察按钮 | 已验证 | 只读接口有 WAF 冷却与有界读取；邀请奖励仅手点 |

## 已知限制

- 上游是未公开的 AG-UI 协议，模型、事件名和计费帧可能变化；协议细节见 `AGENTS.md`。
- 工具桥依赖上游输出动作 JSON；流式请求只在开头 400 字符窗口内探测动作，窗口后才出现的动作按正文透传。
- 上游若只返回 reasoning、卡片或工具事件而没有正文，插件会返回明确错误，不会伪装成空回答。
- 无 `x-musicbuddy-session-id` 时，thread 回退键取首条用户消息哈希；相同开场白可能复用同一上游 thread。
- 作歌确认提交后不可撤销；下载或轮询失败时请到 MusicBuddy 官网任务/作品列表核对，不要重新生成。

## 额度卡洞察按钮

| 按钮 | id |
|---|---|
| 消费明细 | `points` |
| 热点选题 | `hotspot` |
| 作品数据 | `works` |
| 领邀请奖励 | `referral-claim` |

邀请进度**不在窗口里**；邀请奖励仅由按钮手点读取/领取，不自动轮询。

Development: `node --test "test*.mjs"` and `node scripts/check.mjs`. Protocol details and maintenance constraints are in `AGENTS.md`; release history is in `CHANGELOG.md`.

Real bridge smoke against a running Magpie gateway: `npm run e2e:bridge` (`MAGPIE_URL`, `MAGPIE_MODEL` optional).
CI-safe bridge smoke with a mock upstream: `npm run e2e:mock`.
Install/update through Magpie and restart the host if needed: `npm run install:magpie` (`--wait 10` delays restart for in-flight requests).
