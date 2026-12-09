import java.io.FileInputStream
import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val repoRoot = rootProject.projectDir.parentFile
val pomText = File(repoRoot, "pom.xml").takeIf { it.isFile }?.readText().orEmpty()
val pomVersion = Regex("<artifactId>jt-workbench</artifactId>\\s*<version>([^<]+)</version>")
    .find(pomText)?.groupValues?.get(1)?.trim() ?: "2.0.0"

val appVersionName = (findProperty("versionName") as String?)
    ?.takeIf { it.isNotBlank() }
    ?: System.getenv("VERSION_NAME")?.takeIf { it.isNotBlank() }
    ?: pomVersion

val appVersionCode = run {
    val parts = appVersionName.split(".").map { it.toIntOrNull() ?: 0 }
    parts.getOrElse(0) { 0 } * 1_000_000 +
        parts.getOrElse(1) { 0 } * 1_000 +
        parts.getOrElse(2) { 0 }
}

val appUrl = ((findProperty("appUrl") as String?)
    ?.takeIf { it.isNotBlank() }
    ?: System.getenv("APP_URL")?.takeIf { it.isNotBlank() }
    ?: "https://jt.soulsoup.cn").trimEnd('/')

val updateRepo = ((findProperty("updateRepo") as String?)
    ?.takeIf { it.isNotBlank() }
    ?: System.getenv("UPDATE_REPO")?.takeIf { it.isNotBlank() }
    ?: "jiangood/jt_workbench").trim().trim('/')

val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.isFile) {
        FileInputStream(keystorePropsFile).use { load(it) }
    }
}

android {
    namespace = "com.jt.workbench"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.jt.workbench"
        // 只支持 Android 16（API 36）及以上
        minSdk = 36
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersionName
        buildConfigField("String", "APP_URL", "\"$appUrl\"")
        buildConfigField("String", "UPDATE_REPO", "\"$updateRepo\"")
    }

    signingConfigs {
        if (keystoreProps.getProperty("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = signingConfigs.findByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }

    buildFeatures {
        buildConfig = true
    }

    packaging {
        resources.excludes += setOf(
            "META-INF/DEPENDENCIES",
            "META-INF/LICENSE*",
            "META-INF/NOTICE*"
        )
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_21)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.webkit:webkit:1.14.0")
}
