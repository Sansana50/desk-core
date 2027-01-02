import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 优先从环境变量（CI Secrets）或本地 gitignored keystore.properties 读取固定发布签名，
// 确保跨次 Release / 跨机编译 APK 签名一致、可直接覆盖升级而不丢失 CAM++ 声纹档案。
val keystoreProps = Properties().apply {
    val propsFile = rootProject.file("keystore.properties")
    if (propsFile.exists()) {
        propsFile.inputStream().use { load(it) }
    }
}

fun signingProp(envKey: String, propKey: String): String {
    val fromEnv = System.getenv(envKey)?.trim().orEmpty()
    if (fromEnv.isNotEmpty()) return fromEnv
    return keystoreProps.getProperty(propKey)?.trim().orEmpty()
}

val releaseStorePath = signingProp("DESK_VOICE_KEYSTORE_PATH", "storeFile")
val releaseStorePassword = signingProp("DESK_VOICE_STORE_PASSWORD", "storePassword")
val releaseKeyAlias = signingProp("DESK_VOICE_KEY_ALIAS", "keyAlias")
val releaseKeyPassword = signingProp("DESK_VOICE_KEY_PASSWORD", "keyPassword")
val releaseStoreFileObj = if (releaseStorePath.isNotEmpty()) rootProject.file(releaseStorePath) else null
val hasReleaseSigning = releaseStoreFileObj != null &&
    releaseStoreFileObj.exists() &&
    releaseStorePassword.isNotEmpty() &&
    releaseKeyAlias.isNotEmpty() &&
    releaseKeyPassword.isNotEmpty()

android {
    namespace = "com.deskcore.voice"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.deskcore.voice"
        minSdk = 26
        targetSdk = 34
        versionCode = 15
        versionName = "2.1.0"

        ndk {
            abiFilters += "arm64-v8a"
        }
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseStoreFileObj
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isDebuggable = false
            // 优先使用固定 release 签名保证跨版本无损覆盖升级；未配置时优雅回退 debug 签名方便个人本机编译
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                logger.warn("[DeskVoice] Release signing not configured; falling back to debug keystore. Configure keystore.properties or DESK_VOICE_KEYSTORE_* secrets for stable upgrades.")
                signingConfigs.getByName("debug")
            }
        }
    }

    lint {
        checkReleaseBuilds = false
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    androidResources {
        noCompress += listOf("onnx", "txt", "fst")
    }

    packaging {
        jniLibs {
            // 压缩打包原生 .so，既缩小 APK 体积又避免 Android 16 未压缩库 16KB zip-offset 对齐警告
            useLegacyPackaging = true
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation(files("libs/sherpa-onnx-2.0.4.aar"))
    implementation("androidx.core:core-ktx:1.12.0")
    implementation("androidx.appcompat:appcompat:1.6.1")
    implementation("androidx.activity:activity-ktx:1.8.2")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")
    testImplementation("junit:junit:4.13.2")
}
