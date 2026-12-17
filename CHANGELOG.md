# Changelog

## 0.4.2 — 工具结果轮人格否认纠偏

- 工具结果回灌后若模型仍回答“我是 MusicBuddy / 没有本机 shell 工具”，现在会用强人格信号触发一次换 thread 纠偏；普通工具失败描述（如“没有找到这个文件”）不误触发。
- 真实流式 E2E 曾出现最终答复夹带人格否认，已按该路径修复。
- 回归 588 例；`check.mjs`/`contract-diff`/mock E2E 全绿。

## 0.4.1 — 作歌状态查询、settled 提前收口与 CI 收敛

- 作歌任务按账号持久化到临时状态文件，Magpie 重启后 `task_id:"latest"` 仍可恢复；“最近作歌任务”按钮现在会实际查询 `generation-status`，显示完成/失败/生成中。
- `RUN_FINISHED` 后一旦收到 settled 计费真值立即收口，不再等满 terminal drain。
- CI 显式跑全部 `test*.mjs` 和 `npm run e2e:mock`。
- `install:magpie` 新增 `--wait [秒]`，重启宿主前可留出在途请求收尾时间。
- `e2e:bridge` 的 `E2E_REAL` 支持 `E2E_MODELS` 多模型 fallback，并记录每次失败原因。
- 回归 587 → 588 例；`check.mjs`/`contract-diff`/mock E2E 全绿。

## 0.4.0 — CI mock E2E 与最终收敛

- 新增 `npm run e2e:mock`：不依赖 Magpie/真实上游，用 mock 网关驱动插件完成 tool_calls → 执行 → 回灌 → 最终答复，可在 CI 跑。
- `e2e:bridge` 流式模式解析 usage，输出 `prompt_tokens`，便于后续 token 预算对比。
- README 补 mock E2E 与 `install:magpie` 说明。
- 回归 587 例；`check.mjs`/`contract-diff` 全绿。

## 0.3.9 — 首轮去重、作歌恢复入口与按需重启

- 无 session/会话头提示时，首轮 conversationKey 改为随机 nonce，相同开场白彻底不再共用 thread；第二轮按首条 assistant 指纹新建并回放历史，第三轮起稳定复用。
- 按账号记住最近作歌 task，`/v1/audio/speech` 支持 `{"task_id":"latest"}` 恢复；有任务时额度卡增加“最近作歌任务”按钮，显示 task_id 与恢复方式。
- `install:magpie` 根据安装前后 spec 变化/ provider 缺失决定是否重启宿主，不再每次安装都强制重启。
- `e2e:bridge` 的 `E2E_REAL=1` 增加三次递进提示并输出 attempt 失败原因和 `prompt_tokens`。
- 终态 drain 自适应：看到 pending 计费帧时额外多等 5s（默认 5s → 10s），降低漏记 settled 的概率。
- 模型候选加载时写日志；契约快照新增章节存在性断言。
- 回归 587 例；`check.mjs` 与 `contract-diff` 全绿。

## 0.3.8 — 提示预算、作歌恢复与安装自动化

- 工具桥按用户意图选择提示工具子集（最多 36 个），解析/执行仍保留全量工具名；缓存 thread 时历史回放上限从 6000 收到 3000，降低每轮 token。
- 作歌支持 `task_id` 恢复：`/v1/audio/speech` 带 `task_id` 时跳过报价/确认/提交，直接轮询并下载；409 错误附带 task_id，提示可恢复下载。
- 新增 `npm run install:magpie`：安装、等待 provider、必要时重启宿主并跑 `provider test`。
- `npm run e2e:bridge` 支持 `E2E_STREAM=1` 流式与 `E2E_REAL=1` 模型自主工具调用（最多尝试 3 次）。
- 会员名/即将过期积分增加 60s 缓存；`createSession` 改为单次有界读，去除 clone 双读。
- 未知模型 category 进入候选集（最多 200 条），不再静默丢弃。
- 新增契约快照关键字段测试；回归 583 → 587 例，`check.mjs`/`contract-diff` 全绿。

## 0.3.7 — 收尾延迟、契约瘦身与 E2E smoke

- 流式/非流式 `RUN_FINISHED` 后的计费收尾窗口从 45s 缩短到 5s（`SSE_TERMINAL_DRAIN_MS`）；正文空闲看门狗仍是 45s，不影响长思考。
- 契约抽取改为插件相关章节白名单，基线从 8643 行降到 3199 行，减少包体积和无关 diff；基线随包分发。
- 新增 `scripts/e2e-toolbridge.mjs` / `npm run e2e:bridge`：经 Magpie 网关实际返回 `shell_exec`、执行命令并回灌，验证最终答复。
- `verify-release --sha` 允许安装 spec 是 HEAD 的 docs-only 祖先（package.json 未变），减少仅改文档时的重装。
- 回归 583 例；`scripts/check.mjs` 与 `contract-diff` 全绿。

## 0.3.6 — 裸畸形动作、桥规则预算与契约基线

- 工具桥新增 `looksLikeToolIntent`：裸 JSON/半截 JSON 看起来像动作但解析失败时，同样回灌格式纠偏，不再把原始 JSON 当最终答复。
- 工具桥 system prompt 为规则/清单保留最小预算（1600 字符），客户端 system 再长也不会把“只输出动作 JSON”的规则整段截掉。
- 无 session 头时额外读取 `x-dsh-session-id` / `x-conversation-id` 等客户端会话头作为 conversationKey 提示，进一步降低同开场白撞 thread。
- `verify-release --sha` 增加“当前版本必须大于上一提交版本”的检查；契约基线更新到 magpie 0.1.6649（8643 行）并随包分发。
- `contract-diff` 自动发现本机 Python 3（`PYTHON`、PATH、`D:\Python*` 等），不再依赖 `py` 启动器。
- 回归 583 例；`scripts/check.mjs` 全绿。

## 0.3.5 — 会话键迁移、额度共享取消与真实工具桥验收

- 无 `x-musicbuddy-session-id` 时，conversationKey 从 32 位首条消息哈希升级为 SHA-256；首轮 legacy thread 在拿到首条 assistant 后迁移到「首条用户 + 首条回答」键，相同开场白不再永久共用同一上游 thread。
- 额度读取的共享子请求增加调用方计数：只有最后一个等待方取消时才 abort 余额/翻页/会员查询，搭车方不再被首个取消连带；取消失败不写缓存。
- 补 `没有本地/shell 工具`、`没法真的执行` 两类人格拒答的纠偏检测。
- 真实工具桥 E2E：经 Magpie 网关返回 `shell_exec` tool_call，实际执行 `Get-Date` 并回灌，最终答复正常。
- 回归 581 → 583 例；`scripts/check.mjs` 全绿。

## 0.3.4 — 空 provider 配置回填

- 修复 magpie 重装/升级后把 provider `name`/`api`/`npm` 写成空串时，`config` 用 `??` 不回填、provider 以空名字注册而不可见的问题；空串现在按未配置处理。
- 回归 580 → 581 例；`scripts/check.mjs` 全绿。

## 0.3.3 — 流式探测、格式纠偏与标记尾部缓冲

- `peekAguiStream` 同时统计 `TEXT_MESSAGE_CHUNK`，CHUNK-only 流不再延迟首字节或在长流里漏掉动作信号。
- 工具标记解析失败时按同一 thread 回灌一次格式纠偏（最多一次），纠偏后仍无法解析才返回 502；不再把原始标记当最终答复。
- 流式正文保留“可能是工具标记前缀”的极短尾部，`<tool_call>`/DSML 被拆到两个 delta 时也不会先泄漏前半截；普通正文帧形状不变。
- 回归 577 → 580 例；`scripts/check.mjs` 全绿。

## 0.3.2 — 扣费安全、协议收口与发布验收

- 作歌确认提交后的所有失败统一为不可重试的 `409`：没拿到 task_id、轮询 429/5xx/业务错误、生成失败、超时、音频下载失败都不再诱导宿主重提整条 `/v1/audio/speech`，避免同一首歌双扣。
- 移除 GitHub push 的本地确定性路由：插件无法枚举目录真实文件，旧版把「推送整个目录」硬编码成只推 `README.md`；现在交给宿主/正常 agent 工具链显式列文件后推送。
- 空正文不再伪装成功：`RUN_FINISHED` 但没有可显示正文时，流式发错误帧、非流式返回 504；上游 reasoning 默认丢弃，只有请求显式开启且传入 `includeReasoning` 才回传。
- 工具解析补齐完整 `<tool_call>`、DSML `invoke/parameter`、纯文本 `invoke name=`；解析失败不再把原始工具标记当最终答复透出。
- 修复工具回合历史重复：当前 tool 结果只作为「当前消息」出现一次；`openaiToAgui` 与桥接路径同口径。
- `createSession` 识别腾讯 WAF 页面并按 429+冷却处理；`403` 映射为 `upstream_error`，不再误标 `session_expired`；多工具 SSE 只在首帧带 `role:"assistant"`。
- README 增加能力边界与已知限制；`scripts/verify-release.mjs` 支持 `--sha` 无 tag 直推验收。
- 回归 566 → 577 例；`scripts/check.mjs` 全绿。

## 0.3.1 — Magpie 实际工具目录兼容

- 补齐 `github_read` / `github_write` / `github_push`、`open_url`、`shell_exec` 的命名空间匹配与真实 schema 参数。
- GitHub 读取/单文件修改提交/本地目录推送按明确指令生成客户端工具调用；不猜仓库、路径或分支。
- 修正浏览器短名称与 `browser_exec` 代码参数转换，旧式裸工具名也走真实页面导航。
- 全量回归增至 566 例。

## 0.3.0 — 上下文与真实工具桥修复

- 兼容 Magpie/DSH 的命名空间工具名（如 `magpie-ima_ima_file_read`、`mcp__browser-use__browser_exec`），不再因只认短名称而静默失效；模型输出唯一匹配的短名称时解析回真实工具名。
- 每轮按客户端完整历史回放用户、助手、工具调用参数与结果，不再把上游 thread 缓存当作上下文真源；关闭会话头、缓存命中、重启或纠偏换线程后仍可追问此前结果。
- 本地路由补齐明确的文件写入/精确修改，并严格使用宿主 schema 的参数键；不猜路径、不编造工具。
- 浏览器打开改为真实 `browser_exec`：`new_tab` → `wait_for_load` → `page_info`，支持读取当前页面和后续交互，不再仅用 `Start-Process` 弹出网页。
- GitHub 修改沿用客户端文件工具与 `git`/`gh`；提交、推送只在用户明确要求时执行，复合命令仍交给正常 agent 工具链处理。
- README 按 magpie-workbuddy 的形式精简，协议细节与维护红线保留在 AGENTS.md；新增 `test-r9-context-tools.mjs` 回归。

## 0.2.45 — 读体、流握手与并发缓存审查修复

### Fixed

- 上游错误体、WAF 探测、模型/积分/流水 JSON 统一使用有界读取：空闲超时释放 reader，错误体默认限制 64KiB，完整 JSON 限制 2MiB；clone 截断保留原响应；截断/超时的合法 JSON 前缀不再伪成功。
- HTTP 200 event-stream 里的裸 JSON / data 错误信封在解析层 error-first 归一为 RUN_ERROR（空 choices/delta 不构成成功豁免）；090001 等失效码精确映射 401 session_expired，chat 流式/非流式/作歌三路径同口径；作歌 RUN_ERROR 失效带 signIn expired。
- SSE 未终止事件设置 1MiB 字节 carry 护栏（任何 continue 之前），工具桥前探测增加 8MiB 累计字节预算（超限转真流式 replay，语义不变）；音频头探测 probeMs<=0 表示禁用而非立即超时。
- usage 共享请求独立于调用方取消信号，取消只结束自身等待、不污染共享缓存；usage/daily 缓存按账号+token 代际隔离，重登按账号前缀清理并保留写回守卫；卡片按钮能力位按调用方宿主即时判定，不被首个实例固化进共享缓存。
- 干净额度读取省略 signIn，使宿主可清除 lapsed 标记；签到取消（含非 AbortError 形态）保留可重试失败语义与未确认到账说明，不谎报 done。
- 工具桥：最新用户消息之后的工具回合不再被本地人设应答截断；桥清单预算精确入账（含省略标注）；正文示例 JSON（后随解释文字或带示例标记）不再被当成真实工具调用；无引号命令快速路由收窄为明确只读 cmdlet，解释器/写操作放行走上游。
- 浏览器登录失败候选按 token+accountId 去重，死值不再每 1.5s 重试；accountId 后到或换新 token 允许再试。

### Added

- 有界读体、SSE 错误归一、工具桥预算/示例闸门、并发取消隔离与 token 代际缓存的永久回归测试（test-r8-body/bridge/stream/usage/polish，共 92 例）。

### Changed

- usage 移除宿主不读取的 quotaHint 及对应邀请查询；邀请数据仍由领邀请奖励按钮按需读取。
- 额度卡按钮仅在宿主声明 cardActions 支持时返回，积分窗口 used 继续使用百分比数值。
- 模型条目不再编造绝对价格（省略 cost，保留倍率 rate）与输出上限（上游未报告时 limit.output=0 按未知处理，真实给值原样保留）；上下文窗口 1,048,576 不变。
- README 同步：邀请人数不是额度、输出上限按未知处理。

## 0.2.44 — 恢复 magpie 实际使用的 used 百分比口径（BUG #497）

- 修复：撤销 0.2.43 对宿主契约的误判。magpie 0.1.5560 本机实测按「已用百分比数值」解释
  `windows[].used`：Marvis 主窗口 `used=83.88` 对应 `8,388,403 / 10,000,000`，宿主 README
  也写 “% is how much of a window is used”。0.2.43 传 `0.0829` 会被宿主当成 0.0829%，
  进度条几乎不动；现在恢复 `used=8.29`，`amount/limit` 仍是真实积分，display 文案不变。
- 回归：`test-r7-progress.mjs` / `test.mjs` / `test-polish.mjs` / `test-r4-auth.mjs` 同步为百分比口径。

## 0.2.43 — 今日消耗可视进度条口径修正（BUG #497）

- 修复：对齐 Marvis 额度卡的可视进度条口径，`windows[].used` 改为 0..1 的占比。
  旧版把百分比数值（8.29）当占比传宿主，宿主按 8.29×100% 画条，实际消耗 8.29%
  却画成满格。现在 `used=0.0829`，`amount/limit` 仍是真实积分，显示文案不变。
- 回归：`test-r7-progress.mjs` + 既有契约测试同步更新。

## 0.2.42 — 邀请人数不再冒充剩余额度（BUG #469）

- 修复：邀请进度（`邀请 0 / 10`，单位「人」）不再作为余额型窗口进入 `windows`，
  避免宿主模型测试面板把最后一段显示成「剩余 0 人 · 几乎用尽」。真实积分额度窗口
  （今日消耗 / 积分余额 / 冻结积分 / 即将过期）保持不变。
- 邀请信息保留在非窗口字段 `quotaHint`，`referral-claim` 按钮仍可手点领奖。
- 回归：`test-r7-invite-window.mjs` 源码锁，确保邀请窗口不会重新进入 `windows`。

## 0.2.41 — 上下文理解专项（BUG #468：用户追问轮的工具结果被历史回放整体丢弃）

真机网关实证驱动的专项修复。0.2.40 发布后按「能不能读懂所有上下文」逐形态实测，
发现 agent 循环最常见的一种形态仍会失忆，其余形态实测通过。

### 修复
- **工具结果在「用户追问」轮被丢弃（P2，真机实证）**：`historyTranscript` 旧版一律跳过
  `role==="tool"`，理由是「工具结果由当前轮承载」。该假设只在**当前轮就是工具结果轮**时成立。
  形态 `user → assistant(tool_calls) → tool×N → user 追问` 下，当前轮是用户消息，工具输出落在
  历史里被整体丢弃 ⇒ 新 thread 上模型明说「前面的查询结果没有留在当前上下文里，我这边看不到
  第二个值的实际输出」，用户刚拿到的数据下一轮就消失。
  现在工具结果按 `工具X返回：…` 入账，单条受 `MAX_TOOL_RESULT_CHARS`(1500) 约束，超预算仍尾优先
  保最新，与当前轮工具结果装配同口径；system/reminder 仍不进，非 fresh 仍不回放。

### 真机验证（网关 127.0.0.1:3425，ds-v4.1-flash-official）
- 修前：工具回合追问 → 正文「前面的查询结果没有留在当前上下文里…」，**FAIL**
- 修后：工具回合追问 → 正文 `22222`，**PASS**（HTTP 200 2812ms usage=27142）
- 装配层对照：修前 body 不含 11111/22222；修后 `工具pwsh 返回：第一个值=11111 / 第二个值=22222` 均在
- 同 thread 续轮召回三事实（猫名/项目代号/预算）：PASS
- 全新 thread 回放召回同三事实（模拟重启/闲置失忆）：PASS
- 长历史 8224 字超预算 → 尾优先保最新设定《新海岸》：PASS

### 回归
- 新增 `test-r6.mjs`（12 例，含源码锁防「修函数漏调用点」复发）。
- 全量 **461 测试全绿**（上一版 449），`scripts/check.mjs` 全通过。

## 0.2.40 — 第五次全面自检（16 bug：3×P2 回归/修复不完整 + 7×P3 + 6×audio/auth/桥；含代码臃肿量化审计）

三路并行深审（chat/计费/流、auth/音频/桥、臃肿量化）+ 主线逐行复核，全 mock 探针实证。
本轮暴露 **0.2.39 多处「修函数漏调用点 / 迁移漏一处」的漂移残留**（取消穿透只测函数没接调用点、
num 迁移漏 checkin/usedInputTokens、capabilityDenial 第一人称锚没落地、createSession 状态只解 429/504）。
新增永久回归 `test-r5.mjs`（34）+ `test-r4-stream.mjs` ⑤b（3），全量 **449 测试全绿**，`scripts/check.mjs` 全通过。

### P2（0.2.39 回归 / 修复不完整）
- **doc.error.status 越界崩溃（回归）**：0.2.39 新增的 doc.error 映射直接信任上游 `error.status`，
  1000/-5/199/600/true 进 `new Response` 抛 RangeError，loader.fetch reject 而非返回 Response。
  新增 `errors.clampStatus` 夹到 [200,599]，errorResponse/errorFrame/index 三处同源加固。
- **非流式 chat 取消穿透缺失（修复不完整）**：0.2.39 给 translateAguiJson 加了 signal 但 index
  两个生产调用点（非桥 JSON / 桥 aggregate）漏传 ⇒ 用户 abort 等 45s 看门狗翻 504（应 499），
  上游继续跑/扣费。两处补 signal，与流式同口径。
- **createSession 状态被吞成 502（修复不完整）**：0.2.39 让 createSession 对任何 ≥400 保留
  status/code，但 threadFor catch 只解 429/504 ⇒ 503/403/网络错误全吞 502。catch 末尾兜底透传
  `e.status>=400 && e.code`；createSession 非超时网络错误统一走 fromNetworkError（503）。

### P3（数值编造 / 空回答 / 跨路径漂移）
- **空 choices 当成功**：200+`{choices:[]}` 旧版只查 isArray 不查 length ⇒ 空回答静默 200。补 length 守卫。
- **usedInputTokens 编造 prompt_tokens**：流式/JSON 两处仍 `Number()`，[500]→500、true→1。改 num。
- **checkin queryToday 编造签到积分**：`Number(pointDelta)` 漏迁移，[1000]→1000>0 虚报 done credit 1000。改 num。
- **action(points) ?? 不跳空串**：pointDelta:"" 时 `num("" ?? displayDelta)`=null 报「数额未报」，尽管
  displayDelta="-300" 有效。改 `num(pointDelta) ?? num(displayDelta)`。
