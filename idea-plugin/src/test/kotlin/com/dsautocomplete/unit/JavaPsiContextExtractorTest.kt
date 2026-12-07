package com.dsautocomplete.unit

import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.intellij.codeInsight.multiverse.CodeInsightContext
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.Application
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Computable
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.Key
import com.intellij.openapi.util.UserDataHolder
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.pom.java.LanguageLevel
import com.intellij.psi.FileViewProvider
import com.intellij.psi.PsiAnnotation
import com.intellij.psi.PsiAnonymousClass
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiClassType
import com.intellij.psi.PsiCodeBlock
import com.intellij.psi.PsiDirectory
import com.intellij.psi.PsiDisjunctionType
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiElementVisitor
import com.intellij.psi.PsiEnumConstant
import com.intellij.psi.PsiField
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiJavaCodeReferenceElement
import com.intellij.psi.PsiJavaFile
import com.intellij.psi.PsiLocalVariable
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiMethod
import com.intellij.psi.PsiModifier
import com.intellij.psi.PsiParameter
import com.intellij.psi.PsiParameterList
import com.intellij.psi.PsiRecordComponent
import com.intellij.psi.PsiSubstitutor
import com.intellij.psi.PsiTreeChangeListener
import com.intellij.psi.PsiType
import com.intellij.psi.PsiWildcardType
import com.intellij.psi.search.GlobalSearchScope
import com.intellij.psi.util.CachedValue
import com.intellij.psi.util.CachedValueProvider
import com.intellij.psi.util.CachedValuesManager
import com.intellij.psi.util.ParameterizedCachedValue
import com.intellij.psi.util.ParameterizedCachedValueProvider
import com.intellij.psi.util.PsiModificationTracker
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.lang.reflect.Proxy

class JavaPsiContextExtractorTest {

    private class NodeState(
        val debugName: String,
        var parent: PsiElement? = null,
        var children: MutableList<PsiElement> = mutableListOf(),
        val handlers: MutableMap<String, (Array<out Any?>?) -> Any?> = mutableMapOf(),
    )

    private inline fun <reified T : Any> makeProxy(
        state: NodeState,
        vararg extraInterfaces: Class<*>,
    ): T {
        val ifaces = (listOf(T::class.java) + extraInterfaces).distinct().toTypedArray()
        lateinit var proxyObj: T
        val handler = java.lang.reflect.InvocationHandler { proxy, method, args ->
            when (method.name) {
                "equals" -> proxy === args?.getOrNull(0)
                "hashCode" -> System.identityHashCode(proxy)
                "toString" -> state.debugName
                "isValid" -> true
                "getParent" -> state.parent
                "getChildren" -> state.children.toTypedArray()
                "getFirstChild" -> state.children.firstOrNull()
                "getLastChild" -> state.children.lastOrNull()
                "getNextSibling" -> {
                    val p = state.parent
                    if (p == null) null else {
                        val siblings = p.children.toList()
                        val idx = siblings.indexOfFirst { it === proxy }
                        if (idx >= 0 && idx + 1 < siblings.size) siblings[idx + 1] else null
                    }
                }
                "getPrevSibling" -> {
                    val p = state.parent
                    if (p == null) null else {
                        val siblings = p.children.toList()
                        val idx = siblings.indexOfFirst { it === proxy }
                        if (idx > 0) siblings[idx - 1] else null
                    }
                }
                "accept" -> {
                    val visitor = args?.getOrNull(0) as? PsiElementVisitor
                    if (visitor != null && proxy is PsiElement) visitor.visitElement(proxy)
                    null
                }
                "acceptChildren" -> {
                    val visitor = args?.getOrNull(0) as? PsiElementVisitor
                    if (visitor != null) {
                        for (ch in state.children) ch.accept(visitor)
                    }
                    null
                }
                else -> {
                    state.handlers[method.name]?.invoke(args) ?: defaultReturnValue(method.returnType)
                }
            }
        }
        @Suppress("UNCHECKED_CAST")
        proxyObj = Proxy.newProxyInstance(T::class.java.classLoader, ifaces, handler) as T
        return proxyObj
    }

