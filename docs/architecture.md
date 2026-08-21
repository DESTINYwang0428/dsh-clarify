# dsh-clarify 架构

```
┌─────────────────────────── Web GUI ───────────────────────────┐
│  输入框 textarea（React 受控）                                  │
│   ├─ 用户写自然语言                                             │
│   └─ 「✨ 澄清」按钮（访问模式选择器右侧，MutationObserver 挂载）  │
│                                                                 │
│  ┌─ 澄清面板（右上方浮层）────────────────────────────┐         │
│  │ 原始需求 → 反问问题列表（可回答/跳过）               │         │
│  │   ├─ 本地规则问题（8 要素，id = factor.id）         │         │
│  │   └─ LLM 补充问题（id = llm-N，可选）               │         │
│  │ [生成指令] → 结果 textarea → [回填输入框] / [复制]  │         │
│  └─────────────────────────────────────────────────────┘        │
└──────────────────────────────┬──────────────────────────────────┘
                               │ fetch (同源)
┌──────────────────────────────▼──────────────────────────────────┐
│ 插件 dsh-clarify.mjs（Cordis，inject: webServer + credentials） │
│                                                                 │
│  /api/analyze   规则引擎检测 + 可选 LLM 补充问题                 │
│  /api/refine    本地模板组装 + 可选 LLM 润色（失败自动回退）      │
│  /api/settings  读写 ~/.dsh/dsh-clarify.json                     │
│  /client.js     注入页面脚本（tapIndex 挂 <script>）             │
│                                                                 │
│  凭据：settings.apiKey → ctx.credentials.resolve('DEEPSEEK_API_KEY')│
│  LLM：POST https://api.deepseek.com/chat/completions            │
└──────────────────────────────────────────────────────────────────┘
```

## 数据流

1. **分析**（`analyzeText`）：输入文本 → 8 类要素检测（`FACTORS` 规则表）→
   缺失项生成反问 `{id, text}`。启用 LLM 时并行调用 `llmSuggestQuestions`，
   补充规则引擎盲区（去重、最多 8 条）。
2. **回答**：用户在面板逐条回答，客户端维护 `state.answers = { factorId: string }`，
   跳过项记为 `''`。
3. **生成**：
   - 本地：`buildLocalInstruction(text, answers)` → `# 任务` + 已回答要素的
     `## 小节` + LLM 补充回答的 `## 补充信息` + 跳过项的 `## 待确认（可选）`。
   - LLM：`llmRefine(text, answers, key, model)` → 结构化指令（系统提示词强制
     `# 任务 → ## 背景 → ## 输入材料 → ## 约束条件 → ## 输出要求 → ## 验收标准`，
     不虚构，缺失标注「未提供，需确认」）。任何异常回退本地模板。
4. **回填**：React 受控 textarea 兼容——native value setter + `input` 事件，
   找不到输入框时回退手动复制。

## 要素检测规则（FACTORS）

| id | 检测依据 | 反问时机 |
| --- | --- | --- |
| goal | 动作动词 + 目标对象 | 缺动作词或对象不明 |
| context | 背景词 / 路径 | 无背景、无项目/目录 |
| input | 材料词 / 路径 / URL | 无输入材料 |
| constraint | 约束词 / 时间词 / 技术栈 | 无任何限制条件 |
| output | 输出词 | 未说明交付形式 |
| acceptance | 验收词 | 无完成判定 |
| priority | 优先级词 | 未说明紧急程度 |
| ambiguity | 代词 / 含糊词 | 指代不明或表述含糊 |

## 设置（~/.dsh/dsh-clarify.json）

见 README「设置」表。`apiKey` 优先于系统凭据；`llmEnabled` 关闭时零外部依赖。

## 关键设计决策

- **本地优先**：规则引擎纯本地、确定性、可测试，保证无 key 也可用；
  LLM 只是增强层，任何失败都降级。
- **可回退**：`/api/refine` 永远返回 200，LLM 失败时 `result` 为本地模板，
  `error` 字段说明原因，客户端可继续使用。
- **稳定 id**：反问问题带 `id`（factor id 或 `llm-N`），回答与问题解耦，
  客户端不依赖问题文本匹配。
- **React 兼容回填**：用原生 setter + 冒泡 `input` 事件，适配 DSH Web UI
  的受控 textarea。
