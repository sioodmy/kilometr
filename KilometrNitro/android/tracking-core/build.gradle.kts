plugins {
  id("com.android.library")
  id("org.jetbrains.kotlin.android")
}

val tracking = rootProject.file("../../modules/kilometr-tracking/android/src/main")
val raptor = rootProject.file("../../modules/kilometr-raptor/android/src/main/java")
val expoModules = listOf("**/KilometrTrackingModule.kt", "**/DepartureAlarmModule.kt",
  "**/PredictiveBackModule.kt", "**/KilometrRaptorModule.kt", "**/ExpoTripAlertScheduler.kt")

android {
  namespace = "app.kilometr.tracking"
  compileSdk = 36
  defaultConfig { minSdk = 26 }
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  sourceSets.getByName("main") {
    manifest.srcFile(tracking.resolve("AndroidManifest.xml"))
    java.setSrcDirs(listOf(tracking.resolve("java"), raptor, "src/main/java"))
    java.exclude(expoModules)
    res.setSrcDirs(listOf(tracking.resolve("res")))
  }
}

kotlin { jvmToolchain(17) }

kotlin.sourceSets.getByName("main") {
  kotlin.setSrcDirs(listOf(tracking.resolve("java"), raptor, "src/main/java"))
  kotlin.exclude(expoModules)
}

dependencies {
  implementation("androidx.core:core-ktx:1.17.0")
}
