// dsh-clarify 插件 smoke 测试：验证规则引擎、指令组装、设置存取。
// 运行：node test/smoke.test.mjs

import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import {
  FACTORS,
  analyzeText,
  buildLocalInstruction,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  settingsFile,
} from '../plugin/dsh-clarify.mjs'

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log('  ✓ ' + name)
  } catch (err) {
    failed++
    console.error('  ✗ ' + name)
    console.error('    ' + String(err.message || err).split('\n').join('\n    '))
  }
}

console.log('== 规则表 ==')
check('FACTORS 包含 8 个要素', () => {
  assert.equal(FACTORS.length, 8)
  const ids = FACTORS.map((f) => f.id)
  assert.deepEqual(ids, ['goal', 'context', 'input', 'constraint', 'output', 'acceptance', 'priority', 'ambiguity'])
})

console.log('== analyzeText ==')

check('完整需求：全部要素 present', () => {
  const text = '帮我写一个 Python 脚本，统计 /Users/me/project 目录下所有 .py 文件的代码行数，输出为 Markdown 表格，明天之前完成，需要测试通过'
  const r = analyzeText(text)
  assert.equal(r.ok, true)
  assert.equal(r.missingCount, 0)
  assert.equal(r.questions.length, 0)
})

check('模糊需求：检测出缺失要素', () => {
  const r = analyzeText('帮我弄一下这个')
  assert.ok(r.missingCount >= 3, 'expected >=3 missing, got ' + r.missingCount)
  assert.ok(r.questions.length > 0)
})

check('空洞输入：目标缺失', () => {
  const r = analyzeText('随便看看')
  const goal = r.factors.find((f) => f.id === 'goal')
  assert.equal(goal.present, false)
})

check('约束与验收检测', () => {
  const r = analyzeText('尽快把那个脚本改好，必须用 Python 3，跑通才算完成')
  const constraint = r.factors.find((f) => f.id === 'constraint')
  const acceptance = r.factors.find((f) => f.id === 'acceptance')
  assert.equal(constraint.present, true)
  assert.equal(acceptance.present, true)
})

check('maxMissing 截断', () => {
  const r = analyzeText('嗯，弄一下', { maxMissing: 2 })
  assert.ok(r.questions.length <= 2)
  assert.equal(r.truncated, true)
})

check('questions 带 stable id', () => {
  const r = analyzeText('帮我弄一下这个')
  for (const q of r.questions) {
    assert.ok(typeof q.id === 'string' && q.id.length > 0)
    assert.ok(typeof q.text === 'string' && q.text.length > 0)
  }
})

check('空文本处理', () => {
  const r = analyzeText('   ')
  assert.equal(r.ok, true)
  assert.equal(r.text, '')
})

console.log('== buildLocalInstruction ==')

const orig = '帮我处理一下数据'
const answers = {
  goal: '写一个 Python 脚本清洗 CSV 数据',
  context: '数据在 /Users/me/data/raw.csv，是销售流水',
  input: '读取 raw.csv',
  constraint: '只清洗，不改变原始文件，用 pandas',
  output: '输出清洗后的 CSV 和一份清洗说明文档',
  acceptance: '清洗后数据无空值、格式统一',
  priority: '一般，今天内完成',
  ambiguity: '',
}

check('全部回答：紧凑指令', () => {
  const out = buildLocalInstruction(orig, answers)
  assert.ok(out.includes('# 任务'))
  assert.ok(out.includes('写一个 Python 脚本清洗 CSV 数据'))
  assert.ok(out.includes('- 输出形式：输出清洗后的 CSV 和一份清洗说明文档'), '要素用单行列表')
  assert.ok(out.includes('待确认：歧义与指代'), '跳过的歧义要素在待确认行')
  // token 精简：一行一个要素，无 ## 多行标题
  assert.ok(!out.includes('## '), '紧凑格式不使用 ## 标题')
})

check('无回答：输出原始需求 + 待确认清单', () => {
  const out = buildLocalInstruction('帮我弄一下', {})
  assert.ok(out.includes('# 任务'))
  assert.ok(out.includes('待确认'))
  assert.ok(out.includes('目标与动作'))
})

check('部分回答：只输出回答的要素', () => {
  const out = buildLocalInstruction(orig, { goal: '写脚本', output: 'CSV 文件' })
  assert.ok(out.includes('写脚本'))
  assert.ok(out.includes('CSV 文件'))
  assert.ok(!out.includes('读取 raw.csv'))
})

check('LLM 补充问题的回答进入指令', () => {
  const out = buildLocalInstruction(orig, {
    goal: '写脚本',
    'llm-1': '数据量约 10 万行，需要分批处理',
    'llm-2': '敏感字段需要脱敏',
  })
  assert.ok(out.includes('数据量约 10 万行，需要分批处理'))
  assert.ok(out.includes('敏感字段需要脱敏'))
})

check('只回答 LLM 问题也能生成', () => {
  const out = buildLocalInstruction(orig, { 'llm-1': '用户希望保留原文件备份' })
  assert.ok(out.includes('# 任务'))
  assert.ok(out.includes('用户希望保留原文件备份'))
})

console.log('== 设置存取 ==')

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-clarify-test-'))
const tmpFile = path.join(tmpDir, 'dsh-clarify.json')

check('缺省设置', () => {
  const s = loadSettings(tmpFile)
  assert.deepEqual(s, DEFAULT_SETTINGS)
})

check('保存并读取', () => {
  const r = saveSettings({ llmEnabled: true, model: 'deepseek-reasoner' }, tmpFile)
  assert.equal(r.ok, true)
  const s = loadSettings(tmpFile)
  assert.equal(s.llmEnabled, true)
  assert.equal(s.model, 'deepseek-reasoner')
  assert.equal(s.maxQuestions, 6, '未提供的字段保留默认值')
})

check('settingsFile 使用 DSH_HOME', () => {
  const f = settingsFile({ DSH_HOME: '/tmp/dsh-home-x' })
  assert.equal(f, '/tmp/dsh-home-x/dsh-clarify.json')
})

check('settingsFile 缺省使用 ~/.dsh', () => {
  const f = settingsFile({})
  assert.equal(f, path.join(os.homedir(), '.dsh', 'dsh-clarify.json'))
})

fs.rmSync(tmpDir, { recursive: true, force: true })

console.log('')
console.log(passed + ' passed, ' + failed + ' failed')
process.exit(failed > 0 ? 1 : 0)
