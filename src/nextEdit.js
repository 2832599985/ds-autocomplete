"use strict";

const path = require("path");
const vscode = require("vscode");
const { RECENT_EDITS_TTL_MS } = require("./constants");
const { state } = require("./state");
const { outputChannel, isEditorReadonly } = require("./config");
const { requestChat } = require("./transport");
const { showStatus } = require("./ui");

// ══════════════════════════════════════════════════════════════════════
// 全局编辑预测(第二层, Cursor NES 同款) — 预测文件任意位置的下一个编辑
// ══════════════════════════════════════════════════════════════════════

// old 文本在文件中定位。逐字优先(多处出现取离光标最近); 失败按行 trim 模糊匹配
// 返回 {start, end} 字符偏移; 找不到返回 null。
function locateOldText(full, old, anchorOffset) {
  const hits = [];
  const pushExact = (needle) => {
    if (!needle) return;
    let i = full.indexOf(needle);
    while (i >= 0) { hits.push({ start: i, end: i + needle.length }); i = full.indexOf(needle, i + 1); }
  };
  pushExact(old);
  // CRLF 文件: 模型给的 old 是 \n 换行, 换成 \r\n 再精确找一次
  if (hits.length === 0 && full.includes("\r\n") && old.includes("\n")) {
    pushExact(old.replace(/\r?\n/g, "\r\n"));
  }
  if (hits.length === 0) {
    // 模糊: 按行 trim 比较(模型可能丢缩进); 去掉首尾空行, 保留内部空行
    const oldLines = old.replace(/\r/g, "").split("\n").map((l) => l.trim());
    while (oldLines.length && !oldLines[0]) oldLines.shift();
    while (oldLines.length && !oldLines[oldLines.length - 1]) oldLines.pop();
    if (oldLines.length === 0) return null;
    const docLines = full.split("\n");
    const offsets = [0];
    for (let r = 0; r < docLines.length; r++) offsets.push(offsets[r] + docLines[r].length + 1);
    const bare = (s) => s.replace(/\r$/, "");
    outer:
    for (let s = 0; s + oldLines.length <= docLines.length; s++) {
      for (let j = 0; j < oldLines.length; j++) {
        if (bare(docLines[s + j]).trim() !== oldLines[j]) continue outer;
      }
      // 命中: 覆盖整行(含缩进, 不含行尾 \r)
      const last = s + oldLines.length - 1;
      hits.push({ start: offsets[s], end: offsets[last] + bare(docLines[last]).length });
    }
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => Math.abs(a.start - anchorOffset) - Math.abs(b.start - anchorOffset));
  return hits[0];
}

