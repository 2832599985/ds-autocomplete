package com.dsautocomplete.unit

import com.dsautocomplete.core.context.JavaPsiContextExtractor
import com.intellij.openapi.application.Application
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.module.Module
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.IndexNotReadyException
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.LightVirtualFile
import com.intellij.pom.java.LanguageLevel
import com.intellij.psi.JavaTokenType
import com.intellij.psi.PsiAnnotation
import com.intellij.psi.PsiClass
import com.intellij.psi.PsiClassType
import com.intellij.psi.PsiCodeBlock
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiElementVisitor
import com.intellij.psi.PsiErrorElement
import com.intellij.psi.PsiExpressionStatement
import com.intellij.psi.PsiField
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiIdentifier
import com.intellij.psi.PsiImportList
import com.intellij.psi.PsiImportStatement
import com.intellij.psi.PsiImportStaticStatement
import com.intellij.psi.PsiJavaCodeReferenceElement
import com.intellij.psi.PsiJavaFile
import com.intellij.psi.PsiJavaToken
import com.intellij.psi.PsiKeyword
import com.intellij.psi.PsiMethod
import com.intellij.psi.PsiMethodCallExpression
import com.intellij.psi.PsiMethodReferenceExpression
import com.intellij.psi.PsiModifier
import com.intellij.psi.PsiModifierList
import com.intellij.psi.PsiParameter
import com.intellij.psi.PsiParameterList
import com.intellij.psi.PsiRecordComponent
import com.intellij.psi.PsiReferenceExpression
import com.intellij.psi.PsiSubstitutor
import com.intellij.psi.PsiType
import com.intellij.psi.PsiTypeElement
import com.intellij.psi.PsiWhiteSpace
import com.intellij.psi.search.GlobalSearchScope
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.lang.reflect.Proxy

class JavaCrossModulePsiContextTest {

