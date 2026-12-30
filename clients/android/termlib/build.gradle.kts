// Vendored copy of ConnectBot termlib (upstream tag 0.5.1).
// See PATCHES.md for the (minimal) z-term local changes and README-VENDOR.md
// for provenance. Native library is the upstream prebuilt libjni_cb_term.so
// from the org.connectbot:termlib:0.5.1 AAR (see README-VENDOR.md).
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "org.connectbot.terminal"
    compileSdk = 37
    compileSdkMinor = 1

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("consumer-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-text")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.animation:animation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.core:core-ktx:1.20.0")
    implementation("org.slf4j:slf4j-api:2.0.20")
}
