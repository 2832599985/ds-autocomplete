package com.dsautocomplete.unit

import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.CrossFileDiscoveryCore
import com.dsautocomplete.core.context.DiscoveredFileMeta
import com.dsautocomplete.core.context.IdeaCrossFileBridge
import com.dsautocomplete.core.context.IdeaDiscoveryEnv
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.settings.DsRuntimeService
import com.intellij.openapi.module.Module
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileListener
import com.intellij.openapi.vfs.VirtualFileSystem
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.lang.reflect.Proxy
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicInteger

class CrossFileDiscoveryTest {

    private class FakeVfEntry(
        val url: String,
        val path: String,
        val name: String,
        val languageId: String,
        val diskText: String = "",
        val diskLength: Long = diskText.length.toLong(),
        val modStamp: Long = 1L,
        val module: Module? = null,
        val isTest: Boolean = false,
        val isBinary: Boolean = false,
        val isBrokenLink: Boolean = false,
        val isExcludedOrGenerated: Boolean = false,
        val valid: Boolean = true,
    )

    private fun makeProjectProxy(
        name: String = "TestProject",
        locationHash: String = "proj-hash-1",
    ): Project {
        return Proxy.newProxyInstance(
            Project::class.java.classLoader,
            arrayOf(Project::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "equals" -> proxy === args?.getOrNull(0)
                "hashCode" -> System.identityHashCode(proxy)
                "toString" -> name
                "getName" -> name
                "getLocationHash" -> locationHash
                "getBasePath" -> "/workspace"
                "isDisposed" -> false
                else -> defaultReturn(method.returnType)
            }
        } as Project
    }

    private fun makeModuleProxy(name: String): Module {
        return Proxy.newProxyInstance(
            Module::class.java.classLoader,
            arrayOf(Module::class.java),
        ) { proxy, method, args ->
            when (method.name) {
                "equals" -> proxy === args?.getOrNull(0)
                "hashCode" -> System.identityHashCode(proxy)
                "toString" -> "Module($name)"
                "getName" -> name
                "isDisposed" -> false
                else -> defaultReturn(method.returnType)
            }
        } as Module
    }

    private class FakeVirtualFileSystem : VirtualFileSystem() {
        override fun getProtocol(): String = "file"
        override fun findFileByPath(path: String): VirtualFile? = null
        override fun refresh(asynchronous: Boolean) = Unit
        override fun refreshAndFindFileByPath(path: String): VirtualFile? = null
        override fun addVirtualFileListener(listener: VirtualFileListener) = Unit
        override fun removeVirtualFileListener(listener: VirtualFileListener) = Unit
        override fun isReadOnly(): Boolean = false
        override fun deleteFile(requestor: Any?, vFile: VirtualFile) = Unit
        override fun moveFile(requestor: Any?, vFile: VirtualFile, newParent: VirtualFile) = Unit
        override fun renameFile(requestor: Any?, vFile: VirtualFile, newName: String) = Unit
        override fun createChildFile(requestor: Any?, vDir: VirtualFile, fileName: String): VirtualFile =
            throw UnsupportedOperationException()
        override fun createChildDirectory(requestor: Any?, vDir: VirtualFile, dirName: String): VirtualFile =
            throw UnsupportedOperationException()
        override fun copyFile(requestor: Any?, virtualFile: VirtualFile, newParent: VirtualFile, copyName: String): VirtualFile =
            throw UnsupportedOperationException()
    }

    private class FakeVirtualFile(
        private val fs: VirtualFileSystem,
        private val entry: FakeVfEntry,
        private val parentDir: VirtualFile? = null,
        private val dir: Boolean = false,
    ) : VirtualFile() {
        override fun getName(): String = entry.name
        override fun getFileSystem(): VirtualFileSystem = fs
        override fun getPath(): String = entry.path
        override fun getUrl(): String = entry.url
        override fun isWritable(): Boolean = !dir
        override fun isDirectory(): Boolean = dir
        override fun isValid(): Boolean = entry.valid
        override fun getParent(): VirtualFile? = parentDir
        override fun getChildren(): Array<VirtualFile> = emptyArray()
        override fun getOutputStream(requestor: Any?, newModificationStamp: Long, newTimeStamp: Long): OutputStream =
            ByteArrayOutputStream()
        override fun contentsToByteArray(): ByteArray = entry.diskText.toByteArray(StandardCharsets.UTF_8)
        override fun getTimeStamp(): Long = entry.modStamp
        override fun getModificationStamp(): Long = entry.modStamp
        override fun getLength(): Long = entry.diskLength
        override fun refresh(asynchronous: Boolean, recursive: Boolean, postRunnable: Runnable?) = Unit
        override fun getInputStream(): InputStream = ByteArrayInputStream(contentsToByteArray())
    }

