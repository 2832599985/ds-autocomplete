# DS Autocomplete

直连 DeepSeek API 的多 IDE 代码自动补全与智能编辑项目（零中间商额度限制）。基于原 `ds-autocomplete` 扩展深度重构与持续维护，当前同时包含：

- **VS Code 扩展**（仓库根目录，零外部 npm 依赖，详见下文）
- **IntelliJ IDEA 原生插件**（位于 [idea-plugin/](idea-plugin/README.md)，纯 Kotlin/JVM 构建，详见 [idea-plugin/README.md](idea-plugin/README.md)）

---

## 核心特性 (v1.11.0)

| 能力 | 说明 |
|------|------|
| **双模补全路由** | 代码上下文直连原生 FIM (`/beta/completions`) 或 OpenAI 兼容网关 Chat-FIM (`/v1/chat/completions`)；注释后自动切换 `commentToCode` 生成实现代码 |
| **极速响应与 KV 缓存优化** | HTTP/HTTPS Keep-Alive 连接池、首字流式早停（TTFT 监控）、前缀滑动 LRU+TTL 缓存、语法感知自适应防抖，以及静态信息前置的 KV-Cache 友好 Prompt 顺序 |
| **双通道请求隔离** | 自动补全通道（`autocomplete`）与显式指令通道（`command`）相互隔离；主动执行 AI 修改/生成注释期间锁定目标编辑器防幽灵文抢占 |
| **5 档 AI 思考强度** | `Fast`（默认，0 推理延迟）/ `Low` / `Medium` / `High` / `Max`；行内打字 Chat-FIM 始终强制禁用思考 (`thinking: disabled`) 以保障输入极速 |
| **Cursor 风格选中修改** | 选中代码后在视口可见行尾展示纯文本提示，悬停浮窗提供操作入口；按 `Ctrl+Alt+K` (`Cmd+Alt+K`) 打开预设与自定义指令 QuickPick，支持一键优化与修复 Bug |
| **上下文生成注释 + 安全护栏** | 右键菜单为选中代码或整个文件生成地道语言注释（Javadoc / JSDoc / Python docstring 等）；内置词法级代码保真守卫（`verifyCodePreserved`），发现模型删改或截断代码自动拒绝替换 |
| **全局编辑预测 (NES)** | `Ctrl+Alt+E` 结合最近编辑历史与全文预测下一处编辑位置，自动跳转并提供幽灵文预览或整行删除确认 |
| **多语言上下文与词法配平** | 覆盖 Java / JS / TS / Python / Go / Rust / C / C++ / C# 的 imports 提取、作用域链、符号大纲、跨标签页邻居摘要，以及字符串/注释/正则/模板免疫的词法级括号配平 |
| **控制中心与安全密钥** | 右下角纯文本状态栏一键切换模型与思考强度、暂停/恢复补全、从网关 `/v1/models` 动态拉取模型、将 API Key 加密写入 VS Code `SecretStorage`，以及查看 TTFT 与缓存命中率 |

---

## 安装与配置

### 1. 安装或本地打包

```bash
npm run package
code --install-extension ds-autocomplete-1.11.0.vsix
```

### 2. 配置 API Key（推荐安全加密存储）

可通过以下任一方式配置：

1. 点击右下角状态栏 `DS ...` 打开控制中心 -> 选择 **设置 API Key (安全加密存储)**（或命令面板执行 `DS: 设置 API Key (安全加密存储)`），密钥将存入 VS Code `SecretStorage`。
2. 或在设置（`Cmd+,` / `Ctrl+,`）中搜索 `dsAutocomplete.apiKey` 填入密钥（作为回退配置）。

如需使用自定义兼容网关（如代理或私有部署），可设置 `dsAutocomplete.apiBase` 后在控制中心点击 **从当前网关拉取可用模型**（命令 `DS: 从网关拉取可用模型列表`）。

---

## 快捷键与命令

| 快捷键 | 命令 | 说明 |
|--------|------|------|
| `Tab` | — | 接受完整行内补全 |
| `Ctrl+Right` / `Cmd+Right` | `dsAutocomplete.acceptWord` | 逐词接受补全 |
| `Ctrl+Down` / `Cmd+Down` | `dsAutocomplete.acceptLine` | 逐行接受补全 |
| `Ctrl+Alt+K` / `Cmd+Alt+K` | `dsAutocomplete.inlineEdit` | AI 修改选中代码（`DS: AI 修改选中代码…`） |
| `Ctrl+Alt+E` | `dsAutocomplete.nextEdit` | 全局预测下一处编辑（`DS Autocomplete: 预测下一处编辑(全局)`） |

