// Top-level build file where you can add configuration options common to all sub-projects/modules.
plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.kotlin.compose) apply false
    id("com.diffplug.spotless") version "7.2.1"
}

// Kotlin formatting: `gradlew spotlessApply` to format, `spotlessCheck` to verify.
// Style knobs live in .editorconfig (ktlint reads it).
spotless {
    kotlin {
        target("app/src/**/*.kt")
        ktlint().editorConfigOverride(
            mapOf(
                "max_line_length" to "off",
                // Composables are PascalCase by convention.
                "ktlint_function_naming_ignore_when_annotated_with" to "Composable, Preview",
            ),
        )
    }
    kotlinGradle {
        target("*.gradle.kts", "app/*.gradle.kts")
        ktlint()
    }
}