- **桥工具回合省略标注未预留预算**：index 桥路径循环不含 marker，保留结果填满预算时前置 marker
  溢出 ⇒ 保头截断切掉最新结果尾部。与 openaiToAgui 同口径预留 markerBudget。
- **createSession 429 HTTP-date Retry-After 不解析**：`Number(date)`=NaN 恒回退 60s。与 chat POST 同口径 Date.parse。
- **JSON 聚合 post-FIN 无 terminalDrain 上限**：流式有 45s 上限，JSON 没有 ⇒ 病态上游 FIN 后持续滴帧无限挂死。补 terminalDrainMs。

### audio / auth / 桥 / 本地（R5）
- **audio taskId+RUN_ERROR 翻 502（P1 双扣缺口）**：RUN_ERROR 是 AG-UI 正常终态，task_id 已收（已扣费）
  时 failure 无条件先抛 ⇒ 宿主重试整条作歌链双扣。0.2.39 守卫只盖 !finished 断流分支。改有 taskId 不先抛，交轮询定真伪。
- **audio 提交轮 task_id 前断流 502（双扣窗口）**：确认已提交（冻结扣费）但无产品标记，落 502 诱导重试。
  提交轮（role:tool）断流归不可重试 409，明确勿自动重试；报价轮（未提交）仍 502 可重试。
- **capabilityDenial 误判+漏判（0.2.39 没落地）**：模式 3 无第一人称锚 ⇒ 「ffmpeg 无法读取文件头」
  「该进程无法访问文件」误判（白烧一轮 ~26K 输入丢正确答案）；「我没办法打开你的文件」漏判。
  改第一人称锚 OR 无主语「你的/本机/本地」资源 + 补「没办法」变体；模式 2 去裸「工具」。
- **browser profileBrowserPids 漏整参数引号（0.2.39 新代码缺陷）**：路径含空格时 Node spawn 把整参数
  包引号 `"--user-data-dir=…"`，flag 前是 `"` 旧正则永不匹配 ⇒ 漏杀持锁主进程、Temp profile 删不掉。正则双形态。
- **insights inviteCode 无界进卡片**：claim 路径漏 clip/判型，50K 长串/[object Object] 原样内插。clip+判型。
- **localactions 多段引号命令剥壳损坏**：`"Get-Date" "extra"` 首尾同引号被剥成 `Get-Date" "extra`。内部含同种引号 ⇒ null 走上游。

### 代码臃肿审计（量化结论：不算臃肿，是护栏密集型健康代码）
- 真实代码仅 3583 行（表面 5887 的 68%），注释 1384 行（26%）全是 KNOWN_ISSUES 实证事故护栏；
  死代码 <1%（大半是有意逆向存档）；scripts/测试密度合理（测试:真实代码≈2.2:1，每条回归锁对应实证 bug）。
- 本轮安全瘦身（行为不变 + 回归锁）：A2 agui 6 个死导入清除；A3 uuid 死导出移除；
  A4 fetchWithRetry 不可达重试/退避分支删除（~18 行，全部调用点 retries 恒 0，把 POST 绝不重试铁律钉死）。
- 评估后**暂缓**（需单独版 + 跨路径同口径回归，避免本轮引入回归）：事件收集器三处收敛（B2，防复发价值最高）、
  withTimeout/lastRealUserIndex 共享、handleChat 四段拆分、三份不一致 icon 统一、20 个逆向存档常量外置。

## 0.2.39 — 第四次全面自检（4×P1 / 11×P2 / 14×P3：错误吞 200 / 成功翻 429 / 双扣 / 纠偏失忆 / 取消穿透 / 编造数值 / 只读 WAF / 跨平台检查）

三路并行审计（chat/bridge、auth/data、audio/scripts/docs）+ 主线复核，全 mock 探针实证。
本轮主线仍是**历轮修复只落一处、同源副本漏改**的漂移残留，外加取消语义与数值编造两族。
新增永久回归 `test-r4.mjs`（24）/`test-r4-stream.mjs`（31）/`test-r4-auth.mjs`（12）/
`test-r4-checks.mjs`（9），全量 **412 测试全绿**，`scripts/check.mjs` 全通过。

### P1（灾难级：双扣 / 成功翻失败 / 错误吞 200 / 失忆）
- **作歌 pre-FIN 断流丢弃已扣费产品**：`audio.runChatTurn` 未见 `RUN_FINISHED` 就一律抛 502，
  但此时 `taskId`（=确认已提交、已扣费）或确认卡可能已收到。宿主当上游故障重试 ⇒ **双重扣费**
  （作歌约 300 分）。改为已收产品且非用户取消时保留收集结果继续后续链路，不翻转失败。
- **非流式翻译缺 post-FIN 守卫**：`translateAguiJson` 在 `RUN_FINISHED` 后仍吸收晚到
  `RUN_ERROR`/正文 —— 成功轮被晚帧翻成 429（流式却成功），晚到正文被拼进答案。与流式同口径：
  CUSTOM（计费）终态后仍吸收，其余事件 `if(finished)continue`；读流异常已 FIN 时按成功收口。
- **HTTP 200 错误信封当正文透传（A1 新形状）**：chat 非 SSE 分支只查顶层 `code/success/ok`，
  `{error:{code:"rate_limited",message:"…token=…"}}` 直接 200 放行（宿主把错误当回答），
  错误内回显 token 未脱敏；`{}` 空信封同样被当回答。新增 `doc.error` 映射（code/status/脱敏/
  429 退避头），放行必须是有 `choices` 的合法 completion，否则 502 非预期内容。
- **纠偏动作成功重绑无历史 thread ⇒ 失忆**：能力否认纠偏换全新 thread，0.2.37 只挡了文本分支
  重绑，动作分支仍 `threadSet` 到只收到一条消息的新 thread ⇒ 后续每轮 fresh=false 不再回放 ⇒
  整段对话失忆（探针实证 thread-2 不含早期项目上下文）。纠偏新 thread 先回放此前对话再追加纠偏指令，
  重绑才安全。

### P2（功能静默失效 / 误分类 / 数据错 / 资源泄漏）
- **createSession 超时/429 被吞成 502**：裸 Error 落 threadFor catch 一律 502 upstream_error，
  超时被降级成「上游故障」诱导重试、429 丢 Retry-After。createSession 保留真实 status/code/
  retryAfter（TimeoutError→504、HTTP429→429+退避头），threadFor catch 透传，与 chat POST 同口径。
- **响应交回后取消不穿透**：`translateAguiStream`/`peekAguiStream` 只有 45s 空闲看门狗兜底，
  宿主 abort / 下游 `reader.cancel()` 后上游连接迟迟不释放（探针：abort 后 35ms cancel=0）。
  解析层接 signal、abort 立刻 cancel 已锁定 reader 并抛 AbortError；翻译层内部 AbortController
  把外部 abort 与下游 cancel 统一转发，监听器 finally detach。取消用例 20–31ms 即释放。
- **计费数字强制转换编造 settled 0**：`chargedPointsOf` 用 `Number(v.chargedPoints)`，
  null/false/""/[]→0、[5]→5，pending(300)→settled(缺失) 被升级成 settled 0，真实扣分一分不记。
  改用共享 `constants.num` 严格判定（只认有限 number / 非空白数字串）。
- **usage/action 组装层编造数值**：`usage` 的 `Number(availRaw)` 把 ""/false/[]→0 且 has=true ⇒
  「0 积分」+ used=100 误判耗尽（健康账号被智能路由弃用）；frozen/expirations 同族；`action(points)`
  `?? 0` 编「共 0 条 / 增加 0」、`Number("abc")`→NaN。全部改用共享 `num`，缺值如实「上游未报」。
- **签到失败文案泄 token + items 非数组裸 TypeError**：`checkin` bootstrap 失败 `b.message` 只截断
  不脱敏（上游回显 token 直进卡片）；流水 items 非数组时 `.find` 抛裸英文 TypeError。先 redact 再截断，
  items 非数组归 queryFailed。
- **只读面 WAF 不记账**：usage/models/checkin/insights/daily-usage 直连 mbFetch，绕过 chat 的
  WAF 识别+冷却 —— 风控页先命中只读端点时只报通用「code 」错误且不记冷却，宿主周期刷新持续撞风控。
  新增 `waf.guardReadOnlyWaf`（clone().text() 判定、命中记一次冷却不重复翻倍），各只读面接入。
- **JSON/桥聚合 429 缺 Retry-After**：RUN_ERROR rate_limited 与桥聚合错误出口丢退避头，宿主指数
  重试放大限流。429 统一补 Retry-After（缺省 60s）。
- **单飞取消污染失败缓存**：usage/models 单飞 pending 绑首个调用方 signal，首个取消 ⇒ 失败被按
  5s/30s 缓存，后续全新调用方也吃缓存失败/兜底目录。catch 里 `signal?.aborted` 时不写失败缓存。
- **关桥工具结果保头截断丢最新**：0.2.37 尾部优先装配只落 bridgeOn 分支，`openaiToAgui` 非桥路径
  仍全部 join 后保头 cap，并行 3+ 工具超 8000 时最新结果整段丢失。非桥路径同改尾部优先（单结果
  1500、逆序保最新、标注早期省略）。
- **能力否认误判正常报错解释**：`capabilityDenial` 第 235 行独立模式无第一人称限制，
  「日志里的「无法访问文件」错误是路径写错了」这类引用/解释也命中 ⇒ 额外 POST 并丢正确答案。
  要求第一人称 + 自身能力否认语义。
- **浏览器登录 exit-0 转交误判关闭 + profile 泄漏**：转交型启动器秒退 0，此后任一次 CDP 瞬断被
  322 行判「进程已退出」立即中止（与 292 行设计注释自相矛盾），cleanup 只杀已死启动器 PID ⇒
  真浏览器/profile 双泄漏。CDP 失败先重探 HTTP `/json/list`，仍活就换 target 继续；cleanup 按
  `--user-data-dir` 精确匹配本 profile 的 Chromium 残留进程（不碰用户自己的浏览器）。

### P3（文案 / 边界 / 泄漏 / 描述与实现不符 / 检查可靠性）
- **截断切断 UTF-16 代理对**：`capForUpstream` 与 system `.slice(0,4000)` 从代理对中间切断留孤高
  代理，编码成 U+FFFD。capForUpstream 切到孤高代理即丢弃；system 改走 capForUpstream。
- **parseMb code 未收口**：code 是上游可控任意文本，回显 token / 5000 字无截断直进 reason/错误。
  单一真源收口：只认短业务码形状（`[\w.-]{1,16}`），其余归 unknown（仍非成功码），空串保留。
- **refresh 只清 1/4 缓存**：注释称「与 forgetAccount 同口径」实际只清 thread+bump 代际，漏
  model/usage/daily。直接复用 forgetAccount。
- **未登录 models 无 fellBack 标记**：早于 0.2.29 修复，新造静态表无标记且丢 given.models。
  复用 WAF 分支的 fallback 构造（given 优先 + 双 Symbol 标记）。
- **credsOf 空 token: 前缀**：`access:"token:"` 把字面量 "token:" 当 token 绕过未登录守卫。排除。
- **verifyToken 显式 accountId 不归一**：`"42abc"` 原样入库带脏 X-Account-Id。与 guessed 同口径 `\D` 归一。
- **cdpToken accountId:true→1**：CDP 表达式 `Number(o.accountId)` 对布尔强转编造账号 ID「1」。
  仅接受 number / 非空白数字串。
- **insights 无上限文本**：messagesDigest 条目无 slice、toolPrices name/price 无 clip。条目限 20、
  键限 40 字符、价目限 20 条/name 60 字符/price 严格 num。
- **daily-usage 数值与文案**：delta/window 改共享严格 num；truncated 文案按实际页数计算。
- **check.mjs 跨平台路径**：硬编码 `root+"\\"`/`src\\`/`[^\\]`，POSIX CI 上夹具误红、isSource 门
  假绿。改 `path.relative`+sep 归一 `/`，测试排除正则 `/^test[^/]*\.mjs$/`。
- **verify-release provider 门假绿**：只 ok() 打印 provider 行不断言；且 `magpie plugin list` 的
  provider 子行 on/off 同形（不含 on 字样），据此判开关永远假绿/假红。改为读 `magpie providers`
  实时状态（`switched off`=关，否则=开）硬门，off 或缺行即失败。
- **测试时区炸弹**：本地日期夹具 vs 北京日界，UTC 机器每天红 8 小时。三处夹具改北京日
  （`Date.now()+8h` 取 UTC 日期），与 isToday 同口径。
- **README/AGENTS 文档漂移**：额度按钮实为 4 个（points/hotspot/works/referral-claim），去掉过时的
  消息中心/工具价目/邀请页；测试命令含全部 test*.mjs；不再硬写旧测试数。

### 排除项（设计取舍，记录不修）
- `peekAguiStream` 只识别 CONTENT 不识别 CHUNK：CHUNK-only 最终 FIN 仍聚合、动作未丢，属 TTFT 性能取舍。
- CONTENT 窗口满后才出现的动作 JSON 按正文透传：既有「窗口外宁可漏判」取舍。
- `parseActions` 接受 `{"tool":"name"}` 无 args / `{name,args:[]}`：宁可认空动作交宿主报错。
- POSIX 文件 `/etc/passwd` 不本地路由：本插件主打 Windows 目标。
- `cdpToken` `o.token===t` 守卫（全新隔离 profile）、`redact` 只精确匹配传入 secret（<8 字符跳过）、
  `files` 白名单不含测试（安装走 git/本地路径非 npm）、audio 不入 billingLedger、CDN 音频 content-type 信任。

## 0.2.38 — 第三次全面自检（3×P2 / 6×P3：成功码第三处漏改 / 登录错误泄 token / 401 判定漂移 / 死 WS 空转 / 编造 +0 / 源码按钮）

三路并行审计（auth/data、bridge/actions、audio/waf/insights/scripts）+ 主线复核。
本轮抓到的多是**历轮修复只落一处、同源副本漏改**的漂移残留，以及脱敏覆盖面缺口。

- **P2 今日消耗成功码第三处漏改**：`daily-usage.todayConsumption` 硬编码 `code!=="0"`，
  0.2.37 把成功码白名单收敛到 `SUCCESS_BIZ_CODES` 时只改了 `parseMb` 与 chat，漏了这个
  独立 `res.json()` 的只读调用点。上游回 `code:"200"/"success"/"ok"` 或 `{success:true}`
  无 code 时首页被判失败 ⇒ null ⇒ 今日消耗进度条整条消失、退回钱包型。改为共用白名单
  + `ok/success` 布尔（空信封 `{}` 仍不算成功，不编造「今日 0」）。
- **P2 登录错误泄 token**：`verifyToken` 把上游 `p.message` 原样拼进 reason
  （missingAccount / 校验失败两处），经登录 callback → browser-login `lastError` /
  粘贴登录错误直接进 GUI。上游 200 业务信封实测会回显 `tme-header-token`（BUG #166），
  0.2.37 的脱敏清扫覆盖了 audio 与 chat 非 SSE，漏了登录校验链。两处 + 网络异常出口
  全部 `redact(..., [token])`。
- **P2 chat 401 判定正则漂移（BUG #178 修复漏改 chat）**：`index.mjs` 自持 0.2.16 的宽正则
  `/x-account-id|账号\s*id|account.?id/i`，0.2.25 加英文单词边界时只改了 `credential.parseMb`。
  `"account identity invalid"` / `"subaccount id expired"` 在 chat 被判 missingAccount
  （400「请用浏览器登录重新导入」），真身是登录失效（应 401 重登）。正则提升为
  `credential.MISSING_ACCOUNT_RE` 单一真源导出，chat 与只读面共用，index 不再自持副本。
- **P3 目录/会话兜底体未脱敏**：`loadModels` / `createSession` 在 code 缺席时把
  `JSON.stringify(doc)` 截 200 字进错误（fellBackWhy / handleChat catch 日志），未脱敏。
- **P3 chat 翻译层错误帧未脱敏**：`translateAguiStream` / `translateAguiJson` 的 RUN_ERROR
  message 与读流异常原文直进客户端可见错误帧/错误体（audio 最终 catch 已脱敏，chat 没有）。
  两个翻译函数加 `token` 选项，index 四处调用点传入，错误出口统一 redact。
- **P3 浏览器登录死 WS 空转**：页面 WS 死了但浏览器进程还活着（页面崩溃 / target 被替换）时，
  旧版每轮重连同一个死 WS，`exitCode!==null` 快速失败守卫不触发 ⇒ 空转满 5 分钟超时。
  改为 CDP 失败且进程仍在时重拉 `/json/list` 换活 target 并补横幅。
- **P3 桥接规则块位置与声称不符**：0.2.37 注释/changelog 称「规则块移到清单之前」，
  实现仍是 `head+清单+规则`。功能上因 per-section 预算未丢规则，但描述与实现不符。
  真正前置（规则文案同步改「下面列表」），清单成为唯一可被预算截断的部分。
- **P3 里程碑兑换编造「+0 积分」**：`claimReferralRewards` 用 `d.pointsAmount ?? 0` 拼文案，
  上游 ok+MILESTONE 但未报数额时显示「+0 积分」（V3 同族：禁止 `?? 0` 拼数字）。
  改为数额未知时如实写「积分已到账（上游未报数额）」，有数额原样。
- **P3 GUI 无「源码」按钮**：`package.json` 缺 `repository`/`homepage`（本机 howtofix/marvis/
  freepi 都有），插件页不显示源码入口。补齐三件元数据（repository/homepage/bugs），
  `check.mjs` 加元数据门防再丢。
- **自检工具两处修正**：`check.mjs` 的「源码无自造错误码」扫描只排除 `test.mjs`，
  把 `test-polish.mjs` 里的上游业务码/事件码夹具（success、safety_revoke）误判为自造错误码
  ⇒ 改为排除全部 `test*.mjs`；新增 `scripts/verify-release.mjs`（七项发布门：工作树干净 /
  HEAD==tag / 版本一致 / Release 非 draft / 远端 tag==HEAD / magpie 注册且 on / 装机版本==发布版本）。
  `.gitignore` 忽略本地备份与临时探针（`*.bak-*`、`_tmp*`）。

保留的取舍（审计查证后不改）：`parseActions` 对 `{"tool":"已知名"}` 无 args 仍判动作
（宁可错判为动作，宿主执行报错可恢复；加门槛会漏真动作）；URL 多目标闸门不拦 `&`/`|`
（`&` 是合法 query 字符，无法安全区分）；`cdpToken` 的 `o.token===t` 守卫保留
（每次登录都是全新隔离 profile，localStorage 不会陈旧；放宽反而可能绑错账号）。

穷举排除：audio 全链（WAF 双记账/成功清零/TimeoutError→504/用户取消→499/CDN 早退与错误页
取消流/头探测超时取消 reader/数组 task 与确认卡/post-FIN 守卫/CHUNK 通道去重）；
agui 计费状态机（preferBilling 单向/settled-only 入账/晚到 settled 吸收/updatedAt 归一）、
历史回放预算与代理对裁剪、工具结果尾部优先装配、reserveChars 不挤当前消息；
toolbridge remap 别名丢弃/parseActions name 门槛/capabilityDenial 收紧/工具轮不纠偏/
文本回答不重绑 thread；localactions 多目标闸门与查询串逗号；429 Retry-After 三路径；
checkin captcha→failed；insights num/clip 与畸形 data 形状；缓存重登全清与代际守卫。

测试 321 → 330（+9 永久回归锁）。check.mjs 全绿。

## 0.2.37 — 第二次全面自检（3×P1 / 4×P2 / 5×P3：登录挂死、纠偏误报、桥接截断、尾部优先、误归类）

三路并行审计（audio/errors、auth/data、bridge/actions）+ 主线复核，修 12 处真 bug，
全部带永久回归锁；另收口 0.2.36 遗留的桥接预算与 audio 两处口径缝隙。