    private fun defaultReturnValue(rt: Class<*>): Any? = when (rt) {
        Boolean::class.javaPrimitiveType -> false
        Int::class.javaPrimitiveType -> 0
        Long::class.javaPrimitiveType -> 0L
        Double::class.javaPrimitiveType -> 0.0
        Float::class.javaPrimitiveType -> 0f
        String::class.java -> ""
        else -> if (rt.isArray) java.lang.reflect.Array.newInstance(rt.componentType, 0) else null
    }

    private fun linkChild(parentState: NodeState, parentProxy: PsiElement, childState: NodeState, childProxy: PsiElement) {
        childState.parent = parentProxy
        parentState.children.add(childProxy)
    }

    @Suppress("OVERRIDE_DEPRECATION")
    private fun mockPsiManager(): PsiManager {
        val cvm = object : CachedValuesManager() {
            override fun <T : Any?> createCachedValue(provider: CachedValueProvider<T>, trackValue: Boolean): CachedValue<T> {
                val ps = NodeState("CachedValue")
                ps.handlers["getValue"] = { provider.compute()?.value }
                return makeProxy(ps)
            }
            override fun <T : Any?> createCachedValue(dataHolder: UserDataHolder, provider: CachedValueProvider<T>, trackValue: Boolean): CachedValue<T> =
                createCachedValue(provider, trackValue)
            override fun <T : Any?, P : Any?> createParameterizedCachedValue(provider: ParameterizedCachedValueProvider<T, P>, trackValue: Boolean): ParameterizedCachedValue<T, P> {
                val ps = NodeState("ParamCachedValue")
                return makeProxy(ps)
            }
            override fun <T : Any?, P : Any?> createParameterizedCachedValue(dataHolder: UserDataHolder, provider: ParameterizedCachedValueProvider<T, P>, trackValue: Boolean): ParameterizedCachedValue<T, P> =
                createParameterizedCachedValue(provider, trackValue)
            override fun trackKeyHolder(dataHolder: UserDataHolder, key: Key<*>) {}
            override fun <T : Any?> getCachedValue(dataHolder: UserDataHolder, key: Key<CachedValue<T>>, provider: CachedValueProvider<T>, trackValue: Boolean): T =
                provider.compute()!!.value
        }
        val projState = NodeState("Project")
        projState.handlers["getService"] = { args ->
            if (args?.getOrNull(0) == CachedValuesManager::class.java) cvm else null
        }
        val fakeProject = makeProxy<Project>(projState)
        val fakeTracker = makeProxy<PsiModificationTracker>(NodeState("Tracker"))
        return object : PsiManager() {
            override fun getProject(): Project = fakeProject
            override fun findFile(file: VirtualFile): PsiFile? = null
            override fun findFile(file: VirtualFile, context: CodeInsightContext): PsiFile? = null
            override fun findViewProvider(file: VirtualFile): FileViewProvider? = null
            override fun findViewProvider(file: VirtualFile, context: CodeInsightContext): FileViewProvider? = null
            override fun findDirectory(file: VirtualFile): PsiDirectory? = null
            override fun areElementsEquivalent(element1: PsiElement?, element2: PsiElement?): Boolean = element1 === element2
            override fun reloadFromDisk(psiFile: PsiFile) {}
            override fun addPsiTreeChangeListener(listener: PsiTreeChangeListener) {}
            override fun addPsiTreeChangeListener(listener: PsiTreeChangeListener, parentDisposable: Disposable) {}
            override fun addPsiTreeChangeListenerBackgroundable(listener: PsiTreeChangeListener, parentDisposable: Disposable) {}
            override fun removePsiTreeChangeListener(listener: PsiTreeChangeListener) {}
            override fun getModificationTracker(): PsiModificationTracker = fakeTracker
            override fun startBatchFilesProcessingMode() {}
            override fun finishBatchFilesProcessingMode() {}
            override fun <T : Any?> runInBatchFilesMode(runnable: Computable<T>): T = runnable.compute()
            override fun isDisposed(): Boolean = false
            override fun dropResolveCaches() {}
            override fun dropPsiCaches() {}
            override fun isInProject(element: PsiElement): Boolean = true
            override fun findCachedViewProvider(vFile: VirtualFile): FileViewProvider? = null
        }
    }

