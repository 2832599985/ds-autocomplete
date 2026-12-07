# DS Autocomplete

直连 DeepSeek API 的多 IDE 代码自动补全与智能编辑项目（零中间商额度限制）。基于原 `ds-autocomplete` 扩展深度重构与持续维护，当前同时包含：

- **VS Code 扩展**（仓库根目录，零外部 npm 依赖，详见下文）
- **IntelliJ IDEA 原生插件**（位于 [idea-plugin/](idea-plugin/README.md)，纯 Kotlin/JVM 构建，详见 [idea-plugin/README.md](idea-plugin/README.md)）

---

## 核心特性 (v1.13.0)

| 能力 | 说明 |
|------|------|
| **双模补全路由** | 代码上下文直连原生 FIM (`/beta/completions`) 或 OpenAI 兼容网关 Chat-FIM (`/v1/chat/completions`)；注释后自动切换 `commentToCode` 生成实现代码 |
| **极速热路径与在途合并** | 启动与配置变更自动 TCP/TLS Keep-Alive 预连接；SHA-256 防碰撞行索引快速缓存（0ms 命中）+ 在途前缀合并器（350ms 孤儿宽限期）+ 接受后（post-Tab）静默投机预取下一行 + 280ms 延迟状态指示防闪烁 |
| **智能长度控制与分号自愈** | 引入词法级作用域规划器（`scopePlanner`，默认 `auto` 智能精简 1~2 句/完整单块，可在控制中心一键切换）；补全自动修复多余前导单空格并保守补齐缺失分号 |
| **实证最优 Hybrid 上下文窗口** | 基于真机 TTFT 实测将默认上下文窗口调优为 `wholeFileMaxChars=12000 / maxPrefixChars=8000 / maxSuffixChars=2500`，显著降低中大型文件冷启动首字延迟并保持 KV-Cache 方法边界对齐 |
| **双通道请求隔离与流式反馈** | 自动补全通道（`autocomplete`）与显式指令通道（`command`）相互隔离；`inlineEdit` / 生成注释实时流式汇报 TTFT 与字符进度并自动跳过无变更编辑 |
| **5 档 AI 思考强度** | `Fast`（默认，0 推理延迟）/ `Low` / `Medium` / `High` / `Max`；行内打字 Chat-FIM 始终强制禁用思考 (`thinking: disabled`) 以保障输入极速 |
| **Cursor 风格选中修改与 NES** | 选中代码后按 `Ctrl+Alt+K` 改写/优化/修复 Bug；右键生成纯净注释并校验证词法保真；`Ctrl+Alt+E` 全局预测下一处编辑（支持删行确认） |
| **多语言上下文与词法配平** | 覆盖 Java / JS / TS / Python / Go / Rust / C / C++ / C# 的 imports、作用域链、符号大纲、LRU 邻居摘要与词法级括号配平 |
| **控制中心与安全密钥** | 右下角纯文本状态栏一键切换模型、思考强度与补全长度策略（`Auto` / `Line` / `Block`）、暂停/恢复补全、拉取 `/v1/models`、`SecretStorage` 加密存储及统计监控 |

---

## 安装与配置

### 1. 安装或本地打包

```bash
npm run package
code --install-extension ds-autocomplete-1.13.0.vsix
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
| `dsAutocomplete.multiLineMode` | `"auto"` | 多行策略：`auto`（智能精简：词法作用域感知 + 完整语句早停，默认）/ `always`（完整多行）/ `never`（强制单行） |
| `dsAutocomplete.commentToCode` | `true` | 光标位于注释后时自动通过 Chat API 生成实现代码 |
| `dsAutocomplete.chainedTab` | `true` | 连锁补全：接受一段补全后自动触发下一段 |
| `dsAutocomplete.selectionHint` | `true` | 选中代码时在行尾显示操作提示与悬停按钮栏 |
| `dsAutocomplete.replacePartialWord` | `false` | 是否覆盖光标处半个词（保持 `false` 以保留 VS Code 原生输入收缩体验） |
| `dsAutocomplete.triggerOnExplicit` | `true` | 支持显式触发及空括号自动触发 |
| `dsAutocomplete.skipInString` | `false` | 是否跳过未闭合字符串内部补全（建议保持 `false`） |
| `dsAutocomplete.maxPrefixChars` | `8000` | 上文最大字符数（`500`–`10000`） |
| `dsAutocomplete.maxSuffixChars` | `2500` | 下文最大字符数（`0`–`5000`） |
| `dsAutocomplete.wholeFileMaxChars` | `12000` | 全文件上下文模式阈值（字符），`0` 为关闭 |
| `dsAutocomplete.stopTokens` | `[]` | 额外停止序列 |
| `dsAutocomplete.enabledLanguages` | `["*"]` | 启用补全的语言 ID 列表 |
| `dsAutocomplete.disabledLanguages` | `[]` | 显式禁用的语言 ID 列表（支持按语言覆盖） |
| `dsAutocomplete.debug` | `false` | 输出详细调试日志至「DS Autocomplete」Output 面板 |

---

## 模块化架构

v1.13.0 保持严格的零环依赖 CommonJS DAG 分层架构（`extension.js` + `src/` 下 17 个职责单一的模块，含 `workspaceNeighbors` 与 `inlineDiffPreview`）：

```
extension.js
  ├── src/constants.js          语言集合、预编译正则、模型/思考档位配置、纯文本与位置工具
  ├── src/state.js              共享运行时状态、合并槽位与瞬态/缓存清理
  ├── src/config.js             配置读取、Output 调试日志、SecretStorage 凭据读写
  ├── src/stats.js              统计指标与首字延迟 (TTFT) EMA 计算
  ├── src/cache.js              SHA-256 键、行索引快速/滑动缓存、350ms 在途合并与建议历史恢复
  ├── src/javaLang.js           Java 声明/字段/Text Block/括号扫描工具
  ├── src/lexer.js              多语言词法级括号/注释/字符串/正则/模板扫描与代码保真校验
  ├── src/scopePlanner.js       词法级补全粒度规划、流式早停与后处理作用域截断
  ├── src/contextEngine.js      多语言 imports/作用域链/符号大纲/LRU 邻居摘要与 KV 缓存 FIM 构造
  ├── src/postProcess.js        清洗、前后缀/单空格去重、缩进对齐、复读截断、括号配平与分号自愈
  ├── src/transport.js          Keep-Alive 预连接与 SSE 传输、早停、双通道隔离与 /v1/models 发现
  ├── src/ui.js                 状态栏（280ms 防闪烁与 TTFT）、纯文本控制中心与长度模式切换
  ├── src/completionProvider.js 行内补全提供器、在途合并、接受后投机预取、逐词/逐行与连锁补全
  ├── src/inlineTransform.js    选中提示、Hover/CodeAction、流式进度 Inline Edit 与生成注释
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