- **P1 浏览器登录永久挂死**：`httpJson` 只挂 `res end`/`req error`，响应体中途被截断
  （有 headers、body 写一半后 RST/FIN）时 Node 两者都不发 ⇒ Promise 永不 settle，
  轮询循环卡死、5 分钟 deadline 失效、`finally cleanup()` 不执行（Temp profile 与
  浏览器进程泄漏，只能重启 magpie）。补 `res error`/`res close(!complete)`/硬超时
  三路 settle 守卫（与 0.2.17/0.2.19 cdpSend/cdpOpen 同款，第三处漏网）。
- **P1 能力否认误报丢答案+失忆**：旧正则把「没有找到这个文件」「还没上传到系统」等
  正常结果描述判成能力否认 ⇒ 换新 thread 重试、丢弃第一条正确回答，且把会话键绑到
  无历史的新 thread（后续 fresh=false 不再回放 ⇒ 整段失忆）。正则收紧为第一人称+
  能力/权限语义；工具结果轮一律不纠偏；文本回答不再重绑 thread（只有真产出动作才换）。
- **P1 工具桥 system 段保头截断**：客户端 system + 桥段整体 cap 12000，60 工具长清单下
  规则段与尾部工具行整段消失，note 却承诺「其余 N 个见 system_prompt 完整清单」
  （实测 23/60 工具两边都看不到）。`bridgeSystemSection` 加 maxChars 预算、规则块移到
  清单之前（截断只切清单尾部）；note marker 改口「该清单也可能被截断」。
- **P2 工具结果回合丢最新结果**：合并串整体保头截断，并行 3-5 工具时最新几条整段消失
  （模型以为工具没返回、反复重跑烧积分）。改为从最后一条往前装配、超预算的早期结果
  用一行「更早的 N 条工具结果因长度限制省略」标注。
- **P2 纠偏文本被截断吃掉**：纠偏追加在末尾后整体 cap，长用户消息下整段消失（重试变成
  同问题换 thread 再问一遍）。先按 `8000 - 纠偏长 - 2` 截原文再拼纠偏。
- **P2 daily「超过 500 条」失实文案**：翻页中断（超时/畸形页）与翻满页数混为一个
  truncated。拆成 `truncated`（翻满 maxPages 仍未到日界）与 `partial`（中途读不全），
  窗口文案分别为「今日超过 500 条…」/「今日流水未读全，数字偏小」。
- **P2 签到误归类 captcha**：bootstrap 成功但未观察到入账（标题改名/入账在第 100 条后）
  旧版回 captcha（契约义=要人解验证码、永不代解），用户对着不存在的验证码无从下手。
  改 `failed` + 「未观察到入账」如实说明。
- **P3 cdpToken 只认数字 accountId**：localStorage 字符串形态 `"5491001"` 被
  `Number.isSafeInteger` 拒 ⇒ 登录空转满 5 分钟。归一 Number 后再判（与 credential 同口径）。
- **P3 parseMb 成功码窄于 chat**：只读端点回 `code:"200"/"success"` 被整面误判失败。
  成功码白名单移入 constants 单一真源，chat 与 parseMb 共用（空信封仍不算成功）。
- **P3 remapActionArgs 别名残留**：`{file_path,path}` 同给时非法键 path 透传宿主
  （schema 校验失败或读错文件）。目标键已存在时丢弃别名键。
- **P3 parseActions 顶层 name 误判**：普通 JSON 回答 `{"name":"read","version":1}`
  被当空参数工具调用。name 须伴随 args/arguments 才认。
- **P3 打开 URL 多目标闸门缺失**：「打开 https://a.com,https://b.com」拼成假 URL。
  多 scheme/顿号/分号/逗号后接域名一律放弃走上游（查询串裸逗号不误伤）。
- **0.2.36 遗留收口**：桥接 note/身份块计入回放预算（`reserveChars`），历史不得挤掉
  当前用户消息；预算为 0 不回放。audio 成功清零 WAF 退避（与 chat 同口径，独立命中
  不再 30→60→120 翻倍）；audio 错误出口 redact token（轮询 200 业务信封回显凭据不再进日志/GUI）。

测试 305 → 321（+16 永久回归锁）。check.mjs 全绿。

## 0.2.36 — 上下文恢复（新上游会话回放历史，修复重启/空闲 30 分钟后失忆）

「还是不知道上下文」的根因不在前二十轮修的那些竞态里：本插件每轮只发**最后一条**消息，
上游靠 threadId 维持记忆；而 thread 缓存是**进程内存 + 30 分钟 TTL**。一旦未命中
（magpie 重启、会话空闲超 30 分钟、重登、LRU 淘汰），插件就新建上游会话且不带任何历史
⇒ 必然失忆。前二十轮只修了缓存竞态与 TTL 续期，从未处理 miss 路径。

- 新增 `historyTranscript()`：把此前的用户/助手正文压成一段记录（跳过 system、reminder、
  工具结果；超预算保留最近部分并标注「更早的记录已省略」；不切断代理对）。
- `openaiToAgui(..., { fresh })`：**仅**在新上游会话时把记录并进当前用户消息（上游只读
  最后一条），共享 8000 字符硬限；命中已有 thread 时不回放——2026-12-09 的防污染设计
  （旧任务被带进音乐对话）原样保留，也不产生额外扣费。
- 工具结果轮同样回放（含 lastUserIdx 处的原问题），新 thread 不至于只看到工具输出。
- 测试 301 → 305：fresh 回放 / 超预算 / 工具轮 / 进程重启四条回归锁。

## 0.2.35 — 第二十轮全面自检（跨路径漂移收口：createSession 第三处 parseMb / 轮询业务信封 / CHUNK 通道 / daily 坏时间）

第二十轮延续唯一还在产出真 bug 的方向——audio↔chat 跨路径漂移剩余缝隙，外加 agui 最复杂模块 fresh-eyes 与 daily-usage/credential 畸形矩阵。修 4 处真 bug（5 个修复点），其余穷举排除：

- **P1 createSession 漏 missingAccount（第三处 parseMb 调用点）**：src/agui.mjs createSession 只解构 `{doc,ok,expired,code}`，漏 missingAccount。createSession 是 chat（threadFor）与 audio 共用的第一处 AG-UI 调用；accountId 存在但错/陈旧时上层预检（`!creds.accountId` 只挡空值）放行、在此撞 401+「X-Account-Id 必须为正整数」。旧版落 `!ok||!id` 抛裸 Error 无 status/code/signIn，handleChat catch 吞成 **502 upstream_error**、handleAudioSpeech 同样 502，诱导 agent 当上游故障重试（作歌路径更是扣费动作）。修复：createSession 补 missingAccount 分流抛 `{status:400,code:CODES.missingAccount}`+中文重新导入指引（signIn kept），handleChat catch 透传该 400/code（audio catch 已泛化透传 e.status/e.code 无需改）。与十八/十九轮 post-FIN 守卫、数组确认卡、报价轮/轮询 missingAccount 同族。
- **P2 轮询 200 业务错误信封失实文案**：audio awaitGeneratedSong 在 200+`{code:050001,success:false,message}`（ok=false）时落 task=null ⇒ 502「generation-status 没返回任务对象」——文案失实（上游明明给了业务错误信封不是缺任务对象）且丢 code/message 无法诊断。修复：!ok 分支带上游 code+message（截 120）归 502，与 chat 非 SSE 分支（S1）/报价轮同口径。
- **P3 数组形 generation_task 挂死**：ok=true 但 task=[]（数组也是 typeof "object"）被当 pending 轮询到 deadline（默认 10min）误报 504「超过 N 分钟仍未完成」，白占作歌请求槽。修复：加 `Array.isArray(task)` 守卫立即 502（与十八轮数组确认卡/歌曲同口径）。
- **P4 chat CHUNK-only 流静默空答**：TEXT_MESSAGE_CHUNK 是 AG-UI 协议合法紧凑正文通道（前端 SDK transform 管线归一成 CONTENT 再 reduce），audio runChatTurn 自 0.2.0 已接受并按 messageId 锁通道去重；chat 翻译层（流式+非流式）此前只认 CONTENT，CHUNK-only 流静默翻成空正文的正常 stop（A1 类静默失效）。修复：两处补 CHUNK 接受+按 messageId 锁通道去重（异通道帧丢弃防双计、同通道续帧累加），与 audio 同口径。现网观测词汇恒为 CONTENT，此改动对真实流量是严格超集（CONTENT-only 行为不变）。
- **P5 daily-usage 坏 occurredTime 谎报完整**：items 中畸形 occurredTime（缺失/短/非日期形）的对象项被当「翻到旧记录」⇒ hitOlder=true 提前收口，漏计其后今日条还谎报 truncated=false，违背本模块「不假装知道完整数字」契约（十三轮 null 洞同族残余）。修复：非日期形（长度<10 或不匹配 `^\d{4}-\d{2}-\d{2}`）当空洞跳过，只有真日期形旧记录才是日界；有效旧日期仍收口无回归。

穷举排除：下载 WAF/HTML MIME 门（text/html WAF 页/JSON 错误信封/普通 HTML/空 body/403 兜底全 502、真 ID3/octet-stream 200、挂死流 504+取消上游、audioMime 5 签名正确）；agui 计费全矩阵（chargedPointsOf 非 CUSTOM/负/NaN/Inf/缺失→null、0/数字串 ok、updatedAt ISO→0；preferBilling pending→settled/晚到 pending 不回退/同态取新/乱序保旧/重复 settled 只记一次/上修 delta/下修终态真值/仅 pending 不入账；recordBilling 负/0/NaN/Inf 忽略）；parseAguiSSE 帧（多行 data/坏 JSON 跳过续帧/心跳空帧/[DONE]无空格/EOF 半帧/CRLF/裸 CR/跨 chunk UTF-8 与边界/心跳-only 空闲看门狗）；translateAguiStream 事件序（post-FIN RUN_ERROR 忽略/pre-FIN error 400/重复 FIN/晚到正文忽略/晚到 settled 吸收/截断 504/空流 504/RUN_STARTED·STATE·ACTIVITY·TOOL 忽略/REASONING+CONTENT）；daily-usage 畸形矩阵（isToday 时区日界/null 非对象洞跳过/pointDelta 缺 NaN null 跳过/GRANT 正分跳过空类型负分计 REFUND 跳过/5×100 截断/dailyUsageWindow NaN 非有限负双 0）；credential parseMb/verifyToken 全矩阵（200 成功变体/错误信封/失效码/账号文案 status 门/401 中英文账号变体/401 无文案 expired/401 失效码+账号文案 missing 优先/401 HTML/403/200 HTML/空/非 JSON/正则边界/EXPIRED_CODES 单一真源/verifyToken 各态/credsOf/mbHeaders）；loadModels 第四处 parseMb 也缺 missingAccount 但调用方 models 钩子 catch→fellBack 静态目录+fellBackWhy（无 Response status/code 契约）属设计内降级消息仍带 code 可诊断（排除）。

测试 293 → 301（+8 永久回归锁）。check.mjs 全绿。真机（0.2.34 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 5/5、流式 sanity finish=stop [DONE] charged_points=1 settled usage 26597、quota 自洽（127+10759=10886）+ actions 恰为 4 按钮。口径说明：createSession/轮询/数组 task/daily 坏时间四处对畸形序列的防御性对齐（作歌端点因扣费禁打、上游 items 恒带合法 occurredTime、现网 CHUNK 未观测，均未现网直接实测，但与已证同族路径同口径且扣费安全/不谎报）；CHUNK 是协议合法事件的严格超集对齐，对真实 CONTENT 流量零行为变化。残留设计取舍：CDN 以 content-type:audio/mpeg 回 HTML 字节时 ct 信任优先于 sniff 放行（需 CDN 主动误标，现网错误页均 text/html 或 application/json 全兜住，收紧有误拒 M4A 风险，未改）。二十轮后计费/SSE 帧/事件序/credential 四大矩阵穷举全绿，跨路径漂移缝隙已逐个补齐。

## 0.2.34 — 第十九轮全面自检（跨路径口径漂移：audio 漏 missingAccount 分流）

第十九轮定向审查跨路径实现漂移（chat vs audio 的 WAF/parseMb/429/RA/超时/取消/signIn/RUN_ERROR 口径）、四缓存生命周期对齐、错误出口对齐，外加 browser-login CDP 链与 scripts/CLI。修 1 处真 bug，其余 12 大项穷举排除：

- **P1 audio 漏 missingAccount 分流（跨路径漂移）**：audio 报价轮与轮询只解构 `{doc,ok,expired,code}`，漏 `missingAccount`。同一上游响应（401+「X-Account-Id 必须为正整数」），chat 报 **400 invalid_request+「浏览器登录重新导入」指引**，audio 报价轮报 **401 upstream_error 无指引**、轮询报 **502「没返回任务对象」**——诱导 agent 当上游故障重试扣费请求。与第十八轮「audio 漏 chat post-FIN 守卫」同族。修复：两处补 missingAccount 分流，抛 `{status:400,code:CODES.missingAccount}`+中文重新导入指引，signIn 保持 kept（不标 expired 让用户反复重登）。

穷举排除：WAF 双记/漏记（audio 经 loader.fetch 命中 WAF 单记冷却≈30000ms，`wafCooldownRemaining()||noteWafHit()` 出口已记则只读）；429 Retry-After 三路径（audio chat-turn ra=12→12/120→60/-5/0/abc/HTTP-date/缺失→5，poll 缺省→60，chat 缺省→60，均合法退避值；chat 数字串只走数字分支不被 Date.parse 误解析，audio 不用 Date.parse；cap chat60/audio60 一致）；TimeoutError/AbortError（audio TimeoutError→504、用户取消→499，与 chat fromNetworkError 同口径）；signIn expired（audio 200+090001→401 session_expired+signIn expired 与 chat 一致）；RUN_ERROR 分类（同一 safety_revoke 事件 chat json/chat stream/audio 三口径均 400 audit_blocked，codeOfRunError 参数一致）；retryAfter cap（chat min60/audio 出口 min60 一致）；四缓存生命周期（thread LRU500 命中续期重排淘汰队头、串话 accA/sX vs accB/sX 隔离、forgetAccount 四缓存全清且他账号保留+authEpoch bump、pending 守卫+代际守卫 3 increment 点齐全）；错误出口（未知 code→502、status 优先 499、signIn header kept、errorFrame 未知→504、redact≥8 遮蔽<8 跳过、codeOfRunError 全矩阵、429 出口必带 retry-after）；browser-login CDP 链（本地挂死 HTTP 服务器 TCP 通 WS 不升级 cdpOpen 808ms rejected 不永久挂起、settle 守卫、cleanup taskkill /T、进程秒退检测）；scripts CLI 异常路径（version check/bump 非法 kind/未知命令/notes 抽正文、contract-diff 无 exe rc=2 干净报错）；manifest/CI 一致性（icon PNG dataURL、显示名三处一致、providers 字段、CI node24 跑 test+check+version check、release tag 版本一致校验）。

测试 291 → 293（+2 永久回归锁）。check.mjs 全绿。真机（0.2.33 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 6/6（复合 & 闸门、你好纯问候不路由走上游）、流式 sanity finish=stop [DONE] charged_points=2 settled usage 26422、quota 自洽（125+10761=10886）+ actions 恰为 4 按钮。口径说明：audio missingAccount 修复对「本地 accountId 非空但上游不认」场景的防御性对齐（作歌端点因扣费禁打未现网直接实测，但与 chat 路径已证的 missingAccount 分流同口径，且无论如何扣费安全——401/502 误分类→400 只消除误报故障重试不漏判真失败）。另记录宿主侧观察：`magpie quota musicbuddy --json` 冷态首调偶发返回宿主通用 balance 空卡片（kind=balance error="not configured · no balance endpoint known for it" windows=[]），二次调用即恢复 subscription 完整数据——文案归属 magpie 宿主 CLI（D:\magpie\magpie.com，非插件源码/DSH checkout），全量 quota 与网关端点始终稳定，插件 usage hook 本身正确，属宿主 CLI 单 provider 查询缓存/路由行为非插件回归。十九轮后代码高度收敛，残余风险集中在 audio 与 chat 的口径对齐缝隙。

## 0.2.33 — 第十八轮全面自检（作歌扣费门：晚到 RUN_ERROR 翻转已扣费轮 / 数组形确认卡误提交）

第十八轮把剩余协议层做畸形输入全矩阵（audio 完整生命周期全 mock、errors 词表、parseAguiSSE 事件、waf 检测冷却、flattenContent 多模态降级），修 2 处真 bug（均在作歌扣费门），其余 40 项查证排除：

- **P1 audio runChatTurn 缺 post-FIN 守卫**：晚到 `RUN_ERROR`（在 `RUN_FINISHED` 之后）把**已成功的 submit 轮**（task_id 已收＝已扣费）翻转成失败——实测 submit→429 rate_limited、pollHits=0（钱已扣却报失败，宿主按失败重试→同一首双扣）；offer 轮已收确认卡→502。chat 翻译层第十/十一轮（F31）已有此守卫，audio 漏了。修复：CUSTOM 先处理+continue（晚到 task_id/卡仍吸收），再加 `if (collected.finished) continue`，与 translateAguiStream 同口径。真失败在 FIN 之前仍正常抛，后 FIN 的错帧忽略只消除误报失败重试，不会漏判真失败。
- **P2 confirmationFromRender 放行数组**：`typeof pending !== "object"` 不挡数组（`typeof []==="object"`），畸形数组形 pending_confirmation 被合成一张空 values 确认卡并提交扣费——实测返回 `{renderId:'fb',values:{}}`。兄弟函数 generationOutcome 明确剔数组，此处漏。修复：加 `|| Array.isArray(pending)`。

穷举排除：audio（submittableValues 畸形/原型键边界 JSON.stringify 丢函数 wire 不含/报价透传非数字不解析上游权威/确认门零重试 tool POST 恰 1 次/追问 3 轮+120 截断/5 完成态+6 失败态+歌曲级失败优先+占位剔除/固定 5s 无退避/终态先于 deadline/轮询 429 -5→1 0/abc/缺失→60 99999→封顶/chat-turn 429 12→12 120→60 缺失→5 均合法带头/下载空 body 502 直连失败兜底 wav 透传未知字节 audio CT 默认 mpeg JSON 错误页 502+取消上游/词表门数字 code 与 UND_ERR_* 不进信封/peekAudioStream 多 chunk 头拼装短流 cancel 传播）；errors（STATUS_OF 11 码精确映射、CODES 完整、errorFrame 形状 status 优先未知→504、redact 多秘钥≥8 遮蔽<8 跳过、codeOfStatus/codeOfRunError/fromNetworkError 全矩阵；401+失效码+账号文案合成组合 missingAccount 优先真实协议互斥不可达）；SSE（RUN_ERROR rate_limited/timeout/safety_revoke/internal 各型、drain vs idle 竞速 CUSTOM 续 idle 不续 drain、post-FIN drain 超时按成功收口、畸形 SSE 多行 data 拼接坏 JSON/心跳/注释/空帧跳过 [DONE] 无空格 EOF 半帧冲掉 data:null/42 不崩、TOOL_CALL/STATE/ACTIVITY 忽略正文照流、重复 FIN 单 finish 单[DONE]）；waf（特征串大小写不敏感空/null/数字→false 普通 JSON→false、冷却 30/60/120/240/300 封顶边界 until→0 until-1→1 clearWaf 重置）；flattenContent（audio 段全丢弃不泄 base64、混合多模态降级占位、null/空/非数组/嵌套/超长正确、audio-only→非空占位线 8）。

