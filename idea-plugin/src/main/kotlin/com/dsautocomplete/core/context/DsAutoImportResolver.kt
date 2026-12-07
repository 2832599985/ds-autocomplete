package com.dsautocomplete.core.context

import com.dsautocomplete.core.model.DocumentPosition
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.privacy.DsIgnoreFilter
import java.nio.file.Paths

data class AutoImportSpec(
    val symbol: String,
    val line: Int,
    val replaceStartOffset: Int?,
    val replaceEndOffset: Int?,
    val insertOffset: Int,
    val insertText: String,
    val previewText: String,
) {
    val isMergeReplacement: Boolean
        get() = replaceStartOffset != null && replaceEndOffset != null
}

/**
 * Deterministic Tab-to-Import resolver across Java, Kotlin, TypeScript/JavaScript/JSX/TSX, and Python.
 *
 * Only emits imports verified against open workspace neighbor files (or caller-supplied project
 * PSI class FQN lookup), guaranteeing zero hallucinated module paths or package names.
 */
object DsAutoImportResolver {
    private val JS_TS_LANGS = setOf("javascript", "typescript", "javascriptreact", "typescriptreact")

    private val BUILTIN_GLOBALS = setOf(
        "String", "Number", "Boolean", "Object", "Array", "Function", "Symbol", "BigInt",
        "Math", "Date", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
        "Promise", "Map", "Set", "WeakMap", "WeakSet", "JSON", "Intl", "Reflect", "Proxy",
        "Buffer", "Uint8Array", "Int32Array", "Float64Array", "ArrayBuffer", "URL", "URLSearchParams",
        "System", "Integer", "Long", "Double", "Float", "Short", "Byte", "Character", "Void",
        "Class", "Thread", "Runnable", "Throwable", "Exception", "RuntimeException", "Override",
        "Deprecated", "SuppressWarnings", "SafeVarargs", "FunctionalInterface", "StringBuilder",
        "Unit", "Any", "Nothing", "List", "MutableList", "MutableMap", "MutableSet", "Pair", "Triple",
        "Sequence", "Result", "Lazy",
        "Dict", "Tuple", "Optional", "Union", "Callable", "Iterable", "Iterator",
    )

    private val LANG_KEYWORDS = setOf(
        "function", "return", "const", "let", "var", "async", "await", "import", "export", "from",
        "default", "class", "interface", "type", "enum", "extends", "implements", "public", "private",
        "protected", "static", "final", "void", "boolean", "string", "number", "object", "symbol",
        "undefined", "null", "true", "false", "this", "super", "new", "throw", "catch", "finally",
        "switch", "case", "break", "continue", "while", "for", "else", "elif", "typeof", "instanceof",
        "yield", "delete", "package", "record", "None", "True", "False", "self", "cls", "lambda",
        "fun", "val", "when", "data", "sealed", "companion", "internal", "open", "override",
    )

    fun isSymbolAlreadyImportedInText(docText: String, symbol: String): Boolean {
        if (docText.isEmpty() || symbol.isEmpty()) return false
        val symRe = Regex("\\b${Regex.escape(symbol)}\\b")
        val lines = docText.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        var inMultilineImport = false
        for (i in 0 until minOf(lines.size, 120)) {
            val t = lines[i].trim()
            if (t.isEmpty() || t.startsWith("//") || t.startsWith("#")) continue
            if (inMultilineImport) {
                if (symRe.containsMatchIn(t)) return true
                if ("from " in t || t.endsWith(";") || ')' in t) {
                    inMultilineImport = false
                }
                continue
            }
            if (t.startsWith("import ") || t.startsWith("import{") || t.startsWith("from ")) {
                val importPart = if (';' in t) t.substring(0, t.indexOf(';') + 1) else t
                if (symRe.containsMatchIn(importPart)) return true
                if (('{' in importPart && '}' !in importPart) || (importPart.endsWith("(") && ')' !in importPart)) {
                    inMultilineImport = true
                }
            }
        }
        return false
    }

