package com.dsautocomplete.live

import com.dsautocomplete.completion.SpeculativePrefetchPlanner
import com.dsautocomplete.core.cache.FastCacheHit
import com.dsautocomplete.core.cache.InFlightCompletionCoalescer
import com.dsautocomplete.core.cache.PrefixSlidingCache
import com.dsautocomplete.core.context.CompletionScopePlanner
import com.dsautocomplete.core.context.ContextOptions
import com.dsautocomplete.core.context.FimPromptPayload
import com.dsautocomplete.core.context.PolyglotContextEngine
import com.dsautocomplete.core.lexer.BraceReconciler
import com.dsautocomplete.core.lexer.CodeLexer
import com.dsautocomplete.core.model.CompletionGranularity
import com.dsautocomplete.core.model.CompletionLengthMode
import com.dsautocomplete.core.model.CompletionScopePlan
import com.dsautocomplete.core.model.DocumentSnapshot
import com.dsautocomplete.core.model.DsConstants
import com.dsautocomplete.core.model.NeighborFileSnapshot
import com.dsautocomplete.core.model.PostProcessOptions
import com.dsautocomplete.core.model.RecentEdit
import com.dsautocomplete.core.model.ThinkingLevel
import com.dsautocomplete.core.postprocess.PostProcessor
import com.dsautocomplete.core.telemetry.DsTelemetry
import com.dsautocomplete.core.transport.DeepSeekTransport
import com.dsautocomplete.core.transport.RequestChannel
import com.dsautocomplete.core.transport.TransportConfig
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions
import org.junit.jupiter.api.Tag
import org.junit.jupiter.api.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.tools.Diagnostic
import javax.tools.DiagnosticCollector
import javax.tools.JavaFileObject
import javax.tools.ToolProvider

/**
 * Live 48-scenario enterprise production stress suite covering:
 * - Spring Boot + Lombok (@Data, @Value, @Builder, @RequiredArgsConstructor, @Slf4j)
 * - JPA repositories & service/repository interface supertypes
 * - Modern Java 21 (record, sealed interface + pattern-matching switch, Stream/Optional, text blocks, try-with-resources)
 * - Large 16KB-24KB truncated Spring files exercising Hybrid TTFT 12000/8000/2500 window + PSI context
 * - Polyglot enterprise scenarios (Kotlin, TypeScript/React TSX, JavaScript, Python 3.12, Go, Rust)
 * - Scope planner modes ("smart", "line", "block")
 * - Sequential 4-step progression, SpeculativePrefetchPlanner -> PrefixSlidingCache 0ms hit,
 *   live SSE InFlightCompletionCoalescer keystroke adoption, Inline Transform (REQUEST_CHAT),
 *   and Comment-to-Code (REQUEST_COMMENT_TO_CODE).
 */
@Tag("live-stress")
class EnterpriseStressLiveBenchmarkTest {

    private val apiBase: String = resolveConfig("ds.apiBase", "DS_API_BASE", DsConstants.DEFAULT_FIM_URL)
    private val apiKey: String = resolveConfig("ds.apiKey", "DS_API_KEY", "")
    private val model: String = resolveConfig("ds.model", "DS_MODEL", DsConstants.DEFAULT_MODEL)
    private val discoveredTargetModel: String = resolveConfig("ds.discoveredModel", "DS_DISCOVERED_MODEL", "")

    private data class JavaSourceSpec(
        val fileName: String,
        val source: String,
    )

    private data class FimResult(
        val doc: DocumentSnapshot,
        val caretOffset: Int,
        val payload: FimPromptPayload,
        val scopePlan: CompletionScopePlan,
        val rawOutput: String,
        val finalText: String,
        val spliced: String,
        val isCommentRoute: Boolean,
        val ttftMs: Long,
        val totalMs: Long,
        val telemetry: DsTelemetry,
    )

    private data class ScenarioOutcome(
        val id: String,
        val group: String,
        val passed: Boolean,
        val ttftMs: Long,
        val totalMs: Long,
        val detail: String,
        val failureMessage: String? = null,
    )

    private val pythonCmd: String? by lazy { findToolOnPath(listOf("python", "python3"), listOf("--version")) }
    private val nodeCmd: String? by lazy { findToolOnPath(listOf("node"), listOf("--version")) }

    @Test
    fun runEnterpriseStressLiveBenchmarkSuite() {
        Assumptions.assumeTrue(
            apiKey.isNotBlank() && apiBase.isNotBlank(),
            "Skipping live-stress suite: set -Dds.apiKey/-Pds.apiKey or DS_API_KEY and ds.apiBase/DS_API_BASE",
        )

        val scenarios = buildAll48Scenarios()
        assertTrue(scenarios.size >= 45, "Expected >= 45 enterprise stress scenarios, got ${scenarios.size}")

        println("=== DS Autocomplete v${DsConstants.EXTENSION_VERSION} Enterprise Live Stress Suite (${scenarios.size} scenarios) ===")
        println("apiBase=$apiBase model=$model window=12000/8000/2500 python=${pythonCmd ?: "unavailable"} node=${nodeCmd ?: "unavailable"}")

        val outcomes = ArrayList<ScenarioOutcome>(scenarios.size)
        for (scenario in scenarios) {
            val outcome = scenario()
            outcomes.add(outcome)
            val status = if (outcome.passed) "PASS" else "FAIL"
            val ttftDisp = if (outcome.ttftMs >= 0L) "${outcome.ttftMs}ms" else "n/a"
            println(
                String.format(
                    Locale.ROOT,
                    "[%s] %-42s %-18s ttft=%-8s total=%-7dms %s",
                    status,
                    outcome.id,
                    outcome.group,
                    ttftDisp,
                    outcome.totalMs,
                    outcome.detail,
                ),
            )
            if (!outcome.passed && !outcome.failureMessage.isNullOrBlank()) {
                println("    FAILURE [${outcome.id}]: ${outcome.failureMessage}")
            }
        }

        val passedCount = outcomes.count { it.passed }
        val failed = outcomes.filterNot { it.passed }
        val failedCount = failed.size
        val passRate = (passedCount * 100.0) / outcomes.size
        val ttfts = outcomes.map { it.ttftMs }.filter { it > 0L }.sorted()
        val medianTtft = percentileLong(ttfts, 0.50)
        val p95Ttft = percentileLong(ttfts, 0.95)
        val maxTtft = ttfts.lastOrNull() ?: 0L

        println("=== Enterprise Live Stress Summary ===")
        println(
            String.format(
                Locale.ROOT,
                "total=%d passed=%d failed=%d passRate=%.1f%% medianTTFT=%dms P95TTFT=%dms maxTTFT=%dms",
                outcomes.size,
                passedCount,
                failedCount,
                passRate,
                medianTtft,
                p95Ttft,
                maxTtft,
            ),
        )

        assertEquals(
            0,
            failedCount,
            "Enterprise stress suite had $failedCount failure(s):\n" +
                failed.joinToString("\n") { "- [${it.id}] ${it.failureMessage}" },
        )
    }

    private fun buildAll48Scenarios(): List<() -> ScenarioOutcome> = listOf(
        // Group A: Spring Boot + Lombok + JPA + Supertypes (10)
        { runScenario("S01_lombokDataDtoMethod", "Spring/Lombok") { s01LombokDataDto() } },
        { runScenario("S02_lombokValueImmutable", "Spring/Lombok") { s02LombokValueDto() } },
        { runScenario("S03_springServiceReqArgsSlf4j", "Spring/Lombok") { s03SpringServiceSlf4j() } },
        { runScenario("S04_springRestPostController", "Spring/Lombok") { s04SpringRestPost() } },
        { runScenario("S05_springRestGetOptional", "Spring/Lombok") { s05SpringRestGet() } },
        { runScenario("S06_springDataJpaRepository", "Spring/Lombok") { s06JpaRepository() } },
        { runScenario("S07_serviceInterfaceSupertype", "Spring/Lombok") { s07ServiceSupertype() } },
        { runScenario("S08_repoSupertypeTransactional", "Spring/Lombok") { s08RepoSupertypeService() } },
        { runScenario("S09_lombokBuilderConstruction", "Spring/Lombok") { s09LombokBuilder() } },
        { runScenario("S10_slf4jReadOnlyAuditMapper", "Spring/Lombok") { s10Slf4jReadOnlyAudit() } },

        // Group B: Modern Java 21 Enterprise Idioms (9)
        { runScenario("S11_java21RecordCompactCtor", "Java21") { s11RecordCompactCtor() } },
        { runScenario("S12_java21SealedSwitchPattern", "Java21") { s12SealedSwitch() } },
        { runScenario("S13_java21SealedGuardedWhen", "Java21") { s13SealedGuardedWhen() } },
        { runScenario("S14_java21StreamCollectors", "Java21") { s14StreamCollectors() } },
        { runScenario("S15_java21OptionalPipeline", "Java21") { s15OptionalPipeline() } },
        { runScenario("S16_java21GenericWildcardRepo", "Java21") { s16GenericHelper() } },
        { runScenario("S17_java21TextBlockJsonSql", "Java21") { s17TextBlock() } },
        { runScenario("S18_java21TryWithResourcesCsv", "Java21") { s18TryWithResources() } },
        { runScenario("S19_java21ReentrantLockGuard", "Java21") { s19ReentrantLock() } },

        // Group C: Large 16KB-24KB Truncated Spring Files + PSI + Scope Chains (4)
        { runScenario("S20_large18KbSpringServicePsi", "Large16-24KB") { s20Large18KbSpringService() } },
        { runScenario("S21_large22KbControllerNeighbor", "Large16-24KB") { s21Large22KbController() } },
        { runScenario("S22_large17KbNestedAuditTrail", "Large16-24KB") { s22Large17KbAuditTrail() } },
        { runScenario("S23_large24KbBatchReconciler", "Large16-24KB") { s23Large24KbBatchReconciler() } },

        // Group D: Polyglot Enterprise Tasks (11)
        { runScenario("S24_kotlinCoroutineWithContext", "Polyglot") { s24KotlinCoroutine() } },
        { runScenario("S25_kotlinSealedWhenPipeline", "Polyglot") { s25KotlinSealedWhen() } },
        { runScenario("S26_typescriptStrictAsyncResult", "Polyglot") { s26TypeScriptAsync() } },
        { runScenario("S27_typescriptReactTsxHook", "Polyglot") { s27ReactTsxHook() } },
        { runScenario("S28_javascriptNodeCheckModule", "Polyglot") { s28JavaScriptNodeCheck() } },
        { runScenario("S29_python312DataclassSlots", "Polyglot") { s29PythonDataclass() } },
        { runScenario("S30_python312AsyncGather", "Polyglot") { s30PythonAsync() } },
        { runScenario("S31_goErrorWrappingContext", "Polyglot") { s31GoErrorWrap() } },
        { runScenario("S32_goGoroutineWaitGroup", "Polyglot") { s32GoGoroutine() } },
        { runScenario("S33_rustResultQuestionProp", "Polyglot") { s33RustResult() } },
        { runScenario("S34_rustMatchExhaustiveArms", "Polyglot") { s34RustMatch() } },

        // Group E: Scope Planner Modes ("smart", "line", "block") (5)
        { runScenario("S35_scopeSmartShortStatement", "ScopeModes") { s35ScopeSmartShort() } },
        { runScenario("S36_scopeSmartSingleOverride", "ScopeModes") { s36ScopeSmartOverride() } },
        { runScenario("S37_scopeLineStrictJava", "ScopeModes") { s37ScopeLineJava() } },
        { runScenario("S38_scopeLineStrictTs", "ScopeModes") { s38ScopeLineTs() } },
        { runScenario("S39_scopeBlockFullMethod", "ScopeModes") { s39ScopeBlockJava() } },

        // Group F: Sequential Progression, Speculative Prefetch, Live Coalescing, Transform & C2C (9)
        { runScenario("S40_seqStep1ValidateRequest", "Workflow") { s40SeqStep1() } },
        { runScenario("S41_seqStep2ComputeDiscount", "Workflow") { s41SeqStep2() } },
        { runScenario("S42_seqStep3PersistOrder", "Workflow") { s42SeqStep3() } },
        { runScenario("S43_seqStep4ReturnReceipt", "Workflow") { s43SeqStep4() } },
        { runScenario("S44_speculativePrefetch0msHit", "Workflow") { s44SpeculativePrefetch() } },
        { runScenario("S45_liveSseInFlightCoalescer", "Workflow") { s45LiveSseCoalescer() } },
        { runScenario("S46_inlineTransformChatRefactor", "Workflow") { s46InlineTransformRefactor() } },
        { runScenario("S47_inlineTransformChatBugFix", "Workflow") { s47InlineTransformBugFix() } },
        { runScenario("S48_commentToCodeSpringHelper", "Workflow") { s48CommentToCodeSpring() } },
    )

    // Shared progressive document state for S40-S43
    private var seqDocText: String = """
        import java.math.BigDecimal;
        import java.math.RoundingMode;
        import java.util.List;

        public class OrderCheckoutFlow {
            public record LineItem(String sku, int qty, BigDecimal unitPrice) {}
            public record CheckoutRequest(String orderId, String tier, List<LineItem> items) {}
            public record CheckoutReceipt(String orderId, BigDecimal subtotal, BigDecimal discount, BigDecimal total) {}

            public CheckoutReceipt processCheckout(CheckoutRequest req) {
                // Step 1: throw IllegalArgumentException if req == null, req.items() == null, or req.items().isEmpty()
                $CURSOR
                return null;
            }
        }
    """.trimIndent() + "\n"