测试 285 → 291（+6 永久回归锁）。check.mjs 全绿。真机（0.2.32 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 7+2 例（复合管道闸门、browser_exec 无 url 按 schema 跳过回落 pwsh）、流式 sanity finish=stop [DONE] charged_points=2 settled usage 26508、quota 自洽（110+10776=10886）+ actions 恰为 4 按钮。口径说明：2 处修复是对畸形序列的防御性对齐（post-FIN RUN_ERROR 与数组 pending 现网未直接实测作歌端点因扣费禁打），但与 chat 路径 F31 已证 post-FIN 计费帧真实存在的防御同口径，且无论如何扣费安全。十八轮后 chat 翻译层已高度收敛，残余风险集中在 audio 与 chat 的口径对齐缝隙。

## 0.2.32 — 第十七轮全面自检（parseActions 未配平跨度 break 丢动作）

第十七轮重审第一轮覆盖、后续未再穷举的复杂面（normalizeClientTools 全矩阵、bridgeUserNote 预算+parseActions 失败跨度重扫、localPersonaAnswer 问候变体、chat.headers sessionID 注入边界、auth.options/methods 声明矩阵 + 数值溢出 sweep），修 1 处真 bug，176 项穷举排除：

- **P2 parseActions 未配平跨度 break 丢动作**：`if (end < 0) break` 把未配平 span 之后所有完整动作一起丢掉——外壳缺闭括号 `{"result":<动作>`、正文游离花括号 `{ 开头的 JSON：<动作>` 均丢动作（第四轮外壳重扫哲学漏了未配平分支）。修复：未配平也从 start+1 重扫（与坏 JSON 外壳重扫同哲学），work 预算耗尽才收口；病态输入（5000 未配平 span/10 万游离 {/3000 层嵌套）均 <2s 有界。对配平输入是严格超集（285 测试零副作用）。

穷举排除：normalizeClientTools（60 截断保序、媒体后缀 exact/__/。三形态钉住置顶非边界不误钉、CORE 7 工具钉住 threads_read/read_file 不误钉、分组序媒体→核心→其余、同名/trim/跨形状去重首个胜出、缺 name/空/null/纯空白跳过不崩、parameters 8 种畸形 props=[] 不崩、desc 10k→80+空白折叠、空/null/非数组→[]、function 包裹优先 function:null 回落平铺，24 检查）；tool_choice 恒不转发（0.2.9 有意设计上游忽略客户端 tools）；8 参数键上限（0.2.15 有意预算取舍）；bridgeUserNote 预算（60 长名工具 note≤4000 截尾标记精确用户原文预算>3500）；bridgeOn 开关（false 路由失效无桥注入走上游、无 tools bridgeOn false）；localPersonaAnswer 问候（15 变体+大小写+标点+空白全命中、24 字符边界 24 拦 25 放、音乐域/长消息放行、多轮问候不拦身份任何轮拦、reminder 过滤、优先级你好+tools 本地答零上游，34 检查；早/早安/你好呀未列入 GREETING_RE 走上游宁可漏判）；chat.headers sessionID（注入/错 provider 不注入/info.id 回落、空/null/0 提前返回陷阱 #105、500→128 截断、数字→String、option off 不注入、既有 headers 保留、loader 大小写不敏感、多账号同 session 键隔离、无头首条 user 哈希兜底，20 检查；CRLF 病态值来源宿主内部 UUID 非用户可控）；auth 声明（options 2 项布尔线 10、methods oauth 浏览器+粘贴、import/importFrom 齐全、expires=0 线 5、successOf type 值覆盖键序无关）；recordBilling 溢出（1e5 轮×300=3e7 精确、2^53 边界内精确、300 分/轮需~3e13 轮≈95 万年才触 2^53 理论溢出不成立、total 普通+=无 int32 截断、NaN/Infinity/0/负守卫不入账、sessions 500 上限）；hash int32/slice(-8)（conversationKey 与 BigInt 参考 30 随机串全一致 h*31+c≤6.6e10<2^53 无精度损失、碰撞概率活跃 500 thread 内~3e-5 有意取舍、短 token/空边界、尾 8 碰撞重登 forgetAccount 按 acc|* 全清残留≤60s TTL）。

测试 283 → 285（+2）。check.mjs 全绿。真机（0.2.31 装机，付费 1 次流式）：smoke exit 0、routeLocalAction+问候 5/5（你好本地问候零上游）、流式 sanity finish=stop [DONE] charged_points=1 billing_status=settled usage 26346、quota 自洽（108+10778=10886）+ actions 恰为 4 按钮。口径说明：修复对配平输入严格超集零副作用，未配平触发频率取决于上游模型实际输出分布（全 mock 实证）。十七轮后代码高度收敛——178 项穷举仅 1 真 bug，且是第四轮已修机制的未配平分支遗漏非新面。

## 0.2.31 — 第十六轮全面自检（insights num 强制转换残余 / messagesDigest 非对象编造 / planOf 空串回退失效）

第十六轮扫剩余 least-audited 面（insights 五解析函数畸形输入全矩阵、planOf/credsOf 显示 helper、audioModelEntry 完整构造、toolbridge 响应构造器全变体），修 3 处真 bug（全属「编造数据/回退失效」类，含十三轮 num(null) 同类残余），约 13 类面穷举排除：

- **P2 insights num() 强制转换残余**：Number(false)=0 / Number([])=0 / Number(" ")=0 把「上游没给数值」编造成计数——invitedCount=false/[]/" " 显「邀请 0/10」、availableCount=[]/false/" " 显「本月可用热点 0 个」、rewards=true 显「未读：rewards true」。修复：num 只认有限 number 与非空白数字串（Number 有限），布尔/数组/对象/空白串一律 null；真 0、"5"、" 5 " 不误伤。
- **P2 messagesDigest data 非对象编造**：data 为字符串/数组时 Object.entries 拆成索引键编造未读类目——data="123" 显「未读：0 1，1 2，2 3」、data=[5] 显「未读：0 5」。修复：data 加普通对象守卫（typeof==="object" && !Array.isArray），非对象当空→「没有未读消息」。
- **P3 planOf 空串 vipName 回退失效**：?? 不跳空串，vipName="" 挡住 currentPlanName 且卡片 plan 显示空——{vipName:"",currentPlanName:"专业版"} 显 plan=""、{vipName:" ",isVip:true} 显 plan=" "。修复：pick(v)=typeof string && trim!==""?v:null，pick(vipName) ?? pick(currentPlanName) ?? (isVip?"会员":"免费版")。

穷举排除：referralProgress（null/缺字段/abc/NaN/{}/data null/串/数组/错误信封/非 JSON 全→null，真 0 与"5"保留，负值/limit=-1 透传上游真值，inviteCode 对象不进 display）；hotspotTopics（events null/含 null 空洞/非数组/裸数组、count null/真 0/裸数字、templates 非数组/含 null、title 超长 clip60/对象/数字、全失败均不崩，原始数据兜底 clip300）；worksOverview（纯 JSON.stringify clip400 全降级）；toolPrices（null 空洞/串/数字元素→?：? 诚实占位、price 真 0/null/空串/负、缺字段、data {}/null/串/tools 非数组、错误信封、20 条封顶）；base64/敏感泄漏（兜底 dump 同一登录用户自己的上游业务数据 clip 截断，token 在请求头不在响应 data）；credsOf 三级回退+顶层兼容+空串 accountId（25 例）；successOf type 最后写/expires=0；audioModelEntry 全矩阵（output.text=false 踢出 chat、五模态双路径显式布尔、modalities input[text]/output[audio]、rate 缺/0/-1/NaN/null→1 且"2"→2、tool_call=false+capabilities.toolcall=false 线 11、limit.context、api 形状与 modelEntry 一致、String(id) 防御）；toolbridge 响应构造器（toolCallJson/SseResponse 单/多动作/args 缺 null→{}/usage 透传/SSE data: 前缀+[DONE]+finish=tool_calls/id 生成、contentSseResponse content null 空→占位帧/超长切片/usage 独立 choices:[] 帧/首帧 role/末帧 finish=stop、parseActions 空/null/纯文本/未知 tool/缺 tool→[]/args 数组串 null→{}/arguments 回退/多动作去重围栏/tool 数字丢弃/超长病态嵌套 workCap 有界）。

测试 280 → 283（+3）。check.mjs 全绿。真机（0.2.30 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 9/9、流式 sanity finish=stop [DONE] charged_points=1 billing_status=settled usage 26533、quota 自洽（106+10780=10886）+ actions 恰为 4 按钮。口径说明：3 处修复是对畸形形状的防御（布尔/数组/空白计数、空 vipName 现网未观测），与历轮「不编/读不到回退」哲学一致，非针对已观测现网故障。

## 0.2.30 — 卡片按钮 4 上限取舍（领邀请奖励提进前 4，去掉死按钮）

第十五轮查证的宿主侧 4 按钮上限缺口（宿主 actionsOf 硬截断前 4，契约 snapshot:6228 `if(out.length>=4)break` + skill contract.md「最多前 4 个」双源），按用户 2026-12-11 定夺收口：

- **usage 卡片按钮只声明恰好 4 个**：旧版声明 7 个（points/invite/hotspot/works/messages/prices/referral-claim），宿主只留前 4，messages/prices/referral-claim 永不可达——其中 referral-claim 是唯一能直接领积分的写动作却点不到，0.2.0 CHANGELOG 宣称的 5 新按钮实际只 2 个生效。现重排为 **points（查消费明细）/ hotspot（热点选题）/ works（作品数据）/ referral-claim（领邀请奖励）**：保留唯一领积分写动作 + 创作核心热点/作品 + 消费透明，去掉只开 URL 的 invite 与纯信息的 messages/prices。不再声明会被宿主静默丢弃的死按钮。
- action() 仍保留全量 handler（invite/messages/prices）作防御覆盖，仅声明面收敛到 4；宿主只执行本次 usage 声明过的 id，未声明的 handler 不可达但无害。
- 修正 0.2.0 以来的按钮过度宣称：卡片实际生效按钮以本次声明的 4 个为准。

测试 279 → 280（+1：code16 钉死 4 按钮声明顺序 + referral-claim 可达 + invite/messages/prices 不再声明）。check.mjs 全绿。

## 0.2.29 — 第十五轮全面自检（空目录未标记回退顶掉好目录 / 集成接缝与卫生 sweep）

第十五轮扫剩余集成接缝（action 包装器、threadFor conversationKey 哈希、loadModels fellBack/refresh 旁路、handleChat 钩子时序并发）+ 代码卫生 sweep，修 1 处真 bug，查证 1 处宿主侧集成缺口（留 UX 决策），其余穷举排除：

- **P2 空目录未标记回退**：loadModels 返回 `ok:true models:[]`（或全条目被跳过：未知类目/原型名 id）时，旧版 `Object.keys(models).length ? models : snapshotModels()` 返回新造静态表、无 fellBack 标记、按成功 TTL 缓存 60s，顶掉宿主上一份好目录且不自恢复（对照：throw 失败路径正确交回 given.models+标记）。修复：空目录与 catch 失败路径同口径——`given?.models ?? snapshotModels()` + fellBack/fellBackWhy 标记 + failed:true 短 TTL + pending 写回守卫；非空动态目录原样返回不变。修前空目录 out===given.models?false/fellBack undefined → 修后 true/true。
- **宿主侧集成缺口（留 UX 决策，未擅改）**：usage 声明 7 按钮，宿主 actionsOf `if(out.length>=4)break` 只留前 4（points/invite/hotspot/works），messages/prices/referral-claim 永不可达（GUI 卡片+CLI actionOf 同门禁，契约 snapshot:6228/6248 + skill contract.md:140「最多前 4 个」双源）。0.2.0 CHANGELOG 宣称的 5 新按钮实际只 2 个生效。保留哪 4 个/是否合并属 UX 取舍，待用户定夺。

穷举排除：action 原型链 id（宿主先校验 id∈本次声明集才调 action，ACTION_ID 正则排除大写 toString/constructor，__proto__ 未声明宿主先 throw，信任边界=宿主非上游，与十三轮上游原型名 id 不同）；未知 action→「未知按钮」、claim 仅手点 2 POST 无 bind/无自动轮询/signal 透传/WAF 冷却闸门、并发各调用独立无共享态；threadFor reminder-first 兜底键（宿主 reminder 恒追加末尾首条 user 恒真实原话不可达，陷阱 #105）、空消息每次新建文档化退化、同首条撞 thread 有意取舍、h*31 int32 无浮点损（max~6.6e10<2^53）；handleChat 九钩子并发（getAuth 恢复→threadFor 登记间全同步 routeLocalAction/localPersonaAnswer 均 sync 无 await 交错点、epoch+pending 双守卫覆盖第七轮实证竞态、up2 非 2xx 体 cancel）、empty-stable 纠偏死写（有界死写 LRU500+TTL30min 淘汰无串话无泄漏）；卫生 sweep（src/index 零 TODO/FIXME/HACK/XXX/debugger，console.log 仅 scripts/ CLI 正常输出，P_RUN_STREAM/MAX_UPSTREAM_TOOLS 导入为事实记录保留）。

测试 278 → 279（+1）。check.mjs 全绿。真机（0.2.28 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 5/5、流式 sanity finish=stop [DONE] charged_points=1 billing_status=settled usage 26418、quota 自洽（101+10785=10886）。

## 0.2.28 — 第十四轮全面自检（重登模型缓存旧键泄漏 / audioModelEntry 非字符串 id 崩目录）

第十四轮扫剩余共享 helper 与构造器（mbFetch/mbHeaders 头注入、familyOf/categoryTag/modelEntry/audioModelEntry 构造矩阵、flattenContent 全变体、错误映射函数、auth 生命周期），修 2 处真 bug，约 50 项穷举排除：

- **P2 重登模型缓存旧键泄漏**：forgetAccount 只删新 token 键（acc|newLast8），旧 token 键永久残留——modelCache 无上限/无淘汰、旧键无人再读，随重登次数累积（内存泄漏），「重登缓存失效」对模型目录只做半。修复：按账号前缀全清 modelCache（与 threadCache 同款），在途 pending 写回守卫自然失效不写回陈旧目录；删无用 token 参数，persist/import 两调用点同步。修前 oldKeyStillThere:true → 修后 false；他账号不误删、epoch+1。
- **P3 audioModelEntry 非字符串 id 崩目录**：id.startsWith 对数字 id 抛 TypeError → loadModels 一条畸形 music 条目崩整份动态目录（打成静态兜底）。与十三轮原型名 guard 同类残余。修复：String(id ?? "").startsWith（与 modelEntry/familyOf 同口径 String 防御）。现网目录 id 恒字符串 slug，属防御性硬化，红绿留证。

穷举排除：mbFetch/mbHeaders（头注入齐全、缺 token 无鉴权头族、缺 accountId 无 X-Account-Id、数字 accountId→String、extra=null 安全、mbFetch 显式>__mbFetchImpl>fetch 动态求值；extra 异大小写双键唯一生产调用点同大小写不可达、token 含换行 verifyToken catch 不落库）；构造矩阵（五模态显式布尔、双路径 toolcall text true/audio false、limit.context 非 context、costMultiplier→rate 防御串/负/0/NaN、audio rate 回落 1、familyOf 精确 7+前缀剥 tokenhub+推不出不编、categoryTag 多类目去重/空/未知、static 10 条；familyOf/categoryTag 原型名继承读生产不可达——loadModels guard+类目过滤）；flattenContent（字符串/null/undefined/空数组/对象/数字/布尔、多段拼接、image/file 全 6 别名降级占位 base64 零上送、线 8 非空保证[空消息]兜底、system 同口径；audio 段静默丢弃 input.audio=false 闸门在前不可达）；错误映射（codeOfRunError/codeOfStatus/fromNetworkError 全输入域不炸、STATUS_OF 12 码全覆盖、signIn 透传、redact 边界、EXPIRED_CODES 单一真源；codeOfStatus 串输入生产调用点恒数字域外）；auth 生命周期（expires=0、credsOf 三级回退+顶层兼容、import 复合前缀端到端、refresh epoch+1 清 thread、三增量点 persist/import/refresh、多账号同 sessionID 不串 thread、缺 token 401 expired/缺 accountId 400 kept、纠偏在途重登 freshThread 不落缓存、usage 顶层 balance 串/窗口数字/钱包无 used/limit）。

测试 276 → 278（+2）。check.mjs 全绿。真机（0.2.27 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 5/5、流式 sanity finish=stop [DONE] charged_points=2 billing_status=settled usage 26553、quota 自洽（98+10788=10886）。

## 0.2.27 — 第十三轮全面自检（chat 429 丢 Retry-After / 翻页畸形分值与空洞 / 目录原型名 id 崩溃 / insights null 变 0）

第十三轮扫剩余薄面（模型目录解析、insights claim 并发幂等、daily-usage 翻页聚合、usage-cache inflight 竞态、errors 词表/retry-after），修 4 处真缺陷：

- **P2 chat 429 丢 Retry-After**：chat 429 分支对非数字 Retry-After（HTTP-date/缺失/0/负/abc）一律丢头（retry-after=null），违反插件自身「429 必带 Retry-After」（契约 A3/N5，作歌路径已保证回退 60）→ 宿主指数重试放大限流。修复：数字秒透传封顶 60；非数字才试 HTTP-date 按瞬时换算（clamp [1,60]）；缺失/0/负/非法回退 60；数字串不走 Date.parse（V8 宽松解析会把 "0"/"-3" 当过去日期得 1）。修前 date/0/-3/abc/缺失全 null → 修后 12→12、120→60、date→瞬时、其余→60。
- **P2 daily-usage 翻页畸形分值与空洞**：① null/非对象空洞被当日界停（[今,null,今,今] 只数到首条且 truncated=false 谎报完整）；② pointDelta:"abc" 把合计染成 NaN，窗口侧 ||0 静默显示「0/100 剩余100%」，null/缺失分值被计成 0 分扣分条；③ items 非数组畸形页首页编造「今日0完整」、后续页谎报完整。修复：空洞跳过不当日界；null/非有限分值跳过；畸形页首页=null、后续页 truncated=true。修前 spent:2/count:1/truncated:false、spent:NaN→used:0 → 修后 spent:9/count:3、spent:5/count:2/used:4.76、truncated:true。
- **P3 目录原型名 id 崩溃**：畸形 id 与 Object.prototype 同名（__proto__/constructor/toString）→ seenCategory[m.id].includes is not a function TypeError，整份目录解析崩溃（钩子 catch fellBack 兜底Contained，但违反解析器「跳过畸形条目」设计）。修复：整条跳过。现网固定 slug 目录触不到，属防御性硬化，红绿留证。
- **P3 insights num(null) 变 0**：num(null) 经 Number(null)=0 变 0，invitedCount:null 显示「邀请 0/5」而非隐藏窗口、availableCount:null 报「可用热点 0」（null=上游没给值应隐藏，真 0 仍显示）。修复：null 保持 null（隐藏）。

穷举排除：目录解析（15→10 唯一 id、双类目合并、metrics 非数组不崩、缺 label 回退 id、costMultiplier 防御、未知 category 滤除、空数组静态兜底、090001 signIn expired、401 缺账号 ID 不误杀、music+text 同 id chat 胜）；claim 并发幂等（插件无本地锁/账本，服务端裁决，两路如实转述，claim 只打两 claim 端点绝不 bind，WAF 冷却零上游）；翻页聚合（空页/单页/多页/末页/5 页封顶 truncated/跨日即停/GRANT 不计/首页失败 null/后续页失败保留已数/死循环防护）；usage-cache inflight（并发单飞、TTL 过期与在途交错、重登清缓存写回守卫、失败快速重试）；errors（CODES 12 码→STATUS_OF 无缺、显式 status 优先、signIn 分流、redact 边界、errorFrame type 恒 upstream_error 但 status 携带 429/499 宿主按 status 消费）。

测试 263 → 276（+13）。check.mjs 全绿。真机（0.2.26 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 7/7、流式 sanity finish=stop [DONE] charged_points=2 billing_status=settled usage 26362、quota 自洽（94+10792=10886）。

## 0.2.26 — 第十二轮全面自检（计费 updatedAt NaN 毒化比较 + 内部机制穷举）

第十二轮扫最后几块尚未穷举的内部机制（fetchWithRetry 重试边界、recordBilling 账本、audio 轮询边角、threadCache LRU/TTL 并发、openaiToAgui 完整映射），101 项边界穷举，修 1 项真 bug，100 项排除：

- **P3 计费 updatedAt NaN 毒化同态比较**：chargedPointsOf 的 `Number(v.updatedAt)` 对非数值（如 ISO 日期串）变 NaN，而 `NaN >= x` 恒 false ⇒ preferBilling 同态比较被首帧永久冻结，之后更新的 settled 真值一律被丢弃（账本记旧值、usage 显示旧值）。mock 实证 settled6(updatedAt=ISO 串)→settled3(数值更新) 修前实得 6/账本+6 → 修后 3/+3。修复：updatedAt 非有限一律归一 0（最旧），让后续任何正常帧覆盖它；数值输入行为零变化；跨态 pending→settled 升级本就不受 updatedAt 影响。口径说明：抓包从未见非数值 updatedAt，此修是补全已有 Number() 防御的不完整（防御产生 NaN 毒化），属逻辑缺陷修复非已观测故障。

穷举排除（给证据）：fetchWithRetry 31 项（生产 3 调用点全 retries=0 POST 扣费零重试、429/5xx 重试 4xx/WAF 绝不重试、次数上限、Retry-After 秒/HTTP-date/非法/0/负全解析封顶 10s、退避期取消不再重发、重试前 cancel 旧 body、SSE/音频不 clone peek）；recordBilling 20 项（拒 0/负/NaN/Infinity、session 键控、globalThis 跨实例、LRU 500 重排、settled-only/升级增量/晚到 pending 不回退/重复 settled 单次）；audio 轮询 24 项（固定间隔无退避、429 数字 RA 透传封顶 60/HTTP-date 回退 60、轮询中 WAF 单次记账、终态判定优先 deadline、取消 499、outcome 矩阵）；threadCache 8 项（LRU 命中重排、TTL 续期、pending 被 LRU 淘汰→写回守卫放弃缓存请求仍成功下轮重建、重登交错不写回旧 token、并发同 key 去重）；openaiToAgui 18 项（末条真实 user、四类 reminder 跳过、工具回合合并不重发 Q、image/file 六变体占位降级 base64 零上送、system flatten+4000 截断、model_id 三级优先）。账本归属查证：插件账本纯内部 globalThis 内存不写盘不写宿主 usage.jsonl，billingSnapshot 仅供测试/对账。

真机观察（host 侧，非插件 bug）：网关 magpie.exe（Go）对**非流式** usage 走类型化结构归一，丢弃插件扩展字段 charged_points/billing_status/estimated（二进制含 CompletionTokensDetails 类型、无这些字符串）；流式 SSE 透传保留（第十/十一轮流式探针实证）。settled 真值由消费明细证实（DEDUCTION pointDelta=-1）。上游 consumptions 逐行 balanceAfter 与 /api/points/current 口径不一致但聚合恒等式成立（上游账本快照怪癖，仅记录）。

测试 258 → 263（+5）。check.mjs 全绿。真机（0.2.25 装机，付费 1 次非流式）：smoke exit 0、routeLocalAction 16/16、sanity finish=stop usage 26342、quota 自洽（90+10796=10886）+ 独立 GET 复核排除缓存陈旧。

## 0.2.25 — 第十一轮全面自检（pending 冻结价误入账 / 终态后无限 drain / verifyToken 错误信封误通过 / missingAccount 正则越界）

第十一轮聚焦第十轮流式改动引入的新接缝 + 最后薄面（credential 鲁棒性、browser-login 忠实 CDP mock、constants 漂移），修 4 项有 mock 实证的真 bug：

- **P2 pending 冻结价误入真实账本**：终态后上游 stall（只到 pending 未到 settled）时 settleBilling 把 pending 冻结估价（300）当真实扣分记账，与第十轮「别把冻结当真实扣分」意图冲突。改为 **settled-only 入账，流式/非流式两路径统一**（billing.status==='settled' 才 recordBilling；只有 pending 时 usage 帧照实显示 charged_points/billing_status=pending 供对账，但账本增量 0）。settled 真值与 pending→settled 升级增量记账不变。
- **P2 终态后无限 CUSTOM drain 挂死**：第十轮终态后继续 drain，CUSTOM 计费/context 帧续 idle 看门狗，若上游发 FIN 后持续发 CUSTOM 永不关流则无限挂起（chat 流原无本地总时长上限，仅靠宿主 fetch 180s signal，宿主吞 signal 时无兜底）。新增**流式固定终态 drain 窗口**：首个 RUN_FINISHED 起固定 45s（SSE_BODY_IDLE_MS，不被 CUSTOM/重复 FIN 续期），与 idle 看门狗取先到，到点按成功收口（保留晚到 settled 正常 ms 级到达，封死无限 drain）。非流式不启用（维持原 idle+fetch 总超时）。
- **P2 verifyToken 错误信封带 data 误通过**：`!p.ok && !p.doc?.data` 让「HTTP 200 错误信封但带 data 字段」误判 ok:true。删掉用 data 绕过业务失败的条件，按 bizCode/success 判成功（200/403/500 下 code:090013+data 全返回失败）。
- **P3 missingAccount 正则越界**：`account.?id` 命中 "account identity invalid"（"account id" 前缀），把账号真 401 误归请求头错误（用户反复查头而非重登）。加英文单词边界排除 identity/subaccount/zid，保留 X-Account-Id/账号 ID/account id 精确提示。

第十轮 post-FIN drain 其余接缝查证排除：FIN 后用户 AbortError 按成功收口（旧 FIN即收口语义延续）、settleBilling 双记 recorded 守卫有效、FIN 后 RUN_ERROR/晚正文忽略符合设计。browser-login 忠实 CDP mock（本地 HTTP+WS 握手/掩码帧服务器+VM 执行源码原始 Runtime.evaluate 表达式）6 组多账号/备用 key/错配 token/坏 JSON/负 account/空存储全绿、browserTokenLogin 全链 cleanup 确认（生产路径是 page WS 直连，无 Target.createTarget/attachToTarget）；CLIENT_VERSION 与存档前端 bundle 一致（20261204T111152301Z）、10 条模型五模态布尔/tool_call 双路径/limit.context 一致。usage estimated:true 恒置（completion_tokens 估算标注，与 billing_status 不矛盾）排除。

测试 246 → 258（+12）。check.mjs 全绿。真机（0.2.24 装机，付费 1 次流式）：smoke exit 0、routeLocalAction 6/6、流式 sanity finish=stop [DONE] charged_points=1 billing_status=settled usage 26372、quota 自洽（87+10799=10886）。

## 0.2.24 — 第十轮全面自检（流式终态后晚到 settled 漏记 —— 第九轮「零风险」的漏网边界）

第十轮硬复验第九轮修复（用户点到「零风险收敛」留观项）：preferBilling 取舍矩阵 24 组穷举全合前端 tTe、COMPLETE_TASK_STATES 同源、isReminderMessage index/agui 同引用同语义——这三处确为零风险，但发现**第九轮漏网边界在「读取窗口」而非「取舍逻辑」**，已修：

- **P2 流式终态后晚到 settled 漏记**：流式见 RUN_FINISHED 即 break 关窗，**终态帧之后**才结算下发的 settled 进不了窗口，preferBilling 再正确也取不到 ⇒ 把 pending 估价（冻结分 300）当真实扣分记账、usage 报 pending；非流式 drain 到流尽取 settled 6，两路径对同一输入分歧。mock 实证 `[pending300, FIN, settled6]` 流式修前 charged_points=300/pending/账本+300 → 修后 6/settled/+6（非流式恒 6）。依据 F31「billing 不绑 RUN_FINISHED，解析器要持续监听」+ 前端 Mz reducer 在 switch(type) 前预处理 billing、tTe 把 settled 合并进已结束 run。修复：CUSTOM 计费/上下文帧前置并 continue（终态后仍吸收），RUN_FINISHED 去 break 改置 finished=true 继续 drain，收口移到流尽后统一 settleBilling+finishFrame（与非流式同口径）；正文增量仍逐帧实时流式送达（TTFT 不回退）；catch 加「已成功轮 drain 期读流失败/取消」守卫不翻成错误。
  - 口径说明：现网抓包（0.2.18 流式 59 帧）settled 在 FIN **之前**，本修复是对协议允许、前端已处理、F31 明文要求的帧序做硬化（mock 实证两路径分歧），非现网已观测故障。

其余逐项穷举复验排除（给证据）：preferBilling 矩阵 24/24、终态四路径都经 preferBilling 无绕过直写、双 FIN 不双记、COMPLETE_TASK_STATES 与前端 Cfe 五态逐字一致、失败优先序穷举、isReminderMessage 19/19 同语义、insights 四类×9 畸形 70 检查零崩溃、waf 冷却数学（30/60/120/240/300 封顶、hits=2000 不溢出、until==now 到期）、handleChat 接缝 10/10。留观（不可达/fail-safe）：conversationKey 首条 reminder 分叉（宿主 reminder 恒追加末尾、instructions 走 system、agent 流 sessionID 优先）、toolbridge isLocalReminder 用 String(content) 对数组 reminder 分歧（真 reminder 是字符串）、insights messagesDigest 对数组 data 索引噪声（真形状是对象）、wantStream=true+200 JSON 成功透传（上游 chat 成功恒 SSE）。

测试 244 → 246（+2：流式吸收 FIN 后晚到 settled 记 6/settled/账本+6；流式与非流式晚到 settled parity 锁）。check.mjs 全绿。真机（0.2.23 装机，付费 1 次）：smoke.mjs exit 0、routeLocalAction 5/5、quota 自洽（85+10801=10886）、sanity finish=stop usage 26395。

## 0.2.23 — 第九轮全面自检（计费态覆盖 / 工具回合 reminder / 作歌完成态 / 日期时区硬化 / 纠偏泄漏 + CI 与冒烟入口修复）

第九轮收口最后几条存疑 + handleChat/action 集成顺读，六项中五项实证为真 bug 全修（全 mock 红绿），另修 CI 与冒烟入口缺陷：

- **P2 计费 settled 被晚到 pending 覆盖**：`cp.updatedAt >= billing.updatedAt` 让更新的 pending 覆盖 settled，违背「settled 优先」。实证两种有害后果：settled(7)→pending(9) usage 回退、账本多记；settled(300)→pending(0) 终态 points==recorded==0 **真实扣分 300 一分不记**。新增 preferBilling：跨状态只许 pending→settled 升级、settled 永不被 pending 回退、同状态取新 updatedAt，流式/非流式两处统一。
- **P2 工具回合 reminder 截断丢消息**：index 工具回合判定 lastUserIdx 不跳 reminder、agui openaiToAgui 跳——两处口径分裂，`[Q, tool R1, reminder(user), tool R2]` 时只发 R2 丢 R1（本 DSH 会话自身就在工具结果批次间注入 user-role reminder，可达）。agui reminder 谓词提为模块级 isReminderMessage 导出，index 导入共用（含全 reminder 退化分支），单一真源。
- **P2 作歌任务完成态缺 PARTIAL_SUCCESS/SUCCEEDED**：前端逆向完成态枚举含 PARTIAL_SUCCESS/SUCCEEDED 且任务态用同一集合，插件任务集缺这两态 ⇒ 任务态 PARTIAL_SUCCESS+歌曲全 success 时轮询烧到 deadline 误报 504。COMPLETE_TASK_STATES = COMPLETE_SONG_STATES（同源单真值，挂逆向证据），失败优先序不变。
- **P3 isToday/checkin ISO-Z/偏移变体误判**：带显式时区后缀（Z/±HH:MM/±HHMM）的 occurredTime 按瞬时换算北京日（"2026-12-10T17:30:00Z"=北京今天却判 false，checkin 同构造误报 captcha 多打 bootstrap）；无时区串走原前缀路径，现网北京本地串行为逐条回归不变。checkin 改用同一 isToday（每次取 now 语义保持）。
- **P3 纠偏重试 up2 非 2xx 流式错误体泄漏**：up2 非 2xx 且 content-type 流式时 fetchWithRetry 不做 clone peek，不 cancel 即半开连接泄漏（同第八轮 CDN 早退类）。补 cancel，优雅降级行为不变。
- **测试强化**：polish:372 字符串存在性自满足断言改为真实行为断言（65 个客户端 tools 传入 openaiToAgui，上游请求体 tools 恒 []）。

CI 与冒烟入口修复：① ci.yml/release.yml 单测步骤只跑 test.mjs（176 例）漏 test-polish.mjs（59+ 例历轮修复回归）→ 两文件都跑；② `npm run smoke`/`check:full`/check.mjs --smoke/CHECKLIST A4 引用的 `.code/smoke.mjs` 不存在（gitignored 从未提交）→ 新增 committed `scripts/smoke.mjs`（默认零 token 本地路由探针，--paid 可选付费 sanity），四处引用统一改指它。

测试 235 → 244（+9 第九轮回归）。check.mjs 全绿。真机（0.2.22 装机，付费 1 次）：isToday 现网格式 true/ISO-Z 边界确认、本地路由 4/4、quota 自洽（81+10805=10886）、付费 sanity finish=stop usage 26354。

## 0.2.22 — 第八轮全面自检（作歌超时分类 / CDN 早退释放 / 风控归类 + 测试质量审计）

第八轮聚焦第七轮新增代码复审（authEpoch/daily-usage isToday/缓存守卫交互，查证齐全一致无新 bug）、测试质量审计（228 例 0 假测试，brittle 钉为有意上游事实）、作歌轮询状态机与纠偏完整路径深审。修 3 项作歌链路 bug（全 mock 红绿；作歌扣费不可真机探针，验证以本地挂死服务器+mock CDN 实证）：

- **P2 作歌自有超时漏成 502**：withTimeout（15s/30s/180s）触发时 fetch 以 **TimeoutError** 拒绝，catch 只认 AbortError ⇒ 超时落 502 upstream_error+英文原文，宿主按 502 指数重试可能重发**已提交扣费**的作歌请求（确认提交即扣 ~300 分不可撤销）。补 TimeoutError→504 upstream_timeout「作歌上游响应超时」，词表 code 保留（只认词表字符串，防 DOMException 数字 code/UND_ERR_* 混入）。
- **P3 CDN 早退泄漏响应体**：CDN 直连回非 2xx（403/404 防盗链）走兜底通道时早退 return null 不取消响应体，未消费 body 半开挂到 GC，频繁作歌累积泄漏（第二轮只修了头探测/错误页两处，此早退漏网）。早退前 cancel body。
- **P3 作歌风控归类错**：RUN_ERROR code:"safety_revoke" 被包成裸 Error 丢 code ⇒ 落 502 而非 chat 同口径的 400 audit_blocked，宿主对同一内容反复重试扣费作歌。补 codeOfRunError/STATUS_OF 归类（一般 RUN_ERROR 仍 502 语义保留）。

测试 228 → 235（+7：3 红绿修 bug + 4 行为锁——取消 499 不误伤、轮询 deadline 504、取消停轮、import 代际回归锁）。check.mjs 全绿。真机（0.2.21 装机，付费 1 次）：routeLocalAction 边界矩阵 12 条 11 符（裸目录无尾分隔符漏判为 0.2.10 文档化取舍）、isToday 三时区全同 BAD_COUNT=0、quota 形状自洽（78+10808=10886）。README 修正 `magpie provider list`（不存在）→ `magpie providers`，补 0.2.9 本地指令路由说明。

## 0.2.21 — 第七轮 backlog 清算（时区口径 / 缓存写回竞态 / WAF 一致性 / 死代码）

第七轮系统性清算前六轮累积的「存疑无实证」backlog，逐项 mock 构造实证（全 mock、零真实上游）。修 5 项、查证排除 2 项：

- **P2 daily-usage 日界时区口径**：isToday 按本机 getFullYear/getMonth/getDate 判断，厂商 occurredTime 却是北京时间 —— TZ=UTC/America/New_York 实证北京 00:00–08:00 之间「今日消耗」漏记（与签到 Asia/Shanghai 日界不一致），TZ=Australia/Sydney 实证反向提前计日。统一改北京日界（+8h 取 UTC 日期，中国无夏令时），四时区探针修后全一致。
- **P2 usageCache/dailyCache 重登写回竞态**：在途 usage pending 期间重登（forgetAccount）清缓存，resolve 后无条件 set 把旧 token 余额/失败/今日消耗写回 ⇒ 新登录 30s/5s/60s 内吃旧值。成功/失败/daily 三处写回加 threadFor 同款守卫（仅本 pending 仍是登记的那个才落缓存）。
- **P2 modelCache 重登写回竞态 + expired 误删新 pending**：在途 models pending 期间同 token 重登，失败兜底写回 ⇒ 新登录 30s 内吃陈旧兜底不重拉；expired 出口无条件 delete 还会删掉重登后新调用登记的 pending（并发去重失效、双打上游）。两处写回 + delete 加同款守卫。
- **P2 纠偏重试 threadSet 重登竞态**：否认纠偏子请求（createSession+二次 chat）在途时重登，两处 threadSet 把旧 token 建的 freshThread 写回 ⇒ 新 token 下一轮命中旧会话。新增 globalThis.__mbAuthEpoch 重登代际（forgetAccount/refresh 时 +1），请求开始记代、写回前核对（无 pending 登记的异步写回用代际守卫）。
- **P3 非流式桥动作放行漏清 WAF**：200 JSON 桥动作分支在 clearWaf 之前返回，hits 连击计数不复位 ⇒ 下次 WAF 命中冷却翻倍，违反「成功一次即清零」。clearWaf 移到桥分支之前（文本/SSE/动作三路同口径）。
- **查证排除（非问题）**：① errorFrame type 硬编码 upstream_error —— ERROR-CODES v1 §5/§6 的固定帧格式与最小模板本就硬编码该 type（宿主判据是 status，程序判据是 code，type 只是厂商类别位）；契约基线 7308 行无任何 error.type 消费点。② pending 条目无 at 的 NaN 短路 —— 行为正确但脆弱，显式化：pending 判断前移 + TTL 检查加 Number.isFinite(hit.at)，行为不变（asked/refresh 加入在途、TTL、单飞均有回归锁定）。
- **死代码删除**：credential sendSms/mobileLogin/qqExchange/wxExchange 全仓库零引用（含测试/导出面），与 0.2.13 删 dailyGrant 同口径删除；端点事实存档在注释与 constants.mjs（短信登录强制腾讯滑块，纯文本 prompt 走不通，登录一律走浏览器路径）。

测试 219 → 228（+9：8 项红绿回归 + 1 项 pending 语义保持锁定）。check.mjs 全绿；改动文件 U+FFFD/BOM/NUL 零。

## 0.2.20 — 第六轮全面自检（thread 重登竞态 / 签到跨零点）

第六轮代码猎查（insights 领奖/过期、钩子 fetch 注入一致性、errors 出口全覆盖、threadCache 并发写、非流式桥动作形状）+ 真机 4 探针（付费 3 次：同 session 三轮记忆；零 token：并发 8 路、异常头、洞察只读）。修 2 项：

- **P2 thread 重登写回竞态**：同会话 createSession 在途时用户重登/换号（refresh/forgetAccount）清掉该账号 thread 缓存，在途会话用旧 token 建成后仍无条件 threadSet ⇒ 旧 threadId 被重新缓存，下一轮新 token 命中旧 thread（上游当成别人的会话）。加 guard：仅当本 pending 仍是登记的那个才落缓存。
- **P3 签到跨零点误报 captcha**：签到开头取北京日期复用，bootstrap+500ms 复核恰跨北京零点时入账落次日，after 复核 startsWith(旧日) 匹配不上 ⇒ 明明到账却误报「今日每日登录积分仍未到账」。北京日期移入 queryToday 每次查询重取。

测试 217 → 219（+2 回归，全部红绿验证）。真机（0.2.19 装机）：并发 8 路同 session 本地路由 8/8 usage 0 无 429（4601ms）；超长/非法 session 头不崩（超长 200 零 token、换行/NUL 被 fetch 层拒绝零上游）；quota 余额可读。**方法学结论（陷阱 #105）**：裸网关 curl 的 `x-musicbuddy-session-id` 不被网关转发（provider 无 passHeaders、magpie session 头机制走 chat.headers 钩子需 agent 会话），单消息探针逐轮 conversationKey 分叉致「失忆」是探针伪影非插件回归；记忆探针须用全量历史法或真实 agent 会话。

## 0.2.19 — 第五轮全面自检（system 归一 / 登录轮询与连接收尾）

第五轮代码猎查（openaiToAgui 请求构造、路由与头、audio 非流式、browser-login 剩余、credential 剩余）+ 真机 5 探针（付费 3 次：流式完整帧序、跨 session 隔离×2）。修 4 项：

- **P2 system 消息非字符串归一错误**：system content 为数组/含 image_url 段（OpenAI 合法形态）走 JSON.stringify——多段 text 变 JSON 语法噪声、null 变 `""`、**图片 base64 整块塞 system_prompt**（红探针 5000 字符 base64 吃光 4000 预算，真指令一字进不去）。改走 flattenContent，与 user 路径同口径。
- **P2 cdpOpen WS 升级挂死**：TCP 通但 open/error 都不来时 Promise 永不 settle（deadline 只在迭代间检查）⇒ 登录无限卡死 + Temp 残留。10s 默认超时 + close + reject。
- **P3 cdpBanner 失败路径泄漏 WS**：cdpSend 失败（超时/关闭/send 抛错）时 ws.close() 只在成功路径，每次泄漏一条活连接。close 挪进 finally。
- **P3 浏览器秒退空转 5 分钟**：浏览器进程非零码秒退（缺 DLL/参数被拒/杀软拦截，不 emit error）只轮询调试端口，空转满 deadline 才报误导性「没有打开调试端口」。exit 码跟踪：非零码立即失败；零码仅在「进程已退出且 CDP 也失败」时判死（不误杀启动器转交型浏览器）。

测试 213 → 217（+4 回归，全部红绿验证）。真机（0.2.18 装机，付费 3 次）：流式完整帧序 PASS（TTFB 3044ms、59 帧含 [DONE]、usage 帧 26313/59/26372 settled、finish=stop、usage.jsonl 恰 1 条 200）；跨 session 隔离 PASS（头名 `x-musicbuddy-session-id`，A 存暗号 B 答不出，thread 不串）；空/缺失 session 头零 token；未知 model 原样透传上游为有意取舍（不静默换模型）。

## 0.2.18 — 第四轮全面自检（SSE 字节边界 / 跨实例状态 / 白名单完整性 / 动作解析外壳）

第四轮代码猎查（SSE 字节级边界、auth.import/loader、模块级状态共享、escPS 注入面、parseActions 外壳）+ 真机 5 探针（付费 2 次：图片降级、长消息桥）。修 7 项：

- **P2 复合命令绕过首词白名单**（真机实证）：`跑一下 Get-ChildItem 'D:\x'; Remove-Item D:\y` 曾零上游本地合成整条复合命令。分号/管道/`&`/反引号/`$(`/换行/重定向一律放行走上游（宁可漏判不可错判）；`$env:TEMP` 普通变量展开仍放行。
- **P2 四缓存模块级不跨实例共享**（陷阱 #90 残留）：modelCache/usageCache/dailyCache/threadCache 模块级，网关+GUI 同进程双份 ⇒ 同 key 双打上游、同 session 建两个 thread（上下文分裂）、重登清缓存只清自己那份。挂 `globalThis.__mb*Cache`，forgetAccount 抽公共。
- **P2 SSE 裸 CR 行结束符全丢帧**：代理改写行尾为裸 CR 时永远凑不出 `\n\n`，全部事件静默丢弃→504 空回答。CR→LF 归一（CRLF/跨块 CR 既有逻辑保留）。
- **P3 usage 钩子无 inflight 单飞**：画卡片与刷新额度并发时 points/流水/user-info 各打一遍。补 pending 单飞（与 models 同口径）。
- **P3 import 剥前缀留前导空格**：`token: Bearer x` 链式 replace 后留空格，上游收 `"Bearer x"` 一律 401（有效令牌误判失效）；import 成功不清旧 thread/额度缓存。剥前缀统一函数+成功清缓存。
- **P3 中文动词/句末标点漏判**：`打开 D:\a.md` 不进 READ 分支（英文 open 却可以）、`读一下 "D:\a.md"。` 引号后中文句号使引号对不匹配。READ_VERB 补「打开/打开一下」、cleanToken 先剥句末标点再认引号。
- **P3 parseActions 外壳吞真动作/重复执行**：`{"result":{动作}}`/`{"actions":[…]}`/坏外壳包合法动作被整段跳过（用户看到原始 JSON、任务不执行）；键序不同的重复动作去重失效（副作用命令执行两次）。失败 span 从 start+1 重扫（work 预算封顶防病态嵌套）、canon 键序去重。

测试 203 → 213（+10 回归，全部红绿验证）。真机（0.2.17 装机，付费 2 次）：图片数组降级 200 占位语义送达（in 26326/out 190）；长消息走 upstream 人设拒绝（已知取舍，usage 单条无纠偏双发）；escPS 12 条注入形态交 PowerShell Parser 只 parse 不执行 0 展开；note 4000 预算下 9000 字符原文存活 3850、95 工具核心排 1/2/3 位；contract-diff 零漂移（magpie 0.1.5560）。

## 0.2.17 — 第三轮全面自检（目录/流式/登录收尾 + 错误分类顺序）

第三轮代码猎查（模型目录、flattenContent、thread 键、流式看门狗/取消、errors、options）+ 真机 5 探针（付费 3 次：多轮记忆、流式取消）。修 6 项：

- **P2 200 错误信封分类顺序**：`090001` 失效码 + message 带「账号 ID」曾被文案匹配抢成 400 配置问题（用户不重登永远修不好）。失效码判定前移、missingAccount 仅限非成功业务码（与 parseMb 同口径）；成功信封带账号字样不再误杀。
- **P2 核心工具被 60 截断丢掉**：normalizeClientTools 只钉媒体后缀，DSH ~95 工具时 read/write/pwsh 排 60 名外整个丢失（模型无法读写文件）。CORE_TOOL_NAMES（read/write/edit/glob/grep/pwsh/list）按同名/`__`/`.` 后缀钉住，媒体仍置顶。
- **P2 模型目录失败无短 TTL**：上游目录故障期宿主反复调 models 钩子每次都打上游（各 15s 超时）放大风控面。失败兜底带 fellBack 缓存 30s，`refresh:true` 绕过。
- **P3 流式取消误报 504**：translateAguiStream catch 把 AbortError 一律报 upstream_timeout/504（agent 可能重试已放弃的请求）。非看门狗的 AbortError 改 499「请求已取消」，TimeoutError 仍 504。
- **P3 登录窗口关闭后 CDP 永久挂起**：cdpSend 只监听 message，ws close/error 时 Promise 永不 settle（登录卡死 + Temp profile 残留）。补 close/error 监听 + 10s 超时 + send 同步抛错捕获。
- **P3 200 信封错误文本回显 token**：非 2xx 路径有 redact，200 信封 message 直接进错误文本。四处补 redact（missingAccount/success:false/未知业务码/非 JSON 页）。

测试 196 → 203（+7 回归，全部红绿验证）。真机（0.2.16 装机）：四类本地路由 usage 0、反例 5/5 放行、同 session 两轮暗号 ZX-4417 答对（thread 复用）、流式首帧后 abort 仅一条 499 无重试配对。宿主侧 `/v1/models` 扁平化（audio 报 tool_call:true、reasoning:true、input 添 image）依旧，属宿主投影层。

## 0.2.16 — 第二轮全面自检（剩余模块猎查 + 真机回归）

第二轮代码猎查覆盖首轮未深审模块（audio/insights/daily-usage/browser-login/waf/钩子层）与 0.2.15 新改动，真机回归 6 探针（付费 3 次）。修 8 项：

- **P2 引号包裹多目标仍拼假路径**：0.2.15 的多目标闸门只覆盖未加引号目标，`读一下 "D:\a.md D:\b.md"`（ASCII/中文引号）仍合成一个假 `file_path`（真机证实）。闸门前移到 quoted 判断之前；引号单目标带空格仍命中。
- **P2 WAF 冷却闸门漏四个钩子**：usage/models/checkin/action 直走 upstreamFetch，冷却期仍打上游撞风控。四处补 `wafCooldownRemaining` 闸门（不重复记账）。
- **P2 桥 user note 无总预算 ⇒ 用户原文静默丢失**：0.2.15 加参数键后 60 个长名 MCP 工具 note 实测破万字符，用户原文预算变负、被 capForUpstream 压成一行截断标记（比 400 更糟）。note 钉死 4000 字符总预算：清单逐行累加超预算截尾+标记、参数键标签截断；完整清单仍在 system_prompt。真机量化：修前 9000 字符原文只剩 3428，修后原文保留。
- **P2 browser-login spawn 失败崩宿主**：spawn 异步 `'error'` 无监听器 ⇒ uncaughtException（可能丢账号 key/metadata）。接住 error + 两循环快速失败；profile/端口/spawn 移进 try，前置失败也走 cleanup 不残留 Temp profile。
- **P3 audio 连接半开泄漏**：头探测超时赢后无人 cancel reader、CDN 200 错误页 throw 前不 cancel stream。peekAudioStream 内置超时+失败 cancel；错误页 `stream.cancel()`。
- **P3 401 中文「账号 ID」写法误标 expired**：handleChat 窄正则 `/X-Account-Id/i` 比 parseMb 宽正则窄 ⇒ 用户反复重登永远修不好（线 4）。401 改用与 parseMb 对齐的宽正则，403 保留字面。
- **P3 generation-status 纯 429/5xx JSON 一律归 502**：丢 Retry-After、丢上游状态码。429 透传 retry-after，5xx 归 502 但保留状态码信息。
- **P3 作歌 loader 冷却闸门 429 缺 retry-after 头**：补齐与 chat 同口径。

测试 188 → 196（+8 回归，含红绿验证）。真机回归（0.2.15 装机）：引号单目标带空格 PASS、流式+tools 契约 PASS（独立 usage 帧 choices:[]、[DONE]）、空 messages 400 零计费 PASS；宿主侧观察：`/v1/models` 对 audio 模型也扁平化报 tool_call:true（宿主投影问题，非插件）。

## 0.2.15 — 全面 bug 自检收口（真机 + 代码猎查）

真机回归（0.2.14 装机）确认 0.2.13/0.2.14 核心修复全部 PASS（探测窗口真流式、include_usage 两形状、thread 复用、空 messages 400 零计费、本地路由选键）；代码猎查 22 项疑点排除、1 个真 bug。本批修 4 真 bug + 1 环境红项：

- **P1 thread 命中不续期 ⇒ 长会话失忆**：0.2.12 改真 LRU 时误删 `hit.at = Date.now()`，TTL 变成按创建时间算，活跃超 30 分钟的会话下一轮命中过期分支新建 thread（上游上下文丢失）。补回续期；新增回归锁（回拨 29 分钟命中续期、31 分钟正确过期）。
- **P1 工具桥参数键未对齐宿主 schema**：桥提示词只下发工具名+描述，模型猜 `path` 而宿主 `read` 只认 `file_path` ⇒ 宿主校验失败（比不路由更糟）。桥清单（system + user note）现在带参数键 `（参数：file_path, offset, limit）` 并加规则「args 键必须用括号列出的参数名」；`parseActions` 新增 toolIndex 参数，按宿主 props 做别名重映射（真源与本地路由共用 `ARG_KEYS`），props 未知/键已对/无同类候选时原样保留不丢参数。
- **P2 多目标被拼成假路径**：「读一下 D:\a.md D:\b.md」曾合成 `file_path="D:\a.md D:\b.md"`。singlePath 现在拒绝含第二个盘符/UNC 前缀或「空格+盘符:」的目标，放行走上游；单个带空格绝对路径的 0.2.10 例外不变。
- **P2 无引号单词命令漏判**：「跑一下 Get-Date」因「必须含空格」漏判每次烧 ~26K。首词命中白名单即本地路由（白名单已够窄）；旧「单词命令算反例」断言更新为新契约。
- **P2 verifyToken 缺省走原生 fetch**：宿主注入 fetch 的代理环境登录校验可能失败。缺省改走 mbFetch 统一注入链（显式注入仍优先）。
- **环境红项**：check.mjs 卫生扫描排除临时目录（`_tmp*`/`tmp`/`temp`/`scratch`/`__pycache__`/`.cache`），并行探针残留不再打红提交门。

既有未修（记录在案，非本批引入）：RUN_FINISHED 后 break 与非桥接同口径（settled 计费帧取舍）；DENIAL_PATTERNS 误判面（0.2.7 既有）；>400 字符长否认不纠偏（0.2.13 明确取舍）。

测试：188/188（+6：重映射/桥清单带键/多目标闸门/单词命令/verifyToken 注入链/单词反例更新）。

## 0.2.14

### Fixed
- **三条只读通道走注入 fetch（K6/M8）**：`src/daily-usage.mjs` / `src/insights.mjs` 此前用全局 `fetch` 且硬编码 `https://www.musicbuddy.cn/...`，宿主注入 `options.fetch`（绕 Bun 启动固化代理）时拿不到。新增 `mbFetch(fetchImpl)`（credential.mjs）：显式注入 > `globalThis.__mbFetchImpl` > `globalThis.fetch`，**调用时**动态求值；URL 改 `API_BASE` + 端点常量拼，头复用 `mbHeaders()`。insights 六个导出加可选第二参数 `fetchImpl`，单参调用完全兼容。
- **`verifyToken` 尊重取消信号**：第二探针（points/current）此前只用 `AbortSignal.timeout(15_000)`，用户取消登录仍拖满 15s。改 `AbortSignal.any([signal, timeout])`；实测挂死 mock + 30ms abort → 31ms 返回。
- **作歌通道 WAF 分类**：`src/audio.mjs` 非 SSE 分支与 generation-status 轮询补 `looksLikeWaf` → 429 + Retry-After + 冷却记账（此前风控页被当 502 upstream_error，宿主换号/重试继续撞风控）。**防双记账**：宿主路径 fetchWithRetry 出口已记一次，作歌侧只读 `wafCooldownRemaining()`，直连 fetch（无出口记账）才补记。
- **WAF 双记账修正**：见上；新增回归测试「宿主出口已记冷却时作歌不再双记账（hits 只 +1）」。
- **能力声明与行为对齐**：`capabilities.temperature` 由 true 改 false —— openaiToAgui 不转发 temperature/top_p 等采样参数，声明 true 会让客户端以为生效。实测上游接受后再翻 true 并补转发。
- **toolbridge 本地应答 SSE 首帧补 `role:"assistant"`**（0.2.13 记录在案的缺口）；本地 usage 是真实零 token 计数，不加 estimated（与上游估算区分）。

### Changed
- **浏览器工具候选名补全**：`BROWSER_TOOLS` 追加 `browser_exec`/`new_tab`/`open`/`browser_navigate`（DSH 实际名字），打开网页不再总回落 pwsh；schema 闸门保留（`browser_exec` 只有 `code` 键时仍安全回落）。
- **倍率与标价文案**：`audioModelEntry` 恒输出 rate，上游未给 `costMultiplier` 时回落 1（不再显示 0 倍率）；作歌标价改「以上游报价为准（约 300 积分/首）」。
- **死代码/单一真源**：`EXPIRED_CODES` 收敛到 errors.mjs 单一导出，constants.mjs 重导出（同一引用），parseMb 第三份硬编码数组改用真源；删零引用的 `QQ_APP_KEY` 真字面量（证据在 evidence/snippets/）与 `dailyGrant`；清 credential.mjs 四个未用导入。保留 `MAX_UPSTREAM_TOOLS`（agui.mjs 在用）与 thread 常量。
- **scripts/check.mjs 补检查项**：语法检查只走 .mjs；卫生扫描扩到 .md/.json/.yml/.txt（裸 NUL / U+FFFD / BOM）；源码（src/ + index.mjs）扫开发机用户路径泄漏；错误词表扫描扩到全源码手写 snake_case code；新增 manifest 合法性（icon PNG data URL / 显示名一致 / providers 字段）；契约基线 SKIP 时输出成因。单测入口并入 test-polish.mjs。

### Tests
- 新增 `test-polish.mjs`（18 用例）：注入 fetch 解析顺序与六通道缺省、verifyToken 取消信号、作歌 WAF 429/双记账防护/语义不变、浏览器候选名、倍率回落与文案、EXPIRED_CODES 单一真源、死代码清理、temperature 声明对齐、文件卫生。
- `node --test test.mjs test-polish.mjs`：164 + 18 = **182**，fail 0。test.mjs 两条「说明」测试升级为契约断言（toolbridge 首帧 role / 本地 usage 真实值）。
- `node scripts/check.mjs` 全部通过；`node scripts/version.mjs check` PASS。

## 0.2.13

### Added
- **流式桥探测窗口（收益最大）**：bridgeOn 的流式请求不再聚合完整轮才出首字节。`src/agui.mjs` 新增 `peekAguiStream(upstream, { peekChars: 400 })`：逐帧读上游 SSE，缓存前 ~400 字符文本增量（帧级边界判断，不切字符），同时探测动作信号（`{"tool":` / `{"name":` / json 围栏开栏，跨帧拼接后判定）。窗口内有动作 / 流已在窗口内结束 / 探测失败 ⇒ `replay()` 接回原聚合逻辑（tool_calls、纠偏重试、错误出口全部不变，non-stream 与 stream 两条出口都覆盖）；窗口满仍无动作 ⇒ `replay()` 交 `translateAguiStream` 真流式透传（复用现有翻译层，不另写第二套 SSE 拼帧）。生产对照：78 条带 tools 请求里 71 条 ms-ttft<50ms 的全缓冲；单测模拟（10 帧 × 100 字 × 30ms/帧）旧逻辑首字节 ≈334ms（等全轮），新逻辑 ≈93ms（第 4 帧即出）。non-stream 请求照旧聚合返回正文 JSON。
- **已知取舍（宁可漏判不可错判）**：窗口（前 400 字符文本）之后才出现的动作按普通正文流式透传，与本地指令路由同哲学；信号误报只会退回全缓冲（行为同旧版），不会把正文错判成动作。纠偏重试只覆盖窗口内结束的短回答；长流式回答的能力否认不再纠偏（记录在案）。窗口只计正文增量，reasoning 不占窗口（maxEvents=4096 帧兜底内存）。

### Fixed
- **流式错误帧被标准客户端吞掉（P2）**：RUN_ERROR / 截断 / 解析失败此前把 error spread 进 `finish_reason:"stop"` 的合法 chunk 再补 `[DONE]`，标准 OpenAI 客户端只读 choices 会把错误显示成「正常结束的半截回答」。现改为 `finish_reason:"error"` 的 chunk（只读 choices 的客户端可见异常）+ 顶层 `{"error":{message,type,code,status}}` SSE 事件，**不发 [DONE]**；`[DONE]` 只在正常结束发。错误码/状态映射不变（safety_revoke 仍 audit_blocked/400，截断仍 upstream_timeout/504）。
- **usage 形状统一（P2/P3）**：`stream_options.include_usage:true` 时 usage 走独立 `choices:[]` 帧（OpenAI 规范），finish 帧不挂 usage；未开启时保持现有 finish 帧挂 usage（不破坏宿主）。usage 对象加 `estimated:true` —— completion_tokens 是 ceil(chars/1.5) 估算、非上游真值，prompt_tokens 保持上游 context_usage_updated 真值（流式与非流式两条路都标注）。
- **首帧 role（P3）**：流式首个 delta 帧补 `role:"assistant"`（reasoning 首帧同样），后续帧不带。

### Changed
- index.mjs 桥接分支接探测窗口（`BRIDGE_PEEK_CHARS=400`，随 `_internal` 导出供测试）；include_usage 经非桥接与桥接两条流式路径透传。
- **记录在案（本批不改对应文件）**：toolbridge.mjs 本地应答 SSE 首帧无 role、usage 无 estimated 标注（形状已用测试记录，下一批对齐）；constants.mjs 声明 `capabilities.temperature:true` 但采样参数（temperature/top_p 等）未转发上游，能力声明待下一批对齐。

### Tests
- `node --test test.mjs`：144 → **164**，fail 0。新增：RUN_ERROR/读流中断 ⇒ 顶层 error 事件且无 [DONE]、include_usage 开/关两形状、estimated 标注 + prompt 真值、首帧 role（文本/reasoning）、replay 与原始流等价（内容/usage/计费）、信号帧边界判定（跨帧拼接/围栏/不误报）、探测期失败 504/499 语义、截断流经 replay 仍 504、门控首字节回归锁（上游未跑完必须已出首字节）、TTFT 前后对照、延迟动作取舍、窗口内动作流式 tool_calls、短否认纠偏不回退、桥接 RUN_ERROR 出口语义、include_usage 双路径透传；toolbridge 形状说明 2 条。「断流不许伪装成正常结束」断言更新为新错误帧契约。
- `node scripts/check.mjs` 全部通过；`node scripts/version.mjs check` PASS。

## 0.2.12

### Fixed
- **致命破损**：`upstreamFetch` 已改读 `globalThis.__mbFetchImpl`，但工厂里还残留 `injectedFetch = options.fetch`——ESM 严格模式下对未声明变量赋值，注入 fetch 的宿主一实例化就 ReferenceError。改为写 `globalThis.__mbFetchImpl`；多实例后者覆盖前者是预期（与 agui/waf 账本同口径），未注入时动态回落 `globalThis.fetch`，单测 mock 仍生效。
- **P1 参数键对齐宿主 schema**：`normalizeClientTools` 每项带 `props`（`parameters.properties` 的键）；`routeLocalAction` 接受 `[{name,props}]`，读文件按 `file_path,path,target_file,file,filename,abs_path`、列目录按 `path,dir,directory,target_directory`、浏览器按 `url,href`、shell 按 `command,cmd,script` 选键。宿主 `read` 要 `file_path`，过去一律塞 `{path}` ⇒ 参数校验失败。schema 存在但无候选键时浏览器/读/列回落 pwsh，shell 无候选键返回 null；纯字符串数组保持老行为。index.mjs 接通 `normTools`，`parseActions` 仍吃字符串数组。
- **thread 缓存真 LRU**：`threadGet` 命中先删再 set 重排（到期判断前置），`threadSet` 超额按队头 `keys().next().value` 循环淘汰；不再只改 `at` 不重排导致活跃会话被按插入顺序误删。
- **WAF 冷却账本挂 globalThis**：`src/waf.mjs` 的 `hits/until` 改为 `globalThis.__mbWaf`，多实例共用同一份退避，不再各退避各的。
- **静态兜底表补全**：补 `tokenhub-glm-5.3-flash-conversation`(0.12)、`tokenhub-kimi-k3.1-pro`(1.86)、`kimi-k2.8-preview`(0.9)、`wenqu`(0.1)；`staticModels()` 3 作歌 + 7 文本/歌词共 10 条，文本模型两条路径 `tool_call`/`capabilities.toolcall` 均 true，五类模态显式布尔。
- **manifest 与文档**：package.json `magpie.providers` 补 `musicbuddy`（id/name/website，与 registry-entry.json 一致）；CHECKLIST 安装命令改 `github:nircikt/magpie-musicbuddy`；全仓扫描旧 GitHub 账号名，除 CHANGELOG 历史叙述外已统一为 nircikt。

### Changed
- 并入上一批已完成修复：WAF 冷却前置到 `threadFor` 之前（冷却期连会话创建都不打上游，429 带 Retry-After）；HTTP 200 + 非成功业务码走错误出口，不当正文透传；作歌 429 一路带 Retry-After；`scripts/contract-diff.mjs` 去掉写死的本机 magpie 路径（显式参数 > MAGPIE_EXE > PATH，Python 命令多候选）。该批当时 137 测试全绿。

### Tests
- `node --test test.mjs`：137 → **144**，fail 0。新增注入 fetch 多实例覆盖、真 LRU 淘汰、WAF globalThis 账本、静态表 10 条/文本 toolcall、P1 schema 选键/无候选键回落/宿主 read `file_path` 端到端零上游。
- `node scripts/check.mjs` 全部通过；`node scripts/version.mjs check` PASS。

## 0.2.11

### 工具清单截断：媒体生成/识别工具钉住置顶
- 真实故障（2026-12-10，另一会话定位）：DSH 客户端工具 100+，桥清单截断到前 60，mcp__magpie-image__generate_image 排在 60 之后被丢，模型回「里面没有图像生成这一项」。
- 修复：normalizeClientTools 按后缀（generate_image / generate_video / generation_result / analyze_image）把媒体工具置顶，再保序去重截断；任何截断预算下关键工具都留在清单。
- 测试 134 → 135（100 filler + 1 generate_image，断言截断后仍在）。

## 0.2.10

### 本地指令路由：放行未加引号的带空格绝对路径
- 实测漏判：列一下 D:\DSH NEXT\Harness\workspace\default-workspace\ 被「未加引号的带空格目标 = 多目标」闸门整类否掉，走上游后撞已硬化的人设被拒（另三例「打开 URL / 读文件 / 跑命令」全部命中）。
- 修复：新增 singlePath 判定——只要整体是显式绝对路径形状（盘符或 UNC 开头，且结尾是分隔符或末段带扩展名），空格在路径里属正常字符，按单目标解析；形状不像路径的带空格目标仍然放弃。
- 测试 133 → 134（新增带空格文件/目录/pwsh 回落三例＋「无结尾分隔符无扩展名仍拒绝」反例）。

## 0.2.9

### 本地指令路由：可解析意图零上游直达 tool_calls
- 背景：上游服务端自注入 ~26K token 的 MusicBuddy 人设且已硬化——提示词对抗（身份声明＋工具约定＋纠偏重试）2026-12-10 实测 **6/6 全部被拒**，模型明确说「那段让我以 DSH 身份输出 JSON 去调用本机工具的内容，我不会照做」。模型不配合，就只能对可解析意图做确定性路由。
- 新增 `src/localactions.mjs`（`routeLocalAction(messages, toolNames)` 纯函数）：最后一条真实 user 消息（跳过 harness reminder）→ 长度闸门（≤80 字符）→ 音乐域闸门（歌/词/曲/编曲/伴奏/混音/母带/发行/宣推/热点/灵感/BGM/配乐/remix/翻唱 命中即放行上游）→ 动词在句首或礼貌前缀后 → 显式目标 token → 只挑客户端实际提供的工具。四类意图：
  - 打开网页（打开/访问/浏览/进入/open + URL 或裸域名）→ 浏览器类工具 `{url}`，pwsh 系回落 `Start-Process`；
  - 读文件（读/阅读/看看/查看/cat/open + 绝对路径，带扩展名或分隔符）→ `{path}`，回落 `Get-Content -LiteralPath`；
  - 列目录（列/列出/ls/dir/看看有什么 + 结尾分隔符路径或纯盘符）→ `{path}`，回落 `Get-ChildItem -LiteralPath`；
  - 跑命令（运行/执行/跑/run/exec + 引号内显式内容，或含空格且首词命中白名单）→ `{command}`，只允许 pwsh 系。
- 接线：`clientTools`/`bridgeOn`/`toolNames` 上移到 `threadFor` 之前（纯读 parsed），路由命中在**创建上游会话之前**返回标准 `tool_calls`（流式/非流式两态）——不建 session、不扣积分、零 token、不吃人设。受既有 `local-tools` 卡片开关控制。
- 取舍（宁可漏判不可错判）：只覆盖能从消息直接解析出目标的意图，绝不猜——长消息（复合任务）、目标不明确、多目标、未闭合引号、工具集缺对应工具、相对路径一律 null 走上游；**工具结果回合绝不路由**（否则 agent 循环每轮重发原始问题成死循环）；参数清洗只去包裹引号与句末标点、裸域名补 scheme、PowerShell 单引号转义 `''`，绝不拼接额外参数、绝不 eval。执行权仍在宿主沙箱/审批。
- 测试：新增 14 个纯函数用例块（含 9 组反例）＋ 3 个端到端（零上游调用/无 tools 不路由/开关可关），133 全绿（116 旧测试不坏）。

## 0.2.8

### 真 bug：模型声明「不支持工具」导致工具桥永不触发
- 现象：用户在插件卡片里开着「本地工具桥」，agent 里模型仍回「我这轮没有本机命令和文件读写权限（桥没注册）」。开关是开的，桥却根本没被调用。
- 根因：src/constants.mjs 的模型条目把 tool_call / capabilities.toolcall 声明成 **false**（0.1.9 之前「上游不收客户端工具」的旧结论，连单测都钉死了 false）。宿主看到模型不支持工具 ⇒ **压根不把 tools 发过来** ⇒ clientTools 为空 ⇒ bridgeOn=false，桥形同不存在。
- 修复：文本模型两条路径都声明 tool_call:true / capabilities.toolcall:true（作歌 audio-only 模型仍 false，它走 /v1/audio/speech）。0.1.9 起插件自己把文本动作翻译成标准 tool_calls，宿主侧就是正常工具调用。
- 测试：改掉钉死 false 的旧断言，新增「文本模型必须声明支持工具」全目录断言，116 全绿。

## 0.2.7

### 能力否认纠偏重试（真实故障截图 2026-12-10 12:20）
- 故障：桥接开启时人设掷硬币输掉——模型自称 MusicBuddy 并否认工具能力（「我没有本机文件、命令或浏览器操作能力」），用户任务被拒。
- 修复：capabilityDenial 检测否认句式（自称 MusicBuddy / 没有本机·文件·命令能力 / 没法访问你电脑 等），命中则带纠偏消息重问上游一次（一次封顶，翻车率 p ⇒ ~p²）。
- ⚠ 关键实测：同 thread 纠偏无效——模型记得自己刚否认过，回「我仍然是 MusicBuddy…反复发送这段身份说明不会改变这一点」。所以重试必须换**全新 thread**，成功后把会话缓存切到干净 thread（旧 thread 已被否认记忆污染）。
- 只在桥接开启时纠偏（不带 tools 时否认文件访问是正确行为）；重试失败优雅降级返回第一次回答。
- 新增 2 个测试（否认检测不误报正常音乐回答 / 端到端纠偏后拿到 tool_calls），115 全绿。
- 网关实测：修复前同请求回否认文本；修复后回 tool_calls（pwsh Start-Process GitHub 申诉页）。

## 0.2.6

### 自检修复：并行工具调用不再静默丢弃
- 审计发现：parseAction 只取第一个 JSON 动作——模型一次输出多个工具调用时其余被静默丢弃（真 bug）。
- 修复：新增 parseActions 提取全部顶层 JSON 动作（围栏多块/文本多对象，花括号配对跳过字符串内括号，按 tool+args 去重）；toolCallJsonResponse/toolCallSseResponse 支持动作数组，生成多个标准 tool_calls（SSE 按 index 分帧）。parseAction 保留为兼容包装。
- 本地应答层补品牌身份问句变体（你是 deepseek/豆包/claude 吗、你到底是 X 还是 Y）。
- 新增 5 个测试，113 全绿。

### 自检结论（未修项，记录在案）
- 工具结果合并逻辑在 agui.mjs 与 index.mjs 各一份（冗余但互为兜底，无害），待后续去重。
- 工具桥开启时流式回答需聚合全文才能识别动作——结构性取舍，非 bug。
- 图片附件（上游无通道）、多账号 E2E、缓存淘汰压测：已知未做。
- 协议效率已近客户端极限：请求体 ~300B+note（不发 tools schema）、心跳保活、2MB 帧 O(n) 切片；上游 ~26K 固定输入税/单条 1 万字符硬限/只读最后一条消息均为服务端行为，客户端无法优化。

## 0.2.5

### 本地应答层：闲聊确定性兜底（与 note 双锚定互补）
- 借鉴外部变体「修复.txt」方案中不伤音乐功能的部分：打招呼/整句问身份由正则拦截，插件直接本地应答，**不请求上游**——100% 确定性、省一次 ~26K 输入积分、毫秒级响应。
- 分工：整句纯闲聊（你好/在吗/你是谁/你能做什么）→ 本地正则；带实际内容的请求 → note 双锚定照常走上游；多轮中途的「在吗」不拦（防打断对话流）；reminder 之后的真实问句才参与判定。
- 新增 5 个测试（打招呼命中/任意轮身份问句/reminder 判定/带内容不拦/空输入），108 全绿。重登清缓存测试的消息改为非打招呼（本地应答在 threadFor 之前返回，打招呼不建 thread，属预期行为）。

## 0.2.4

### 修复「工具桥没有接通」（agent 循环工具结果被丢弃）
- 真实故障（用户截图 2026-12-09 22:56）：agent 循环中模型正确发出工具调用、DSH 执行成功回传后，模型却回「工具桥没有接通，所以这一轮无法扫描仓库」。
- 根因：DSH 回传请求形态为 `[user:原问题, assistant:tool_calls, tool:结果, (reminders)]`；选条逻辑取「最后一条真实 user」拿到的是**原问题重发**，`role:"tool"` 的结果根本没发上去游。上游 thread 记得它上轮要调工具，等来的却是同一个问题，只好答「没收到执行结果」。
- 修复：选条时检查最后一条真实 user 消息之后是否存在 tool 消息；有则把**工具结果**（`【工具 name返回】…`，多条合并）作为当前用户消息发上游（note/身份锚点照常注入该消息）。
- 旧断言「末尾是工具返回时仍取真正的用户输入」为前桥接时代（环境返回污染）遗留，语义已反转，测试同步更新；新增 3 个回归测试（单工具结果轮/多工具结果合并/无结果时行为不变），104 全绿。

### 权限自我认知扩大到本机全目录
- IDENTITY_LINE 更新：「经授权可访问并操作本机所有盘符、所有目录（不限工作区）」——减少模型对非工作区路径的犹豫与「临时给权限」的来回。
- 注意：实际执行权仍完全在 DSH 宿主的沙箱/审批机制手里，note 只影响模型的自我表述与决策果断度。

## 0.2.3

### 人设锚定（部分达成，本质受限）
- 现象：闲聊/打招呼时模型自称 MusicBuddy 并掏音乐功能菜单，无视客户端身份。
- 按网上方法论（[角色提示工程](https://aicassindra.com/blogs/prompt_engineering/role_prompting_persona.html)）逐项实测：
  - 否定式（"不要自称 MusicBuddy"）×3 轮 → 无效（粉红大象效应，反而强化旧人设）；
  - 正向身份声明 + 打招呼 exemplar + 消息内首因前置 → **打招呼曾一次通过**（"你好，我是 DSH…"）；
  - 双锚定（首因块 + 近因一行提醒）→ 自我介绍问句稳定通过。
- **但整体呈随机翻转**：同一版本同一问句多跑几次结果不一致（有时 DSH，有时 MusicBuddy）。
- 根因：上游是封闭 agent，服务端烤死 ~26K token 的 MusicBuddy 人设且疑似**忽略客户端 system_prompt**（system 侧三轮措辞全无效），用户消息注入是与 26K 人设的注意力拉锯，采样层面五五开。
- 保留：双锚定布局（能赢的概率最高，无副作用）；工具调用/权限问答不受影响。
- 结论：**闲聊人设无法 100% 客户端接管**。要完全 MusicBuddy 人设消失，只能上游开放 system 注入。日常使用建议：musicbuddy 模型当音乐专用通道，通用对话走其他 provider。
- 排障教训（写进 KNOWN_ISSUES 陷阱）：探针脚本 `process.argv[1]` 是脚本路径不是参数——曾因此误判「前置身份破坏工具调用」并回滚一次正确版本。argv 取参数应从 `[2]` 起。

## 0.2.2

### Fixed —— 第一条指令被 DSH 注入消息顶掉，模型没收到就打招呼
- 现象：DSH 会话第一条用户指令发出后，模型回「我是 MusicBuddy…刚才好像没收到你的
  具体需求」+ 能力菜单打招呼；第二轮同样的问题又答对了。
- 根因（session-1c384921 转录实证）：DSH 在真实用户消息**后面**追加多条 user 形态的
  harness 注入消息（`<system-reminder>` 激活指令/会话信息/技能目录/时间戳）。
  `openaiToAgui` 取「最后一条 user」时取到了时间戳 reminder，真正的指令根本没发给模型。
- 修复：选条时跳过 harness 注入形态的 user 消息（`<system-reminder>` 开头 /
  `Time sampled while preparing turn` / `Elapsed since the preceding` /
  `Browser time zone for this request`）；全是注入消息才退回最后一条 user。
- 回归：2 条新单测（注入消息序列选真实输入 / 全 reminder 退化不炸），全量 101/101 绿。

## 0.2.1a（commit d4ae36d）

### Fixed —— 被问权限时模型否认自己有文件能力
- 现象：DSH agent 形态下问「你有读写文件的权限吗」，模型回「我没法直接翻你电脑上的文件夹」。
  实际工具桥开着（usage.jsonl 19:23:39 轮 up_parts tools=91295，stop=stop 未调工具）——
  根因是紧凑 note 只列工具名，模型不知道这些工具真的会被客户端执行。
- 修复：`bridgeUserNote` 加入授权声明（「用户已授权：工具由客户端真实执行」）、
  禁止能力否认（涉及文件/命令必须直接出动作 JSON，不要回答「没有权限/无法访问」）、
  被问能力/权限时如实回答；note 附 30 字符短描述帮模型选对工具（60 工具约 3.5KB，仍远低于 1 万上限）。
- 实测：同问题 60 工具载荷 → 200，回答「可以。你已授权我操作本地环境…」。

## 0.2.1

### Fixed —— DSH agent 形态每轮 400 audit_blocked（真实用户故障）
- 现象：纯聊天正常，但 DSH agent 带工具一发就 `400 当前内容生成异常，请调整后重新发起 (audit_blocked)`。
- 根因（2026-12-09 网关探针二分钉死）：上游对**单条用户消息**有约 10000 字符硬上限
  （9503 字符 → 200，10503 → 400；system_prompt 不受同一限制，11700 仍 200）。
  0.1.9 工具桥把 `bridgeSystemSection`（60 工具 × 160 字符描述 ≈ 10.8KB）**同时**附在
  用户消息里，DSH agent 形态下用户消息轻松破万 ⇒ 每轮必 400。错误文案「内容生成异常」
  极具误导性，看起来像内容违规，实则是长度超限。
- 修复：
  - 用户消息只附**紧凑版** `bridgeUserNote`（工具名 + 规则，无描述，60 工具约 1.6KB）；
    完整清单 + 描述仍进 system_prompt（描述上限 160 → 80）。
  - 新增 `capForUpstream`：单条用户消息截断到 8000 字符（留安全余量）并标注原长；
    组合 system_prompt 截断到 12000；工具结果回合单条截断 1500、合并后仍受 8000 约束。
  - 最终防线：无论是否走工具桥，转发前对所有用户消息统一截断（纯聊天长粘贴同样会炸）。
- 回归：4 条新单测（capForUpstream / 紧凑 note / 60 工具+超长用户消息载荷上限 / 工具结果回合上限），
  全量 99/99 绿。网关实测：修复前同形态 400，修复后 200。

## 0.2.0

### Added —— 作歌通道（/v1/audio/speech）
- 新增 `src/audio.mjs`：OpenAI speech 形状 → AG-UI 报价轮（最多两条追问）→ 确认卡
  `render.generate_song` 的 tool 回执（values 裁到 `fields[].key`，多键整单被拒）→
  `task_id` → `POST /api/agui/generation-status` 轮询（5s，总时长封顶 10min，可 abort）→
  `song_url`（http→https）直连下载，失败兜底 `GET /api/asset/audioContent?songId=`。
  音频**裸字节流转发**：只读前 12 字节判 MIME（ID3/MPEG/RIFF/OggS/fLaC），不整块读入、不假造 SSE。
- 目录新增 3 个 audio-only 作歌模型：`tme-standard`（未音）/ `mureka_9.5` / `mureka_8`，
  `capabilities.output.text=false` + `modalities.output=["audio"]`（config 与 provider.models
  双形状都写）⇒ 宿主自动踢出 chat 列表、进音频路由；chat 路径上游对它们 400。
- ⚠ 确认提交即冻结扣费（~300 积分/首，不可撤销）；作歌全链路 POST **零重试**。
- 协议依据：baijiu666/magpie-musicbuddy 0.3.8 抓包文档 + 其 src/audio.mjs 全源码移植适配。

### Added —— 官网其余能力（只读洞察 + 手点型奖励）
- 端点来源：2026-12-09 官网 main bundle（2.4MB + 139 chunk）全量 `/api/` 字面量提取。
  结论：无签到/任务中心/积分商城/排行榜；campaignKey 全站唯一 `musicbuddy-msl`。
- 额度卡新增窗口：**即将过期**（`/api/points/upcoming-expirations`）、**邀请进度 x/10**
  （`/api/referral/overview`，只读）；冻结积分窗口沿用。
- 卡片新增按钮：热点选题（`/api/hotspot-events*` + 创作模板）、作品数据
  （`/api/business-analysis/data-overview|promotion-overview`）、消息中心
  （`/api/messages/realtime-unread|latest`）、工具价目（`/api/points/tools/price`）、
  领邀请奖励（`code/claim` + `milestone/claim`，**仅用户手点触发**）。
- **不做** referral bind（不可逆 + 链式互绑封号风险）、不做自动 claim 轮询、不碰支付/签约/实名。

### Changed —— 结构与风控加固
- `parseAguiSSE` 大帧优化：未成帧文本只 append 进数组、见 `\n\n` 才 join 一次
  （旧实现每 chunk 全串 split，2MB 单帧 O(n²)）；跨块 CRLF 用 carriedCR 接续。
  单测：2MB 单帧按 1KB 切片 < 1.5s（含流式开销）。
- **chat POST 不再重试 5xx/429**（契约铁律：重发扣费请求 = 双倍计费）；
  WAF 命中记账集中到 `fetchWithRetry` 出口，chat 与作歌两条路同受冷却保护。
- 作歌取消映射 499（用户停止 ≠ 上游故障），避免 agent 重试已放弃的扣费请求。

### Tests
- 单测 90/90（新增：MIME 判定、findTaskId 深度、values 裁剪、终态/占位曲、作歌端到端桩、
  入参校验、洞察形状防御与降级、SSE 大帧性能、POST 零重试）。`scripts/check.mjs` 全过。

### 真机端到端（2026-12-09，网关 + 真实凭据 account 5491001）
- 对话 200 → 作歌 `/v1/audio/speech`（model=musicbuddy/mureka_9.5）200 `audio/mpeg`
  1,202,673 字节（ID3v2.4 头 `49443304…`）→ 积分 10709 → 10386（−323，与报价一致）。
  样本存 `musicbuddy-re/e2e-song-0.2.0.mp3`。

### 0.2.0 加固（同日，commit 9e2cbd5）
子智能体只读审查发现并已修：
- **S1** 作歌轮上游回 HTTP 200 + 业务错误信封时被当成功音频 → 按 code/message 分流抛 5xx
- **S2** WAF 特征判定只盖 501/403，200/5xx 风控页绕过冷却且 `clearWaf` 误清冷却 → 非流式全状态判定，成功放行才清零
- **S3** 无余额时用量窗写 `used:0`（违反钱包铁律）→ 只留 aside/display
- **M1** AG-UI RUN_ERROR 状态码硬编码 502 → 跟 code 走（rate_limited=429）
- **M2** 一轮 pending+settled 各记一次账（300 记成 600）→ 终态按差额记一次
- **M3** 403 被标 expired → 只有 401 才 expired
- **M4** 桥接响应 usage 全 0 → 透传上游真实 usage（流式补 usage 帧）
- **M5** 非流式截断静默当完整回答 → 与流式同口径 504
- **M6** 作歌轮/下载无自有超时 → 报价/追问 180s、确认/状态 15s、下载 30s；取消 499 与自有超时 504 分流
- **M7** 确认追问注入「轻快纯音乐」假设 → 中性追问
- **M8** 忽略宿主注入 fetch → `options.fetch` 优先（未注入时动态读 globalThis.fetch，单测 mock 仍生效）
- **M9** 429 不透传 Retry-After → 透传（上限 60s），冷却命中也带
- **M10** AGENTS.md 裸 NUL 字节 → 字面文本；**L8** 缺 accountId 预检 + CDN 错误页 MIME 防护；**L9** 洞察月份按北京时间
- 单测 95/95（新增 S1/L8/M7/M5/M2 五条回归）；重载后网关对话 200（「加固」），额度卡正常

## 0.1.9

### Added —— 本地工具桥（agent 模式）
- **MusicBuddy 现在能真正操作本地文件**。上游是封闭 agent、完全忽略客户端 tools、只回文本，
  所以插件补了翻译层：客户端带工具（DSH agent）时，把工具清单写进 `system_prompt` 并约定
  动作格式 `{"tool":"名称","args":{…}}`；上游回复的文本动作被解析成**标准 OpenAI tool_calls**
  （finish_reason: tool_calls）交回宿主执行，宿主把工具结果回传后插件把**合并后的工具结果**
  （而非原始请求）发给模型继续 ⇒ 不死循环。权限、审批、沙箱、差异展示全部留在 DSH 原有机制，
  插件自身不碰文件系统。纯聊天（不带 tools）不受影响。卡片开关：本地工具桥（默认开）。
- 实测路径（桩上游）：带工具请求 → `tool_calls`（名字取自客户端真实定义，幻觉工具名丢弃）；
  工具结果回传 → 普通总结答复；纯聊天 → 不注入桥接段。
- **真实上游端到端（2026-12-09，网关 + ds-v4.1-flash-official）**：
  ① 「用工具读取 package.json 告诉我 version」→ `finish_reason: tool_calls`，`read`，参数为正确绝对路径；
  ② 回传工具结果 → `finish_reason: stop`，正文「version 是 0.1.9（包名 magpie-musicbuddy）」。
  教训：动作约定只写 system_prompt 时模型不理会（回「无法读取本机磁盘路径」），
  必须同时附在**最后一条用户消息**里（上游每轮必读）才生效。

## 0.1.8

### Fixed —— 「模型用不了」：WAF 501 重试放大 + 误导性错误
- 真实对话连续 501（腾讯 WAF 风控页）被当普通 5xx 重试 ⇒ 同一请求撞两次风控；
  501 映射成 not_implemented、整页 HTML 抛给 agent ⇒ 连续撞墙 ⇒ magpie 自动置 off
  ⇒ 网关 0 模型。对照探针证明 501 与请求内容无关（system/tools 内容均 200）。
- 新增 `src/waf.mjs`：认页面特征串不认状态码；命中即冷却（30s 指数退避封顶 5min），
  冷却期内不打上游、直接返回 429 人话（`rate_limited`，宿主退避而非判死）；成功清零。
  `fetchWithRetry` 对 WAF 特征不重试。
- **彻底剥离客户端 tools**（上游忽略，转发只有代价）：请求体 ~7KB → ~300B。
- 实测：网关 DSH 形态请求（历史旧任务+末尾 tool+120 工具）200、无错位话术；单测 75/75。

## 0.1.7

### Fixed
- **「一对话就答非所问」：全量历史转发污染上游 agent**。用户说「继续修复这个任务」，
  MusicBuddy 却回「这轮没有你的实际请求，只有一条环境返回信息，我不会把它当成你的指令」，
  甚至接着演上一个会话的工程任务（输出「代理例外已写入」「已编辑 README +50 −30」）。
  - 根因：上游是**自带 agent 状态**的音乐助手，靠 `threadId` 维持自己的记忆，
    **每轮只取 `messages` 的最后一条**当作「当前用户消息」。而 `openaiToAgui` 把客户端
    全量历史原样转发，并把 `role:"tool"` 转成 `role:"user"`。agent 循环里请求末尾几乎总是
    工具/环境返回，于是那些被当成用户输入 ⇒ 模型判定「用户没说话」；历史里别的任务也被
    带进来 ⇒ 模型接着演那个任务。发全量历史对上游零收益（它只读最后一条），只有污染。
  - 修复：只发**最后一条 `role==="user"` 的原生用户输入**；完全没有 user 消息时退化为
    最后一条非 system 消息并标注 `【工具…返回】` 来源。
- **超长 system_prompt 诱发误判**。上游有自己的 prompt，不执行客户端工程规则（实测它会
  明说「不会把它当成你的指令」）；DSH 的 system 动辄数万字符，全量塞进 `state.system_prompt`
  会挤占上下文并诱发「这是文件更新提示」式误判。现截断到 `MAX_SYSTEM_PROMPT_CHARS = 4000`。

### 实测（2026-12-09，真实凭据 account 5491001）
- 构造 DSH 真实形态：巨大 system + 历史含旧工程任务 + 末尾 `role:"tool"` 返回 + 120 个工具。
- 修复后映射：`messages` 1 条 = `帮我写一首关于夏天的歌`；`tools` 64；`system_prompt` 2095 字符。
- 上游 `HTTP 200`，聚合正文 48 字符、`finish_reason: stop`：
  「我先查看从零开始作歌的完整流程，再和你确认这首歌的方向。请在意图确认卡中完成选择，选好后我继续。」
- 错位话术（没有你的实际请求 / 环境返回信息 / 文件更新提示）**全部消失**。
- 单测 72/72 通过（+4：末尾工具返回仍取真用户输入、不带历史旧任务、system 截断、无 user 时退化标注）。

## 0.1.6

### Fixed
- **「一对话就 400」：tools 全量转发撞上游硬上限 64**。上游 `/api/agui/chat` 对 `tools`
  有硬上限，第 65 个直接整轮 400：
  `{"type":"invalid_request","message":"tools 数量不能超过 64"}`。
  DSH 这类 agent 带 MCP（browser-use / calc / magpie-* / windows-mcp / rea_* …）时工具常
  100+ 个，`openaiToAgui` 原来原样全量转发 ⇒ 每一轮都必 400、对话完全不可用。
  现在按序截断到 64（`MAX_UPSTREAM_TOOLS`）。
  - 实测边界：tools=63/64 → 200；65 → 400；100 → 400。messages 无同类限制（200 轮仍 200）。
  - 修复后实测：输入 65/120/200 个工具 → 转发 64 → 全部 200。
  - +1 单测（截断与顺序、不超限时原样保留），共 68/68 通过。
  - 备注：上游本身忽略客户端工具（只跑它自己的 skill_load/websearch），截断不损失真实能力。

## 0.1.5

### Added
- **自动签到：插件代领每日登录积分，无需验证码/App**。逆向官网 JS 发现 App/网页每次启动
  都会 `POST /openapi/musicbuddy/api/session/bootstrap`，服务端据此记一次登录并发当日
  `DAILY_LOGIN` 积分。插件持有有效 token，checkin 现在：先查今日流水（幂等，已签跳过），
  未签则调 bootstrap 触发发放，再查流水实证到账才回 `done` + credit；仍未到账如实回
  `captcha`，不虚报。
  - 实测 2026-12-09（账号 5491001）：调前今日无入账、余额 9886；调 bootstrap 后新增
    「每日登录MusicBuddy赠送 +1000」@00:50:23，余额 10886。
  - +3 单测（bootstrap→到账→done / 已签幂等不重复调 / bootstrap 登录失效→inactive），
    共 67/67 通过。

## 0.1.4

整合发布：把 PR #2（Zey0829，原标 0.2.0）的契约合规与正确性修复并入 0.1.3 主线，
保留 0.1.3 的倍率 badge（rate 字段）、X-Account-Id 全链路透传与 401 分流。
版本号按主线顺序取 0.1.4，不跳号。

### Fixed（整合期）
- **旧账号凭据（0.1.2 及更早）不再被误判成「缺 X-Account-Id」**。那些记录的
  `accountId` 只在顶层、`metadata` 里没有；PR 新版只读 `metadata.accountId`，
  导致本机有效登录态在整合后报「缺账号 ID」、`quota musicbuddy` 返回 error。
  修复：`credsOf` 回退链补上顶层 `auth.accountId`。64 单测（+2 迁移回归）通过。

## 0.2.0

### Fixed
- **缺少或错误的 `X-Account-Id` 不再被报成「登录失效」**。`/user/info` 不需要这个头，所以
  token 对、账号 ID 空或错时它照样 200，而随后每个 AG-UI 请求都是 401。旧代码把 HTTP 401
  一律判成 `expired`，账号被标记、用户被送去重登——而重登拿到的 token 一样缺这个头，永远修不好。
  现在按 401 的响应体分流：`missing_account_id`（400，附可执行的下一步）。
- **`verifyToken` 现在会验账号 ID 本身**。给定 accountId 时再打一次 `points/current`
  （这个端点确实要求该头），验不过当场拦下。只验 `/user/info` 会放行「登录成功但发不出消息」的登录态。
- **断流不再伪装成正常结束**。上游没发 `RUN_FINISHED` 就断开时，旧代码翻成
  `finish_reason: "stop"`，agent 以为答完了。现在发错误帧：`upstream_timeout` / `status 504`，
  并说明是否收到过内容。
- **`completion_tokens` 不再恒为 0**。上游只报 `usedInputTokens`，输出侧按收到的文本估算，
  源码里写明这是估计值、不是上游事实。报 0 会让 agent 的上下文记账只算输入。
- **`expires` 改为 0**。MusicBuddy 没有 refresh 端点，写未来时间会让宿主按 30s→30min 退避
  反复调一个永远返回 `undefined` 的续期。
- **音乐类模型（`category: "music"`）不再进 chat 列表**。`tme-standard` / `mureka_9.5` /
  `mureka_8` 走的是作歌端点，选中即报错。平台目录 15 条 / 10 个唯一 id，能聊天的是 7 个。
- **`costMultiplier` 统一转数字**。字符串会让宿主把 `rate` 当非法值丢掉，倍率胶囊变空。
- **`metrics` 按数组读**。平台返回的是 `[{label, value}]`，旧代码读 `metrics.contextWindow`
  永远是 undefined。

### Added
- `auth.checkin`：如实回 `inactive`（平台无独立签到端点，每日积分在登录时自动发放）。
- `auth.action`：卡片两个按钮，`points` 读消费明细、`invite` 开邀请页。
  消费明细字段为 `data.items[].{title, pointDelta, balanceAfter, occurredTime}`。
- `auth.import`：从文件导入账号，接受 `token<TAB>accountId` 行或 JSON 数组。
- `registry-entry.json`、`src/errors.mjs`（状态码 + code + message 三件齐全）、`CHANGELOG.md`、标准 MIT `LICENSE`。
- `scripts/contract-diff.mjs`：magpie 升级后比对内嵌插件契约有无变化。
- CI：单测 + 语法检查 + 模块可加载。

### Changed
- 模型条目同时写两套形状：config 路径读 `limit.context` / `limit.output`，
  `provider.models` 路径原样当 Model 用。1,048,576 的窗口与 `rate` 倍率现在能到模型列表。
- 积分报成钱包型窗口（`balance`，无 `used` / `limit`），不再画永远「剩余 100%」的假进度条。
  冻结积分单独一条窗口（它会在某时解冻，与余额不是同一笔钱）。
- `plan` 读 `/user/info` 的 `vipName`（实测「免费版」），不再是兜底字符串。
- `maxConcurrency` 2 → 8（站点账号行显示的额度）。
- 会话缓存的键锚在 `accountId + 会话 id` 上（旧键用 token 前缀 + 会话 id，重登后旧条目永不淘汰）；
  上限 500 条、30 分钟 TTL；重登时清掉该账号的 thread。
- 浏览器登录的清理在 Windows 用 `taskkill /T /F`：`child.kill()` 只结束启动器，
  Chromium 子进程会活下来占住 profile 目录。

### Removed
- 自持备份 `~/.cache/magpie/musicbuddy-auth-*.json`。那个目录属于 magpie（插件只读），
  且它在 `plugin-auth.json` 之外多留一份明文 token，退出登录清不掉。
- 未使用的导入与常量（`SESSION_TTL_MS`、`readBackup`、`P_POINTS_RULES`、`P_REFERRAL_OVERVIEW`）。

### Not verified
- 工具调用链路：上游接受客户端 `tools`，但不注入模型提示（实测传 `get_weather` 后模型
  仍只调服务端自己的工具）。插件声明 `tool_call: false`，不把服务端工具事件翻成 `tool_calls`。
- 附件通道：AG-UI 是否接受图片内容块未做探针。
- 超长会话下的缓存淘汰。

### 合并上游 main（0.1.1~0.1.3）

从上游吸收：
- **计费账本**：`recordBilling` / `billingSnapshot` / `chargedPointsOf`，从
  `musicbuddy.run_billing_summary` 事件读真实 `chargedPoints`，写进
  `usage.charged_points` 与 `billing_status`。账本挂 `globalThis` ——
  宿主可能在同一进程加载两份插件模块，模块级变量会分裂。
- **SSE 看门狗只认真实 data 帧续期**：纯心跳也会让 `read()` 返回，按字节续期的话，
  上游挂死但持续发心跳的流永远不会触发看门狗。
- **提前 break 时取消底层流**：不留半开连接，否则上游继续算、继续扣积分。
- **`checkin` 改为核实真实入账**：读消费流水找北京时间今天的「每日登录」GRANT，
  有就回 `done` 带真实数额，没有回 `captcha` 提示去官网登录一次。
- **并发会话去重**：同一会话的多条请求同时进来只建一个上游会话。
- 新常量 `P_POINTS_REWARD_RULES` / `P_POINTS_EXPIRATIONS` / `P_REFERRAL_BIND` /
  `CAMPAIGN_KEY` / `EXPIRED_CODES` / `isExpiredCode` / `SSE_BODY_IDLE_MS` /
  `THREAD_CACHE_TTL_MS` / `THREAD_CACHE_MAX`。
- 401 的账号头投诉正则宽化，中英文两种写法都认。
- 采用上游的官方 PNG 图标。

保留本分支（上游仍缺）：内容压成字符串、工具历史压进正文、无 sessionID 时按首条
消息哈希分会话、今日消耗进度条、厂商 family 分组、错误词表与脱敏、取消信号全链路、
`Retry-After`、非 chat 端点回 501、`expires: 0`、删除自持备份、scripts 与 CI。

## 0.1.0
- 首个可用版本：浏览器/粘贴登录、AG-UI 对话、模型目录、积分余额。
