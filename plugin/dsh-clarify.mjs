// dsh-clarify — 需求澄清优化插件（Natural Language → Agent-Ready Instruction）
//
// 能力：
//  1. 输入框旁「澄清」按钮：读取当前输入框中的自然语言需求，
//     用本地规则引擎检测缺失要素（目标/背景/输入材料/约束/输出形式/验收标准/优先级/歧义），
//     逐条生成反问问题，用户回答后组装成结构化、agent 可直接执行的指令。
//  2. 可选 LLM 增强：配置 DEEPSEEK_API_KEY（系统凭据或插件设置）后，
//     由 LLM 补充检测盲区并润色指令语句；未配置时纯本地规则也可用。
//  3. 一键回填输入框：生成结果可编辑预览，确认后回填，直接发送。
//
// 安装：把本文件复制到 profile 目录（如 ~/.dsh/profiles/web/），在
// ~/.dsh/profiles/web/cordis.patch.yml 的 insert 列表追加
//     - id: dsh-clarify-widget
//       name: ./dsh-clarify.mjs?v=1
// 然后重启 dsh web。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// ---------------------------------------------------------------------------
// 纯函数区（可被测试脚本 import 调用）
// ---------------------------------------------------------------------------

// ---- 要素检测规则表 -------------------------------------------------------
// 每个要素：id / 名称 / 检测函数（返回缺失原因或 null）/ 反问问题模板
// detect(text) 返回 { present: boolean, reason?: string }，present=false 时面板生成反问。

