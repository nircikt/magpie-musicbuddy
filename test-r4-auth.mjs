// Round 4 regression: real source, local mocks only; no paid upstream calls.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { syncBuiltinESMExports } from 'node:module'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { cdpToken, browserTokenLogin, probeAfterCdpError, profileBrowserPids } from './src/browser-login.mjs'
import * as INS from './src/insights.mjs'
import { todayConsumption, dailyUsageWindow } from './src/daily-usage.mjs'
import { resetWafForTest, wafCooldownRemaining } from './src/waf.mjs'

const json = data => new Response(JSON.stringify({ code: '0', data }))
const blocked = () => new Response('<script src="https://waf.tencent.com/501page.html"></script>', { status: 501 })
const day = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
afterEach(() => resetWafForTest())

class MockWS extends EventTarget {
  static storage = {}
  static failToken = false
  constructor(url) { super(); this.url = url; queueMicrotask(() => this.dispatchEvent(new Event('open'))) }
  send(raw) {
    const msg = JSON.parse(raw)
    if (msg.params.expression.includes('localStorage') && MockWS.failToken) {
      MockWS.failToken = false
      queueMicrotask(() => this.dispatchEvent(new Event('close')))
      return
    }
    const value = msg.params.expression.includes('localStorage') ? runInNewContext(msg.params.expression, {
      localStorage: { getItem: key => MockWS.storage[key] ?? null }, location: { href: 'https://www.musicbuddy.cn/app' },
    }) : true
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: msg.id, result: { result: { value } } }) })))
  }
  close() {}
}

test('r4: cdpToken executes real expression and rejects boolean/array/object IDs', async () => {
  const orig = globalThis.WebSocket
  globalThis.WebSocket = MockWS
  try {
    for (const [id, expected] of [[true, ''], [false, ''], [[42], ''], [[], ''], [{}, ''], [null, ''], ['', ''], [' ', ''], [42, '42'], [' 42 ', '42'], [1.5, ''], [-1, ''], [Number.MAX_SAFE_INTEGER + 1, '']]) {
      MockWS.storage = { musicBuddyHeaderToken: 'fixture-token', 'musicBuddyHeaderToken:account': JSON.stringify({ accountId: id, token: 'fixture-token' }) }
      assert.equal((await cdpToken('ws://fixture')).accountId, expected, JSON.stringify(id))
    }
    MockWS.storage['musicBuddyHeaderToken:account'] = JSON.stringify({ accountId: 42, token: 'other' })
    assert.equal((await cdpToken('ws://fixture')).accountId, '')
  } finally { globalThis.WebSocket = orig }
})

test('r4: CDP error re-probes HTTP for exitCode 0 handoff and live target', async () => {
  for (const exitCode of [null, 0]) {
    const got = await probeAfterCdpError({ port: 1, pageWs: 'dead', exitCode, listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'live' }] })
    assert.deepEqual(got, { dead: false, retargeted: true, pageWs: 'live' })
    assert.equal((await probeAfterCdpError({ port: 1, pageWs: 'same', exitCode, listPages: async () => [] })).dead, false)
  }
  assert.equal((await probeAfterCdpError({ exitCode: 0, listPages: async () => { throw new Error('offline') } })).dead, true)
  assert.equal((await probeAfterCdpError({ exitCode: null, listPages: async () => { throw new Error('offline') } })).dead, false)
})

test('r4: cleanup profile match is exact, browser-only, quoted and slash-normalized', () => {
  const p = 'C:\\Temp\\musicbuddy-login-abc'
  const rows = [
    { pid: 10, name: 'chrome.exe', commandLine: 'chrome.exe --user-data-dir="C:\\Temp\\musicbuddy-login-abc"' },
    { pid: 11, name: 'msedge.exe', commandLine: 'msedge.exe --user-data-dir=C:/Temp/musicbuddy-login-abc/' },
    { pid: 12, name: 'chrome.exe', commandLine: 'chrome.exe --user-data-dir=C:\\Temp\\musicbuddy-login-abcd' },
    { pid: 13, name: 'chrome.exe', commandLine: 'chrome.exe --user-data-dir=C:\\Users\\fixture\\profile' },
    { pid: 14, name: 'powershell.exe', commandLine: 'powershell.exe --user-data-dir="C:\\Temp\\musicbuddy-login-abc"' },
    { pid: 15, name: 'chrome.exe', commandLine: 'chrome.exe --other-user-data-dir=C:\\Temp\\musicbuddy-login-abc' },
    { pid: 16, name: 'chrome.exe', commandLine: 'chrome.exe --user-data-dir="C:\\Temp\\musicbuddy-login-abc"suffix' },
  ]
  assert.deepEqual(profileBrowserPids(rows, p), [10, 11])
  assert.deepEqual(profileBrowserPids(rows, ''), [])
})

