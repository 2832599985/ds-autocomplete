package com.dsautocomplete.unit

import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PostProcessorTest {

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
    fun cleanCompletionNormalizesCrlfAndBareCrToLf() {
        val raw = "int a = 1;\r\nint b = 2;\rint c = 3;\r\n"
        val cleaned = PostProcessor.cleanCompletion(raw, multiLine = true)
        assertFalse('\r' in cleaned)
        assertEquals("int a = 1;\nint b = 2;\nint c = 3;", cleaned)
    }

    @Test
    fun cleanCompletionStripsDsmlSingleAndDoublePipeTails() {
        val fullWidth = "return x + 1;\n<\uFF5CDSML\uFF5Cfunction_calls>\n<invoke name=\"foo\"/>"
        assertEquals("return x + 1;", PostProcessor.cleanCompletion(fullWidth, multiLine = true))

        val asciiPipe = "return y;\n<|DSML|invoke>garbage"
        assertEquals("return y;", PostProcessor.cleanCompletion(asciiPipe, multiLine = true))

        val closingPipe = "return z;\n</|dsml|thought>more"
        assertEquals("return z;", PostProcessor.cleanCompletion(closingPipe, multiLine = true))
    }

    @Test
    fun cleanCompletionStripsFimMarkersCursorAndMarkdownFences() {
        val raw = "```java\n" +
            "<\uFF5Cfim\u2581begin\uFF5C><cursor>int n = 42;</cursor><\uFF5Cfim\u2581hole\uFF5C>\n" +
            "return n;<\uFF5Cfim\u2581end\uFF5C><\uFF5Cend\u2581of\u2581sentence\uFF5C><|endoftext|>\n" +
            "```"

        val cleaned = PostProcessor.cleanCompletion(raw, multiLine = true)
        assertEquals("int n = 42;\nreturn n;", cleaned)
    }

    @Test
    fun cleanCompletionCollapsesMultiBlankLinesAndRespectsSingleLine() {
        val raw = "int a = 1;\n\n\n\nint b = 2;   \n"
        assertEquals("int a = 1;\n\nint b = 2;", PostProcessor.cleanCompletion(raw, multiLine = true))
        assertEquals("int a = 1;", PostProcessor.cleanCompletion(raw, multiLine = false))
        assertEquals("", PostProcessor.cleanCompletion(null, multiLine = true))
    }

    @Test
    fun postProcessCompletionWholeLineOverlapPrefix0a() {
        val (doc, caret) = docWithCaret(
            """
            class EchoTest {
                void run() {
                    int a = 1;
                    int b = 2;
                    §
                }
            }
            """.trimIndent(),
            "java",
            "EchoTest.java",
        )
        val raw = "        int a = 1;\n        int b = 2;\n        int c = a + b;"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertEquals("int c = a + b;", out)
    }

    @Test
    fun postProcessCompletionAnnotationDedup0aAnn() {
        val (doc, caret) = docWithCaret(
            """
            class Child extends Object {
                @Override
                §
            }
            """.trimIndent(),
            "java",
            "Child.java",
        )
        val raw = "@Override\n    public String toString() {\n        return \"child\";\n    }"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertFalse(out.contains("@Override"))
        assertEquals("public String toString() {\n        return \"child\";\n    }", out)
    }

    @Test
    fun postProcessCompletionInlineEchoDedup0b() {
        val (braceDoc, braceCaret) = docWithCaret(
            "class A {\n    void run() {§\n    }\n}",
            "java",
            "A.java",
        )
        assertEquals(
            "\n        step();",
            PostProcessor.postProcessCompletion("{\n        step();\n    }", braceDoc, braceCaret),
        )

        val (objDoc, objCaret) = docWithCaret(
            "const obj = {§};",
            "typescript",
            "obj.ts",
        )
        assertEquals("{ a: 1 }", PostProcessor.postProcessCompletion("{ a: 1 }", objDoc, objCaret))

        val (dotDoc, dotCaret) = docWithCaret(
            "class B {\n    void f(java.util.List<String> items) {\n        items.§\n    }\n}",
            "java",
            "B.java",
        )
        assertEquals("stream().toList();", PostProcessor.postProcessCompletion(".stream().toList();", dotDoc, dotCaret))

        val (wordDoc, wordCaret) = docWithCaret(
            "int val = order.get§",
            "java",
            "C.java",
        )
        assertEquals("Total();", PostProcessor.postProcessCompletion("getTotal();", wordDoc, wordCaret))
        assertEquals(
            "getTotal();",
            PostProcessor.postProcessCompletion(
                "getTotal();",
                wordDoc,
                wordCaret,
                PostProcessOptions(multiLine = true, replacePartialWord = true),
            ),
        )
    }

    @Test
    fun postProcessCompletionSuffixPrefixOverlap1() {
        val (doc, caret) = docWithCaret(
            "int sum = § + bonus;",
            "java",
            "Sum.java",
        )
        assertEquals("base", PostProcessor.postProcessCompletion("base + bonus;", doc, caret))
    }

    @Test
    fun postProcessCompletionAutoCloseOverlap1b() {
        val (quoteDoc, quoteCaret) = docWithCaret("String s = \"hel§\";", "java", "Q.java")
        assertEquals("lo", PostProcessor.postProcessCompletion("lo\";", quoteDoc, quoteCaret))

        val (parenDoc, parenCaret) = docWithCaret("call(§)", "java", "P.java")
        assertEquals("arg1, arg2", PostProcessor.postProcessCompletion("arg1, arg2)", parenDoc, parenCaret))

        val (bracketDoc, bracketCaret) = docWithCaret("int v = arr[§];", "java", "Br.java")
        assertEquals("idx + 1", PostProcessor.postProcessCompletion("idx + 1]", bracketDoc, bracketCaret))

        val (semiDoc, semiCaret) = docWithCaret("int x = §;", "java", "Se.java")
        assertEquals("42", PostProcessor.postProcessCompletion("42;", semiDoc, semiCaret))
    }

    @Test
    fun postProcessCompletionJavaTripleQuoteDedup1c() {
        val (doc, caret) = docWithCaret(
            """
            class Sql {
                String query = ""${'"'}
                    SELECT id
                    §
                    ""${'"'};
            }
            """.trimIndent(),
            "java",
            "Sql.java",
        )
        val raw = "FROM orders\n        WHERE active = true\n        \"\"\";"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertEquals("FROM orders\n        WHERE active = true", out)
    }

    @Test
    fun postProcessCompletionIndentAlignmentSpacesAndTabs() {
        // Tab-indented Go file aligns relative indentation to tab cursor indent
        val (goDoc, goCaret) = docWithCaret(
            "func f(ok bool) {\n\tif ok {\n\t\t§\n\t}\n}\n",
            "go",
            "f.go",
        )
        val goRaw = "  if err := step(); err != nil {\n      return\n  }"
        val goOut = PostProcessor.postProcessCompletion(goRaw, goDoc, goCaret)
        assertEquals("if err := step(); err != nil {\n\t\t\treturn\n\t\t}", goOut)

        // Single-line completion inside leading whitespace fills remaining indent
        val (pyDoc, pyCaret) = docWithCaret("def f():\n    §\n", "python", "f.py")
        val insideCaret = pyCaret - 2 // strictly inside 4-space indent
        val singleOut = PostProcessor.postProcessCompletion("    return 1", pyDoc, insideCaret)
        assertEquals("  return 1", singleOut)
    }

    @Test
    fun postProcessCompletionFluentDotChainIndentAlignment() {
        val (doc, caret) = docWithCaret(
            """
            class Pipeline {
                java.util.List<String> clean(java.util.List<String> items) {
                    return items.stream()
                    §
                }
            }
            """.trimIndent(),
            "java",
            "Pipeline.java",
        )
        val raw = "            .filter(s -> !s.isBlank())\n            .map(String::trim)\n            .toList();"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertEquals(
            "    .filter(s -> !s.isBlank())\n            .map(String::trim)\n            .toList();",
            out,
        )
    }

    @Test
    fun postProcessCompletionStripsLeadingBlankLinesOnBlankIndentedLineJ407() {
        val (doc, caret) = docWithCaret(
            """
            public class Builder {
                private String name;
                        §
            }
            """.trimIndent(),
            "java",
            "Builder.java",
        )
        val raw = "\n            public Builder name(String name) {\n                this.name = name;\n                return this;\n            }"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertFalse(out.startsWith("\n"), "J407: must not start with leading newline on blank indented line, got: $out")
        val spliced = doc.normalizedText.substring(0, caret) + out + doc.normalizedText.substring(caret)
        assertTrue(spliced.contains("            public Builder name(String name) {\n                this.name = name;"))

        val (insideDoc, insideLineEnd) = docWithCaret("def f():\n    §\n", "python", "f.py")
        val innerPos = insideLineEnd - 2
        val insideOut = PostProcessor.postProcessCompletion("\n\n    a = 1\n    return a", insideDoc, innerPos)
        assertEquals("  a = 1\n    return a", insideOut)
    }

    @Test
    fun postProcessCompletionRepeatLoopCutoffP2a() {
        val (doc, caret) = docWithCaret("def loop():\n    §\n", "python", "loop.py")
        val raw = "items.append(1)\n    items.append(2)\n    items.append(2)\n    items.append(2)\n    items.append(2)"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertEquals("items.append(1)\n    items.append(2)", out)
    }

    @Test
    fun postProcessCompletionUnbalancedMultiLineTruncationP2b() {
        val (javaDoc, javaCaret) = docWithCaret(
            "class Unbal {\n    void f() {\n        §\n    }\n}",
            "java",
            "Unbal.java",
        )
        val rawJava = "int a = sum(\n            1,\n            2\n        );\n        int b = broken(\n            3"
        val outJava = PostProcessor.postProcessCompletion(rawJava, javaDoc, javaCaret)
        assertEquals("int a = sum(\n            1,\n            2\n        );", outJava)

        val (tsDoc, tsCaret) = docWithCaret(
            "function g(x: number): string {\n  §\n}\n",
            "typescript",
            "g.ts",
        )
        val rawTs = "const ok = 1;\n  const bad = `tpl ${'$'}{x"
        val outTs = PostProcessor.postProcessCompletion(rawTs, tsDoc, tsCaret)
        assertEquals("const ok = 1;", outTs)
    }

    @Test
    fun postProcessCompletionSingleLineRejectsIndentedNextLine() {
        val (doc, caret) = docWithCaret(
            "class Single {\n    void f() {§\n    }\n}",
            "java",
            "Single.java",
        )
        val singleOpts = PostProcessOptions(multiLine = false, replacePartialWord = false)
        assertEquals("", PostProcessor.postProcessCompletion("    int x = 1;", doc, caret, singleOpts))
        assertEquals(" // inline note", PostProcessor.postProcessCompletion(" // inline note", doc, caret, singleOpts))
    }

    @Test
    fun postProcessCompletionEolNewlineInsertionStep3() {
        val (javaDoc, javaCaret) = docWithCaret(
            "class Step3 {\n    void f() {\n        int a = 1;§\n    }\n}",
            "java",
            "Step3.java",
        )
        assertEquals(
            "\n        int b = 2;",
            PostProcessor.postProcessCompletion("int b = 2;", javaDoc, javaCaret),
        )

        val (pyDoc, pyCaret) = docWithCaret(
            "def f(x: int) -> int:§\n",
            "python",
            "step3.py",
        )
        assertEquals(
            "\n    return x + 1",
            PostProcessor.postProcessCompletion("return x + 1", pyDoc, pyCaret),
        )
    }

    @Test
    fun postProcessCompletionWholeDuplicateSuppressionB10() {
        val (tsDoc, tsCaret) = docWithCaret(
            """
            export function computeTotalCents(subtotalCents: number, taxCents: number): number {
              const subtotal = Math.max(0, subtotalCents);
              const tax = Math.max(0, taxCents);§
              return subtotal + tax;
            }
            """.trimIndent(),
            "typescript",
            "b10.ts",
        )
        assertEquals("", PostProcessor.postProcessCompletion("\n  return subtotal + tax;", tsDoc, tsCaret))
        assertEquals("", PostProcessor.postProcessCompletion("\n  return subtotal + tax;\n}", tsDoc, tsCaret))
        assertEquals(
            "\n  const fee = 10;",
            PostProcessor.postProcessCompletion("\n  const fee = 10;\n  return subtotal + tax;", tsDoc, tsCaret),
        )

        val (blankDoc, blankCaret) = docWithCaret("def calc(a, b):\n    §\n    return a + b\n", "python", "calc.py")
        assertEquals("", PostProcessor.postProcessCompletion("    return a + b", blankDoc, blankCaret))
    }

    @Test
    fun postProcessCompletionTrailingSpilloverStripD02R3() {
        val (pyDoc, pyCaret) = docWithCaret(
            """
            def read_json_safe(path):
                try:
                    raw = path.read_text()
                    §
                except (OSError, json.JSONDecodeError):
                    return {}
            """.trimIndent(),
            "python",
            "d02.py",
        )
        val spillover = "return json.loads(raw)\n    except (OSError, json.JSONDecodeError):\n        return {}"
        assertEquals("return json.loads(raw)", PostProcessor.postProcessCompletion(spillover, pyDoc, pyCaret))
    }

    @Test
    fun postProcessCompletionShortTrailingLinePreserved() {
        val (doc, caret) = docWithCaret("def keep():\n    §\n    pass\n", "python", "keep.py")
        assertEquals("x = 1\n    pass", PostProcessor.postProcessCompletion("x = 1\n    pass", doc, caret))
    }

    @Test
    fun alignCommentBlockToPrecedingIndentC03AllUnindented() {
        val (doc, caret) = docWithCaret(
            """
            def group_scores_by_class(records):
                grouped = {}
                # group records by class_name
            §
            """.trimIndent(),
            "python",
            "c03_a.py",
        )
        val precedingIndent = PolyglotContextEngine.getPrecedingCommentIndent(doc, caret)
        assertEquals("    ", precedingIndent)

        val unindentedBody = "for r in records:\n    grouped.setdefault(r['class_name'], []).append(r['score'])\nreturn grouped"
        val aligned = PostProcessor.alignCommentBlockToPrecedingIndent(unindentedBody, doc, caret, precedingIndent)
        assertEquals(
            "    for r in records:\n        grouped.setdefault(r['class_name'], []).append(r['score'])\n    return grouped",
            aligned,
        )
    }

    @Test
    fun alignCommentBlockToPrecedingIndentC03OnlyFirstLineMissing() {
        val (doc, caret) = docWithCaret(
            """
            def group_scores_by_class(records):
                grouped = {}
                # group records by class_name
            §
            """.trimIndent(),
            "python",
            "c03_b.py",
        )
        val precedingIndent = PolyglotContextEngine.getPrecedingCommentIndent(doc, caret)
        val partialBody = "\nfor r in records:\n        grouped.setdefault(r['class_name'], []).append(r['score'])\n    return grouped"
        val aligned = PostProcessor.alignCommentBlockToPrecedingIndent(partialBody, doc, caret, precedingIndent)
        assertEquals(
            "    for r in records:\n        grouped.setdefault(r['class_name'], []).append(r['score'])\n    return grouped",
            aligned,
        )
    }

    @Test
    fun alignCommentBlockToPrecedingIndentNoopWhenNonBlankOrAlreadyIndented() {
        val (nonBlankDoc, nonBlankCaret) = docWithCaret("def f():\n    # c\n    x = §\n", "python", "nb.py")
        assertEquals(
            "1",
            PostProcessor.alignCommentBlockToPrecedingIndent("1", nonBlankDoc, nonBlankCaret, "    "),
        )

        val (indentedDoc, indentedCaret) = docWithCaret("def f():\n    # c\n    §\n", "python", "ind.py")
        assertEquals(
            "return 1",
            PostProcessor.alignCommentBlockToPrecedingIndent("return 1", indentedDoc, indentedCaret, "    "),
        )
    }

    @Test
    fun normalizeForIdeaDocumentRemovesAllCrFromCrlfAndMixedInputs() {
        val crlf = "line1\r\nline2\r\nline3\r\n"
        val bareCr = "a\rb\rc"
        val mixed = "x\r\ny\rz\n"
        val lf = "pure\nlf\n"

        for (input in listOf(crlf, bareCr, mixed, lf)) {
            val out = PostProcessor.normalizeForIdeaDocument(input)
            assertFalse('\r' in out, "Normalized IDEA text must contain zero \\r characters")
        }
        assertEquals("line1\nline2\nline3\n", PostProcessor.normalizeForIdeaDocument(crlf))
        assertEquals("a\nb\nc", PostProcessor.normalizeForIdeaDocument(bareCr))
        assertEquals("x\ny\nz\n", PostProcessor.normalizeForIdeaDocument(mixed))
        assertEquals(lf, PostProcessor.normalizeForIdeaDocument(lf))
    }

    @Test
    fun cleanTransformOutputStripsWrappersFencesDsmlAndTrailingComments() {
        val rawBlock = "<SELECTED_CODE>\r\n```java\r\nreturn a + b;\r\n```\r\n</SELECTED_CODE><\uFF5CDSML\uFF5Ctail>x"
        val cleanedBlock = PostProcessor.cleanTransformOutput(
            raw = rawBlock,
            selectedText = "return a - b;",
            isBlockSelection = false,
            languageId = "java",
            hasTrailingCodeOnLine = false,
        )
        assertFalse('\r' in cleanedBlock)
        assertEquals("return a + b;", cleanedBlock)

        val rawInlineWithComment = "x + 1 // avoid overflow"
        val cleanedInline = PostProcessor.cleanTransformOutput(
            raw = rawInlineWithComment,
            selectedText = "x",
            isBlockSelection = false,
            languageId = "java",
            hasTrailingCodeOnLine = true,
        )
        assertEquals("x + 1", cleanedInline)
    }

    @Test
    fun cleanTransformOutputBlockIndentPreservedAndDoubleIndentRemoved() {
        val selected = "    if (x > 0) {\n        return x;\n    }"

        // 1. Missing outer indent -> adds 4-space indent to all non-empty lines
        val unindentedRaw = "if (x > 0) {\n    return x;\n}"
        assertEquals(
            "    if (x > 0) {\n        return x;\n    }",
            PostProcessor.cleanTransformOutput(unindentedRaw, selected, isBlockSelection = true, languageId = "java"),
        )

        // 2. Double-indented (8 spaces when origIndent is 4 spaces) -> strips extra 4-space layer
        val doubleIndentedRaw = "        if (x > 0) {\n            return x;\n        }"
        assertEquals(
            "    if (x > 0) {\n        return x;\n    }",
            PostProcessor.cleanTransformOutput(doubleIndentedRaw, selected, isBlockSelection = true, languageId = "java"),
        )

        // 3. Leading col-0 comment before already-indented matching code -> only indents leading comments
        val mixedRaw = "// Guard positive branch\n    if (x > 0) {\n        return x;\n    }"
        assertEquals(
            "    // Guard positive branch\n    if (x > 0) {\n        return x;\n    }",
            PostProcessor.cleanTransformOutput(mixedRaw, selected, isBlockSelection = true, languageId = "java"),
        )
    }

    @Test
    fun postProcessCompletionRustAttrAndBlankLangFileNameFallback() {
        val (rustDoc, rustCaret) = docWithCaret(
            "struct S;\nimpl S {\n    #[inline]§\n}\n",
            "",
            "s.rs",
        )
        val out = PostProcessor.postProcessCompletion("pub fn sq(x: i32) -> i32 { x * x }", rustDoc, rustCaret)
        assertEquals("\n    pub fn sq(x: i32) -> i32 { x * x }", out)

        val (rustAttrNext, rustAttrCaret) = docWithCaret(
            "struct S;\nimpl S {\n    #[inline]§\n}\n",
            "rust",
            "s.rs",
        )
        val multiOut = PostProcessor.postProcessCompletion("pub fn sq(x: i32) -> i32 {\n        x * x\n    }", rustAttrNext, rustAttrCaret)
        assertEquals("\n    pub fn sq(x: i32) -> i32 {\n        x * x\n    }", multiOut)

        val (cppDoc, cppCaret) = docWithCaret("#define SQUARE(§)", "cpp", "macro.hpp")
        assertEquals("x", PostProcessor.postProcessCompletion("x)", cppDoc, cppCaret))
        val (cppParenDoc, cppParenCaret) = docWithCaret("#define ADD(a, §)", "cpp", "macro.hpp")
        assertEquals("b", PostProcessor.postProcessCompletion("b)", cppParenDoc, cppParenCaret))
    }

    @Test
    fun postProcessCompletionP2bTracksBraceDeltaAndFirstCodeLineSkipsBlockComments() {
        val (javaDoc, javaCaret) = docWithCaret(
            "class UnbalBrace {\n    void f(boolean a) {\n        §\n    }\n}",
            "java",
            "UnbalBrace.java",
        )
        val unclosedIf = "int ok = 1;\n        if (a) {\n            int x = 1;"
        assertEquals("int ok = 1;", PostProcessor.postProcessCompletion(unclosedIf, javaDoc, javaCaret))

        val onlyUnclosedIf = "if (a) {\n            int x = 1;"
        assertEquals("", PostProcessor.postProcessCompletion(onlyUnclosedIf, javaDoc, javaCaret))

        val (overlapDoc, overlapCaret) = docWithCaret(
            "class Echo {\n    void run() {\n        int a = 1;\n        int b = 2;\n        §\n    }\n}",
            "java",
            "Echo.java",
        )
        val withLeadingBlankAndComment = "\n        /* cached step */\n        int a = 1;\n        int b = 2;\n        int c = a + b;"
        assertEquals(
            "/* cached step */\n        int c = a + b;",
            PostProcessor.postProcessCompletion(withLeadingBlankAndComment, overlapDoc, overlapCaret),
        )
    }

    @Test
    fun postProcessCompletionStep2DoesNotOutdentFluentContinuationAtZeroAnchor() {
        val (doc, caret) = docWithCaret(
            """
            class StreamSvc {
                java.util.List<String> clean(java.util.List<String> items) {
                    §
                }
            }
            """.trimIndent(),
            "java",
            "StreamSvc.java",
        )
        val raw = "return items.stream()\n    .filter(s -> !s.isBlank())\n    .toList();"
        val out = PostProcessor.postProcessCompletion(raw, doc, caret)
        assertEquals(
            "return items.stream()\n            .filter(s -> !s.isBlank())\n            .toList();",
            out,
        )
    }

    @Test
    fun cleanTransformOutputPreservesTripleBackticksInsideJavaTextBlock() {
        val textBlockCode = "String md = \"\"\"\n```json\n{\"ok\":true}\n```\n\"\"\";"
        val cleaned = PostProcessor.cleanTransformOutput(
            raw = "```java\n$textBlockCode\n```",
            selectedText = textBlockCode,
            isBlockSelection = true,
            languageId = "java",
        )
        assertEquals(textBlockCode, cleaned)
    }

    @Test
    fun postProcessCompletionHealsMissingSemicolonOnInlineJavaStatementWithSafeGuards() {
        val (assignDoc, assignCaret) = docWithCaret(
            """
            class CustomerGreeting {
                String buildBanner(Customer customer) {
                    String first = customer.§
                    return customer.tier() + ":" + first;
                }
            }
            """.trimIndent(),
            "java",
            "CustomerGreeting.java",
        )
        val assignScope = CompletionScopePlanner.plan(assignDoc, assignCaret)
        assertEquals(
            "firstName();",
            PostProcessor.postProcessCompletion(
                "firstName()",
                assignDoc,
                assignCaret,
                PostProcessOptions(scopePlan = assignScope),
            ),
        )
        assertEquals(
            "firstName();",
            PostProcessor.postProcessCompletion(
                "firstName();",
                assignDoc,
                assignCaret,
                PostProcessOptions(scopePlan = assignScope),
            ),
        )

        val (retDoc, retCaret) = docWithCaret(
            """
            class Lookup {
                String getOrDefault(Optional<String> opt) {
                    return opt.§
                }
            }
            """.trimIndent(),
            "java",
            "Lookup.java",
        )
        assertEquals(
            "orElse(\"x\");",
            PostProcessor.postProcessCompletion(
                "orElse(\"x\")",
                retDoc,
                retCaret,
                PostProcessOptions(scopePlan = CompletionScopePlanner.plan(retDoc, retCaret)),
            ),
        )

        // Negative 1: afterOnLine already ends with ');'
        val (collectDoc, collectCaret) = docWithCaret(
            "class Svc {\n    Object f(List<String> xs) {\n        return xs.stream().collect(§);\n    }\n}",
            "java",
            "Svc.java",
        )
        assertEquals(
            "Collectors.toList()",
            PostProcessor.postProcessCompletion("Collectors.toList()", collectDoc, collectCaret),
        )

        // Negative 2: inside control header `if (a == `
        val (ifDoc, ifCaret) = docWithCaret(
            "class Cond {\n    void f(int a, int b) {\n        if (a == §\n        return;\n    }\n}",
            "java",
            "Cond.java",
        )
        assertEquals(
            "b)",
            PostProcessor.postProcessCompletion("b)", ifDoc, ifCaret),
        )

        // Negative 3: method default parameter inside parens in C#
        val (csDoc, csCaret) = docWithCaret(
            "class Params {\n    public void foo(int a = §\n    }\n}",
            "csharp",
            "Params.cs",
        )
        assertEquals(
            "1)",
            PostProcessor.postProcessCompletion("1)", csDoc, csCaret),
        )

        // Negative 4: next line is fluent dot continuation
        val (chainDoc, chainCaret) = docWithCaret(
            "class Chain {\n    String f(Customer customer) {\n        String first = customer.§\n            .trim();\n        return first;\n    }\n}",
            "java",
            "Chain.java",
        )
        assertEquals(
            "firstName()",
            PostProcessor.postProcessCompletion("firstName()", chainDoc, chainCaret),
        )

        // Negative 5: Kotlin (non-semicolon language)
        val (ktDoc, ktCaret) = docWithCaret(
            "fun f(customer: Customer): String {\n    val first = customer.§\n    return first\n}",
            "kotlin",
            "Customer.kt",
        )
        assertEquals(
            "firstName()",
            PostProcessor.postProcessCompletion("firstName()", ktDoc, ktCaret),
        )

        // Negative 6: incomplete operand keyword (`new`)
        val (newDoc, newCaret) = docWithCaret(
            "class Alloc {\n    Object f() {\n        Object o = §\n        return o;\n    }\n}",
            "java",
            "Alloc.java",
        )
        assertEquals(
            "new",
            PostProcessor.postProcessCompletion("new", newDoc, newCaret),
        )
    }

    @Test
    fun postProcessCompletionDedupSingleLeadingSpaceAfterSpaceWithoutCorruptingAlignmentOrComments() {
        val (retDoc, retCaret) = docWithCaret(
            "class R {\n    int f(int x) {\n        return §\n    }\n}",
            "java",
            "R.java",
        )
        assertEquals("x + 1;", PostProcessor.postProcessCompletion(" x + 1;", retDoc, retCaret))

        val (assignDoc, assignCaret) = docWithCaret(
            "class S {\n    void f() {\n        String x = §\n    }\n}",
            "java",
            "S.java",
        )
        assertEquals("\"hello\";", PostProcessor.postProcessCompletion(" \"hello\";", assignDoc, assignCaret))
        assertEquals("\n  \"aligned\";", PostProcessor.postProcessCompletion("  \"aligned\";", assignDoc, assignCaret))

        val (slashCmtDoc, slashCmtCaret) = docWithCaret(
            "class C {\n    void f() {\n        // todo: §\n    }\n}",
            "java",
            "C.java",
        )
        assertEquals(" finish this", PostProcessor.postProcessCompletion(" finish this", slashCmtDoc, slashCmtCaret))

        val (pyCmtDoc, pyCmtCaret) = docWithCaret(
            "def f():\n    # note: §\n    pass\n",
            "python",
            "c.py",
        )
        assertEquals(" check input", PostProcessor.postProcessCompletion(" check input", pyCmtDoc, pyCmtCaret))

        val (blkCmtDoc, blkCmtCaret) = docWithCaret(
            "class B {\n    void f() {\n        /* note: §\n    }\n}",
            "java",
            "B.java",
        )
        assertEquals(" check", PostProcessor.postProcessCompletion(" check", blkCmtDoc, blkCmtCaret))

        val (stmtDoc, stmtCaret) = docWithCaret(
            "class E {\n    void f() {\n        int a = 1; §\n    }\n}",
            "java",
            "E.java",
        )
        assertEquals(" //", PostProcessor.postProcessCompletion(" //", stmtDoc, stmtCaret))
        assertEquals("// count", PostProcessor.postProcessCompletion(" // count", stmtDoc, stmtCaret))

        assertEquals(
            " x +\n            1;",
            PostProcessor.postProcessCompletion(" x +\n            1;", retDoc, retCaret),
        )
    }

    @Test
    fun postProcessCompletionSuppressesDuplicateMainWithoutDroppingDomainMethodsOrComments() {
        val (blankDoc, blankCaret) = docWithCaret(
            """
            import java.util.ArrayList;

            public class ArrayListDemo2 {
                public static void main(String[] args) {
                    ArrayList<String> list = new ArrayList<>();
                }
            }

            class mod2 {
                §
            }
            """.trimIndent(),
            "java",
            "ArrayListDemo2.java",
        )
        val blankPlan = CompletionScopePlanner.plan(blankDoc, blankCaret)
        assertTrue(blankPlan.suppressDuplicateMain)

        // Duplicate main() entry-point variants are suppressed to empty string
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "public static void main(String[] args) {\n        System.out.println(\"dup\");\n    }",
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "static void main(String[] args) {\n    }",
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "void main() {\n        System.out.println();\n    }",
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )

        // Normal domain methods and comment lines mentioning main are preserved
        val domainMethod = "public void show(java.util.List<String> list) {\n        System.out.println(list);\n    }"
        assertEquals(
            domainMethod,
            PostProcessor.postProcessCompletion(
                domainMethod,
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )
        val mainComment = "// See ArrayListDemo2.main(args) for usage"
        assertEquals(
            mainComment,
            PostProcessor.postProcessCompletion(
                mainComment,
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )
        val blockComment = "/* public static void main(String[] args) {} */"
        assertEquals(
            blockComment,
            PostProcessor.postProcessCompletion(
                blockComment,
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan),
            ),
        )

        // Partial prefix "p" + "ublic static void main(String[] args) {...}" is suppressed cleanly
        val (partialDoc, partialCaret) = docWithCaret(
            """
            public class ArrayListDemo2 {
                public static void main(String[] args) {
                }
            }

            class mod2 {
                p§
            }
            """.trimIndent(),
            "java",
            "ArrayListDemo2.java",
        )
        val partialPlan = CompletionScopePlanner.plan(partialDoc, partialCaret)
        assertTrue(partialPlan.suppressDuplicateMain)
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "ublic static void main(String[] args) {\n        System.out.println();\n    }",
                partialDoc,
                partialCaret,
                PostProcessOptions(scopePlan = partialPlan),
            ),
        )
        assertEquals(
            "rivate final java.util.List<String> items = new java.util.ArrayList<>();",
            PostProcessor.postProcessCompletion(
                "rivate final java.util.List<String> items = new java.util.ArrayList<>();",
                partialDoc,
                partialCaret,
                PostProcessOptions(scopePlan = partialPlan),
            ),
        )

        // When suppressDuplicateMain is false (e.g. escape hatch), main() is not suppressed
        val allowedOut = "public static void main(String[] args) {\n        System.out.println();\n    }"
        assertEquals(
            allowedOut,
            PostProcessor.postProcessCompletion(
                allowedOut,
                blankDoc,
                blankCaret,
                PostProcessOptions(scopePlan = blankPlan.copy(suppressDuplicateMain = false)),
            ),
        )
    }

    @Test
    fun postProcessCompletionAntiDuplicateMainGuardWithReplacePartialWordAndCommentSafety() {
        fun siblingDoc(memberLine: String): Pair<DocumentSnapshot, Int> = docWithCaret(
            """
            public class EntryHost {
                public static void main(String[] args) {
                    System.out.println("host");
                }
            }

            class Worker {
            $memberLine§
            }
            """.trimIndent(),
            "java",
            "EntryHost.java",
        )

        // 1. Blank member line: suppressDuplicateMain == true suppresses main(), preserves helper methods
        val (blankDoc, blankCaret) = siblingDoc("    ")
        val blankPlan = CompletionScopePlanner.plan(blankDoc, blankCaret)
        assertTrue(blankPlan.suppressDuplicateMain)
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "public static void main(String[] args) {\n}",
                blankDoc,
                blankCaret,
                PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = blankPlan),
            ),
        )
        assertEquals(
            "",
            PostProcessor.postProcessCompletion(
                "static void main(String[] args) {\n    System.out.println();\n}",
                blankDoc,
                blankCaret,
                PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = blankPlan),
            ),
        )
        val helperOut = PostProcessor.postProcessCompletion(
            "public void printReport() {\n    System.out.println();\n}",
            blankDoc,
            blankCaret,
            PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = blankPlan),
        )
        assertTrue(helperOut.contains("printReport()"), helperOut)

        // 2. replacePartialWord = true with partial prefixes ("    p", "    pub", and split "    public static void m" + "main(String[] args) {}")
        val partialCases = listOf(
            "    p" to "public static void main(String[] args) {\n}",
            "    p" to "ublic static void main(String[] args) {\n}",
            "    pub" to "public static void main(String[] args) {\n}",
            "    public static void m" to "main(String[] args) {}",
        )
        for ((linePrefix, rawComp) in partialCases) {
            val (pDoc, pCaret) = siblingDoc(linePrefix)
            val pPlan = CompletionScopePlanner.plan(pDoc, pCaret).copy(suppressDuplicateMain = true)
            assertEquals(
                "",
                PostProcessor.postProcessCompletion(
                    rawComp,
                    pDoc,
                    pCaret,
                    PostProcessOptions(multiLine = true, replacePartialWord = true, scopePlan = pPlan),
                ),
                "Expected duplicate main suppression for prefix='$linePrefix' raw='$rawComp'",
            )
        }

        // Normal helper method with replacePartialWord = true on "    pub" must remain intact
        val (pubDoc, pubCaret) = siblingDoc("    pub")
        val pubPlan = CompletionScopePlanner.plan(pubDoc, pubCaret)
        assertTrue(pubPlan.suppressDuplicateMain)
        val partialHelperOut = PostProcessor.postProcessCompletion(
            "public void publishMetrics() {\n    System.out.println();\n}",
            pubDoc,
            pubCaret,
            PostProcessOptions(multiLine = true, replacePartialWord = true, scopePlan = pubPlan),
        )
        assertTrue(partialHelperOut.contains("publishMetrics()"), partialHelperOut)

        // 3. Block-comment opening "    /* p" must NOT suppress even with replacePartialWord = true
        val (blkDoc, blkCaret) = siblingDoc("    /* p")
        val blkPlan = CompletionScopePlanner.plan(blkDoc, blkCaret).copy(suppressDuplicateMain = true)
        val blkOut = PostProcessor.postProcessCompletion(
            "ublic static void main(String[] args) {}",
            blkDoc,
            blkCaret,
            PostProcessOptions(multiLine = true, replacePartialWord = true, scopePlan = blkPlan),
        )
        assertTrue(blkOut.contains("main(String[] args)"), "Block-comment text must not be suppressed: $blkOut")

        // 4. suppressDuplicateMain == false leaves main() intact
        val noSuppressPlan = blankPlan.copy(suppressDuplicateMain = false)
        val allowedMainOut = PostProcessor.postProcessCompletion(
            "public static void main(String[] args) {\n    System.out.println();\n}",
            blankDoc,
            blankCaret,
            PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = noSuppressPlan),
        )
        assertTrue(allowedMainOut.contains("public static void main(String[] args)"), allowedMainOut)
    }
}