export const FACTORS = [
  {
    id: 'goal',
    title: '目标与动作',
    hint: '要做什么、达成什么结果',
    // 检测是否包含明确的动作动词 + 目标对象
    detect(text) {
      const hasAction = /(帮我|请|写|做|创建|新建|修改|修复|分析|统计|生成|转换|翻译|总结|整理|部署|测试|设计|实现|优化|删除|查找|搜索|列出|输出|检查|调试|重构|清理|下载|上传|安装|配置|启动|停止|监控|对比|比较|提取|合并|拆分|压缩|解密|加密|构建|编译|运行|导出|导入|备份|恢复)/.test(text)
      const hasObject = /[（(]?[一个|一份|一段|一些]?[^\s，。,.!?！？；;]{2,}/.test(text)
      return { present: hasAction && hasObject, reason: hasAction ? '' : '没有明确要做什么（缺少动作词）' }
    },
    question: '你希望我具体做什么？请用一句话说清目标（例如：写一个脚本统计项目代码行数）。',
  },
  {
    id: 'context',
    title: '背景与上下文',
    hint: '为什么做、在什么场景/项目里',
    detect(text) {
      const hasContext = /(因为|由于|目前|现在|我们|我们的|项目|背景|场景|情况|最近|之前|需求|客户|业务|公司|团队|任务来源|上下文|环境|目录|文件夹|仓库|代码库)/.test(text)
      const hasPath = /([A-Za-z]:\\|\/Users\/|\/home\/|\/root\/|~\/|\.\/|\.\.\/|C:\\|D:\\|[A-Za-z0-9_-]+\/[A-Za-z0-9_./-]+)/.test(text)
      return { present: hasContext || hasPath, reason: hasContext ? '' : '缺少背景信息（为什么做、在哪个项目/目录）' }
    },
    question: '这个任务的背景是什么？例如：在哪个项目/目录下进行？为什么需要做这件事？',
  },
  {
    id: 'input',
    title: '输入材料',
    hint: '需要读取哪些文件/数据/链接',
    detect(text) {
      const hasInput = /(文件|文档|数据|表格|图片|截图|链接|网址|URL|接口|API|日志|报告|代码|源码|依赖|配置|资料|素材|内容|输入|读取|查看|参考|基于|依据)/.test(text)
      const hasPath = /([A-Za-z]:\\|\/Users\/|\/home\/|\/root\/|~\/|\.\/|\.\.\/|[A-Za-z0-9_-]+\.[a-zA-Z0-9]{1,5}\b|https?:\/\/|@[A-Za-z0-9_./-]+)/.test(text)
      return { present: hasInput || hasPath, reason: hasInput ? '' : '没有提到需要读取或参考的任何输入材料' }
    },
    question: '需要我读取哪些文件、数据或链接作为输入？如果没有，请说「无需输入」。',
  },
  {
    id: 'constraint',
    title: '约束条件',
    hint: '时间/资源/技术栈/边界限制',
    detect(text) {
      const hasConstraint = /(必须|不能|不要|禁止|只|仅|限制|约束|条件|时间|截止|期限|之前|之前完成|以内|天内|小时内|小时内|尽快|尽量|优先|技术栈|语言|框架|版本|平台|系统|环境|内存|磁盘|大小|数量|预算|成本|性能|速度|安全|权限|合规|边界|范围|除外|除了|用\s*[A-Za-z\u4e00-\u9fa5]{2,})/.test(text)
      return { present: hasConstraint, reason: hasConstraint ? '' : '未提及任何约束条件（时间、技术栈、范围边界等）' }
    },
    question: '有什么约束或限制条件吗？例如：时间期限、指定语言/框架、不能动某些文件、范围边界等。',
  },
  {
    id: 'output',
    title: '输出形式',
    hint: '期望的交付物形式',
    detect(text) {
      const hasOutput = /(输出|返回|给出|生成|展示|报告|表格|JSON|Markdown|MD|文档|代码|脚本|命令|步骤|清单|摘要|总结|图表|图|URL|链接|文件|格式|列出|写|提交|交付|结果|答案|方案|建议|计划)/.test(text)
      return { present: hasOutput, reason: hasOutput ? '' : '没有说明期望的输出形式（代码/文档/表格/JSON/命令等）' }
    },
    question: '你期望我以什么形式交付结果？例如：可运行的代码、Markdown 文档、JSON 数据、命令清单等。',
  },
  {
    id: 'acceptance',
    title: '验收标准',
    hint: '怎么算完成',
    detect(text) {
      const hasAcceptance = /(验收|完成|标准|检查|验证|确认|通过|测试|跑通|成功|满足|达到|符合|正确|无误|确保|保证|结果|达到.*效果|可以运行|能用|ok|OK)/.test(text)
      return { present: hasAcceptance, reason: hasAcceptance ? '' : '没有说明如何判断任务完成（验收标准）' }
    },
    question: '怎么算完成？有没有验收标准或预期效果（例如：能正常运行、输出正确、测试通过等）？',
  },
  {
    id: 'priority',
    title: '优先级',
    hint: '紧急程度',
    detect(text) {
      const hasPriority = /(紧急|重要|优先|尽快|马上|立即|加急|不急|有空|抽空|稍后|明天|今天|截止)/.test(text)
      return { present: hasPriority, reason: hasPriority ? '' : '未说明优先级/紧急程度' }
    },
    question: '这个任务的优先级如何？紧急（需要马上处理）还是一般（不着急）？',
  },
  {
    id: 'ambiguity',
    title: '歧义与指代',
    hint: '代词/含糊表达',
    detect(text) {
      const hasPronoun = /(它|它们|这个|这些|那个|那些|那边|这里|那里|这个东西|那东西|该|此|其)/.test(text)
      const hasClearRef = /[A-Za-z\u4e00-\u9fa5]{2,}(文件|脚本|代码|项目|问题|bug|错误|数据|文档|配置|功能|页面|接口|模块|服务|系统)/.test(text)
      const hasVague = /(弄一下|搞一下|处理一下|看看|随便|大概|差不多|好像|可能|之类|什么的|等等|等)/.test(text)
      return { present: !(hasPronoun && !hasClearRef) && !hasVague, reason: hasVague ? '包含含糊表达（弄一下/看看/随便等）' : (hasPronoun ? '使用了代词但缺少明确指代对象' : '') }
    },
    question: '你提到了一些含糊或代词的表述（如「它」「这个」「弄一下」），能具体指明对象吗？',
  },
]

/** 检测文本并返回各要素状态。opts: { maxMissing } */
export function analyzeText(text, opts = {}) {
  const maxMissing = opts.maxMissing || 6
  const clean = String(text || '').trim()
  const factors = FACTORS.map((f) => {
    const r = f.detect(clean)
    return { id: f.id, title: f.title, hint: f.hint, present: r.present, reason: r.reason || null, question: f.question }
  })
  const missing = factors.filter((f) => !f.present)
  const answered = factors.filter((f) => f.present)
  return {
    ok: true,
    text: clean,
    total: factors.length,
    present: answered.length,
    missingCount: missing.length,
    factors,
    // 缺失要素的反问问题（按规则表顺序），带 stable id 供客户端记录回答
    questions: missing.slice(0, maxMissing).map((f) => ({ id: f.id, text: f.question })),
    // 缺失但被截断的提示
    truncated: missing.length > maxMissing,
  }
}

// ---- 本地指令组装 ---------------------------------------------------------

/**
 * 本地组装：原始需求 + 用户对反问的回答 → 紧凑 agent 指令。
 * 设计目标：token 精简——一行一个要素，无冗余标题/重复标注。
 * answers: { factorId: string|null }，null/空 表示用户跳过该项。
 */
export function buildLocalInstruction(text, answers = {}) {
  const clean = String(text || '').trim()
  const L = []
  L.push('# 任务')
  L.push(clean)
  L.push('')

  const rows = []
  for (const f of FACTORS) {
    const a = answers[f.id]
    if (!a || !String(a).trim()) continue
    rows.push(`- ${f.title}：${String(a).trim()}`)
  }
  // LLM 补充问题的回答（id 形如 llm-1）
  for (const [id, v] of Object.entries(answers || {})) {
    if (!/^llm-\d+$/.test(id)) continue
    if (!v || !String(v).trim()) continue
    rows.push(`- ${String(v).trim()}`)
  }
  if (rows.length > 0) {
    L.push(rows.join('\n'))
    L.push('')
  }

  // 待确认：用户跳过的要素，压缩为一行（可省则省）
  const skipped = FACTORS.filter((f) => !answers[f.id] || !String(answers[f.id]).trim())
  if (skipped.length > 0) {
    const names = skipped.map((f) => f.title).join('、')
    L.push(`待确认：${names}（未提供，如影响执行请先询问）`)
    L.push('')
  }
  return L.join('\n')
}

// ---- 设置存取 -------------------------------------------------------------

export function settingsFile(env = process.env) {
  const home = env.DSH_HOME && String(env.DSH_HOME).trim() ? path.resolve(String(env.DSH_HOME).trim()) : path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-clarify.json')
}

export const DEFAULT_SETTINGS = {
  llmEnabled: false,      // 是否启用 LLM 增强
  model: 'deepseek-chat', // DeepSeek chat model
  apiKey: '',             // 留空时回退到系统凭据 DEEPSEEK_API_KEY
  maxQuestions: 6,        // 最多反问条数
  autoAnalyze: true,      // 打开面板时自动分析
  fillPlaceholder: true,  // 生成后自动回填输入框
}

export function loadSettings(file = settingsFile()) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const data = JSON.parse(raw)
    return { ...DEFAULT_SETTINGS, ...(data || {}) }
  } catch (err) {
    return { ...DEFAULT_SETTINGS }
  }
}

