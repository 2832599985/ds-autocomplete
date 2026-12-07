package com.dsautocomplete.core.transport

/**
 * Zero-dependency RFC 8259 JSON encoder and decoder.
 */
object MiniJson {
    private const val MAX_DEPTH = 256

    fun toJson(value: Any?): String {
        val sb = StringBuilder(128)
        appendJson(sb, value)
        return sb.toString()
    }

    private fun appendJson(sb: StringBuilder, value: Any?) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is Double -> {
                if (!value.isFinite()) sb.append("null") else sb.append(value.toString())
            }
            is Float -> {
                if (!value.isFinite()) sb.append("null") else sb.append(value.toString())
            }
            is Number -> sb.append(value.toString())
            is CharSequence -> appendEscapedString(sb, value)
            is Char -> appendEscapedString(sb, value.toString())
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, v) in value) {
                    if (!first) sb.append(',')
                    first = false
                    appendEscapedString(sb, k?.toString() ?: "null")
                    sb.append(':')
                    appendJson(sb, v)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (elem in value) {
                    if (!first) sb.append(',')
                    first = false
                    appendJson(sb, elem)
                }
                sb.append(']')
            }
            is Array<*> -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    appendJson(sb, value[i])
                }
                sb.append(']')
            }
            is IntArray -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    sb.append(value[i])
                }
                sb.append(']')
            }
            is LongArray -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    sb.append(value[i])
                }
                sb.append(']')
            }
            is DoubleArray -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    val d = value[i]
                    if (!d.isFinite()) sb.append("null") else sb.append(d)
                }
                sb.append(']')
            }
            is BooleanArray -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    sb.append(if (value[i]) "true" else "false")
                }
                sb.append(']')
            }
            else -> appendEscapedString(sb, value.toString())
        }
    }

    private fun appendEscapedString(sb: StringBuilder, s: CharSequence) {
        sb.append('"')
        for (i in 0 until s.length) {
            when (val ch = s[i]) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        val hex = ch.code.toString(16)
                        for (p in 0 until 4 - hex.length) sb.append('0')
                        sb.append(hex)
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    @Suppress("UNCHECKED_CAST")
    fun parseObject(raw: String): Map<String, Any?>? {
        if (raw.isBlank()) return null
        return try {
            parseValue(raw) as? Map<String, Any?>
        } catch (_: IllegalArgumentException) {
            null
        }
    }

    fun parseValue(raw: String): Any? {
        val parser = Parser(raw)
        parser.skipWs()
        val result = parser.readValue(0)
        parser.skipWs()
        if (!parser.isEof()) {
            throw IllegalArgumentException("Unexpected trailing character at offset ${parser.pos}")
        }
        return result
    }

    private class Parser(private val src: String) {
        var pos: Int = 0
        private val len: Int = src.length

        fun isEof(): Boolean = pos >= len

        fun skipWs() {
            while (pos < len) {
                when (src[pos]) {
                    ' ', '\t', '\n', '\r' -> pos++
                    else -> return
                }
            }
        }

        fun readValue(depth: Int): Any? {
            if (depth > MAX_DEPTH) {
                throw IllegalArgumentException("JSON nesting depth exceeded $MAX_DEPTH")
            }
            skipWs()
            if (pos >= len) throw IllegalArgumentException("Unexpected end of JSON input")
            return when (val c = src[pos]) {
                '{' -> readObject(depth + 1)
                '[' -> readArray(depth + 1)
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                '-', in '0'..'9' -> readNumber()
                else -> throw IllegalArgumentException("Unexpected character '$c' at offset $pos")
            }
        }

        private fun readLiteral(expected: String, value: Any?): Any? {
            if (!src.startsWith(expected, pos)) {
                throw IllegalArgumentException("Invalid literal at offset $pos")
            }
            pos += expected.length
            return value
        }

        private fun readObject(depth: Int): Map<String, Any?> {
            pos++ // '{'
            skipWs()
            val map = LinkedHashMap<String, Any?>()
            if (pos < len && src[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWs()
                if (pos >= len || src[pos] != '"') {
                    throw IllegalArgumentException("Expected string key at offset $pos")
                }
                val key = readString()
                skipWs()
                if (pos >= len || src[pos] != ':') {
                    throw IllegalArgumentException("Expected ':' after key at offset $pos")
                }
                pos++
                val value = readValue(depth)
                map[key] = value
                skipWs()
                if (pos >= len) throw IllegalArgumentException("Unterminated object at offset $pos")
                when (src[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> throw IllegalArgumentException("Expected ',' or '}' at offset $pos")
                }
            }
        }

        private fun readArray(depth: Int): List<Any?> {
            pos++ // '['
            skipWs()
            val list = ArrayList<Any?>()
            if (pos < len && src[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(readValue(depth))
                skipWs()
                if (pos >= len) throw IllegalArgumentException("Unterminated array at offset $pos")
                when (src[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> throw IllegalArgumentException("Expected ',' or ']' at offset $pos")
                }
            }
        }

        private fun readString(): String {
            pos++ // '"'
            val sb = StringBuilder()
            while (pos < len) {
                val c = src[pos++]
                when {
                    c == '"' -> return sb.toString()
                    c.code < 0x20 -> throw IllegalArgumentException("Unescaped control char in string at offset ${pos - 1}")
                    c != '\\' -> sb.append(c)
                    else -> {
                        if (pos >= len) throw IllegalArgumentException("Unterminated escape sequence")
                        when (val esc = src[pos++]) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> sb.append(readUnicodeEscape())
                            else -> throw IllegalArgumentException("Invalid escape '\\$esc' at offset ${pos - 1}")
                        }
                    }
                }
            }
            throw IllegalArgumentException("Unterminated string literal")
        }

        private fun readUnicodeEscape(): Char {
            if (pos + 4 > len) {
                throw IllegalArgumentException("Incomplete \\uXXXX escape at offset $pos")
            }
            var code = 0
            for (k in 0 until 4) {
                val ch = src[pos++]
                val digit = when (ch) {
                    in '0'..'9' -> ch - '0'
                    in 'a'..'f' -> ch - 'a' + 10
                    in 'A'..'F' -> ch - 'A' + 10
                    else -> throw IllegalArgumentException("Invalid hex digit '$ch' in \\uXXXX escape")
                }
                code = (code shl 4) or digit
            }
            return code.toChar()
        }

        private fun readNumber(): Number {
            val start = pos
            if (src[pos] == '-') pos++
            if (pos >= len) throw IllegalArgumentException("Invalid number at offset $start")

            if (src[pos] == '0') {
                pos++
                if (pos < len && src[pos] in '0'..'9') {
                    throw IllegalArgumentException("Leading zero in number at offset $start")
                }
            } else if (src[pos] in '1'..'9') {
                while (pos < len && src[pos] in '0'..'9') pos++
            } else {
                throw IllegalArgumentException("Invalid number at offset $start")
            }

            var isFloat = false
            if (pos < len && src[pos] == '.') {
                isFloat = true
                pos++
                if (pos >= len || src[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid fractional part at offset $start")
                }
                while (pos < len && src[pos] in '0'..'9') pos++
            }

            if (pos < len && (src[pos] == 'e' || src[pos] == 'E')) {
                isFloat = true
                pos++
                if (pos < len && (src[pos] == '+' || src[pos] == '-')) pos++
                if (pos >= len || src[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid exponent at offset $start")
                }
                while (pos < len && src[pos] in '0'..'9') pos++
            }

            val token = src.substring(start, pos)
            return if (isFloat) {
                token.toDoubleOrNull()
                    ?: throw IllegalArgumentException("Invalid float '$token'")
            } else {
                token.toLongOrNull()
                    ?: token.toBigIntegerOrNull()
                    ?: token.toDoubleOrNull()
                    ?: throw IllegalArgumentException("Invalid integer '$token'")
            }
        }
    }
}
