package com.dsautocomplete.core.context

import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.psi.JavaTokenType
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
import java.util.concurrent.CancellationException

object JavaPsiContextExtractor {

    data class JavaPsiContext(
        val scopeChain: String = "",
        val classOutline: String = "",
        val relatedTypesLine: String = "",
    )

    private const val MAX_RELATED_TYPES = 4
    private const val MAX_OUTLINE_CHARS = 700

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

    private fun formatVisibilityAndClassMods(owner: PsiModifierListOwner): String {
        val mods = mutableListOf<String>()
        when {
            owner.hasModifierProperty(PsiModifier.PUBLIC) -> mods.add("public")
            owner.hasModifierProperty(PsiModifier.PROTECTED) -> mods.add("protected")
            owner.hasModifierProperty(PsiModifier.PRIVATE) -> mods.add("private")
        }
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
        val kind = when {
            psiClass.isAnnotationType -> "@interface"
            psiClass.isInterface -> "interface"
            psiClass.isEnum -> "enum"
            psiClass.isRecord -> "record"
            else -> "class"
        }
        val mods = formatVisibilityAndClassMods(psiClass)
        return listOf(mods, kind, name).filter { it.isNotEmpty() }.joinToString(" ")
    }

    private fun formatMethodScopeHeader(method: PsiMethod): String {
        val mods = mutableListOf<String>()
        when {
            method.hasModifierProperty(PsiModifier.PUBLIC) -> mods.add("public")
            method.hasModifierProperty(PsiModifier.PROTECTED) -> mods.add("protected")
            method.hasModifierProperty(PsiModifier.PRIVATE) -> mods.add("private")
        }
        if (method.hasModifierProperty(PsiModifier.STATIC)) mods.add("static")
        if (method.hasModifierProperty(PsiModifier.DEFAULT)) mods.add("default")
        val ret = if (method.isConstructor) "" else safeTypeText(method.returnType)
        val params = formatParams(method, maxLen = 64)
        val modStr = mods.joinToString(" ")
        val head = if (ret.isNotEmpty()) "$ret ${method.name}($params)" else "${method.name}($params)"
        return if (modStr.isNotEmpty()) "$modStr $head" else head
    }

    private fun buildClassOutline(enclosingClass: PsiClass?, psiFile: PsiJavaFile): String {
        var target = enclosingClass ?: psiFile.classes.firstOrNull() ?: return ""
        while (target is PsiAnonymousClass) {
            target = PsiTreeUtil.getParentOfType(target, PsiClass::class.java, true)
                ?: psiFile.classes.firstOrNull()
                ?: return ""
        }
        val clsName = target.name ?: return ""
        val kind = when {
            target.isAnnotationType -> "@interface"
            target.isInterface -> "interface"
            target.isEnum -> "enum"
            target.isRecord -> "record"
            else -> "class"
        }
        val parts = mutableListOf<String>()
        parts.add("$kind $clsName")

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

        val nonPrivateMethods = target.methods.filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }
        val privateMethods = target.methods.filter { it.hasModifierProperty(PsiModifier.PRIVATE) }
        val chosenMethods = (nonPrivateMethods + privateMethods).take(16)
        for (m in chosenMethods) {
            val sig = formatMethodCompact(m)
            if (sig.isNotEmpty()) parts.add(sig)
        }

        return joinWithinBudget(parts, " | ", MAX_OUTLINE_CHARS)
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

        for (ctor in cls.constructors.filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }.take(2)) {
            sigs.add("${cls.name}(${formatParams(ctor, maxLen = 64)})")
        }

        val declaredMethods = cls.methods.filter {
            !it.isConstructor &&
                (cls.isInterface || !it.hasModifierProperty(PsiModifier.PRIVATE))
        }
        val chosenMethods = mutableListOf<PsiMethod>()
        val seenMethodKeys = HashSet<String>()
        for (m in declaredMethods) {
            if (chosenMethods.size >= 6) break
            chosenMethods.add(m)
            val key = safePsi("") { "${m.name}#${m.parameterList.parametersCount}" }
            if (key.isNotEmpty()) seenMethodKeys.add(key)
        }
        if (declaredMethods.size < 4 && chosenMethods.size < 6) {
            val supers = safePsi(emptyArray<PsiClass>()) { cls.supers }
            for (sup in supers) {
                if (chosenMethods.size >= 6) break
                val supValid = safePsi(false) { sup.isValid }
                if (!supValid) continue
                val sqn = safePsi("") { sup.qualifiedName ?: "" }
                if (sqn == "java.lang.Object" || isJdkOrPlatformType(sqn)) continue
                val supMethods = safePsi(emptyArray<PsiMethod>()) { sup.methods }
                for (m in supMethods) {
                    if (chosenMethods.size >= 6) break
                    val nonPrivate = safePsi(false) {
                        !m.isConstructor && (sup.isInterface || !m.hasModifierProperty(PsiModifier.PRIVATE))
                    }
                    if (!nonPrivate) continue
                    val key = safePsi("") { "${m.name}#${m.parameterList.parametersCount}" }
                    if (key.isNotEmpty() && seenMethodKeys.add(key)) {
                        chosenMethods.add(m)
                    }
                }
            }
        }
        for (m in chosenMethods) {
            val sig = formatMethodCompact(m)
            if (sig.isNotEmpty()) sigs.add(sig)
        }

        if (sigs.isEmpty()) {
            for (f in cls.fields.filter { !it.hasModifierProperty(PsiModifier.PRIVATE) }.take(6)) {
                val sig = formatFieldSig(f)
                if (sig.isNotEmpty()) sigs.add(sig)
            }
        }

        if (sigs.isEmpty()) return name
        val body = joinWithinBudget(sigs, " | ", 220)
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
