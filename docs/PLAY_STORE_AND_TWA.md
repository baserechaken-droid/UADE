# Android TWA Packaging, Play Store Listing & Data Safety

## 1. Build a signed `.aab` with Bubblewrap (Free / Open Source)
- **Fastest local option**: Run `./scripts/setup-android-twa.sh` on a computer with Node 22+ and JDK 17+. It generates `android.keystore`, builds `app-release-bundle.aab`, and prints your SHA-256 fingerprint.
- **Cloud option (no local Android Studio)**: Trigger `.github/workflows/android-twa.yml` via GitHub Actions after adding `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, and `ANDROID_KEY_PASSWORD` to your repo secrets.

Manual steps:
1. Install Bubblewrap CLI locally: `npm install -g @bubblewrap/cli`
2. Ensure JDK 17+ and Android SDK Build-Tools are installed locally.
3. Update `twa-manifest.json` with your final production HTTPS `host` and `packageId`.
4. Run `bubblewrap init --manifest=https://<your-domain>/manifest.webmanifest` (or use the included `twa-manifest.json`).
5. Run `bubblewrap build` to generate the signed `app-release-bundle.aab` and release keystore (`android.keystore` — back this up securely, never commit it).
6. Copy the SHA-256 fingerprint from Google Play Console → **App signing** into `public/.well-known/assetlinks.json`, redeploy, and verify `https://<your-domain>/.well-known/assetlinks.json` serves `application/json`.

## 2. Play Store Listing Copy
- **App Name**: UADE — Mobile Code Workspace
- **Short Description (≤80 chars)**: Edit, compile, run, and debug Python, C, C++, JS/TS, and web apps on Android.
- **Full Description**:
  UADE is a calm, mobile-first development workspace built for Android phones and tablets. Open or create multi-file projects, edit with syntax highlighting and a language-adapted symbol bar above your keyboard, compile and run real code with interactive input/output, inspect diagnostics, and use an integrated terminal shell.
  - Languages ready on the host: Python 3, JavaScript (Node.js), TypeScript, C, C++, HTML/CSS/JS live preview, SQLite, Bash, and Perl.
  - Offline editing: IndexedDB local drafts preserve unsaved edits automatically.
  - Private workspace: Sign in with Google or Email to keep your projects isolated to your account.
- **Category**: Productivity / Tools
- **Contact / Deletion URL**: Provide your deployed app URL (users can delete workspace data directly inside **Settings → Delete account data**).

## 3. Google Play Data Safety Answers
| Data Type | Collected | Shared | Purpose | Optional / Ephemeral |
| --- | --- | --- | --- | --- |
| Email address | Yes | No | Account management / Auth | Required (account sign-in) |
| Name (display name) | Yes | No | Account display | Optional |
| User IDs (Firebase UID) | Yes | No | Workspace isolation & auth | Required |
| App files / User content | Yes | No | Source code stored in user workspace | User-created |
| Feedback / Bug reports | Optional | No | Product support | Optional |
| Ads / Tracking IDs | No | No | Not collected | N/A |
| Crash/Analytics third-party SDKs | No | No | Not used | N/A |

- **Data encrypted in transit**: Yes (HTTPS / TLS).
- **Users can request deletion**: Yes (in-app deletion in **Settings → Delete account data**, plus JSON export in **Settings → Export my data**).
