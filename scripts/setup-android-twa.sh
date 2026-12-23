#!/usr/bin/env bash
set -euo pipefail

echo "=== UADE Android TWA Setup ==="
for tool in node java keytool; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing required tool: $tool (install JDK 17+ and Node 22+)"
    exit 1
  fi
done

if ! command -v bubblewrap >/dev/null 2>&1; then
  echo "Installing @bubblewrap/cli globally..."
  npm install -g @bubblewrap/cli
fi

if [ ! -f "./android.keystore" ]; then
  echo "Generating release keystore (back up android.keystore securely; never commit it)..."
  keytool -genkeypair -v \
    -keystore ./android.keystore \
    -alias uade-release \
    -keyalg RSA -keysize 2048 -validity 10000
fi

echo "Building signed Android App Bundle (.aab)..."
bubblewrap update --skipVersionUpgrade
bubblewrap build --skipPwaValidation

echo ""
echo "Done! Next step:"
echo "1. Copy the SHA-256 fingerprint shown below into public/.well-known/assetlinks.json"
echo "2. Upload app-release-bundle.aab to Google Play Console"
keytool -list -v -keystore ./android.keystore -alias uade-release | grep "SHA256:" || true