export function saveSettings(settings, file = settingsFile()) {
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(merged, null, 2), 'utf8')
    return { ok: true, settings: merged }
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) }
  }
}

// ---- LLM 增强（可选） -----------------------------------------------------

const DEEPSEEK_CHAT_URL = 'https://api.deepseek.com/chat/completions'

const REFINE_SYSTEM_PROMPT = `你是一位需求澄清与指令优化专家，服务于 AI Agent 的输入侧。
用户会给你一段「原始自然语言需求」以及用户对若干反问的回答（可能不完整）。
你的任务：把原始需求 + 回答整合为一份无歧义、紧凑、agent 可直接执行的指令。

规则（务必遵守，控制 token）：
1. 结构：# 任务（一句话总述，直接写原文核心）→ 其后用一行一个要素的列表（- 背景：… / - 输入：… / - 约束：… / - 输出：… / - 验收：…），缺哪个要素就省略哪行。
2. 只使用用户提供的信息，不得虚构；未提供的要素不写，不要补「未提供，需确认」之类的话。
3. 句子精简：删掉客套话、重复表述、修饰词；能一句话说清就不用两句。
4. 直接输出指令正文，不要输出解释、前言或任何多余内容。`

const SUGGEST_PROMPT_PREFIX = `你是一位需求澄清专家。下面是用户向 AI Agent 提出的一段原始需求，可能缺少关键信息。
请列出最多 5 个「最需要向用户反问确认的问题」，每个问题一行，以「- 」开头，直接针对需求的模糊点。
问题要具体、简短（不超过 30 字）。不要输出其他内容。

用户需求：
"""

`

export async function callDeepSeek(systemPrompt, userPrompt, apiKey, model) {
  const res = await fetch(DEEPSEEK_CHAT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
    },
    body: JSON.stringify({
      model: model || 'deepseek-chat',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.3,
      max_tokens: 2048,
      stream: false,
    }),
    signal: AbortSignal.timeout(60000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error('LLM HTTP ' + res.status + (body ? ': ' + body.slice(0, 200) : ''))
  }
  const data = await res.json()
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
  if (!content) throw new Error('LLM 返回空结果')
  return content
}

/** 用 LLM 补充反问问题（与规则引擎结果合并，去重）。返回字符串数组。 */
export async function llmSuggestQuestions(text, apiKey, model) {
  const out = await callDeepSeek(SUGGEST_PROMPT_PREFIX, text, apiKey, model)
  return out
    .split('\n')
    .map((l) => l.trim().replace(/^[-•*]\s*/, '').replace(/\s+$/, ''))
    .filter((l) => l.length > 2 && /[？?]$/.test(l))
}

/** 用 LLM 把原始需求 + 回答整合为优化指令。answers 的 key 映射为中文要素名。 */
export async function llmRefine(text, answers, apiKey, model) {
  const LABELS = {
    goal: '目标', context: '背景', input: '输入', constraint: '约束',
    output: '输出', acceptance: '验收', priority: '优先级', ambiguity: '歧义',
  }
  const answerLines = Object.entries(answers || {})
    .filter(([, v]) => v && String(v).trim())
    .map(([id, v]) => `- ${LABELS[id] || id}: ${String(v).trim()}`)
    .join('\n')
  const userPrompt = `原始需求：\n"""\n${text}\n"""\n\n补充信息：\n${answerLines || '（无）'}\n\n请生成紧凑的 agent 指令：`
  return callDeepSeek(REFINE_SYSTEM_PROMPT, userPrompt, apiKey, model)
}

// ---------------------------------------------------------------------------
// 客户端脚本（注入页面：访问模式选择器右侧的「澄清」按钮 + 澄清面板）
// ---------------------------------------------------------------------------

