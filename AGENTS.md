# AGENTS.md —— 给改这个插件的人（或 agent）看

面向维护者，不是用户。用户看 [README.md](./README.md)。

## 一分钟上手

```powershell
node --test "test*.mjs"     # 全部单测（根目录所有 test*.mjs，含 test-r4*.mjs），全 mock，不需要登录态
node scripts/check.mjs      # 契约/语法/词表/NUL 自检；单测步自动发现根目录全部 test*.mjs
node scripts/contract-diff.mjs   # magpie 升级后比对内嵌契约
```

三条都绿再提交。**单测绿不代表能用** —— 单测里上游是 mock，协议形状一变它照样绿。

## 这个插件在做什么

把 MusicBuddy 的 AG-UI 协议翻译成 OpenAI chat/completions：

```
宿主 (magpie)                    本插件                    MusicBuddy
  POST /chat/completions   →   loader.fetch   →   POST /api/agui/chat
  OpenAI SSE chunk         ←   翻译层          ←   AG-UI SSE
```

没有 `/v1/models`、没有原生 OpenAI 兼容层。所有翻译都在 `src/agui.mjs`。

## 文件职责

| 文件 | 职责 |
|---|---|
| `index.mjs` | 工厂与九个钩子；`handleChat` 是请求入口 |
| `src/agui.mjs` | AG-UI ↔ OpenAI 翻译、SSE 解析、模型目录 |
| `src/credential.mjs` | 凭据解析、`parseMb` 响应分类、`verifyToken` |
| `src/errors.mjs` | 错误词表与出口（状态码 + code + message） |
| `src/browser-login.mjs` | 隔离 Chromium + CDP 抓 localStorage |
| `src/constants.mjs` | 端点、模型条目构造 |
| `src/audio.mjs` | 作歌通道：报价/确认/轮询/下载 → 音频裸流 |
| `src/insights.mjs` | 官网只读洞察 + 手点领邀请奖励 |
| `src/toolbridge.mjs` | 本地工具桥：动作 JSON → 标准 tool_calls |
| `src/localactions.mjs` | 本地指令路由（0.2.9）：可解析意图 → 直接合成 tool_calls，零上游 |
| `src/waf.mjs` | 风控页特征判定与指数冷却 |

## 十一条不能踩的线

每一条都是踩过的，括号里是「踩了会看到什么」。

1. **模型窗口写在 `limit.context`，不是 `context`**（模型卡片上下文显示 0，agent 很早就压缩）
2. **`provider.models` 的返回值原样当 Model 用**，要 `api` + `capabilities` 全套（工具与模态静默为假）
3. **五个模态键必须显式布尔**，省掉 `image` ≠ 不支持（宿主会拿 models.dev 同名模型投票）
4. **401 要按响应体分流**：缺 `X-Account-Id` 不是登录失效（用户反复重登，永远修不好）
5. **`expires` 必须是 0**：没有 refresh 端点（宿主反复调续期，30s→30min 退避刷日志）
6. **`usage` 顶层 `balance` 只认字符串，窗口 `balance` 只认数字**（余额显示成空）
7. **钱包型窗口不给 `used`/`limit`**（画出永远「剩余 100%」的假进度条）
8. **AG-UI 的 `message.content` 必须是非空字符串**（传图片数组直接 400，且报错指向 content）
9. **`threadId` 必须非空**（空串时上游回 `safety_revoke`，像是内容违规，改 prompt 也修不好）
10. **`auth.options` 只有布尔开关**，数字会被归一成 `false`（界面上出现无意义的开关）
11. **文本模型必须声明 `tool_call` / `capabilities.toolcall` 为 `true`**，两条路径都写（config 顶层平字段 + `provider.models` 的 capabilities）；作歌 audio-only 模型保持 `false`（声明 false 时宿主**根本不发 tools**，clientTools 恒空、bridgeOn=false——卡片桥开关开着，模型仍回「没有本机权限／桥没注册」，0.2.8 真实故障）

## 0.3.0 工具与上下文红线

