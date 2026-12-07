package com.dsautocomplete.core.privacy

import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Privacy, secret, lockfile, minified-file, and `.gitignore` / `.dsignore` / `.cursorignore`
 * barrier enforced uniformly across active completions, neighbor tabs, recent edits, viewports, and NES.
 */
object DsIgnoreFilter {
    const val MAX_LINE_LENGTH_FOR_COMPLETION: Int = 2000
    private const val IGNORE_CACHE_TTL_MS: Long = 10_000L

    data class CompiledIgnoreRule(
        val regex: Regex,
        val negated: Boolean,
        val dirOnly: Boolean,
    )

    private data class CachedWorkspaceRules(
        val mtimeSignature: String,
        val loadedAtMs: Long,
        val rules: List<CompiledIgnoreRule>,
    )

    private val workspaceRulesCache = ConcurrentHashMap<String, CachedWorkspaceRules>()

    private val ALLOWED_ENV_TEMPLATES = setOf(
        ".env.example",
        ".env.sample",
        ".env.template",
        ".env.defaults",
        ".env.schema",
    )

    private val BUILTIN_SENSITIVE_EXACT_NAMES = setOf(
        ".env", ".npmrc", ".pypirc", ".netrc", ".htpasswd", ".pgpass", ".my.cnf",
        "id_rsa", "id_rsa.pub", "id_dsa", "id_ecdsa", "id_ed25519", "known_hosts", "authorized_keys",
        "credentials", "credentials.json", "service-account.json", "service_account.json",
        "client_secret.json", "secrets.yml", "secrets.yaml", "secrets.json", "secrets.toml",
        "vault.json", "kubeconfig", "terraform.tfstate", "terraform.tfstate.backup",
        "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock",
        "cargo.lock", "gemfile.lock", "poetry.lock", "pipfile.lock", "pdm.lock", "uv.lock",
        "composer.lock", "mix.lock", "pubspec.lock", "podfile.lock", "packages.lock.json",
        "gradle.lockfile", "flake.lock", "go.sum", "bazel.lock",
    )

    private val BUILTIN_BLOCKED_EXTENSIONS = setOf(
        "pem", "key", "p12", "pfx", "cer", "crt", "der", "csr", "jks", "keystore", "truststore",
        "kdbx", "asc", "gpg", "pgp", "age", "ovpn", "rdp", "tfvars",
        "class", "jar", "war", "ear", "pyc", "pyo", "pyd", "so", "dll", "dylib", "exe", "bin",
        "o", "obj", "a", "lib", "wasm", "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf", "zip",
        "tar", "gz", "7z", "rar", "woff", "woff2", "ttf", "eot", "mp3", "mp4", "mov", "sqlite", "db",
        "map", "snap",
    )

    private val BUILTIN_BLOCKED_SEGMENTS = setOf(
        ".git", ".svn", ".hg", "node_modules", "bower_components", "jspm_packages",
        ".next", ".nuxt", ".svelte-kit", ".output", ".turbo", ".parcel-cache", ".cache",
        ".nyc_output", "__pycache__", ".pytest_cache",
        ".mypy_cache", ".ruff_cache", ".tox", ".venv", "Pods", "DerivedData",
        ".gradle", ".idea", ".ssh", ".aws", ".gnupg", ".kube",
    )

    private val SOURCE_CODE_EXTENSIONS = setOf(
        "kt", "kts", "java", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
        "py", "pyi", "pyw", "go", "rs", "c", "cpp", "cc", "cxx", "h", "hpp", "hxx", "hh",
        "cs", "rb", "php", "swift", "scala", "sc", "groovy", "dart", "lua", "hs", "pl",
        "r", "sol", "zig", "ex", "exs", "nim", "jl", "coffee", "vue", "svelte",
    )

    private val RE_MINIFIED_OR_BUNDLE = Regex(
        "(?:\\.(?:min|bundle|chunk|prod|uglified|compiled)\\.(?:[cm]?js|css)|-lock\\.(?:json|yaml|yml))\\z",
        RegexOption.IGNORE_CASE,
    )
    private val RE_SENSITIVE_NAME = Regex(
        "(?:^|[._-])(?:secret|secrets|credential|credentials|private[_-]?key|apikey|api[_-]?key|id_rsa|id_ed25519)(?:[._-]|\\z)",
        RegexOption.IGNORE_CASE,
    )

    private val RE_SECRET_SK = Regex("\\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\\b")
    private val RE_SECRET_PAT = Regex("\\b(?:ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp)[_-][A-Za-z0-9_-]{12,}\\b")
    private val RE_SECRET_AWS = Regex("\\bAKIA[0-9A-Z]{16}\\b")
    private val RE_SECRET_BEARER = Regex("(Bearer\\s+)[A-Za-z0-9._~+/=-]{12,}", RegexOption.IGNORE_CASE)
    private val RE_SECRET_KV = Regex(
        "((?:api[_-]?key|secret|password|passwd|token)\\s*[:=]\\s*['\"])[^'\"\\r\\n]{6,}(['\"])",
        RegexOption.IGNORE_CASE,
    )

