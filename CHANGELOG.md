# Changelog

## 1.13.0

- **Cursor Tab 全量能力对齐（VS Code + IntelliJ IDEA 双端 Phase 0–4）**:
  - **自动事件驱动 Next-Edit 与 4 态 Tab-to-Jump / 跨文件 Portal**：支持 `Tab` 采纳后下一跳预计算、结构性编辑/删除/粘贴停顿、实时编译/LSP 报错以及光标点击停驻报错行免敲字触发（`caret_diagnostic`）；提供 `READY_TO_APPLY`（原地零排版抖动红绿 Diff）、`READY_TO_JUMP`（同文件跳转与平滑居中滚动）、`READY_TO_CROSS_FILE`（底部跨文件 Portal 卡片）完整心流，支持单行选区直接 `Tab` 采纳。
  - **确定性 Tab-to-Import 原子导包**：结合工作区符号与 IDEA `PsiShortNamesCache` 确定性解析未导入符号（支持合并至已有 `import { ... }` 与重叠范围拼接），单事务原子落盘、一次 `Ctrl+Z` 整体回退。
  - **零闪烁微交互与防打扰闭环**：双槽在途合并器（彻底消除 `chainedTab` 与投机预取互杀）、`Esc`/`Ctrl+Z` 12s 冷却黑名单与 3s 内 `undoneAfterAccept` 自适应沉默门控、自动闭合括号/引号/反引号免疫、注释行内打字（`suggestInComments`）与注释后空行（`commentToCode`）解耦、camelCase/标点逐词局部采纳与原生 IntelliSense/Lookup 前瞻续写。
  - **IDEA 语法高亮幽灵文与渐进流式首行渲染**：基于 `InlineCompletionTextElement` + 词法着色渲染半透明彩色幽灵文；多行流式补全支持首行到达即 `emit`（`progressiveStreamEmit`），进一步压缩体感首显延迟。
  - **安全隐私基线与零阻力状态栏控制**：双端内置敏感/噪声文件黑名单并递归支持嵌套 `.gitignore` / `.dsignore` / `.cursorignore`（覆盖主文件、邻接文件与最近编辑）；状态栏新增多档 Snooze 限时静音（1m–3h）、一键禁/启当前语言及 VS Code 悬浮可点面板；支持可选脱敏剪贴板/终端报错/Git 摘要上下文与 FIM / NES 双轨独立模型及 Zeta 协议路由。
- **未打开跨文件/跨模块符号补全与重复 `main()` 抑制**:
  - VS Code 新增 `src/workspaceNeighbors.js`（导入路径索引、LRU 缓存与工作区边界保护），IDEA 新增 `CrossFileDiscovery.kt` 与跨模块静态调用/通配符导入 Java PSI 提取；双端保留同级顶层类上下文并抑制重复 `main()` 生成。
- **5 轨品质增强集成（Inline Diff 预览 / 韧性诊断 / 后处理自愈 / IDEA 原生生命周期 / 离线回放基准）**:
  - 新增 Inline Edit 交互式逐块 Diff 预览（`src/inlineDiffPreview.js`、`DsInlineDiffPreview.kt`）并与自动 NES 建立双向互斥与局部 hunk Diff 轨迹打通；
  - 传输层新增熔断器、负缓存与 P50/P95 延迟诊断，强化后处理自愈与词法边界；
  - 完善 IDEA 原生弹窗共存（含 Parameter Info）、动态卸载清理、EDT 粘贴净化与可滚动设置页；新增 30 场景双端离线回放质量基准套件（`bench/run-replay-benchmark.js`、`ReplayQualityBenchmarkTest`）。

## 1.12.0

