plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/* The local test box gets a new IP every time the laptop rejoins the college Wi-Fi, so the address and the
   Screen ID this build starts with are build-time values, not code: rebuild with
   NEXORA_TEST_SERVER=http://10.40.5x.x:5000 and the TV follows the laptop again. */
val testServer = System.getenv("NEXORA_TEST_SERVER")?.takeIf { it.isNotBlank() }?.trimEnd('/')
    ?: "http://10.40.49.143:5000"
val testScreen = System.getenv("NEXORA_TEST_SCREEN")?.takeIf { it.isNotBlank() } ?: "DYPIU-CLASSROOM-344-TV"

android {
    // Same namespace as the TV player so the shared Kotlin/R class names keep working;
    // the applicationId is different, so this app installs beside NEXORA TV instead of replacing it.
    namespace = "in.ac.dypiu.campuscast.tv"
    compileSdk = 34

    defaultConfig {
        applicationId = "in.ac.dypiu.campuscast.cast"
        minSdk = 21
        targetSdk = 34
        versionCode = 1
        versionName = "1.0.0-localtest"

        // What the setup screen starts with. The receiver is aimed at one server (the local test box),
        // so nobody has to type an IP address with a TV remote.
        buildConfigField("String", "DEFAULT_SERVER_URL", "\"$testServer\"")
        buildConfigField("String", "DEFAULT_SCREEN_ID", "\"$testScreen\"")
        buildConfigField("boolean", "DEFAULT_OS_MODE", "false")
        buildConfigField("String", "APP_TAG", "\"cast-receiver\"")
    }

    buildFeatures {
        buildConfig = true
    }

    // Release signing comes from the environment (CI secrets or a local keystore.env); without it the build
    // falls back to the debug key so local test builds still work.
    val ksPath = System.getenv("NEXORA_KEYSTORE")
    signingConfigs {
        if (!ksPath.isNullOrBlank()) {
            create("nexora") {
                storeFile = file(ksPath)
                storePassword = System.getenv("NEXORA_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("NEXORA_KEY_ALIAS") ?: "nexora"
                keyPassword = System.getenv("NEXORA_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (!ksPath.isNullOrBlank()) signingConfigs.getByName("nexora") else signingConfigs.getByName("debug")
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    applicationVariants.all {
        outputs.all {
            val output = this as? com.android.build.gradle.internal.api.BaseVariantOutputImpl
            output?.outputFileName = "NEXORA-CAST-RECEIVER.apk"
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
}
