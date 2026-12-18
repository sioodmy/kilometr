plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}

val widgets = rootProject.file("../../modules/kilometr-widgets/android/src/main")
val sharedWidgetSources by tasks.registering(Sync::class) {
  from(widgets.resolve("java")) { exclude("**/KilometrWidgetsModule.kt") }
  into(layout.buildDirectory.dir("generated/sources/widgets"))
}

android {
  namespace = "app.kilometr.widgets"
  compileSdk = 36
  defaultConfig { minSdk = 26 }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  sourceSets.getByName("main") {
    manifest.srcFile(widgets.resolve("AndroidManifest.xml"))
    res.setSrcDirs(listOf(widgets.resolve("res")))
  }
}

kotlin { jvmToolchain(17) }

kotlin.sourceSets.getByName("main") {
  kotlin.srcDir(sharedWidgetSources)
}

dependencies {
  implementation("androidx.core:core:1.16.0")
}
