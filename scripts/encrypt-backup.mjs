// Usage: node scripts/encrypt-backup.mjs <dump.sql> <public-key-base64-file> <out.elb>
// Only the owner's key file can open the result (see web/js/admin.js).
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { webcrypto as crypto } from 'node:crypto';

const [input, keyFile, output] = process.argv.slice(2);
const spki = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64');
const pub = await crypto.subtle.importKey('spki', spki, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
const raw = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
const aes = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
const wrapped = Buffer.from(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, raw));
const sealed = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, gzipSync(readFileSync(input))));
writeFileSync(output, Buffer.concat([Buffer.from('ELB1'), Buffer.from([wrapped.length >> 8, wrapped.length & 255]), wrapped, Buffer.from(iv), sealed]));
console.log(`Encrypted backup: ${output}`);