    fun normalizeSlashes(raw: String): String =
        raw.replace('\\', '/').substringBefore('?').substringBefore('#')

    fun isBuiltinSensitiveOrNoise(pathOrUri: String, explicitFileName: String = ""): Boolean {
        val normPath = normalizeSlashes(pathOrUri).removePrefix("file://")
        val baseName = (explicitFileName.ifBlank { normPath.substringAfterLast('/') }).trim()
        val lowerName = baseName.lowercase()
        if (lowerName.isEmpty()) return false

        if (lowerName in ALLOWED_ENV_TEMPLATES) return false
        if (lowerName == ".env" || lowerName.startsWith(".env.")) return true
        if (lowerName in BUILTIN_SENSITIVE_EXACT_NAMES) return true
        if (RE_MINIFIED_OR_BUNDLE.containsMatchIn(lowerName)) return true
        // Even for source extensions, block explicit `*.secret.*` files
        if (lowerName.contains(".secret.") || lowerName.contains(".secrets.")) {
            return true
        }

        val dotIdx = lowerName.lastIndexOf('.')
        val ext = if (dotIdx >= 0 && dotIdx + 1 < lowerName.length) {
            lowerName.substring(dotIdx + 1)
        } else {
            ""
        }
        if (ext in BUILTIN_BLOCKED_EXTENSIONS) return true
        if (RE_SENSITIVE_NAME.containsMatchIn(lowerName) && ext !in SOURCE_CODE_EXTENSIONS) {
            return true
        }

        val segments = normPath.split('/')
        for (idx in 0 until (segments.size - 1)) {
            val seg = segments[idx]
            if (seg in BUILTIN_BLOCKED_SEGMENTS) return true
        }
        return false
    }

    fun compileIgnorePattern(rawLine: String): CompiledIgnoreRule? {
        var line = rawLine.trimEnd('\r', '\n')
        if (line.isBlank()) return null
        val trimmedStart = line.trimStart()
        if (trimmedStart.startsWith("#") && !line.startsWith("\\#")) return null

        var negated = false
        if (line.startsWith("!")) {
            negated = true
            line = line.substring(1)
        } else if (line.startsWith("\\!") || line.startsWith("\\#")) {
            line = line.substring(1)
        }
        line = line.trim()
        if (line.isEmpty()) return null

        var dirOnly = false
        if (line.endsWith("/")) {
            dirOnly = true
            line = line.trimEnd('/')
        }
        if (line.isEmpty()) return null

        var anchored = false
        if (line.startsWith("/")) {
            anchored = true
            line = line.trimStart('/')
        } else if ('/' in line) {
            anchored = true
        }

        val regexBody = globToRegexBody(line)
        val prefix = if (anchored) "^" else "(?:^|/)"
        val suffix = if (dirOnly) "(?:/.*)\\z" else "(?:/.*)?\\z"
        return try {
            CompiledIgnoreRule(
                regex = Regex(prefix + regexBody + suffix),
                negated = negated,
                dirOnly = dirOnly,
            )
        } catch (_: Throwable) {
            null
        }
    }

    private fun globToRegexBody(glob: String): String {
        val sb = StringBuilder()
        var i = 0
        while (i < glob.length) {
            val c = glob[i]
            if (c == '*') {
                val isDouble = i + 1 < glob.length && glob[i + 1] == '*'
                if (isDouble) {
                    val hasSlashAfter = i + 2 < glob.length && glob[i + 2] == '/'
                    if (hasSlashAfter) {
                        sb.append("(?:.*/)?")
                        i += 3
                        continue
                    }
                    sb.append(".*")
                    i += 2
                    continue
                }
                sb.append("[^/]*")
                i++
                continue
            }
            if (c == '?') {
                sb.append("[^/]")
                i++
                continue
            }
            if (c in "\\^$.|+()[]{}") {
                sb.append('\\').append(c)
            } else {
                sb.append(c)
            }
            i++
        }
        return sb.toString()
    }

    fun parseIgnoreFileContent(content: String): List<CompiledIgnoreRule> =
        content.lineSequence().mapNotNull { compileIgnorePattern(it) }.toList()

    fun evaluateIgnoreRules(rules: List<CompiledIgnoreRule>, relativePath: String): Boolean {
        if (rules.isEmpty()) return false
        val rel = normalizeSlashes(relativePath).trimStart('/')
        if (rel.isEmpty()) return false
        var ignored = false
        for (rule in rules) {
            if (rule.regex.containsMatchIn(rel)) {
                ignored = !rule.negated
            }
        }
        return ignored
    }

