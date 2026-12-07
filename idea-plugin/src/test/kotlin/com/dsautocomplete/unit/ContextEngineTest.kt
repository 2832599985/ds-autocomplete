package com.dsautocomplete.unit

import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.model.DocumentPosition
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.RecentEdit
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ContextEngineTest {

    private fun docWithCaret(
        markedText: String,
        languageId: String,
        fileName: String,
        uri: String = "file:///workspace/$fileName",
    ): Pair<DocumentSnapshot, Int> {
        val idx = markedText.indexOf('§')
        require(idx >= 0) { "Test fixture must contain caret marker §" }
        val cleanText = markedText.substring(0, idx) + markedText.substring(idx + 1)
        return DocumentSnapshot(uri = uri, fileName = fileName, text = cleanText, languageId = languageId) to idx
    }

    @Test
    fun buildFimKvCacheHeaderOrderingAndRawPrefix() {
        val paddingLines = (1..25).joinToString("\n") { i ->
            "                // helper padding comment line $i for sliding window trigger"
        }
        val (doc, caret) = docWithCaret(
            """
            package com.acme.billing;

            import java.util.List;
            import java.math.BigDecimal;

            public class OrderService {
            """.trimIndent() + "\n" + paddingLines + "\n" + """
                public BigDecimal helperZero() {
                    return BigDecimal.ZERO;
                }

                public BigDecimal computeTotal(List<BigDecimal> items) {
                    BigDecimal sum = BigDecimal.ZERO;
                    §
                    return sum;
                }
            }
            """.trimIndent(),
            "java",
            "OrderService.java",
            "file:///workspace/OrderService.java",
        )

        val neighbor = NeighborFileSnapshot(
            uri = "file:///workspace/MoneyOps.java",
            fileName = "MoneyOps.java",
            languageId = "java",
            text = "public class MoneyOps {\n    public static BigDecimal round(BigDecimal v) { return v; }\n}",
        )
        val recent = listOf(
            RecentEdit(
                uri = doc.uri,
                line = 5,
                text = "private static final int SCALE = 2;",
                ts = System.currentTimeMillis(),
            ),
        )
        val payload = PolyglotContextEngine.buildFIM(
            doc = doc,
            caretOffset = caret,
            opts = ContextOptions(maxPrefixChars = 1200, maxSuffixChars = 400, wholeFileMaxChars = 200),
            neighbors = listOf(neighbor),
            recentEdits = recent,
            psiTypeContext = "BigDecimal: add(BigDecimal), multiply(BigDecimal)",
        )

        val p = payload.prompt
        val idxFile = p.indexOf("// OrderService.java\n")
        val idxImports = p.indexOf("import java.util.List;")
        val idxOutline = p.indexOf("// 符号:")
        val idxPsiTypes = p.indexOf("// 相关类型: BigDecimal: add(BigDecimal), multiply(BigDecimal)")
        val idxNeighbor = p.indexOf("// 相关文件: MoneyOps.java:")
        val idxScope = p.indexOf("// 作用域: public class OrderService > public BigDecimal computeTotal(List<BigDecimal> items)")
        val idxRecent = p.indexOf("// 最近修改:\n//   OrderService.java:6: private static final int SCALE = 2;")
        val expectedTail = "        BigDecimal sum = BigDecimal.ZERO;\n        "
        val idxRawTail = p.lastIndexOf(expectedTail)

        assertTrue(idxFile == 0, "Header must start with // OrderService.java: $p")
        assertTrue(idxImports > idxFile, "Imports missing or out of order: $p")
        assertTrue(idxOutline > idxImports, "Outline missing or out of order: $p")
        assertTrue(idxPsiTypes > idxOutline, "PSI types missing or out of order: $p")
        assertTrue(idxNeighbor > idxPsiTypes, "Neighbor outline missing or out of order: $p")
        assertTrue(idxScope > idxNeighbor, "Scope missing or out of order: $p")
        assertTrue(idxRecent > idxScope, "Recent edits missing or out of order: $p")
        assertTrue(idxRawTail > idxRecent, "Raw prefix missing or out of order: $p")
        assertTrue(p.endsWith(expectedTail), "Prompt must end verbatim at caret prefix")
        assertEquals("        ", payload.linePrefix)
        assertTrue(payload.suffix.startsWith("\n        return sum;"))
    }

    @Test
    fun buildFimWholeFileModeAndSingleLineModeAndPsiOverrides() {
        val (doc, caret) = docWithCaret(
            """
            import java.util.List;

            class Small {
                void run(List<String> xs) {
                    §
                }
            }
            """.trimIndent(),
            "java",
            "Small.java",
        )

        val wholePayload = PolyglotContextEngine.buildFIM(
            doc = doc,
            caretOffset = caret,
            opts = ContextOptions(wholeFileMaxChars = 24000, multiLine = true),
            psiOutlineOverride = "class Small | void run(List<String>)",
            psiScopeOverride = "Small > run",
        )
        assertTrue(wholePayload.prompt.contains("// 符号: class Small | void run(List<String>)"))
        assertTrue(wholePayload.prompt.contains("// 作用域: Small > run"))
        // In whole-file mode, imports are already in rawPrefix from offset 0 (not duplicated above // 符号:)
        val outlineIdx = wholePayload.prompt.indexOf("// 符号:")
        val importIdx = wholePayload.prompt.indexOf("import java.util.List;")
        assertTrue(importIdx > outlineIdx)

        val singleLinePayload = PolyglotContextEngine.buildFIM(
            doc = doc,
            caretOffset = caret,
            opts = ContextOptions(maxPrefixChars = 8000, maxSuffixChars = 4000, wholeFileMaxChars = 24000, multiLine = false),
        )
        assertTrue(singleLinePayload.prompt.length <= 800)
        assertTrue(singleLinePayload.suffix.length <= 200)
    }

    @Test
    fun shouldSkipOnEmptyPrefixAndInsideQuotesWhenEnabled() {
        val (emptyDoc, emptyCaret) = docWithCaret("   \n  §", "java", "Empty.java")
        assertTrue(PolyglotContextEngine.shouldSkip(emptyDoc, emptyCaret))

        val (strDoc, strCaret) = docWithCaret("String msg = \"hello §\";", "java", "Str.java")
        assertFalse(PolyglotContextEngine.shouldSkip(strDoc, strCaret, ContextOptions(skipInString = false)))
        assertTrue(PolyglotContextEngine.shouldSkip(strDoc, strCaret, ContextOptions(skipInString = true)))

        val (tplDoc, tplCaret) = docWithCaret("const s = `hi §`;", "typescript", "tpl.ts")
        assertTrue(PolyglotContextEngine.shouldSkip(tplDoc, tplCaret, ContextOptions(skipInString = true)))
    }

    @Test
    fun extractOutlineFastJavaRecordsGenericsMethodsFields() {
        val src = """
            package com.acme;

            public record UserId(String raw) {}

            public class OrderRepo {
                private final String tableName = "orders";

                public <T extends Comparable<T>> T findMax(List<T> items) {
                    return items.get(0);
                }

                public void save(UserId id) throws IllegalStateException {
                }
            }
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "java")
        assertTrue(outline.contains("record UserId"))
        assertTrue(outline.contains("class OrderRepo"))
        assertTrue(outline.contains("String tableName"))
        assertTrue(outline.contains("T findMax(List<T> items)"))
        assertTrue(outline.contains("void save(UserId id)"))
    }

    @Test
    fun extractOutlineFastKotlinDataClassesInterfacesCompanionAndSuspendFun() {
        val src = """
            package com.acme

            interface Repository {
                suspend fun findById(id: String): Item?
            }

            data class Item(val id: String, val price: Int) {
                companion object {
                    fun empty(): Item = Item("", 0)
                }

                fun formatted(): String {
                    return id
                }
            }
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "kotlin")
        assertTrue(outline.contains("interface Repository"))
        assertTrue(outline.contains("suspend fun findById(id: String): Item?"))
        assertTrue(outline.contains("class Item"))
        assertTrue(outline.contains("companion object"))
        assertTrue(outline.contains("fun empty(): Item"))
        assertTrue(outline.contains("fun formatted(): String"))
    }

    @Test
    fun extractOutlineFastPythonPep484AndMultilineAsyncAndDocstringExclusion() {
        val src = """
            ""${'"'}
            Module docs:
            def fake_in_module_docstring(a: int) -> str:
                pass
            ""${'"'}

            class LedgerRepo:
                '''
                class FakeInClassDocstring:
                def fake_inner(self):
                '''

                def get_balance(self, acct: str) -> int:
                    return 0

            async def fetch_batch(
                ids: list[str],
                timeout: float = 1.0,
            ) -> dict[str, int]:
                return {}
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "python")
        assertTrue(outline.contains("class LedgerRepo"))
        assertTrue(outline.contains("def get_balance(self, acct: str) -> int"))
        assertTrue(outline.contains("async def fetch_batch("))
        assertTrue(outline.contains("-> dict[str, int]"))
        assertFalse(outline.contains("fake_in_module_docstring"))
        assertFalse(outline.contains("FakeInClassDocstring"))
        assertFalse(outline.contains("fake_inner"))
    }

    @Test
    fun extractOutlineFastTypeScriptInterfacesTypesFunctionsAndArrows() {
        val src = """
            export interface Account {
              id: string;
            }

            export type Currency = "USD" | "EUR";

            export class LedgerService {
              async load(id: string): Promise<Account> {
                return { id };
              }
            }

            export async function computeFee(amount: number): Promise<number> {
              return amount * 0.02;
            }

            export const calc = (a: number, b: number): number => {
              return a + b;
            };
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "typescript")
        assertTrue(outline.contains("interface Account"))
        assertTrue(outline.contains("type Currency"))
        assertTrue(outline.contains("class LedgerService"))
        assertTrue(outline.contains("async load(id: string)"))
        assertTrue(outline.contains("async function computeFee(amount: number)"))
        assertTrue(outline.contains("const calc = (a: number, b: number) =>"))
    }

    @Test
    fun extractOutlineFastGoStructsInterfacesAndReceiverMethods() {
        val src = """
            package store

            type Reader interface {
                Get(id string) (string, error)
            }

            type Store struct {
                items map[string]int
            }

            func NewStore() *Store {
                return &Store{}
            }

            func (s *Store) Put(k string, v int) error {
                return nil
            }
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "go")
        assertTrue(outline.contains("type Reader interface"))
        assertTrue(outline.contains("Get(id string)"))
        assertTrue(outline.contains("type Store struct"))
        assertTrue(outline.contains("func NewStore()"))
        assertTrue(outline.contains("func (s *Store) Put(k string, v int)"))
    }

    @Test
    fun extractOutlineFastRustStructsImplTraitsAndPubFn() {
        val src = """
            pub struct Config {
                pub port: u16,
            }

            pub trait Codec {
                fn encode(&self) -> String;
            }

            impl Codec for Config {
                fn encode(&self) -> String {
                    String::new()
                }
            }

            pub async fn load(path: &str) -> Result<Config, ()> {
                Ok(Config { port: 8080 })
            }
        """.trimIndent()

        val outline = PolyglotContextEngine.extractOutlineFast(src, "rust")
        assertTrue(outline.contains("struct Config"))
        assertTrue(outline.contains("trait Codec"))
        assertTrue(outline.contains("impl Codec for Config"))
        assertTrue(outline.contains("fn encode(&self)"))
        assertTrue(outline.contains("async fn load(path: &str)"))
    }

    @Test
    fun extractOutlineFastCppAndCSharpOutlines() {
        val cppSrc = """
            namespace engine {
            template <typename T> class Box {
            public:
                int* find(const char* key) {
                    return nullptr;
                }
            };
            }
        """.trimIndent()
        val cppOutline = PolyglotContextEngine.extractOutlineFast(cppSrc, "cpp")
        assertTrue(cppOutline.contains("namespace engine"))
        assertTrue(cppOutline.contains("class Box"))
        assertTrue(cppOutline.contains("int* find(const char* key)"))

        val csSrc = """
            namespace Billing {
                public record Invoice(string Id);
                public class Service {
                    public int Run(string id) {
                        return id.Length;
                    }
                }
            }
        """.trimIndent()
        val csOutline = PolyglotContextEngine.extractOutlineFast(csSrc, "csharp")
        assertTrue(csOutline.contains("namespace Billing"))
        assertTrue(csOutline.contains("record Invoice"))
        assertTrue(csOutline.contains("class Service"))
        assertTrue(csOutline.contains("int Run(string id)"))
    }

    @Test
    fun extractImportsFastAcrossLanguages() {
        val javaImports = PolyglotContextEngine.extractImportsFast(
            "package a;\nimport java.util.List;\nimport static java.lang.Math.max;\nclass A {}",
            "java",
        )
        assertTrue(javaImports.contains("import java.util.List;"))
        assertTrue(javaImports.contains("import static java.lang.Math.max;"))

        val pyImports = PolyglotContextEngine.extractImportsFast(
            "import os\nfrom typing import (\n    Dict,\n    List,\n)\n\ndef f(): pass",
            "python",
        )
        assertTrue(pyImports.contains("import os"))
        assertTrue(pyImports.contains("from typing import (\n    Dict,\n    List,\n)"))

        val goImports = PolyglotContextEngine.extractImportsFast(
            "package main\n\nimport (\n\t\"fmt\"\n\t\"strings\"\n)\nfunc main() {}",
            "go",
        )
        assertTrue(goImports.contains("\"fmt\""))
        assertTrue(goImports.contains("\"strings\""))
    }

    @Test
    fun extractNeighborOutlineCompatibleLanguagesAndJavaKotlinJvmPair() {
        val mainDoc = DocumentSnapshot(
            uri = "D:\\repo\\MainService.java",
            fileName = "MainService.java",
            text = "public class MainService {}",
            languageId = "java",
        )
        val neighbors = listOf(
            NeighborFileSnapshot(
                uri = "git:/ignored/Old.java",
                fileName = "Old.java",
                languageId = "java",
                text = "public class Old {}",
            ),
            NeighborFileSnapshot(
                uri = "file:///repo/script.py",
                fileName = "script.py",
                languageId = "python",
                text = "def skip_py(): pass",
            ),
            NeighborFileSnapshot(
                uri = "D:\\repo\\JvmHelper.kt",
                fileName = "JvmHelper.kt",
                languageId = "kotlin",
                text = "data class JvmDto(val id: String)\nfun formatId(id: String): String = id",
            ),
            NeighborFileSnapshot(
                uri = "D:\\repo\\OrderDto.java",
                fileName = "OrderDto.java",
                languageId = "java",
                text = "public record OrderDto(String id) {}",
            ),
        )

        val out = PolyglotContextEngine.extractNeighborOutline(mainDoc, neighbors)
        assertFalse(out.contains("Old"))
        assertFalse(out.contains("skip_py"))
        assertTrue(out.contains("// 相关文件: JvmHelper.kt: class JvmDto | fun formatId(id: String): String"))
        assertTrue(out.contains("// 相关文件: OrderDto.java: record OrderDto"))
    }

    @Test
    fun extractNeighborOutlineCapsAt3NeighborsAnd500Chars() {
        val mainDoc = DocumentSnapshot(
            uri = "file:///src/Main.java",
            fileName = "Main.java",
            text = "class Main {}",
            languageId = "java",
        )
        val neighbors = (1..5).map { idx ->
            val methods = (1..12).joinToString("\n") { m ->
                "    public String computeLongMethodName_${idx}_$m(String inputArg) { return inputArg; }"
            }
            NeighborFileSnapshot(
                uri = "file:///src/Neighbor$idx.java",
                fileName = "Neighbor$idx.java",
                languageId = "java",
                text = "public class Neighbor$idx {\n$methods\n}",
            )
        }

        val out = PolyglotContextEngine.extractNeighborOutline(mainDoc, neighbors)
        val lines = out.trimEnd().split('\n')
        assertTrue(lines.size <= 3, "Expected <= 3 neighbor lines, got ${lines.size}")
        assertTrue(out.length <= 500, "Expected <= 500 chars, got ${out.length}")
        assertFalse(out.contains("Neighbor4.java"))
        assertFalse(out.contains("Neighbor5.java"))
    }

    @Test
    fun findScopeChainJavaKotlinPythonTypeScriptRust() {
        val (javaDoc, javaCaret) = docWithCaret(
            "public class OrderSvc {\n    public int calc(int x) {\n        §\n    }\n}",
            "java",
            "OrderSvc.java",
        )
        assertEquals(
            listOf("public class OrderSvc", "public int calc(int x)"),
            PolyglotContextEngine.findScopeChain(javaDoc.text, "java", javaCaret),
        )

        val (pyDoc, pyCaret) = docWithCaret(
            "class Calc:\n    def add(self, a: int, b: int) -> int:\n        §\n",
            "python",
            "calc.py",
        )
        assertEquals(
            listOf("class Calc:", "def add(self, a: int, b: int) -> int:"),
            PolyglotContextEngine.findScopeChain(pyDoc.text, "python", pyCaret),
        )

        val (tsDoc, tsCaret) = docWithCaret(
            "export class Api {\n  async fetch(id: string) {\n    §\n  }\n}",
            "typescript",
            "api.ts",
        )
        assertEquals(
            listOf("export class Api", "async fetch(id: string)"),
            PolyglotContextEngine.findScopeChain(tsDoc.text, "typescript", tsCaret),
        )

        val (rustDoc, rustCaret) = docWithCaret(
            "impl Store {\n    pub fn get(&self, k: &str) {\n        §\n    }\n}",
            "rust",
            "store.rs",
        )
        assertEquals(
            listOf("impl Store", "pub fn get(&self, k: &str)"),
            PolyglotContextEngine.findScopeChain(rustDoc.text, "rust", rustCaret),
        )

        assertEquals(emptyList<String>(), PolyglotContextEngine.findScopeChain("int x = 0;", "java", 0))
    }

    @Test
    fun formatRecentEditsFiltersNearCaretAndExpiredAndCapsAt5() {
        val doc = DocumentSnapshot("file:///Svc.java", "Svc.java", "class Svc {}", "java")
        val now = 200_000L
        val edits = listOf(
            RecentEdit(doc.uri, 1, "expired_edit()", ts = now - 120_000L),
            RecentEdit(doc.uri, 19, "near_caret_minus_1()", ts = now - 1_000L),
            RecentEdit(doc.uri, 20, "same_line_caret()", ts = now - 1_000L),
            RecentEdit(doc.uri, 21, "near_caret_plus_1()", ts = now - 1_000L),
            RecentEdit(doc.uri, 3, "kept_1()", ts = now - 5_000L),
            RecentEdit(doc.uri, 4, "kept_2()", ts = now - 4_000L),
            RecentEdit(doc.uri, 5, "kept_3()", ts = now - 3_000L),
            RecentEdit(doc.uri, 6, "kept_4()", ts = now - 2_000L),
            RecentEdit(doc.uri, 7, "kept_5()", ts = now - 1_000L),
            RecentEdit(doc.uri, 8, "kept_6()", ts = now - 500L),
        )

        val formatted = PolyglotContextEngine.formatRecentEdits(doc, caretLine = 20, recentEdits = edits, nowMs = now)
        assertFalse(formatted.contains("expired_edit"))
        assertFalse(formatted.contains("near_caret"))
        assertFalse(formatted.contains("same_line_caret"))
        assertFalse(formatted.contains("kept_1")) // oldest dropped by 5-entry cap
        assertTrue(formatted.contains("kept_2"))
        assertTrue(formatted.contains("kept_6"))
    }

    @Test
    fun getPrecedingCommentIndentAcrossAnnotationsRustAttrsAndBlockComments() {
        val (pyDoc, pyCaret) = docWithCaret("def f():\n    # group records\n§\n", "python", "f.py")
        assertEquals("    ", PolyglotContextEngine.getPrecedingCommentIndent(pyDoc, pyCaret))

        val (javaDoc, javaCaret) = docWithCaret(
            "class S {\n    /**\n     * Save item.\n     */\n    @Override\n§\n}\n",
            "java",
            "S.java",
        )
        assertEquals("    ", PolyglotContextEngine.getPrecedingCommentIndent(javaDoc, javaCaret))

        val (rustDoc, rustCaret) = docWithCaret(
            "impl S {\n    /// Compute value\n    #[inline]\n§\n}\n",
            "rust",
            "s.rs",
        )
        assertEquals("    ", PolyglotContextEngine.getPrecedingCommentIndent(rustDoc, rustCaret))

        val (nonBlankDoc, nonBlankCaret) = docWithCaret("def f():\n    # c\n    x = §\n", "python", "nb.py")
        assertEquals("", PolyglotContextEngine.getPrecedingCommentIndent(nonBlankDoc, nonBlankCaret))
    }

    @Test
    fun isCommentBlockDetectsLineBlockCommentsAndAnnotations() {
        val (inlineDoc, inlineCaret) = docWithCaret("class A {\n    // 按创建时间倒序排序§\n}", "java", "A.java")
        assertTrue(PolyglotContextEngine.isCommentBlock(inlineDoc, inlineCaret))
        assertFalse(PolyglotContextEngine.isCommentBlock(inlineDoc, inlineCaret, ContextOptions(commentToCode = false)))
        assertFalse(PolyglotContextEngine.isCommentBlock(inlineDoc, inlineCaret, ContextOptions(multiLine = false)))

        val (annDoc, annCaret) = docWithCaret(
            "class A {\n    /** Javadoc */\n    @Override\n    §\n}",
            "java",
            "A.java",
        )
        assertTrue(PolyglotContextEngine.isCommentBlock(annDoc, annCaret))

        val (pyDoc, pyCaret) = docWithCaret("def f():\n    # compute sum\n    §\n", "python", "f.py")
        assertTrue(PolyglotContextEngine.isCommentBlock(pyDoc, pyCaret))
    }

    @Test
    fun isCommentBlockRejectsInsideJavaTextBlock() {
        val (tbDoc, tbCaret) = docWithCaret(
            """
            class ConfigTemplate {
                String yaml = ""${'"'}
                    # comment-looking line inside text block
                    // slash comment inside text block
                    §
                    ""${'"'};
            }
            """.trimIndent(),
            "java",
            "ConfigTemplate.java",
        )
        assertFalse(PolyglotContextEngine.isCommentBlock(tbDoc, tbCaret))
    }

    @Test
    fun findPrefixBoundarySnapsToEnclosingMethodHeaderAndAnnotations() {
        val headerNoise = (1..20).joinToString("\n") { i ->
            "    private int fillerMethod$i() { return $i; }"
        }
        val bodyLines = (1..8).joinToString("\n") { i ->
            "        total += $i;"
        }
        val src = buildString {
            append("public class LargeSvc {\n")
            append(headerNoise).append("\n\n")
            append("    /**\n")
            append("     * Compute total score.\n")
            append("     */\n")
            append("    @SuppressWarnings(\"all\")\n")
            append("    public int targetMethod(int seed) {\n")
            append("        int total = seed;\n")
            append(bodyLines).append('\n')
            append("        §\n")
            append("        return total;\n")
            append("    }\n")
            append("}\n")
        }
        val (doc, caret) = docWithCaret(src, "java", "LargeSvc.java")

        val boundary = PolyglotContextEngine.findPrefixBoundary(doc.text, caret, maxChars = 600, languageId = "java")
        val slice = doc.text.substring(boundary, caret)
        assertTrue(slice.startsWith("    /**"), "Expected boundary to include Javadoc & @Annotation header, got:\n$slice")
        assertTrue(slice.contains("public int targetMethod(int seed)"))
    }

    @Test
    fun buildFimRespectsDocstringAndMultilineWindowBounds() {
        val longSuffix = "x".repeat(350)
        val rawText = "def fn():\r\n    val = 1\r\n    §$longSuffix"
        val (doc, caret) = docWithCaret(rawText, "python", "fn.py")
        val payload = PolyglotContextEngine.buildFIM(doc, caret)

        assertFalse('\r' in payload.prompt)
        assertFalse('\r' in payload.suffix)
        assertEquals("    ", payload.linePrefix)
        assertEquals(200, payload.suffixHead.length)
        assertTrue(payload.suffix.length >= 350)
    }

    @Test
    fun documentSnapshotLineAndOffsetMapping() {
        val doc = DocumentSnapshot(
            uri = "file:///Crlf.java",
            fileName = "Crlf.java",
            text = "alpha\r\nbeta\rgamma\n",
            languageId = "java",
        )
        assertEquals("alpha\nbeta\ngamma\n", doc.normalizedText)
        assertEquals(4, doc.lineCount)
        assertEquals("beta", doc.lineAt(1))
        assertEquals("gamma", doc.lineAt(2))
        assertEquals("", doc.lineAt(99))

        val offset = doc.offsetAt(DocumentPosition(line = 2, character = 3))
        assertEquals(14, offset) // "alpha\n" (6) + "beta\n" (5) + 3 = 14
        assertEquals(DocumentPosition(line = 2, character = 3), doc.positionAt(offset))
    }

    @Test
    fun extractOutlineFastPreservesMultiParamJavaRecordAndInlineCsharpCppMethods() {
        val javaSrc = """
            package com.acme.checkout;

            public record CartSummary(Money subtotal, String tier) {}

            public class DiscountPolicy {
                public Money calculateDiscount(Money subtotal, String tier) {
                    return subtotal;
                }
            }
        """.trimIndent()
        val javaOutline = PolyglotContextEngine.extractOutlineFast(javaSrc, "java")
        assertTrue(javaOutline.contains("record CartSummary(Money subtotal, String tier)"), javaOutline)
        assertTrue(javaOutline.contains("Money calculateDiscount(Money subtotal, String tier)"), javaOutline)

        val csModels = """
            namespace Billing.Core
            {
                public class TaxRule
                {
                    public decimal ComputeTaxCents(decimal net) { return net * 0.13m; }
                }
            }
        """.trimIndent()
        val csOutline = PolyglotContextEngine.extractOutlineFast(csModels, "csharp")
        assertTrue(csOutline.contains("decimal ComputeTaxCents(decimal net)"), csOutline)

        val cppHeader = """
            namespace cache {
            class RingBuffer {
            public:
                int size() const { return n_; }
            };
            }
        """.trimIndent()
        val cppOutline = PolyglotContextEngine.extractOutlineFast(cppHeader, "cpp")
        assertTrue(cppOutline.contains("int size()"), cppOutline)
    }

    @Test
    fun scanCodeLineHandlesTrailingBackslashInQuotedStringsWithoutCrash() {
        val tsSrc = "function f() {}\nconst s = \"abc\\"
        assertEquals("function f()", PolyglotContextEngine.extractOutlineFast(tsSrc, "typescript"))

        val ktSrc = "fun f() {}\nval s = \"\\"
        assertEquals("fun f()", PolyglotContextEngine.extractOutlineFast(ktSrc, "kotlin"))

        val rsSrc = "fn f() {}\nlet c = '\\"
        assertEquals("fn f()", PolyglotContextEngine.extractOutlineFast(rsSrc, "rust"))
    }

    @Test
    fun shouldSkipHandlesEscapedQuotesCommentsAndRustLifetimes() {
        val (escOpenDoc, escOpenCaret) = docWithCaret("String s = \"hello \\\"§\";", "java", "Esc.java")
        assertTrue(PolyglotContextEngine.shouldSkip(escOpenDoc, escOpenCaret, ContextOptions(skipInString = true)))

        val (escClosedDoc, escClosedCaret) = docWithCaret("String s = \"hello \\\"\"; §", "java", "Esc.java")
        assertFalse(PolyglotContextEngine.shouldSkip(escClosedDoc, escClosedCaret, ContextOptions(skipInString = true)))

        val (cmtDoc, cmtCaret) = docWithCaret("// don't skip §", "java", "Cmt.java")
        assertFalse(PolyglotContextEngine.shouldSkip(cmtDoc, cmtCaret, ContextOptions(skipInString = true)))

        val (aposDoc, aposCaret) = docWithCaret("String s = \"it's\"; §", "java", "Apos.java")
        assertFalse(PolyglotContextEngine.shouldSkip(aposDoc, aposCaret, ContextOptions(skipInString = true)))

        val (rustDoc, rustCaret) = docWithCaret("fn foo<'a>(x: §", "rust", "life.rs")
        assertFalse(PolyglotContextEngine.shouldSkip(rustDoc, rustCaret, ContextOptions(skipInString = true)))
    }

    @Test
    fun extractImportsFastHandlesTsTypeImportsJavaNestedDollarAndExcludesSql() {
        val tsSrc = "import {\n  type Order,\n  Account,\n} from \"./models\";\nexport const x = 1;"
        val tsImports = PolyglotContextEngine.extractImportsFast(tsSrc, "typescript")
        assertTrue(tsImports.contains("type Order"), tsImports)
        assertTrue(tsImports.contains("from \"./models\""), tsImports)

        val javaSrc = "package p;\nimport com.acme.Outer\$Inner;\nclass C {}"
        val javaImports = PolyglotContextEngine.extractImportsFast(javaSrc, "java")
        assertTrue(javaImports.contains("Outer\$Inner"), javaImports)

        val sqlSrc = "select id\nfrom users\nwhere active = 1;"
        assertEquals("", PolyglotContextEngine.extractImportsFast(sqlSrc, "sql"))
    }

    @Test
    fun findScopeChainPythonIgnoresDocstringDefAndMultiLangCommaInheritance() {
        val (pyDoc, pyCaret) = docWithCaret(
            "def real_fn():\n    \"\"\"\n    def fake_in_doc():\n    \"\"\"\n    §\n",
            "python",
            "doc.py",
        )
        assertEquals(listOf("def real_fn():"), PolyglotContextEngine.findScopeChain(pyDoc.text, "python", pyCaret))

        val tsMulti = """
            export class Svc
              implements A,
              B {
              run(): void {}
            }
        """.trimIndent()
        val outline = PolyglotContextEngine.extractOutlineFast(tsMulti, "typescript")
        assertTrue(outline.contains("class Svc"), outline)
        assertTrue(outline.contains("run()"), outline)
    }

    @Test
    fun buildFimNeighborSummaryCacheHitMiddleEditInvalidationAndEmptyCaching() {
        val (doc, caret) = docWithCaret(
            """
            package com.acme.neighbor;

            public class MainCaller {
                public void call() {
                    §
                }
            }
            """.trimIndent(),
            "java",
            "MainCaller.java",
            "file:///workspace/cache/MainCaller.java",
        )

        val head = "package com.acme.neighbor;\n\npublic class NeighborCacheTarget {\n    // " + "h".repeat(120) + "\n"
        val tail = "    // " + "t".repeat(140) + "\n}\n"
        val middleAlpha = "    public String middleMethodAlpha(int count) { return \"a\"; }\n"
        val middleBravo = "    public String middleMethodBravo(int count) { return \"a\"; }\n"

        val initialText = head + middleAlpha + tail
        val editedText = head + middleBravo + tail
        assertEquals(initialText.length, editedText.length)
        assertEquals(initialText.take(128), editedText.take(128))
        assertEquals(initialText.takeLast(128), editedText.takeLast(128))

        val neighborV1 = NeighborFileSnapshot(
            uri = "file:///workspace/cache/NeighborCacheTarget.java",
            fileName = "NeighborCacheTarget.java",
            languageId = "java",
            text = initialText,
        )
        val neighborV1Copy = neighborV1.copy(text = String(initialText.toCharArray()))

        val first = PolyglotContextEngine.buildFIM(doc, caret, neighbors = listOf(neighborV1))
        val second = PolyglotContextEngine.buildFIM(doc, caret, neighbors = listOf(neighborV1Copy))
        assertEquals(first.prompt, second.prompt)
        assertTrue(first.prompt.contains("// 相关文件: NeighborCacheTarget.java:"), first.prompt)
        assertTrue(first.prompt.contains("String middleMethodAlpha(int count)"), first.prompt)

        val v1Key = PolyglotContextEngine.neighborCacheKey(neighborV1, "java")
        synchronized(PolyglotContextEngine.neighborSummaryCache) {
            assertTrue(PolyglotContextEngine.neighborSummaryCache.containsKey(v1Key))
        }

        val neighborV2 = neighborV1.copy(text = editedText)
        val afterEdit = PolyglotContextEngine.buildFIM(doc, caret, neighbors = listOf(neighborV2))
        assertTrue(afterEdit.prompt.contains("String middleMethodBravo(int count)"), afterEdit.prompt)
        assertFalse(afterEdit.prompt.contains("middleMethodAlpha"), afterEdit.prompt)

        // Empty summary must also be cached accurately without polluting neighbor output
        val emptyNeighbor = NeighborFileSnapshot(
            uri = "file:///workspace/cache/CommentsOnly.java",
            fileName = "CommentsOnly.java",
            languageId = "java",
            text = "// no declarations here\n// just comments\n",
        )
        val withEmpty1 = PolyglotContextEngine.buildFIM(doc, caret, neighbors = listOf(emptyNeighbor))
        val withEmpty2 = PolyglotContextEngine.buildFIM(doc, caret, neighbors = listOf(emptyNeighbor))
        assertEquals(withEmpty1.prompt, withEmpty2.prompt)
        assertFalse(withEmpty1.prompt.contains("CommentsOnly.java"))
        val emptyKey = PolyglotContextEngine.neighborCacheKey(emptyNeighbor, "java")
        synchronized(PolyglotContextEngine.neighborSummaryCache) {
            assertEquals("", PolyglotContextEngine.neighborSummaryCache[emptyKey])
        }

        // Verify LRU bound stays <= 64
        for (i in 0 until 72) {
            val extra = NeighborFileSnapshot(
                uri = "file:///workspace/cache/Lru$i.java",
                fileName = "Lru$i.java",
                languageId = "java",
                text = "public class Lru$i {}",
            )
            PolyglotContextEngine.extractSingleNeighborSummary(extra, "java")
        }
        synchronized(PolyglotContextEngine.neighborSummaryCache) {
            assertTrue(
                PolyglotContextEngine.neighborSummaryCache.size <= 64,
                "Expected neighborSummaryCache size <= 64, got ${PolyglotContextEngine.neighborSummaryCache.size}",
            )
        }
    }
}