### 全部已注册命令

- `DS Autocomplete: Switch Model` (`dsAutocomplete.switchModel`) — 打开控制中心（思考强度 / 模型 / 暂停恢复 / 拉取模型 / 设置 Key / 统计）
- `DS: 切换思考强度` (`dsAutocomplete.switchThinking`)
- `DS: 暂停/恢复代码自动补全` (`dsAutocomplete.toggleEnabled`)
- `DS: 从网关拉取可用模型列表` (`dsAutocomplete.fetchModels`)
- `DS: 设置 API Key (安全加密存储)` (`dsAutocomplete.setApiKey`)
- `DS Autocomplete: Show Info` (`dsAutocomplete.showStats`) — 查看补全次数、接受率、缓存命中率与首字延迟 (TTFT)
- `DS: AI 修改选中代码…` (`dsAutocomplete.inlineEdit`)
- `DS: 优化选中代码` (`dsAutocomplete.inlineEditOptimize`)
- `DS: 找出并修复选中代码 Bug` (`dsAutocomplete.inlineEditFixBugs`)
- `DS: 为选中代码生成注释` (`dsAutocomplete.generateComments`)
- `DS: 为当前文件生成注释` (`dsAutocomplete.generateFileComments`)
- `DS Autocomplete: 预测下一处编辑(全局)` (`dsAutocomplete.nextEdit`)
- `DS Autocomplete: Accept Word` (`dsAutocomplete.acceptWord`)
- `DS Autocomplete: Accept Line` (`dsAutocomplete.acceptLine`)

---

## 思考强度档位

配置项 `dsAutocomplete.chatThinking` 作用于 **AI 修改选中代码、生成注释、注释转代码（comment-to-code）、全局编辑预测**；行内打字 FIM / Chat-FIM 补全始终关闭思考以保持最低延迟。

| 档位 | 模式 | 默认 `chatMaxTokens` | 适用场景 |
|------|------|----------------------|----------|
| `fast`（默认） | 关闭思考 | `8000` | 日常高频交互，0 推理延迟、最省 token |
| `low` | 轻量思考 | `12000` | 简单重构与常见注释生成 |
| `medium` | 中等思考 | `14000` | 常规代码修改与模块级注释 |
| `high` | 深度思考 | `16000` | 复杂重构与隐蔽 Bug 排查 |
| `max` | 极限思考 | `16000` | 疑难算法与复杂多步逻辑 |

兼容旧版别名：`med` / `none` / `off` / `disabled` 自动映射为 `fast`，`minimal` 映射为 `low`，`xhigh` 映射为 `high`。设置 `dsAutocomplete.chatMaxTokens` 为非 0 正数（最高 `128000`）可覆盖默认输出上限。

---

