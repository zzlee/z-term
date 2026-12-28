plugins {
    id("com.android.application") version "9.5.3" apply false
    // AGP 9 has built-in Kotlin support; only the Compose compiler plugin is needed.
    id("org.jetbrains.kotlin.plugin.compose") version "2.5.0" apply false
}
