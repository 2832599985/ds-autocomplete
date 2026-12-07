package com.dsautocomplete.core.context

import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.psi.JavaTokenType
import com.intellij.psi.PsiAnnotation
import com.intellij.psi.PsiAnonymousClass
import com.intellij.psi.PsiArrayType
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiClassType
import com.intellij.psi.PsiCodeBlock
import com.intellij.psi.PsiComment
import com.intellij.psi.PsiDisjunctionType
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiEnumConstant
import com.intellij.psi.PsiErrorElement
import com.intellij.psi.PsiExpression
import com.intellij.psi.PsiExpressionList
import com.intellij.psi.PsiField
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiInvalidElementAccessException
import com.intellij.psi.PsiJavaFile
import com.intellij.psi.PsiJavaToken
import com.intellij.psi.PsiLocalVariable
import com.intellij.psi.PsiMethod
import com.intellij.psi.PsiMethodReferenceExpression
import com.intellij.psi.PsiModifier
import com.intellij.psi.PsiModifierListOwner
import com.intellij.psi.PsiParenthesizedExpression
import com.intellij.psi.PsiRecordComponent
import com.intellij.psi.PsiReferenceExpression
import com.intellij.psi.PsiStatement
import com.intellij.psi.PsiType
import com.intellij.psi.PsiTypeParameter
import com.intellij.psi.PsiWhiteSpace
import com.intellij.psi.PsiWildcardType
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.psi.util.PsiTypesUtil
import java.util.Collections
import java.util.IdentityHashMap
import java.util.concurrent.CancellationException

object JavaPsiContextExtractor {

    data class JavaPsiContext(
        val scopeChain: String = "",
        val classOutline: String = "",
        val relatedTypesLine: String = "",
    )

    private data class LombokSynthesis(
        val logFieldDecl: String? = null,
        val constructors: List<String> = emptyList(),
        val builderSummary: String? = null,
        val accessors: List<String> = emptyList(),
    )

    private const val MAX_RELATED_TYPES = 4
    private const val MAX_OUTLINE_CHARS = 900
    private const val MAX_INHERITED_OUTLINE_METHODS = 8

    private val LOMBOK_LOG_FIELD_BY_ANNOTATION = mapOf(
        "Slf4j" to "final Logger log",
        "Log4j2" to "final Logger log",
        "Log" to "final Logger log",
        "Log4j" to "final Logger log",
        "CommonsLog" to "final Log log",
    )

    private val LOMBOK_KNOWN_ANNOTATIONS = setOf(
        "Data",
        "Getter",
        "Setter",
        "Value",
        "Builder",
        "AllArgsConstructor",
        "RequiredArgsConstructor",
        "NoArgsConstructor",
        "NonNull",
    ) + LOMBOK_LOG_FIELD_BY_ANNOTATION.keys

    private val RE_LEADING_AT_PATH = Regex("^@([A-Za-z_][\\w$]*(?:\\.[A-Za-z_][\\w$]*)*)")
    private val RE_ACCESS_LEVEL_NONE = Regex("\\bNONE\\b")
    private val RE_SIBLING_MAIN_SIG = Regex("\\bmain\\s*\\(")

    private inline fun <T> safePsi(defaultValue: T, block: () -> T): T {
        return try {
            block()
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: IndexNotReadyException) {
            defaultValue
        } catch (_: PsiInvalidElementAccessException) {
            defaultValue
        }
    }

    private fun findEnclosingNamedClass(element: PsiElement, psiFile: PsiJavaFile): PsiClass? {
        var cls = PsiTreeUtil.getParentOfType(element, PsiClass::class.java, false)
        while (cls is PsiAnonymousClass) {
            cls = PsiTreeUtil.getParentOfType(cls, PsiClass::class.java, true)
        }
        return cls ?: psiFile.classes.firstOrNull()
    }

    fun extract(psiFile: PsiFile?, caretOffset: Int, maxRelatedChars: Int = 600): JavaPsiContext {
        if (psiFile !is PsiJavaFile || !psiFile.isValid) return JavaPsiContext()
        return safePsi(JavaPsiContext()) {
            val textLen = psiFile.textLength
            if (textLen <= 0) return@safePsi JavaPsiContext()

            val probeOffset = if (caretOffset > 0) (caretOffset - 1).coerceIn(0, textLen - 1) else 0
            val element: PsiElement = psiFile.findElementAt(probeOffset)
                ?: psiFile.findElementAt(caretOffset.coerceIn(0, textLen - 1))
                ?: return@safePsi JavaPsiContext()

            val enclosingMethod = PsiTreeUtil.getParentOfType(element, PsiMethod::class.java, false)
            val enclosingClass = findEnclosingNamedClass(element, psiFile)

            val scopeChain = safePsi("") { buildScopeChain(element) }
            val classOutline = safePsi("") { buildClassOutline(enclosingClass, psiFile) }
            val relatedTypesLine = safePsi("") {
                extractRelatedTypes(element, caretOffset, enclosingClass, enclosingMethod, maxRelatedChars)
            }

            JavaPsiContext(
                scopeChain = scopeChain,
                classOutline = classOutline,
                relatedTypesLine = relatedTypesLine,
            )
        }
    }

    private fun buildScopeChain(element: PsiElement): String {
        val parts = mutableListOf<String>()
        var cur: PsiElement? = element
        while (cur != null && parts.size < 4) {
            val owner = PsiTreeUtil.findFirstParent(cur, false) { it is PsiClass || it is PsiMethod } ?: break
            when (owner) {
                is PsiMethod -> {
                    val sig = safePsi("") { formatMethodScopeHeader(owner) }
                    if (sig.isNotEmpty()) parts.add(0, sig)
                }
                is PsiClass -> {
                    if (owner is PsiAnonymousClass) {
                        val baseRef = safePsi("") {
                            owner.baseClassReference.referenceName?.takeIf { it.isNotBlank() }
                                ?: safeTypeText(owner.baseClassType)
                        }
                        if (baseRef.isNotBlank()) {
                            parts.add(0, "new $baseRef")
                        }
                    } else {
                        val clsName = owner.name
                        if (!clsName.isNullOrBlank()) {
                            val header = safePsi("") { formatClassScopeHeader(owner, clsName) }
                            if (header.isNotEmpty()) parts.add(0, header)
                        }
                    }
                }
            }
            cur = owner.parent
        }
        return parts.joinToString(" > ")
    }

