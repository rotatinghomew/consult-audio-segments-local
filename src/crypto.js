import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

const MAGIC = Buffer.from('CVLT1');
const KDF_PARAMS = { N: 16384, r: 8, p: 1, keyLen: 32 };
const SALT_BYTES = 16;

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 从口令派生主密钥。派生只在本机进行，口令不写入磁盘。 */
export function deriveKey(passphrase, saltHex) {
  const salt = Buffer.from(saltHex, 'hex');
  return scryptSync(passphrase, salt, KDF_PARAMS.keyLen, {
    N: KDF_PARAMS.N,
    r: KDF_PARAMS.r,
    p: KDF_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  });
}

export function newSalt() {
  return randomBytes(SALT_BYTES).toString('hex');
}

// 每个文件用独立的内容密钥：HMAC-SHA256(master, salt)。
function fileKey(masterKey, salt) {
  return createHmac('sha256', masterKey).update(salt).digest();
}

// 文件格式：magic | salt(16) | iv(12) | tag(16) | AES-256-GCM 密文
export function seal(buffer, masterKey) {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', fileKey(masterKey, salt), iv);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ciphertext]);
}

export function open(sealed, masterKey) {
  if (!Buffer.isBuffer(sealed) || sealed.length < MAGIC.length + SALT_BYTES + 12 + 16) {
    throw new Error('密文格式无效');
  }
  if (!sealed.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('密文格式无效');
  }
  let offset = MAGIC.length;
  const salt = sealed.subarray(offset, (offset += SALT_BYTES));
  const iv = sealed.subarray(offset, (offset += 12));
  const tag = sealed.subarray(offset, (offset += 16));
  const ciphertext = sealed.subarray(offset);
  const decipher = createDecipheriv('aes-256-gcm', fileKey(masterKey, salt), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * 密文文件名用带密钥的摘要前缀：同一资料库内可去重，
 * 但文件系统上看不出它对应哪段已知原音。
 */
export function addressOf(masterKey, hashHex) {
  return createHmac('sha256', masterKey).update(`blob:${hashHex}`).digest('hex').slice(0, 24);
}

export function sameSecret(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
