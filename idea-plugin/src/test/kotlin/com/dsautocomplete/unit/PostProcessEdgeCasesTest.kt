package com.dsautocomplete.unit

import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.postprocess.PostProcessor
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PostProcessEdgeCasesTest {

    private fun docWithCaret(
        markedText: String,
        languageId: String,
        fileName: String = "Edge.$languageId",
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
    fun cleanCompletionStripsReasoningAndGatewayTokensCleanly() {
        assertEquals(
            "return x + 1;",
            PostProcessor.cleanCompletion("<think>\nstep 1\nstep 2\n</think>\nreturn x + 1;", multiLine = true),
        )
        assertEquals(
            "    int y = 2;",
            PostProcessor.cleanCompletion("<THINKING>plan</THINKING>\n    int y = 2;", multiLine = false),
        )
        assertEquals(
            "int a = 1;",
            PostProcessor.cleanCompletion("int a = 1;\n<think>unclosed reasoning", multiLine = true),
        )
        assertEquals(
            "int a = 1;",
            PostProcessor.cleanCompletion("int a = 1;\n<thinking>unclosed thinking", multiLine = true),
        )
        assertEquals("", PostProcessor.cleanCompletion("<think>only thought", multiLine = true))
        assertEquals(
            "int x = 1;",
            PostProcessor.cleanCompletion("<think>first</think>\nint x = 1;\n<think>tail", multiLine = true),
        )

        val gatewayRaw =
            "<|fim_prefix|><|fim_suffix|><|fim_middle|>\nconst ok = true;<|file_sep|><|im_end|><|EOT|>"
        assertEquals("const ok = true;", PostProcessor.cleanCompletion(gatewayRaw, multiLine = true))
        assertEquals("const ok = true;", PostProcessor.cleanCompletion(gatewayRaw, multiLine = false))
        assertEquals("", PostProcessor.cleanCompletion("<|im_end|><|EOT|>", multiLine = true))
    }

    @Test
    fun cleanTransformOutputStripsReasoningGatewayAndChatPreambleFencedBlock() {
        val enRaw =
            "<think>checking</think>\nHere is the updated code:\n```java\npublic int add(int a, int b) {\n    return a + b;\n}\n```<|im_end|>"
        assertEquals(
            "public int add(int a, int b) {\n    return a + b;\n}",
            PostProcessor.cleanTransformOutput(
                raw = enRaw,
                selectedText = "public int add(int a, int b) { return 0; }",
                isBlockSelection = true,
                languageId = "java",
            ),
        )

        val zhRaw = "修改后的代码如下：\n\n```typescript\nconst total = items.length;\n```\n"
        assertEquals(
            "const total = items.length;",
            PostProcessor.cleanTransformOutput(
                raw = zhRaw,
                selectedText = "const total = 0;",
                isBlockSelection = false,
                languageId = "typescript",
            ),
        )

        val javaTextBlock =
            "Here is the updated code:\n```java\nString md = \"\"\"\n```json\n{\"ok\":true}\n```\n\"\"\";\n```"
        assertEquals(
            "String md = \"\"\"\n```json\n{\"ok\":true}\n```\n\"\"\";",
            PostProcessor.cleanTransformOutput(
                raw = javaTextBlock,
                selectedText = "String md = \"\";",
                isBlockSelection = true,
                languageId = "java",
            ),
        )

        val markdownRaw = "Here is the updated code:\n```markdown\n# Title\n```"
        assertEquals(markdownRaw, PostProcessor.stripTransformLeakage(markdownRaw, "markdown"))
        val markdownOut = PostProcessor.cleanTransformOutput(
            raw = markdownRaw,
            selectedText = "# Old",
            isBlockSelection = true,
            languageId = "markdown",
        )
        assertTrue(markdownOut.contains("Here is the updated code:"))
        assertTrue(markdownOut.contains("```markdown"))

        val multiFence =
            "Here is the updated code:\n```java\nfoo();\n```\nAnd test:\n```java\nbar();\n```"
        assertTrue(
            PostProcessor.cleanTransformOutput(
                raw = multiFence,
                selectedText = "foo();",
                isBlockSelection = false,
                languageId = "java",
            ).contains("Here is the updated code:"),
        )
    }

    @Test
    fun postProcessCompletionDeduplicatesImportsAndBlocksIllegalMidBlockImports() {
        val (javaTopDoc, javaTopCaret) = docWithCaret(
            """
            package com.acme;

            import java.util.List;
            import   java.util.Map;

            §
            public class Demo {}
            """.trimIndent(),
            "java",
            "Demo.java",
        )
        assertEquals(
            "import java.util.Set;\nclass Helper {}",
            PostProcessor.postProcessCompletion(
                "import  java.util.Map;\nimport java.util.Set;\nclass Helper {}",
                javaTopDoc,
                javaTopCaret,
            ),
        )
        assertEquals("", PostProcessor.postProcessCompletion("import java.util.List;", javaTopDoc, javaTopCaret))

        val (pyTopDoc, pyTopCaret) = docWithCaret(
            "import os\nfrom typing import List\n\n§\ndef main():\n    pass\n",
            "python",
            "app.py",
        )
        assertEquals(
            "import sys",
            PostProcessor.postProcessCompletion("from   typing   import   List\nimport sys", pyTopDoc, pyTopCaret),
        )

        val (javaBlkDoc, javaBlkCaret) = docWithCaret(
            "public class A {\n    void run() {\n        §\n    }\n}\n",
            "java",
            "A.java",
        )
        assertEquals(
            "int[] arr = {1, 2};",
            PostProcessor.postProcessCompletion("import java.util.Arrays;\n        int[] arr = {1, 2};", javaBlkDoc, javaBlkCaret),
        )
        assertEquals("", PostProcessor.postProcessCompletion("import java.util.Arrays;", javaBlkDoc, javaBlkCaret))

        val (tsBlkDoc, tsBlkCaret) = docWithCaret(
            "export function load(): void {\n  §\n}\n",
            "typescript",
            "load.ts",
        )
        assertEquals(
            "const x = 1;",
            PostProcessor.postProcessCompletion("import { readFile } from 'fs';\n  const x = 1;", tsBlkDoc, tsBlkCaret),
        )

        val (goBlkDoc, goBlkCaret) = docWithCaret(
            "package main\n\nfunc run() {\n\t§\n}\n",
            "go",
            "main.go",
        )
        assertEquals(
            "fmt.Println(\"ok\")",
            PostProcessor.postProcessCompletion("import \"fmt\"\n\tfmt.Println(\"ok\")", goBlkDoc, goBlkCaret),
        )

        // Negative controls: dynamic import(), import.meta, Python local import, string/comment context
        val (tsDynDoc, tsDynCaret) = docWithCaret("async function loadLazy() {\n  §\n}\n", "typescript", "dyn.ts")
        assertEquals(
            "import('./lazy').then((m) => m.init());",
            PostProcessor.postProcessCompletion("import('./lazy').then((m) => m.init());", tsDynDoc, tsDynCaret),
        )
        assertEquals(
            "import.meta.url;",
            PostProcessor.postProcessCompletion("import.meta.url;", tsDynDoc, tsDynCaret),
        )

        val (pyFnDoc, pyFnCaret) = docWithCaret("def helper():\n    §\n", "python", "h.py")
        assertEquals(
            "import json\n    return json.dumps({})",
            PostProcessor.postProcessCompletion("import json\n    return json.dumps({})", pyFnDoc, pyFnCaret),
        )

        val (javaStrDoc, javaStrCaret) = docWithCaret("class Doc {\n    String s = \"\"\"\n§\n\"\"\";\n}\n", "java", "Doc.java")
        assertEquals(
            "import java.util.List;",
            PostProcessor.postProcessCompletion("import java.util.List;", javaStrDoc, javaStrCaret),
        )
        val (javaInlineStrDoc, javaInlineStrCaret) = docWithCaret("class Doc {\n    String s = \"§\";\n}\n", "java", "DocInline.java")
        assertEquals(
            "import java.util.List;",
            PostProcessor.postProcessCompletion("import java.util.List;", javaInlineStrDoc, javaInlineStrCaret),
        )

        val (javaCmtDoc, javaCmtCaret) = docWithCaret("class Cmt {\n    void f() {\n        // §\n    }\n}\n", "java", "Cmt.java")
        assertEquals(
            "import java.util.List;",
            PostProcessor.postProcessCompletion("import java.util.List;", javaCmtDoc, javaCmtCaret),
        )
    }

    @Test
    fun step1bAutoCloseBackticksAndMultiCharTails() {
        val (tplDoc, tplCaret) = docWithCaret("const s = `hel§`;", "typescript", "t.ts")
        assertEquals("lo", PostProcessor.postProcessCompletion("lo`;", tplDoc, tplCaret))

        val (tplExprDoc, tplExprCaret) = docWithCaret("const s = `val=${'$'}{foo(§)}`;", "typescript", "e.ts")
        assertEquals("x", PostProcessor.postProcessCompletion("x)}` ;".replace(" ", ""), tplExprDoc, tplExprCaret))
        assertEquals("x", PostProcessor.postProcessCompletion("x)", tplExprDoc, tplExprCaret))

        val (tplEscDoc, tplEscCaret) = docWithCaret("const s = `hel§`;", "typescript", "esc.ts")
        assertEquals("lo\\`", PostProcessor.postProcessCompletion("lo\\`", tplEscDoc, tplEscCaret))

        val (goRawDoc, goRawCaret) = docWithCaret("path := `C:\\dir\\§`", "go", "r.go")
        assertEquals("sub", PostProcessor.postProcessCompletion("sub`", goRawDoc, goRawCaret))

        val (multi1Doc, multi1Caret) = docWithCaret("System.out.println(\"hi§\");", "java", "M1.java")
        assertEquals("!", PostProcessor.postProcessCompletion("!\");", multi1Doc, multi1Caret))

        val (multi2Doc, multi2Caret) = docWithCaret("arr.push([\"a§\"]);", "javascript", "m2.js")
        assertEquals("b", PostProcessor.postProcessCompletion("b\"]);", multi2Doc, multi2Caret))

        val (jsxDoc, jsxCaret) = docWithCaret("<Tag data={'x§'}>", "typescriptreact", "Tag.tsx")
        assertEquals("y", PostProcessor.postProcessCompletion("y'}>", jsxDoc, jsxCaret))

        val (exactDoc, exactCaret) = docWithCaret("int sum = § + bonus;", "java", "Exact.java")
        assertEquals("base", PostProcessor.postProcessCompletion("base + bonus;", exactDoc, exactCaret))
    }

    @Test
    fun step0bSurgicalTwoCharOverlapAndResolvePartialWordCompletion() {
        val (sbDoc, sbCaret) = docWithCaret("sb§", "java", "Sb.java")
        assertEquals(".append(x);", PostProcessor.postProcessCompletion("sb.append(x);", sbDoc, sbCaret))

        val (memDoc, memCaret) = docWithCaret("this.sb§", "java", "Mem.java")
        assertEquals(".append(x);", PostProcessor.postProcessCompletion("sb.append(x);", memDoc, memCaret))

        val (fnDoc, fnCaret) = docWithCaret("return fn§", "typescript", "fn.ts")
        assertEquals("(a, b);", PostProcessor.postProcessCompletion("fn(a, b);", fnDoc, fnCaret))

        val (mpDoc, mpCaret) = docWithCaret("val = mp§", "python", "mp.py")
        assertEquals("[key]", PostProcessor.postProcessCompletion("mp[key]", mpDoc, mpCaret))

        val (ioDoc, ioCaret) = docWithCaret("std::io§", "rust", "io.rs")
        assertEquals("::stdin()", PostProcessor.postProcessCompletion("io::stdin()", ioDoc, ioCaret))

        val (ptrDoc, ptrCaret) = docWithCaret("pt§", "cpp", "pt.cpp")
        assertEquals("->next;", PostProcessor.postProcessCompletion("pt->next;", ptrDoc, ptrCaret))

        // Negative controls
        val (idDoc, idCaret) = docWithCaret("int id = id§", "java", "Id.java")
        assertEquals("id", PostProcessor.postProcessCompletion("id", idDoc, idCaret))
        assertEquals("id;", PostProcessor.postProcessCompletion("id;", idDoc, idCaret))

        val (noBoundDoc, noBoundCaret) = docWithCaret("my_sb§", "java", "Nb.java")
        assertEquals("sb.append(x);", PostProcessor.postProcessCompletion("sb.append(x);", noBoundDoc, noBoundCaret))

        val (diffDoc, diffCaret) = docWithCaret("id§", "java", "Diff.java")
        assertEquals("idx.foo();", PostProcessor.postProcessCompletion("idx.foo();", diffDoc, diffCaret))

        // resolvePartialWordCompletion
        assertEquals("getTotal();", PostProcessor.resolvePartialWordCompletion("int v = order.get", "Total();"))
        assertEquals("sb.append(x);", PostProcessor.resolvePartialWordCompletion("sb", ".append(x);"))
        assertEquals("return 42;", PostProcessor.resolvePartialWordCompletion("    ret", "urn 42;"))
        assertEquals("fn(a, b)", PostProcessor.resolvePartialWordCompletion("fn", "(a, b)"))
        assertEquals("getTotal();", PostProcessor.resolvePartialWordCompletion("int v = order.get", "getTotal();"))
        assertEquals("getTotal();", PostProcessor.resolvePartialWordCompletion("int v = ", "getTotal();"))
        assertEquals("size()", PostProcessor.resolvePartialWordCompletion("order.", "size()"))
        assertEquals("", PostProcessor.resolvePartialWordCompletion("order.get", ""))
        assertEquals("   ", PostProcessor.resolvePartialWordCompletion("order.get", "   "))
    }

    @Test
    fun detectIndentUnitRespectsHomogeneousCursorIndentBeforeGlobalMajority() {
        val spaceMajority = (0 until 30).joinToString("\n") { "    int x$it = $it;" }
        val (tabDoc, tabCaret) = docWithCaret(
            "$spaceMajority\nvoid legacy() {\n\tif (ok) {\n\t\t§\n\t}\n}\n",
            "java",
            "Legacy.java",
        )
        assertEquals("\t" to 4, PostProcessor.detectIndentUnit(tabDoc, "\t\t", listOf("    return 1;")))
        assertEquals(
            "if (ready) {\n\t\t\treturn;\n\t\t}",
            PostProcessor.postProcessCompletion("    if (ready) {\n        return;\n    }", tabDoc, tabCaret),
        )

        val tabMajority = (0 until 30).joinToString("\n") { "\tint x$it = $it;" }
        val (spaceDoc, spaceCaret) = docWithCaret(
            "$tabMajority\nvoid modern() {\n    if (ok) {\n        §\n    }\n}\n",
            "java",
            "Modern.java",
        )
        assertEquals("    " to 4, PostProcessor.detectIndentUnit(spaceDoc, "        ", listOf("\treturn;")))
        assertEquals(
            "if (ready) {\n            return;\n        }",
            PostProcessor.postProcessCompletion("\tif (ready) {\n\t\treturn;\n\t}", spaceDoc, spaceCaret),
        )

        val (twoSpaceDoc, _) = docWithCaret("$spaceMajority\nfunction f() {\n  §\n}\n", "typescript", "two.ts")
        assertEquals("  " to 2, PostProcessor.detectIndentUnit(twoSpaceDoc, "  ", emptyList()))
    }

    @Test
    fun crossLanguageAttributesAndBlankLineSkippingInStep0aAnn() {
        val (javaTwoDoc, javaTwoCaret) = docWithCaret(
            "class Child {\n    @Override\n\n\n    §\n}\n",
            "java",
            "Child2.java",
        )
        assertEquals(
            "public String toString() { return \"x\"; }",
            PostProcessor.postProcessCompletion(
                "@Override\n    public String toString() { return \"x\"; }",
                javaTwoDoc,
                javaTwoCaret,
            ),
        )

        val (javaThreeDoc, javaThreeCaret) = docWithCaret(
            "class Child {\n    @Override\n\n\n\n    §\n}\n",
            "java",
            "Child3.java",
        )
        assertTrue(
            PostProcessor.postProcessCompletion(
                "@Override\n    public String toString() { return \"x\"; }",
                javaThreeDoc,
                javaThreeCaret,
            ).contains("@Override"),
        )

        val (rustDoc, rustCaret) = docWithCaret(
            "struct S;\nimpl S {\n    #[inline]\n\n    §\n}\n",
            "rust",
            "s.rs",
        )
        assertEquals(
            "pub fn fast(&self) {}",
            PostProcessor.postProcessCompletion("#[inline]\n    pub fn fast(&self) {}", rustDoc, rustCaret),
        )

        val (rustDiffDoc, rustDiffCaret) = docWithCaret("#[allow(dead_code)]\n§\n", "rust", "d.rs")
        assertEquals(
            "#[allow(unused_variables)]\nfn helper() {}",
            PostProcessor.postProcessCompletion("#[allow(unused_variables)]\nfn helper() {}", rustDiffDoc, rustDiffCaret),
        )

        val (csDoc, csCaret) = docWithCaret(
            "class Ctrl {\n    [HttpGet(\"v1/items\")]\n\n    §\n}\n",
            "csharp",
            "Ctrl.cs",
        )
        assertEquals(
            "public string Get() => \"ok\";",
            PostProcessor.postProcessCompletion(
                "[HttpGet(\"v1/items\")]\n    public string Get() => \"ok\";",
                csDoc,
                csCaret,
            ),
        )
        assertTrue(DsConstants.RE_GATEWAY_TOKENS.containsMatchIn("<|im_end|>"))
        assertFalse(BraceReconciler.analyzeCursorBraceContext(rustDoc, rustCaret).inCodeContext.not())
    }
}
