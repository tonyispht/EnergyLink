import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { webcrypto as crypto } from 'node:crypto';

test('an encrypted backup opens only with the owner key, the way the owner page does it', async () => {
  const dir = mkdtempSync(`${tmpdir()}/elb-`), rsa = { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(rsa, true, ['encrypt', 'decrypt']);
  writeFileSync(`${dir}/key`, Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64'));
  writeFileSync(`${dir}/dump.sql`, "INSERT INTO users VALUES ('secret-player-name');\n".repeat(200));
  execFileSync('node', ['scripts/encrypt-backup.mjs', `${dir}/dump.sql`, `${dir}/key`, `${dir}/out.elb`]);
  const data = readFileSync(`${dir}/out.elb`);
  assert.equal(data.subarray(0, 4).toString(), 'ELB1');
  assert.ok(!data.includes('secret-player-name'));
  const n = data.readUInt16BE(4);
  const raw = await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, pair.privateKey, data.subarray(6, 6 + n));
  const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(6 + n, 18 + n) }, aes, data.subarray(18 + n));
  assert.equal(gunzipSync(Buffer.from(plain)).toString(), readFileSync(`${dir}/dump.sql`, 'utf8'));
});