    private fun formatPsiVisibility(owner: PsiModifierListOwner): String = when {
        owner.hasModifierProperty(PsiModifier.PUBLIC) -> "public"
        owner.hasModifierProperty(PsiModifier.PROTECTED) -> "protected"
        owner.hasModifierProperty(PsiModifier.PRIVATE) -> "private"
        else -> ""
    }

    private fun formatPsiClassKind(psiClass: PsiClass): String = when {
        psiClass.isAnnotationType -> "@interface"
        psiClass.isInterface -> "interface"
        psiClass.isEnum -> "enum"
        psiClass.isRecord -> "record"
        else -> "class"
    }

    private fun formatVisibilityAndClassMods(owner: PsiModifierListOwner): String {
        val mods = mutableListOf<String>()
        val vis = formatPsiVisibility(owner)
        if (vis.isNotEmpty()) mods.add(vis)
        if (owner.hasModifierProperty(PsiModifier.STATIC)) mods.add("static")
        if (owner.hasModifierProperty(PsiModifier.ABSTRACT) && !(owner is PsiClass && owner.isInterface)) {
            mods.add("abstract")
        }
        if (owner.hasModifierProperty(PsiModifier.SEALED)) mods.add("sealed")
        else if (owner.hasModifierProperty(PsiModifier.FINAL) && !(owner is PsiClass && (owner.isRecord || owner.isEnum))) {
            mods.add("final")
        }
        return mods.joinToString(" ")
    }

    private fun formatClassScopeHeader(psiClass: PsiClass, name: String): String {
        val kind = formatPsiClassKind(psiClass)
        val mods = formatVisibilityAndClassMods(psiClass)
        val base = listOf(mods, kind, name).filter { it.isNotEmpty() }.joinToString(" ")
        val logDecl = detectLombokLogField(psiClass)
        return if (logDecl != null) "$base [$logDecl]" else base
    }

    private fun formatMethodScopeHeader(method: PsiMethod): String {
        val mods = mutableListOf<String>()
        val vis = formatPsiVisibility(method)
        if (vis.isNotEmpty()) mods.add(vis)
        if (method.hasModifierProperty(PsiModifier.STATIC)) mods.add("static")
        if (method.hasModifierProperty(PsiModifier.DEFAULT)) mods.add("default")
        val ret = if (method.isConstructor) "" else safeTypeText(method.returnType)
        val params = formatParams(method, maxLen = 64)
        val modStr = mods.joinToString(" ")
        val head = if (ret.isNotEmpty()) "$ret ${method.name}($params)" else "${method.name}($params)"
        return if (modStr.isNotEmpty()) "$modStr $head" else head
    }

    private fun siblingMethodPriority(method: PsiMethod): Int = safePsi(3) {
        val isMain = method.name == "main"
        val isStatic = method.hasModifierProperty(PsiModifier.STATIC)
        val isPublic = method.hasModifierProperty(PsiModifier.PUBLIC)
        when {
            isMain && isStatic -> 0
            isMain -> 1
            isPublic && isStatic -> 2
            else -> 3
        }
    }

    private fun hasMainMethod(psiClass: PsiClass): Boolean = safePsi(false) {
        psiClass.methods.any { m ->
            safePsi(false) { !m.isConstructor && m.name == "main" }
        }
    }

    private fun buildSiblingClassSummaries(target: PsiClass, psiFile: PsiJavaFile): List<String> {
        val fileClasses = safePsi(emptyArray<PsiClass>()) { psiFile.classes }
        if (fileClasses.isEmpty()) return emptyList()
        val eligibleSiblings = fileClasses
            .asSequence()
            .filter { other ->
                other !== target &&
                    other != target &&
                    other !is PsiAnonymousClass &&
                    safePsi(false) { other.isValid } &&
                    safePsi("") { other.name.orEmpty() }.isNotBlank()
            }
            .toList()
        if (eligibleSiblings.isEmpty()) return emptyList()

        val prioritizedSiblings = eligibleSiblings
            .sortedBy { other -> if (hasMainMethod(other)) 0 else 1 }
            .take(3)

        val summaries = ArrayList<String>(prioritizedSiblings.size)
        for (other in prioritizedSiblings) {
            val sibName = safePsi("") { other.name.orEmpty() }
            if (sibName.isBlank()) continue
            val vis = safePsi("") { formatPsiVisibility(other) }
            val kind = safePsi("class") { formatPsiClassKind(other) }
            val header = listOf("sibling", vis, kind, sibName)
                .filter { it.isNotEmpty() }
                .joinToString(" ")
            val sibMethods = safePsi(emptyArray<PsiMethod>()) { other.methods }
                .asSequence()
                .filter { !safePsi(false) { it.isConstructor } }
                .sortedBy { siblingMethodPriority(it) }
                .mapNotNull { m -> safePsi("") { formatMethodCompact(m) }.takeIf { it.isNotEmpty() } }
                .take(4)
                .toList()
            val methodsStr = joinWithinBudget(sibMethods, ", ", 220)
            val summary = if (methodsStr.isNotEmpty()) "$header ($methodsStr)" else header
            summaries.add(summary)
        }
        return summaries
    }

