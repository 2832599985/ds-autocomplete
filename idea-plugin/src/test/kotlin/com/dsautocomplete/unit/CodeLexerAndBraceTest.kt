package com.dsautocomplete.unit

import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.DocumentPosition
import com.dsautocomplete.core.model.DocumentSnapshot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class CodeLexerAndBraceTest {

    private fun docWithCaret(
        markedText: String,
        languageId: String,
        fileName: String = "Sample.$languageId",
    ): Pair<DocumentSnapshot, Int> {
        val idx = markedText.indexOf('§')
        require(idx >= 0) { "Test fixture must contain caret marker §" }
        val cleanText = markedText.substring(0, idx) + markedText.substring(idx + 1)
        val doc = DocumentSnapshot(
            uri = "file:///workspace/$fileName",
            fileName = fileName,
            text = cleanText,
            languageId = languageId,
        )
        return doc to idx
    }

    @Test
    fun scanCodeBracketsJavaEscapedStringsAndCharLiterals() {
        val src = """
            class Escapes {
                void demo() {
                    String s = "escaped \" } { \\\" end";
                    char c1 = '}';
                    char c2 = '\'';
                    if (s.length() > 0) {
                        System.out.println(c1 + "" + c2);
                    }
                }
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "java")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertEquals(0, scan.bracketDelta)
        assertFalse(scan.unterminatedString)
        assertTrue(scan.openBraceStack.isEmpty())
        assertEquals(0, scan.unmatchedCloseBraces)
    }

    @Test
    fun scanCodeBracketsJavaTextBlocksWithBraces() {
        val closedSrc = """
            class TextBlockDemo {
                String json = ""${'"'}
                    {
                      "nested": { "escaped": "\"\"\"{}" }
                    }
                    ""${'"'};
            }
        """.trimIndent()

        val closed = CodeLexer.scanCodeBrackets(closedSrc, "java")
        assertEquals(0, closed.braceDelta)
        assertFalse(closed.unterminatedString)
        assertFalse(closed.endState.inTextBlock)

        val unclosedSrc = "class OpenTb {\n    String s = \"\"\"\n        { open brace"
        val unclosed = CodeLexer.scanCodeBrackets(unclosedSrc, "java")
        assertTrue(unclosed.unterminatedString)
        assertTrue(unclosed.endState.inTextBlock)
        assertEquals(1, unclosed.braceDelta)
    }

    @Test
    fun scanCodeBracketsJsRegexVsDivision() {
        val src = """
            function check(a: number, b: number, c: number, input: string): boolean {
                const re = /\{[a-z]+\}\/[0-9]/gi;
                const ratio = a / b / c;
                if (a / b > 1) {
                    return re.test(input) && ratio > 0;
                }
                return false;
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "typescript")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertFalse(scan.unterminatedString)
        assertTrue(scan.openBraceStack.isEmpty())
        assertEquals(0, scan.unmatchedCloseBraces)
    }

    @Test
    fun scanCodeBracketsJsNestedTemplateLiterals() {
        val src = """
            function render(ok: boolean): string {
                const s = `a ${'$'}{ { x: 1, y: { z: 2 } } } b ${'$'}{ok ? `nested ${'$'}{1}` : "done"}`;
                return s;
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "typescript")
        assertEquals(0, scan.braceDelta)
        assertFalse(scan.unterminatedString)
        assertFalse(scan.endState.templateBacktick)
        assertTrue(scan.endState.templateExprBraceStack.isEmpty())

        val partial = "const s = `a ${'$'}{ { x: 1"
        val partialScan = CodeLexer.scanCodeBrackets(partial, "javascript")
        assertTrue(partialScan.unterminatedString)
        assertEquals(1, partialScan.endState.templateExprBraceStack.size)
    }

    @Test
    fun scanCodeBracketsRustLifetimesCharLiteralsAndRawStrings() {
        val src = """
            fn parse<'a, 'b>(s: &'a str, fallback: &'b str) -> &'b str {
                let ch = '}';
                let escaped = '\'';
                let raw1 = r#"{"a": 1, "b": "{{}"}"#;
                let raw2 = br##"close "}#" inside"##;
                if ch == '}' && !raw1.is_empty() && !raw2.is_empty() {
                    return fallback;
                }
                s
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "rust")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertFalse(scan.unterminatedString)
        assertTrue(scan.openBraceStack.isEmpty())
    }

    @Test
    fun scanCodeBracketsRustIfElseNetZeroStack() {
        val snippet = "} else {"
        val snippetScan = CodeLexer.scanCodeBrackets(snippet, "rust")
        assertEquals(0, snippetScan.braceDelta)
        assertEquals(1, snippetScan.unmatchedCloseBraces)
        assertEquals(1, snippetScan.openBraceStack.size)
        assertEquals(1, snippetScan.lineMetrics[0].closeBraceCount)
        assertEquals(1, snippetScan.lineMetrics[0].openBraceCount)
        assertEquals(0, snippetScan.lineMetrics[0].braceDelta)

        val fullFn = """
            fn choose(ok: bool) -> i32 {
                if ok {
                    1
                } else {
                    2
                }
            }
        """.trimIndent()
        val fullScan = CodeLexer.scanCodeBrackets(fullFn, "rust")
        assertEquals(0, fullScan.braceDelta)
        assertEquals(0, fullScan.unmatchedCloseBraces)
        assertTrue(fullScan.openBraceStack.isEmpty())
    }

    @Test
    fun scanCodeBracketsGoRawBackticks() {
        val src = """
            package main

            func build() string {
                path := `C:\work\{dir}\`
                tmpl := `{"k": "{\n}"}`
                if len(path) > 0 {
                    return tmpl
                }
                return ""
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "go")
        assertEquals(0, scan.braceDelta)
        assertFalse(scan.unterminatedString)
        assertNullOrNoQuote(scan.endState.quote)
    }

    private fun assertNullOrNoQuote(q: Char?) {
        assertEquals(null, q)
    }

    @Test
    fun scanCodeBracketsCppRawStringsAndDigitSeparators() {
        val src = """
            int compute() {
                int million = 1'000'000;
                int hex = 0xFF'AA;
                const char* raw = R"delim({[}])" not end)delim";
                return million + hex + (raw[0] == '{' ? 1 : 0);
            }
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "cpp")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertFalse(scan.unterminatedString)
        assertEquals("", scan.endState.inRawStringDelim)
    }

    @Test
    fun scanCodeBracketsPythonTripleQuotesAndRawTripleQuotes() {
        val src = """
            def inspect(x: int) -> dict:
                doc = ""${'"'}
                { "unclosed": [ (
                ""${'"'}
                alt = '''{ "single": '}' }'''
                raw_s = r""${'"'}C:\path\{not_code}""${'"'}
                # { comment brace should be ignored
                return {"x": x, "doc": doc, "alt": alt, "raw": raw_s}
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "python")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertEquals(0, scan.bracketDelta)
        assertFalse(scan.unterminatedString)
    }

    @Test
    fun scanCodeBracketsLuaLongBlockComments() {
        val src = """
            --[[
                multiline lua comment { { [ (
            ]]
            local function run(ok)
                -- single line { comment
                if ok then
                    return { value = 1 }
                end
            end
        """.trimIndent()

        val scan = CodeLexer.scanCodeBrackets(src, "lua")
        assertEquals(0, scan.braceDelta)
        assertEquals(0, scan.parenDelta)
        assertFalse(scan.unterminatedString)
        assertFalse(scan.endState.inBlockComment)
    }

    @Test
    fun scanCodeBracketsIncrementalInitialStateAcrossSplit() {
        val prefix = "class A {\n    /* open comment {\n"
        val suffix = "       still comment } */\n    void ok() {}\n}"

        val preScan = CodeLexer.scanCodeBrackets(prefix, "java")
        assertTrue(preScan.endState.inBlockComment)
        assertEquals(1, preScan.braceDelta)

        val sufScan = CodeLexer.scanCodeBrackets(suffix, "java", preScan.endState)
        assertFalse(sufScan.endState.inBlockComment)
        assertEquals(-1, sufScan.braceDelta)
        assertEquals(0, preScan.braceDelta + sufScan.braceDelta)
    }

    @Test
    fun analyzeCursorBraceContextClosedBlock() {
        val (doc, caret) = docWithCaret(
            """
            class Demo {
                void run(boolean ok) {
                    if (ok) {
                        §
                    }
                }
            }
            """.trimIndent(),
            "java",
            "Demo.java",
        )

        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        assertTrue(ctx.isBraceLang)
        assertTrue(ctx.inCodeContext)
        assertTrue(ctx.immediateSuffixStartsClose)
        assertEquals(0, ctx.unclosedInnerBraces)
        assertEquals(0, ctx.docNetBefore)
        assertFalse(ctx.suffixHasOuterCloseOnly)
    }

    @Test
    fun analyzeCursorBraceContextUnclosedInnerAndOuterCloseOnly() {
        val (doc, caret) = docWithCaret(
            """
            class Demo {
                int calc(int x) {
                    if (x > 0) {
                        §
                }
            }
            """.trimIndent(),
            "java",
            "Demo.java",
        )

        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        assertTrue(ctx.isBraceLang)
        assertTrue(ctx.inCodeContext)
        assertEquals(1, ctx.docNetBefore)
        assertEquals(1, ctx.unclosedInnerBraces)
        assertEquals("        ", ctx.innerUnclosedIndent)
        assertTrue(ctx.suffixHasOuterCloseOnly)
    }

    @Test
    fun analyzeCursorBraceContextNonBraceAndInsideCommentOrString() {
        val (pyDoc, pyCaret) = docWithCaret("def f():\n    §\n", "python", "a.py")
        val pyCtx = BraceReconciler.analyzeCursorBraceContext(pyDoc, pyCaret)
        assertFalse(pyCtx.isBraceLang)
        assertFalse(pyCtx.inCodeContext)

        val (strDoc, strCaret) = docWithCaret("class A { String s = \"hello {§\"; }", "java", "A.java")
        val strCtx = BraceReconciler.analyzeCursorBraceContext(strDoc, strCaret)
        assertTrue(strCtx.isBraceLang)
        assertFalse(strCtx.inCodeContext)
        assertNotNull(strCtx.prefixEndState)
    }

    @Test
    fun reconcileCompletionBracesClosedBlockStripsDuplicateClose() {
        val (doc, caret) = docWithCaret(
            """
            class Closed {
                int run(boolean ok) {
                    if (ok) {
                        §
                    }
                    return 0;
                }
            }
            """.trimIndent(),
            "java",
            "Closed.java",
        )
        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val reconciled = BraceReconciler.reconcileCompletionBraces("return 1;\n        }", doc, caret, ctx)
        assertEquals("return 1;", reconciled)
    }

    @Test
    fun reconcileCompletionBracesDoubleCloseAndCrlfStripped() {
        val crlfText =
            "class B11Crlf {\r\n" +
                "    void step() {}\r\n" +
                "    void run(boolean a) {\r\n" +
                "        if (a) {\r\n" +
                "            §\r\n" +
                "        }\r\n" +
                "    }\r\n" +
                "}\r\n"
        val (doc, rawCaret) = docWithCaret(crlfText, "java", "B11Crlf.java")
        val normCaret = doc.offsetAt(DocumentPosition(line = 4, character = 12))
        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, normCaret)
        val rawCompletion = "step();\n        }\n    }"
        val reconciled = BraceReconciler.reconcileCompletionBraces(rawCompletion, doc, normCaret, ctx)
        assertEquals("step();", reconciled)
        // Also ensure rawCaret behaves safely without throwing
        assertEquals("step();", BraceReconciler.reconcileCompletionBraces(rawCompletion, doc, rawCaret, ctx))
    }

    @Test
    fun reconcileCompletionBracesEchoedOpenBraceSingleLine() {
        val (doc, caret) = docWithCaret(
            """
            public class B10Echo {
                public int triple(int n) {§
                }
            }
            """.trimIndent(),
            "java",
            "B10Echo.java",
        )
        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val reconciled = BraceReconciler.reconcileCompletionBraces("return n * 3; }", doc, caret, ctx)
        assertEquals("\n        return n * 3;", reconciled)
    }

    @Test
    fun reconcileCompletionBracesUnclosedInnerCompletesMissingCloseOnReturn() {
        val (javaDoc, javaCaret) = docWithCaret(
            """
            class UnclosedIf {
                int f(int x) {
                    if (x > 0) {
                        §
                }
            }
            """.trimIndent(),
            "java",
            "UnclosedIf.java",
        )
        val javaCtx = BraceReconciler.analyzeCursorBraceContext(javaDoc, javaCaret)
        val javaReconciled = BraceReconciler.reconcileCompletionBraces(
            "int y = x * 2;\n            return y;",
            javaDoc,
            javaCaret,
            javaCtx,
        )
        assertEquals("int y = x * 2;\n            return y;\n        }", javaReconciled)

        // Bare return without semicolon in TypeScript also closes inner unclosed '{'
        val (tsDoc, tsCaret) = docWithCaret(
            "function g(ok: boolean): number {\n  if (ok) {\n    §\n}\n",
            "typescript",
            "g.ts",
        )
        val tsCtx = BraceReconciler.analyzeCursorBraceContext(tsDoc, tsCaret)
        val tsReconciled = BraceReconciler.reconcileCompletionBraces("return 1", tsDoc, tsCaret, tsCtx)
        assertEquals("return 1\n  }", tsReconciled)
    }

    @Test
    fun reconcileCompletionBracesPopsDanglingOpenHeaderAtEnd() {
        val (doc, caret) = docWithCaret(
            """
            class Helpers {
                void first() {
                    §
                }
            }
            """.trimIndent(),
            "java",
            "Helpers.java",
        )
        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val completion = "System.out.println(\"ok\");\n    }\n    void extra() {"
        val reconciled = BraceReconciler.reconcileCompletionBraces(completion, doc, caret, ctx)
        assertEquals("System.out.println(\"ok\");", reconciled)
    }

    @Test
    fun reconcileCompletionBracesNegativeControlArrayInitializerAndObjectLiteral() {
        val (javaDoc, javaCaret) = docWithCaret(
            """
            class Matrix {
                int[][] m = {§};
            }
            """.trimIndent(),
            "java",
            "Matrix.java",
        )
        val javaCtx = BraceReconciler.analyzeCursorBraceContext(javaDoc, javaCaret)
        val arrayInit = "{ 1, 2 }, { 3, 4 }"
        assertEquals(arrayInit, BraceReconciler.reconcileCompletionBraces(arrayInit, javaDoc, javaCaret, javaCtx))

        val (tsDoc, tsCaret) = docWithCaret(
            "const cfg = {§};\n",
            "typescript",
            "cfg.ts",
        )
        val tsCtx = BraceReconciler.analyzeCursorBraceContext(tsDoc, tsCaret)
        val objBody = "host: \"localhost\", nested: { port: 8080 }"
        assertEquals(objBody, BraceReconciler.reconcileCompletionBraces(objBody, tsDoc, tsCaret, tsCtx))
    }

    @Test
    fun cleanDocCommentBlockStripsHtmlAndJavadocInlineTags() {
        val raw = """
            /**
             * <p>查询用户 {@code userId} 订单列表。</p>
             * <br/>
             * <ul><li>支持 {@link OrderService#findById(String)}</li></ul>
             * {@literal x < y}
             * @param userId 用户标识
             * @return 订单列表
             */
        """.trimIndent()

        val cleaned = CodeLexer.cleanDocCommentBlock(raw, "java")
        assertFalse(cleaned.contains("<p>"))
        assertFalse(cleaned.contains("</p>"))
        assertFalse(cleaned.contains("<br"))
        assertFalse(cleaned.contains("<ul>"))
        assertFalse(cleaned.contains("<li>"))
        assertFalse(cleaned.contains("{@code"))
        assertFalse(cleaned.contains("{@link"))
        assertFalse(cleaned.contains("{@literal"))
        assertTrue(cleaned.contains("userId"))
        assertTrue(cleaned.contains("findById(String)"))
        assertTrue(cleaned.contains("x < y"))
        assertTrue(cleaned.contains("@param userId"))
        assertTrue(cleaned.contains("@return 订单列表"))
    }

    @Test
    fun stripDocCommentTagsPreservesStringLiteralsAndNonCFamily() {
        val javaSrc = """
            class Sample {
                /**
                 * <p>计算 {@code value}。</p>
                 */
                String literal() {
                    return "<p>{@code keepMe} {@link Foo#bar}</p>";
                }
            }
        """.trimIndent()

        val stripped = CodeLexer.stripDocCommentTags(javaSrc, "java")
        assertTrue(stripped.contains("计算 value。"))
        assertFalse(stripped.contains("<p>计算"))
        assertTrue(stripped.contains("\"<p>{@code keepMe} {@link Foo#bar}</p>\""))

        val pySrc = "def fn():\n    \"\"\"<p>{@code stay}</p>\"\"\"\n    return 1\n"
        assertEquals(pySrc, CodeLexer.stripDocCommentTags(pySrc, "python"))
    }

    @Test
    fun stripDocCommentTagsRemovesNowEmptyDocCommentLineCleanly() {
        val javaSrc = """
            class EmptyDoc {
                /** <p></p><br/> */
                void run() {}
            }
        """.trimIndent()

        val stripped = CodeLexer.stripDocCommentTags(javaSrc, "java")
        assertFalse(stripped.contains("/**"))
        assertFalse(stripped.contains("<p>"))
        assertTrue(stripped.contains("void run() {}"))
    }

    @Test
    fun verifyCodePreservedPassesWhenOnlyCommentsAddedOrMerged() {
        val orig = "public class Calc {\r\n    // brief\r\n    public int add(int a, int b) {\r\n        return a + b;\r\n    }\r\n}\r\n"
        val commented = """
            /** 计算器类。 */
            public class Calc {
                /**
                 * 计算两数之和。
                 * @param a 加数
                 * @param b 被加数
                 * @return 总和
                 */
                public int add(int a, int b) {
                    // 返回求和结果
                    return a + b;
                }
            }
        """.trimIndent()

        val res = CodeLexer.verifyCodePreserved(orig, commented, "java")
        assertTrue(res.ok, "Expected ok=true, got reason=${res.reason}")

        val pyOrig = "def greet(name: str) -> str:\n    return f\"hi {name}\"\n"
        val pyCommented = "\"\"\"模块文档。\"\"\"\n\ndef greet(name: str) -> str:\n    \"\"\"返回问候语。\"\"\"\n    # 构造字符串\n    return f\"hi {name}\"\n"
        assertTrue(CodeLexer.verifyCodePreserved(pyOrig, pyCommented, "python").ok)
    }

    @Test
    fun verifyCodePreservedRejectsMutatedDeletedRenamedTokensAndEmpty() {
        val orig = """
            public class MathUtil {
                public int sum(int a, int b) {
                    int total = a + b;
                    return total;
                }
            }
        """.trimIndent()

        val deletedStmt = """
            public class MathUtil {
                public int sum(int a, int b) {
                    return a + b;
                }
            }
        """.trimIndent()
        val deletedRes = CodeLexer.verifyCodePreserved(orig, deletedStmt, "java")
        assertFalse(deletedRes.ok)
        assertEquals("code_modified", deletedRes.reason)

        val renamedVar = orig.replace("total", "acc")
        val renamedRes = CodeLexer.verifyCodePreserved(orig, renamedVar, "java")
        assertFalse(renamedRes.ok)
        assertEquals("code_modified", renamedRes.reason)

        val blankRes = CodeLexer.verifyCodePreserved(orig, "   \n  ", "java")
        assertFalse(blankRes.ok)
        assertEquals("empty", blankRes.reason)

        val commentOnlyOrig = "// only comment"
        val addedCodeRes = CodeLexer.verifyCodePreserved(commentOnlyOrig, "int x = 1;", "java")
        assertFalse(addedCodeRes.ok)
        assertEquals("code_added", addedCodeRes.reason)
    }

    @Test
    fun verifyCodePreservedRejectsOmissionPlaceholders() {
        val orig = """
            public class Service {
                public void a() {}
                public void b() {}
            }
        """.trimIndent()

        val placeholders = listOf(
            "public class Service {\n    // ... 其余代码\n    public void a() {}\n    public void b() {}\n}",
            "public class Service {\n    // ...\n    public void a() {}\n    public void b() {}\n}",
            "public class Service {\n    /* ... */\n    public void a() {}\n    public void b() {}\n}",
            "public class Service {\n    // rest of the file\n    public void a() {}\n    public void b() {}\n}",
            "public class Service {\n    // existing code\n    public void a() {}\n    public void b() {}\n}",
        )
        for (cand in placeholders) {
            val res = CodeLexer.verifyCodePreserved(orig, cand, "java")
            assertFalse(res.ok, "Should reject omission placeholder: $cand")
            assertEquals("placeholder", res.reason)
        }

        val pyOrig = "def a():\n    return 1\n"
        val pyPlaceholder = "def a():\n    # ... 省略\n    return 1\n"
        val pyRes = CodeLexer.verifyCodePreserved(pyOrig, pyPlaceholder, "python")
        assertFalse(pyRes.ok)
        assertEquals("placeholder", pyRes.reason)
    }

    @Test
    fun verifyCodePreservedSupportsRustRawCppRawDigitSepAndCsharpVerbatim() {
        val rustOrig = "fn demo() -> &'static str {\n    r#\"hello \"world\"\"#\n}\n"
        val rustCommented = "/// 示例函数\nfn demo() -> &'static str {\n    // 返回原始字符串\n    r#\"hello \"world\"\"#\n}\n"
        assertTrue(CodeLexer.verifyCodePreserved(rustOrig, rustCommented, "rust").ok)

        val cppOrig = "int calc() {\n    int n = 1'000'000;\n    int h = 0xFF'AA;\n    const char* s = R\"delim(a)\"b)delim\";\n    return n + h;\n}\n"
        val cppCommented = "// 数值计算\nint calc() {\n    int n = 1'000'000;\n    int h = 0xFF'AA;\n    const char* s = R\"delim(a)\"b)delim\";\n    // 返回和\n    return n + h;\n}\n"
        assertTrue(CodeLexer.verifyCodePreserved(cppOrig, cppCommented, "cpp").ok)
        assertFalse(CodeLexer.verifyCodePreserved(cppOrig, cppOrig.replace("1'000'000", "1'000'001"), "cpp").ok)

        val csOrig = "class PathUtil {\n    string Get() => $@\"C:\\dir\\\"\"{1}\"\"\";\n    string Plain() => @\"C:\\temp\";\n}\n"
        val csCommented = "/// 路径工具\nclass PathUtil {\n    string Get() => $@\"C:\\dir\\\"\"{1}\"\"\";\n    string Plain() => @\"C:\\temp\";\n}\n"
        assertTrue(CodeLexer.verifyCodePreserved(csOrig, csCommented, "csharp").ok)
    }

    @Test
    fun scanCodeBracketsJsxSelfClosingAtEofAndCppHexDigitSeparator() {
        val jsxPrefix = "const el = (\n  <Button\n    label=\"ok\"\n    />"
        val jsxScan = CodeLexer.scanCodeBrackets(jsxPrefix, "typescriptreact")
        assertFalse(jsxScan.unterminatedString)
        assertFalse(jsxScan.endState.inRegex)
        assertFalse(CodeLexer.isInsideStringOrCommentState(jsxScan.endState))

        val cppScan = CodeLexer.scanCodeBrackets("if (0xFF'AA > 0) {\n", "cpp")
        assertEquals(1, cppScan.braceDelta)
        assertFalse(cppScan.unterminatedString)
    }

    @Test
    fun reconcileCompletionBracesTrailingCloseWithCommentAndOrphanAnnotation() {
        val (doc, caret) = docWithCaret(
            "class C {\n    int f(boolean ok) {\n        if (ok) {\n            §\n        }\n        return 0;\n    }\n}",
            "java",
            "C.java",
        )
        val ctx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        assertEquals(
            "return 1; // early",
            BraceReconciler.reconcileCompletionBraces("return 1; } // early", doc, caret, ctx),
        )
        assertEquals(
            "return 1; // keep }",
            BraceReconciler.reconcileCompletionBraces("return 1; // keep }", doc, caret, ctx),
        )

        val (doc2, caret2) = docWithCaret(
            "class Helpers {\n    void first() {\n        §\n    }\n}",
            "java",
            "Helpers.java",
        )
        val ctx2 = BraceReconciler.analyzeCursorBraceContext(doc2, caret2)
        val withOrphanAnn = "System.out.println(\"ok\");\n    }\n    /** doc */\n    @Override\n    public String toString() {"
        assertEquals(
            "System.out.println(\"ok\");",
            BraceReconciler.reconcileCompletionBraces(withOrphanAnn, doc2, caret2, ctx2),
        )
    }
}