    private class FakeDiscoveryEnv(
        val entries: MutableList<FakeVfEntry> = mutableListOf(),
        val openUrls: MutableSet<String> = mutableSetOf(),
        val cachedDocs: MutableMap<String, IdeaDiscoveryEnv.CachedDocData> = mutableMapOf(),
        val moduleDeps: MutableMap<Module, Array<Module>> = mutableMapOf(),
        var dumbMode: Boolean = false,
        var throwIndexNotReadyOnNameLookup: Boolean = false,
        var throwPceOnIterate: Boolean = false,
        var structureModCount: Long = 1L,
        var rootModCount: Long = 1L,
    ) : IdeaDiscoveryEnv {
        private val fs = FakeVirtualFileSystem()
        val vfByUrl = HashMap<String, VirtualFile>()
        val entryByVf = HashMap<VirtualFile, FakeVfEntry>()
        val findFilesByNameCalls = AtomicInteger(0)
        val iterateCalls = AtomicInteger(0)
        val loadCalls = AtomicInteger(0)

        fun register(entry: FakeVfEntry, open: Boolean = false, dirtyText: String? = null, dirtyStamp: Long = 99L): VirtualFile {
            entries.add(entry)
            val dirPath = entry.path.substringBeforeLast('/', "")
            val parentDir = FakeVirtualFile(
                fs = fs,
                entry = FakeVfEntry(
                    url = "file://$dirPath",
                    path = dirPath,
                    name = dirPath.substringAfterLast('/'),
                    languageId = "",
                ),
                parentDir = null,
                dir = true,
            )
            val vf = FakeVirtualFile(fs = fs, entry = entry, parentDir = parentDir, dir = false)
            vfByUrl[entry.url] = vf
            entryByVf[vf] = entry
            if (open) openUrls.add(entry.url)
            if (dirtyText != null) {
                cachedDocs[entry.url] = IdeaDiscoveryEnv.CachedDocData(
                    text = dirtyText,
                    modStamp = dirtyStamp,
                    length = dirtyText.length.toLong(),
                )
            }
            return vf
        }

        override fun getOpenFiles(project: Project): Array<VirtualFile> =
            openUrls.mapNotNull { vfByUrl[it] }.toTypedArray()

        override fun getCachedDocumentText(vf: VirtualFile): IdeaDiscoveryEnv.CachedDocData? {
            val e = entryByVf[vf] ?: return null
            return cachedDocs[e.url]
        }

        override fun isBrokenLink(vf: VirtualFile): Boolean = entryByVf[vf]?.isBrokenLink == true

        override fun isFileBinary(vf: VirtualFile): Boolean = entryByVf[vf]?.isBinary == true

        override fun resolveLanguageId(vf: VirtualFile): String = entryByVf[vf]?.languageId.orEmpty()

        override fun isExcludedOrIgnoredOrGenerated(project: Project, vf: VirtualFile): Boolean =
            entryByVf[vf]?.isExcludedOrGenerated == true

        override fun isInTestSourceContent(project: Project, vf: VirtualFile): Boolean =
            entryByVf[vf]?.isTest == true

        override fun getModuleForFile(project: Project, vf: VirtualFile): Module? = entryByVf[vf]?.module

        override fun getModuleDependencies(module: Module): Array<Module> = moduleDeps[module] ?: emptyArray()

        override fun isDumb(project: Project): Boolean = dumbMode

        override fun findFilesByName(project: Project, fileName: String): Collection<VirtualFile> {
            findFilesByNameCalls.incrementAndGet()
            if (throwIndexNotReadyOnNameLookup) {
                throw IndexNotReadyException.create()
            }
            return entries.filter { it.name.equals(fileName, ignoreCase = true) }
                .mapNotNull { vfByUrl[it.url] }
        }

        override fun findFileByUrl(url: String): VirtualFile? = vfByUrl[url]

        override fun findRelativeFile(baseDir: VirtualFile, relativePath: String): VirtualFile? {
            val resolved = CrossFileDiscoveryCore.resolveRelativePath(baseDir.path, relativePath)
            val match = entries.firstOrNull { it.path.replace('\\', '/') == resolved } ?: return null
            return vfByUrl[match.url]
        }

        override fun iterateProjectContent(project: Project, visitor: (VirtualFile) -> Boolean) {
            iterateCalls.incrementAndGet()
            if (throwPceOnIterate) {
                throw ProcessCanceledException()
            }
            for (e in entries) {
                val vf = vfByUrl[e.url] ?: continue
                if (!visitor(vf)) break
            }
        }

        override fun getStructureModificationCount(): Long = structureModCount

        override fun getProjectRootModificationCount(project: Project): Long = rootModCount

        override fun loadFileText(vf: VirtualFile, maxBytes: Int): String? {
            loadCalls.incrementAndGet()
            return entryByVf[vf]?.diskText
        }
    }

