# DS Autocomplete for IntelliJ IDEA (v1.12.0)

面向 IntelliJ IDEA（兼容 2025.3+ / 2026.3，Java 25）的纯原生 Kotlin/JVM DeepSeek V4 / V4.1 代码补全与内联重构插件。

## 架构特性（Route A 纯原生实现）

- **零外部进程依赖**：纯 Kotlin/JVM 构建，基于 `java.net.http.HttpClient` HTTP/1.1 Keep-Alive 长连接直连 DeepSeek FIM / Chat-FIM / Chat API（回环代理地址自动绕过系统代理）。
- **双通道请求隔离**：`AUTOCOMPLETE`（行内补全/注释转代码）与 `COMMAND`（内联编辑/优化/修复/生成注释/下一处编辑）独立管控生命周期，快速打字并发顶替不会误杀正在执行的长耗时指令。
- **IDEA 原生内联灰字补全**：接入 `com.intellij.inline.completion.provider`（`DebouncedInlineCompletionProvider`），原生支持 `Tab` 采纳、`Alt+Shift+\` 手动唤起与 `Esc` 取消，并通过 `DsLookupActionPromoter` 自动协调原生 Java 语法联想与 Live Template。
- **极速零卡顿补全热路径**：启动时自动预热 Keep-Alive 连接池，内置精确回退/1~40 字符滑动缓存（0ms 响应）、**在途前缀请求合并**（打字续写直接复用未完成的流式请求，350ms 孤儿宽限防误杀）与 **接受后（post-Tab）静默投机预取下一行**；结合实证调优的 Hybrid 上下文窗口（`12000 / 8000 / 2500`）显著降低中大型文件冷启动 TTFT；前置 ReadAction 仅采集最小快照，PSI 上下文按光标偏移与修改计数智能缓存。
- **Java PSI 跨类语义 & Lombok 增强**：`JavaPsiContextExtractor` 优先解析点号链式调用接收者类型，支持识别 Lombok `@Data` / `@Getter` / `@Setter` / `@Value` / `@Builder` / `@AllArgsConstructor` / `@RequiredArgsConstructor` / `@NoArgsConstructor` / `@Slf4j` / `@Log4j2` 等合成成员，并在大纲中引入非 JDK 父类/接口方法签名，结合按距离优先的局部变量与跨标签页邻居缓存生成高命中补全，在输出阶段自动修复语句末尾缺失分号与多余单空格。
- **词法级括号自愈 & 纯净注释护盾**：多语言词法扫描器（支持 Java 文本块、Kotlin/Rust 原始字符串、JS 模板字面量与正则）自动剥离外部已闭合括号并补齐未闭合内层块；生成注释后自动剥离 Javadoc `<p>`/`{@link}`/`{@code}` 标签，并通过 100% 非注释代码 Token 比对拦截逻辑篡改。
- **IDEA Document 安全写入**：所有输出统一归一化为纯 LF（`\n`），杜绝 IntelliJ `Document` 因 `\r\n` 抛出换行符异常。

## 磁盘安装方法

1. 构建或获取分发包：`idea-plugin/build/distributions/ds-autocomplete-idea-1.12.0.zip`
2. 在 IntelliJ IDEA 中打开 `Settings -> Plugins`
3. 点击右上角齿轮图标 -> `Install Plugin from Disk...`
4. 选择 `ds-autocomplete-idea-1.12.0.zip` 并点击 `OK / Apply`（如需重启 IDE 按提示确认即可）。

## 配置说明

打开 `Settings -> Tools -> DS Autocomplete`：

- **API Key**：通过 IntelliJ `PasswordSafe` 系统凭据库加密保存，不以明文写入项目或插件配置 XML。
- **API Base URL**：支持官方原生 FIM（留空或 `https://api.deepseek.com/beta/completions`）、OpenAI 兼容网关及本地代理（如 `http://127.0.0.1:8080/v1`）。
- **模型管理**：内置常用模型快捷选项，支持一键从远端 `/v1/models` 接口拉取可用模型列表，并提供连接测试按钮。
- **补全长度策略（`Smart` / `Line` / `Block`）**：默认启用 `Smart` 智能精简模式——行内表达式或已有代码的块内只补 1~2 句即停，空代码块/注释后/`@Override` 单成员仅补当前这一个逻辑块（绝不一次倾倒多个并列方法）；如需强制展开完整多行可直接按 `Alt+Shift+\`，或切换为 `Line`（单句极简）/ `Block`（完整多行）。
- **5 档思考强度（Thinking Tier）**：支持在设置面板与控制中心随时切换 `Fast`（极速，关闭思考）/ `Low` / `Medium` / `High` / `Max`。

## IDEA 原生交互与快捷键

- **自动行内灰字补全**：输入代码或注释后自动触发（或使用 `Alt+Shift+\` 手动呼出完整 Inline Completion）；无联想冲突时按 `Tab` 采纳整段，`Ctrl+Right` 按词局部采纳（`InsertInlineCompletionWordAction`），`End` 按行局部采纳（`InsertInlineCompletionLineAction`），`Esc` 取消。
- **Tab 优先让出 IDEA 原生语法联想 / Live Template**：默认开启 `preferIdeLookupOnTab`——当原生 Java 代码补全弹窗或 `sout` / `fori` 等 Live Template 处于激活状态时，自动隐藏竞争灰字并由 `DsLookupActionPromoter` 将 `Tab` 键交还给 IDEA；选择完原生联想项并收起弹窗后，AI 自动紧接续写后续代码（可在控制中心或 `Settings -> Tools -> DS Autocomplete` 一键切换优先级）。
- **AI 内联指令编辑（`Ctrl+Alt+K`）**：选中代码后按 `Ctrl+Alt+K`，在当前编辑器视口居中弹出原生 `JBPopup` 输入改造要求，输入框支持 `Up`/`Down` 翻阅历史指令、头部支持 `Alt+T` 一键切换 5 档思考强度，后台流式汇报字数与 TTFT，完成后自动跳过无变更写入并对修改范围提供柔和短暂高亮提示。
- **选中代码意图动作（`Alt+Enter`）**：在编辑器选中代码后按 `Alt+Enter`，直接呼出 4 项 `DS Autocomplete` 原生 `IntentionAction`：
  - `DS: AI 修改选中代码...`
  - `DS: 优化选中代码`
  - `DS: 找出并修复选中代码 Bug`
  - `DS: 生成代码注释`（支持选中区块或全文件，自动剔除 Javadoc HTML/内联标签）
- **编辑器右键聚合菜单**：右键编辑器顶部的 `DS Autocomplete` 非折叠分组以独立分隔线包裹上述 4 项常用操作，纯文字简洁呈现。
- **控制中心与状态栏（`Ctrl+Alt+Shift+M`）**：点击右下角状态栏 `DS: ...` 小部件或按 `Ctrl+Alt+Shift+M`，可快速开关自动补全、切换模型、切换 5 档思考强度、拉取远端模型、查看实时 TTFT / 平均延迟 / 缓存命中统计并一键跳转设置。
- **预测下一处编辑（`Alt+Shift+N`）**：基于近期编辑轨迹预测当前文件中下一处最可能需要修改的代码片段，定位并在编辑器内同步高亮目标区，弹窗提供随主题自适应的红绿 Diff 预览，支持 `Enter` 或 `Tab` 一键应用。
- **菜单入口**：`Tools -> DS Autocomplete` 提供切换模型/思考强度、预测下一处编辑、暂停/恢复自动补全与插件设置快捷入口。

## 构建与测试命令

在 `idea-plugin` 目录下执行（确保 `JAVA_HOME` 指向 JDK 25；如本机已安装 IDEA 可附带 `-PideaLocalPath="..."` 复用本地 SDK 加快构建）：

```powershell
# 运行确定性 JUnit 5 单元测试套件并打包安装归档
.\gradlew.bat test buildPlugin --no-daemon

# 运行真机 DeepSeek V4.1 + JDK javac / Python py_compile 实测基准与企业级 48 场景压测（需配置自己的接口地址与 Key，也可用 DS_API_BASE / DS_API_KEY / DS_MODEL 环境变量）
.\gradlew.bat liveBenchmark liveStressBenchmark "-Dds.apiBase=https://api.deepseek.com/beta/completions" "-Dds.apiKey=your-api-key" "-Dds.model=deepseek-v4.1-flash" --no-daemon
```
