# Publishing UADE to Google Play Store

Because AI Studio cannot submit apps directly into your Google Play Console / Play Store Library, UADE ships ready for **two genuine Android paths**:

## Option 1: Trusted Web Activity (Fastest — from the published HTTPS PWA)
1. Publish UADE from AI Studio using the **Publish** button and copy your HTTPS URL.
2. Install Bubblewrap CLI on your machine (`npm i -g @bubblewrap/cli`).
3. Replace `YOUR_PUBLISHED_HOST` in `twa-manifest.json` with your published domain.
4. Generate a signed Android App Bundle (`.aab`):
   ```bash
   bubblewrap init --manifest=https://YOUR_PUBLISHED_HOST/manifest.webmanifest
   bubblewrap build
   ```
5. Host `/.well-known/assetlinks.json` using the SHA-256 fingerprint from your Play App Signing key.
6. Upload `app-release-bundle.aab` to **Google Play Console → Internal / Closed Testing → Production**.

## Option 2: Native Kotlin + Jetpack Compose APK / AAB
1. Export `uade-android-core` as a ZIP from **Projects → Export ZIP**.
2. Open it in Android Studio (JDK 17, Android SDK API 35, NDK r26+ for `arm64-v8a`).
3. Configure your release keystore and run:
   ```bash
   ./gradlew bundleRelease
   ```
4. Upload the signed `.aab` to **Google Play Console**.
