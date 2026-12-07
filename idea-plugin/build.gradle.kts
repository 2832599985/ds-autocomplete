import java.io.File

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.4.21"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = "com.dsautocomplete"
version = "1.11.0"

repositories {
    intellijPlatform {
        localPlatformArtifacts()
    }
    maven("https://maven.aliyun.com/repository/public") {
        content {
            excludeGroup("bundledPlugin")
            excludeGroup("bundledModule")
            excludeGroup("localIde")
            excludeGroupByRegex("com\\.jetbrains\\.intellij.*")
        }
    }
    mavenCentral {
        content {
            excludeGroup("bundledPlugin")
            excludeGroup("bundledModule")
            excludeGroup("localIde")
            excludeGroupByRegex("com\\.jetbrains\\.intellij.*")
        }
    }
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        val localIdea = providers.gradleProperty("ideaLocalPath")
            .orElse("D:/Program Files/JetBrains/IntelliJ IDEA 2026.3")
            .get()
        if (File(localIdea).exists()) {
            local(localIdea)
        } else {
            intellijIdea("2026.3")
        }
        bundledPlugin("com.intellij.java")
    }

    testImplementation("org.junit.jupiter:junit-jupiter:5.11.4")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    testImplementation("junit:junit:4.13.2")
}

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(25))
    }
}

kotlin {
    jvmToolchain(25)
}

intellijPlatform {
    buildSearchableOptions = false
    instrumentCode = false

    pluginConfiguration {
        id = "com.dsautocomplete.idea"
        name = "DS Autocomplete"
        version = project.version.toString()
        description = "DeepSeek V4/V4.1 inline code autocomplete, selection inline edit, comment generation, next-edit prediction, and Java PSI context integration for IntelliJ IDEA."
        vendor {
            name = "ds-autocomplete"
            url = "https://github.com/heshuren371/ds-autocomplete"
        }
        ideaVersion {
            sinceBuild = "253"
        }
    }
}

tasks {
    test {
        useJUnitPlatform {
            excludeTags("live")
        }
        testLogging {
            events("passed", "skipped", "failed")
        }
    }

    register<Test>("liveBenchmark") {
        description = "Runs live DeepSeek V4.1 + javac verification benchmarks against http://127.0.0.1:3425."
        group = "verification"
        dependsOn("prepareTest")
        testClassesDirs = files({ project.tasks.named<Test>("test").get().testClassesDirs })
        classpath = files({ project.tasks.named<Test>("test").get().classpath })
        useJUnitPlatform {
            includeTags("live")
        }
        systemProperty("ds.apiBase", providers.systemProperty("ds.apiBase").orElse("http://127.0.0.1:3425").get())
        systemProperty("ds.apiKey", providers.systemProperty("ds.apiKey").orElse("magpie").get())
        systemProperty("ds.model", providers.systemProperty("ds.model").orElse("workbuddy-ai/deepseek-v4.1-flash").get())
        testLogging {
            events("passed", "skipped", "failed")
            showStandardStreams = true
        }
        outputs.upToDateWhen { false }
    }
}