    // =========================================================================
    // Group A: Spring Boot + Lombok + JPA + Supertypes (S01 - S10)
    // =========================================================================

    private fun s01LombokDataDto(): Pair<Long, String> {
        val src = """
            package com.acme.shop.dto;

            import java.math.BigDecimal;
            import lombok.Builder;
            import lombok.Data;

            @Data
            @Builder
            public class OrderEventDto {
                private String orderId;
                private BigDecimal amount;
                private boolean express;

                public boolean isHighValue(BigDecimal threshold) {
                    // Return true when amount != null, threshold != null, and amount >= threshold
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S01", src, "OrderEventDto.java", "java")
        compileJavaWithJavac("S01", listOf(JavaSourceSpec("OrderEventDto.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s02LombokValueDto(): Pair<Long, String> {
        val src = """
            package com.acme.shop.dto;

            import java.math.BigDecimal;
            import lombok.Builder;
            import lombok.Value;

            @Value
            @Builder
            public class PaymentReceipt {
                String receiptId;
                BigDecimal paidAmount;
                String currency;

                public String formattedSummary() {
                    // Format as receiptId + ":" + paidAmount + " " + currency
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S02", src, "PaymentReceipt.java", "java")
        compileJavaWithJavac("S02", listOf(JavaSourceSpec("PaymentReceipt.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s03SpringServiceSlf4j(): Pair<Long, String> {
        val dtoNeighbor = """
            package com.acme.shop.model;
            import java.math.BigDecimal;
            import lombok.Builder;
            import lombok.Data;
            @Data @Builder
            public class OrderDto {
                private String orderId;
                private BigDecimal totalAmount;
            }
        """.trimIndent() + "\n"
        val dtoCompiled = """
            package com.acme.shop.model;
            import java.math.BigDecimal;
            import lombok.Builder;
            import lombok.Data;
            @Data @Builder
            public class OrderDto {
                private String orderId;
                private BigDecimal totalAmount;
                public String getOrderId() { return orderId; }
                public BigDecimal getTotalAmount() { return totalAmount; }
            }
        """.trimIndent() + "\n"
        val entityCompiled = """
            package com.acme.shop.model;
            import jakarta.persistence.*;
            import java.math.BigDecimal;
            @Entity @Table(name = "orders")
            public class OrderEntity {
                @Id @GeneratedValue(strategy = GenerationType.IDENTITY)
                private Long id;
                private String orderId;
                private BigDecimal totalAmount;
                public Long getId() { return id; }
                public String getOrderId() { return orderId; }
                public void setOrderId(String orderId) { this.orderId = orderId; }
                public BigDecimal getTotalAmount() { return totalAmount; }
                public void setTotalAmount(BigDecimal totalAmount) { this.totalAmount = totalAmount; }
            }
        """.trimIndent() + "\n"
        val repoCompiled = """
            package com.acme.shop.repo;
            import com.acme.shop.model.OrderEntity;
            import org.springframework.data.jpa.repository.JpaRepository;
            import org.springframework.stereotype.Repository;
            @Repository
            public interface OrderRepository extends JpaRepository<OrderEntity, Long> {}
        """.trimIndent() + "\n"
        val src = """
            package com.acme.shop.service;

            import com.acme.shop.model.OrderDto;
            import com.acme.shop.model.OrderEntity;
            import com.acme.shop.repo.OrderRepository;
            import lombok.RequiredArgsConstructor;
            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;
            import org.springframework.transaction.annotation.Transactional;

            @Service
            @RequiredArgsConstructor
            @Slf4j
            public class OrderFulfillmentService {
                private final OrderRepository orderRepository;

                @Transactional
                public OrderEntity submitOrder(OrderDto dto) {
                    if (dto == null || dto.getOrderId() == null) {
                        throw new IllegalArgumentException("dto and orderId required");
                    }
                    log.info("Submitting order {}", dto.getOrderId());
                    OrderEntity entity = new OrderEntity();
                    entity.setOrderId(dto.getOrderId());
                    entity.setTotalAmount(dto.getTotalAmount());
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"

        val res = runFim(
            testId = "S03",
            srcWithCursor = src,
            fileName = "OrderFulfillmentService.java",
            languageId = "java",
            neighbors = listOf(
                NeighborFileSnapshot("file:///s03/OrderDto.java", "OrderDto.java", "java", dtoNeighbor),
                NeighborFileSnapshot("file:///s03/OrderRepository.java", "OrderRepository.java", "java", repoCompiled),
            ),
            psiTypeContext = "OrderRepository: OrderEntity save(OrderEntity) | OrderDto: String getOrderId(), BigDecimal getTotalAmount()",
        )
        compileJavaWithJavac(
            "S03",
            listOf(
                JavaSourceSpec("OrderDto.java", dtoCompiled),
                JavaSourceSpec("OrderEntity.java", entityCompiled),
                JavaSourceSpec("OrderRepository.java", repoCompiled),
                JavaSourceSpec("OrderFulfillmentService.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s04SpringRestPost(): Pair<Long, String> {
        val reqSpec = """
            package com.acme.shop.api;
            import java.math.BigDecimal;
            public record CreateOrderReq(String customerId, BigDecimal amount) {}
        """.trimIndent() + "\n"
        val respSpec = """
            package com.acme.shop.api;
            public record OrderCreatedResp(String orderId, String status) {}
        """.trimIndent() + "\n"
        val svcSpec = """
            package com.acme.shop.api;
            public interface OrderCommandService {
                OrderCreatedResp createOrder(CreateOrderReq req);
            }
        """.trimIndent() + "\n"
        val src = """
            package com.acme.shop.api;

            import jakarta.validation.Valid;
            import lombok.RequiredArgsConstructor;
            import org.springframework.http.HttpStatus;
            import org.springframework.http.ResponseEntity;
            import org.springframework.web.bind.annotation.PostMapping;
            import org.springframework.web.bind.annotation.RequestBody;
            import org.springframework.web.bind.annotation.RequestMapping;
            import org.springframework.web.bind.annotation.RestController;

            @RestController
            @RequestMapping("/api/v1/orders")
            @RequiredArgsConstructor
            public class OrderCommandController {
                private final OrderCommandService orderService;

                @PostMapping
                public ResponseEntity<OrderCreatedResp> create(@Valid @RequestBody CreateOrderReq req) {
                    OrderCreatedResp created = orderService.createOrder(req);
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S04",
            src,
            "OrderCommandController.java",
            "java",
            psiTypeContext = "ResponseEntity: static BodyBuilder status(HttpStatus), static ResponseEntity ok(T) | HttpStatus: CREATED",
        )
        compileJavaWithJavac(
            "S04",
            listOf(
                JavaSourceSpec("CreateOrderReq.java", reqSpec),
                JavaSourceSpec("OrderCreatedResp.java", respSpec),
                JavaSourceSpec("OrderCommandService.java", svcSpec),
                JavaSourceSpec("OrderCommandController.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s05SpringRestGet(): Pair<Long, String> {
        val dtoSpec = """
            package com.acme.shop.api;
            public record OrderView(String id, String state) {}
        """.trimIndent() + "\n"
        val querySpec = """
            package com.acme.shop.api;
            import java.util.Optional;
            public interface OrderQueryService {
                Optional<OrderView> findOrder(String id);
            }
        """.trimIndent() + "\n"
        val src = """
            package com.acme.shop.api;

            import lombok.RequiredArgsConstructor;
            import org.springframework.http.ResponseEntity;
            import org.springframework.web.bind.annotation.GetMapping;
            import org.springframework.web.bind.annotation.PathVariable;
            import org.springframework.web.bind.annotation.RequestMapping;
            import org.springframework.web.bind.annotation.RestController;

            @RestController
            @RequestMapping("/api/v1/orders")
            @RequiredArgsConstructor
            public class OrderQueryController {
                private final OrderQueryService queryService;

                @GetMapping("/{id}")
                public ResponseEntity<OrderView> getById(@PathVariable String id) {
                    // Map Optional<OrderView> to 200 OK or 404 notFound().build()
                    return queryService.findOrder(id).$CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S05", src, "OrderQueryController.java", "java")
        compileJavaWithJavac(
            "S05",
            listOf(
                JavaSourceSpec("OrderView.java", dtoSpec),
                JavaSourceSpec("OrderQueryService.java", querySpec),
                JavaSourceSpec("OrderQueryController.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s06JpaRepository(): Pair<Long, String> {
        val entitySpec = """
            package com.acme.billing;
            import jakarta.persistence.*;
            import java.time.Instant;
            @Entity @Table(name = "invoices")
            public class InvoiceEntity {
                @Id @GeneratedValue(strategy = GenerationType.IDENTITY)
                private Long id;
                private String tenantId;
                private String status;
                private Instant createdAt;
            }
        """.trimIndent() + "\n"
        val src = """
            package com.acme.billing;

            import java.util.List;
            import java.util.Optional;
            import org.springframework.data.domain.Page;
            import org.springframework.data.domain.Pageable;
            import org.springframework.data.jpa.repository.JpaRepository;
            import org.springframework.stereotype.Repository;

            @Repository
            public interface InvoiceJpaRepository extends JpaRepository<InvoiceEntity, Long> {
                Optional<InvoiceEntity> findByTenantIdAndId(String tenantId, Long id);

                // Query paged invoices by tenantId and status
                Page<InvoiceEntity> findByTenantIdAndStatus($CURSOR);
            }
        """.trimIndent() + "\n"
        val res = runFim("S06", src, "InvoiceJpaRepository.java", "java")
        compileJavaWithJavac(
            "S06",
            listOf(
                JavaSourceSpec("InvoiceEntity.java", entitySpec),
                JavaSourceSpec("InvoiceJpaRepository.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s07ServiceSupertype(): Pair<Long, String> {
        val gatewayIface = """
            package com.acme.pay;
            import java.math.BigDecimal;
            public interface PaymentGateway {
                boolean authorize(String merchantId, BigDecimal amount);
                String providerName();
            }
        """.trimIndent() + "\n"
        val src = """
            package com.acme.pay;

            import java.math.BigDecimal;
            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;

            @Service
            @Slf4j
            public class StripePaymentGateway implements PaymentGateway {
                @Override
                public String providerName() {
                    return "stripe";
                }

                @Override
                public boolean authorize(String merchantId, BigDecimal amount) {
                    // Validate non-blank merchantId and positive amount, log authorization, and return true
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S07",
            src,
            "StripePaymentGateway.java",
            "java",
            neighbors = listOf(NeighborFileSnapshot("file:///s07/PaymentGateway.java", "PaymentGateway.java", "java", gatewayIface)),
            psiTypeContext = "PaymentGateway: boolean authorize(String merchantId, BigDecimal amount), String providerName()",
        )
        compileJavaWithJavac(
            "S07",
            listOf(
                JavaSourceSpec("PaymentGateway.java", gatewayIface),
                JavaSourceSpec("StripePaymentGateway.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s08RepoSupertypeService(): Pair<Long, String> {
        val entity = """
            package com.acme.ledger;
            import jakarta.persistence.*;
            import java.math.BigDecimal;
            @Entity
            public class AccountEntity {
                @Id private String id;
                private String tenantId;
                private BigDecimal balance;
                public String getId() { return id; }
                public String getTenantId() { return tenantId; }
                public BigDecimal getBalance() { return balance; }
                public void setBalance(BigDecimal balance) { this.balance = balance; }
            }
        """.trimIndent() + "\n"
        val baseRepo = """
            package com.acme.ledger;
            import java.util.Optional;
            import org.springframework.data.jpa.repository.JpaRepository;
            public interface BaseTenantRepository<T, ID> extends JpaRepository<T, ID> {
                Optional<T> findByIdAndTenantId(ID id, String tenantId);
            }
        """.trimIndent() + "\n"
        val acctRepo = """
            package com.acme.ledger;
            import org.springframework.stereotype.Repository;
            @Repository
            public interface AccountLedgerRepository extends BaseTenantRepository<AccountEntity, String> {}
        """.trimIndent() + "\n"
        val src = """
            package com.acme.ledger;

            import java.math.BigDecimal;
            import lombok.RequiredArgsConstructor;
            import org.springframework.stereotype.Service;
            import org.springframework.transaction.annotation.Transactional;

            @Service
            @RequiredArgsConstructor
            public class AccountLedgerService {
                private final AccountLedgerRepository accountRepository;

                @Transactional
                public BigDecimal creditAccount(String accountId, String tenantId, BigDecimal delta) {
                    if (delta == null || delta.signum() <= 0) {
                        throw new IllegalArgumentException("delta must be positive");
                    }
                    AccountEntity acct = accountRepository.findByIdAndTenantId(accountId, tenantId)
                            .orElseThrow(() -> new IllegalArgumentException("account not found"));
                    BigDecimal next = acct.getBalance().add(delta);
                    acct.setBalance(next);
                    accountRepository.save(acct);
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S08",
            src,
            "AccountLedgerService.java",
            "java",
            neighbors = listOf(NeighborFileSnapshot("file:///s08/BaseTenantRepository.java", "BaseTenantRepository.java", "java", baseRepo)),
            psiTypeContext = "BaseTenantRepository: Optional<AccountEntity> findByIdAndTenantId(String, String)",
        )
        compileJavaWithJavac(
            "S08",
            listOf(
                JavaSourceSpec("AccountEntity.java", entity),
                JavaSourceSpec("BaseTenantRepository.java", baseRepo),
                JavaSourceSpec("AccountLedgerRepository.java", acctRepo),
                JavaSourceSpec("AccountLedgerService.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s09LombokBuilder(): Pair<Long, String> {
        val payloadNeighbor = """
            package com.acme.notify;
            import lombok.Builder;
            import lombok.Data;
            @Data @Builder
            public class DispatchPayload {
                private String channel;
                private String recipient;
                private String message;
            }
        """.trimIndent() + "\n"
        val payloadCompiled = """
            package com.acme.notify;
            import lombok.Builder;
            import lombok.Data;
            @Data @Builder
            public class DispatchPayload {
                private String channel;
                private String recipient;
                private String message;
                public static Builder builder() { return new Builder(); }
                public static class Builder {
                    private String channel;
                    private String recipient;
                    private String message;
                    public Builder channel(String channel) { this.channel = channel; return this; }
                    public Builder recipient(String recipient) { this.recipient = recipient; return this; }
                    public Builder message(String message) { this.message = message; return this; }
                    public DispatchPayload build() {
                        DispatchPayload p = new DispatchPayload();
                        p.channel = channel;
                        p.recipient = recipient;
                        p.message = message;
                        return p;
                    }
                }
            }
        """.trimIndent() + "\n"
        val src = """
            package com.acme.notify;

            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;

            @Service
            @Slf4j
            public class NotificationDispatcher {
                public DispatchPayload createEmailPayload(String recipient, String message) {
                    log.debug("Preparing email payload for {}", recipient);
                    return DispatchPayload.builder()
                            .channel("EMAIL")
                            .$CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S09",
            src,
            "NotificationDispatcher.java",
            "java",
            neighbors = listOf(NeighborFileSnapshot("file:///s09/DispatchPayload.java", "DispatchPayload.java", "java", payloadNeighbor)),
            psiTypeContext = "DispatchPayload.Builder: Builder channel(String), Builder recipient(String), Builder message(String), DispatchPayload build()",
        )
        compileJavaWithJavac(
            "S09",
            listOf(
                JavaSourceSpec("DispatchPayload.java", payloadCompiled),
                JavaSourceSpec("NotificationDispatcher.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s10Slf4jReadOnlyAudit(): Pair<Long, String> {
        val auditEntity = """
            package com.acme.audit;
            import jakarta.persistence.*;
            @Entity
            public class AuditLogEntity {
                @Id private Long id;
                private String actor;
                private String action;
                public Long getId() { return id; }
                public String getActor() { return actor; }
                public String getAction() { return action; }
            }
        """.trimIndent() + "\n"
        val auditRepo = """
            package com.acme.audit;
            import org.springframework.data.jpa.repository.JpaRepository;
            public interface AuditLogRepository extends JpaRepository<AuditLogEntity, Long> {}
        """.trimIndent() + "\n"
        val src = """
            package com.acme.audit;

            import java.util.List;
            import lombok.RequiredArgsConstructor;
            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;
            import org.springframework.transaction.annotation.Transactional;

            @Service
            @RequiredArgsConstructor
            @Slf4j
            public class AuditQueryService {
                public record AuditSummary(Long id, String actor, String action) {}
                private final AuditLogRepository auditLogRepository;

                @Transactional(readOnly = true)
                public List<AuditSummary> listAllSummaries() {
                    List<AuditLogEntity> rows = auditLogRepository.findAll();
                    log.info("Loaded {} audit records", rows.size());
                    return rows.stream()
                            .map($CURSOR)
                            .toList();
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S10", src, "AuditQueryService.java", "java")
        compileJavaWithJavac(
            "S10",
            listOf(
                JavaSourceSpec("AuditLogEntity.java", auditEntity),
                JavaSourceSpec("AuditLogRepository.java", auditRepo),
                JavaSourceSpec("AuditQueryService.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "len=${res.finalText.length}"
    }

    // =========================================================================
    // Group B: Modern Java 21 Enterprise Idioms (S11 - S19)
    // =========================================================================

    private fun s11RecordCompactCtor(): Pair<Long, String> {
        val src = """
            import java.util.List;
            import java.util.Objects;

            public record BatchSettlementRecord(String batchId, List<String> transactionIds) {
                public BatchSettlementRecord {
                    Objects.requireNonNull(batchId, "batchId");
                    // Validate non-blank batchId and defensively copy transactionIds via List.copyOf
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S11", src, "BatchSettlementRecord.java", "java")
        compileJavaWithJavac("S11", listOf(JavaSourceSpec("BatchSettlementRecord.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s12SealedSwitch(): Pair<Long, String> {
        val src = """
            import java.math.BigDecimal;

            public class FeeCalculator {
                public sealed interface PaymentInstrument permits CardPayment, BankTransfer, WalletCredit {}
                public record CardPayment(BigDecimal amount, boolean international) implements PaymentInstrument {}
                public record BankTransfer(BigDecimal amount) implements PaymentInstrument {}
                public record WalletCredit(BigDecimal amount) implements PaymentInstrument {}

                public static BigDecimal computeFee(PaymentInstrument instrument) {
                    return switch (instrument) {
                        $CURSOR
                    };
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S12", src, "FeeCalculator.java", "java")
        compileJavaWithJavac("S12", listOf(JavaSourceSpec("FeeCalculator.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s13SealedGuardedWhen(): Pair<Long, String> {
        val src = """
            public class RiskRouter {
                public sealed interface TxEvent permits WireTx, CardTx {}
                public record WireTx(long cents, boolean highRiskCountry) implements TxEvent {}
                public record CardTx(long cents, boolean cardPresent) implements TxEvent {}

                public static String route(TxEvent event) {
                    return switch (event) {
                        case WireTx w when w.highRiskCountry() -> "MANUAL_REVIEW";
                        case WireTx w -> "WIRE_FAST";
                        $CURSOR
                    };
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S13", src, "RiskRouter.java", "java")
        compileJavaWithJavac("S13", listOf(JavaSourceSpec("RiskRouter.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s14StreamCollectors(): Pair<Long, String> {
        val src = """
            import java.math.BigDecimal;
            import java.util.List;
            import java.util.Map;
            import java.util.stream.Collectors;

            public class LedgerGrouping {
                public record Entry(String dept, BigDecimal amount) {}

                public Map<String, BigDecimal> sumByDept(List<Entry> entries) {
                    if (entries == null || entries.isEmpty()) return Map.of();
                    return entries.stream()
                            .collect(Collectors.groupingBy(
                                    Entry::dept,
                                    $CURSOR
                            ));
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S14", src, "LedgerGrouping.java", "java")
        compileJavaWithJavac("S14", listOf(JavaSourceSpec("LedgerGrouping.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s15OptionalPipeline(): Pair<Long, String> {
        val src = """
            import java.util.Optional;

            public class TenantExtractor {
                public record Session(String tenantId, boolean active) {}

                public String requireActiveTenant(Optional<Session> sessionOpt) {
                    // Filter active == true, map to tenantId, filter non-blank, or throw IllegalStateException
                    return sessionOpt.$CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S15", src, "TenantExtractor.java", "java")
        compileJavaWithJavac("S15", listOf(JavaSourceSpec("TenantExtractor.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s16GenericHelper(): Pair<Long, String> {
        val src = """
            import java.util.Comparator;
            import java.util.List;
            import java.util.Optional;

            public class GenericRepositoryHelper {
                public static <T extends Comparable<? super T>> Optional<T> findMax(List<T> items) {
                    if (items == null || items.isEmpty()) return Optional.empty();
                    return items.stream().$CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S16", src, "GenericRepositoryHelper.java", "java")
        compileJavaWithJavac("S16", listOf(JavaSourceSpec("GenericRepositoryHelper.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s17TextBlock(): Pair<Long, String> {
        val src = """
            public class WebhookSqlTemplate {
                public static String pendingEventsSql() {
                    return ""${'"'}
                        SELECT id, event_type, payload
                        FROM outbox_events
                        WHERE $CURSOR
                        ""${'"'};
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S17", src, "WebhookSqlTemplate.java", "java")
        assertFalse(res.finalText.contains("\"\"\""), "Text block completion duplicated closing triple quotes")
        compileJavaWithJavac("S17", listOf(JavaSourceSpec("WebhookSqlTemplate.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s18TryWithResources(): Pair<Long, String> {
        val src = """
            import java.io.BufferedReader;
            import java.io.IOException;
            import java.io.StringReader;
            import java.util.ArrayList;
            import java.util.List;

            public class CsvLineReader {
                public static List<String> readNonBlankLines(String csv) throws IOException {
                    List<String> lines = new ArrayList<>();
                    try (BufferedReader reader = new BufferedReader(new StringReader(csv))) {
                        $CURSOR
                    }
                    return lines;
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S18", src, "CsvLineReader.java", "java")
        compileJavaWithJavac("S18", listOf(JavaSourceSpec("CsvLineReader.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s19ReentrantLock(): Pair<Long, String> {
        val src = """
            import java.util.HashMap;
            import java.util.Map;
            import java.util.concurrent.locks.ReentrantReadWriteLock;

            public class ConcurrentRateRegistry {
                private final ReentrantReadWriteLock rwLock = new ReentrantReadWriteLock();
                private final Map<String, Integer> rates = new HashMap<>();

                public void putRate(String key, int bps) {
                    rwLock.writeLock().lock();
                    try {
                        $CURSOR
                    } finally {
                        rwLock.writeLock().unlock();
                    }
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S19", src, "ConcurrentRateRegistry.java", "java")
        compileJavaWithJavac("S19", listOf(JavaSourceSpec("ConcurrentRateRegistry.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    // =========================================================================
    // Group C: Large 16KB - 24KB Truncated Spring Files (S20 - S23)
    // =========================================================================

    private fun s20Large18KbSpringService(): Pair<Long, String> {
        val fillers = buildSpringFillerMethods(count = 82, prefix = "tierAdjust")
        val src = """
            package com.acme.pricing;

            import java.math.BigDecimal;
            import java.math.RoundingMode;
            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;

            @Service
            @Slf4j
            public class OrderPricingEngine {
            $fillers

                public BigDecimal computeDiscountedTotal(BigDecimal basePrice, int discountBps) {
                    if (basePrice == null || discountBps < 0 || discountBps > 10000) {
                        throw new IllegalArgumentException("invalid pricing input");
                    }
                    // Compute basePrice * (10000 - discountBps) / 10000 rounded HALF_UP to 2 decimals
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S20",
            src,
            "OrderPricingEngine.java",
            "java",
            psiTypeContext = "BigDecimal: multiply(BigDecimal), divide(BigDecimal, int, RoundingMode)",
            psiScopeOverride = "OrderPricingEngine > computeDiscountedTotal",
            psiOutlineOverride = "class OrderPricingEngine | BigDecimal computeDiscountedTotal(BigDecimal, int)",
        )
        assertLargeWindowInvariants("S20", res, minBytes = 16_000, maxBytes = 25_500)
        compileJavaWithJavac("S20", listOf(JavaSourceSpec("OrderPricingEngine.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "doc=${res.doc.text.length}B prompt=${res.payload.prompt.length}"
    }

    private fun s21Large22KbController(): Pair<Long, String> {
        val dtoNeighbor = """
            package com.acme.warehouse;
            public record InventoryDto(String sku, int available, int reserved) {}
        """.trimIndent() + "\n"
        val svcSpec = """
            package com.acme.warehouse;
            import java.util.Optional;
            public interface InventoryQueryPort {
                Optional<InventoryDto> lookupSku(String sku);
            }
        """.trimIndent() + "\n"
        val fillers = buildSpringFillerMethods(count = 100, prefix = "metricSlice")
        val src = """
            package com.acme.warehouse;

            import lombok.RequiredArgsConstructor;
            import org.springframework.http.ResponseEntity;
            import org.springframework.web.bind.annotation.GetMapping;
            import org.springframework.web.bind.annotation.PathVariable;
            import org.springframework.web.bind.annotation.RequestMapping;
            import org.springframework.web.bind.annotation.RestController;

            @RestController
            @RequestMapping("/api/v1/inventory")
            @RequiredArgsConstructor
            public class WarehouseInventoryController {
                private final InventoryQueryPort inventoryPort;

            $fillers

                @GetMapping("/{sku}")
                public ResponseEntity<InventoryDto> getSku(@PathVariable String sku) {
                    return inventoryPort.lookupSku(sku).$CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S21",
            src,
            "WarehouseInventoryController.java",
            "java",
            neighbors = listOf(NeighborFileSnapshot("file:///s21/InventoryDto.java", "InventoryDto.java", "java", dtoNeighbor)),
            psiTypeContext = "InventoryQueryPort: Optional<InventoryDto> lookupSku(String) | ResponseEntity: static ok(T), static notFound()",
        )
        assertLargeWindowInvariants("S21", res, minBytes = 16_000, maxBytes = 25_500)
        assertTrue(res.payload.prompt.contains("// 相关文件: InventoryDto.java:"), "Missing neighbor header in truncated prompt")
        compileJavaWithJavac(
            "S21",
            listOf(
                JavaSourceSpec("InventoryDto.java", dtoNeighbor),
                JavaSourceSpec("InventoryQueryPort.java", svcSpec),
                JavaSourceSpec("WarehouseInventoryController.java", res.spliced),
            ),
            includeEnterpriseStubs = true,
        )
        return res.ttftMs to "doc=${res.doc.text.length}B prompt=${res.payload.prompt.length}"
    }

    private fun s22Large17KbAuditTrail(): Pair<Long, String> {
        val fillers = buildSpringFillerMethods(count = 88, prefix = "auditStep")
        val src = """
            package com.acme.compliance;

            import java.util.List;
            import org.springframework.stereotype.Service;

            @Service
            public class AuditTrailService {
            $fillers

                public long countFlaggedEntries(List<String> tags, boolean strict) {
                    if (tags == null || tags.isEmpty()) return 0L;
                    if (strict) {
                        // Count non-blank tags starting with "RISK_"
                        return tags.stream().$CURSOR
                    }
                    return tags.size();
                }
            }
        """.trimIndent() + "\n"
        val res = runFim(
            "S22",
            src,
            "AuditTrailService.java",
            "java",
            psiTypeContext = "String: isBlank(), startsWith(String)",
        )
        assertLargeWindowInvariants("S22", res, minBytes = 16_000, maxBytes = 25_500)
        compileJavaWithJavac("S22", listOf(JavaSourceSpec("AuditTrailService.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "doc=${res.doc.text.length}B prompt=${res.payload.prompt.length}"
    }

    private fun s23Large24KbBatchReconciler(): Pair<Long, String> {
        val fillers = buildSpringFillerMethods(count = 110, prefix = "reconcileChunk")
        val src = """
            package com.acme.settlement;

            import java.math.BigDecimal;
            import java.util.Objects;
            import lombok.extern.slf4j.Slf4j;
            import org.springframework.stereotype.Service;

            @Service
            @Slf4j
            public class SettlementReconciler {
            $fillers

                public BigDecimal netDelta(BigDecimal expected, BigDecimal settled) {
                    BigDecimal safeExpected = Objects.requireNonNullElse(expected, BigDecimal.ZERO);
                    BigDecimal safeSettled = Objects.requireNonNullElse(settled, BigDecimal.ZERO);
                    log.debug("Computing settlement delta");
                    return $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val uri = "file:///workspace/ds-stress/S23/SettlementReconciler.java"
        val recentEdits = listOf(
            RecentEdit(uri = uri, line = 6, text = "public BigDecimal netDelta(BigDecimal expected, BigDecimal settled)", ts = System.currentTimeMillis()),
        )
        val res = runFim(
            "S23",
            src,
            "SettlementReconciler.java",
            "java",
            recentEdits = recentEdits,
            psiTypeContext = "BigDecimal: subtract(BigDecimal), abs()",
        )
        assertLargeWindowInvariants("S23", res, minBytes = 16_000, maxBytes = 25_500)
        assertTrue(res.payload.prompt.contains("// 最近修改:"), "Missing recent edits block in truncated prompt")
        compileJavaWithJavac("S23", listOf(JavaSourceSpec("SettlementReconciler.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "doc=${res.doc.text.length}B prompt=${res.payload.prompt.length}"
    }

    // =========================================================================
    // Group D: Polyglot Enterprise Tasks (S24 - S34)
    // =========================================================================

    private fun s24KotlinCoroutine(): Pair<Long, String> {
        val src = """
            package com.acme.orders

            import kotlinx.coroutines.Dispatchers
            import kotlinx.coroutines.withContext

            data class OrderSummary(val id: String, val totalCents: Long)

            interface OrderStore {
                suspend fun findById(id: String): OrderSummary?
            }

            class OrderFacade(private val store: OrderStore) {
                suspend fun loadOrThrow(id: String): OrderSummary = withContext(Dispatchers.IO) {
                    require(id.isNotBlank()) { "id must not be blank" }
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S24", src, "OrderFacade.kt", "kotlin")
        assertTrue(res.finalText.contains("findById"), "Expected findById coroutine call:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s25KotlinSealedWhen(): Pair<Long, String> {
        val src = """
            sealed interface ChargeStatus {
                data class Captured(val amountCents: Long) : ChargeStatus
                data class Failed(val reason: String) : ChargeStatus
                data object Pending : ChargeStatus
            }

            fun summarizeStatus(status: ChargeStatus): String = when (status) {
                is ChargeStatus.Captured -> "captured:${'$'}{status.amountCents}"
                $CURSOR
            }
        """.trimIndent() + "\n"
        val res = runFim("S25", src, "ChargeStatus.kt", "kotlin")
        assertTrue(res.finalText.contains("Failed") || res.finalText.contains("Pending"), "Expected remaining sealed branch:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s26TypeScriptAsync(): Pair<Long, String> {
        val src = """
            export interface PaymentResult {
              ok: boolean;
              transactionId?: string;
              error?: string;
            }

            export async function submitPayment(
              endpoint: string,
              payload: { orderId: string; cents: number },
            ): Promise<PaymentResult> {
              try {
                const res = await fetch(endpoint, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(payload),
                });
                $CURSOR
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : "network error" };
              }
            }
        """.trimIndent() + "\n"
        val res = runFim("S26", src, "paymentClient.ts", "typescript")
        assertTrue(res.finalText.contains("return") || res.finalText.contains("res."), "Expected response handling:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s27ReactTsxHook(): Pair<Long, String> {
        val src = """
            import React, { useEffect, useState } from "react";

            interface Props {
              tenantId: string;
            }

            export const TenantBanner: React.FC<Props> = ({ tenantId }) => {
              const [label, setLabel] = useState<string>("loading");

              useEffect(() => {
                const controller = new AbortController();
                // Fetch /api/tenants/${'$'}{tenantId} with controller.signal and cleanup via controller.abort()
                $CURSOR
              }, [tenantId]);

              return <div className="tenant-banner">{label}</div>;
            };
        """.trimIndent() + "\n"
        val res = runFim("S27", src, "TenantBanner.tsx", "typescriptreact")
        assertTrue(res.finalText.contains("abort") || res.finalText.contains("fetch"), "Expected AbortController/fetch hook logic:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s28JavaScriptNodeCheck(): Pair<Long, String> {
        val src = """
            export function computeInvoiceSummary(items, taxRate = 0.08) {
              if (!Array.isArray(items) || items.length === 0) {
                return { subtotal: 0, tax: 0, total: 0 };
              }
              const subtotal = items.reduce((acc, item) => acc + item.qty * item.unitPrice, 0);
              const tax = Math.round(subtotal * taxRate * 100) / 100;
              return $CURSOR
            }
        """.trimIndent() + "\n"
        val res = runFim("S28", src, "invoiceSummary.mjs", "javascript")
        verifyJsWithNodeIfAvailable("S28", "invoiceSummary.mjs", res.spliced)
        return res.ttftMs to "len=${res.finalText.length} node=${nodeCmd != null}"
    }

    private fun s29PythonDataclass(): Pair<Long, String> {
        val src = """
            from dataclasses import dataclass

            @dataclass(frozen=True, slots=True)
            class LedgerEntry:
                account_id: str
                cents: int
                currency: str = "USD"

                def is_valid(self) -> bool:
                    # Return True when account_id is non-empty, cents > 0, and len(currency) == 3
                    return $CURSOR
        """.trimIndent() + "\n"
        val res = runFim("S29", src, "ledger_entry.py", "python")
        verifyPythonIfAvailable("S29", "ledger_entry.py", res.spliced)
        return res.ttftMs to "len=${res.finalText.length} py=${pythonCmd != null}"
    }

    private fun s30PythonAsync(): Pair<Long, String> {
        val src = """
            import asyncio
            from typing import Awaitable, Callable

            async def fetch_all_quotas(
                tenant_ids: list[str],
                fetcher: Callable[[str], Awaitable[int]],
            ) -> list[int]:
                if not tenant_ids:
                    return []
                # Run fetcher concurrently for all tenant_ids using asyncio.gather
                return await $CURSOR
        """.trimIndent() + "\n"
        val res = runFim("S30", src, "quota_loader.py", "python")
        assertTrue(res.finalText.contains("gather"), "Expected asyncio.gather:\n${res.finalText}")
        verifyPythonIfAvailable("S30", "quota_loader.py", res.spliced)
        return res.ttftMs to "len=${res.finalText.length} py=${pythonCmd != null}"
    }

    private fun s31GoErrorWrap(): Pair<Long, String> {
        val src = """
            package billing

            import (
            	"context"
            	"errors"
            	"fmt"
            )

            type Repo interface {
            	LoadInvoice(ctx context.Context, id string) (string, error)
            }

            func FetchInvoiceSafe(ctx context.Context, repo Repo, id string) (string, error) {
            	if id == "" {
            		return "", errors.New("invoice id required")
            	}
            	inv, err := repo.LoadInvoice(ctx, id)
            	if err != nil {
            		return "", fmt.Errorf("fetch invoice %s: %w", id, $CURSOR)
            	}
            	return inv, nil
            }
        """.trimIndent() + "\n"
        val res = runFim("S31", src, "billing_client.go", "go")
        assertTrue("err" in res.finalText, "Expected err wrapping:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s32GoGoroutine(): Pair<Long, String> {
        val src = """
            package worker

            import (
            	"context"
            	"sync"
            )

            func ProcessBatch(ctx context.Context, items []string, handle func(string)) {
            	var wg sync.WaitGroup
            	for _, item := range items {
            		wg.Add(1)
            		go func(v string) {
            			defer wg.Done()
            			select {
            			case <-ctx.Done():
            				return
            			default:
            				$CURSOR
            			}
            		}(item)
            	}
            	wg.Wait()
            }
        """.trimIndent() + "\n"
        val res = runFim("S32", src, "batch_worker.go", "go")
        assertTrue(res.finalText.contains("handle"), "Expected handle(v) invocation:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s33RustResult(): Pair<Long, String> {
        val src = """
            use std::collections::HashMap;

            #[derive(Debug)]
            pub enum LookupError {
                EmptyKey,
                Missing(String),
            }

            pub fn require_rate(rates: &HashMap<String, f64>, code: &str) -> Result<f64, LookupError> {
                if code.trim().is_empty() {
                    return Err(LookupError::EmptyKey);
                }
                rates
                    .get(code)
                    .copied()
                    .$CURSOR
            }
        """.trimIndent() + "\n"
        val res = runFim("S33", src, "rate_lookup.rs", "rust")
        assertTrue(res.finalText.contains("ok_or"), "Expected Option::ok_or / ok_or_else:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    private fun s34RustMatch(): Pair<Long, String> {
        val src = """
            pub enum RetryDecision {
                RetryAfterMs(u64),
                GiveUp,
            }

            pub fn decide_retry(status: u16, attempt: u32) -> RetryDecision {
                match status {
                    429 | 500..=599 if attempt < 3 => RetryDecision::RetryAfterMs(200 * (attempt as u64 + 1)),
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S34", src, "retry_policy.rs", "rust")
        assertTrue(res.finalText.contains("GiveUp"), "Expected GiveUp match arm:\n${res.finalText}")
        return res.ttftMs to "len=${res.finalText.length}"
    }

    // =========================================================================
    // Group E: Scope Planner Modes ("smart", "line", "block") (S35 - S39)
    // =========================================================================

    private fun s35ScopeSmartShort(): Pair<Long, String> {
        val src = """
            public class SmartShortCheck {
                public int clamp(int value, int min, int max) {
                    if (min > max) {
                        throw new IllegalArgumentException("min > max");
                    }
                    int bounded = $CURSOR
                    return bounded;
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S35", src, "SmartShortCheck.java", "java", lengthMode = CompletionLengthMode.SMART)
        assertTrue(
            res.scopePlan.granularity == CompletionGranularity.INLINE_STATEMENT ||
                res.scopePlan.granularity == CompletionGranularity.SHORT_STATEMENT,
            "Unexpected granularity=${res.scopePlan.granularity}",
        )
        val nonEmpty = res.finalText.lines().count { it.trim().isNotEmpty() }
        assertTrue(nonEmpty <= 4, "SMART short completion exceeded 4 lines ($nonEmpty):\n${res.finalText}")
        compileJavaWithJavac("S35", listOf(JavaSourceSpec("SmartShortCheck.java", res.spliced)))
        return res.ttftMs to "granularity=${res.scopePlan.granularity} lines=$nonEmpty"
    }

    private fun s36ScopeSmartOverride(): Pair<Long, String> {
        val src = """
            import java.util.Objects;

            public final class AccountKey {
                private final String tenant;
                private final String code;

                public AccountKey(String tenant, String code) {
                    this.tenant = Objects.requireNonNull(tenant);
                    this.code = Objects.requireNonNull(code);
                }

                @Override$CURSOR
            }
        """.trimIndent() + "\n"
        val res = runFim("S36", src, "AccountKey.java", "java", lengthMode = CompletionLengthMode.SMART)
        assertTrue(res.scopePlan.singleMemberBlock, "Expected singleMemberBlock = true for @Override")
        val methodCount = Regex("\\bpublic\\s+(?:boolean|int|String)\\s+(?:equals|hashCode|toString)\\s*\\(")
            .findAll(res.finalText)
            .count()
        assertEquals(1, methodCount, "Expected strictly 1 method under SMART @Override:\n${res.finalText}")
        compileJavaWithJavac("S36", listOf(JavaSourceSpec("AccountKey.java", res.spliced)))
        return res.ttftMs to "methods=$methodCount"
    }

    private fun s37ScopeLineJava(): Pair<Long, String> {
        val src = """
            public class LineModeMath {
                public static int safeAbsSum(int a, int b) {
                    int x = Math.abs(a);
                    int y = $CURSOR
                    return x + y;
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S37", src, "LineModeMath.java", "java", lengthMode = CompletionLengthMode.LINE)
        val nonEmpty = res.finalText.lines().count { it.trim().isNotEmpty() }
        assertEquals(1, nonEmpty, "LINE mode Java must emit strictly 1 line:\n${res.finalText}")
        compileJavaWithJavac("S37", listOf(JavaSourceSpec("LineModeMath.java", res.spliced)))
        return res.ttftMs to "lines=$nonEmpty"
    }

    private fun s38ScopeLineTs(): Pair<Long, String> {
        val src = """
            export function formatOrderTag(region: string, id: number): string {
              const cleanRegion = region.trim().toUpperCase();
              return $CURSOR
            }
        """.trimIndent() + "\n"
        val res = runFim("S38", src, "lineTag.ts", "typescript", lengthMode = CompletionLengthMode.LINE)
        val nonEmpty = res.finalText.lines().count { it.trim().isNotEmpty() }
        assertEquals(1, nonEmpty, "LINE mode TypeScript must emit strictly 1 line:\n${res.finalText}")
        return res.ttftMs to "lines=$nonEmpty"
    }

    private fun s39ScopeBlockJava(): Pair<Long, String> {
        val src = """
            import java.util.ArrayList;
            import java.util.List;

            public class ChunkSplitter {
                public static List<List<String>> chunk(List<String> items, int chunkSize) {
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S39", src, "ChunkSplitter.java", "java", lengthMode = CompletionLengthMode.BLOCK)
        assertEquals(CompletionGranularity.FULL_BLOCK, res.scopePlan.granularity)
        assertTrue("return" in res.finalText, "BLOCK mode must produce full method return:\n${res.finalText}")
        compileJavaWithJavac("S39", listOf(JavaSourceSpec("ChunkSplitter.java", res.spliced)))
        return res.ttftMs to "len=${res.finalText.length}"
    }

    // =========================================================================
    // Group F: Sequential Progression, Speculative Prefetch, Coalescer, Chat/C2C
    // =========================================================================

    private fun s40SeqStep1(): Pair<Long, String> {
        val res = runFim("S40", seqDocText, "OrderCheckoutFlow.java", "java")
        compileJavaWithJavac("S40", listOf(JavaSourceSpec("OrderCheckoutFlow.java", res.spliced)))
        // Prepare step 2 right before `return null;`
        val anchor = "        return null;"
        val idx = res.spliced.lastIndexOf(anchor)
        assertTrue(idx > 0)
        seqDocText = res.spliced.substring(0, idx) +
            "        // Step 2: compute subtotal from req.items() summing unitPrice * qty\n" +
            "        BigDecimal subtotal = $CURSOR\n" +
            res.spliced.substring(idx)
        return res.ttftMs to "step=1/4"
    }

    private fun s41SeqStep2(): Pair<Long, String> {
        val res = runFim("S41", seqDocText, "OrderCheckoutFlow.java", "java")
        compileJavaWithJavac("S41", listOf(JavaSourceSpec("OrderCheckoutFlow.java", res.spliced)))
        val anchor = "        return null;"
        val idx = res.spliced.lastIndexOf(anchor)
        assertTrue(idx > 0)
        seqDocText = res.spliced.substring(0, idx) +
            "        // Step 3: apply 10% discount when \"VIP\".equalsIgnoreCase(req.tier()), else BigDecimal.ZERO\n" +
            "        BigDecimal discount = $CURSOR\n" +
            res.spliced.substring(idx)
        return res.ttftMs to "step=2/4"
    }

    private fun s42SeqStep3(): Pair<Long, String> {
        val res = runFim("S42", seqDocText, "OrderCheckoutFlow.java", "java")
        compileJavaWithJavac("S42", listOf(JavaSourceSpec("OrderCheckoutFlow.java", res.spliced)))
        val anchor = "        return null;"
        val idx = res.spliced.lastIndexOf(anchor)
        assertTrue(idx > 0)
        seqDocText = res.spliced.substring(0, idx) +
            "        // Step 4: return CheckoutReceipt(req.orderId(), subtotal, discount, subtotal.subtract(discount))\n" +
            "        return $CURSOR\n" +
            res.spliced.substring(idx + anchor.length)
        return res.ttftMs to "step=3/4"
    }

    private fun s43SeqStep4(): Pair<Long, String> {
        val res = runFim("S43", seqDocText, "OrderCheckoutFlow.java", "java")
        compileJavaWithJavac("S43", listOf(JavaSourceSpec("OrderCheckoutFlow.java", res.spliced)))
        assertTrue("CheckoutReceipt" in res.spliced, "Final progressive build missing CheckoutReceipt")
        return res.ttftMs to "step=4/4"
    }

    private fun s44SpeculativePrefetch(): Pair<Long, String> {
        val docAfterInsert = """
            import java.math.BigDecimal;

            public class PrefetchOrderPricing {
                public BigDecimal computeTotal(BigDecimal unitPrice, int qty, BigDecimal taxRate) {
                    BigDecimal subtotal = unitPrice.multiply(BigDecimal.valueOf(qty));
                    return subtotal;
                }
            }
        """.trimIndent() + "\n"
        val inserted = "BigDecimal subtotal = unitPrice.multiply(BigDecimal.valueOf(qty));"
        val caretAfterInsert = docAfterInsert.indexOf(inserted) + inserted.length

        val plan = SpeculativePrefetchPlanner.planAfterInsertion(
            documentText = docAfterInsert,
            caretOffsetAfterInsert = caretAfterInsert,
            insertedText = inserted,
            languageId = "java",
            indentSize = 4,
            useTabs = false,
        )
        assertNotNull(plan, "[S44] SpeculativePrefetchPlanner returned null")
        plan!!

        val uri = "file:///workspace/ds-stress/S44/PrefetchOrderPricing.java"
        val vDoc = DocumentSnapshot(uri, "PrefetchOrderPricing.java", plan.virtualDocumentText, "java")
        val braceCtx = BraceReconciler.analyzeCursorBraceContext(vDoc, plan.virtualCaretOffset)
        val scopePlan = CompletionScopePlanner.plan(
            doc = vDoc,
            caretOffset = plan.virtualCaretOffset,
            braceCtx = braceCtx,
            mode = CompletionLengthMode.SMART,
            userMaxTokens = 96,
            multiLineEnabled = true,
        )
        val payload = PolyglotContextEngine.buildFIM(vDoc, plan.virtualCaretOffset)
        val cfg = baseTransportConfig(maxTokens = scopePlan.maxTokens, multiLine = scopePlan.multiLine, scopePlan = scopePlan)
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val t0 = System.currentTimeMillis()
        val raw = transport.evaluateFIM(payload.prompt, payload.suffix, cfg, "java", braceCtx)
        val totalMs = (System.currentTimeMillis() - t0).coerceAtLeast(1L)
        assertNotNull(raw, "[S44] speculative evaluateFIM returned null")
        assertTrue(raw!!.isNotBlank(), "[S44] speculative evaluateFIM returned blank")

        val cache = PrefixSlidingCache()
        val cacheModelKey = "${cfg.model}|${cfg.apiBase}|smart"
        val cacheKey = cache.cacheKey(payload.prompt, payload.suffix, cacheModelKey)
        cache.put(
            key = cacheKey,
            text = raw,
            model = cacheModelKey,
            uri = uri,
            line = plan.line,
            linePrefix = plan.linePrefix,
            suffixHead = plan.suffixHead,
        )

        val requestsAfterPrefetch = telemetry.snapshot().requests
        val typedPrefix = raw.takeWhile { it != '\n' }.take(3)
        val tHit0 = System.nanoTime()
        val fastHit: FastCacheHit? = if (typedPrefix.isNotEmpty() && typedPrefix.length < raw.length) {
            cache.getFastHit(cacheModelKey, uri, plan.line, plan.linePrefix + typedPrefix, plan.suffixHead)
        } else {
            cache.getFastHit(cacheModelKey, uri, plan.line, plan.linePrefix, plan.suffixHead)
        }
        val hitMs = (System.nanoTime() - tHit0) / 1_000_000.0

        assertNotNull(fastHit, "[S44] Speculative cache getFastHit missed")
        assertTrue(hitMs < 2.0, "[S44] Fast cache hit took ${hitMs}ms (expected < 2.0ms)")
        assertEquals(requestsAfterPrefetch, telemetry.snapshot().requests, "[S44] Fast hit made extra HTTP call")

        val cleaned = PostProcessor.cleanCompletion(raw, scopePlan.multiLine)
        val processed = PostProcessor.postProcessCompletion(
            cleaned = cleaned,
            doc = vDoc,
            caretOffset = plan.virtualCaretOffset,
            options = PostProcessOptions(multiLine = scopePlan.multiLine, scopePlan = scopePlan),
            braceCtx = braceCtx,
        )
        val spliced = plan.virtualDocumentText.substring(0, plan.virtualCaretOffset) +
            processed +
            plan.virtualDocumentText.substring(plan.virtualCaretOffset)
        compileJavaWithJavac("S44", listOf(JavaSourceSpec("PrefetchOrderPricing.java", spliced)))
        return telemetry.snapshot().lastTtftMs to String.format(Locale.ROOT, "fastHit=%.3fms prefetchMs=%d", hitMs, totalMs)
    }

    private fun s45LiveSseCoalescer(): Pair<Long, String> {
        val src = """
            import java.math.BigDecimal;

            public class CoalescerQuoteService {
                public static BigDecimal computeTotalWithTax(BigDecimal subtotal, BigDecimal taxRate) {
                    return subtotal.add(subtotal.multiply(taxRate));
                }

                public static BigDecimal quotePrice(BigDecimal subtotal, BigDecimal taxRate) {
                    // Call computeTotalWithTax(subtotal, taxRate)
                    BigDecimal total = $CURSOR
                    return total;
                }
            }
        """.trimIndent() + "\n"
        val caret = src.indexOf(CURSOR)
        val clean = src.removeRange(caret, caret + CURSOR.length)
        val uri = "file:///workspace/ds-stress/S45/CoalescerQuoteService.java"
        val doc = DocumentSnapshot(uri, "CoalescerQuoteService.java", clean, "java")
        val line = doc.positionAt(caret).line
        val payload = PolyglotContextEngine.buildFIM(doc, caret)
        val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, caret)
        val scopePlan = CompletionScopePlanner.plan(
            doc = doc,
            caretOffset = caret,
            braceCtx = braceCtx,
            mode = CompletionLengthMode.SMART,
            userMaxTokens = 96,
            multiLineEnabled = true,
        )
        val cfg = baseTransportConfig(maxTokens = scopePlan.maxTokens, multiLine = scopePlan.multiLine, scopePlan = scopePlan)
        val modelKey = "${cfg.model}|${cfg.apiBase}|smart"
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val coalescer = InFlightCompletionCoalescer(orphanGraceMs = 1500L)
        val cancelFlag = AtomicBoolean(false)
        val adoptFinishedLatch = CountDownLatch(1)

        try {
            val reg = coalescer.register(
                model = modelKey,
                uri = uri,
                line = line,
                linePrefix = payload.linePrefix,
                suffixHead = payload.suffixHead,
                cancelRequest = { cancelFlag.set(true) },
            )
            val streamFuture = CompletableFuture.supplyAsync {
                var raw: String? = null
                try {
                    raw = transport.evaluateFIM(
                        prompt = payload.prompt,
                        suffix = payload.suffix,
                        cfg = cfg,
                        languageId = "java",
                        braceCtx = braceCtx,
                        isCancelled = { cancelFlag.get() },
                    )
                } finally {
                    adoptFinishedLatch.await(3, TimeUnit.SECONDS)
                    reg.complete(raw)
                }
                raw
            }

            // Wait for SSE stream to start producing TTFT sample, then simulate rapid keystroke adoption
            val waitDeadline = System.currentTimeMillis() + 5_000L
            while (!telemetry.snapshot().hasTtftSample && System.currentTimeMillis() < waitDeadline) {
                Thread.sleep(5L)
            }
            val typedExtra = "compute"
            val adopted = coalescer.tryAdopt(
                model = modelKey,
                uri = uri,
                line = line,
                linePrefix = payload.linePrefix + typedExtra,
                suffixHead = payload.suffixHead,
            )
            adoptFinishedLatch.countDown()

            assertNotNull(adopted, "[S45] Coalescer tryAdopt returned null while live SSE stream active")
            adopted!!
            assertEquals(typedExtra, adopted.typedExtra)
            val adoptedRaw = adopted.future.get(30, TimeUnit.SECONDS)
            val primaryRaw = streamFuture.get(30, TimeUnit.SECONDS)
            assertNotNull(adoptedRaw, "[S45] Adopted future completed with null")
            assertEquals(primaryRaw, adoptedRaw, "[S45] Adopted result differed from primary SSE result")
            assertEquals(1L, telemetry.snapshot().requests, "[S45] Coalescing should use strictly 1 HTTP request")
            adopted.detach()

            val effectiveRemainder = if (adoptedRaw!!.startsWith(typedExtra)) {
                val offsetAfterTyped = caret + typedExtra.length
                val docWithTyped = clean.substring(0, caret) + typedExtra + clean.substring(caret)
                val typedSnap = DocumentSnapshot(uri, "CoalescerQuoteService.java", docWithTyped, "java")
                val cleaned = PostProcessor.cleanCompletion(adoptedRaw.substring(typedExtra.length), scopePlan.multiLine)
                val processed = PostProcessor.postProcessCompletion(
                    cleaned = cleaned,
                    doc = typedSnap,
                    caretOffset = offsetAfterTyped,
                    options = PostProcessOptions(multiLine = scopePlan.multiLine, scopePlan = scopePlan),
                    braceCtx = BraceReconciler.analyzeCursorBraceContext(typedSnap, offsetAfterTyped),
                )
                docWithTyped.substring(0, offsetAfterTyped) + processed + docWithTyped.substring(offsetAfterTyped)
            } else {
                val cleaned = PostProcessor.cleanCompletion(adoptedRaw, scopePlan.multiLine)
                val processed = PostProcessor.postProcessCompletion(
                    cleaned = cleaned,
                    doc = doc,
                    caretOffset = caret,
                    options = PostProcessOptions(multiLine = scopePlan.multiLine, scopePlan = scopePlan),
                    braceCtx = braceCtx,
                )
                clean.substring(0, caret) + processed + clean.substring(caret)
            }
            compileJavaWithJavac("S45", listOf(JavaSourceSpec("CoalescerQuoteService.java", effectiveRemainder)))
            return telemetry.snapshot().lastTtftMs to "coalesced=true reqs=1 ttftSample=${telemetry.snapshot().hasTtftSample}"
        } finally {
            adoptFinishedLatch.countDown()
            coalescer.cancelAll()
        }
    }

    private fun s46InlineTransformRefactor(): Pair<Long, String> {
        val fixture = """
            import java.math.BigDecimal;
            import java.util.ArrayList;
            import java.util.List;

            public class PaidRevenueFilter {
                public record Invoice(String id, boolean paid, BigDecimal amount) {}

            $SEL_OPEN    public List<BigDecimal> extractLargePaidAmounts(List<Invoice> invoices, BigDecimal minAmount) {
                    List<BigDecimal> out = new ArrayList<>();
                    if (invoices == null) return out;
                    for (int i = 0; i < invoices.size(); i++) {
                        Invoice inv = invoices.get(i);
                        if (inv != null && inv.paid() && inv.amount() != null && inv.amount().compareTo(minAmount) >= 0) {
                            out.add(inv.amount());
                        }
                    }
                    return out;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"
        val (afterText, ttftMs) = runInlineTransform(
            testId = "S46",
            tier = ThinkingLevel.FAST,
            languageId = "java",
            fileName = "PaidRevenueFilter.java",
            fixture = fixture,
            instruction = "Refactor this method to use Java Stream API while preserving null safety and exact signature",
        )
        assertTrue(".stream()" in afterText, "[S46] Expected Stream API refactor:\n$afterText")
        compileJavaWithJavac("S46", listOf(JavaSourceSpec("PaidRevenueFilter.java", afterText)))
        return ttftMs to "len=${afterText.length}"
    }

    private fun s47InlineTransformBugFix(): Pair<Long, String> {
        val fixture = """
            import java.util.List;

            public class ExpiredTokenCleaner {
                public record TokenRow(String id, boolean expired) {}

            $SEL_OPEN    public int removeExpired(List<TokenRow> rows) {
                    int count = 0;
                    for (TokenRow row : rows) {
                        if (row.expired()) {
                            rows.remove(row);
                            count++;
                        }
                    }
                    return count;
                }$SEL_CLOSE
            }
        """.trimIndent() + "\n"
        val (afterText, ttftMs) = runInlineTransform(
            testId = "S47",
            tier = ThinkingLevel.LOW,
            languageId = "java",
            fileName = "ExpiredTokenCleaner.java",
            fixture = fixture,
            instruction = "Fix the ConcurrentModificationException bug while keeping the exact method signature and return count",
        )
        assertFalse(
            Regex("for\\s*\\(\\s*TokenRow\\s+\\w+\\s*:\\s*rows\\s*\\)[\\s\\S]*?rows\\.remove\\s*\\(").containsMatchIn(afterText),
            "[S47] ConcurrentModificationException loop still present:\n$afterText",
        )
        compileJavaWithJavac("S47", listOf(JavaSourceSpec("ExpiredTokenCleaner.java", afterText)))
        return ttftMs to "len=${afterText.length}"
    }

    private fun s48CommentToCodeSpring(): Pair<Long, String> {
        val src = """
            package com.acme.validation;

            import java.math.BigDecimal;
            import org.springframework.stereotype.Service;

            @Service
            public class CreditLimitValidator {
                // 校验客户授信额度：如果 limit 为 null 或 <= 0 抛出 IllegalArgumentException，否则返回 requested.compareTo(limit) <= 0
                public boolean isWithinLimit(BigDecimal requested, BigDecimal limit) {
                    // 若 requested 为 null 返回 false；若 limit 为 null 或 <= 0 抛出 IllegalArgumentException；否则返回 requested <= limit
                    $CURSOR
                }
            }
        """.trimIndent() + "\n"
        val res = runFim("S48", src, "CreditLimitValidator.java", "java")
        assertTrue(res.isCommentRoute, "[S48] Expected REQUEST_COMMENT_TO_CODE route")
        assertTrue("IllegalArgumentException" in res.finalText, "[S48] Missing IllegalArgumentException:\n${res.finalText}")
        compileJavaWithJavac("S48", listOf(JavaSourceSpec("CreditLimitValidator.java", res.spliced)), includeEnterpriseStubs = true)
        return res.ttftMs to "route=C2C len=${res.finalText.length}"
    }

    // =========================================================================
    // Core Pipelines & Compiler/Syntax Harnesses
    // =========================================================================

    private fun runScenario(id: String, group: String, block: () -> Pair<Long, String>): ScenarioOutcome {
        val t0 = System.currentTimeMillis()
        return try {
            val (ttftMs, detail) = block()
            val totalMs = (System.currentTimeMillis() - t0).coerceAtLeast(1L)
            ScenarioOutcome(
                id = id,
                group = group,
                passed = true,
                ttftMs = ttftMs,
                totalMs = totalMs,
                detail = detail,
            )
        } catch (t: Throwable) {
            val totalMs = (System.currentTimeMillis() - t0).coerceAtLeast(1L)
            ScenarioOutcome(
                id = id,
                group = group,
                passed = false,
                ttftMs = -1L,
                totalMs = totalMs,
                detail = "failed",
                failureMessage = "${t.javaClass.simpleName}: ${t.message}",
            )
        }
    }

    private fun runFim(
        testId: String,
        srcWithCursor: String,
        fileName: String,
        languageId: String,
        contextOpts: ContextOptions = ContextOptions(),
        neighbors: List<NeighborFileSnapshot> = emptyList(),
        recentEdits: List<RecentEdit> = emptyList(),
        psiTypeContext: String = "",
        psiScopeOverride: String? = null,
        psiOutlineOverride: String? = null,
        lengthMode: CompletionLengthMode = CompletionLengthMode.SMART,
        isDirectCall: Boolean = false,
    ): FimResult {
        val normWithCursor = PostProcessor.normalizeForIdeaDocument(srcWithCursor)
        val caretOffset = normWithCursor.indexOf(CURSOR)
        assertTrue(caretOffset >= 0, "[$testId] missing $CURSOR marker")
        val cleanText = normWithCursor.removeRange(caretOffset, caretOffset + CURSOR.length)
        val doc = DocumentSnapshot(
            uri = "file:///workspace/ds-stress/$testId/$fileName",
            fileName = fileName,
            text = cleanText,
            languageId = languageId,
        )
        assertFalse(PolyglotContextEngine.shouldSkip(doc, caretOffset, contextOpts), "[$testId] shouldSkip unexpectedly true")

        val braceCtx = BraceReconciler.analyzeCursorBraceContext(doc, caretOffset)
        val payload = PolyglotContextEngine.buildFIM(
            doc = doc,
            caretOffset = caretOffset,
            opts = contextOpts,
            neighbors = neighbors,
            recentEdits = recentEdits,
            psiTypeContext = psiTypeContext,
            psiScopeOverride = psiScopeOverride,
            psiOutlineOverride = psiOutlineOverride,
        )
        val isComment = PolyglotContextEngine.isCommentBlock(doc, caretOffset, contextOpts)
        val scopePlan = CompletionScopePlanner.plan(
            doc = doc,
            caretOffset = caretOffset,
            braceCtx = braceCtx,
            isComment = isComment,
            isDirectCall = isDirectCall,
            mode = lengthMode,
            userMaxTokens = 160,
            multiLineEnabled = contextOpts.multiLine,
        )
        val cfg = baseTransportConfig(
            maxTokens = scopePlan.maxTokens,
            multiLine = scopePlan.multiLine,
            scopePlan = scopePlan,
        )

        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val startMs = System.currentTimeMillis()
        var rawOut = ""
        var finalText = ""
        var usedCommentRoute = false

        if (isComment) {
            val chatRaw = transport.requestCommentToCode(doc, caretOffset, cfg, braceCtx)
            if (!chatRaw.isNullOrBlank()) {
                val cleaned = PostProcessor.cleanCompletion(chatRaw, true)
                var processed = PostProcessor.postProcessCompletion(
                    cleaned = cleaned,
                    doc = doc,
                    caretOffset = caretOffset,
                    options = PostProcessOptions(multiLine = true, replacePartialWord = false, scopePlan = scopePlan),
                    braceCtx = braceCtx,
                )
                if (processed.isNotBlank()) {
                    val pos = doc.positionAt(caretOffset)
                    val curLine = doc.lineAt(pos.line)
                    val beforeOnLine = curLine.substring(0, pos.character.coerceIn(0, curLine.length))
                    processed = if (beforeOnLine.trim().isNotEmpty() && !processed.startsWith("\n")) {
                        val curIndent = curLine.takeWhile { it == ' ' || it == '\t' }
                        "\n$curIndent$processed"
                    } else {
                        val commentIndent = PolyglotContextEngine.getPrecedingCommentIndent(doc, caretOffset)
                        PostProcessor.alignCommentBlockToPrecedingIndent(processed, doc, caretOffset, commentIndent)
                    }
                    rawOut = chatRaw
                    finalText = PostProcessor.normalizeForIdeaDocument(processed)
                    usedCommentRoute = true
                }
            }
        }

        if (finalText.isEmpty()) {
            val fimRaw = transport.evaluateFIM(
                prompt = payload.prompt,
                suffix = payload.suffix,
                cfg = cfg,
                languageId = doc.languageId,
                braceCtx = braceCtx,
            )
            assertNotNull(fimRaw, "[$testId] evaluateFIM returned null")
            rawOut = fimRaw!!
            val cleaned = PostProcessor.cleanCompletion(rawOut, cfg.multiLine)
            val processed = PostProcessor.postProcessCompletion(
                cleaned = cleaned,
                doc = doc,
                caretOffset = caretOffset,
                options = PostProcessOptions(multiLine = cfg.multiLine, replacePartialWord = false, scopePlan = scopePlan),
                braceCtx = braceCtx,
            )
            finalText = PostProcessor.normalizeForIdeaDocument(processed)
        }

        val totalMs = (System.currentTimeMillis() - startMs).coerceAtLeast(1L)
        val snap = telemetry.snapshot()
        assertCleanTextInvariants(testId, finalText)
        assertNoLineEcho(testId, finalText, cleanText, caretOffset)

        val spliced = cleanText.substring(0, caretOffset) + finalText + cleanText.substring(caretOffset)
        assertCleanTextInvariants(testId, spliced)
        assertBalancedBrackets(testId, spliced, doc.languageId)

        return FimResult(
            doc = doc,
            caretOffset = caretOffset,
            payload = payload,
            scopePlan = scopePlan,
            rawOutput = rawOut,
            finalText = finalText,
            spliced = spliced,
            isCommentRoute = usedCommentRoute,
            ttftMs = if (snap.hasTtftSample) snap.lastTtftMs else -1L,
            totalMs = totalMs,
            telemetry = telemetry,
        )
    }

    private fun runInlineTransform(
        testId: String,
        tier: ThinkingLevel,
        languageId: String,
        fileName: String,
        fixture: String,
        instruction: String,
    ): Pair<String, Long> {
        val norm = PostProcessor.normalizeForIdeaDocument(fixture)
        val selStart = norm.indexOf(SEL_OPEN)
        assertTrue(selStart >= 0, "[$testId] missing $SEL_OPEN")
        val withoutOpen = norm.removeRange(selStart, selStart + SEL_OPEN.length)
        val selEnd = withoutOpen.indexOf(SEL_CLOSE)
        assertTrue(selEnd >= 0, "[$testId] missing $SEL_CLOSE")
        val cleanDoc = withoutOpen.removeRange(selEnd, selEnd + SEL_CLOSE.length)

        val selectedCode = cleanDoc.substring(selStart, selEnd)
        val prefix = cleanDoc.substring(maxOf(0, selStart - 6000), selStart)
        val suffix = cleanDoc.substring(selEnd, minOf(cleanDoc.length, selEnd + 2500))
        val (sysMsg, usrMsg) = DeepSeekTransport.buildInlineEditPrompts(
            languageId = languageId,
            fileName = fileName,
            instruction = instruction,
            selectedCode = selectedCode,
            prefixContext = prefix,
            suffixContext = suffix,
            isBlockSelection = true,
            hasTrailingCodeOnLine = false,
        )
        val telemetry = DsTelemetry()
        val transport = DeepSeekTransport(telemetry)
        val cfg = baseTransportConfig(maxTokens = 4096, timeoutMs = 45000, chatThinking = tier)
        val raw = transport.requestChat(
            systemMsg = sysMsg,
            userMsg = usrMsg,
            cfg = cfg,
            channel = RequestChannel.COMMAND,
            maxTokensOverride = 4096,
            timeoutMsOverride = 45000,
            disableStop = true,
        )
        assertNotNull(raw, "[$testId] requestChat returned null")
        val cleaned = PostProcessor.cleanTransformOutput(
            raw = raw!!,
            selectedText = selectedCode,
            isBlockSelection = true,
            languageId = languageId,
            hasTrailingCodeOnLine = false,
        )
        assertCleanTextInvariants(testId, cleaned)
        val afterText = cleanDoc.substring(0, selStart) + cleaned + cleanDoc.substring(selEnd)
        assertBalancedBrackets(testId, afterText, languageId)
        val snap = telemetry.snapshot()
        return afterText to (if (snap.hasTtftSample) snap.lastTtftMs else -1L)
    }

    private fun baseTransportConfig(
        modelOverride: String = discoveredTargetModel.ifBlank { model },
        maxTokens: Int = 160,
        multiLine: Boolean = true,
        timeoutMs: Int = 30000,
        chatThinking: ThinkingLevel = ThinkingLevel.FAST,
        scopePlan: CompletionScopePlan? = null,
    ): TransportConfig = TransportConfig(
        apiBase = apiBase,
        apiKey = apiKey,
        model = modelOverride,
        maxTokens = maxTokens,
        temperature = 0.0,
        timeoutMs = timeoutMs,
        multiLine = multiLine,
        stopTokens = emptyList(),
        chatThinking = chatThinking.value,
        chatMaxTokens = 0,
        scopePlan = scopePlan,
    )

    private fun assertCleanTextInvariants(testId: String, text: String) {
        assertTrue(text.isNotBlank(), "[$testId] output must not be blank")
        assertFalse('\r' in text, "[$testId] LF invariant violated")
        assertFalse('\uFFFD' in text, "[$testId] mojibake '\\uFFFD' detected")
        assertFalse(RE_LEAK_DSML.containsMatchIn(text), "[$testId] leaked DSML token in:\n$text")
        assertFalse(RE_LEAK_FIM.containsMatchIn(text), "[$testId] leaked FIM token in:\n$text")
        assertFalse(RE_LEAK_EOF.containsMatchIn(text), "[$testId] leaked <|endoftext|> token")
        assertFalse(RE_LEAK_CURSOR.containsMatchIn(text), "[$testId] leaked <cursor> tag")
        assertFalse("```" in text, "[$testId] leaked markdown fence in:\n$text")
        assertFalse(RE_LEAK_WRAPPER.containsMatchIn(text), "[$testId] leaked wrapper tag in:\n$text")
    }

    private fun assertBalancedBrackets(testId: String, source: String, languageId: String) {
        val normLang = DsConstants.normalizeLanguageId(languageId)
        if (normLang !in DsConstants.BRACE_LANGS) return
        val scan = CodeLexer.scanCodeBrackets(source, normLang)
        assertEquals(0, scan.braceDelta, "[$testId] unbalanced braces (${scan.braceDelta}):\n$source")
        assertEquals(0, scan.parenDelta, "[$testId] unbalanced parens (${scan.parenDelta}):\n$source")
        assertEquals(0, scan.bracketDelta, "[$testId] unbalanced brackets (${scan.bracketDelta}):\n$source")
        assertTrue(scan.minBraceDepth >= 0, "[$testId] negative brace depth (${scan.minBraceDepth}):\n$source")
        assertFalse(scan.unterminatedString, "[$testId] unterminated string/template/regex:\n$source")
        assertFalse(scan.endState.inBlockComment, "[$testId] unterminated block comment:\n$source")
    }

    private fun assertNoLineEcho(testId: String, finalText: String, cleanText: String, caretOffset: Int) {
        val before = cleanText.substring(0, caretOffset)
        val linePrefixTrim = before.substringAfterLast('\n').trim()
        if (linePrefixTrim.length >= 6) {
            assertFalse(
                finalText.trimStart().startsWith(linePrefixTrim),
                "[$testId] completion echoed prefix '$linePrefixTrim':\n$finalText",
            )
        }
        val prevNonBlank = before.lines().dropLast(1).lastOrNull { it.trim().length >= 12 }?.trim()
        val firstOutLine = finalText.lines().firstOrNull { it.trim().isNotEmpty() }?.trim()
        if (prevNonBlank != null && firstOutLine != null) {
            assertFalse(
                firstOutLine == prevNonBlank,
                "[$testId] completion echoed preceding line '$prevNonBlank':\n$finalText",
            )
        }
    }

    private fun assertLargeWindowInvariants(testId: String, res: FimResult, minBytes: Int, maxBytes: Int) {
        val len = res.doc.text.length
        assertTrue(len in minBytes..maxBytes, "[$testId] expected file in $minBytes..$maxBytes, got $len")
        assertTrue(res.payload.prompt.length <= 8000, "[$testId] prompt exceeded 8000 chars: ${res.payload.prompt.length}")
        assertTrue(res.payload.suffix.length <= 2500, "[$testId] suffix exceeded 2500 chars: ${res.payload.suffix.length}")
        assertTrue(res.payload.prompt.contains("// 符号:"), "[$testId] missing symbol outline")
        assertTrue(res.payload.prompt.contains("// 相关类型:"), "[$testId] missing PSI type context")
        assertTrue(res.payload.prompt.contains("// 作用域:"), "[$testId] missing scope chain")
    }

    private fun compileJavaWithJavac(
        testId: String,
        files: List<JavaSourceSpec>,
        includeEnterpriseStubs: Boolean = false,
    ) {
        val tmpDir = Files.createTempDirectory("ds-stress-javac-")
        try {
            val srcRoot = tmpDir.resolve("src")
            val outRoot = tmpDir.resolve("out")
            Files.createDirectories(srcRoot)
            Files.createDirectories(outRoot)

            val allSpecs = ArrayList<JavaSourceSpec>(files.size + if (includeEnterpriseStubs) ENTERPRISE_JAVA_STUBS.size else 0)
            if (includeEnterpriseStubs) {
                allSpecs.addAll(ENTERPRISE_JAVA_STUBS)
            }
            for (f in files) {
                val prepared = if (includeEnterpriseStubs) applyLombokStubsForJavac(f.source) else f.source
                allSpecs.add(JavaSourceSpec(f.fileName, prepared))
            }

            val writtenFiles = ArrayList<File>(allSpecs.size)
            for (spec in allSpecs) {
                val pkgMatch = RE_JAVA_PACKAGE.find(spec.source)
                val targetDir = if (pkgMatch != null) {
                    srcRoot.resolve(pkgMatch.groupValues[1].replace('.', '/'))
                } else {
                    srcRoot
                }
                Files.createDirectories(targetDir)
                val javaPath = targetDir.resolve(spec.fileName)
                Files.writeString(javaPath, spec.source, StandardCharsets.UTF_8)
                writtenFiles.add(javaPath.toFile())
            }

            val systemCompiler = ToolProvider.getSystemJavaCompiler()
            if (systemCompiler != null) {
                val diagnostics = DiagnosticCollector<JavaFileObject>()
                val ok = systemCompiler.getStandardFileManager(diagnostics, Locale.ROOT, StandardCharsets.UTF_8).use { fm ->
                    val units = fm.getJavaFileObjectsFromFiles(writtenFiles)
                    val options = listOf("-proc:none", "-encoding", "UTF-8", "-d", outRoot.toString())
                    systemCompiler.getTask(null, fm, diagnostics, options, null, units).call()
                }
                val errors = diagnostics.diagnostics
                    .filter { it.kind == Diagnostic.Kind.ERROR }
                    .map { d -> "${d.source?.name ?: "?"}:${d.lineNumber}: ${d.getMessage(Locale.ROOT)}" }
                assertTrue(
                    ok == true && errors.isEmpty(),
                    "[$testId] javac compilation failed:\n${errors.joinToString("\n")}\n" +
                        files.joinToString("\n====\n") { "// ${it.fileName}\n${it.source}" },
                )
            } else {
                val javacExe = resolveJavacExecutable()
                val cmd = ArrayList<String>(6 + writtenFiles.size)
                cmd.add(javacExe)
                cmd.add("-proc:none")
                cmd.add("-encoding")
                cmd.add("UTF-8")
                cmd.add("-d")
                cmd.add(outRoot.toString())
                for (wf in writtenFiles) {
                    cmd.add(wf.absolutePath)
                }
                val pb = ProcessBuilder(cmd)
                pb.redirectErrorStream(true)
                val proc = pb.start()
                val out = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val finished = proc.waitFor(30, TimeUnit.SECONDS)
                if (!finished) {
                    proc.destroyForcibly()
                    error("[$testId] javac executable timed out")
                }
                assertEquals(
                    0,
                    proc.exitValue(),
                    "[$testId] javac compilation failed (exit=${proc.exitValue()}):\n$out\n" +
                        files.joinToString("\n====\n") { "// ${it.fileName}\n${it.source}" },
                )
            }
        } finally {
            deleteTempDirQuietly(tmpDir)
        }
    }

    private fun resolveJavacExecutable(): String {
        val isWin = System.getProperty("os.name").lowercase(Locale.ROOT).contains("win")
        val exe = if (isWin) "javac.exe" else "javac"
        val candidates = mutableListOf<Path>()
        System.getProperty("java.home")?.takeIf { it.isNotBlank() }?.let { jh ->
            val p = Path.of(jh)
            candidates.add(p.resolve("bin").resolve(exe))
            p.parent?.let { candidates.add(it.resolve("bin").resolve(exe)) }
        }
        System.getenv("JAVA_HOME")?.takeIf { it.isNotBlank() }?.let { jh ->
            candidates.add(Path.of(jh, "bin", exe))
        }
        for (c in candidates) {
            if (Files.isRegularFile(c)) return c.toAbsolutePath().toString()
        }
        return exe
    }

    /**
     * Synthesizes minimal Lombok boilerplate (@Slf4j log field, @RequiredArgsConstructor final-field constructor,
     * and missing @Data/@Value getters) ONLY for `javac -proc:none` verification without altering any completion body.
     */
    private fun applyLombokStubsForJavac(source: String): String {
        val hasSlf4j = "@Slf4j" in source
        val hasReqArgs = "@RequiredArgsConstructor" in source
        val hasDataOrValue = "@Data" in source || "@Value" in source
        if (!hasSlf4j && !hasReqArgs && !hasDataOrValue) return source

        val classMatch = Regex("(?:public\\s+)?class\\s+([A-Za-z_][\\w]*)[^{]*\\{").find(source) ?: return source
        val className = classMatch.groupValues[1]
        val openBraceIdx = classMatch.range.last

        val injections = StringBuilder()
        if (hasSlf4j && !Regex("\\bLogger\\s+log\\b").containsMatchIn(source)) {
            injections.append("\n    private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(")
                .append(className)
                .append(".class);")
        }

        val finalFields = mutableListOf<Pair<String, String>>()
        val allFields = mutableListOf<Pair<String, String>>()
        val fieldRegex = Regex("^\\s*(private\\s+)?(final\\s+)?([A-Za-z_][\\w.<>, ?\\[\\]$]*?)\\s+([A-Za-z_][\\w]*)\\s*;\\s*$")
        val scan = CodeLexer.scanCodeBrackets(source, "java")
        val lines = source.lines()
        var depth = 0
        for (idx in lines.indices) {
            val line = lines[idx]
            if (depth == 1) {
                val m = fieldRegex.matchEntire(line)
                if (m != null) {
                    val isPrivate = m.groupValues[1].isNotBlank()
                    val isFinal = m.groupValues[2].isNotBlank()
                    val type = m.groupValues[3].trim()
                    val name = m.groupValues[4].trim()
                    if (type !in setOf("return", "package", "import", "throw", "yield", "assert")) {
                        allFields.add(type to name)
                        if ((isPrivate && isFinal) || "@Value" in source) {
                            finalFields.add(type to name)
                        }
                    }
                }
            }
            depth += scan.lineMetrics.getOrNull(idx)?.braceDelta ?: 0
        }

        if (hasReqArgs && finalFields.isNotEmpty() && !Regex("\\b$className\\s*\\(").containsMatchIn(source)) {
            val params = finalFields.joinToString(", ") { (t, n) -> "$t $n" }
            val assigns = finalFields.joinToString(" ") { (_, n) -> "this.$n = $n;" }
            injections.append("\n    public ").append(className).append("(").append(params).append(") { ")
                .append(assigns).append(" }")
        }

        if (hasDataOrValue) {
            for ((type, name) in allFields) {
                val cap = name.replaceFirstChar { it.uppercase(Locale.ROOT) }
                val getterName = if (type == "boolean") "is$cap" else "get$cap"
                if (!Regex("\\b$getterName\\s*\\(").containsMatchIn(source)) {
                    injections.append("\n    public ").append(type).append(" ").append(getterName)
                        .append("() { return this.").append(name).append("; }")
                }
            }
        }

        if (injections.isEmpty()) return source
        return source.substring(0, openBraceIdx + 1) + injections.toString() + source.substring(openBraceIdx + 1)
    }

    private fun verifyPythonIfAvailable(testId: String, fileName: String, source: String) {
        val cmd = pythonCmd ?: return
        val tmpDir = Files.createTempDirectory("ds-stress-py-")
        try {
            val pyFile = tmpDir.resolve(fileName)
            Files.writeString(pyFile, source, StandardCharsets.UTF_8)
            val pb = ProcessBuilder(cmd, "-m", "py_compile", pyFile.toString())
            pb.redirectErrorStream(true)
            pb.environment()["PYTHONIOENCODING"] = "UTF-8"
            val proc = pb.start()
            val out = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            val finished = proc.waitFor(20, TimeUnit.SECONDS)
            if (!finished) {
                proc.destroyForcibly()
                error("[$testId] python -m py_compile timed out")
            }
            assertEquals(0, proc.exitValue(), "[$testId] py_compile failed:\n$out\n$source")
        } finally {
            deleteTempDirQuietly(tmpDir)
        }
    }

    private fun verifyJsWithNodeIfAvailable(testId: String, fileName: String, source: String) {
        val cmd = nodeCmd ?: return
        val tmpDir = Files.createTempDirectory("ds-stress-js-")
        try {
            val jsFile = tmpDir.resolve(fileName)
            Files.writeString(jsFile, source, StandardCharsets.UTF_8)
            val pb = ProcessBuilder(cmd, "--check", jsFile.toString())
            pb.redirectErrorStream(true)
            val proc = pb.start()
            val out = proc.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            val finished = proc.waitFor(20, TimeUnit.SECONDS)
            if (!finished) {
                proc.destroyForcibly()
                error("[$testId] node --check timed out")
            }
            assertEquals(0, proc.exitValue(), "[$testId] node --check failed:\n$out\n$source")
        } finally {
            deleteTempDirQuietly(tmpDir)
        }
    }

    private fun findToolOnPath(names: List<String>, probeArgs: List<String>): String? {
        for (name in names) {
            try {
                val proc = ProcessBuilder(listOf(name) + probeArgs)
                    .redirectErrorStream(true)
                    .start()
                if (proc.waitFor(5, TimeUnit.SECONDS) && proc.exitValue() == 0) {
                    return name
                }
                proc.destroyForcibly()
            } catch (_: Throwable) {
            }
        }
        return null
    }

    private fun deleteTempDirQuietly(dir: Path) {
        if (!Files.exists(dir)) return
        dir.toFile().deleteRecursively()
        assertFalse(Files.exists(dir), "Failed to clean up temp dir: $dir")
    }

    private fun buildSpringFillerMethods(count: Int, prefix: String): String {
        val sb = StringBuilder(count * 225)
        for (i in 1..count) {
            sb.append("    public int ").append(prefix).append(i).append("(int value, int factor) {\n")
            sb.append("        int normalized = Math.max(0, value);\n")
            sb.append("        int weighted = normalized * Math.max(1, factor) + ").append(i).append(";\n")
            sb.append("        return weighted > 0 ? weighted : 0;\n")
            sb.append("    }\n\n")
        }
        return sb.toString()
    }

    private fun percentileLong(sorted: List<Long>, p: Double): Long {
        if (sorted.isEmpty()) return 0L
        val idx = ((sorted.size - 1) * p).toInt().coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }

    private fun resolveConfig(sysProp: String, envVar: String, defaultVal: String): String =
        System.getProperty(sysProp)?.takeIf { it.isNotBlank() }
            ?: System.getenv(envVar)?.takeIf { it.isNotBlank() }
            ?: defaultVal

    companion object {
        private const val CURSOR = "§"
        private const val SEL_OPEN = "⟦SEL⟧"
        private const val SEL_CLOSE = "⟦/SEL⟧"

        private val RE_JAVA_PACKAGE = Regex("^\\s*package\\s+([\\w.]+)\\s*;", RegexOption.MULTILINE)
        private val RE_LEAK_DSML = Regex("</?[\\uFF5C|]*DSML|[\\uFF5C|]+DSML|<\\uFF5C|\\uFF5C>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_FIM = Regex("<\\uFF5Cfim[\\u2581_](?:begin|hole|end)\\uFF5C>|<\\|fim_(?:prefix|middle|suffix)\\|>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_EOF = Regex("<\\|endoftext\\|>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_CURSOR = Regex("</?cursor>", RegexOption.IGNORE_CASE)
        private val RE_LEAK_WRAPPER = Regex("</?(?:SELECTED_CODE|TARGET_CODE)>", RegexOption.IGNORE_CASE)

        private val ENTERPRISE_JAVA_STUBS: List<JavaSourceSpec> = listOf(
            JavaSourceSpec("Data.java", "package lombok; public @interface Data {}"),
            JavaSourceSpec("Value.java", "package lombok; public @interface Value {}"),
            JavaSourceSpec("Builder.java", "package lombok; public @interface Builder {}"),
            JavaSourceSpec("RequiredArgsConstructor.java", "package lombok; public @interface RequiredArgsConstructor {}"),
            JavaSourceSpec("AllArgsConstructor.java", "package lombok; public @interface AllArgsConstructor {}"),
            JavaSourceSpec("NoArgsConstructor.java", "package lombok; public @interface NoArgsConstructor {}"),
            JavaSourceSpec("Getter.java", "package lombok; public @interface Getter {}"),
            JavaSourceSpec("Setter.java", "package lombok; public @interface Setter {}"),
            JavaSourceSpec("Slf4j.java", "package lombok.extern.slf4j; public @interface Slf4j {}"),
            JavaSourceSpec(
                "Logger.java",
                """
                package org.slf4j;
                public interface Logger {
                    void trace(String msg, Object... args);
                    void debug(String msg, Object... args);
                    void info(String msg, Object... args);
                    void warn(String msg, Object... args);
                    void error(String msg, Object... args);
                }
                """.trimIndent(),
            ),
            JavaSourceSpec(
                "LoggerFactory.java",
                """
                package org.slf4j;
                public final class LoggerFactory {
                    private static final Logger NOOP = new Logger() {
                        public void trace(String msg, Object... args) {}
                        public void debug(String msg, Object... args) {}
                        public void info(String msg, Object... args) {}
                        public void warn(String msg, Object... args) {}
                        public void error(String msg, Object... args) {}
                    };
                    public static Logger getLogger(Class<?> clazz) { return NOOP; }
                    public static Logger getLogger(String name) { return NOOP; }
                }
                """.trimIndent(),
            ),
            JavaSourceSpec("Service.java", "package org.springframework.stereotype; public @interface Service { String value() default \"\"; }"),
            JavaSourceSpec("Repository.java", "package org.springframework.stereotype; public @interface Repository { String value() default \"\"; }"),
            JavaSourceSpec("Component.java", "package org.springframework.stereotype; public @interface Component { String value() default \"\"; }"),
            JavaSourceSpec("Transactional.java", "package org.springframework.transaction.annotation; public @interface Transactional { boolean readOnly() default false; }"),
            JavaSourceSpec("RestController.java", "package org.springframework.web.bind.annotation; public @interface RestController {}"),
            JavaSourceSpec("RequestMapping.java", "package org.springframework.web.bind.annotation; public @interface RequestMapping { String value() default \"\"; }"),
            JavaSourceSpec("GetMapping.java", "package org.springframework.web.bind.annotation; public @interface GetMapping { String value() default \"\"; }"),
            JavaSourceSpec("PostMapping.java", "package org.springframework.web.bind.annotation; public @interface PostMapping { String value() default \"\"; }"),
            JavaSourceSpec("PutMapping.java", "package org.springframework.web.bind.annotation; public @interface PutMapping { String value() default \"\"; }"),
            JavaSourceSpec("DeleteMapping.java", "package org.springframework.web.bind.annotation; public @interface DeleteMapping { String value() default \"\"; }"),
            JavaSourceSpec("PathVariable.java", "package org.springframework.web.bind.annotation; public @interface PathVariable { String value() default \"\"; }"),
            JavaSourceSpec("RequestBody.java", "package org.springframework.web.bind.annotation; public @interface RequestBody { boolean required() default true; }"),
            JavaSourceSpec("RequestParam.java", "package org.springframework.web.bind.annotation; public @interface RequestParam { String value() default \"\"; boolean required() default true; }"),
            JavaSourceSpec(
                "HttpStatus.java",
                """
                package org.springframework.http;
                public enum HttpStatus { OK, CREATED, NO_CONTENT, BAD_REQUEST, NOT_FOUND, CONFLICT }
                """.trimIndent(),
            ),
            JavaSourceSpec(
                "ResponseEntity.java",
                """
                package org.springframework.http;
                import java.net.URI;
                public class ResponseEntity<T> {
                    private final T body;
                    private final HttpStatus status;
                    public ResponseEntity(T body, HttpStatus status) { this.body = body; this.status = status; }
                    public static <T> ResponseEntity<T> ok(T body) { return new ResponseEntity<>(body, HttpStatus.OK); }
                    public static BodyBuilder ok() { return new BodyBuilder(HttpStatus.OK); }
                    public static BodyBuilder status(HttpStatus status) { return new BodyBuilder(status); }
                    public static BodyBuilder status(int code) { return new BodyBuilder(HttpStatus.OK); }
                    public static BodyBuilder notFound() { return new BodyBuilder(HttpStatus.NOT_FOUND); }
                    public static BodyBuilder badRequest() { return new BodyBuilder(HttpStatus.BAD_REQUEST); }
                    public static BodyBuilder noContent() { return new BodyBuilder(HttpStatus.NO_CONTENT); }
                    public static BodyBuilder created(URI location) { return new BodyBuilder(HttpStatus.CREATED); }
                    public T getBody() { return body; }
                    public HttpStatus getStatusCode() { return status; }
                    public static class BodyBuilder {
                        private final HttpStatus status;
                        public BodyBuilder(HttpStatus status) { this.status = status; }
                        public <T> ResponseEntity<T> body(T body) { return new ResponseEntity<>(body, status); }
                        public <T> ResponseEntity<T> build() { return new ResponseEntity<>(null, status); }
                    }
                }
                """.trimIndent(),
            ),
            JavaSourceSpec("Pageable.java", "package org.springframework.data.domain; public interface Pageable { int getPageNumber(); int getPageSize(); }"),
            JavaSourceSpec(
                "Page.java",
                """
                package org.springframework.data.domain;
                import java.util.List;
                import java.util.function.Function;
                public interface Page<T> {
                    List<T> getContent();
                    long getTotalElements();
                    int getTotalPages();
                    <U> Page<U> map(Function<? super T, ? extends U> converter);
                }
                """.trimIndent(),
            ),
            JavaSourceSpec(
                "JpaRepository.java",
                """
                package org.springframework.data.jpa.repository;
                import java.util.List;
                import java.util.Optional;
                import org.springframework.data.domain.Page;
                import org.springframework.data.domain.Pageable;
                public interface JpaRepository<T, ID> {
                    Optional<T> findById(ID id);
                    List<T> findAll();
                    Page<T> findAll(Pageable pageable);
                    <S extends T> S save(S entity);
                    <S extends T> List<S> saveAll(Iterable<S> entities);
                    void deleteById(ID id);
                    void delete(T entity);
                    boolean existsById(ID id);
                    long count();
                }
                """.trimIndent(),
            ),
            JavaSourceSpec("Entity.java", "package jakarta.persistence; public @interface Entity {}"),
            JavaSourceSpec("Table.java", "package jakarta.persistence; public @interface Table { String name() default \"\"; }"),
            JavaSourceSpec("Id.java", "package jakarta.persistence; public @interface Id {}"),
            JavaSourceSpec("GenerationType.java", "package jakarta.persistence; public enum GenerationType { AUTO, IDENTITY, SEQUENCE }"),
            JavaSourceSpec("GeneratedValue.java", "package jakarta.persistence; public @interface GeneratedValue { GenerationType strategy() default GenerationType.AUTO; }"),
            JavaSourceSpec("Column.java", "package jakarta.persistence; public @interface Column { String name() default \"\"; boolean nullable() default true; }"),
            JavaSourceSpec("Valid.java", "package jakarta.validation; public @interface Valid {}"),
        )
    }
}