- 工具名按宿主真实名称匹配：兼容 `mcp__server__tool` 与 Magpie 的 `plugin_tool` 命名空间；短名称只有唯一匹配时才解析，绝不编造工具。
- 客户端历史是上下文真源：每轮回放用户、助手、工具调用参数和结果；thread 缓存不能代替历史。关闭 `session-header` 不得导致失忆。
- 浏览器必须可读取和继续交互：`browser_exec` 使用 `new_tab` → `wait_for_load` → `page_info`，后续复用标签页；仅 `Start-Process` 不算完成浏览器任务。
- GitHub 修改/提交/推送走客户端真实文件与 shell 工具，且只在用户明确要求时执行。

## 协议事实（实测，不是推断）

| 项 | 结论 |
|---|---|
| `GET /api/agui/models` | 15 条 / 10 个唯一 id；`category` 有 `music`/`text`/`lyrics`；`metrics` 是数组 |
| `GET /api/points/current` | `data.{availablePoints,frozenPoints,totalPoints,productId}`，**无** plan、**无**解冻时间 |
| `GET /user/info` | `data.{accountId,displayName,phone,vipName,isVip,...}`，**不需要** `X-Account-Id` |
| `GET /api/points/consumptions` | `data.items[].{title,pointDelta,balanceAfter,occurredTime}` |
| `GET /api/points/reward-rules` | `FIRST_LOGIN` 10000/30天，`DAILY_LOGIN` 1000/1天 |
| `X-MusicBuddy-Client-Version` | **上游不校验**（正确值/假值/不发，响应一致） |
| `message.content` | 必须是非空**字符串**；传多段数组 400 |
| `threadId` | 必须非空；空串 → HTTP 200 + `RUN_ERROR safety_revoke` |
| `attachments` 顶层字段 | **被完全忽略**。传了图模型仍回「没有附件节点」——不是格式问题，是上游没这个通道 |
| `contextWindowTokens` | 四个厂商都自报 1,048,576 |
| 输入 token 基线 | 约 26,100/次，与消息长度无关（平台自己注入的系统提示） |
| 客户端 tools | 接受但不注入模型提示（模型仍调服务端自己的工具）。上游事实没变，但插件本地桥因此必须自己在模型条目声明 `tool_call`/`capabilities.toolcall=true`——声明 false 时宿主根本不发 tools（见线 11） |

## 会话是怎么维持的（容易踩坑）

**平台靠 `threadId` 维持上下文，每次只取最后一条消息。** messages 数组里的历史
对模型没用（对照实验：把「订单号是 ZX-4417」和「订单号是什么」放在同一次请求的
两条 message 里，模型答不出来；分成同一 thread 的两轮就答对了）。

所以 thread 的选择直接决定多轮能不能工作：

| 情况 | 用的 key |
|---|---|
| 宿主给了 `x-musicbuddy-session-id` | `accountId\u0000sessionID` |
| 没有 sessionID | `accountId\u0000hash(首条用户消息)` |
| 两个都没有 | 每次新建会话（等于失忆） |

**sessionID 从哪来（陷阱 #105）**：上表第一行的 `x-musicbuddy-session-id` 是 **magpie agent 会话**经 `chat.headers` 钩子注入的内部 sessionID，**不是**裸网关 curl 自带的客户端头。provider 配置无 `passHeaders`，网关不转发任意客户端自定义头；裸 curl 无 magpie session → 钩子提前返回 → `sessionID=""` → 落兜底键。所以**裸网关单消息 + 自定义 session 头做记忆探针会逐轮分叉失忆，是探针伪影不是回归**；记忆探针须用全量历史法（首条 user 恒定）或真实 agent 会话。

**为什么不能简单共用 `default`**：多个无关对话会落到同一个 thread，上下文互相污染，
等于把 A 会话的内容带进 B。

**为什么不能简单每次新建**：新建就是每轮失忆。

**兜底键的代价**：两个不同的对话如果首条用户消息完全一样，会撞到同一个 thread。
这是有意的取舍 —— 撞会话比失忆更容易被发现。

**验证多轮是否正常**：发两轮，第一轮给一个暗号，第二轮带全量历史问它；分别在
thread 命中、缓存清空、关闭 session-header 三种情况下验证。当前实现每轮回放客户端
历史，答不出来先检查 `historyTranscript` 是否保留工具参数/结果及当前消息是否仍在末尾，
不要只查 thread 是否复用。

## 怎么诊断「对话失败」