const CLIENT_JS = (function buildClientJs() {
  const css = [
    '.dshc-trig{display:inline-flex;align-items:center;gap:5px;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary,#9fb0d9);font-size:13px;line-height:1;padding:6px 9px;border-radius:8px;cursor:pointer;font-family:inherit;white-space:nowrap;vertical-align:middle}',
    '.dshc-trig:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));color:var(--dsw-alias-label-primary,#e8ecf5)}',
    '.dshc-sep{display:inline-flex;align-items:center;color:var(--dsw-alias-label-secondary,#9fb0d9);opacity:.45;font-size:12px;line-height:1;padding:0 4px;user-select:none;vertical-align:middle}',
    '.dshc-fab{display:inline-flex;align-items:center;gap:6px;border:none;border-radius:999px;padding:9px 14px;font-size:13px;line-height:1;cursor:pointer;color:#e8ecf5;background:rgba(21,25,38,.96);border:1px solid #3d4460;box-shadow:0 6px 20px rgba(0,0,0,.35);z-index:9990;font-family:inherit}',
    '.dshc-fab:hover{background:rgba(40,46,66,.98)}',
    '.dshc-panel{display:none;position:fixed;top:72px;right:24px;width:400px;max-width:calc(100vw - 48px);max-height:min(640px,calc(100vh - 96px));background:rgba(21,25,38,.98);border:1px solid #3d4460;border-radius:14px;color:#e8ecf5;font-size:13px;line-height:1.5;box-shadow:0 16px 48px rgba(0,0,0,.55);overflow:hidden;flex-direction:column;z-index:10001;font-family:inherit}',
    '.dshc-panel.open{display:flex}',
    '.dshc-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid #2c3045;font-weight:600}',
    '.dshc-head .grow{flex:1}',
    '.dshc-head button{background:transparent;border:none;color:#9fb0d9;cursor:pointer;font-size:15px;line-height:1;padding:2px 6px;border-radius:6px}',
    '.dshc-head button:hover{background:rgba(255,255,255,.08)}',
    '.dshc-body{overflow-y:auto;flex:1;min-height:0;padding:10px 14px}',
    '.dshc-orig{background:rgba(0,0,0,.32);border:1px solid #2c3045;border-radius:8px;padding:8px 10px;font-size:12px;color:#c6cde3;white-space:pre-wrap;word-break:break-word;margin-bottom:10px}',
    '.dshc-q{margin-bottom:10px}',
    '.dshc-q .qt{font-weight:500;color:#e8ecf5;margin-bottom:4px}',
    '.dshc-q .qr{color:#9fb0d9;font-size:11px;margin-bottom:4px}',
    '.dshc-q input[type=text]{width:100%;box-sizing:border-box;background:rgba(0,0,0,.35);border:1px solid rgba(83,107,169,.6);border-radius:6px;color:#e8ecf5;font-size:12px;padding:6px 8px;font-family:inherit}',
    '.dshc-q input[type=text]:focus{outline:none;border-color:#6ea8ff}',
    '.dshc-actions{display:flex;gap:8px;padding:0 14px 10px;flex-wrap:wrap}',
    '.dshc-actions button{flex:1;min-width:110px;border-radius:9px;border:1px solid #536ba9;background:transparent;color:#cfe0ff;font-size:13px;padding:7px 10px;cursor:pointer;font-family:inherit}',
    '.dshc-actions button:hover{background:rgba(83,107,169,.25)}',
    '.dshc-actions .primary{background:#536ba9;color:#fff;border-color:#536ba9;font-weight:600}',
    '.dshc-actions .primary:hover{background:#6279bf}',
    '.dshc-actions .ok{background:#3e7d4f;border-color:#3e7d4f;color:#fff;font-weight:600}',
    '.dshc-actions .ok:hover{background:#4a915e}',
    '.dshc-actions button:disabled{opacity:.5;cursor:default}',
    '.dshc-result{display:none}',
    '.dshc-result textarea{width:100%;box-sizing:border-box;min-height:180px;background:rgba(0,0,0,.35);border:1px solid rgba(83,107,169,.6);border-radius:8px;color:#e8ecf5;font-size:12px;line-height:1.55;padding:8px 10px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;resize:vertical;margin-bottom:8px}',
    '.dshc-status{padding:0 14px 12px;color:#9fb0d9;font-size:11px;min-height:16px}',
    '.dshc-status.err{color:#e07a7a}',
    '.dshc-empty{padding:14px 6px;text-align:center;color:#9fb0d9}',
    '.dshc-llm{margin:0 14px 10px;padding:8px 10px;border:1px dashed rgba(110,168,255,.4);border-radius:8px;font-size:11px;color:#9fb0d9;background:rgba(110,168,255,.06)}',
    '.dshc-llm button{background:transparent;border:1px solid #536ba9;border-radius:6px;color:#cfe0ff;font-size:11px;padding:3px 8px;cursor:pointer;margin-left:6px}',
    '.dshc-llm button:hover{background:rgba(83,107,169,.3)}',
    '.dshc-llm label{display:flex;align-items:center;gap:6px;cursor:pointer}',
    '.dshc-llm input[type=checkbox]{accent-color:#536ba9}',
    '.dshc-skip{font-size:11px;color:#9fb0d9;background:transparent;border:none;cursor:pointer;padding:0;margin-top:2px;text-decoration:underline dotted}',
    '.dshc-skip:hover{color:#cfe0ff}',
    '.dshc-hint{font-size:11px;color:#6b7390;margin-bottom:8px}',
  ].join('\n')

  return `(function () {
if (window.__dshClarifyLoaded) return
window.__dshClarifyLoaded = true

var CSS = ${JSON.stringify(css)}
var style = document.createElement('style')
style.textContent = CSS
document.head.appendChild(style)

// ---- 面板 ----
var panel = document.createElement('div')
panel.className = 'dshc-panel'
document.body.appendChild(panel)

var head = document.createElement('div')
head.className = 'dshc-head'
var headTitle = document.createElement('span')
headTitle.textContent = '需求澄清'
var headGrow = document.createElement('span')
headGrow.className = 'grow'
var closeBtn = document.createElement('button')
closeBtn.type = 'button'
closeBtn.textContent = '×'
closeBtn.title = '关闭'
head.appendChild(headTitle)
head.appendChild(headGrow)
head.appendChild(closeBtn)
panel.appendChild(head)

var body = document.createElement('div')
body.className = 'dshc-body'
panel.appendChild(body)

var status = document.createElement('div')
status.className = 'dshc-status'
panel.appendChild(status)

var state = {
  orig: '',
  factors: [],
  questions: [],
  answers: {},
  settings: { llmEnabled: false, model: 'deepseek-chat', maxQuestions: 6 },
}

// ---- 输入框读取/回填（React 受控 textarea 兼容）----
// DSH composer 的输入框是 React 受控 textarea（value={draft}，draft 由 InputHub
// 的 SessionInputShell.setDraft 管理），DOM 上带 data-phase 属性。直接改 .value
// 不会同步 React store；需用原生 value setter + input 事件触发 onChange → setDraft。

function findInputBox() {
  // 1. 精确锚点：composer textarea 带 data-phase（InputBar 特有属性）
  var phase = document.querySelector('textarea[data-phase]')
  if (phase && phase.getClientRects().length > 0) return phase
  // 2. 回退：可见的、placeholder 非空且最短的 textarea（composer 提示词最短）
  var tas = document.querySelectorAll('textarea')
  var best = null
  for (var i = 0; i < tas.length; i++) {
    var t = tas[i]
    var r = t.getClientRects()
    if (!r || r.length === 0) continue
    if (!best) { best = t; continue }
    var pBest = (best.placeholder || '').length
    var pT = (t.placeholder || '').length
    if (pT < pBest && pT > 0) best = t
  }
  if (best) return best
  // 3. contenteditable 兜底
  var eds = document.querySelectorAll('[contenteditable="true"]')
  for (var j = 0; j < eds.length; j++) {
    var r2 = eds[j].getClientRects()
    if (r2 && r2.length > 0) return eds[j]
  }
  return null
}

function readInput() {
  var el = findInputBox()
  if (!el) return ''
  if (el instanceof HTMLTextAreaElement) return el.value || ''
  return el.textContent || el.innerText || ''
}

function setInput(value) {
  var el = findInputBox()
  if (!el) return false
  if (el instanceof HTMLTextAreaElement) {
    var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(el, value)
    // React 受控组件监听 input（onChange 合成事件）；触发后 store 更新并回流 DOM
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    // 同步触发 keyup，让 composer 的 caret tracking / 提示逻辑刷新
    try { el.focus() } catch (e) {}
    try {
      var len = value.length
      el.setSelectionRange(len, len)
    } catch (e) {}
  } else {
    el.textContent = value
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  return true
}

function showPanel() {
  panel.classList.add('open')
  panel.style.display = 'flex'
  if (state.settings.autoAnalyze !== false) analyze()
}
function hidePanel() {
  panel.classList.remove('open')
  panel.style.display = 'none'
}
function togglePanel() {
  if (panel.classList.contains('open')) hidePanel(); else showPanel()
}

// ---- 触发按钮（带 | 分隔符，与相邻控件区分）----
function makeTrigger(fabMode) {
  var b = document.createElement('button')
  b.type = 'button'
  b.className = fabMode ? 'dshc-fab' : 'dshc-trig'
  b.textContent = '澄清'
  b.title = '补充并确认你的需求，生成 agent 友好指令'
  b.addEventListener('click', function (e) { e.stopPropagation(); togglePanel() })
  return b
}

function makeSep() {
  var s = document.createElement('span')
  s.className = 'dshc-sep'
  s.textContent = '|'
  s.setAttribute('aria-hidden', 'true')
  return s
}

function findPermissionSelect() {
  var els = document.querySelectorAll('button[aria-label^="访问模式"], button[aria-label^="Access mode"]')
  for (var i = 0; i < els.length; i++) {
    if (els[i].getClientRects().length > 0) return els[i]
  }
  return null
}

var fab = null
function removeFab() {
  if (fab) { fab.remove(); fab = null }
}

// 校正右侧分隔符：右侧存在其他注入按钮（如 dsh-export 的导出对话）时显示，
// 否则隐藏——避免「访问模式 | 澄清 |」末尾多余分隔符。
function reconcileSep() {
  var btn = document.querySelector('.dshc-trig')
  if (!btn) return
  var sepR = btn.nextElementSibling
  if (!sepR || !sepR.classList || !sepR.classList.contains('dshc-sep')) return
  var next = sepR.nextElementSibling
  var keep = next && next.classList && (next.classList.contains('dshx-trig') || next.classList.contains('dshc-trig') || next.tagName === 'BUTTON')
  sepR.style.display = keep ? '' : 'none'
}

function attachTrigger() {
  var sel = findPermissionSelect()
  if (sel) {
    removeFab()
    if (!sel.parentNode || !sel.parentNode.querySelector('.dshc-trig')) {
      // 访问模式 | 澄清 | （导出对话等其他按钮）
      var sepL = makeSep()
      var btn = makeTrigger(false)
      var sepR = makeSep()
      sel.insertAdjacentElement('afterend', sepL)
      sepL.insertAdjacentElement('afterend', btn)
      btn.insertAdjacentElement('afterend', sepR)
    }
    reconcileSep()
    return
  }
  if (!fab) {
    fab = makeTrigger(true)
    fab.style.position = 'fixed'
    fab.style.right = '20px'
    fab.style.bottom = '300px'
    document.body.appendChild(fab)
  }
}

var obsTimer = null
var observer = new MutationObserver(function () {
  if (obsTimer) return
  obsTimer = setTimeout(function () {
    obsTimer = null
    attachTrigger()
    reconcileSep()
  }, 200)
})
observer.observe(document.body, { childList: true, subtree: true })
attachTrigger()

closeBtn.addEventListener('click', hidePanel)
document.addEventListener('click', function (e) {
  if (!panel.classList.contains('open')) return
  if (panel.contains(e.target)) return
  if (e.target.closest && e.target.closest('.dshc-trig, .dshc-fab')) return
  hidePanel()
})
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' || e.key === 'Esc') hidePanel()
})

function setStatus(msg, isErr) {
  status.textContent = msg
  status.className = 'dshc-status' + (isErr ? ' err' : '')
}

// ---- 设置 ----
function loadSettings() {
  return fetch('/dsh-clarify/api/settings', { cache: 'no-store' })
    .then(function (r) { return r.json() })
    .then(function (d) {
      if (d && d.ok) state.settings = Object.assign({}, state.settings, d.settings || {})
      return state.settings
    })
    .catch(function () { return state.settings })
}

function saveSettings(patch) {
  state.settings = Object.assign({}, state.settings, patch || {})
  return fetch('/dsh-clarify/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.settings),
  }).catch(function () {})
}

// ---- 分析 ----
function analyze() {
  var text = readInput().trim()
  if (!text) { setStatus('输入框为空，请先输入你的需求', true); return }
  state.orig = text
  setStatus('正在分析…', false)
  fetch('/dsh-clarify/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text, maxQuestions: state.settings.maxQuestions || 6 }),
    cache: 'no-store',
  })
    .then(function (r) { return r.json() })
    .then(function (d) {
      if (!d || !d.ok) { setStatus('分析失败: ' + ((d && d.error) || '未知错误'), true); return }
      state.factors = d.factors || []
      state.questions = d.questions || []
      state.answers = {}
      renderQuestions()
      setStatus('检测到 ' + d.missingCount + ' 个待确认要素' + (d.truncated ? '（部分省略）' : ''), false)
      var llmBox = body.querySelector('.dshc-llm')
      if (llmBox) {
        var chk = llmBox.querySelector('input[type=checkbox]')
        if (chk) chk.checked = !!state.settings.llmEnabled
      }
    })
    .catch(function (e) { setStatus('分析请求失败', true) })
}

function renderQuestions() {
  body.textContent = ''
  var orig = document.createElement('div')
  orig.className = 'dshc-orig'
  orig.textContent = state.orig
  body.appendChild(orig)

  var hint = document.createElement('div')
  hint.className = 'dshc-hint'
  hint.textContent = state.questions.length
    ? '以下要素在你的需求中缺失或模糊，请补充（可跳过，跳过项会标注为待确认）：'
    : '未检测到明显缺失要素，可直接生成，或勾选 LLM 增强做进一步润色。'
  body.appendChild(hint)

  var llm = document.createElement('div')
  llm.className = 'dshc-llm'
  var lab = document.createElement('label')
  var chk = document.createElement('input')
  chk.type = 'checkbox'
  chk.checked = !!state.settings.llmEnabled
  lab.appendChild(chk)
  lab.appendChild(document.createTextNode('启用 LLM 增强（DeepSeek）'))
  var modelSel = document.createElement('select')
  ;['deepseek-chat', 'deepseek-reasoner'].forEach(function (m) {
    var o = document.createElement('option')
    o.value = m
    o.textContent = m
    if (m === state.settings.model) o.selected = true
    modelSel.appendChild(o)
  })
  modelSel.style.cssText = 'background:rgba(0,0,0,.35);color:#e8ecf5;border:1px solid #536ba9;border-radius:5px;font-size:11px;margin-left:8px'
  lab.appendChild(modelSel)
  llm.appendChild(lab)
  chk.addEventListener('change', function () {
    state.settings.llmEnabled = chk.checked
    saveSettings({ llmEnabled: chk.checked })
  })
  modelSel.addEventListener('change', function () {
    state.settings.model = modelSel.value
    saveSettings({ model: modelSel.value })
  })
  body.appendChild(llm)

  state.questions.forEach(function (q, idx) {
    var wrap = document.createElement('div')
    wrap.className = 'dshc-q'
    var qt = document.createElement('div')
    qt.className = 'qt'
    qt.textContent = (idx + 1) + '. ' + q.text
    var qr = document.createElement('div')
    qr.className = 'qr'
    var factor = state.factors.filter(function (f) { return f.id === q.id })[0]
    qr.textContent = factor ? factor.title + ' · ' + factor.hint : (q.id.indexOf('llm-') === 0 ? 'LLM 补充问题' : '')
    var inp = document.createElement('input')
    inp.type = 'text'
    inp.placeholder = '回答（可跳过）'
    inp.addEventListener('input', function () {
      state.answers[q.id] = inp.value.trim()
    })
    var skip = document.createElement('button')
    skip.type = 'button'
    skip.className = 'dshc-skip'
    skip.textContent = '跳过'
    skip.addEventListener('click', function () {
      inp.value = ''
      state.answers[q.id] = ''
      skip.textContent = '已跳过 ✓'
    })
    wrap.appendChild(qt)
    wrap.appendChild(qr)
    wrap.appendChild(inp)
    wrap.appendChild(skip)
    body.appendChild(wrap)
  })

  if (state.questions.length === 0) {
    var empty = document.createElement('div')
    empty.className = 'dshc-empty'
    empty.textContent = '✅ 需求要素较完整。点击下方「生成指令」输出优化版。'
    body.appendChild(empty)
  }

  // 操作按钮
  var actions = document.createElement('div')
  actions.className = 'dshc-actions'
  var genBtn = document.createElement('button')
  genBtn.type = 'button'
  genBtn.className = 'primary'
  genBtn.textContent = '生成指令'
  genBtn.addEventListener('click', generate)
  var backBtn = document.createElement('button')
  backBtn.type = 'button'
  backBtn.textContent = '重新分析'
  backBtn.addEventListener('click', function () { analyze() })
  actions.appendChild(genBtn)
  actions.appendChild(backBtn)
  body.appendChild(actions)

  // 结果区
  var res = document.createElement('div')
  res.className = 'dshc-result'
  var ta = document.createElement('textarea')
  ta.id = 'dshc-result-ta'
  res.appendChild(ta)
  var resActions = document.createElement('div')
  resActions.className = 'dshc-actions'
  var fillBtn = document.createElement('button')
  fillBtn.type = 'button'
  fillBtn.className = 'ok'
  fillBtn.textContent = '回填输入框'
  fillBtn.addEventListener('click', function () {
    var ok = setInput(ta.value)
    if (ok) { setStatus('已回填输入框，请确认后发送 ✓', false); hidePanel() }
    else setStatus('未找到输入框，请手动复制', true)
  })
  var copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.textContent = '复制'
  copyBtn.addEventListener('click', function () {
    ta.select()
    try { document.execCommand('copy') } catch (e) {}
    navigator.clipboard && navigator.clipboard.writeText && navigator.clipboard.writeText(ta.value)
    setStatus('已复制 ✓', false)
  })
  resActions.appendChild(fillBtn)
  resActions.appendChild(copyBtn)
  res.appendChild(resActions)
  body.appendChild(res)
}

function generate() {
  var ta = body.querySelector('#dshc-result-ta')
  if (!ta) return
  setStatus('正在生成…', false)
  var payload = {
    text: state.orig,
    answers: state.answers,
    useLLM: !!state.settings.llmEnabled,
    model: state.settings.model || 'deepseek-chat',
  }
  fetch('/dsh-clarify/api/refine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  })
    .then(function (r) { return r.json() })
    .then(function (d) {
      if (!d || !d.ok) {
        setStatus('生成失败: ' + ((d && d.error) || '未知错误'), true)
        if (d && d.fallback && d.fallback.length > 0) {
          ta.value = d.fallback
          var res = ta.closest('.dshc-result')
          if (res) res.style.display = 'block'
          setStatus('LLM 不可用，已用本地模板生成（可继续使用）', true)
        }
        return
      }
      ta.value = d.result || ''
      var res = ta.closest('.dshc-result')
      if (res) res.style.display = 'block'
      ta.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      setStatus(d.llm ? '已用 LLM 优化生成 ✓' : '已用本地模板生成 ✓', false)
      if (state.settings.fillPlaceholder !== false) {
        setInput(ta.value)
        setStatus('已生成并回填输入框，请确认后发送 ✓', false)
      }
    })
    .catch(function () { setStatus('生成请求失败', true) })
}

// 初次加载设置后挂载按钮
loadSettings().then(function () { attachTrigger() })
})()`
})()

