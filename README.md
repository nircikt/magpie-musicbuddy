# magpie-musicbuddy

把腾讯音乐 AI 创作平台 [MusicBuddy](https://www.musicbuddy.cn) 的对话能力接进 magpie，
让 Claude Desktop 这类宿主把 MusicBuddy 当成一个模型供应商来用。

**能干什么**：7 个聊天模型读写纯文本对话；3 个作歌模型走 `/v1/audio/speech` 出 mp3；
本地工具桥让 agent 模式真正操作本机文件；额度卡带积分/冻结/即将过期窗口与四个洞察按钮（邀请奖励走按钮，不进窗口）。
**不能干什么**：不收图片和文件进模型；不做 referral 绑定与自动领奖轮询；不碰支付/签约/实名。下面逐条写清。

## 能力边界

| 项 | 情况 |
|---|---|
| 输入 | 只接受纯文本。`message.content` 必须是非空字符串，传图片数组直接 400 |
| 附件 | 顶层 `attachments` 字段被上游**完全忽略**——传了图，模型明确回「没有附件节点」。插件把图片降级成一行占位文字 |
| 工具调用 | 上游忽略客户端 tools；0.1.9 起插件补**本地工具桥**：动作 JSON → 标准 OpenAI `tool_calls` 交宿主执行（卡片开关，默认开）。0.2.9 起再加**本地指令路由**：短消息里能直接解析出单目标本机意图（打开网页/读文件/列目录/跑命令）时，插件零上游零 token 自己合成 `tool_calls`，不吃上游人设；宁可漏判不可错判（长消息/音乐域/多目标/引号未闭合/缺工具一律放行走上游）。纯聊天不受影响 |
| 音乐生成 | 0.2.0 起支持：`tme-standard` / `mureka_9.5` / `mureka_8` 走 `/v1/audio/speech`，约 300 积分/首，确认提交即扣费不可撤销 |
| 签到 | 没有独立签到接口，每日积分在登录时自动发（`checkin` 钩子代调 bootstrap，只认流水实证） |

## 模型

平台目录 15 条、10 个唯一 id；同一个 id 会同时挂在 `text` 和 `lyrics` 两个类目下，按 id 去重后
能聊天的是 **7 个**（10 减 3 个 music 类作歌模型）。全部上下文窗口 1,048,576 tokens（上游
`context_usage_updated` 事件自报）；输出上限上游没有公布，插件按未知处理，不编数。

| 厂商 | 模型 | 单价倍数 |
|---|---|---|
| DeepSeek | DeepSeek V4.1 Flash | 0.1× |
| 智谱 | GLM-5.3 | 0.6× |
| 智谱 | GLM-5.3 Flash | 0.12× |
| 月之暗面 | Kimi-K3.1 Pro | 1.86× |
| 月之暗面 | Kimi-K2.8 Preview | 0.9× |
| 腾讯音乐 | 词海 | 0.1× |
| 腾讯音乐 | 文曲 | 0.1× |

**每次调用的输入 token 基线约 26,100。** 这部分是平台在服务端注入的自己的系统提示，不是插件加的，
发 1 个字也是这个数。后果有两个：1,048,576 的窗口里实际能用的少 26,100 左右；宿主看到的
`prompt_tokens` 一直偏大属于正常，不用去「优化」它。

## 作歌（/v1/audio/speech）

```bash
curl -s http://127.0.0.1:3425/v1/audio/speech -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"mureka_9.5","input":"一段轻快的钢琴纯音乐，60 秒"}' --output song.mp3
```

链路：建会话 → 报价轮（上游不给确认卡时最多追问两条）→ 确认卡 tool 回执
（values 裁到 `fields[].key`）→ `task_id` → `generation-status` 轮询（5s，封顶 10 分钟）→
`song_url` 直连下载（兜底 `audioContent`）。返回裸音频流，MIME 由前 12 字节判定。
**确认提交即冻结扣费（约 300 积分/首），不可撤销；全链路 POST 零重试。**
作歌模型 `output.text=false`，不会出现在 chat 选择器里。

## 额度卡洞察按钮

宿主只保留卡片**前 4 个**按钮，多声明的会被静默丢弃成死按钮，所以恰好声明这 4 个：

| 按钮 | id | 端点（只读，除领奖励） |
|---|---|---|
| 查消费明细 | `points` | `/api/points/consumptions` |
| 热点选题 | `hotspot` | `/api/hotspot-events*` + `/api/inspiration-center/prompt-templates` |
| 作品数据 | `works` | `/api/business-analysis/data-overview` / `promotion-overview` |
| 领邀请奖励 | `referral-claim` | `/api/referral/code/claim` + `milestone/claim`（**仅手点触发**） |

窗口：今日消耗进度、积分余额、冻结积分、即将过期（31 天）。邀请进度**不在窗口里**——
人数不是额度，画成进度条会显示「剩余 0 人」；邀请码与里程碑奖励由「领邀请奖励」按钮
手点读取/领取（`referral-claim`，按需调用，不在额度刷新里白读）。
**不做** referral bind（不可逆 + 链式互绑封号风险）、不做自动 claim 轮询。

## 登录

两种方式，任选一种：

**浏览器登录（推荐）**：插件拉起一个隔离的 Chromium，通过 CDP 读 localStorage，自动抓 token 和 accountId。

**粘贴令牌**：在 musicbuddy.cn 登录后 F12 → Application → Local Storage，复制两个键。

| 键 | 内容 |
|---|---|
| `musicBuddyHeaderToken` | 访问 token |
| `musicBuddyHeaderToken:account` | JSON，里面有 `accountId` |

**两个键都要。** 只给 token 时 `/user/info` 照样 200，但所有 AG-UI 对话和积分接口一律 401，
提示 `X-Account-Id 必须为正整数`。这个 401 不是 token 过期，重登不解决，是少了第二个键。

**手机号 + 验证码走不通。** 平台的 `sendByPhoneVerify` 强制要求腾讯滑块（aid `25204103`）的
`ticket` / `randstr`，实测回 code `010001`，纯接口调不了。

token 没有 refresh 端点，失效只能重登。插件因此不声明自动续期，免得宿主反复调一个永远不会成功的接口。

## 额度卡

- 主窗口是进度条「今日消耗 X / Y · 剩余 N%」，分母 = 当前余额 + 今日已消耗。
  每日送的 1000 分不作为分母——那是当天赠送的量，用户实际从累计余额里扣，拿它当分母会算出「已用 180%」。
- 积分余额单独一条窗口，看还剩多少。
- 冻结积分再单独一条：它会在某个时间点解冻，和余额不是同一笔钱。
- 卡片按钮就是上面那 4 个：`points` / `hotspot` / `works` / `referral-claim`，没有更多。
- 拿不到今日消耗时只显示余额，不编分母。

每日积分在登录时由服务端自动发放，规则来自 `/api/points/reward-rules`：
`DAILY_LOGIN` 1000 分/天，`FIRST_LOGIN` 10000 分/30 天。

## 安装

```powershell
magpie plugin add <此目录绝对路径>
magpie plugin login musicbuddy
magpie provider on musicbuddy
```

`magpie provider on musicbuddy` 是必做的一步，漏了会 404。另外，做过 `plugin off/on` 或重启过
magpie 之后，要再跑一次这条命令。

验证：

```powershell
magpie provider test musicbuddy
magpie providers
magpie quota musicbuddy --json
```

## 排错

| 现象 | 原因 | 怎么办 |
|---|---|---|
| 能读到余额，但对话 401 | token 过期 | 重登 |
| 读不到余额，但 `/user/info` 返 200 | 缺 `X-Account-Id` | 重登时连 `musicBuddyHeaderToken:account` 一起抓 |
| 对话返回 `safety_revoke`（内容「生成异常」） | 会话创建失败，`threadId` 为空 | 看日志里会话创建那一步 |
| 回答被截断，带 `upstream_timeout` | 上游的流断了 | 重试一次；反复出现看日志 |

先跑 `magpie quota musicbuddy --json`：能读到余额，说明 token 和 `X-Account-Id` 都有效，问题在后面几步。

## 开发自检

```powershell
node --test "test*.mjs"     # 全部单测（test.mjs / test-polish.mjs / test-r4*.mjs …），全 mock，不需要登录态
node scripts/check.mjs      # 语法/词表/文件卫生/manifest 自检；单测步自动发现根目录全部 test*.mjs
```

## 文件

| 文件 | 给谁看 |
|---|---|
| `README.md` | 用户（本文件） |
| `AGENTS.md` | 改插件的人，含协议事实与维护红线 |
| `CHANGELOG.md` | 版本变更 |