test('r4: browserTokenLogin exitCode 0 + transient CDP failure recovers and cleans only its profile', async () => {
  const origWS = globalThis.WebSocket, origSpawn = childProcess.spawn, origExec = childProcess.execFileSync
  let profile, lists = 0
  const kills = []
  const server = http.createServer((req, res) => {
    lists++
    res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: lists === 1 ? 'ws://old' : 'ws://new' }]))
  })
  globalThis.WebSocket = MockWS
  MockWS.storage = { musicBuddyHeaderToken: 'fixture', 'musicBuddyHeaderToken:account': '{"accountId":42,"token":"fixture"}' }
  MockWS.failToken = true
  childProcess.spawn = (_exe, args) => {
    profile = args.find(a => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
    server.listen(Number(args.find(a => a.startsWith('--remote-debugging-port=')).split('=')[1]), '127.0.0.1')
    const child = new EventEmitter(); child.pid = 987654321; child.kill = () => {}
    queueMicrotask(() => child.emit('exit', 0))
    return child
  }
  childProcess.execFileSync = (exe, args) => {
    if (exe === 'powershell.exe') return JSON.stringify([
      { pid: 20001, name: 'chrome.exe', commandLine: `chrome.exe --user-data-dir="${profile}"` },
      { pid: 20002, name: 'chrome.exe', commandLine: `chrome.exe --user-data-dir="${profile}-other"` },
      { pid: 20003, name: 'powershell.exe', commandLine: `powershell.exe --user-data-dir="${profile}"` },
    ])
    kills.push(args)
    return ''
  }
  syncBuiltinESMExports()
  try {
    const got = await browserTokenLogin({ url: 'https://www.musicbuddy.cn', browser: { path: 'mock-browser' }, timeoutMs: 6000, onCapture: async r => {
      assert.equal(r.accountId, '42'); return { done: true, result: 'recovered' }
    } })
    assert.deepEqual(got, { result: 'recovered' })
    assert.ok(lists >= 2)
    assert.equal(existsSync(profile), false)
    if (process.platform === 'win32') {
      assert.ok(kills.some(a => a.includes('20001')))
      assert.ok(!kills.some(a => a.includes('20002') || a.includes('20003')))
    }
  } finally {
    globalThis.WebSocket = origWS; childProcess.spawn = origSpawn; childProcess.execFileSync = origExec; syncBuiltinESMExports()
    server.closeAllConnections?.(); await new Promise(r => server.close(r))
  }
})

test('r4: insights GET WAF records cooldown and subsequent requests are suppressed', async () => {
  resetWafForTest()
  let calls = 0
  const fetchImpl = async () => { calls++; return blocked() }
  await assert.rejects(INS.hotspotTopics({ token: 'fixture', fetchImpl }), /WAF/)
  assert.equal(calls, 1)
  assert.ok(wafCooldownRemaining() > 0)
  for (const fn of [INS.referralProgress, INS.hotspotTopics, INS.worksOverview, INS.messagesDigest, INS.toolPrices, INS.claimReferralRewards]) {
    await assert.rejects(fn({ token: 'fixture', fetchImpl }), /WAF/)
  }
  assert.equal(calls, 1)
})

test('r4: insights POST WAF stops second claim and does not repeat requests', async () => {
  resetWafForTest()
  const calls = []
  await assert.rejects(INS.claimReferralRewards({ token: 'fixture', fetchImpl: async (_u, init) => { calls.push(init.method); return blocked() } }), /WAF/)
  assert.deepEqual(calls, ['POST'])
})

test('r4: messagesDigest limits unread entries to 20 and clips each key', async () => {
  resetWafForTest()
  const data = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${String(i).padStart(3, '0')}_${'x'.repeat(1000)}`, '0002']))
  const text = await INS.messagesDigest({ fetchImpl: async u => json(String(u).includes('realtime-unread') ? data : []) })
  assert.equal((text.match(/key\d{3}/g) ?? []).length, 20)
  assert.ok(text.length < 1000)
  assert.ok(!text.includes('0002'))
})

test('r4: toolPrices limits 20 items, clips name, strict numeric prices', async () => {
  resetWafForTest()
  const data = Array.from({ length: 100 }, (_, i) => ({ toolName: 'x'.repeat(1000), pointCost: i === 0 ? true : i === 1 ? [42] : '000300' }))
  const text = await INS.toolPrices({ fetchImpl: async () => json(data) })
  assert.equal(text.split('\n').length, 20)
  assert.ok(text.split('\n').every(s => s.length < 100))
  assert.ok(!text.includes('true') && !text.includes('000300'))
  assert.equal((text.match(/\?/g) ?? []).length, 2)
})

test('r4: daily strict deltas skip booleans arrays whitespace, preserve numbers', async () => {
  resetWafForTest()
  const deltas = [true, false, [], [-5], {}, null, undefined, '', ' ', NaN, Infinity, -3, '-4']
  const got = await todayConsumption('fixture', '42', { fetchImpl: async () => json({ items: deltas.map(pointDelta => ({ occurredTime: day() + ' 12:00:00', entryType: 'DEDUCTION', pointDelta })) }) })
  assert.equal(got.spent, 7); assert.equal(got.count, 2)
})

test('r4: daily window strict numeric inputs do not invent missing amounts', () => {
  for (const v of [true, false, [], [5], {}, null, undefined, '', ' ', NaN, Infinity]) {
    assert.equal(dailyUsageWindow({ spent: 10, balance: v }), null)
    assert.equal(dailyUsageWindow({ spent: v, balance: 100 }), null)
  }
  assert.equal(dailyUsageWindow({ spent: '10', balance: '90' }).amount, 10)
  assert.equal(dailyUsageWindow({ spent: '10', balance: '90' }).used, 0.1)
})

test('r4: daily WAF is recorded, cooldown suppresses refresh requests', async () => {
  resetWafForTest()
  let calls = 0
  const fetchImpl = async () => { calls++; return blocked() }
  assert.equal(await todayConsumption('fixture', '42', { fetchImpl }), null)
  assert.ok(wafCooldownRemaining() > 0)
  assert.equal(await todayConsumption('fixture', '42', { fetchImpl }), null)
  assert.equal(calls, 1)
})

test('r4: edited source files contain no replacement characters or private num copy', () => {
  for (const path of ['src/browser-login.mjs', 'src/insights.mjs', 'src/daily-usage.mjs', 'test-r4-auth.mjs']) {
    const src = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.ok(!src.includes(String.fromCharCode(0xfffd)), path)
  }
  assert.ok(!/const num\s*=/.test(readFileSync(new URL('src/insights.mjs', import.meta.url), 'utf8')))
})