// ---------------------------------------------------------------------------
// 插件本体
// ---------------------------------------------------------------------------

export default {
  name: 'dsh-clarify-widget',
  inject: ['webServer', 'credentials'],
  apply(ctx) {
    const settingsPath = settingsFile()

    function getSettings() {
      return loadSettings(settingsPath)
    }

    async function resolveApiKey() {
      const s = getSettings()
      if (s.apiKey && String(s.apiKey).trim()) return String(s.apiKey).trim()
      try {
        const cred = await ctx.credentials.resolve('DEEPSEEK_API_KEY')
        if (cred && cred.value) return String(cred.value)
      } catch (err) { /* 无凭据 */ }
      return null
    }

    const JSON_HEADERS = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    }
    function sendJSON(res, code, payload) {
      res.writeHead(code, JSON_HEADERS)
      res.end(JSON.stringify(payload))
    }
    function readBody(req) {
      return new Promise((resolve) => {
        let data = ''
        req.on('data', (c) => { data += c; if (data.length > 2_000_000) req.destroy() })
        req.on('end', () => {
          try { resolve(JSON.parse(data || '{}')) } catch (err) { resolve({}) }
        })
        req.on('error', () => resolve({}))
      })
    }

    const disposers = []

    // 分析：本地规则引擎（可选 LLM 补充问题）
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-clarify/api/analyze',
      handler: async (req, res) => {
        try {
          const body = await readBody(req)
          const text = String(body.text || '').trim()
          if (!text) { sendJSON(res, 400, { ok: false, error: '缺少 text 参数' }); return }
          const analysis = analyzeText(text, { maxMissing: Number(body.maxQuestions) || 6 })
          // LLM 补充（异步，失败不影响本地结果）
          if (getSettings().llmEnabled) {
            const key = await resolveApiKey()
            if (key) {
              try {
                const extra = await llmSuggestQuestions(text, key, getSettings().model)
                if (extra && extra.length > 0) {
                  const existing = new Set(analysis.questions.map((q) => q.text))
                  const llmQs = extra
                    .filter((q) => !existing.has(q))
                    .map((q, i) => ({ id: 'llm-' + (i + 1), text: q }))
                  analysis.questions = analysis.questions.concat(llmQs).slice(0, 8)
                  analysis.llmExtra = llmQs.length > 0
                }
              } catch (err) {
                analysis.llmError = String((err && err.message) || err).slice(0, 160)
              }
            }
          }
          sendJSON(res, 200, analysis)
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))

    // 生成：本地模板组装 + 可选 LLM 润色
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-clarify/api/refine',
      handler: async (req, res) => {
        try {
          const body = await readBody(req)
          const text = String(body.text || '').trim()
          if (!text) { sendJSON(res, 400, { ok: false, error: '缺少 text 参数' }); return }
          const answers = (body.answers && typeof body.answers === 'object') ? body.answers : {}
          const fallback = buildLocalInstruction(text, answers)
          if (!body.useLLM) {
            sendJSON(res, 200, { ok: true, result: fallback, llm: false })
            return
          }
          const key = await resolveApiKey()
          if (!key) {
            sendJSON(res, 200, { ok: true, result: fallback, llm: false, fallback: fallback, error: '未配置 DEEPSEEK_API_KEY，已使用本地模板' })
            return
          }
          try {
            const result = await llmRefine(text, answers, key, String(body.model || 'deepseek-chat'))
            sendJSON(res, 200, { ok: true, result: result.trim(), llm: true })
          } catch (err) {
            sendJSON(res, 200, {
              ok: true,
              result: fallback,
              llm: false,
              fallback: fallback,
              error: 'LLM 调用失败(' + String((err && err.message) || err).slice(0, 120) + ')，已回退本地模板',
            })
          }
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))

    // 设置读写
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-clarify/api/settings',
      handler: async (req, res) => {
        try {
          if (req.method === 'POST' || req.method === 'PUT') {
            const body = await readBody(req)
            const r = saveSettings(body, settingsPath)
            sendJSON(res, r.ok ? 200 : 500, r)
            return
          }
          const s = getSettings()
          const key = await resolveApiKey()
          sendJSON(res, 200, { ok: true, settings: { ...s, hasApiKey: !!key } })
        } catch (err) {
          sendJSON(res, 500, { ok: false, error: String((err && err.message) || err) })
        }
      },
    }))

    // 客户端脚本
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/dsh-clarify/client.js',
      handler: (req, res) => {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(CLIENT_JS)
      },
    }))

    disposers.push(ctx.webServer.tapIndex((html) => {
      if (html.indexOf('/dsh-clarify/client.js') !== -1) return html
      const tag = '<script defer src="/dsh-clarify/client.js"></script>'
      if (html.indexOf('</body>') !== -1) return html.replace('</body>', tag + '</body>')
      return html + tag
    }))

    ctx.effect(() => () => {
      for (const d of disposers) {
        try { d() } catch (err) {}
      }
    })
  },
}