    private fun simpleType(
        canonical: String,
        presentable: String,
        resolved: PsiClass? = null,
        typeParams: Array<PsiType> = emptyArray(),
    ): PsiClassType {
        return object : PsiClassType(LanguageLevel.JDK_17, PsiAnnotation.EMPTY_ARRAY) {
            override fun resolve(): PsiClass? = resolved
            override fun getClassName(): String = presentable.substringBefore('<')
            override fun getParameters(): Array<PsiType> = typeParams
            override fun resolveGenerics(): ClassResolveResult = object : ClassResolveResult {
                override fun getElement(): PsiClass? = resolved
                override fun getSubstitutor(): PsiSubstitutor = PsiSubstitutor.EMPTY
                override fun isPackagePrefixPackageReference(): Boolean = false
                override fun isAccessible(): Boolean = true
                override fun isStaticsScopeCorrect(): Boolean = true
                override fun getCurrentFileResolveScope(): PsiElement? = null
                override fun isValidResult(): Boolean = resolved != null
            }
            override fun rawType(): PsiClassType = this
            override fun getResolveScope(): GlobalSearchScope = GlobalSearchScope.EMPTY_SCOPE
            override fun getLanguageLevel(): LanguageLevel = LanguageLevel.JDK_17
            override fun setLanguageLevel(languageLevel: LanguageLevel): PsiClassType = this
            override fun getPresentableText(): String = presentable
            override fun getCanonicalText(): String = canonical
            override fun isValid(): Boolean = true
            override fun equalsToText(text: String): Boolean = text == canonical || text == presentable
            override fun getSuperTypes(): Array<PsiType> = PsiType.EMPTY_ARRAY
        }
    }

