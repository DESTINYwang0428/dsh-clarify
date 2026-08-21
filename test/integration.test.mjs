// dsh-clarify 集成测试：模拟 Cordis ctx 启动插件，走真实 HTTP 请求验证 API。
// 运行：node test/integration.test.mjs

import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

// 让插件设置写到临时目录
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clarify-int-'))

const mod = await import('../plugin/dsh-clarify.mjs')
const plugin = mod.default

// ---- 构建一个真正起 HTTP server 的模拟 webServer ----
const server = http.createServer((req, res) => {
  for (const route of routes) {
    if (route.path === new URL(req.url, 'http://x').pathname) {
      route.handler(req, res)
      return
    }
  }
  res.writeHead(404); res.end('not found')
})

const routes = []
const disposers = []
// mock 凭据：默认有 key；测试可切换为无 key（避免真实 LLM 网络调用）
let mockKeyValue = 'sk-test-DEEPSEEK_API_KEY'
const fakeCtx = {
  webServer: {
    register: (r) => { routes.push(r); const d = () => { const i = routes.indexOf(r); if (i >= 0) routes.splice(i, 1) }; disposers.push(d); return d },
    tapIndex: (fn) => { const d = () => {}; disposers.push(d); return d },
  },
  credentials: { resolve: async (name) => mockKeyValue ? { value: mockKeyValue } : null },
  on: () => () => {},
  effect: (fn) => { disposers.push(fn) },
}

await plugin.apply(fakeCtx)

function post(p, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {})
    const req = http.request({ port: server.address().port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let out = ''
      res.on('data', (c) => out += c)
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out || '{}') }))
    })
    req.on('error', reject)
    req.end(data)
  })
}
function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ port: server.address().port, path: p }, (res) => {
      let out = ''
      res.on('data', (c) => out += c)
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(out || '{}') }) } catch (e) { resolve({ status: res.statusCode, body: out }) } })
    }).on('error', reject)
  })
}

await new Promise((r) => server.listen(0, r))

let passed = 0, failed = 0
function check(name, fn) {
  try { fn(); passed++; console.log('  ✓ ' + name) }
  catch (err) { failed++; console.error('  ✗ ' + name + '\n    ' + String(err.message || err).split('\n').join('\n    ')) }
}

console.log('== HTTP API ==')

check('GET /dsh-clarify/api/settings 返回默认设置', async () => {
  const r = await get('/dsh-clarify/api/settings')
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.equal(r.body.settings.maxQuestions, 6)
  assert.equal(r.body.settings.hasApiKey, true, 'mock credentials 提供 key')
})

check('POST /dsh-clarify/api/settings 保存设置', async () => {
  const r = await post('/dsh-clarify/api/settings', { llmEnabled: true, model: 'deepseek-reasoner' })
  assert.equal(r.body.ok, true)
  const g = await get('/dsh-clarify/api/settings')
  assert.equal(g.body.settings.llmEnabled, true)
  assert.equal(g.body.settings.model, 'deepseek-reasoner')
})

check('POST /dsh-clarify/api/analyze 规则检测', async () => {
  const r = await post('/dsh-clarify/api/analyze', { text: '帮我弄一下这个数据' })
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  assert.ok(r.body.missingCount >= 3)
  assert.ok(Array.isArray(r.body.questions))
  assert.ok(r.body.questions[0].id && r.body.questions[0].text)
})

check('POST /dsh-clarify/api/analyze 缺 text 返回 400', async () => {
  const r = await post('/dsh-clarify/api/analyze', {})
  assert.equal(r.status, 400)
})

check('POST /dsh-clarify/api/refine 本地模板生成', async () => {
  const r = await post('/dsh-clarify/api/refine', {
    text: '帮我处理数据',
    answers: { goal: '清洗 CSV', input: 'raw.csv' },
    useLLM: false,
  })
  assert.equal(r.status, 200)
  assert.equal(r.body.llm, false)
  assert.ok(r.body.result.includes('# 任务'))
  assert.ok(r.body.result.includes('清洗 CSV'))
})

check('POST /dsh-clarify/api/refine useLLM=true 且无 key 回退本地', async () => {
  // 模拟无凭据环境：mock 凭据返回 null + apiKey 清空
  mockKeyValue = null
  await post('/dsh-clarify/api/settings', { apiKey: '' })
  const r = await post('/dsh-clarify/api/refine', { text: '帮我处理数据', answers: {}, useLLM: true })
  assert.equal(r.status, 200)
  assert.equal(r.body.llm, false)
  assert.ok(r.body.result.includes('# 任务'))
  mockKeyValue = 'sk-test-DEEPSEEK_API_KEY'
})

check('POST /dsh-clarify/api/refine 缺 text 返回 400', async () => {
  const r = await post('/dsh-clarify/api/refine', {})
  assert.equal(r.status, 400)
})

check('GET /dsh-clarify/client.js 返回脚本', async () => {
  const r = await get('/dsh-clarify/client.js')
  assert.equal(r.status, 200)
  assert.ok(r.body.includes('__dshClarifyLoaded'))
})

check('未知路由返回 404', async () => {
  const r = await get('/dsh-clarify/nope')
  assert.equal(r.status, 404)
})

server.close()
for (const d of disposers) { try { d() } catch (e) {} }
fs.rmSync(process.env.DSH_HOME, { recursive: true, force: true })

console.log('')
console.log(passed + ' passed, ' + failed + ' failed')
process.exit(failed > 0 ? 1 : 0)