    @Test
    fun unopenedCrossModuleJavaImportOutranksUnrelatedOpenTabsAndIntegratesIntoFim() {
        val currentText = """
            package com.acme.app;

            import com.acme.shared.OrderUtils;
            import static com.acme.shared.MoneyOps.round;

            public class CheckoutService {
                public void process() {
                    OrderUtils.
                }
            }
        """.trimIndent()
        val caret = currentText.indexOf("OrderUtils.") + "OrderUtils.".length

        val current = DiscoveredFileMeta(
            uri = "file:///repo/app/src/main/java/com/acme/app/CheckoutService.java",
            path = "/repo/app/src/main/java/com/acme/app/CheckoutService.java",
            name = "CheckoutService.java",
            languageId = "java",
            moduleName = "app",
        )
        val openTabs = (1..4).map { i ->
            DiscoveredFileMeta(
                uri = "file:///repo/app/src/main/java/com/acme/app/UnrelatedOpen$i.java",
                path = "/repo/app/src/main/java/com/acme/app/UnrelatedOpen$i.java",
                name = "UnrelatedOpen$i.java",
                languageId = "java",
                moduleName = "app",
                isOpenTab = true,
                inMemoryText = "public class UnrelatedOpen$i { public void noop$i() {} }",
            )
        }
        val unopenedOrderUtils = DiscoveredFileMeta(
            uri = "file:///repo/shared/src/main/java/com/acme/shared/OrderUtils.java",
            path = "/repo/shared/src/main/java/com/acme/shared/OrderUtils.java",
            name = "OrderUtils.java",
            languageId = "java",
            moduleName = "shared",
            isOpenTab = false,
            inMemoryText = null,
        )
        val unopenedMoneyOps = DiscoveredFileMeta(
            uri = "file:///repo/shared/src/main/java/com/acme/shared/MoneyOps.java",
            path = "/repo/shared/src/main/java/com/acme/shared/MoneyOps.java",
            name = "MoneyOps.java",
            languageId = "java",
            moduleName = "shared",
            isOpenTab = false,
            inMemoryText = null,
        )

        val ranked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = current,
            caretOffset = caret,
            currentText = currentText,
            candidates = openTabs + unopenedOrderUtils + unopenedMoneyOps,
            sameOrDependentModules = setOf("app", "shared"),
        )

        assertEquals("OrderUtils.java", ranked[0].meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT_CARET, ranked[0].score)
        assertEquals("MoneyOps.java", ranked[1].meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT, ranked[1].score)
        assertTrue(ranked[2].score == CrossFileDiscoveryCore.SCORE_OPEN_TAB)

        val snapshots = listOf(
            NeighborFileSnapshot(
                uri = unopenedOrderUtils.uri,
                fileName = "OrderUtils.java",
                languageId = "java",
                text = "public class OrderUtils { public static long calcSubtotal(int qty) { return qty * 100L; } }",
            ),
            NeighborFileSnapshot(
                uri = unopenedMoneyOps.uri,
                fileName = "MoneyOps.java",
                languageId = "java",
                text = "public class MoneyOps { public static long round(double v) { return Math.round(v); } }",
            ),
        ) + openTabs.map {
            NeighborFileSnapshot(uri = it.uri, fileName = it.name, languageId = "java", text = it.inMemoryText!!)
        }