- **IDEA Lombok 与父接口 PSI 语义增强**: `JavaPsiContextExtractor` 新增对 Lombok `@Data`、`@Getter`、`@Setter`、`@Value`、`@Builder`、`@AllArgsConstructor`、`@RequiredArgsConstructor`、`@NoArgsConstructor` 及 `@Slf4j` / `@Log4j2` / `@Log` / `@Log4j` / `@CommonsLog` 的合成成员识别，并在类大纲中展开非 JDK 父类与接口方法签名，提升 Spring Boot 服务与 DTO 补全准确率。
- **实证最优 Hybrid 上下文窗口**: 基于 2KB/8KB/16KB/24KB 文件与连续 5 步 KV-Cache 真机 TTFT 对比实验，将默认上下文参数从 `24000 / 8000 / 4000` 调优为 `wholeFileMaxChars=12000`、`maxPrefixChars=8000`、`maxSuffixChars=2500`，显著降低中大型文件冷启动首字延迟并保持方法头 KV-Cache 对齐。
- **接受后（post-Tab）静默投机预取**: IDEA 与 VS Code 均新增纯静态规划与节流（1500ms 冷却）后台下一行投机预取（`supersedePrevious=false`），按下 `Tab` 后紧接 `Enter` 可直接从快速缓存 0ms 命中或合并复用。
- **VS Code 核心体验与 IDEA 对齐**:
  - 新增 `src/scopePlanner.js`（共 15 个无环模块），默认 `multiLineMode: "auto"`，实现词法级作用域粒度控制、流式早停与后处理截断。
  - 缓存升级为 SHA-256 键值与 30s 行索引快速/滑动缓存（`cacheGetFastHit`），接入 350ms 孤儿宽限期 `InFlightCompletionCoalescer`、后处理优先入库、`=` 赋值 0.45x 自适应防抖（下限 70ms）、280ms 延迟加载状态指示（消除微秒闪动）及启动/切网关 Keep-Alive 预连接。
  - `postProcess.js` 对齐 `healMissingStatementSemicolon` 与 Step 1d 单前导空格去重；`contextEngine.js` 邻居摘要纳入状态生命周期 LRU 缓存。
  - `inlineTransform.js` 支持 `onProgress` 实时汇报生成字数与 TTFT 并跳过无变更编辑；控制中心控制菜单新增一键切换补全长度模式（`Auto` / `Line` / `Block`）。
- **混沌并发、100KB 边界与企业级真机全量验证**: IDEA 新增 `ChaosConcurrencyAndPerfTest`（100 线程并发混沌、100KB 极限多语言、P99 本地微基准）及 48 项企业级实测 `EnterpriseStressLiveBenchmarkTest`（`liveStressBenchmark`），VS Code 完成 728 项确定性测试、52 项综合实测与 30 项括号配平实测；发布前统一以实际后处理结果写入缓存与在途合并槽。

## 1.11.0

- **模块化 DAG 架构重构**: 将扩展拆分重构为轻量入口 `extension.js` 与 `src/` 下 14 个单职责 CommonJS 模块（`constants` / `state` / `config` / `stats` / `cache` / `javaLang` / `lexer` / `contextEngine` / `postProcess` / `transport` / `ui` / `completionProvider` / `inlineTransform` / `nextEdit`），依赖图严格无环且零外部运行时 npm 依赖。
- **低延迟传输与双通道隔离**: 新增 HTTP/HTTPS `Keep-Alive` 连接池与首字延迟（TTFT）EMA 观测；拆分 `autocomplete` 与 `command` 双请求通道，并在执行行内编辑/生成注释期间锁定目标编辑器，避免幽灵文请求互相取消或冲突；新增前缀滑动 LRU 缓存与语法感知自适应防抖。
- **多语言上下文与 KV-Cache 优化**: 扩展 JS/TS/JSX/TSX、Go、Rust、C/C++/C# 的 imports 提取、作用域链、符号大纲与前缀边界对齐；新增跨标签页相关文件签名摘要，并将静态文件头与 imports 前置以提升 Prompt 缓存命中率。
- **5 档思考强度与纯文本控制中心**: 升级思考强度为 `Fast`（默认）/ `Low` / `Medium` / `High` / `Max`（兼容旧别名，行内 Chat-FIM 强制关闭思考）；全面移除 `package.json` 与运行时 UI 中的 emoji；升级状态栏控制中心，新增一键暂停/恢复自动补全（`dsAutocomplete.enabled` / `dsAutocomplete.toggleEnabled`）、`/v1/models` 动态模型拉取（`dsAutocomplete.fetchModels`）、`SecretStorage` 安全加密存储 API Key（`dsAutocomplete.setApiKey`）以及 TTFT 延迟展示。
- **工程门禁与自动化测试流水线**: 新增 `scripts/check-project.js`（校验 `package.json`、`.vscodeignore`、`node --check`、CRLF、DAG 无环与零 UI emoji）及 `scripts/run-all-tests.js`，并在 `package.json` 中提供 `npm run check` / `npm test` / `npm run test:live` / `npm run package` 脚本。

## 1.10.0 (2026-07-26)