    private fun buildClassOutline(enclosingClass: PsiClass?, psiFile: PsiJavaFile): String {
        var target = enclosingClass ?: psiFile.classes.firstOrNull() ?: return ""
        while (target is PsiAnonymousClass) {
            target = PsiTreeUtil.getParentOfType(target, PsiClass::class.java, true)
                ?: psiFile.classes.firstOrNull()
                ?: return ""
        }
        val clsName = target.name ?: return ""
        val kind = formatPsiClassKind(target)
        val parts = mutableListOf<String>()
        parts.add("$kind $clsName")

        val declaredAllMethods = safePsi(emptyArray<PsiMethod>()) { target.methods }.toList()
        val explicitCtors = (safePsi(emptyArray<PsiMethod>()) { target.constructors }.toList() +
            declaredAllMethods.filter { safePsi(false) { it.isConstructor } }).distinct()
        val existingCtorParamCounts = explicitCtors.mapNotNull { ctor ->
            safePsi(null) { ctor.parameterList.parametersCount }
        }.toSet()

        val seenMethodKeys = HashSet<String>()
        for (m in declaredAllMethods) {
            val isCtor = safePsi(false) { m.isConstructor }
            if (isCtor) continue
            val key = safePsi("") { "${m.name}#${m.parameterList.parametersCount}" }
            if (key.isNotEmpty()) seenMethodKeys.add(key)
        }

        val lombok = synthesizeLombokInfo(target, seenMethodKeys, existingCtorParamCounts)
        if (!lombok.logFieldDecl.isNullOrEmpty()) {
            parts.add(lombok.logFieldDecl)
        }

        if (target.isRecord) {
            val comps = target.recordComponents.take(8)
            for (rc in comps) {
                val t = safeTypeText(rc.type)
                if (t.isNotEmpty()) parts.add("$t ${rc.name}")
            }
        }

        if (target.isEnum) {
            val enumConsts = target.fields
                .filterIsInstance<PsiEnumConstant>()
                .take(8)
                .mapNotNull { it.name.takeIf(String::isNotBlank) }
            if (enumConsts.isNotEmpty()) {
                parts.add(enumConsts.joinToString(", "))
            }
        }

        val fields = target.fields
            .filter { it !is PsiEnumConstant }
            .sortedByDescending {
                it.hasModifierProperty(PsiModifier.PUBLIC) ||
                    it.hasModifierProperty(PsiModifier.PROTECTED) ||
                    it.hasModifierProperty(PsiModifier.FINAL)
            }
            .take(8)
        for (f in fields) {
            val sig = formatFieldSig(f)
            if (sig.isNotEmpty()) parts.add(sig)
        }

        val ctorSummaries = ArrayList<String>(3)
        for (ctor in explicitCtors.take(2)) {
            val sig = formatMethodCompact(ctor)
            if (sig.isNotEmpty()) ctorSummaries.add(sig)
        }
        for (lCtor in lombok.constructors) {
            if (ctorSummaries.size >= 3) break
            if (lCtor !in ctorSummaries) ctorSummaries.add(lCtor)
        }
        parts.addAll(ctorSummaries)

        if (!lombok.builderSummary.isNullOrEmpty()) {
            parts.add(lombok.builderSummary)
        }

        val declaredNonCtors = declaredAllMethods.filter { !safePsi(false) { it.isConstructor } }
        val nonPrivateMethods = declaredNonCtors.filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }
        val privateMethods = declaredNonCtors.filter { it.hasModifierProperty(PsiModifier.PRIVATE) }
        val inheritedMethods = collectInheritedNonJdkMethods(target, seenMethodKeys, MAX_INHERITED_OUTLINE_METHODS)

        val nonPrivateCap = if (lombok.accessors.isEmpty() && inheritedMethods.isEmpty()) 16 else 12
        for (m in nonPrivateMethods.take(nonPrivateCap)) {
            val sig = formatMethodCompact(m)
            if (sig.isNotEmpty()) parts.add(sig)
        }

        for (acc in lombok.accessors.take(10)) {
            parts.add(acc)
        }

        if (inheritedMethods.isNotEmpty()) {
            for (m in inheritedMethods) {
                val sig = formatMethodCompact(m)
                if (sig.isNotEmpty()) parts.add(sig)
            }
        } else {
            val unresolvedSupers = collectUnresolvedSupertypeLabels(target)
            if (unresolvedSupers.isNotEmpty()) {
                parts.add("super: ${unresolvedSupers.joinToString(", ")}")
            }
        }

        val privateCap = (16 - minOf(nonPrivateMethods.size, nonPrivateCap)).coerceAtLeast(2)
        for (m in privateMethods.take(privateCap)) {
            val sig = formatMethodCompact(m)
            if (sig.isNotEmpty()) parts.add(sig)
        }