    /**
     * Merges an [AutoImportSpec] whose target offset/range overlaps an NES replacement span `[delStart, delEnd)`
     * directly into [replacementText] so single-transaction `Document.replaceString` never drops or double-shifts imports.
     */
    fun mergeOverlappingImportIntoReplacement(
        docText: String,
        delStart: Int,
        delEnd: Int,
        replacementText: String,
        imp: AutoImportSpec,
    ): String {
        if (imp.insertText.isEmpty() || isSymbolAlreadyImportedInText(replacementText, imp.symbol)) {
            return replacementText
        }
        if (imp.isMergeReplacement) {
            val rs = imp.replaceStartOffset!!
            val re = imp.replaceEndOffset!!
            if (rs in 0..re && re <= docText.length) {
                val oldImpLine = docText.substring(rs, re)
                if (oldImpLine.isNotEmpty() && replacementText.contains(oldImpLine)) {
                    return replacementText.replaceFirst(oldImpLine, imp.insertText)
                }
            }
        }
        val impOff = imp.replaceStartOffset ?: imp.insertOffset
        if (impOff <= delStart) {
            val sep = if (imp.insertText.endsWith("\n")) "" else "\n"
            return imp.insertText + sep + replacementText
        }
        val repLines = replacementText.split('\n').toMutableList()
        var insIdx = 0
        for (i in 0 until minOf(repLines.size, 40)) {
            val t = repLines[i].trim()
            if (t.startsWith("package ") ||
                t.startsWith("import ") ||
                t.startsWith("from ") ||
                t.startsWith("#!") ||
                Regex("^['\"]use\\s+\\w+['\"]").containsMatchIn(t)
            ) {
                insIdx = i + 1
            } else if (t.isNotEmpty() && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*") && !t.startsWith("#")) {
                break
            }
        }
        repLines.add(insIdx, imp.insertText.trimEnd('\r', '\n'))
        return repLines.joinToString("\n")
    }

    fun extractCandidateNewSymbols(doc: DocumentSnapshot, newCode: String): List<String> {
        if (newCode.isBlank()) return emptyList()
        val lang = DsConstants.normalizeLanguageId(doc.languageId.ifBlank { doc.fileName })
        val allowLower = lang in JS_TS_LANGS || lang == "python"
        val tokenRe = if (allowLower) {
            Regex("\\b[A-Za-z_\$][A-Za-z0-9_\$]{2,48}\\b")
        } else {
            Regex("\\b[A-Z][A-Za-z0-9_\$]{1,48}\\b")
        }
        val existingText = doc.normalizedText
        val out = ArrayList<String>(6)
        val seen = HashSet<String>()
        for (m in tokenRe.findAll(newCode)) {
            val sym = m.value
            if (!seen.add(sym)) continue
            if (sym in BUILTIN_GLOBALS || sym in LANG_KEYWORDS) continue
            val esc = Regex.escape(sym)
            val wordRe = Regex("\\b$esc\\b")
            if (wordRe.containsMatchIn(existingText)) continue
            val localDeclRe = Regex(
                "\\b(?:const|let|var|val|fun|function|class|interface|type|enum|def|record|object|struct)\\s+$esc\\b|\\basync\\s+(?:function|def)\\s+$esc\\b",
            )
            if (localDeclRe.containsMatchIn(newCode)) continue
            if (isSymbolAlreadyImportedInText(newCode, sym)) continue
            out.add(sym)
            if (out.size >= 6) break
        }
        return out
    }

    fun resolve(
        doc: DocumentSnapshot,
        newCode: String,
        neighbors: List<NeighborFileSnapshot>,
        psiClassFqnLookup: ((symbol: String) -> String?)? = null,
    ): AutoImportSpec? {
        val candidates = extractCandidateNewSymbols(doc, newCode)
        if (candidates.isEmpty()) return null
        val curLang = DsConstants.normalizeLanguageId(doc.languageId.ifBlank { doc.fileName })

        for (sym in candidates) {
            for (nd in neighbors) {
                if (nd.uri == doc.uri || nd.text.isBlank()) continue
                if (DsIgnoreFilter.isBuiltinSensitiveOrNoise(nd.uri, nd.fileName)) continue
                val spec = buildFromNeighbor(doc, curLang, sym, nd)
                if (spec != null) return spec
            }
            if ((curLang == "java" || curLang == "kotlin") && psiClassFqnLookup != null) {
                val fqn = try {
                    psiClassFqnLookup(sym)
                } catch (_: Throwable) {
                    null
                }
                if (!fqn.isNullOrBlank() && '.' in fqn) {
                    val pkg = fqn.substringBeforeLast('.')
                    if (pkg != "java.lang") {
                        val spec = buildJvmImportSpec(doc, curLang, sym, pkg)
                        if (spec != null) return spec
                    }
                }
            }
        }
        return null
    }