async function nextEditCommand() {
  const log = (m) => outputChannel().appendLine(`[nextEdit] ${m}`);
  log("命令触发");
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    log("中止: 无活动编辑器(焦点不在代码页?)");
    vscode.window.showInformationMessage("DS: 请先把光标点进代码编辑器, 再按 Ctrl+Alt+E");
    return;
  }
  if (isEditorReadonly(editor)) {
    log("中止: 当前文档为只读");
    vscode.window.showInformationMessage("DS: 当前文档为只读，无法预测并应用编辑");
    return;
  }
  const document = editor.document;
  const uri = document.uri.toString();
  const initialVersion = typeof document.version === "number" ? document.version : null;
  log(`目标文件: ${document.uri.fsPath || uri}`);

  // 收集本文件最近编辑(P3 缓冲), 模型靠它判断"用户正在干什么"
  const now = Date.now();
  const edits = state.recentEdits.filter((e) => e.uri === uri && now - e.ts < RECENT_EDITS_TTL_MS);
  const editsText = edits.length
    ? edits.map((e, i) => `${i + 1}. [第${e.line + 1}行] ${e.text}`).join("\n")
    : "(无记录——按文件现状直接预测)";
  const fileName = document.uri.fsPath ? path.basename(document.uri.fsPath) : "untitled";

  // 超大文件绕光标截取; 截断后偏移需加 baseOffset 重定基
  let full = document.getText();
  let baseOffset = 0;
  if (full.length > 60000) {
    const cur = document.offsetAt(editor.selection.active);
    baseOffset = Math.max(0, cur - 30000);
    full = full.slice(baseOffset, cur + 30000);
  }

  const systemMsg = "你是代码编辑预测器。根据用户最近的编辑和文件内容,预测用户下一步最可能要做的修改。只输出 JSON,不要解释。";
  const userMsg = `文件: ${fileName}

最近编辑(按时间顺序):
${editsText}

文件全文:
${full}

预测下一步最可能的修改,严格输出 JSON(不要 markdown 代码块):
{"old": "要被替换的现有代码原文,必须在文件全文里逐字出现", "new": "替换后的新代码", "reason": "一句话中文原因"}
old 必须逐字存在于文件(含缩进),可以跨行;没有值得预测的修改就输出 {"old": "", "new": "", "reason": "无"}。`;

  showStatus("DS: 预测下一处编辑…");
  log(`发送请求(全文 ${full.length} 字符, 最近编辑 ${edits.length} 条)`);
  try {
    const raw = await requestChat(systemMsg, userMsg, null, { jsonMode: true, channel: "command" });
    log(`收到响应 ${raw ? raw.length : 0} 字符`);
    if (!raw) { showStatus("DS: 空响应", "$(warning)", 4000); return; }
    let pred = null;
    try { pred = JSON.parse(raw.trim()); } catch {
      const m = raw.match(/\{[\s\S]*\}/);
      if (m) { try { pred = JSON.parse(m[0]); } catch {} }
    }
    if (!pred || !pred.old) { log(`无可预测编辑: ${raw.slice(0, 80)}`); showStatus("DS: 暂无可预测的编辑", "$(info)", 4000); return; }

    if (initialVersion !== null && typeof document.version === "number" && document.version !== initialVersion) {
      log(`中止: 文档版本已变更 (${initialVersion} -> ${document.version})`);
      showStatus("DS: 文档在预测期间已修改，已取消过时建议", "$(warning)", 4000);
      return;
    }

    const anchor = document.offsetAt(editor.selection.active);
    const loc = locateOldText(full, String(pred.old), anchor - baseOffset);
    if (!loc) { log(`原文定位失败(幻觉?): old=${String(pred.old).slice(0, 50)}`); showStatus("DS: 预测原文不在文件中(已拒展示,防幻觉)", "$(warning)", 5000); return; }

    const startPos = document.positionAt(loc.start + baseOffset);
    const endPos = document.positionAt(loc.end + baseOffset);
    const range = new vscode.Range(startPos, endPos);
    const snapshotOldText = full.slice(loc.start, loc.end);
    if (document.getText(range) !== snapshotOldText) {
      log("中止: 实时文档文本与预测快照不一致");
      showStatus("DS: 文档在预测期间已修改，已取消过时建议", "$(warning)", 4000);
      return;
    }
    const newText = String(pred.new || "");
    // 纯删除预测(new 为空): 走可点击确认通知
    if (!newText.trim()) {
      log(`删除类预测: 建议删除「${String(pred.old).slice(0, 40)}」@line${startPos.line + 1}, 等待用户确认`);
      showStatus(`DS: 模型建议删除第${startPos.line + 1}行`, "$(trash)", 8000);
      const choice = await vscode.window.showInformationMessage(
        `DS: 模型建议删除第${startPos.line + 1}行「${String(pred.old).slice(0, 30)}」`,
        "删除", "忽略"
      );
      if (choice !== "删除") { log("用户忽略删除"); return; }
      if (
        (initialVersion !== null && typeof document.version === "number" && document.version !== initialVersion) ||
        document.getText(range) !== snapshotOldText
      ) {
        log("中止: 确认删除期间文档已修改");
        showStatus("DS: 文档在确认期间已修改，已取消删除", "$(warning)", 4000);
        return;
      }
      const fullNow = document.getText();
      const liveStartOff = document.offsetAt(startPos);
      const liveEndOff = document.offsetAt(endPos);
      const lineStartOff = document.offsetAt(new vscode.Position(startPos.line, 0));
      const brk = fullNow.indexOf("\n", liveEndOff);
      const before = fullNow.slice(lineStartOff, liveStartOff);
      const after = fullNow.slice(liveEndOff, brk < 0 ? fullNow.length : brk);
      let delRange = range;
      if (!before.trim() && !after.trim() && brk >= 0) {
        delRange = new vscode.Range(new vscode.Position(startPos.line, 0), document.positionAt(brk + 1));
      }
      const edit = new vscode.WorkspaceEdit();
      edit.delete(document.uri, delRange);
      await vscode.workspace.applyEdit(edit);
      log(`已删除 line${startPos.line + 1}(整行=${delRange !== range})`);
      showStatus("DS: 已删除", "$(check)", 3000);
      return;
    }
    state.pendingNextEdit = { uri, range, insertText: newText, version: initialVersion, oldText: snapshotOldText };
    editor.selection = new vscode.Selection(endPos, endPos);
    editor.revealRange(range);
    showStatus("DS: " + String(pred.reason || "下一处编辑"), "$(lightbulb)", 6000);
    log(`跳转 line=${startPos.line + 1}, new=${String(pred.new || "").slice(0, 50)}`);
    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  } catch (e) {
    log(`失败: ${e.message}`);
    showStatus("DS: 预测失败 " + String(e.message).slice(0, 40), "$(error)", 6000);
  }
}

function registerNextEditCommand(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("dsAutocomplete.nextEdit", nextEditCommand)
  );
}

module.exports = {
  locateOldText,
  nextEditCommand,
  registerNextEditCommand,
};
