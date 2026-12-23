import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

val webPkg = rootProject.file("../web/package.json")
val versionFromFile = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(webPkg.readText())?.groupValues?.get(1) ?: "2.2.7"
val resolvedVersionName = (project.findProperty("versionName") as String?)?.takeIf { it.isNotBlank() } ?: versionFromFile
val versionParts = resolvedVersionName.substringBefore('-').split('.').mapNotNull { it.toIntOrNull() }
val computedVersionCode = versionParts.getOrElse(0) { 2 } * 1000000 +
    versionParts.getOrElse(1) { 0 } * 1000 + versionParts.getOrElse(2) { 0 }

val keystorePropsFile = rootProject.file("keystore/keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.isFile) keystorePropsFile.inputStream().use { load(it) }
}

val apiBase = (project.findProperty("jtApiBase") as String?)?.takeIf { it.isNotBlank() }
    ?: System.getenv("JT_API_BASE")?.takeIf { it.isNotBlank() }
    ?: "https://jt.soulsoup.cn"

android {
    namespace = "com.jt.workbench"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.jt.workbench"
        minSdk = 26
        targetSdk = 36
        versionCode = computedVersionCode
        versionName = resolvedVersionName
        buildConfigField("String", "API_BASE", "\"$apiBase\"")
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    sourceSets {
        getByName("main") {
            // 端侧神经语音（sherpa-onnx，Apache-2.0）JNI 库由原生端与 Tauri 客户端共用
            jniLibs.srcDir("../sherpa-onnx/jniLibs")
        }
    }

    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    signingConfigs {
        if (keystorePropsFile.isFile) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    packaging {
        resources.excludes += setOf(
            "/META-INF/{AL2.0,LGPL2.1}",
            "/META-INF/DEPENDENCIES",
            "/META-INF/LICENSE*",
            "/META-INF/NOTICE*",
            "META-INF/*.kotlin_module"
        )
    }

    lint {
        abortOnError = false
        checkReleaseBuilds = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.05.00")
    implementation(composeBom)

    implementation("androidx.core:core-ktx:1.18.0")
    implementation("androidx.activity:activity-compose:1.12.4")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.10.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.10.0")

    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    debugImplementation("androidx.compose.ui:ui-tooling")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // 开源播放器：Media3 ExoPlayer，仅播放本地已同步下载的音频文件
    implementation("androidx.media3:media3-exoplayer:1.11.1")

    implementation("net.jthink:jaudiotagger:3.0.1")
    implementation("org.jsoup:jsoup:1.22.2")
    implementation("io.noties.markwon:core:4.6.2")
    implementation("io.noties.markwon:ext-tables:4.6.2")
    implementation("io.noties.markwon:ext-strikethrough:4.6.2")

    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.5")
    testImplementation("junit:junit:4.13.2")
}