    private fun buildFromNeighbor(
        doc: DocumentSnapshot,
        curLang: String,
        symbol: String,
        neighbor: NeighborFileSnapshot,
    ): AutoImportSpec? {
        val nLang = DsConstants.normalizeLanguageId(neighbor.languageId.ifBlank { neighbor.fileName })
        if (curLang in JS_TS_LANGS && nLang in JS_TS_LANGS) {
            return buildJsTsImportSpec(doc, symbol, neighbor)
        }
        if ((curLang == "java" || curLang == "kotlin") && (nLang == "java" || nLang == "kotlin")) {
            val pkgMatch = Regex("^\\s*package\\s+([\\w.]+)\\s*;?", RegexOption.MULTILINE).find(neighbor.text)
                ?: return null
            val targetPkg = pkgMatch.groupValues[1]
            val declRe = Regex("\\b(?:class|interface|enum|record|object)\\s+${Regex.escape(symbol)}\\b")
            if (!declRe.containsMatchIn(neighbor.text)) return null
            return buildJvmImportSpec(doc, curLang, symbol, targetPkg)
        }
        if (curLang == "python" && nLang == "python") {
            return buildPythonImportSpec(doc, symbol, neighbor)
        }
        return null
    }

    private fun buildJvmImportSpec(
        doc: DocumentSnapshot,
        curLang: String,
        symbol: String,
        targetPkg: String,
    ): AutoImportSpec? {
        val curPkg = Regex("^\\s*package\\s+([\\w.]+)\\s*;?", RegexOption.MULTILINE)
            .find(doc.normalizedText)?.groupValues?.get(1).orEmpty()
        if (curPkg == targetPkg) return null

        val lines = doc.lines
        var insertLine = 0
        for (i in 0 until minOf(lines.size, 100)) {
            val t = lines[i].trim()
            if (t.startsWith("package ") || t.startsWith("import ")) {
                insertLine = i + 1
            }
        }
        val semi = if (curLang == "java") ";" else ""
        val stmt = "import $targetPkg.$symbol$semi"
        if (doc.normalizedText.contains(stmt)) return null
        val needsBlank = insertLine > 0 && lines.getOrElse(insertLine - 1) { "" }.trim().startsWith("package ")
        val offset = doc.offsetAt(DocumentPosition(insertLine, 0))
        return AutoImportSpec(
            symbol = symbol,
            line = insertLine,
            replaceStartOffset = null,
            replaceEndOffset = null,
            insertOffset = offset,
            insertText = (if (needsBlank) "\n" else "") + stmt + "\n",
            previewText = stmt,
        )
    }

    private fun computeRelativeJsModule(fromUri: String, toUri: String, fallbackName: String): String {
        val cleanFrom = fromUri.removePrefix("file://").replace('\\', '/').substringBefore('?')
        val cleanTo = toUri.removePrefix("file://").replace('\\', '/').substringBefore('?')
        val rawRel = try {
            if ('/' in cleanFrom && '/' in cleanTo) {
                val fromDir = Paths.get(cleanFrom.trimStart { it == '/' && cleanFrom.getOrNull(2) == ':' }).parent
                val toFile = Paths.get(cleanTo.trimStart { it == '/' && cleanTo.getOrNull(2) == ':' })
                if (fromDir != null) fromDir.relativize(toFile).toString().replace('\\', '/') else ""
            } else {
                ""
            }
        } catch (_: Throwable) {
            ""
        }
        var mod = rawRel.ifBlank { fallbackName.ifBlank { cleanTo.substringAfterLast('/') } }
            .replace(Regex("\\.(?:[cm]?tsx?|[cm]?jsx?)\$", RegexOption.IGNORE_CASE), "")
            .replace(Regex("/index\$", RegexOption.IGNORE_CASE), "")
        if (mod.isEmpty()) mod = "./index"
        return if (mod.startsWith(".")) mod else "./$mod"
    }

