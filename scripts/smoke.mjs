// scripts/smoke.mjs — 真机冒烟（需网关已登录 musicbuddy）。
// 默认零 token：本地指令路由探针（Get-Date → pwsh tool_calls，usage 全 0），不打上游、不扣费。
// 加 --paid 再发一条最省文本模型的付费 sanity（倍率 0.1，约 26K 输入 token）。
// 用法：node scripts/smoke.mjs [--paid]；退出码 0=通过 1=失败。
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const GATEWAY = process.env.MAGPIE_GATEWAY ?? "http://127.0.0.1:3425/v1"
const MODEL = "musicbuddy/ds-v4.1-flash-official"
const paid = process.argv.includes("--paid")

const settingsPath = join(homedir(), ".config", "magpie", "settings.json")
let key
try {
  key = JSON.parse(readFileSync(settingsPath, "utf8")).lanKey
} catch (e) {
  console.error(`读不到 lanKey（${settingsPath}）：${e.message}`)
  process.exit(1)
}
if (!key) { console.error("settings.json 无 lanKey"); process.exit(1) }

const tools = [
  { type: "function", function: { name: "pwsh", description: "run powershell", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
]

const post = async (body) => {
  const r = await fetch(`${GATEWAY}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  })
  const doc = await r.json().catch(() => ({}))
  return { status: r.status, doc }
}

let fail = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  " + detail : ""}`)
  if (!ok) fail++
}

// 1) 零 token 本地路由：Get-Date 应合成 pwsh tool_calls，usage 全 0（不打上游）
{
  const t0 = Date.now()
  const { status, doc } = await post({ model: MODEL, stream: false, tools, messages: [{ role: "user", content: "跑一下 Get-Date" }] })
  const tc = doc.choices?.[0]?.message?.tool_calls ?? null
  const usage0 = (doc.usage?.total_tokens ?? -1) === 0
  check("本地路由 Get-Date", status === 200 && usage0 && tc?.[0]?.function?.name === "pwsh",
    `HTTP ${status} ${Date.now() - t0}ms usage.total=${doc.usage?.total_tokens} tool=${tc?.[0]?.function?.name ?? "null"}`)
}

// 2) 可选付费 sanity：最省文本模型一句话，验 finish=stop + 正文非空 + usage>0
if (paid) {
  const t0 = Date.now()
  const { status, doc } = await post({ model: MODEL, stream: false, messages: [{ role: "user", content: "用一句话介绍海洋" }] })
  const text = String(doc.choices?.[0]?.message?.content ?? "")
  const ok = status === 200 && doc.choices?.[0]?.finish_reason === "stop" && text.length > 0 && (doc.usage?.total_tokens ?? 0) > 0
  check("付费 sanity", ok, `HTTP ${status} ${Date.now() - t0}ms finish=${doc.choices?.[0]?.finish_reason} usage.total=${doc.usage?.total_tokens} 正文${text.length}字`)
} else {
  console.log("SKIP  付费 sanity（加 --paid 启用，约 26K 输入 token）")
}

console.log(fail === 0 ? "冒烟通过" : `冒烟失败 ${fail} 项`)
process.exit(fail === 0 ? 0 : 1)