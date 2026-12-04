import nacl from './vendor/tweetnacl.js';

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

export function sealMailSecret(challenge, value) {
  if (!challenge?.keyId || typeof challenge.publicKey !== 'string') {
    throw new Error('未能获取提交授权码所需的密钥，请重新保存。');
  }
  if (typeof value !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(value)) {
    throw new Error('邮箱 SMTP 授权码格式不正确。');
  }
  const serverKey = Uint8Array.from(atob(challenge.publicKey), ch => ch.charCodeAt(0));
  if (serverKey.length !== nacl.box.publicKeyLength) throw new Error('服务器密钥无效，请重新保存。');
  const seed = crypto.getRandomValues(new Uint8Array(nacl.box.secretKeyLength));
  const pair = nacl.box.keyPair.fromSecretKey(seed);
  const nonce = crypto.getRandomValues(new Uint8Array(nacl.box.nonceLength));
  const clear = new TextEncoder().encode(value);
  try {
    const encrypted = nacl.box(clear, nonce, serverKey, pair.secretKey);
    return {keyId: challenge.keyId, publicKey: encode(pair.publicKey), nonce: encode(nonce), ciphertext: encode(encrypted)};
  } finally {
    clear.fill(0);
    seed.fill(0);
    pair.secretKey.fill(0);
  }
}