    @AfterEach
    fun tearDown() {
        JavaPsiContextExtractor.crossModuleLookupOverride = null
    }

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
                else -> state.handlers[method.name]?.invoke(args) ?: defaultReturnValue(method.returnType)
            }
        }
        @Suppress("UNCHECKED_CAST")
        return Proxy.newProxyInstance(T::class.java.classLoader, ifaces, handler) as T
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

    private fun simpleType(
        canonical: String,
        presentable: String,
        resolved: PsiClass? = null,
    ): PsiClassType {
        return object : PsiClassType(LanguageLevel.JDK_17, PsiAnnotation.EMPTY_ARRAY) {
            override fun resolve(): PsiClass? = resolved
            override fun getClassName(): String = presentable.substringBefore('<')
            override fun getParameters(): Array<PsiType> = PsiType.EMPTY_ARRAY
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
        modifiers: Set<String> = setOf(PsiModifier.PUBLIC),
        isCtor: Boolean = false,
        params: List<Pair<String, PsiType>> = emptyList(),
        body: PsiCodeBlock? = null,
        bodyText: String = "",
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
        plState.handlers["getParametersCount"] = { paramProxies.size }
        val paramList = makeProxy<PsiParameterList>(plState)

        st.handlers["getName"] = { name }
        st.handlers["isConstructor"] = { isCtor }
        st.handlers["getReturnType"] = { retType }
        st.handlers["getParameterList"] = { paramList }
        st.handlers["getBody"] = { body }
        st.handlers["getText"] = { bodyText }
        st.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) in modifiers }
        return st to makeProxy(st)
    }

    private fun mockField(
        name: String,
        type: PsiType,
        modifiers: Set<String> = setOf(PsiModifier.PRIVATE),
    ): PsiField {
        val st = NodeState("Field($name)")
        st.handlers["getName"] = { name }
        st.handlers["getType"] = { type }
        st.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) in modifiers }
        val modState = NodeState("ModList(Field:$name)")
        val modProxy = makeProxy<PsiModifierList>(modState)
        st.handlers["getModifierList"] = { modProxy }
        return makeProxy(st)
    }

    private fun mockVirtualFile(path: String): VirtualFile {
        return object : LightVirtualFile(path.substringAfterLast('/')) {
            override fun getPath(): String = path
        }
    }

    private fun mockModule(name: String): Module {
        val st = NodeState("Module($name)")
        st.handlers["getName"] = { name }
        return makeProxy(st)
    }

    private fun mockClass(
        name: String,
        qualifiedName: String = "com.acme.$name",
        fields: List<PsiField> = emptyList(),
        methods: List<PsiMethod> = emptyList(),
        ctors: List<PsiMethod> = emptyList(),
        innerClasses: List<PsiClass> = emptyList(),
        containingVirtualFile: VirtualFile? = null,
    ): Pair<NodeState, PsiClass> {
        val st = NodeState("Class($name)")
        st.handlers["getName"] = { name }
        st.handlers["getQualifiedName"] = { qualifiedName }
        st.handlers["hasModifierProperty"] = { args -> args?.getOrNull(0) == PsiModifier.PUBLIC }
        st.handlers["getFields"] = { fields.toTypedArray() }
        st.handlers["getMethods"] = { methods.toTypedArray() }
        st.handlers["getConstructors"] = { ctors.toTypedArray() }
        st.handlers["getRecordComponents"] = { emptyArray<PsiRecordComponent>() }
        st.handlers["findInnerClassByName"] = { args ->
            val innerName = args?.getOrNull(0) as? String
            innerClasses.firstOrNull { it.name == innerName }
        }
        if (containingVirtualFile != null) {
            val cfState = NodeState("PsiFile(${containingVirtualFile.name})")
            cfState.handlers["getVirtualFile"] = { containingVirtualFile }
            val cf = makeProxy<PsiFile>(cfState)
            cfState.handlers["getOriginalFile"] = { cf }
            st.handlers["getContainingFile"] = { cf }
        }
        val modState = NodeState("ModList(Class:$name)")
        val modProxy = makeProxy<PsiModifierList>(modState)
        st.handlers["getModifierList"] = { modProxy }
        return st to makeProxy(st)
    }

    private fun mockImport(
        qualifiedName: String,
        isOnDemand: Boolean = false,
        resolved: PsiClass? = null,
        onResolve: (() -> PsiClass?)? = null,
    ): PsiImportStatement {
        val st = NodeState("Import($qualifiedName)")
        st.handlers["getQualifiedName"] = { qualifiedName }
        st.handlers["isOnDemand"] = { isOnDemand }
        st.handlers["resolve"] = { onResolve?.invoke() ?: resolved }
        return makeProxy(st)
    }

    private fun mockStaticImport(
        classFqn: String,
        memberName: String,
        isOnDemand: Boolean = false,
        resolvedTarget: PsiClass? = null,
        onResolveTarget: (() -> PsiClass?)? = null,
    ): PsiImportStaticStatement {
        val refState = NodeState("StaticImportRef($classFqn.$memberName)")
        refState.handlers["getQualifiedName"] = { if (isOnDemand) classFqn else "$classFqn.$memberName" }
        val refProxy = makeProxy<PsiJavaCodeReferenceElement>(refState)

        val st = NodeState("ImportStatic($classFqn.$memberName)")
        st.handlers["isOnDemand"] = { isOnDemand }
        st.handlers["getReferenceName"] = { if (isOnDemand) "" else memberName }
        st.handlers["getImportReference"] = { refProxy }
        st.handlers["resolveTargetClass"] = { onResolveTarget?.invoke() ?: resolvedTarget }
        return makeProxy(st)
    }

    private fun mockImportList(
        imports: List<PsiImportStatement> = emptyList(),
        staticImports: List<PsiImportStaticStatement> = emptyList(),
    ): PsiImportList {
        val st = NodeState("ImportList")
        st.handlers["getImportStatements"] = { imports.toTypedArray() }
        st.handlers["getImportStaticStatements"] = { staticImports.toTypedArray() }
        return makeProxy(st)
    }

    private fun mockJavaFile(
        name: String,
        packageName: String = "com.acme.web",
        enclosingClass: PsiClass,
        enclosingClassState: NodeState,
        leaf: PsiElement,
        importList: PsiImportList? = null,
        project: Project? = makeProxy(NodeState("BareProject")),
        virtualFile: VirtualFile? = null,
        fileText: String = "",
        textLength: Int = 200,
    ): PsiJavaFile {
        val fileState = NodeState("File($name)")
        fileState.handlers["getTextLength"] = { textLength }
        fileState.handlers["getText"] = { fileText }
        fileState.handlers["findElementAt"] = { leaf }
        fileState.handlers["getClasses"] = { arrayOf(enclosingClass) }
        fileState.handlers["getPackageName"] = { packageName }
        fileState.handlers["getImportList"] = { importList }
        fileState.handlers["getProject"] = { project }
        fileState.handlers["getVirtualFile"] = { virtualFile }
        val psiFile = makeProxy<PsiJavaFile>(fileState)
        fileState.handlers["getOriginalFile"] = { psiFile }
        linkChild(fileState, psiFile, enclosingClassState, enclosingClass)
        return psiFile
    }

    @Test
    fun staticDotAccessResolvesPsiClassAndPrioritizesStaticMethodsAndConstantsOverFourParams() {
        val strType = simpleType("java.lang.String", "String")
        val intType = simpleType("int", "int")
        val voidType = simpleType("void", "void")

        val (_, ctor) = mockMethod("OrderUtils", null, isCtor = true)
        val (_, instanceHelper) = mockMethod("legacyInstance", voidType, modifiers = setOf(PsiModifier.PUBLIC))
        val (_, staticCalc) = mockMethod(
            "calcTotal",
            intType,
            modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC),
            params = listOf("cents" to intType),
        )
        val (_, staticFormat) = mockMethod(
            "formatCode",
            strType,
            modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC),
            params = listOf("code" to strType),
        )
        val (_, privStatic) = mockMethod("secret", voidType, modifiers = setOf(PsiModifier.PRIVATE, PsiModifier.STATIC))
        val maxBatchField = mockField("MAX_BATCH", intType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC, PsiModifier.FINAL))
        val currencyField = mockField("DEFAULT_CURRENCY", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC, PsiModifier.FINAL))

        val (_, orderUtilsCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.util.OrderUtils",
            fields = listOf(maxBatchField, currencyField),
            methods = listOf(ctor, instanceHelper, staticCalc, staticFormat, privStatic),
            ctors = listOf(ctor),
        )

        val params = (1..4).map { idx ->
            val (_, m) = mockMethod("tag$idx", strType)
            val (_, pCls) = mockClass(name = "ParamType$idx", qualifiedName = "com.acme.ParamType$idx", methods = listOf(m))
            "p$idx" to simpleType("com.acme.ParamType$idx", "ParamType$idx", resolved = pCls)
        }

        fun extractWithBody(buildLeaf: (NodeState, PsiCodeBlock) -> PsiElement): String {
            val bodyState = NodeState("Body")
            val body = makeProxy<PsiCodeBlock>(bodyState)
            val leaf = buildLeaf(bodyState, body)
            val (methodState, method) = mockMethod("handle", voidType, params = params, body = body)
            val (clsState, callerCls) = mockClass(name = "OrderController", qualifiedName = "com.acme.web.OrderController", methods = listOf(method))
            linkChild(clsState, callerCls, methodState, method)
            linkChild(methodState, method, bodyState, body)
            val psiFile = mockJavaFile("OrderController.java", "com.acme.web", callerCls, clsState, leaf)
            return JavaPsiContextExtractor.extract(psiFile, 120).relatedTypesLine
        }

        // 1. OrderUtils.<caret> where qual.type is null and qual.resolve() -> PsiClass(OrderUtils)
        val dotRelated = extractWithBody { bodyState, body ->
            val stmtState = NodeState("Stmt")
            val stmt = makeProxy<PsiExpressionStatement>(stmtState)

            val qualState = NodeState("Qual(OrderUtils)")
            qualState.handlers["getType"] = { null }
            qualState.handlers["resolve"] = { orderUtilsCls }
            qualState.handlers["getText"] = { "OrderUtils" }
            val qual = makeProxy<PsiReferenceExpression>(qualState)

            val dotState = NodeState("Dot")
            dotState.handlers["getTokenType"] = { JavaTokenType.DOT }
            dotState.handlers["getText"] = { "." }
            val dot = makeProxy<PsiJavaToken>(dotState)

            val errState = NodeState("Err")
            val err = makeProxy<PsiErrorElement>(errState)

            linkChild(bodyState, body, stmtState, stmt)
            linkChild(stmtState, stmt, qualState, qual)
            linkChild(stmtState, stmt, dotState, dot)
            linkChild(stmtState, stmt, errState, err)
            err
        }
        assertTrue(dotRelated.startsWith("OrderUtils:"), "Expected OrderUtils in Slot #1: $dotRelated")
        assertFalse(dotRelated.contains("ParamType4:"), "4-slot cap must evict ParamType4: $dotRelated")
        val orderSummary = dotRelated.substringBefore("; ")
        val idxCalc = orderSummary.indexOf("int calcTotal(int cents)")
        val idxInst = orderSummary.indexOf("void legacyInstance()")
        val idxConst = orderSummary.indexOf("int MAX_BATCH")
        assertTrue(idxCalc >= 0 && idxInst > idxCalc, "Static methods must precede instance methods: $orderSummary")
        assertTrue(idxConst in 0 until idxInst, "Static constants should appear with static methods: $orderSummary")
        assertFalse(orderSummary.contains("secret"), "Private static method must be excluded: $orderSummary")

        // 2. Partial call OrderUtils.calc<caret> inside PsiReferenceExpression
        val partialRelated = extractWithBody { bodyState, body ->
            val qualState = NodeState("Qual(OrderUtils)")
            qualState.handlers["getType"] = { null }
            qualState.handlers["resolve"] = { orderUtilsCls }
            val qual = makeProxy<PsiReferenceExpression>(qualState)

            val refState = NodeState("Ref(OrderUtils.calc)")
            refState.handlers["getQualifierExpression"] = { qual }
            val ref = makeProxy<PsiReferenceExpression>(refState)

            val identState = NodeState("Ident(calc)")
            identState.handlers["getText"] = { "calc" }
            val ident = makeProxy<PsiIdentifier>(identState)

            linkChild(bodyState, body, refState, ref)
            linkChild(refState, ref, qualState, qual)
            linkChild(refState, ref, identState, ident)
            ident
        }
        assertTrue(partialRelated.startsWith("OrderUtils: int calcTotal(int cents)"), partialRelated)

        // 3. Constants-only class OrderConstants.<caret> (zero methods)
        val (_, constCls) = mockClass(
            name = "OrderConstants",
            qualifiedName = "com.acme.util.OrderConstants",
            fields = listOf(
                mockField("MAX_SIZE", intType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC, PsiModifier.FINAL)),
                mockField("DEFAULT_CURRENCY", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC, PsiModifier.FINAL)),
            ),
        )
        val constRelated = extractWithBody { bodyState, body ->
            val qualState = NodeState("Qual(OrderConstants)")
            qualState.handlers["getType"] = { null }
            qualState.handlers["resolve"] = { constCls }
            val qual = makeProxy<PsiReferenceExpression>(qualState)

            val refState = NodeState("Ref(OrderConstants.)")
            refState.handlers["getQualifierExpression"] = { qual }
            refState.handlers["getText"] = { "OrderConstants." }
            val ref = makeProxy<PsiReferenceExpression>(refState)

            val wsState = NodeState("Ws")
            linkChild(bodyState, body, refState, ref)
            linkChild(refState, ref, qualState, qual)
            val ws = makeProxy<PsiWhiteSpace>(wsState)
            linkChild(bodyState, body, wsState, ws)
            ws
        }
        assertTrue(constRelated.startsWith("OrderConstants: int MAX_SIZE | String DEFAULT_CURRENCY"), constRelated)
    }

    @Test
    fun nestedAndFqnStaticDotAccessResolvesAcrossImportsAndJavaPsiFacade() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, innerRun) = mockMethod("buildKey", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC))
        val (_, innerCls) = mockClass(
            name = "Inner",
            qualifiedName = "com.acme.domain.Outer.Inner",
            methods = listOf(innerRun),
        )
        val (_, outerCls) = mockClass(
            name = "Outer",
            qualifiedName = "com.acme.domain.Outer",
            innerClasses = listOf(innerCls),
        )
        val (_, taxMethod) = mockMethod("computeTax", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC))
        val (_, taxCls) = mockClass(
            name = "TaxUtils",
            qualifiedName = "com.acme.billing.TaxUtils",
            methods = listOf(taxMethod),
        )

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = when (fqn) {
                    "com.acme.domain.Outer" -> outerCls
                    "com.acme.billing.TaxUtils" -> taxCls
                    else -> null
                }
                override fun findClassesByShortName(shortName: String): Array<PsiClass> = emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        // 1. Imported Outer -> unresolved Outer.Inner.<caret>
        val bodyState1 = NodeState("Body1")
        val body1 = makeProxy<PsiCodeBlock>(bodyState1)
        val qualOuterState = NodeState("Qual(Outer)")
        qualOuterState.handlers["getText"] = { "Outer" }
        val qualOuter = makeProxy<PsiReferenceExpression>(qualOuterState)
        val qualInnerState = NodeState("Qual(Outer.Inner)")
        qualInnerState.handlers["getQualifierExpression"] = { qualOuter }
        qualInnerState.handlers["getReferenceName"] = { "Inner" }
        qualInnerState.handlers["getText"] = { "Outer.Inner" }
        val qualInner = makeProxy<PsiReferenceExpression>(qualInnerState)
        val dotState1 = NodeState("Dot1")
        dotState1.handlers["getTokenType"] = { JavaTokenType.DOT }
        dotState1.handlers["getText"] = { "." }
        val dot1 = makeProxy<PsiJavaToken>(dotState1)
        val parentRefState1 = NodeState("Ref(Outer.Inner.)")
        parentRefState1.handlers["getQualifierExpression"] = { qualInner }
        val parentRef1 = makeProxy<PsiReferenceExpression>(parentRefState1)
        linkChild(bodyState1, body1, parentRefState1, parentRef1)
        linkChild(parentRefState1, parentRef1, qualInnerState, qualInner)
        linkChild(parentRefState1, parentRef1, dotState1, dot1)

        val (mState1, m1) = mockMethod("run", voidType, body = body1)
        val (cState1, c1) = mockClass("Caller", qualifiedName = "com.acme.web.Caller", methods = listOf(m1))
        linkChild(cState1, c1, mState1, m1)
        linkChild(mState1, m1, bodyState1, body1)
        val importList1 = mockImportList(imports = listOf(mockImport("com.acme.domain.Outer", resolved = outerCls)))
        val file1 = mockJavaFile("Caller.java", "com.acme.web", c1, cState1, dot1, importList = importList1)

        val related1 = JavaPsiContextExtractor.extract(file1, 80).relatedTypesLine
        assertTrue(related1.startsWith("Inner: String buildKey()"), related1)

        // 2. Unimported FQN com.acme.billing.TaxUtils.<caret>
        val bodyState2 = NodeState("Body2")
        val body2 = makeProxy<PsiCodeBlock>(bodyState2)
        val fqnQualState = NodeState("Qual(com.acme.billing.TaxUtils)")
        fqnQualState.handlers["getText"] = { "com.acme.billing.TaxUtils" }
        val fqnQual = makeProxy<PsiReferenceExpression>(fqnQualState)
        val dotState2 = NodeState("Dot2")
        dotState2.handlers["getTokenType"] = { JavaTokenType.DOT }
        dotState2.handlers["getText"] = { "." }
        val dot2 = makeProxy<PsiJavaToken>(dotState2)
        val parentRefState2 = NodeState("Ref(com.acme.billing.TaxUtils.)")
        parentRefState2.handlers["getQualifierExpression"] = { fqnQual }
        val parentRef2 = makeProxy<PsiReferenceExpression>(parentRefState2)
        linkChild(bodyState2, body2, parentRefState2, parentRef2)
        linkChild(parentRefState2, parentRef2, fqnQualState, fqnQual)
        linkChild(parentRefState2, parentRef2, dotState2, dot2)

        val (mState2, m2) = mockMethod("tax", voidType, body = body2)
        val (cState2, c2) = mockClass("TaxCaller", qualifiedName = "com.acme.web.TaxCaller", methods = listOf(m2))
        linkChild(cState2, c2, mState2, m2)
        linkChild(mState2, m2, bodyState2, body2)
        val file2 = mockJavaFile("TaxCaller.java", "com.acme.web", c2, cState2, dot2)

        val related2 = JavaPsiContextExtractor.extract(file2, 80).relatedTypesLine
        assertTrue(related2.startsWith("TaxUtils: String computeTax()"), related2)
    }

    @Test
    fun unimportedStaticDotAccessFallsBackToShortNamesCacheWithMultiModuleDisambiguation() {
        val voidType = simpleType("void", "void")
        val strType = simpleType("java.lang.String", "String")

        val currentModule = mockModule("app-web")
        val depModule = mockModule("core-orders")
        val otherModule = mockModule("admin-portal")

        val currentVf = mockVirtualFile("/repo/app-web/src/main/java/com/acme/web/OrderHandler.java")
        val depMainVf = mockVirtualFile("/repo/core-orders/src/main/java/com/acme/orders/OrderUtils.java")
        val depTestVf = mockVirtualFile("/repo/core-orders/src/test/java/com/acme/orders/OrderUtils.java")
        val otherMainVf = mockVirtualFile("/repo/admin-portal/src/main/java/com/acme/admin/OrderUtils.java")
        val samePkgVf = mockVirtualFile("/repo/app-web/src/main/java/com/acme/web/OrderUtils.java")

        val (_, depMainCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.orders.OrderUtils",
            methods = listOf(mockMethod("fromDepMain", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC)).second),
            containingVirtualFile = depMainVf,
        )
        val (_, depTestCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.test.OrderUtils",
            methods = listOf(mockMethod("fromTest", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC)).second),
            containingVirtualFile = depTestVf,
        )
        val (_, otherCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.admin.OrderUtils",
            methods = listOf(mockMethod("fromUnrelated", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC)).second),
            containingVirtualFile = otherMainVf,
        )
        val (_, samePkgCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.web.OrderUtils",
            methods = listOf(mockMethod("fromSamePkg", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC)).second),
            containingVirtualFile = samePkgVf,
        )

        var candidates = arrayOf(otherCls, depTestCls, depMainCls)
        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> =
                    if (shortName == "OrderUtils") candidates else emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = vf === depTestVf
                override fun getModuleForFile(vf: VirtualFile): Module? = when (vf) {
                    currentVf, samePkgVf -> currentModule
                    depMainVf, depTestVf -> depModule
                    otherMainVf -> otherModule
                    else -> null
                }
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean =
                    module === currentModule && (vf === depMainVf || vf === depTestVf)
            }
        }

        fun runDot(): String {
            val bodyState = NodeState("Body")
            val body = makeProxy<PsiCodeBlock>(bodyState)
            val qualState = NodeState("Qual(OrderUtils)")
            qualState.handlers["getType"] = { null }
            qualState.handlers["resolve"] = { null }
            qualState.handlers["getText"] = { "OrderUtils" }
            val qual = makeProxy<PsiReferenceExpression>(qualState)

            val refState = NodeState("Ref(OrderUtils.calc)")
            refState.handlers["getQualifierExpression"] = { qual }
            val ref = makeProxy<PsiReferenceExpression>(refState)
            val identState = NodeState("Ident(calc)")
            identState.handlers["getText"] = { "calc" }
            val ident = makeProxy<PsiIdentifier>(identState)

            linkChild(bodyState, body, refState, ref)
            linkChild(refState, ref, qualState, qual)
            linkChild(refState, ref, identState, ident)

            val (mState, m) = mockMethod("process", voidType, body = body)
            val (cState, c) = mockClass("OrderHandler", qualifiedName = "com.acme.web.OrderHandler", methods = listOf(m))
            linkChild(cState, c, mState, m)
            linkChild(mState, m, bodyState, body)
            val psiFile = mockJavaFile("OrderHandler.java", "com.acme.web", c, cState, ident, virtualFile = currentVf)
            return JavaPsiContextExtractor.extract(psiFile, 90).relatedTypesLine
        }

        // Dependent module main-source beats unrelated module and test-source
        val depResult = runDot()
        assertTrue(depResult.contains("String fromDepMain()"), "Expected dependent module main-source OrderUtils: $depResult")
        assertFalse(depResult.contains("fromTest"), depResult)
        assertFalse(depResult.contains("fromUnrelated"), depResult)

        // Same-package main-source beats dependent module
        candidates = arrayOf(otherCls, depTestCls, depMainCls, samePkgCls)
        val samePkgResult = runDot()
        assertTrue(samePkgResult.contains("String fromSamePkg()"), "Expected same-package OrderUtils: $samePkgResult")
    }

    @Test
    fun methodReferenceStaticAccessResolvesOrderUtilsDoubleColonFormat() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, formatMethod) = mockMethod(
            "format",
            strType,
            modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC),
            params = listOf("raw" to strType),
        )
        val (_, orderUtilsCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.util.OrderUtils",
            methods = listOf(formatMethod),
        )

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> =
                    if (shortName == "OrderUtils") arrayOf(orderUtilsCls) else emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        // 1. Complete method ref `OrderUtils::format` with PsiReferenceExpression resolving to PsiClass
        val bodyState1 = NodeState("Body1")
        val body1 = makeProxy<PsiCodeBlock>(bodyState1)
        val qualState1 = NodeState("Qual(OrderUtils)")
        qualState1.handlers["resolve"] = { orderUtilsCls }
        qualState1.handlers["getText"] = { "OrderUtils" }
        val qual1 = makeProxy<PsiReferenceExpression>(qualState1)
        val mRefState1 = NodeState("MRef(OrderUtils::format)")
        mRefState1.handlers["getQualifierExpression"] = { qual1 }
        mRefState1.handlers["getQualifier"] = { qual1 }
        val mRef1 = makeProxy<PsiMethodReferenceExpression>(mRefState1)
        val identState1 = NodeState("Ident(format)")
        identState1.handlers["getText"] = { "format" }
        val ident1 = makeProxy<PsiIdentifier>(identState1)
        linkChild(bodyState1, body1, mRefState1, mRef1)
        linkChild(mRefState1, mRef1, qualState1, qual1)
        linkChild(mRefState1, mRef1, identState1, ident1)

        val (mState1, m1) = mockMethod("map", voidType, body = body1)
        val (cState1, c1) = mockClass("Mapper", qualifiedName = "com.acme.web.Mapper", methods = listOf(m1))
        linkChild(cState1, c1, mState1, m1)
        linkChild(mState1, m1, bodyState1, body1)
        val file1 = mockJavaFile("Mapper.java", "com.acme.web", c1, cState1, ident1)
        val related1 = JavaPsiContextExtractor.extract(file1, 50).relatedTypesLine
        assertTrue(related1.startsWith("OrderUtils: String format(String raw)"), related1)

        // 2. Unimported PsiTypeElement `OrderUtils::<caret>` with DOUBLE_COLON token
        val bodyState2 = NodeState("Body2")
        val body2 = makeProxy<PsiCodeBlock>(bodyState2)
        val innerRefState = NodeState("InnerRef(OrderUtils)")
        innerRefState.handlers["getText"] = { "OrderUtils" }
        val innerRef = makeProxy<PsiJavaCodeReferenceElement>(innerRefState)
        val typeElState = NodeState("TypeEl(OrderUtils)")
        typeElState.handlers["getInnermostComponentReferenceElement"] = { innerRef }
        val typeEl = makeProxy<PsiTypeElement>(typeElState)
        val mRefState2 = NodeState("MRef(OrderUtils::)")
        mRefState2.handlers["getQualifier"] = { typeEl }
        val mRef2 = makeProxy<PsiMethodReferenceExpression>(mRefState2)
        val dcState = NodeState("DoubleColon")
        dcState.handlers["getTokenType"] = { JavaTokenType.DOUBLE_COLON }
        dcState.handlers["getText"] = { "::" }
        val dc = makeProxy<PsiJavaToken>(dcState)
        linkChild(bodyState2, body2, mRefState2, mRef2)
        linkChild(mRefState2, mRef2, typeElState, typeEl)
        linkChild(mRefState2, mRef2, dcState, dc)

        val (mState2, m2) = mockMethod("map2", voidType, body = body2)
        val (cState2, c2) = mockClass("Mapper2", qualifiedName = "com.acme.web.Mapper2", methods = listOf(m2))
        linkChild(cState2, c2, mState2, m2)
        linkChild(mState2, m2, bodyState2, body2)
        val file2 = mockJavaFile("Mapper2.java", "com.acme.web", c2, cState2, dc)
        val related2 = JavaPsiContextExtractor.extract(file2, 50).relatedTypesLine
        assertTrue(related2.startsWith("OrderUtils: String format(String raw)"), related2)
    }

    @Test
    fun preDeclarationImportsPopulateRelatedTypesWhenZeroFieldsParamsLocalsExist() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, submitMethod) = mockMethod("submitOrder", strType, params = listOf("orderId" to strType))
        val (_, orderServiceCls) = mockClass(
            name = "OrderService",
            qualifiedName = "com.acme.service.OrderService",
            methods = listOf(submitMethod),
        )

        val (_, roundMethod) = mockMethod("round", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC), params = listOf("amt" to strType))
        val (_, moneyOpsCls) = mockClass(
            name = "MoneyOps",
            qualifiedName = "com.acme.util.MoneyOps",
            methods = listOf(roundMethod),
        )

        val (_, invoiceCls) = mockClass(
            name = "InvoiceMapper",
            qualifiedName = "com.acme.orders.InvoiceMapper",
            methods = listOf(mockMethod("toDto", strType).second),
        )
        val (_, unusedWildcardCls) = mockClass(
            name = "UnusedBatchJob",
            qualifiedName = "com.acme.orders.UnusedBatchJob",
            methods = listOf(mockMethod("runBatch", voidType).second),
        )

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = when (fqn) {
                    "com.acme.service.OrderService" -> orderServiceCls
                    "com.acme.util.MoneyOps" -> moneyOpsCls
                    "com.acme.orders.InvoiceMapper" -> invoiceCls
                    "com.acme.orders.UnusedBatchJob" -> unusedWildcardCls
                    else -> null
                }
                override fun findClassesByShortName(shortName: String): Array<PsiClass> = emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        // Empty method with zero params, zero fields, zero locals
        val bodyState = NodeState("EmptyBody")
        val leafState = NodeState("Leaf")
        val leaf = makeProxy<PsiElement>(leafState)
        val body = makeProxy<PsiCodeBlock>(bodyState)
        linkChild(bodyState, body, leafState, leaf)

        val (mState, m) = mockMethod("execute", voidType, body = body, bodyText = "{ InvoiceMapper }")
        val (cState, c) = mockClass("EmptyHandler", qualifiedName = "com.acme.web.EmptyHandler", methods = listOf(m))
        linkChild(cState, c, mState, m)
        linkChild(mState, m, bodyState, body)

        val importList = mockImportList(
            imports = listOf(
                mockImport("com.acme.service.OrderService", resolved = orderServiceCls),
                mockImport("com.acme.orders.*", isOnDemand = true),
            ),
            staticImports = listOf(
                mockStaticImport("com.acme.util.MoneyOps", "round", resolvedTarget = moneyOpsCls),
            ),
        )
        val psiFile = mockJavaFile("EmptyHandler.java", "com.acme.web", c, cState, leaf, importList = importList)
        val related = JavaPsiContextExtractor.extract(psiFile, 50).relatedTypesLine

        assertTrue(related.contains("OrderService: String submitOrder(String orderId)"), related)
        assertTrue(related.contains("MoneyOps: String round(String amt)"), related)
        assertTrue(related.contains("InvoiceMapper: String toDto()"), "Targeted on-demand wildcard match should resolve: $related")
        assertFalse(related.contains("UnusedBatchJob"), "Unmentioned wildcard class must not be resolved: $related")
    }

    @Test
    fun importRankingPrioritizesCaretProximityAndProjectSourceAndFiltersNoise() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val srcVf = mockVirtualFile("/repo/core/src/main/java/com/acme/SourceRepo.java")
        val libVf = mockVirtualFile("/m2/com/vendor/LibClient.jar!/LibClient.class")

        fun makeImportedClass(name: String, qn: String, vf: VirtualFile?): PsiClass {
            return mockClass(
                name = name,
                qualifiedName = qn,
                methods = listOf(mockMethod("call$name", strType).second),
                containingVirtualFile = vf,
            ).second
        }

        val noiseImports = listOf(
            "java.util.List",
            "javax.sql.DataSource",
            "lombok.Data",
            "org.slf4j.Logger",
            "ch.qos.logback.classic.Level",
            "org.apache.logging.log4j.LogManager",
            "org.junit.jupiter.api.Assertions",
            "org.mockito.Mockito",
        ).map { qn ->
            mockImport(qn, resolved = makeImportedClass(qn.substringAfterLast('.'), qn, libVf))
        }

        val libAlpha = makeImportedClass("LibAlpha", "com.vendor.LibAlpha", libVf)
        val libBeta = makeImportedClass("LibBeta", "com.vendor.LibBeta", libVf)
        val sourceRepo = makeImportedClass("SourceRepo", "com.acme.SourceRepo", srcVf)
        val sourceAudit = makeImportedClass("SourceAudit", "com.acme.SourceAudit", srcVf)
        val nearLibClient = makeImportedClass("NearLibClient", "com.vendor.NearLibClient", libVf)

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> = emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = vf === srcVf
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        val bodyState = NodeState("Body")
        val leafState = NodeState("Leaf")
        val leaf = makeProxy<PsiElement>(leafState)
        val body = makeProxy<PsiCodeBlock>(bodyState)
        linkChild(bodyState, body, leafState, leaf)

        val (mState, m) = mockMethod("run", voidType, body = body, bodyText = "{ NearLibClient }")
        val (cState, c) = mockClass("Worker", qualifiedName = "com.acme.web.Worker", methods = listOf(m))
        linkChild(cState, c, mState, m)
        linkChild(mState, m, bodyState, body)

        val importList = mockImportList(
            imports = noiseImports + listOf(
                mockImport("com.vendor.LibAlpha", resolved = libAlpha),
                mockImport("com.vendor.LibBeta", resolved = libBeta),
                mockImport("com.acme.SourceRepo", resolved = sourceRepo),
                mockImport("com.acme.SourceAudit", resolved = sourceAudit),
                mockImport("com.vendor.NearLibClient", resolved = nearLibClient),
            ),
        )
        val psiFile = mockJavaFile("Worker.java", "com.acme.web", c, cState, leaf, importList = importList)
        val related = JavaPsiContextExtractor.extract(psiFile, 50).relatedTypesLine

        for (noise in listOf("List:", "DataSource:", "Data:", "Logger:", "Level:", "LogManager:", "Assertions:", "Mockito:")) {
            assertFalse(related.contains(noise), "Noise import $noise must be filtered: $related")
        }
        assertTrue(related.startsWith("NearLibClient:"), "Proximity import must rank first: $related")
        assertTrue(related.contains("SourceAudit:") && related.contains("SourceRepo:"), "Project source imports must beat unmentioned lib imports: $related")
        assertTrue(related.contains("LibBeta:"), "4th slot should go to later lib import LibBeta: $related")
        assertFalse(related.contains("LibAlpha:"), "4-slot cap should drop LibAlpha: $related")
        assertEquals(4, related.split("; ").size, related)
    }

    @Test
    fun dumbModeIndexNotReadyBareProxyProjectAndProcessCanceledSafety() {
        val voidType = simpleType("void", "void")

        fun buildDotFile(
            resolveAction: () -> PsiClass? = { null },
            importList: PsiImportList? = null,
            project: Project? = makeProxy(NodeState("BareProject")),
        ): PsiJavaFile {
            val bodyState = NodeState("Body")
            val body = makeProxy<PsiCodeBlock>(bodyState)
            val qualState = NodeState("Qual(OrderUtils)")
            qualState.handlers["getText"] = { "OrderUtils" }
            qualState.handlers["resolve"] = { resolveAction() }
            val qual = makeProxy<PsiReferenceExpression>(qualState)
            val dotState = NodeState("Dot")
            dotState.handlers["getTokenType"] = { JavaTokenType.DOT }
            dotState.handlers["getText"] = { "." }
            val dot = makeProxy<PsiJavaToken>(dotState)
            val refState = NodeState("Ref(OrderUtils.)")
            refState.handlers["getQualifierExpression"] = { qual }
            val ref = makeProxy<PsiReferenceExpression>(refState)
            linkChild(bodyState, body, refState, ref)
            linkChild(refState, ref, qualState, qual)
            linkChild(refState, ref, dotState, dot)

            val (mState, m) = mockMethod("run", voidType, body = body)
            val (cState, c) = mockClass("SafeCaller", qualifiedName = "com.acme.web.SafeCaller", methods = listOf(m))
            linkChild(cState, c, mState, m)
            linkChild(mState, m, bodyState, body)
            return mockJavaFile("SafeCaller.java", "com.acme.web", c, cState, dot, importList = importList, project = project)
        }

        // 1. Bare Proxy Project (crossModuleLookupOverride == null, getService returns null) -> zero exceptions
        val bareFile = buildDotFile(importList = mockImportList(imports = listOf(mockImport("com.acme.Missing"))))
        val bareCtx = JavaPsiContextExtractor.extract(bareFile, 50)
        assertEquals("", bareCtx.relatedTypesLine)

        // 2. Dumb mode skips index lookups cleanly
        var indexQueried = false
        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = true
                override fun findClassByFqn(fqn: String): PsiClass? {
                    indexQueried = true
                    return null
                }
                override fun findClassesByShortName(shortName: String): Array<PsiClass> {
                    indexQueried = true
                    return emptyArray()
                }
                override fun isInSourceContent(vf: VirtualFile): Boolean = false
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }
        val dumbCtx = JavaPsiContextExtractor.extract(buildDotFile(importList = mockImportList(imports = listOf(mockImport("com.acme.Missing")))), 50)
        assertEquals("", dumbCtx.relatedTypesLine)
        assertFalse(indexQueried, "Dumb mode must skip index lookups")

        // 3. IndexNotReadyException in lookup & import resolve degrades safely
        val disp = Disposer.newDisposable("JavaCrossModulePsiContextTest")
        if (ApplicationManager.getApplication() == null) {
            val appState = NodeState("Application")
            appState.handlers["isUnitTestMode"] = { true }
            appState.handlers["isHeadlessEnvironment"] = { true }
            appState.handlers["isDisposed"] = { false }
            ApplicationManager.setApplication(makeProxy<Application>(appState), disp)
        }
        try {
            JavaPsiContextExtractor.crossModuleLookupOverride = {
                object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                    override fun isDumb(): Boolean = false
                    override fun findClassByFqn(fqn: String): PsiClass? = throw IndexNotReadyException.create()
                    override fun findClassesByShortName(shortName: String): Array<PsiClass> = throw IndexNotReadyException.create()
                    override fun isInSourceContent(vf: VirtualFile): Boolean = false
                    override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                    override fun getModuleForFile(vf: VirtualFile): Module? = null
                    override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
                }
            }
            val inrFile = buildDotFile(
                importList = mockImportList(
                    imports = listOf(mockImport("com.acme.Service", onResolve = { throw IndexNotReadyException.create() })),
                ),
            )
            assertEquals("", JavaPsiContextExtractor.extract(inrFile, 50).relatedTypesLine)

            // 4. ProcessCanceledException MUST always propagate
            JavaPsiContextExtractor.crossModuleLookupOverride = {
                object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                    override fun isDumb(): Boolean = false
                    override fun findClassByFqn(fqn: String): PsiClass? = throw ProcessCanceledException()
                    override fun findClassesByShortName(shortName: String): Array<PsiClass> = throw ProcessCanceledException()
                    override fun isInSourceContent(vf: VirtualFile): Boolean = false
                    override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                    override fun getModuleForFile(vf: VirtualFile): Module? = null
                    override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
                }
            }
            assertThrows(ProcessCanceledException::class.java) {
                JavaPsiContextExtractor.extract(buildDotFile(), 50)
            }
        } finally {
            Disposer.dispose(disp)
        }
    }

    @Test
    fun wildcardImportNotStarvedByDuplicatePascalCaseOrCommonJdkTokens() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, toDtoMethod) = mockMethod("toDto", strType)
        val (_, invoiceCls) = mockClass(
            name = "InvoiceMapper",
            qualifiedName = "com.acme.orders.InvoiceMapper",
            methods = listOf(toDtoMethod),
        )

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? =
                    if (fqn == "com.acme.orders.InvoiceMapper") invoiceCls else null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> = emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        val bodyState = NodeState("Body")
        val leafState = NodeState("Leaf")
        val leaf = makeProxy<PsiElement>(leafState)
        val body = makeProxy<PsiCodeBlock>(bodyState)
        linkChild(bodyState, body, leafState, leaf)

        val repeatedBody = "{ " + (1..12).joinToString(" ") { "String s$it;" } + " List items; Map idx; InvoiceMapper }"
        val (mState, m) = mockMethod("run", voidType, body = body, bodyText = repeatedBody)
        val (cState, c) = mockClass("BillingHandler", qualifiedName = "com.acme.web.BillingHandler", methods = listOf(m))
        linkChild(cState, c, mState, m)
        linkChild(mState, m, bodyState, body)

        val importList = mockImportList(imports = listOf(mockImport("com.acme.orders.*", isOnDemand = true)))
        val psiFile = mockJavaFile("BillingHandler.java", "com.acme.web", c, cState, leaf, importList = importList)
        val related = JavaPsiContextExtractor.extract(psiFile, 50).relatedTypesLine
        assertTrue(related.contains("InvoiceMapper: String toDto()"), "Duplicate/JDK tokens must not starve InvoiceMapper: $related")
    }

    @Test
    fun partialKeywordAfterDotInsidePsiErrorElementResolvesStaticAndInstanceReceiver() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, staticFmt) = mockMethod("format", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC))
        val (_, orderUtilsCls) = mockClass(
            name = "OrderUtils",
            qualifiedName = "com.acme.util.OrderUtils",
            methods = listOf(staticFmt),
        )

        val (_, orderIdMethod) = mockMethod("orderId", strType)
        val (_, orderCls) = mockClass(
            name = "Order",
            qualifiedName = "com.acme.domain.Order",
            methods = listOf(orderIdMethod),
        )
        val orderType = simpleType("com.acme.domain.Order", "Order", resolved = orderCls)

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? = null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> =
                    if (shortName == "OrderUtils") arrayOf(orderUtilsCls) else emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        // 1. OrderUtils.for -> PsiExpressionStatement -> [PsiReferenceExpression("OrderUtils."), PsiErrorElement(PsiKeyword("for"))]
        val bodyState1 = NodeState("Body1")
        val body1 = makeProxy<PsiCodeBlock>(bodyState1)
        val stmtState1 = NodeState("Stmt1")
        val stmt1 = makeProxy<PsiExpressionStatement>(stmtState1)
        val qualState1 = NodeState("Qual(OrderUtils)")
        qualState1.handlers["getType"] = { null }
        qualState1.handlers["resolve"] = { null }
        qualState1.handlers["getText"] = { "OrderUtils" }
        val qual1 = makeProxy<PsiReferenceExpression>(qualState1)
        val incompleteDotRefState1 = NodeState("IncompleteRef(OrderUtils.)")
        incompleteDotRefState1.handlers["getQualifierExpression"] = { qual1 }
        incompleteDotRefState1.handlers["getText"] = { "OrderUtils." }
        val incompleteDotRef1 = makeProxy<PsiReferenceExpression>(incompleteDotRefState1)
        val errState1 = NodeState("Err1")
        val err1 = makeProxy<PsiErrorElement>(errState1)
        val kwState1 = NodeState("Keyword(for)")
        kwState1.handlers["getText"] = { "for" }
        val kw1 = makeProxy<PsiKeyword>(kwState1)
        linkChild(bodyState1, body1, stmtState1, stmt1)
        linkChild(stmtState1, stmt1, incompleteDotRefState1, incompleteDotRef1)
        linkChild(incompleteDotRefState1, incompleteDotRef1, qualState1, qual1)
        linkChild(stmtState1, stmt1, errState1, err1)
        linkChild(errState1, err1, kwState1, kw1)

        val (mState1, m1) = mockMethod("runStatic", voidType, body = body1)
        val (cState1, c1) = mockClass("KwStaticCaller", qualifiedName = "com.acme.web.KwStaticCaller", methods = listOf(m1))
        linkChild(cState1, c1, mState1, m1)
        linkChild(mState1, m1, bodyState1, body1)
        val file1 = mockJavaFile("KwStaticCaller.java", "com.acme.web", c1, cState1, kw1)
        val related1 = JavaPsiContextExtractor.extract(file1, 80).relatedTypesLine
        assertTrue(related1.startsWith("OrderUtils: String format()"), "OrderUtils.for should resolve static receiver: $related1")

        // 2. getOrder().for -> PsiExpressionStatement -> [PsiReferenceExpression("getOrder()."), PsiErrorElement(PsiKeyword("for"))]
        val bodyState2 = NodeState("Body2")
        val body2 = makeProxy<PsiCodeBlock>(bodyState2)
        val stmtState2 = NodeState("Stmt2")
        val stmt2 = makeProxy<PsiExpressionStatement>(stmtState2)
        val callState2 = NodeState("Call(getOrder)")
        callState2.handlers["getType"] = { orderType }
        val call2 = makeProxy<PsiMethodCallExpression>(callState2)
        val incompleteDotRefState2 = NodeState("IncompleteRef(getOrder().)")
        incompleteDotRefState2.handlers["getQualifierExpression"] = { call2 }
        incompleteDotRefState2.handlers["getText"] = { "getOrder()." }
        val incompleteDotRef2 = makeProxy<PsiReferenceExpression>(incompleteDotRefState2)
        val errState2 = NodeState("Err2")
        val err2 = makeProxy<PsiErrorElement>(errState2)
        val kwState2 = NodeState("Keyword(for)")
        kwState2.handlers["getText"] = { "for" }
        val kw2 = makeProxy<PsiKeyword>(kwState2)
        linkChild(bodyState2, body2, stmtState2, stmt2)
        linkChild(stmtState2, stmt2, incompleteDotRefState2, incompleteDotRef2)
        linkChild(incompleteDotRefState2, incompleteDotRef2, callState2, call2)
        linkChild(stmtState2, stmt2, errState2, err2)
        linkChild(errState2, err2, kwState2, kw2)

        val (mState2, m2) = mockMethod("runInstance", voidType, body = body2)
        val (cState2, c2) = mockClass("KwInstanceCaller", qualifiedName = "com.acme.web.KwInstanceCaller", methods = listOf(m2))
        linkChild(cState2, c2, mState2, m2)
        linkChild(mState2, m2, bodyState2, body2)
        val file2 = mockJavaFile("KwInstanceCaller.java", "com.acme.web", c2, cState2, kw2)
        val related2 = JavaPsiContextExtractor.extract(file2, 80).relatedTypesLine
        assertTrue(related2.startsWith("Order: String orderId()"), "getOrder().for should resolve instance receiver: $related2")
    }

    @Test
    fun staticWildcardImportFallbackStripsTrailingDotStar() {
        val strType = simpleType("java.lang.String", "String")
        val voidType = simpleType("void", "void")

        val (_, modeNameMethod) = mockMethod("label", strType, modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC))
        val (_, roundingModeInner) = mockClass(
            name = "RoundingMode",
            qualifiedName = "com.acme.util.MoneyOps.RoundingMode",
            methods = listOf(modeNameMethod),
        )
        val (_, roundMethod) = mockMethod(
            "round",
            strType,
            modifiers = setOf(PsiModifier.PUBLIC, PsiModifier.STATIC),
            params = listOf("amt" to strType),
        )
        val (_, moneyOpsCls) = mockClass(
            name = "MoneyOps",
            qualifiedName = "com.acme.util.MoneyOps",
            methods = listOf(roundMethod),
            innerClasses = listOf(roundingModeInner),
        )

        JavaPsiContextExtractor.crossModuleLookupOverride = {
            object : JavaPsiContextExtractor.CrossModuleProjectLookup {
                override fun isDumb(): Boolean = false
                override fun findClassByFqn(fqn: String): PsiClass? =
                    if (fqn == "com.acme.util.MoneyOps") moneyOpsCls else null
                override fun findClassesByShortName(shortName: String): Array<PsiClass> = emptyArray()
                override fun isInSourceContent(vf: VirtualFile): Boolean = true
                override fun isInTestSourceContent(vf: VirtualFile): Boolean = false
                override fun getModuleForFile(vf: VirtualFile): Module? = null
                override fun isInModuleDependencies(module: Module, vf: VirtualFile): Boolean = false
            }
        }

        // import static com.acme.util.MoneyOps.*; where resolveTargetClass() == null and importReference.qualifiedName == "com.acme.util.MoneyOps.*"
        val staticWildcardStmt = mockStaticImport(
            classFqn = "com.acme.util.MoneyOps.*",
            memberName = "",
            isOnDemand = true,
            resolvedTarget = null,
        )
        val importList = mockImportList(staticImports = listOf(staticWildcardStmt))

        // 1. Pre-declaration importList resolution
        val bodyState1 = NodeState("EmptyBody")
        val leafState1 = NodeState("Leaf")
        val leaf1 = makeProxy<PsiElement>(leafState1)
        val body1 = makeProxy<PsiCodeBlock>(bodyState1)
        linkChild(bodyState1, body1, leafState1, leaf1)
        val (mState1, m1) = mockMethod("calc", voidType, body = body1)
        val (cState1, c1) = mockClass("Pricing", qualifiedName = "com.acme.web.Pricing", methods = listOf(m1))
        linkChild(cState1, c1, mState1, m1)
        linkChild(mState1, m1, bodyState1, body1)
        val file1 = mockJavaFile("Pricing.java", "com.acme.web", c1, cState1, leaf1, importList = importList)
        val related1 = JavaPsiContextExtractor.extract(file1, 50).relatedTypesLine
        assertTrue(related1.contains("MoneyOps: String round(String amt)"), "Static wildcard import .* fallback failed: $related1")

        // 2. Static nested dot-access RoundingMode.<caret> imported via `import static com.acme.util.MoneyOps.*;`
        val bodyState2 = NodeState("Body2")
        val body2 = makeProxy<PsiCodeBlock>(bodyState2)
        val qualState2 = NodeState("Qual(RoundingMode)")
        qualState2.handlers["getText"] = { "RoundingMode" }
        val qual2 = makeProxy<PsiReferenceExpression>(qualState2)
        val dotState2 = NodeState("Dot2")
        dotState2.handlers["getTokenType"] = { JavaTokenType.DOT }
        dotState2.handlers["getText"] = { "." }
        val dot2 = makeProxy<PsiJavaToken>(dotState2)
        val refState2 = NodeState("Ref(RoundingMode.)")
        refState2.handlers["getQualifierExpression"] = { qual2 }
        val ref2 = makeProxy<PsiReferenceExpression>(refState2)
        linkChild(bodyState2, body2, refState2, ref2)
        linkChild(refState2, ref2, qualState2, qual2)
        linkChild(refState2, ref2, dotState2, dot2)

        val (mState2, m2) = mockMethod("calc2", voidType, body = body2)
        val (cState2, c2) = mockClass("Pricing2", qualifiedName = "com.acme.web.Pricing2", methods = listOf(m2))
        linkChild(cState2, c2, mState2, m2)
        linkChild(mState2, m2, bodyState2, body2)
        val file2 = mockJavaFile("Pricing2.java", "com.acme.web", c2, cState2, dot2, importList = importList)
        val related2 = JavaPsiContextExtractor.extract(file2, 50).relatedTypesLine
        assertTrue(related2.startsWith("RoundingMode: String label()"), "Static wildcard nested class lookup failed: $related2")
    }
}