按这个顺序，别乱猜：

1. `magpie quota musicbuddy --json` —— 能读到余额说明 token 和 `X-Account-Id` 都有效
2. 读不到余额，但 `/user/info` 200 ⇒ **缺 `X-Account-Id`**，不是 token 坏了
3. 能读余额但对话 401 ⇒ token 过期，重登
4. 对话 200 但内容是 `safety_revoke` ⇒ 空 `threadId`（本插件已修，见线 9）
5. 内容被截断且带 `upstream_timeout` ⇒ 上游流断了，看 `.code/` 里的探针

## 换上游版本怎么办

`node scripts/contract-diff.mjs` 比对 magpie 的插件契约。有差异它会 exit 1 并列出增删行。
确认无影响后 `--update` 更新基线。

前端版本改了不用管 —— 上游不校验那个头。但 `CLIENT_VERSION` 常量仍与前端保持一致，
因为不确定哪天开始校验。

## 改完怎么验

最低标准（三条全绿）：

```
node --test "test*.mjs" && node scripts/check.mjs && node --check index.mjs
```

根目录**所有** `test*.mjs` 都要跑，别只跑两个旧文件；`scripts/check.mjs` 的单测步会自动发现它们。
`test-r4-checks.mjs` 是第四轮（0.2.39）修复的永久回归：真实读取 `scripts/check.mjs`、
`scripts/verify-release.mjs`、测试与文档源码，断言跨平台路径归一、provider on 断言门、
北京日界夹具与 4 按钮文档在位——改回去它就红。
`test-r9-context-tools.mjs` 锁定命名空间文件工具、写入/修改 schema、真实浏览器导航、
缓存命中时的历史回放，以及显式 GitHub push 的客户端执行边界。

再加一条实测：通过 magpie 真发一轮流式对话，确认 `completion_tokens` 不为 0、
`finish_reason` 正常、结尾有 `[DONE]`。

## 已知未做的事

- 附件通道：**已确认上游没有这个能力**。`message.content` 只收字符串（传数组 400），
  顶层 `attachments` 字段被完全忽略（传了图，模型明确回「没有附件节点」）。
  所以「支持图片」不是未做，是做不了 —— 插件把图片降级成占位文字（见 `flattenContent`）
- 工具调用桥：上游不注入客户端工具；0.1.9 起插件本地桥把动作 JSON 翻成标准 `tool_calls`（卡片开关，默认开）。**0.2.8 起能力声明已修正**：文本模型两条路径（config 顶层 `tool_call` + `provider.models` 的 `capabilities.toolcall`）都声明 true——此前沿用 0.1.9 之前「上游不收客户端工具」的旧结论声明 false，宿主据此根本不发 tools，开关开着桥也永不触发（见线 11）；作歌 audio-only 模型保持 false。已验证：网关 `GET /v1/models` 返回 `tool_call:true`、`supported_parameters` 含 `tools`/`tool_choice`；全量单测全绿（新增全目录能力声明断言，改掉了钉死 false 的旧断言）。**0.2.9 补本地指令路由**（`src/localactions.mjs`）：上游人设硬化后提示词对抗实测 6/6 被拒，对能从用户消息直接解析出目标的本机操作意图（打开网页/读文件/列目录/跑命令四类），插件在创建上游会话之前自己合成标准 `tool_calls` 返回——零上游、零 token、不吃人设；宁可漏判不可错判（长消息/音乐域关键词/目标不明确/多目标/未闭合引号/缺对应工具/工具结果回合一律放行走上游）
- 作歌通道：0.2.0 起 `/v1/audio/speech` → AG-UI 报价/确认/轮询 → mp3 裸流（`src/audio.mjs`）；确认提交即扣费，POST 零重试
- 官网洞察：`src/insights.mjs` 只读洞察 + 手点领邀请奖励；额度卡恰好声明 4 个按钮 `points`/`hotspot`/`works`/`referral-claim`（宿主 actionsOf 硬截前 4，多声明的成死按钮，见 index.mjs 注释）；**不做** referral bind 与自动 claim 轮询
- 超长会话下的缓存淘汰：只做了 TTL 与条数上限，没有真实压测
- 多账号并存的端到端验证：单测覆盖了 key 隔离，没跑过两个真账号