- **全局编辑预测(NES 完全体)**: 命令 `DS Autocomplete: 预测下一处编辑(全局)`(快捷键 **Ctrl+Alt+E**)——最近编辑历史+全文件发给模型, 预测文件**任意位置**的下一个修改; 光标自动跳过去, range 替换幽灵文, Tab 接受/Esc 拒绝
- **删除类预测一键删除**: 模型建议删行时弹确认通知, 点删除整行消失(含换行不留空行), 忽略不动文件
- 输出协议用 old/new 文本定位不信行号(防幻觉); old 不在文件中逐字存在 -> 拒绝展示
- 默认快捷键避开 Code Runner 的 Ctrl+Alt+N(全局无 when 抢键实锤)
- 幂等供给: 跳转双触发(自动+显式)不再顶掉预计算幽灵文; 大文件(>60000字符)截断偏移重定基; 空响应状态栏复位
- **debug 开关启动时初始化**(此前只在配置变化事件赋值, 启动前已开启的场景 dbg 永远不输出)
- nextEdit 全程无条件日志(输出面板 [nextEdit] 前缀), 排查"按了没反应"不用开 debug
- chat 请求抽取共用 `requestChat`(comment-to-code 与编辑预测同管道); JSON mode(`response_format: json_object`)
- mock SSE 修复: 补 chat 形态 delta.content(此前 chat 响应内容永远空串)

## 1.9.5 (2026-07-26)

- 全文件模式 `wholeFileMaxChars`(默认 24000): 小文件整篇喂给模型不截断——DeepSeek V4 官方文档实测上下文 1M + prompt 缓存命中价仅 2%, 全量上下文接近免费。单行模式保持 800/200 快优先不参与

## 1.9.4 (2026-07-26)

- 连锁补全 `chainedTab`(Cursor Tab/Zed edit-prediction 同款): Tab 接受一段后 50ms 自动触发下一段, tab-tab-tab 连续心流。防抖+缓存兜底不打爆 API,可在设置关闭
- **改正模式**(NES/Zeta 范式): 模型输出与光标前行"相似但不同"且该行在最近编辑缓冲 -> 补全项 range 覆盖旧行, Tab 接受=替换而不是追加。安全门: 非最近编辑行绝不触发, 防误删
- 注释前缀对齐: 模型改正/重复前常先输出解释注释("# 应该是…"), 注释 vs 代码相似度≈0 会把对齐打飞 -> 前导注释跳过对齐但保留在文本里

## 1.9.3 (2026-07-26)

- 前缀去重: 模型把光标前已写好的代码又输出一遍时裁掉——整行重复丢行(trim后精确匹配才裁), 行内重叠按字符裁(replacePartialWord=true 时跳过)
- 边界保证: 模型想改正用户代码时输出不同, 不匹配不裁, 原样保留
- 修 Cmd+Right 间歇补全错乱: editor.edit() 期间 VSCode 同步派发光标事件, 被拒判分支清空状态导致 remainder 丢失 -> 全新 API 补全顶替。引入 `_partialAcceptInFlight` 旗子 + 快照模式根治(v1.6.2 的 null guard 只治了崩溃没治病根)

## 1.9.2 (2026-07-26)

- 上下文窗口提升: maxPrefixChars 2000->8000(≈200行代码), maxSuffixChars 1500->4000(≈100行)——DeepSeek prompt 缓存让重复前缀只收 10% 费用,大上下文接近免费
- 单行模式仍保持 800/200 小窗口(快优先)

## 1.9.1 (2026-07-26)

- comment-to-code token 预算提升: med 800->8000, max 2000->16000(实测官方 API 接受 40000)
- 新增 `chatMaxTokens` 覆盖项(0=自动,想要 40000 直接填,上限 128000)
- max_tokens 是上限不是消费——短回答只花几个 token,长实现不再被截断

## 1.9.0 (2026-07-26)

- 思考强度两档 `chatThinking`: `med`(默认,显式关思考) / `max`(开思考 + max_tokens 提到 2000)。实测官方 API **不传参数默认开思考**,reasoning 烧光 max_tokens 还拖慢 comment-to-code 数秒;med 档实测省 ~95% token。仅作用 chat 路径,FIM 端点实测免疫

## 1.8.0 (2026-07-26)

- 最近编辑注入(Continue recentlyEdited 轻量版):跨文件追踪刚改过的行写进 prompt 头部——改完 A 文件,B 文件补全新签名。光标 ±1 行排除防与 prefix 重复,300 字符预算硬顶

## 1.7.0 (2026-07-26)

- 作用域链注入:prompt 头部标注 `class > def` 链,长函数被 maxPrefixChars 截断后模型也知道自己在哪个函数里
- 符号大纲:文件内全部 def/class 签名入 prompt,调函数不瞎编名字
- 后处理加强:复读循环截断(同行重复 3 次) + 括号整体配平(截断丢弃/跨行闭合保留)
- 修 `unitLen` 未声明——v1.6.3 缩进修复在「光标在缩进内 + 多行补全」时异常被吞,幽灵文静默消失(生产 bug)

