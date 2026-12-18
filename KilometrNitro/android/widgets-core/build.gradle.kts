plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}

val widgets = rootProject.file("../../modules/kilometr-widgets/android/src/main")

android {
  namespace = "app.kilometr.widgets"
  compileSdk = 36
  defaultConfig { minSdk = 26 }
  sourceSets.getByName("main") {
    manifest.srcFile(widgets.resolve("AndroidManifest.xml"))
    java.setSrcDirs(listOf(widgets.resolve("java")))
    java.exclude("**/KilometrWidgetsModule.kt")
    res.setSrcDirs(listOf(widgets.resolve("res")))
  }
}

kotlin.sourceSets.getByName("main") {
  kotlin.setSrcDirs(listOf(widgets.resolve("java")))
  kotlin.exclude("**/KilometrWidgetsModule.kt")
}

dependencies {
  implementation("androidx.core:core:1.16.0")
}