    private fun mockMethod(
        name: String,
        retType: PsiType?,
        visibility: String = PsiModifier.PUBLIC,
        isCtor: Boolean = false,
        params: List<Pair<String, PsiType>> = emptyList(),
        body: PsiCodeBlock? = null,
    ): Pair<NodeState, PsiMethod> {
        val st = NodeState("Method($name)")
        val paramProxies = params.map { (pName, pType) ->
            val ps = NodeState("Param($pName)")
            ps.handlers["getName"] = { pName }
            ps.handlers["getType"] = { pType }
            makeProxy<PsiParameter>(ps)
        }.toTypedArray()
        val plState = NodeState("ParamList($name)")
        plState.handlers["getParameters"] = { paramProxies }
        val paramList = makeProxy<PsiParameterList>(plState)

        st.handlers["getName"] = { name }
        st.handlers["isConstructor"] = { isCtor }
        st.handlers["getReturnType"] = { retType }
        st.handlers["getParameterList"] = { paramList }
        st.handlers["getBody"] = { body }
        st.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) == visibility }
        return st to makeProxy(st)
    }

    private fun mockClass(
        name: String,
        qualifiedName: String = "com.acme.$name",
        isEnum: Boolean = false,
        isInterface: Boolean = false,
        isRecord: Boolean = false,
        visibility: String = PsiModifier.PUBLIC,
        fields: List<PsiField> = emptyList(),
        methods: List<PsiMethod> = emptyList(),
        ctors: List<PsiMethod> = emptyList(),
    ): Pair<NodeState, PsiClass> {
        val st = NodeState("Class($name)")
        st.handlers["getName"] = { name }
        st.handlers["getQualifiedName"] = { qualifiedName }
        st.handlers["isEnum"] = { isEnum }
        st.handlers["isInterface"] = { isInterface }
        st.handlers["isRecord"] = { isRecord }
        st.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) == visibility }
        st.handlers["getFields"] = { fields.toTypedArray() }
        st.handlers["getMethods"] = { methods.toTypedArray() }
        st.handlers["getConstructors"] = { ctors.toTypedArray() }
        st.handlers["getRecordComponents"] = { emptyArray<PsiRecordComponent>() }
        return st to makeProxy(st)
    }

    @Test
    fun extractIncludesPrivateHelpersAndFormatsEnumConstantsConcisely() {
        val statusType = simpleType("com.acme.Status", "Status")
        fun enumConst(name: String): PsiEnumConstant {
            val es = NodeState("EnumConst($name)")
            es.handlers["getName"] = { name }
            es.handlers["getType"] = { statusType }
            return makeProxy(es)
        }
        val codeFieldState = NodeState("Field(code)")
        val intType = simpleType("int", "int")
        codeFieldState.handlers["getName"] = { "code" }
        codeFieldState.handlers["getType"] = { intType }
        codeFieldState.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) == PsiModifier.PRIVATE }
        val codeField = makeProxy<PsiField>(codeFieldState)

        val (_, pubMethod) = mockMethod("label", simpleType("java.lang.String", "String"), PsiModifier.PUBLIC)
        val (_, privHelper) = mockMethod("normalize", simpleType("java.lang.String", "String"), PsiModifier.PRIVATE)

        val (clsState, enumCls) = mockClass(
            name = "Status",
            isEnum = true,
            fields = listOf(enumConst("PENDING"), enumConst("PAID"), codeField),
            methods = listOf(pubMethod, privHelper),
        )

        val leafState = NodeState("Leaf")
        val leaf = makeProxy<PsiElement>(leafState)
        linkChild(clsState, enumCls, leafState, leaf)

        val fileState = NodeState("File(Status.java)")
        fileState.handlers["getTextLength"] = { 100 }
        fileState.handlers["findElementAt"] = { leaf }
        fileState.handlers["getClasses"] = { arrayOf(enumCls) }
        val psiFile = makeProxy<PsiJavaFile>(fileState)
        linkChild(fileState, psiFile, clsState, enumCls)

        val ctx = JavaPsiContextExtractor.extract(psiFile, 50)
        assertTrue(ctx.classOutline.contains("PENDING, PAID"), ctx.classOutline)
        assertFalse(ctx.classOutline.contains("Status PENDING"), ctx.classOutline)
        assertTrue(ctx.classOutline.contains("int code"), ctx.classOutline)
        assertTrue(ctx.classOutline.contains("String label()"), ctx.classOutline)
        assertTrue(ctx.classOutline.contains("String normalize()"), "Private helper must be included: ${ctx.classOutline}")
    }

    @Test
    fun extractSkipsAnonymousClassInOutlineAndRendersNewBaseRefInScopeChain() {
        val (_, outerMethod) = mockMethod("schedule", simpleType("void", "void"), PsiModifier.PUBLIC)
        val (outerState, outerCls) = mockClass(name = "Scheduler", methods = listOf(outerMethod))

        val refState = NodeState("Ref(Runnable)")
        refState.handlers["getReferenceName"] = { "Runnable" }
        val baseRef = makeProxy<PsiJavaCodeReferenceElement>(refState)

        val anonState = NodeState("Anon(Runnable)")
        anonState.handlers["getName"] = { null }
        anonState.handlers["getBaseClassReference"] = { baseRef }
        anonState.handlers["getBaseClassType"] = { simpleType("java.lang.Runnable", "Runnable") }
        val anonCls = makeProxy<PsiAnonymousClass>(anonState)

        val (runState, runMethod) = mockMethod("run", simpleType("void", "void"), PsiModifier.PUBLIC)
        val leafState = NodeState("Leaf")
        val leaf = makeProxy<PsiElement>(leafState)

        val fileState = NodeState("File(Scheduler.java)")
        fileState.handlers["getTextLength"] = { 200 }
        fileState.handlers["findElementAt"] = { leaf }
        fileState.handlers["getClasses"] = { arrayOf(outerCls) }
        val psiFile = makeProxy<PsiJavaFile>(fileState)

        linkChild(fileState, psiFile, outerState, outerCls)
        val (outerMethodState, outerMethodProxy) = mockMethod("schedule", simpleType("void", "void"), PsiModifier.PUBLIC)
        linkChild(outerState, outerCls, outerMethodState, outerMethodProxy)
        linkChild(outerMethodState, outerMethodProxy, anonState, anonCls)
        linkChild(anonState, anonCls, runState, runMethod)
        linkChild(runState, runMethod, leafState, leaf)

        val ctx = JavaPsiContextExtractor.extract(psiFile, 120)
        assertTrue(ctx.classOutline.contains("class Scheduler"), "Should keep enclosing named class outline: ${ctx.classOutline}")
        assertEquals("public class Scheduler > public void schedule() > new Runnable > public void run()", ctx.scopeChain)
    }

    @Test
    fun extractUnwrapsWildcardAndDisjunctionTypesAndSurvivesIndexNotReady() {
        val disp = Disposer.newDisposable("JavaPsiContextExtractorTest")
        if (ApplicationManager.getApplication() == null) {
            val appState = NodeState("Application")
            appState.handlers["isUnitTestMode"] = { true }
            appState.handlers["isHeadlessEnvironment"] = { true }
            appState.handlers["isDisposed"] = { false }
            ApplicationManager.setApplication(makeProxy<Application>(appState), disp)
        }
        try {
            val mgr = mockPsiManager()

            val (_, orderGetId) = mockMethod("id", simpleType("java.lang.String", "String"))
            val (_, orderCls) = mockClass(name = "Order", qualifiedName = "com.acme.Order", methods = listOf(orderGetId))
            val orderType = simpleType("com.acme.Order", "Order", resolved = orderCls)

            val (_, errMsg) = mockMethod("code", simpleType("int", "int"))
            val (_, customExCls) = mockClass(name = "OrderException", qualifiedName = "com.acme.OrderException", methods = listOf(errMsg))
            val customExType = simpleType("com.acme.OrderException", "OrderException", resolved = customExCls)

            val wildcardType = PsiWildcardType.createExtends(mgr, orderType)
            val listWildcardType = simpleType(
                canonical = "java.util.List<? extends com.acme.Order>",
                presentable = "List<? extends Order>",
                resolved = null,
                typeParams = arrayOf(wildcardType),
            )

            val disjType = PsiDisjunctionType(listOf(customExType), mgr)

            val brokenLocalState = NodeState("BrokenVar")
            brokenLocalState.handlers["getType"] = { throw IndexNotReadyException.create() }
            val brokenLocal = makeProxy<PsiLocalVariable>(brokenLocalState)

            val catchLocalState = NodeState("CatchEx")
            catchLocalState.handlers["getType"] = { disjType }
            val catchLocal = makeProxy<PsiLocalVariable>(catchLocalState)

            val bodyState = NodeState("Body")
            val body = makeProxy<PsiCodeBlock>(bodyState)
            linkChild(bodyState, body, brokenLocalState, brokenLocal)
            linkChild(bodyState, body, catchLocalState, catchLocal)

            val fieldState = NodeState("Field(orders)")
            fieldState.handlers["getName"] = { "orders" }
            fieldState.handlers["getType"] = { listWildcardType }
            val field = makeProxy<PsiField>(fieldState)

            val (methodState, method) = mockMethod(
                name = "process",
                retType = simpleType("void", "void"),
                body = body,
            )
            val (clsState, cls) = mockClass(
                name = "Handler",
                fields = listOf(field),
                methods = listOf(method),
            )
            val leafState = NodeState("Leaf")
            val leaf = makeProxy<PsiElement>(leafState)

            val fileState = NodeState("File(Handler.java)")
            fileState.handlers["getTextLength"] = { 100 }
            fileState.handlers["findElementAt"] = { leaf }
            fileState.handlers["getClasses"] = { arrayOf(cls) }
            val psiFile = makeProxy<PsiJavaFile>(fileState)

            linkChild(fileState, psiFile, clsState, cls)
            linkChild(clsState, cls, methodState, method)
            linkChild(methodState, method, bodyState, body)
            linkChild(bodyState, body, leafState, leaf)

            val ctx = JavaPsiContextExtractor.extract(psiFile, 50)
            assertTrue(ctx.relatedTypesLine.contains("OrderException: int code()"), ctx.relatedTypesLine)
            assertTrue(ctx.relatedTypesLine.contains("Order: String id()"), ctx.relatedTypesLine)

            val pceFileState = NodeState("PceFile")
            pceFileState.handlers["getTextLength"] = { 10 }
            pceFileState.handlers["findElementAt"] = { throw ProcessCanceledException() }
            val pceFile = makeProxy<PsiJavaFile>(pceFileState)
            assertThrows(ProcessCanceledException::class.java) {
                JavaPsiContextExtractor.extract(pceFile, 5)
            }
        } finally {
            Disposer.dispose(disp)
        }
    }
}