## 1.6.4 (2026-07-26)

- 修 6 个逻辑 bug:dedup 越界(单行文档崩溃)/chat 请求无互斥/历史无去重/postProcess 越界防护/mock URI 非幂等/T3 假阳性(测试通过竟建立在崩溃之上)

## 1.6.3 (2026-07-25)

- 去重:模型把光标后下文重抄一遍时,裁掉与 suffix 重复的前缀
- 缩进对齐重写:自动检测文档缩进风格(tabs/spaces/宽度),正负相对缩进都处理(dedent 不再被 clamp 掉)

## 1.6.2 (2026-07-25)

- 修 Cmd+Right/Cmd+Down 部分接受时 `_lastSuggestion` 被异步清空的 null.text 崩溃

## 1.6.1 (2026-07-25)

- comment-to-code 提示词全中文(systemMsg + userMsg)

## 1.6.0 (2026-07-25)

- comment-to-code 模式:光标在注释后自动切 chat/completions,注释当指令生成实现代码(Copilot Next Edit 同款)

## 1.5.x (2026-07-24/25)

- 1.5.5 性能:模块级预编译正则 + imports 缓存 + 单行小前缀,maxPrefixChars 默认 2000
- 1.5.4 选区非空时跳过补全(Tabby 同款)
- 1.5.3 InlineCompletionItem 绑接受命令回调,100% 可靠替代光标位置推断
- 1.5.2 流式早停:5 token(单行)/8 token(多行)即展示
- 1.5.1 智能上下文:文件路径 + imports + 函数边界对齐
- 1.5.0 幽灵文接受检测 + 请求生命周期追踪 + 每语言禁用开关

## 1.4.x (2026-07-24)

- 1.4.3 放宽多行 stop token(\n\n->\n\n\n),函数体内空行不再截断 return
- 1.4.2 修 FIM 格式:删除错误的 fim token 包裹,DeepSeek 要裸文本
- 1.4.0/1.4.1 selectedCompletionInfo(Continue 同款):VSCode 权威状态替代手动追踪

## 1.3.9 (2026-07-24)

- 建议历史存档+恢复:状态被 widget/IME/竞态清除后,从历史恢复幽灵文

## 1.3.2 (2026-07-24)

- 修「跟着幽灵文打字时幽灵文被顶没」:`replacePartialWord` 给补全项设置的 `range` 会让 VSCode 原生「敲匹配字符->收缩幽灵文」机制失效,每个击键都整段打掉重查。默认改为 `false`,补全项不再携带 range,幽灵文跟随输入持续收缩显示。想恢复 mid-word 替换行为可手动开(不推荐)

## 1.3.1 (2026-07-24)

- 关掉 VSCode 词索引(`wordBasedSuggestions: off`)+ suggest widget 词项(`suggest.showWords: false`),解决自带索引压幽灵文
- debounce 默认 350->200ms,响应快 ~40%

## 1.3.0 (2026-07-24)

- 打字跟随幽灵文(instant remainder):键入字符匹配当前建议开头时立即返回剩余部分,跳过 debounce 和 API

## 1.2.0 (2026-07-24)

- 空括号(`print()`)光标停其中自动触发补全
- `inlineSuggest.suppressSuggestions: true` 幽灵文优先于 suggest widget

## 1.1.3 (2026-07-24)

- Cmd+Down 逐行接受

## 1.1.2 (2026-07-24)

- 修「一行写一半不弹补全」:上一次请求发出后 debounceMs 窗口内的击键被直接丢弃且不再调度防抖定时器——最后一下击键被吞,补全永远不出现。现在每次击键都重排定时器,被取代的 Promise 立即 resolve 不悬挂
- 未闭合字符串不再默认跳过补全:半行代码常带开引号(`print("hel`),FIM 原生支持字符串内补全。新增 `skipInString` 开关(默认关)
- `enabledLanguages` 默认 `["*"]` 全文件类型生效
- 新增 mock 宿主回归测试 `node test/mock-host-test.js`

## 1.1.1

- 移除预置 API key,首次启动弹窗引导用户配置

## 1.1.0

- LRU 缓存、SSE 流式提前退出、逐词接受(Cmd+Right)、失败重试、本地统计

## 1.0.0 (initial)

- First release — DeepSeek V4 FIM inline code completion
