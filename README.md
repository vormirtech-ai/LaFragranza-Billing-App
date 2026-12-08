# La Fragranza Billing: Android app

A native Android app (WebView) that wraps the La Fragranza perfume billing app.
Package: `com.vormirtech.lafragranza` · min Android 7.0 · target Android 14.

## What the app adds over the web version
- The "Send on WhatsApp" button opens the customer's chat directly in WhatsApp or WhatsApp Business.
- "Send image on WhatsApp" attaches the bill image straight to the customer's chat (the number entered on the bill).
- Backup and CSV export open Android's share sheet (save to Drive, Files or WhatsApp).
- Restore backup opens the phone's file picker.
- The phone's Back button closes popups first and then exits.
- Settings → "WhatsApp app": Automatic / WhatsApp Business / WhatsApp.

## AI assistant (Gemini)
- Settings → Gemini AI: paste a Gemini API key (free from aistudio.google.com/apikey), choose a model
  (default `gemini-flash-latest`; "Load list" fetches every model your key can use) and edit the master prompt.
- AI tab: suggestions for customers, layering recipes, custom attar blend recipes, offers and captions.
  The live store inventory (names, sizes, prices, notes) and last-30-day sales are sent with every question,
  and store items in answers become "+" buttons that add them to the bill.
- Perfumes: "Fill with AI" in the edit form, or "AI: write notes & description" for all perfumes without one.
- Calls go straight from the phone to Google through a native bridge (`AndroidBridge.http`).

## Build the APK on GitHub (no software needed)
1. Create a **private** repository on github.com, for example `lafragranza-app`.
2. Upload every file and folder from this zip into it, including the `.github` folder.
   (On a computer: Add file → Upload files → drag the folder contents.)
3. Open the **Actions** tab. The "Build APK" job runs on its own (about 4–6 minutes).
   You can also run it any time with **Run workflow**.
4. When it shows green, open the run → **Artifacts** → `LaFragranza-Billing-APK`.
   Download it, unzip it and install `LaFragranza-Billing.apk` on the phone
   (allow "Install unknown apps" when Android asks).

## Build with Android Studio instead
Open this folder in Android Studio → wait for Gradle sync → Build → Build App Bundle(s) / APK(s) → Build APK(s).
Or, from a terminal with the Android SDK installed: `gradle assembleRelease`.
The output is `app/build/outputs/apk/release/app-release.apk`.

## Important: the signing key
The signing key `lafragranza.jks` is NOT stored in this repository. GitHub Actions reads it from
two repository secrets: `KEYSTORE_B64` (the .jks file in base64) and `KEYSTORE_PASSWORD`.
Without them the workflow still builds an APK, signed with a temporary debug key.
**Keep the .jks file and its password safe.** Every future update must be signed
with this same key, or Android will refuse to update and the app must be reinstalled
(which erases the bills stored on the phone).

## Updating the app
Edit `app/src/main/assets/index.html` and raise `versionCode` / `versionName`
in `app/build.gradle`. Then push the change; GitHub builds a new APK that installs over the old one
and keeps the data.

## Data
All bills, perfumes and settings are stored on the phone inside the app.
Use Settings → Backup data regularly.