    fun loadWorkspaceIgnoreRules(projectBasePath: String?, nowMs: Long = System.currentTimeMillis()): List<CompiledIgnoreRule> {
        val base = projectBasePath?.trim()?.takeIf { it.isNotEmpty() } ?: return emptyList()
        val normBase = normalizeSlashes(base).trimEnd('/')
        val existing = workspaceRulesCache[normBase]
        if (existing != null && nowMs - existing.loadedAtMs <= IGNORE_CACHE_TTL_MS) {
            return existing.rules
        }

        val ignoreFiles = listOf(".gitignore", ".dsignore", ".cursorignore").map { File(normBase, it) }
        val sig = ignoreFiles.joinToString("|") { f ->
            if (f.isFile) "${f.name}:${f.lastModified()}:${f.length()}" else "${f.name}:0"
        }
        if (existing != null && existing.mtimeSignature == sig) {
            workspaceRulesCache[normBase] = existing.copy(loadedAtMs = nowMs)
            return existing.rules
        }

        val compiled = mutableListOf<CompiledIgnoreRule>()
        for (f in ignoreFiles) {
            if (!f.isFile || f.length() > 256_000L) continue
            try {
                compiled.addAll(parseIgnoreFileContent(f.readText(Charsets.UTF_8)))
            } catch (_: Throwable) {
            }
        }
        workspaceRulesCache[normBase] = CachedWorkspaceRules(
            mtimeSignature = sig,
            loadedAtMs = nowMs,
            rules = compiled,
        )
        return compiled
    }

    fun clearCache() {
        workspaceRulesCache.clear()
    }

    fun isSensitiveOrIgnored(
        projectBasePath: String?,
        filePathOrUri: String,
        fileName: String = "",
    ): Boolean {
        if (isBuiltinSensitiveOrNoise(filePathOrUri, fileName)) return true
        val base = projectBasePath?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val normBase = normalizeSlashes(base).trimEnd('/')
        val normTarget = normalizeSlashes(filePathOrUri)
            .removePrefix("file://")
            .let { p ->
                // Windows file:///C:/... leaves leading /C:/...
                if (p.length >= 3 && p[0] == '/' && p[2] == ':') p.substring(1) else p
            }
        val rel = if (normTarget.startsWith("$normBase/", ignoreCase = true)) {
            normTarget.substring(normBase.length + 1)
        } else {
            return false
        }
        val parts = rel.split('/').filter { it.isNotEmpty() }
        if (parts.isEmpty()) return false

        var ignored = false
        var curDir = normBase
        for (depth in parts.indices) {
            val dirRules = loadWorkspaceIgnoreRules(curDir)
            if (dirRules.isNotEmpty()) {
                val subRel = parts.subList(depth, parts.size).joinToString("/")
                for (rule in dirRules) {
                    if (rule.regex.containsMatchIn(subRel)) {
                        ignored = !rule.negated
                    }
                }
            }
            if (depth < parts.lastIndex) {
                curDir = "$curDir/${parts[depth]}"
            }
        }
        return ignored
    }

    fun isMinifiedLine(line: String, maxLen: Int = MAX_LINE_LENGTH_FOR_COMPLETION): Boolean =
        line.length > maxLen

    private val RE_CONFLICT_START = Regex("^<{7}(?:\\s|\\z)")
    private val RE_CONFLICT_END = Regex("^>{7}(?:\\s|\\z)")

    fun isInsideGitConflict(lines: List<String>, caretLine: Int): Boolean {
        if (lines.isEmpty() || caretLine !in lines.indices) return false
        val cur = lines[caretLine]
        if (RE_CONFLICT_START.containsMatchIn(cur)) {
            val scanEnd = (caretLine + 200).coerceAtMost(lines.lastIndex)
            for (i in (caretLine + 1)..scanEnd) {
                val l = lines[i]
                if (RE_CONFLICT_START.containsMatchIn(l)) return false
                if (RE_CONFLICT_END.containsMatchIn(l)) return true
            }
            return false
        }
        if (RE_CONFLICT_END.containsMatchIn(cur)) {
            val scanStart = (caretLine - 200).coerceAtLeast(0)
            for (i in (caretLine - 1) downTo scanStart) {
                val l = lines[i]
                if (RE_CONFLICT_END.containsMatchIn(l)) return false
                if (RE_CONFLICT_START.containsMatchIn(l)) return true
            }
            return false
        }
        val scanStart = (caretLine - 200).coerceAtLeast(0)
        var openStart = -1
        for (i in (caretLine - 1) downTo scanStart) {
            val l = lines[i]
            if (RE_CONFLICT_END.containsMatchIn(l)) return false
            if (RE_CONFLICT_START.containsMatchIn(l)) {
                openStart = i
                break
            }
        }
        if (openStart < 0) return false
        val scanEnd = (caretLine + 200).coerceAtMost(lines.lastIndex)
        for (i in (caretLine + 1)..scanEnd) {
            val l = lines[i]
            if (RE_CONFLICT_START.containsMatchIn(l)) return false
            if (RE_CONFLICT_END.containsMatchIn(l)) return true
        }
        return false
    }

    fun scrubSecrets(raw: String): String {
        if (raw.isEmpty()) return ""
        return raw
            .replace(RE_SECRET_SK, "[REDACTED_SECRET]")
            .replace(RE_SECRET_PAT, "[REDACTED_SECRET]")
            .replace(RE_SECRET_AWS, "[REDACTED_SECRET]")
            .replace(RE_SECRET_BEARER, "$1[REDACTED_SECRET]")
            .replace(RE_SECRET_KV, "$1[REDACTED_SECRET]$2")
    }
}