## 全部配置项

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `dsAutocomplete.enabled` | `true` | 行内代码自动补全幽灵文总开关（可在状态栏控制中心一键暂停/恢复） |
| `dsAutocomplete.apiKey` | `""` | DeepSeek API Key 回退设置（优先读取 VS Code `SecretStorage`） |
| `dsAutocomplete.model` | `"deepseek-v4.1-flash"` | 补全与对话模型（支持 `deepseek-v4.1-flash`、`deepseek-v4-flash`、`deepseek-v4-pro`、`deepseek-coder` 或网关自定义 ID） |
| `dsAutocomplete.apiBase` | `"https://api.deepseek.com/beta/completions"` | API 端点 URL（自动适配 `/beta/completions`、`/v1/completions`、`/v1`、`/v1/chat/completions` 或裸域名） |
| `dsAutocomplete.chatThinking` | `"fast"` | AI 思考强度：`fast` / `low` / `medium` / `high` / `max` |
| `dsAutocomplete.chatMaxTokens` | `0` | Chat / 注释转代码输出上限覆盖，`0` 表示随思考档位自动选择 |
| `dsAutocomplete.maxTokens` | `80` | 单次 FIM 补全最大 token 数（范围 `10`–`500`） |
| `dsAutocomplete.temperature` | `0` | 采样温度（`0` 为确定性输出） |
| `dsAutocomplete.debounceMs` | `200` | 基础防抖延迟 ms（范围 `100`–`2000`） |
| `dsAutocomplete.requestTimeoutMs` | `12000` | API 请求超时 ms（范围 `3000`–`30000`） |
| `dsAutocomplete.multiLine` | `true` | 启用多行补全 |
| `dsAutocomplete.multiLineMode` | `"always"` | 多行策略：`always`（完整多行）/ `auto`（智能精简：平衡 `\n\n` 与完整语句早停）/ `never`（强制单行） |
| `dsAutocomplete.commentToCode` | `true` | 光标位于注释后时自动通过 Chat API 生成实现代码 |
| `dsAutocomplete.chainedTab` | `true` | 连锁补全：接受一段补全后自动触发下一段 |
| `dsAutocomplete.selectionHint` | `true` | 选中代码时在行尾显示操作提示与悬停按钮栏 |
| `dsAutocomplete.replacePartialWord` | `false` | 是否覆盖光标处半个词（保持 `false` 以保留 VS Code 原生输入收缩体验） |
| `dsAutocomplete.triggerOnExplicit` | `true` | 支持显式触发及空括号自动触发 |
| `dsAutocomplete.skipInString` | `false` | 是否跳过未闭合字符串内部补全（建议保持 `false`） |
| `dsAutocomplete.maxPrefixChars` | `8000` | 上文最大字符数（`500`–`10000`） |
| `dsAutocomplete.maxSuffixChars` | `4000` | 下文最大字符数（`0`–`5000`） |
| `dsAutocomplete.wholeFileMaxChars` | `24000` | 全文件上下文模式阈值（字符），`0` 为关闭 |
| `dsAutocomplete.stopTokens` | `[]` | 额外停止序列 |
| `dsAutocomplete.enabledLanguages` | `["*"]` | 启用补全的语言 ID 列表 |
| `dsAutocomplete.disabledLanguages` | `[]` | 显式禁用的语言 ID 列表（支持按语言覆盖） |
| `dsAutocomplete.debug` | `false` | 输出详细调试日志至「DS Autocomplete」Output 面板 |

---

## 模块化架构

v1.11.0 将原有单文件重构为严格的零环依赖 CommonJS DAG 分层架构（`extension.js` + `src/` 下 14 个职责单一的模块）：

```
extension.js
  ├── src/constants.js          语言集合、预编译正则、模型/思考档位配置、纯文本与位置工具
  ├── src/state.js              共享运行时状态与瞬态/缓存清理
  ├── src/config.js             配置读取、Output 调试日志、SecretStorage 凭据读写
  ├── src/stats.js              统计指标与首字延迟 (TTFT) EMA 计算
  ├── src/cache.js              LRU+TTL 缓存（含前缀滑动命中）与建议历史恢复
  ├── src/javaLang.js           Java 声明/字段/Text Block/括号扫描工具
  ├── src/lexer.js              多语言词法级括号/注释/字符串/正则/模板扫描与代码保真校验
  ├── src/contextEngine.js      多语言 imports/作用域链/符号大纲/跨文件摘要与 KV 缓存顺序 FIM 构造
  ├── src/postProcess.js        清洗、前后缀去重、缩进重对齐、复读截断、括号配平与改正模式
  ├── src/transport.js          Keep-Alive SSE 传输、双通道隔离、重试退避与 /v1/models 发现
  ├── src/ui.js                 状态栏（含暂停态与 TTFT）、纯文本控制中心与配置指令
  ├── src/completionProvider.js 行内补全提供器、即时余量、逐词/逐行接受与连锁补全
  ├── src/inlineTransform.js    选中提示、Hover/CodeAction、AI 修改选中代码与右键生成注释
  └── src/nextEdit.js           全局下一处编辑预测 (NES) 与文本定位/删除确认
```

---

## 工程校验与测试

```bash
# 静态工程门禁：package.json schema、.vscodeignore、全部 JS 语法检查、CRLF、DAG 无环、零 UI Emoji
npm run check

# 先执行工程门禁，再依次运行全部确定性测试套件并输出汇总耗时表
npm test

# 运行真机对比/基准测试时，通过环境变量传入自己的接口地址、API Key 与模型
DS_API_BASE=https://api.deepseek.com/beta/completions DS_API_KEY=your-api-key DS_MODEL=deepseek-v4.1-flash npm run test:live
```

---

## 许可证

[MIT](LICENSE)
