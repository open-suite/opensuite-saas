plugins {
    id("com.android.application")
}

// The release key comes from release.sh through the environment, never from a
// file here. Without it a release build is unsigned.
val keyFile: String? = System.getenv("OS_ANDROID_KEY")
val keyPass: String? = System.getenv("OS_ANDROID_KEY_PASSWORD")

android {
    namespace = "online.opensuite.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "online.opensuite.app"
        minSdk = 28
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"
    }

    signingConfigs {
        if (keyFile != null) create("release") {
            storeFile = file(keyFile)
            storePassword = keyPass
            keyAlias = "opensuite"
            keyPassword = keyPass
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core:1.16.0")
    implementation("androidx.webkit:webkit:1.13.0")
    testImplementation("junit:junit:4.13.2")
}
