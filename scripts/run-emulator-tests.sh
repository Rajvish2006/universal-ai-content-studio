#!/usr/bin/env bash
set -euo pipefail

MISSING=0

echo "Checking Firebase Emulator test prerequisites..."

if ! command -v firebase >/dev/null 2>&1; then
  echo "MISSING: firebase CLI (install via: npm install -g firebase-tools)"
  MISSING=1
else
  echo "OK: firebase CLI $(firebase --version 2>/dev/null || echo 'found')"
fi

if ! command -v java >/dev/null 2>&1; then
  echo "MISSING: Java JDK (required by Firestore/Storage emulators; install OpenJDK 17+ or 21+)"
  MISSING=1
else
  echo "OK: $(java -version 2>&1 | head -n 1)"
fi

if ! node -e "import('@firebase/rules-unit-testing').then(()=>process.exit(0)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
  echo "MISSING: @firebase/rules-unit-testing (install locally/CI via: npm install -D @firebase/rules-unit-testing firebase)"
  MISSING=1
else
  echo "OK: @firebase/rules-unit-testing"
fi

if [ "$MISSING" -ne 0 ]; then
  echo ""
  echo "BLOCKED: Emulator security tests were NOT executed because required prerequisites are missing."
  echo "Once installed on a local workstation or CI runner, run:"
  echo "  firebase emulators:exec --only firestore,storage --project gleaming-dispatch-1kx2q \"node --test tests/firebase-rules.emulator.test.mjs\""
  exit 2
fi

exec firebase emulators:exec \
  --only firestore,storage \
  --project gleaming-dispatch-1kx2q \
  "node --test tests/firebase-rules.emulator.test.mjs"