        val fim = PolyglotContextEngine.buildFIM(
            doc = DocumentSnapshot(current.uri, current.name, currentText, "java"),
            caretOffset = caret,
            opts = ContextOptions(),
            neighbors = snapshots,
        )
        assertTrue(fim.prompt.contains("// 相关文件: OrderUtils.java:"), fim.prompt)
        assertTrue(fim.prompt.contains("// 相关文件: MoneyOps.java:"), fim.prompt)
    }

    @Test
    fun polyglotImportAndCaretResolutionAcrossKotlinTsPythonGoRustCppAndCsharp() {
        // 1. Kotlin (including alias matching caret)
        val ktSrc = """
            package com.acme.app
            import com.acme.core.PriceHelper as PH
            fun run() {
                PH.
            }
        """.trimIndent()
        val ktRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///app/Main.kt", "/app/Main.kt", "Main.kt", "kotlin"),
            caretOffset = ktSrc.indexOf("PH.") + 3,
            currentText = ktSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///app/Tab.kt", "/app/Tab.kt", "Tab.kt", "kotlin", isOpenTab = true),
                DiscoveredFileMeta("file:///core/com/acme/core/PriceHelper.kt", "/core/com/acme/core/PriceHelper.kt", "PriceHelper.kt", "kotlin"),
            ),
        )
        assertEquals("PriceHelper.kt", ktRanked.first().meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT_CARET, ktRanked.first().score)

        // 2. TypeScript relative + caret receiver
        val tsSrc = """
            import { computeFee } from "../pricing/pricingEngine";
            export function checkout() {
                return pricingEngine.
            }
        """.trimIndent()
        val tsRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///repo/src/orders/checkout.ts", "/repo/src/orders/checkout.ts", "checkout.ts", "typescript"),
            caretOffset = tsSrc.indexOf("pricingEngine.") + "pricingEngine.".length,
            currentText = tsSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///repo/src/orders/open.tsx", "/repo/src/orders/open.tsx", "open.tsx", "typescriptreact", isOpenTab = true),
                DiscoveredFileMeta("file:///repo/src/pricing/pricingEngine.ts", "/repo/src/pricing/pricingEngine.ts", "pricingEngine.ts", "typescript"),
            ),
        )
        assertEquals("pricingEngine.ts", tsRanked.first().meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT_CARET, tsRanked.first().score)

        // 3. Python unimported caret identifier matching snake_case module
        val pySrc = """
            def handle():
                ledger_repo.
        """.trimIndent()
        val pyRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///srv/handler.py", "/srv/handler.py", "handler.py", "python"),
            caretOffset = pySrc.indexOf("ledger_repo.") + "ledger_repo.".length,
            currentText = pySrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///srv/views.py", "/srv/views.py", "views.py", "python", isOpenTab = true),
                DiscoveredFileMeta("file:///srv/db/ledger_repo.py", "/srv/db/ledger_repo.py", "ledger_repo.py", "python"),
            ),
        )
        assertEquals("ledger_repo.py", pyRanked.first().meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_CARET_IDENT, pyRanked.first().score)

        // 4. Go package import (excluding *_test.go)
        val goSrc = """
            package main
            import (
                "github.com/acme/shop/internal/billing"
            )
            func main() {
                billing.
            }
        """.trimIndent()
        val goRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///repo/cmd/app/main.go", "/repo/cmd/app/main.go", "main.go", "go"),
            caretOffset = goSrc.indexOf("billing.") + "billing.".length,
            currentText = goSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///repo/internal/billing/invoice.go", "/repo/internal/billing/invoice.go", "invoice.go", "go"),
                DiscoveredFileMeta("file:///repo/internal/billing/invoice_test.go", "/repo/internal/billing/invoice_test.go", "invoice_test.go", "go"),
                DiscoveredFileMeta("file:///repo/cmd/app/other.go", "/repo/cmd/app/other.go", "other.go", "go", isOpenTab = true),
            ),
        )
        assertEquals(listOf("invoice.go", "other.go"), goRanked.map { it.meta.name })

        // 5. Rust mod + crate::use
        val rsSrc = """
            use crate::billing::order_service::Order;
            fn run() {
                let o: Order = 
            }
        """.trimIndent()
        val rsRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///crate/src/main.rs", "/crate/src/main.rs", "main.rs", "rust"),
            caretOffset = rsSrc.length,
            currentText = rsSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///crate/src/other.rs", "/crate/src/other.rs", "other.rs", "rust", isOpenTab = true),
                DiscoveredFileMeta("file:///crate/src/billing/order_service.rs", "/crate/src/billing/order_service.rs", "order_service.rs", "rust"),
            ),
        )
        assertEquals("order_service.rs", rsRanked.first().meta.name)

        // 6. C++ including .hpp & .h (c <-> cpp compatibility)
        val cppSrc = """
            #include "pricing/engine.hpp"
            #include <core/ring.h>
            void run() { engine. }
        """.trimIndent()
        val cppRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///cpp/src/app.cpp", "/cpp/src/app.cpp", "app.cpp", "cpp"),
            caretOffset = cppSrc.indexOf("engine.") + "engine.".length,
            currentText = cppSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///cpp/src/misc.cpp", "/cpp/src/misc.cpp", "misc.cpp", "cpp", isOpenTab = true),
                DiscoveredFileMeta("file:///cpp/src/pricing/engine.hpp", "/cpp/src/pricing/engine.hpp", "engine.hpp", "cpp"),
                DiscoveredFileMeta("file:///cpp/include/core/ring.h", "/cpp/include/core/ring.h", "ring.h", "c"),
            ),
        )
        assertEquals("engine.hpp", cppRanked[0].meta.name)
        assertEquals("ring.h", cppRanked[1].meta.name)

        // 7. C# using static
        val csSrc = """
            using static Acme.Billing.MoneyOps;
            class App { void Run() { MoneyOps. } }
        """.trimIndent()
        val csRanked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///cs/App.cs", "/cs/App.cs", "App.cs", "csharp"),
            caretOffset = csSrc.indexOf("MoneyOps.") + "MoneyOps.".length,
            currentText = csSrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///cs/Other.cs", "/cs/Other.cs", "Other.cs", "csharp", isOpenTab = true),
                DiscoveredFileMeta("file:///cs/Acme/Billing/MoneyOps.cs", "/cs/Acme/Billing/MoneyOps.cs", "MoneyOps.cs", "csharp"),
            ),
        )
        assertEquals("MoneyOps.cs", csRanked.first().meta.name)
    }

    @Test
    fun filtersSecretsMinifiedExcludedDirsOversizedBinaryAndNonTestToTestNoise() {
        val current = DiscoveredFileMeta("file:///repo/src/main.ts", "/repo/src/main.ts", "main.ts", "typescript")
        val rawCandidates = listOf(
            DiscoveredFileMeta("file:///repo/.env", "/repo/.env", ".env", "typescript"),
            DiscoveredFileMeta("file:///repo/.env.local", "/repo/.env.local", ".env.local", "typescript"),
            DiscoveredFileMeta("file:///repo/cert.pem", "/repo/cert.pem", "cert.pem", "typescript"),
            DiscoveredFileMeta("file:///repo/private.key", "/repo/private.key", "private.key", "typescript"),
            DiscoveredFileMeta("file:///repo/store.p12", "/repo/store.p12", "store.p12", "typescript"),
            DiscoveredFileMeta("file:///repo/store.pfx", "/repo/store.pfx", "store.pfx", "typescript"),
            DiscoveredFileMeta("file:///repo/trust.jks", "/repo/trust.jks", "trust.jks", "typescript"),
            DiscoveredFileMeta("file:///repo/id_rsa", "/repo/id_rsa", "id_rsa", "typescript"),
            DiscoveredFileMeta("file:///repo/.npmrc", "/repo/.npmrc", ".npmrc", "typescript"),
            DiscoveredFileMeta("file:///repo/.pypirc", "/repo/.pypirc", ".pypirc", "typescript"),
            DiscoveredFileMeta("file:///repo/.netrc", "/repo/.netrc", ".netrc", "typescript"),
            DiscoveredFileMeta("file:///repo/node_modules/pkg/index.ts", "/repo/node_modules/pkg/index.ts", "index.ts", "typescript"),
            DiscoveredFileMeta("file:///repo/dist/out.js", "/repo/dist/out.js", "out.js", "javascript"),
            DiscoveredFileMeta("file:///repo/build/gen.ts", "/repo/build/gen.ts", "gen.ts", "typescript"),
            DiscoveredFileMeta("file:///repo/.git/hooks/pre.js", "/repo/.git/hooks/pre.js", "pre.js", "javascript"),
            DiscoveredFileMeta("file:///repo/src/app.min.js", "/repo/src/app.min.js", "app.min.js", "javascript"),
            DiscoveredFileMeta("file:///repo/src/app.bundle.js", "/repo/src/app.bundle.js", "app.bundle.js", "javascript"),
            DiscoveredFileMeta("file:///repo/src/app.js.map", "/repo/src/app.js.map", "app.js.map", "javascript"),
            DiscoveredFileMeta("jar:///repo/lib.jar!/Foo.ts", "/repo/lib.jar!/Foo.ts", "Foo.ts", "typescript"),
            DiscoveredFileMeta("file:///repo/src/huge.ts", "/repo/src/huge.ts", "huge.ts", "typescript", length = 200_001L),
            DiscoveredFileMeta("file:///repo/src/main.spec.ts", "/repo/src/main.spec.ts", "main.spec.ts", "typescript", isOpenTab = true),
            DiscoveredFileMeta("file:///repo/tests/helper.test.ts", "/repo/tests/helper.test.ts", "helper.test.ts", "typescript", isTestSource = true),
            DiscoveredFileMeta("file:///repo/src/validHelper.ts", "/repo/src/validHelper.ts", "validHelper.ts", "typescript"),
        )

        val ranked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = current,
            caretOffset = 10,
            currentText = "const a = 1;",
            candidates = rawCandidates,
        )
        assertEquals(listOf("validHelper.ts"), ranked.map { it.meta.name })
    }

    @Test
    fun bridgeRecoversClosedRecentEditPreservesAuthoritativeDirtyOpenBufferAndCachesZeroDiskReads() {
        val runtime = DsRuntimeService()
        val project = makeProjectProxy()
        val appMod = makeModuleProxy("app")
        val sharedMod = makeModuleProxy("shared")
        val env = FakeDiscoveryEnv()
        env.moduleDeps[appMod] = arrayOf(sharedMod)

        val curText = """
            package com.acme.app;
            import com.acme.shared.OrderUtils;
            public class AppMain {
                void run() { OrderUtils. }
            }
        """.trimIndent()
        val curVf = env.register(
            FakeVfEntry(
                url = "file:///repo/app/src/AppMain.java",
                path = "/repo/app/src/AppMain.java",
                name = "AppMain.java",
                languageId = "java",
                diskText = curText,
                module = appMod,
            ),
            open = true,
            dirtyText = curText,
        )

        // Open dirty buffer that is ALSO imported: live Document text MUST win over disk & skip disk I/O.
        val dirtyOrderUtilsText = "public class OrderUtils { public static int dirtyLiveMethod() { return 42; } }"
        env.register(
            FakeVfEntry(
                url = "file:///repo/shared/src/com/acme/shared/OrderUtils.java",
                path = "/repo/shared/src/com/acme/shared/OrderUtils.java",
                name = "OrderUtils.java",
                languageId = "java",
                diskText = "public class OrderUtils { public static int staleDiskMethod() { return 0; } }",
                modStamp = 1L,
                module = sharedMod,
            ),
            open = true,
            dirtyText = dirtyOrderUtilsText,
            dirtyStamp = 77L,
        )

        // Closed recently-edited file (not open tab)
        val closedRecentUrl = "file:///repo/shared/src/com/acme/shared/RecentClosed.java"
        env.register(
            FakeVfEntry(
                url = closedRecentUrl,
                path = "/repo/shared/src/com/acme/shared/RecentClosed.java",
                name = "RecentClosed.java",
                languageId = "java",
                diskText = "public class RecentClosed { public void audit() {} }",
                modStamp = 5L,
                module = sharedMod,
            ),
            open = false,
        )
        runtime.recentEdits.recordEdit(closedRecentUrl, line = 1, newText = "public void audit() {}")

        // Unrelated open tab (score 45 < 60 recent-edit)
        env.register(
            FakeVfEntry(
                url = "file:///repo/app/src/UnrelatedTab.java",
                path = "/repo/app/src/UnrelatedTab.java",
                name = "UnrelatedTab.java",
                languageId = "java",
                diskText = "public class UnrelatedTab {}",
                module = appMod,
            ),
            open = true,
            dirtyText = "public class UnrelatedTab {}",
        )

        // Unopened broken link, excluded, binary, NUL-byte disguised as text
        env.register(
            FakeVfEntry(
                url = "file:///repo/shared/Broken.java",
                path = "/repo/shared/Broken.java",
                name = "Broken.java",
                languageId = "java",
                diskText = "class Broken {}",
                isBrokenLink = true,
            ),
        )
        env.register(
            FakeVfEntry(
                url = "file:///repo/shared/Generated.java",
                path = "/repo/shared/Generated.java",
                name = "Generated.java",
                languageId = "java",
                diskText = "class Generated {}",
                isExcludedOrGenerated = true,
            ),
        )
        env.register(
            FakeVfEntry(
                url = "file:///repo/shared/NulPayload.java",
                path = "/repo/shared/NulPayload.java",
                name = "NulPayload.java",
                languageId = "java",
                diskText = "class NulPayload {\u0000}",
                module = sharedMod,
            ),
        )

        val phaseA = IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///repo/app/src/AppMain.java",
            currentFileName = "AppMain.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = curText.indexOf("OrderUtils.") + "OrderUtils.".length,
            runtime = runtime,
            env = env,
            nowMs = 10_000L,
        )

        // Phase A must do zero disk loads!
        assertEquals(0, env.loadCalls.get())
        assertEquals("OrderUtils.java", phaseA.handles[0].candidate.meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT_CARET, phaseA.handles[0].candidate.score)
        assertEquals("RecentClosed.java", phaseA.handles[1].candidate.meta.name)
        assertEquals(CrossFileDiscoveryCore.SCORE_RECENT_EDIT, phaseA.handles[1].candidate.score)

        val snapshots1 = IdeaCrossFileBridge.loadPhaseB(
            phaseA = phaseA,
            runtime = runtime,
            fileTextLoader = { vf, max -> env.loadFileText(vf, max) },
        )
        val orderUtilsSnap = snapshots1.first { it.fileName == "OrderUtils.java" }
        assertTrue(orderUtilsSnap.text.contains("dirtyLiveMethod"), "Open dirty buffer must override disk")
        assertFalse(orderUtilsSnap.text.contains("staleDiskMethod"))
        assertTrue(snapshots1.any { it.fileName == "RecentClosed.java" })
        assertFalse(snapshots1.any { it.fileName in setOf("Broken.java", "Generated.java", "NulPayload.java") })

        val loadsAfterFirst = env.loadCalls.get()
        // OrderUtils (dirty open) & UnrelatedTab (open) didn't read disk; RecentClosed + NulPayload did.
        assertEquals(2, loadsAfterFirst)

        // Repeat Phase B with same (uri, modStamp, length) -> cache hit, 0 additional disk reads!
        // Note: NulPayload was rejected and NOT cached, so let's also verify RecentClosed hits cache with 0 disk read
        // by filtering NulPayload out or checking loadCalls doesn't increment for RecentClosed.
        val phaseAOnlyRecent = phaseA.copy(
            handles = phaseA.handles.filter { it.candidate.meta.name == "RecentClosed.java" },
        )
        val cachedAgain = IdeaCrossFileBridge.loadPhaseB(
            phaseA = phaseAOnlyRecent,
            runtime = runtime,
            fileTextLoader = { vf, max -> env.loadFileText(vf, max) },
        )
        assertEquals(1, cachedAgain.size)
        assertEquals(loadsAfterFirst, env.loadCalls.get(), "Cached unopened file must require 0 disk reads")
        runtime.dispose()
    }

    @Test
    fun dumbModeIndexNotReadyAndPcePropagation() {
        val runtime = DsRuntimeService()
        val project = makeProjectProxy()
        val env = FakeDiscoveryEnv(dumbMode = true)

        val curText = "import { calc } from \"./helper\";\ncalc("
        val curVf = env.register(
            FakeVfEntry(
                url = "file:///ws/src/main.ts",
                path = "/ws/src/main.ts",
                name = "main.ts",
                languageId = "typescript",
                diskText = curText,
            ),
            open = true,
            dirtyText = curText,
        )
        env.register(
            FakeVfEntry(
                url = "file:///ws/src/helper.ts",
                path = "/ws/src/helper.ts",
                name = "helper.ts",
                languageId = "typescript",
                diskText = "export function calc(x: number): number { return x * 2; }",
            ),
        )

        val phaseA = IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///ws/src/main.ts",
            currentFileName = "main.ts",
            currentLanguageId = "typescript",
            currentText = curText,
            caretOffset = curText.length,
            runtime = runtime,
            env = env,
        )
        assertEquals(0, env.findFilesByNameCalls.get(), "FilenameIndex must be skipped in dumb mode")
        assertEquals(listOf("helper.ts"), phaseA.handles.map { it.candidate.meta.name })

        // IndexNotReadyException during FilenameIndex lookup degrades safely without throwing
        env.dumbMode = false
        env.throwIndexNotReadyOnNameLookup = true
        env.structureModCount = 2L
        val phaseARecovered = IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///ws/src/main.ts",
            currentFileName = "main.ts",
            currentLanguageId = "typescript",
            currentText = curText,
            caretOffset = curText.length,
            runtime = runtime,
            env = env,
        )
        assertEquals(listOf("helper.ts"), phaseARecovered.handles.map { it.candidate.meta.name })

        // ProcessCanceledException must ALWAYS propagate
        env.throwIndexNotReadyOnNameLookup = false
        env.throwPceOnIterate = true
        env.structureModCount = 3L
        assertThrows(ProcessCanceledException::class.java) {
            IdeaCrossFileBridge.discoverPhaseAWithEnv(
                project = project,
                currentFile = curVf,
                currentUri = "file:///ws/src/main.ts",
                currentFileName = "main.ts",
                currentLanguageId = "typescript",
                currentText = curText,
                caretOffset = curText.length,
                runtime = runtime,
                env = env,
            )
        }
        runtime.dispose()
    }

    @Test
    fun enforcesPhaseBTimeBudgetFileCapLru32EvictionProjectScanCacheAndCancellation() {
        val runtime = DsRuntimeService()
        val project = makeProjectProxy()
        val env = FakeDiscoveryEnv()

        val curText = "package p;\nclass Main { void f() {} }"
        val curVf = env.register(
            FakeVfEntry(
                url = "file:///repo/Main.java",
                path = "/repo/Main.java",
                name = "Main.java",
                languageId = "java",
                diskText = curText,
            ),
            open = true,
            dirtyText = curText,
        )
        for (i in 1..10) {
            env.register(
                FakeVfEntry(
                    url = "file:///repo/Helper$i.java",
                    path = "/repo/Helper$i.java",
                    name = "Helper$i.java",
                    languageId = "java",
                    diskText = "public class Helper$i { public void m$i() {} }",
                    modStamp = i.toLong(),
                ),
            )
        }

        val phaseA = IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///repo/Main.java",
            currentFileName = "Main.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = 15,
            runtime = runtime,
            env = env,
            nowMs = 1_000L,
        )
        // Phase A caps at 6 candidates
        assertEquals(6, phaseA.handles.size)
        assertEquals(1, env.iterateCalls.get())

        // Project scan cache hit within 8,000 ms TTL -> 0 new iterateProjectContent calls
        IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///repo/Main.java",
            currentFileName = "Main.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = 15,
            runtime = runtime,
            env = env,
            nowMs = 5_000L,
        )
        assertEquals(1, env.iterateCalls.get())

        // TTL expiry (8,000 ms) invalidates scan cache
        IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///repo/Main.java",
            currentFileName = "Main.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = 15,
            runtime = runtime,
            env = env,
            nowMs = 9_001L,
        )
        assertEquals(2, env.iterateCalls.get())

        // Cancellation immediately aborts Phase B with 0 reads
        val loadsBeforeCancel = env.loadCalls.get()
        val cancelledResult = IdeaCrossFileBridge.loadPhaseB(
            phaseA = phaseA,
            runtime = runtime,
            isCancelled = { true },
            fileTextLoader = { vf, max -> env.loadFileText(vf, max) },
        )
        assertTrue(cancelledResult.isEmpty())
        assertEquals(loadsBeforeCancel, env.loadCalls.get())

        // 30 ms budget cap stops reading uncached files once budget expires
        var clock = 1_000_000L
        val timedResult = IdeaCrossFileBridge.loadPhaseB(
            phaseA = phaseA,
            runtime = runtime,
            budgetMs = 30L,
            clockNanos = { clock },
            fileTextLoader = { vf, max ->
                clock += 16_000_000L // +16 ms per file -> stops after 2 files (at 32 ms >= 30 ms)
                env.loadFileText(vf, max)
            },
        )
        assertEquals(2, timedResult.size)

        // LRU 32-entry cache check: populate 33 entries -> entry 1 evicted, entry 33 retained
        runtime.clearNeighborDocCache()
        for (i in 1..33) {
            runtime.putCachedNeighborSnapshot(
                snapshot = NeighborFileSnapshot("file:///lru/F$i.java", "F$i.java", "java", "class F$i {}"),
                modStamp = 1L,
                length = 12L,
            )
        }
        assertEquals(null, runtime.getCachedNeighborSnapshot("file:///lru/F1.java", 1L, 12L))
        assertTrue(runtime.getCachedNeighborSnapshot("file:///lru/F33.java", 1L, 12L) != null)
        runtime.dispose()
    }

    @Test
    fun projectScanCapsAt2500VisitedAnd300MatchedEntries() {
        val runtime = DsRuntimeService()
        val project = makeProjectProxy(locationHash = "scan-cap-proj")
        val env = FakeDiscoveryEnv()

        val curText = "package p;\nclass Entry {}"
        val curVf = env.register(
            FakeVfEntry(
                url = "file:///big/Entry.java",
                path = "/big/Entry.java",
                name = "Entry.java",
                languageId = "java",
                diskText = curText,
            ),
            open = true,
            dirtyText = curText,
        )
        // Register 400 compatible Java files; scan must stop at 300 matched.
        for (i in 1..400) {
            env.register(
                FakeVfEntry(
                    url = "file:///big/Comp$i.java",
                    path = "/big/Comp$i.java",
                    name = "Comp$i.java",
                    languageId = "java",
                    diskText = "class Comp$i {}",
                ),
            )
        }
        IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = project,
            currentFile = curVf,
            currentUri = "file:///big/Entry.java",
            currentFileName = "Entry.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = 12,
            runtime = runtime,
            env = env,
            nowMs = 1_000L,
        )
        val cached300 = runtime.getCachedProjectScan(
            projectKey = "scan-cap-proj|jvm",
            structureModCount = env.structureModCount,
            rootModCount = env.rootModCount,
            nowMs = 1_500L,
        )
        assertEquals(300, cached300?.size)

        // Register 2,800 incompatible files before compatible ones; visited cap (2,500) stops scan early.
        val runtime2 = DsRuntimeService()
        val env2 = FakeDiscoveryEnv()
        val curVf2 = env2.register(
            FakeVfEntry(
                url = "file:///huge/Entry.java",
                path = "/huge/Entry.java",
                name = "Entry.java",
                languageId = "java",
                diskText = curText,
            ),
            open = true,
            dirtyText = curText,
        )
        for (i in 1..2_700) {
            env2.register(
                FakeVfEntry(
                    url = "file:///huge/Note$i.md",
                    path = "/huge/Note$i.md",
                    name = "Note$i.md",
                    languageId = "markdown",
                    diskText = "# note",
                ),
            )
        }
        env2.register(
            FakeVfEntry(
                url = "file:///huge/LateClass.java",
                path = "/huge/LateClass.java",
                name = "LateClass.java",
                languageId = "java",
                diskText = "class LateClass {}",
            ),
        )
        IdeaCrossFileBridge.discoverPhaseAWithEnv(
            project = makeProjectProxy(locationHash = "scan-visited-proj"),
            currentFile = curVf2,
            currentUri = "file:///huge/Entry.java",
            currentFileName = "Entry.java",
            currentLanguageId = "java",
            currentText = curText,
            caretOffset = 12,
            runtime = runtime2,
            env = env2,
            nowMs = 1_000L,
        )
        val cachedVisited = runtime2.getCachedProjectScan(
            projectKey = "scan-visited-proj|jvm",
            structureModCount = env2.structureModCount,
            rootModCount = env2.rootModCount,
            nowMs = 1_500L,
        )
        assertFalse(cachedVisited?.any { it.name == "LateClass.java" } == true)
        assertEquals(1, cachedVisited?.size)

        runtime.dispose()
        runtime2.dispose()
    }

    @Test
    fun pythonMultilineFromImportPreservesSymbolsAfterCommentLines() {
        val pySrc = """
            from . import ( # opening comment
                # comment line inside multiline import
                utils, # inline comment
                helpers as h,
            )

            def run():
                utils.
        """.trimIndent()

        val targets = CrossFileDiscoveryCore.parseImportTargets(pySrc, "python")
        assertEquals(1, targets.size)
        val t = targets.first()
        assertTrue(t.isRelative)
        assertTrue("utils.py" in t.fileNames, "Expected utils.py in ${t.fileNames}")
        assertTrue("helpers.py" in t.fileNames, "Expected helpers.py in ${t.fileNames}")
        assertTrue("./utils.py" in t.relativePaths, "Expected ./utils.py in ${t.relativePaths}")
        assertTrue("utils" in t.symbolHints, "Expected utils in ${t.symbolHints}")
        assertTrue("helpers" in t.symbolHints, "Expected helpers in ${t.symbolHints}")
        assertTrue("h" in t.symbolHints, "Expected h in ${t.symbolHints}")

        val ranked = CrossFileDiscoveryCore.rankCandidates(
            currentFile = DiscoveredFileMeta("file:///pkg/main.py", "/pkg/main.py", "main.py", "python"),
            caretOffset = pySrc.indexOf("utils.") + "utils.".length,
            currentText = pySrc,
            candidates = listOf(
                DiscoveredFileMeta("file:///pkg/open_other.py", "/pkg/open_other.py", "open_other.py", "python", isOpenTab = true),
                DiscoveredFileMeta("file:///pkg/utils.py", "/pkg/utils.py", "utils.py", "python"),
                DiscoveredFileMeta("file:///pkg/helpers.py", "/pkg/helpers.py", "helpers.py", "python"),
            ),
        )
        assertEquals(listOf("utils.py", "helpers.py", "open_other.py"), ranked.map { it.meta.name })
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT_CARET, ranked[0].score)
        assertEquals(CrossFileDiscoveryCore.SCORE_IMPORT, ranked[1].score)
    }

    companion object {
        private fun defaultReturn(returnType: Class<*>): Any? = when (returnType) {
            Boolean::class.javaPrimitiveType -> false
            Int::class.javaPrimitiveType -> 0
            Long::class.javaPrimitiveType -> 0L
            Double::class.javaPrimitiveType -> 0.0
            Float::class.javaPrimitiveType -> 0f
            else -> null
        }
    }
}
