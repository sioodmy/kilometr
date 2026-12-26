plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

val appVersion = providers.environmentVariable("APP_VERSION").getOrElse("1.0.0")
val appVersionCode = providers.environmentVariable("ANDROID_VERSION_CODE").getOrElse("1")
  .toIntOrNull()?.takeIf { it in 1..2_100_000_000 }
  ?: error("ANDROID_VERSION_CODE musi mieścić się w zakresie 1..2100000000")
val requireReleaseSigning = providers.environmentVariable("ANDROID_REQUIRE_SIGNING").orNull == "1"
val fdroidBuild = providers.environmentVariable("FDROID_BUILD").orNull == "1"
val keystorePath = providers.environmentVariable("ANDROID_KEYSTORE_PATH").orNull?.takeIf { it.isNotBlank() }
val keystorePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").orNull?.takeIf { it.isNotBlank() }
val keystoreAlias = providers.environmentVariable("ANDROID_KEYSTORE_ALIAS").orNull?.takeIf { it.isNotBlank() }
val keystoreKeyPassword = providers.environmentVariable("ANDROID_KEYSTORE_KEY_PASSWORD").orNull?.takeIf { it.isNotBlank() }
val hasUploadKey = !fdroidBuild && keystorePath != null && keystorePassword != null && keystoreAlias != null
check(!requireReleaseSigning || hasUploadKey) { "Brak klucza upload Androida" }
check(!requireReleaseSigning || appVersionCode > 1) { "Brak numeru wydania Androida" }

android {
  namespace = "app.kilometr"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "app.kilometr"
    minSdk = 26
    targetSdk = 36
    versionCode = appVersionCode
    versionName = appVersion
  }
  if (hasUploadKey) {
    signingConfigs.create("upload") {
      storeFile = file(checkNotNull(keystorePath))
      storePassword = keystorePassword
      keyAlias = keystoreAlias
      keyPassword = keystoreKeyPassword ?: keystorePassword
    }
  }
  buildTypes {
    getByName("debug") {
      applicationIdSuffix = ".preview"
    }
    getByName("release") {
      isMinifyEnabled = true
      isShrinkResources = true
      proguardFiles(
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro",
      )
      when {
        hasUploadKey -> signingConfig = signingConfigs.getByName("upload")
        fdroidBuild -> signingConfig = null
        else -> {
          applicationIdSuffix = ".preview"
          signingConfig = signingConfigs.getByName("debug")
        }
      }
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
