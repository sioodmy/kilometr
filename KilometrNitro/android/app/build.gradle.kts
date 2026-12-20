plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

android {
  namespace = "app.kilometr.nitro"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "app.kilometr.nitro"
    if (providers.gradleProperty("kilometrPreview").orNull == "true") {
      applicationIdSuffix = ".preview"
      manifestPlaceholders["appLabel"] = "Kilometr Nitro Preview"
    } else {
      manifestPlaceholders["appLabel"] = "@string/app_name"
    }
    minSdk = 26
    targetSdk = 36
    versionCode = 1
    versionName = "1.0"
  }
  buildTypes {
    getByName("release") {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
      signingConfig = signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