        val siblingSummaries = buildSiblingClassSummaries(target, psiFile)
        if (siblingSummaries.isEmpty()) {
            return joinWithinBudget(parts, " | ", MAX_OUTLINE_CHARS)
        }
        val mainSiblings = siblingSummaries.filter { RE_SIBLING_MAIN_SIG.containsMatchIn(it) }
        val otherSiblings = siblingSummaries.filterNot { RE_SIBLING_MAIN_SIG.containsMatchIn(it) }
        val orderedSiblings = mainSiblings + otherSiblings
        val rawSiblingReserve = orderedSiblings.sumOf { it.length + 3 }
        val mainSiblingNeeded = mainSiblings.sumOf { it.length + 3 }
        val siblingReserve = maxOf(minOf(rawSiblingReserve, 320), mainSiblingNeeded)
        val minTargetBudget = if (mainSiblings.isEmpty()) {
            300
        } else {
            minOf(300, (MAX_OUTLINE_CHARS - mainSiblingNeeded).coerceAtLeast(80))
        }
        val targetBudget = (MAX_OUTLINE_CHARS - siblingReserve).coerceAtLeast(minTargetBudget)
        var targetOutline = joinWithinBudget(parts, " | ", targetBudget)
        if (mainSiblings.isNotEmpty() && targetOutline.isNotEmpty() && targetOutline.length + mainSiblingNeeded > MAX_OUTLINE_CHARS) {
            val remainingForTarget = MAX_OUTLINE_CHARS - mainSiblingNeeded
            targetOutline = if (remainingForTarget >= 16) {
                joinWithinBudget(parts, " | ", remainingForTarget)
            } else {
                ""
            }
        }
        val combined = ArrayList<String>(1 + orderedSiblings.size)
        if (targetOutline.isNotEmpty()) combined.add(targetOutline)
        combined.addAll(orderedSiblings)
        return joinWithinBudget(combined, " | ", MAX_OUTLINE_CHARS)
    }

    private fun prevNonWsSibling(el: PsiElement?): PsiElement? {
        var cur = el?.prevSibling
        while (cur != null && (cur is PsiWhiteSpace || cur is PsiComment)) {
            cur = cur.prevSibling
        }
        return cur
    }

    private fun isDotElement(el: PsiElement?): Boolean {
        if (el == null) return false
        if (el is PsiJavaToken && el.tokenType == JavaTokenType.DOT) return true
        return el.firstChild == null && el.text == "."
    }

    private fun isIncompleteDotReference(ref: PsiReferenceExpression): Boolean {
        if (ref.referenceNameElement != null || ref.qualifierExpression == null) return false
        if (ref.text.trimEnd().endsWith(".")) return true
        var last = ref.lastChild
        while (last != null && (last is PsiWhiteSpace || last is PsiComment)) {
            last = last.prevSibling
        }
        return isDotElement(last) || (last is PsiErrorElement && isDotElement(prevNonWsSibling(last)))
    }

    private fun resolveExprType(expr: PsiExpression?): PsiType? {
        var cur: PsiExpression? = expr
        var depth = 0
        while (cur != null && depth <= 8) {
            val direct = cur.type
            if (direct != null) return direct
            cur = when {
                cur is PsiReferenceExpression &&
                    cur !is PsiMethodReferenceExpression &&
                    isIncompleteDotReference(cur) -> cur.qualifierExpression
                cur is PsiParenthesizedExpression -> cur.expression
                else -> null
            }
            depth++
        }
        return null
    }

    private fun resolveReceiverFromDot(dot: PsiElement): PsiType? {
        val parentRef = dot.parent as? PsiReferenceExpression
        if (parentRef != null && parentRef !is PsiMethodReferenceExpression) {
            val qual = parentRef.qualifierExpression
            if (qual != null) return resolveExprType(qual)
        }
        val prev = prevNonWsSibling(dot)
        if (prev is PsiExpression) return resolveExprType(prev)
        if (dot.parent is PsiErrorElement) {
            val beforeErr = prevNonWsSibling(dot.parent)
            if (beforeErr is PsiExpression) return resolveExprType(beforeErr)
        }
        return null
    }

    private fun lastNonWsChildBeforeCaret(container: PsiElement, caretOffset: Int): PsiElement? {
        var cur = container.lastChild
        while (cur != null) {
            val beforeCaret = caretOffset <= 0 || cur.textOffset < caretOffset
            if (beforeCaret && cur !is PsiWhiteSpace && cur !is PsiComment) {
                return cur
            }
            cur = cur.prevSibling
        }
        return null
    }

    internal fun extractReceiverType(element: PsiElement, caretOffset: Int): PsiType? {
        return safePsi(null) {
            if (isDotElement(element)) {
                return@safePsi resolveReceiverFromDot(element)
            }

            if (element is PsiErrorElement) {
                val parentRef = element.parent as? PsiReferenceExpression
                if (parentRef != null && parentRef !is PsiMethodReferenceExpression && parentRef.qualifierExpression != null) {
                    return@safePsi resolveExprType(parentRef.qualifierExpression)
                }
                val lastInErr = lastNonWsChildBeforeCaret(element, caretOffset)
                if (lastInErr != null && isDotElement(lastInErr)) {
                    return@safePsi resolveReceiverFromDot(lastInErr)
                }
                val prev = prevNonWsSibling(element)
                if (prev != null && isDotElement(prev)) {
                    return@safePsi resolveReceiverFromDot(prev)
                }
                if (prev is PsiReferenceExpression && prev !is PsiMethodReferenceExpression && isIncompleteDotReference(prev)) {
                    return@safePsi resolveExprType(prev)
                }
                return@safePsi null
            }

            if (element is PsiWhiteSpace) {
                val prev = prevNonWsSibling(element)
                if (prev != null && isDotElement(prev)) {
                    return@safePsi resolveReceiverFromDot(prev)
                }
                if (prev is PsiErrorElement) {
                    val lastInErr = lastNonWsChildBeforeCaret(prev, caretOffset)
                    if (lastInErr != null && isDotElement(lastInErr)) {
                        return@safePsi resolveReceiverFromDot(lastInErr)
                    }
                    val beforeErr = prevNonWsSibling(prev)
                    if (beforeErr != null && isDotElement(beforeErr)) {
                        return@safePsi resolveReceiverFromDot(beforeErr)
                    }
                }
                if (prev is PsiReferenceExpression && prev !is PsiMethodReferenceExpression && isIncompleteDotReference(prev)) {
                    return@safePsi resolveExprType(prev)
                }
                return@safePsi null
            }

            var cur: PsiElement? = element
            var refExpr: PsiReferenceExpression? = null
            while (cur != null) {
                if (cur is PsiReferenceExpression) {
                    refExpr = cur
                    break
                }
                if (cur is PsiExpressionList || cur is PsiStatement || cur is PsiCodeBlock || cur is PsiMethod || cur is PsiClass || cur is PsiFile) {
                    break
                }
                cur = cur.parent
            }
            if (refExpr != null && refExpr !is PsiMethodReferenceExpression) {
                val qual = refExpr.qualifierExpression
                if (qual != null) {
                    return@safePsi resolveExprType(qual)
                }
            }

            val prev = prevNonWsSibling(element)
            if (prev != null && isDotElement(prev)) {
                return@safePsi resolveReceiverFromDot(prev)
            }

            val parentErr = element.parent as? PsiErrorElement
            if (parentErr != null) {
                val parentRef = parentErr.parent as? PsiReferenceExpression
                if (parentRef != null && parentRef !is PsiMethodReferenceExpression && parentRef.qualifierExpression != null) {
                    return@safePsi resolveExprType(parentRef.qualifierExpression)
                }
                val beforeErr = prevNonWsSibling(parentErr)
                if (beforeErr != null && isDotElement(beforeErr)) {
                    return@safePsi resolveReceiverFromDot(beforeErr)
                }
            }

            null
        }
    }

    private fun extractRelatedTypes(
        element: PsiElement,
        caretOffset: Int,
        enclosingClass: PsiClass?,
        enclosingMethod: PsiMethod?,
        maxRelatedChars: Int,
    ): String {
        if (maxRelatedChars <= 0) return ""
        val resolvedClasses = LinkedHashMap<String, PsiClass>()
        val visitedTypes = HashSet<String>()

        fun collectFromType(type: PsiType?, depth: Int = 0) {
            if (type == null || depth > 3 || resolvedClasses.size >= MAX_RELATED_TYPES) return
            val canonical = try {
                type.canonicalText
            } catch (e: ProcessCanceledException) {
                throw e
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return
            }
            if (type is PsiArrayType) {
                if (!visitedTypes.add("arr:$canonical")) return
                collectFromType(type.componentType, depth + 1)
                return
            }

            if (type is PsiWildcardType) {
                if (!visitedTypes.add("wild:$canonical")) return
                collectFromType(type.bound, depth + 1)
                return
            }

            if (type is PsiDisjunctionType) {
                if (!visitedTypes.add("disj:$canonical")) return
                for (disj in type.disjunctions) {
                    collectFromType(disj, depth + 1)
                    if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                }
                return
            }

            if (type is PsiClassType) {
                if (!visitedTypes.add(canonical)) return
                val resolved = try {
                    PsiTypesUtil.getPsiClass(type)
                } catch (e: ProcessCanceledException) {
                    throw e
                } catch (e: CancellationException) {
                    throw e
                } catch (_: IndexNotReadyException) {
                    null
                } catch (_: RuntimeException) {
                    null
                }

                if (resolved != null && resolved.isValid && resolved !is PsiTypeParameter && resolved != enclosingClass) {
                    val qn = resolved.qualifiedName
                    if (!qn.isNullOrBlank() && !isJdkOrPlatformType(qn) && !resolvedClasses.containsKey(qn)) {
                        resolvedClasses[qn] = resolved
                    }
                }
                if (resolvedClasses.size < MAX_RELATED_TYPES) {
                    for (arg in type.parameters) {
                        collectFromType(arg, depth + 1)
                        if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                    }
                }
            }
        }

        safePsi(Unit) {
            val receiverType = extractReceiverType(element, caretOffset)
            if (receiverType != null) {
                collectFromType(receiverType)
            }
        }

        safePsi(Unit) {
            if (enclosingMethod != null && enclosingMethod.isValid) {
                for (param in enclosingMethod.parameterList.parameters) {
                    if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                    safePsi(Unit) { collectFromType(param.type) }
                }
                if (resolvedClasses.size < MAX_RELATED_TYPES) {
                    safePsi(Unit) { collectFromType(enclosingMethod.returnType) }
                }
                val body = enclosingMethod.body
                if (body != null && resolvedClasses.size < MAX_RELATED_TYPES) {
                    val locals = PsiTreeUtil.findChildrenOfType(body, PsiLocalVariable::class.java)
                        .filter { local -> safePsi(false) { local.textOffset <= caretOffset } }
                        .sortedByDescending { local -> safePsi(Int.MIN_VALUE) { local.textOffset } }
                    for (local in locals) {
                        safePsi(Unit) { collectFromType(local.type) }
                        if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                    }
                }
            }
        }

        safePsi(Unit) {
            if (enclosingClass != null && enclosingClass.isValid && resolvedClasses.size < MAX_RELATED_TYPES) {
                for (field in enclosingClass.fields) {
                    safePsi(Unit) { collectFromType(field.type) }
                    if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                }
                if (resolvedClasses.size < MAX_RELATED_TYPES) {
                    for (rc in enclosingClass.recordComponents) {
                        safePsi(Unit) { collectFromType(rc.type) }
                        if (resolvedClasses.size >= MAX_RELATED_TYPES) break
                    }
                }
            }
        }

        if (resolvedClasses.isEmpty()) return ""

        val entries = mutableListOf<String>()
        for (cls in resolvedClasses.values) {
            val formatted = safePsi("") { formatRelatedClassSummary(cls) }
            if (formatted.isNotEmpty()) entries.add(formatted)
        }
        if (entries.isEmpty()) return ""

        return joinWithinBudget(entries, "; ", maxRelatedChars)
    }

    private fun isJdkOrPlatformType(qn: String): Boolean =
        qn.startsWith("java.") ||
            qn.startsWith("javax.") ||
            qn.startsWith("jdk.") ||
            qn.startsWith("sun.")

    private fun isExcludedSupertype(qn: String?): Boolean {
        if (qn.isNullOrBlank()) return true
        return qn == "java.lang.Object" ||
            isJdkOrPlatformType(qn) ||
            qn.startsWith("jakarta.servlet.")
    }

    private fun collectAnnotations(owner: PsiModifierListOwner): List<PsiAnnotation> = safePsi(emptyList()) {
        val fromMod = owner.modifierList?.annotations?.toList().orEmpty()
        val direct = owner.annotations.toList()
        when {
            fromMod.isEmpty() -> direct
            direct.isEmpty() -> fromMod
            else -> (fromMod + direct).distinct()
        }
    }

    private fun extractLombokAnnotationName(ann: PsiAnnotation): String? = safePsi(null) {
        val qn = ann.qualifiedName?.trim().orEmpty()
        val candidate = when {
            qn.isNotEmpty() -> {
                if (qn.startsWith("lombok.")) qn.substringAfterLast('.')
                else if ('.' !in qn) qn
                else return@safePsi null
            }
            else -> {
                val ref = ann.nameReferenceElement
                val refQn = ref?.qualifiedName?.trim().orEmpty()
                val refName = ref?.referenceName?.trim().orEmpty()
                when {
                    refQn.isNotEmpty() -> {
                        if (refQn.startsWith("lombok.")) refQn.substringAfterLast('.')
                        else if ('.' !in refQn) refQn
                        else return@safePsi null
                    }
                    refName.isNotEmpty() -> refName
                    else -> {
                        val raw = ann.text?.trim().orEmpty()
                        val path = RE_LEADING_AT_PATH.find(raw)?.groupValues?.getOrNull(1).orEmpty()
                        if (path.isEmpty()) return@safePsi null
                        if ('.' in path && !path.startsWith("lombok.")) return@safePsi null
                        path.substringAfterLast('.')
                    }
                }
            }
        }
        candidate.takeIf { it in LOMBOK_KNOWN_ANNOTATIONS }
    }

    private fun isAccessLevelNone(ann: PsiAnnotation): Boolean = safePsi(false) {
        val declaredVal = safePsi(null) { ann.findDeclaredAttributeValue("value") ?: ann.findAttributeValue("value") }
        val declaredText = safePsi("") { declaredVal?.text.orEmpty() }
        if (RE_ACCESS_LEVEL_NONE.containsMatchIn(declaredText)) {
            return@safePsi true
        }
        val paramList: com.intellij.psi.PsiAnnotationParameterList? = safePsi(null) { ann.parameterList }
        val attrs = safePsi(emptyArray()) { paramList?.attributes ?: emptyArray() }
        for (attr in attrs) {
            val attrName = safePsi(null) { attr.name }
            if (attrName != null && attrName != "value") continue
            val vText = safePsi("") { attr.value?.text ?: attr.literalValue.orEmpty() }
            if (RE_ACCESS_LEVEL_NONE.containsMatchIn(vText)) {
                return@safePsi true
            }
        }
        val rawText = safePsi("") { ann.text.orEmpty() }
        val parenIdx = rawText.indexOf('(')
        if (parenIdx >= 0 && RE_ACCESS_LEVEL_NONE.containsMatchIn(rawText.substring(parenIdx))) {
            return@safePsi true
        }
        false
    }

    private fun detectLombokLogField(cls: PsiClass): String? {
        val hasExplicitLog = safePsi(false) { cls.fields.any { it !is PsiEnumConstant && it.name == "log" } }
        if (hasExplicitLog) return null
        for (ann in collectAnnotations(cls)) {
            val name = extractLombokAnnotationName(ann) ?: continue
            val decl = LOMBOK_LOG_FIELD_BY_ANNOTATION[name]
            if (decl != null) return decl
        }
        return null
    }

    private fun capitalizeAscii(name: String): String {
        if (name.isEmpty()) return ""
        val first = name[0]
        return if (first.isUpperCase()) name else first.uppercaseChar() + name.substring(1)
    }

    private fun formatFieldParamList(fields: List<PsiField>, maxLen: Int = 64): String {
        if (fields.isEmpty()) return ""
        val raw = fields.joinToString(", ") { f ->
            val t = safeTypeText(safePsi(null) { f.type })
            val n = safePsi("") { f.name }
            if (t.isNotEmpty() && n.isNotEmpty()) "$t $n" else t.ifEmpty { n }
        }
        if (raw.length <= maxLen) return raw
        val typesOnly = fields.joinToString(", ") { f ->
            safeTypeText(safePsi(null) { f.type }).ifEmpty { safePsi("") { f.name } }
        }
        if (typesOnly.length <= maxLen) return typesOnly
        return if (maxLen >= 4) typesOnly.substring(0, maxLen - 3).trimEnd() + "..." else "..."
    }

    private fun synthesizeLombokInfo(
        cls: PsiClass,
        existingMethodKeys: Set<String>,
        existingCtorParamCounts: Set<Int>,
    ): LombokSynthesis {
        val clsName = safePsi(null) { cls.name } ?: return LombokSynthesis()
        if (cls.isInterface || cls.isAnnotationType || cls.isRecord) {
            return LombokSynthesis()
        }

        val clsAnns = collectAnnotations(cls).mapNotNull { ann ->
            extractLombokAnnotationName(ann)?.let { it to ann }
        }
        val logFieldDecl = detectLombokLogField(cls)
        if (clsAnns.isEmpty()) {
            return LombokSynthesis(logFieldDecl = logFieldDecl)
        }

        val hasData = clsAnns.any { it.first == "Data" }
        val hasValue = clsAnns.any { it.first == "Value" }
        val clsGetter = clsAnns.any { it.first == "Getter" && !isAccessLevelNone(it.second) }
        val clsSetter = !hasValue && clsAnns.any { it.first == "Setter" && !isAccessLevelNone(it.second) }
        val hasBuilder = clsAnns.any { it.first == "Builder" }
        val hasNoArgs = clsAnns.any { it.first == "NoArgsConstructor" }
        val hasRequiredArgs = clsAnns.any { it.first == "RequiredArgsConstructor" }
        val hasAllArgs = clsAnns.any { it.first == "AllArgsConstructor" }

        val nonStaticFields = ArrayList<PsiField>()
        val requiredFields = ArrayList<PsiField>()
        val accessors = ArrayList<String>()

        for (f in safePsi(emptyArray<PsiField>()) { cls.fields }) {
            if (f is PsiEnumConstant) continue
            val fName = safePsi("") { f.name }
            if (fName.isEmpty() || fName.startsWith("$")) continue
            val fType = safeTypeText(safePsi(null) { f.type })
            if (fType.isEmpty()) continue

            val isStatic = safePsi(false) { f.hasModifierProperty(PsiModifier.STATIC) }
            val isFinal = safePsi(false) { f.hasModifierProperty(PsiModifier.FINAL) }
            val fAnns = collectAnnotations(f).mapNotNull { ann ->
                extractLombokAnnotationName(ann)?.let { it to ann }
            }

            if (!isStatic) {
                nonStaticFields.add(f)
                val hasNonNull = fAnns.any { it.first == "NonNull" }
                val hasInit = safePsi(false) { f.hasInitializer() }
                if ((isFinal && !hasInit) || hasNonNull) {
                    requiredFields.add(f)
                }
            }

            val fGetterAnns = fAnns.filter { it.first == "Getter" }
            val fSetterAnns = fAnns.filter { it.first == "Setter" }
            val getterBlocked = fGetterAnns.any { isAccessLevelNone(it.second) }
            val setterBlocked = fSetterAnns.any { isAccessLevelNone(it.second) }

            val getterActive = !getterBlocked &&
                (fGetterAnns.isNotEmpty() || (!isStatic && (hasData || hasValue || clsGetter)))
            val setterActive = !setterBlocked &&
                !isFinal &&
                !hasValue &&
                (fSetterAnns.isNotEmpty() || (!isStatic && (hasData || clsSetter)))

            val isPrimitiveBoolean = fType == "boolean"
            val hasIsPrefix = isPrimitiveBoolean &&
                fName.startsWith("is") &&
                fName.length > 2 &&
                fName[2].isUpperCase()

            if (getterActive) {
                val getterName = if (isPrimitiveBoolean) {
                    if (hasIsPrefix) fName else "is${capitalizeAscii(fName)}"
                } else {
                    "get${capitalizeAscii(fName)}"
                }
                if ("$getterName#0" !in existingMethodKeys) {
                    accessors.add("$fType $getterName()")
                }
            }
            if (setterActive) {
                val setterName = if (hasIsPrefix) {
                    "set${fName.substring(2)}"
                } else {
                    "set${capitalizeAscii(fName)}"
                }
                if ("$setterName#1" !in existingMethodKeys) {
                    accessors.add("void $setterName($fType)")
                }
            }
        }

        val constructors = ArrayList<String>(3)
        val seenParamCounts = existingCtorParamCounts.toMutableSet()
        val implicitDataCtor = hasData && !hasNoArgs && !hasAllArgs && !hasRequiredArgs && existingCtorParamCounts.isEmpty()
        val implicitValueCtor = hasValue && !hasNoArgs && !hasAllArgs && !hasRequiredArgs && existingCtorParamCounts.isEmpty()

        if (hasNoArgs && seenParamCounts.add(0)) {
            constructors.add("$clsName()")
        }
        if ((hasRequiredArgs || implicitDataCtor) && seenParamCounts.add(requiredFields.size)) {
            constructors.add("$clsName(${formatFieldParamList(requiredFields)})")
        }
        if ((hasAllArgs || implicitValueCtor) && seenParamCounts.add(nonStaticFields.size)) {
            constructors.add("$clsName(${formatFieldParamList(nonStaticFields)})")
        }

        val builderSummary = if (hasBuilder && "builder#0" !in existingMethodKeys) {
            val builderFields = nonStaticFields.mapNotNull { f ->
                safePsi("") { f.name }.takeIf { it.isNotEmpty() && !it.startsWith("$") }
            }
            val chain = if (builderFields.isEmpty()) {
                ""
            } else {
                val shown = builderFields.take(4).joinToString("") { ".$it(...)" }
                if (builderFields.size > 4) "$shown..." else shown
            }
            "$clsName.builder()$chain.build()"
        } else {
            null
        }

        return LombokSynthesis(
            logFieldDecl = logFieldDecl,
            constructors = constructors,
            builderSummary = builderSummary,
            accessors = accessors,
        )
    }

    private fun directSupertypes(cls: PsiClass): List<PsiClass> {
        val out = ArrayList<PsiClass>()
        val seenIdentity = Collections.newSetFromMap(IdentityHashMap<PsiClass, Boolean>())
        fun addIfValid(c: PsiClass?) {
            if (c == null) return
            if (!safePsi(false) { c.isValid }) return
            if (seenIdentity.add(c)) {
                out.add(c)
            }
        }
        for (s in safePsi(emptyArray<PsiClass>()) { cls.supers }) addIfValid(s)
        addIfValid(safePsi(null) { cls.superClass })
        for (i in safePsi(emptyArray<PsiClass>()) { cls.interfaces }) addIfValid(i)
        for (st in safePsi(emptyArray<PsiClassType>()) { cls.superTypes }) {
            addIfValid(safePsi(null) { PsiTypesUtil.getPsiClass(st) })
        }
        return out
    }

    private fun collectInheritedNonJdkMethods(
        cls: PsiClass,
        seenMethodKeys: MutableSet<String>,
        maxToCollect: Int,
    ): List<PsiMethod> {
        if (maxToCollect <= 0) return emptyList()
        val result = ArrayList<PsiMethod>(maxToCollect)
        val visitedClasses = Collections.newSetFromMap(IdentityHashMap<PsiClass, Boolean>())
        val visitedQns = HashSet<String>()
        visitedClasses.add(cls)
        safePsi(null) { cls.qualifiedName }?.takeIf { it.isNotBlank() }?.let { visitedQns.add(it) }

        val queue = ArrayDeque<Pair<PsiClass, Int>>()
        for (sup in directSupertypes(cls)) {
            queue.addLast(sup to 1)
        }

        var visitedCount = 0
        while (queue.isNotEmpty() && result.size < maxToCollect && visitedCount < 12) {
            val (sup, depth) = queue.removeFirst()
            if (!visitedClasses.add(sup)) continue
            val sqn = safePsi("") { sup.qualifiedName.orEmpty() }
            if (isExcludedSupertype(sqn)) continue
            if (!visitedQns.add(sqn)) continue
            visitedCount++

            for (m in safePsi(emptyArray<PsiMethod>()) { sup.methods }) {
                if (result.size >= maxToCollect) break
                val eligible = safePsi(false) {
                    m.isValid && !m.isConstructor && (sup.isInterface || !m.hasModifierProperty(PsiModifier.PRIVATE))
                }
                if (!eligible) continue
                val key = safePsi("") { "${m.name}#${m.parameterList.parametersCount}" }
                if (key.isNotEmpty() && seenMethodKeys.add(key)) {
                    result.add(m)
                }
            }

            if (depth < 3 && result.size < maxToCollect) {
                for (nextSup in directSupertypes(sup)) {
                    if (nextSup !in visitedClasses) {
                        queue.addLast(nextSup to (depth + 1))
                    }
                }
            }
        }
        return result
    }

    private fun collectUnresolvedSupertypeLabels(cls: PsiClass): List<String> {
        val labels = ArrayList<String>(2)
        val seen = HashSet<String>()
        fun scan(types: Array<PsiClassType>) {
            for (t in types) {
                if (labels.size >= 2) break
                val resolved = safePsi(null) { PsiTypesUtil.getPsiClass(t) }
                if (resolved != null) continue
                val canonical = safePsi("") { t.canonicalText }
                if (canonical.isNotBlank() && isExcludedSupertype(canonical.substringBefore('<'))) continue
                val presentable = safeTypeText(t)
                if (presentable.isNotBlank() && seen.add(presentable)) {
                    labels.add(presentable)
                }
            }
        }
        scan(safePsi(emptyArray()) { cls.extendsListTypes })
        scan(safePsi(emptyArray()) { cls.implementsListTypes })
        return labels
    }

    private fun formatRelatedClassSummary(cls: PsiClass): String {
        val name = cls.name ?: return ""
        val sigs = mutableListOf<String>()

        if (cls.isRecord) {
            for (rc: PsiRecordComponent in cls.recordComponents.take(8)) {
                val t = safeTypeText(rc.type)
                if (t.isNotEmpty()) sigs.add("$t ${rc.name}")
            }
        }

        if (cls.isEnum) {
            val enumConsts = cls.fields
                .filterIsInstance<PsiEnumConstant>()
                .take(8)
                .map { it.name }
            if (enumConsts.isNotEmpty()) {
                sigs.add(enumConsts.joinToString(", "))
            }
        }

        val allDeclaredMethods = safePsi(emptyArray<PsiMethod>()) { cls.methods }.toList()
        val explicitNonPrivateCtors = (safePsi(emptyArray<PsiMethod>()) { cls.constructors }.toList() +
            allDeclaredMethods.filter { safePsi(false) { it.isConstructor } })
            .distinct()
            .filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }
        val existingCtorParamCounts = explicitNonPrivateCtors.mapNotNull { ctor ->
            safePsi(null) { ctor.parameterList.parametersCount }
        }.toSet()

        val ctorList = ArrayList<String>(3)
        for (ctor in explicitNonPrivateCtors.take(2)) {
            ctorList.add("${cls.name}(${formatParams(ctor, maxLen = 64)})")
        }

        val declaredMethods = allDeclaredMethods.filter {
            !it.isConstructor &&
                (cls.isInterface || !it.hasModifierProperty(PsiModifier.PRIVATE))
        }
        val chosenMethods = mutableListOf<PsiMethod>()
        val seenMethodKeys = HashSet<String>()
        for (m in declaredMethods) {
            val key = safePsi("") { "${m.name}#${m.parameterList.parametersCount}" }
            if (key.isNotEmpty()) seenMethodKeys.add(key)
            if (chosenMethods.size < 6) {
                chosenMethods.add(m)
            }
        }
        if (declaredMethods.size < 4 && chosenMethods.size < 6) {
            chosenMethods.addAll(
                collectInheritedNonJdkMethods(
                    cls = cls,
                    seenMethodKeys = seenMethodKeys,
                    maxToCollect = 6 - chosenMethods.size,
                ),
            )
        }

        val lombok = synthesizeLombokInfo(cls, seenMethodKeys, existingCtorParamCounts)
        for (lCtor in lombok.constructors) {
            if (ctorList.size >= 3) break
            if (lCtor !in ctorList) ctorList.add(lCtor)
        }
        sigs.addAll(ctorList)

        for (m in chosenMethods) {
            val sig = formatMethodCompact(m)
            if (sig.isNotEmpty()) sigs.add(sig)
        }

        if (!lombok.builderSummary.isNullOrEmpty()) {
            sigs.add(lombok.builderSummary)
        }
        for (acc in lombok.accessors.take(8)) {
            sigs.add(acc)
        }

        if (sigs.isEmpty()) {
            for (f in cls.fields.filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }.take(6)) {
                val sig = formatFieldSig(f)
                if (sig.isNotEmpty()) sigs.add(sig)
            }
        }

        if (sigs.isEmpty()) return name
        val hasLombokContent = lombok.constructors.isNotEmpty() ||
            lombok.builderSummary != null ||
            lombok.accessors.isNotEmpty()
        val budget = if (hasLombokContent) 280 else 220
        val body = joinWithinBudget(sigs, " | ", budget)
        return "$name: $body"
    }

    private fun formatFieldSig(f: PsiField): String {
        if (f is PsiEnumConstant) return f.name
        val t = safeTypeText(f.type)
        val n = f.name
        return if (t.isNotEmpty() && n.isNotEmpty()) "$t $n" else ""
    }

    private fun formatMethodCompact(m: PsiMethod): String {
        val name = m.name
        if (name.isEmpty()) return ""
        val params = formatParams(m, maxLen = 64)
        if (m.isConstructor) return "$name($params)"
        val ret = safeTypeText(m.returnType)
        return if (ret.isNotEmpty()) "$ret $name($params)" else "$name($params)"
    }

    private fun formatParams(method: PsiMethod, maxLen: Int): String {
        val params = method.parameterList.parameters
        if (params.isEmpty()) return ""
        val raw = params.joinToString(", ") { p ->
            val t = safeTypeText(p.type)
            val n = p.name
            if (t.isNotEmpty()) "$t $n" else n
        }
        if (raw.length <= maxLen) return raw
        val typeOnly = params.joinToString(", ") { p ->
            safeTypeText(p.type).ifEmpty { p.name }
        }
        if (typeOnly.length <= maxLen) return typeOnly
        return if (maxLen >= 4) typeOnly.substring(0, maxLen - 3).trimEnd() + "..." else "..."
    }

    private fun safeTypeText(type: PsiType?): String {
        if (type == null) return ""
        return try {
            type.presentableText
        } catch (e: ProcessCanceledException) {
            throw e
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            ""
        }
    }

    private fun joinWithinBudget(items: List<String>, sep: String, maxChars: Int): String {
        if (items.isEmpty() || maxChars <= 0) return ""
        val sb = StringBuilder()
        for (item in items) {
            if (item.isEmpty()) continue
            val candidateLen = if (sb.isEmpty()) item.length else sb.length + sep.length + item.length
            if (candidateLen <= maxChars) {
                if (sb.isNotEmpty()) sb.append(sep)
                sb.append(item)
            } else {
                if (sb.isEmpty()) {
                    return if (maxChars >= 16) item.substring(0, maxChars - 3) + "..." else item.substring(0, maxChars)
                }
                break
            }
        }
        return sb.toString()
    }
}