    private fun buildJsTsImportSpec(
        doc: DocumentSnapshot,
        symbol: String,
        neighbor: NeighborFileSnapshot,
    ): AutoImportSpec? {
        val esc = Regex.escape(symbol)
        val namedRe = Regex(
            "\\bexport\\s+(?:declare\\s+)?(?:async\\s+)?(?:class|function|interface|type|enum|const|let|var)\\s+$esc\\b|\\bexport\\s*\\{[^}]*\\b$esc\\b"
        )
        val defaultRe = Regex("\\bexport\\s+default\\s+(?:class|function)?\\s*$esc\\b")
        val isNamed = namedRe.containsMatchIn(neighbor.text)
        val isDefault = !isNamed && defaultRe.containsMatchIn(neighbor.text)
        if (!isNamed && !isDefault) return null

        val modSpec = computeRelativeJsModule(doc.uri, neighbor.uri, neighbor.fileName)
        val lines = doc.lines
        if (isNamed) {
            val mergeRe = Regex("^(\\s*import\\s*\\{\\s*)([^}]+?)(\\s*}\\s*from\\s*['\"])([^'\"]+)(['\"]\\s*;?)")
            for (i in 0 until minOf(lines.size, 80)) {
                val m = mergeRe.find(lines[i]) ?: continue
                if (m.groupValues[4] == modSpec) {
                    val existing = m.groupValues[2].trim().trimEnd(',')
                    val merged = "${m.groupValues[1]}$existing, $symbol${m.groupValues[3]}${m.groupValues[4]}${m.groupValues[5]}"
                    val startOff = doc.offsetAt(DocumentPosition(i, 0))
                    val endOff = doc.offsetAt(DocumentPosition(i, m.value.length))
                    return AutoImportSpec(
                        symbol = symbol,
                        line = i,
                        replaceStartOffset = startOff,
                        replaceEndOffset = endOff,
                        insertOffset = startOff,
                        insertText = merged,
                        previewText = merged.trim(),
                    )
                }
            }
        }

        var insertLine = 0
        for (i in 0 until minOf(lines.size, 80)) {
            val t = lines[i].trim()
            if (Regex("^['\"]use\\s+\\w+['\"]").containsMatchIn(t) || t.startsWith("#!") || t.startsWith("import ")) {
                insertLine = i + 1
            } else if (t.isNotEmpty() && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*")) {
                break
            }
        }
        val stmt = if (isDefault) "import $symbol from \"$modSpec\";" else "import { $symbol } from \"$modSpec\";"
        val offset = doc.offsetAt(DocumentPosition(insertLine, 0))
        return AutoImportSpec(
            symbol = symbol,
            line = insertLine,
            replaceStartOffset = null,
            replaceEndOffset = null,
            insertOffset = offset,
            insertText = "$stmt\n",
            previewText = stmt,
        )
    }

    private fun buildPythonImportSpec(
        doc: DocumentSnapshot,
        symbol: String,
        neighbor: NeighborFileSnapshot,
    ): AutoImportSpec? {
        val esc = Regex.escape(symbol)
        val declRe = Regex("^(?:class|def|async\\s+def)\\s+$esc\\b|^$esc\\s*=", RegexOption.MULTILINE)
        if (!declRe.containsMatchIn(neighbor.text)) return null
        val modName = neighbor.fileName.ifBlank { neighbor.uri.substringAfterLast('/') }
            .replace(Regex("\\.pyi?\$", RegexOption.IGNORE_CASE), "")
        if (modName.isEmpty() || !Regex("^[A-Za-z_]\\w*\$").matches(modName)) return null

        val lines = doc.lines
        val mergeRe = Regex("^(from\\s+${Regex.escape(modName)}\\s+import\\s+)([^#\\r\\n]+)(.*)\$")
        for (i in 0 until minOf(lines.size, 80)) {
            val m = mergeRe.find(lines[i]) ?: continue
            if ('(' !in m.groupValues[2]) {
                val merged = "${m.groupValues[1]}${m.groupValues[2].trim().trimEnd(',')}, $symbol${m.groupValues[3]}"
                val startOff = doc.offsetAt(DocumentPosition(i, 0))
                val endOff = doc.offsetAt(DocumentPosition(i, lines[i].length))
                return AutoImportSpec(
                    symbol = symbol,
                    line = i,
                    replaceStartOffset = startOff,
                    replaceEndOffset = endOff,
                    insertOffset = startOff,
                    insertText = merged,
                    previewText = merged.trim(),
                )
            }
        }

        var insertLine = 0
        for (i in 0 until minOf(lines.size, 60)) {
            val t = lines[i].trim()
            if (t.startsWith("#!") || Regex("^#\\s*-\\*-").containsMatchIn(t) || t.startsWith("import ") || t.startsWith("from ")) {
                insertLine = i + 1
            } else if (t.isNotEmpty() && !t.startsWith("#") && !t.startsWith("\"\"\"") && !t.startsWith("'''")) {
                break
            }
        }
        val stmt = "from $modName import $symbol"
        val offset = doc.offsetAt(DocumentPosition(insertLine, 0))
        return AutoImportSpec(
            symbol = symbol,
            line = insertLine,
            replaceStartOffset = null,
            replaceEndOffset = null,
            insertOffset = offset,
            insertText = "$stmt\n",
            previewText = stmt,
        )
    }
}
