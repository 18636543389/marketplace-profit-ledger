import {randomBytes} from 'node:crypto';
import nacl from '../public/vendor/tweetnacl.js';

const lifetime = 5 * 60_000;
const invalid = () => Object.assign(new Error('邮箱授权码提交无效或已过期，请重新填写。'), {status: 400});

function decode(value, minBytes, maxBytes = minBytes) {
  if (typeof value !== 'string' || value.length > 4 * Math.ceil(maxBytes / 3)) throw invalid();
  const bytes = Buffer.from(value, 'base64');
  // Buffer.from also accepts whitespace, URL-safe characters and missing padding.
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString('base64') !== value) throw invalid();
  return bytes;
}

export function createMailSecretBoxes({now = Date.now} = {}) {
  const keys = new Map();

  function remove(keyId, entry) {
    keys.delete(keyId);
    clearTimeout(entry.timer);
    entry.secretKey.fill(0);
  }

  function issue(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId || ownerId.length > 128) throw invalid();
    const timestamp = now();
    let ownerCount = 0;
    for (const [keyId, entry] of keys) {
      if (entry.expires <= timestamp) remove(keyId, entry);
      else if (entry.ownerId === ownerId) ownerCount++;
    }
    if (ownerCount >= 4 || keys.size >= 256) {
      throw Object.assign(new Error('已有多次授权码提交等待完成，请稍后再试。'), {status: 429});
    }
    const keyId = randomBytes(24).toString('base64url');
    const seed = randomBytes(nacl.box.secretKeyLength);
    const pair = nacl.box.keyPair.fromSecretKey(seed);
    seed.fill(0);
    const entry = {ownerId, secretKey: pair.secretKey, expires: timestamp + lifetime};
    entry.timer = setTimeout(() => remove(keyId, entry), lifetime).unref();
    keys.set(keyId, entry);
    return {keyId, publicKey: Buffer.from(pair.publicKey).toString('base64')};
  }

  function open(ownerId, box) {
    if (!box || typeof box !== 'object' || Array.isArray(box) ||
        typeof box.keyId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(box.keyId)) throw invalid();
    const entry = keys.get(box.keyId);
    if (!entry || entry.ownerId !== ownerId) throw invalid();
    let plaintext, rawShared;
    try {
      if (entry.expires <= now()) throw invalid();
      const publicKey = decode(box.publicKey, nacl.box.publicKeyLength);
      const nonce = decode(box.nonce, nacl.box.nonceLength);
      const ciphertext = decode(box.ciphertext, nacl.box.overheadLength + 1, nacl.box.overheadLength + 256);
      rawShared = nacl.scalarMult(entry.secretKey, publicKey);
      if (rawShared.every(byte => byte === 0)) throw invalid();
      plaintext = nacl.box.open(ciphertext, nonce, publicKey, entry.secretKey);
      if (!plaintext || plaintext.some(byte => byte < 0x21 || byte > 0x7e)) throw invalid();
      return Buffer.from(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength).toString('ascii');
    } finally {
      plaintext?.fill(0);
      rawShared?.fill(0);
      remove(box.keyId, entry);
    }
  }

  return {issue, open};
}
