plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.deskcore.voice"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.deskcore.voice"
        minSdk = 26
        targetSdk = 34
        versionCode = 10
        versionName = "1.6.2"

        ndk {
            abiFilters += "arm64-v8a"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isDebuggable = false
            // 沿用本机 debug 签名，方便直接覆盖升级且免除 Android 16 对可调试包的 16KB 弹窗警告
            signingConfig = signingConfigs.getByName("debug")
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
}
