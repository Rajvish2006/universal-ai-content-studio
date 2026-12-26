import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Ephemeral AES-256-GCM restart decryption test.
 * NEVER reads, writes, prints, or modifies the real APP_SECRET!
 * Spawns a separate Node child process to simulate a full server restart.
 */
function deriveKey(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptWithSecret(payload, secret) {
  const key = deriveKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

if (process.argv[2] === '--child-decrypt') {
  const fixturePath = process.argv[3];
  const secret = process.env.EPHEMERAL_TEST_KEY || '';
  const wrongSecret = process.env.EPHEMERAL_WRONG_KEY || '';
  const ciphertext = fs.readFileSync(fixturePath, 'utf8');

  const decrypt = (ct, sec) => {
    const raw = Buffer.from(ct, 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const data = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(sec), iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
  };

  const okPayload = decrypt(ciphertext, secret);
  assert.equal(okPayload.provider, 'synthetic_oauth_test');
  assert.equal(okPayload.token_marker, 'ok');

  let wrongKeyFailedClosed = false;
  try {
    decrypt(ciphertext, wrongSecret);
  } catch {
    wrongKeyFailedClosed = true;
  }
  assert.equal(wrongKeyFailedClosed, true, 'Wrong key must fail closed!');
  console.log(JSON.stringify({ childDecryptOk: true, wrongKeyFailedClosed }));
  process.exit(0);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uacs-crypto-test-'));
const fixtureFile = path.join(tmpDir, 'fixture.enc');
try {
  // Purely ephemeral in-memory keys (never printed, never persisted to app env)
  const testKey = crypto.randomBytes(32).toString('base64url');
  const wrongKey = crypto.randomBytes(32).toString('base64url');
  const ciphertext = encryptWithSecret({ provider: 'synthetic_oauth_test', token_marker: 'ok', at: new Date().toISOString() }, testKey);
  fs.writeFileSync(fixtureFile, ciphertext, { mode: 0o600 });

  const childOut = execFileSync(process.execPath, [process.argv[1], '--child-decrypt', fixtureFile], {
    env: {
      ...process.env,
      EPHEMERAL_TEST_KEY: testKey,
      EPHEMERAL_WRONG_KEY: wrongKey,
    },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(childOut.trim());
  console.log(
    JSON.stringify(
      {
        status: parsed.childDecryptOk && parsed.wrongKeyFailedClosed ? 'ok' : 'failed',
        simulatedRestartProcessVerified: parsed.childDecryptOk,
        wrongKeyFailedClosed: parsed.wrongKeyFailedClosed,
        realAppSecretTouched: false,
        secretPrinted: false,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
