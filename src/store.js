// 本地持久化：状态与音频都以 AES-256-GCM 封装后落盘。
// 口令只在解锁时使用；磁盘上只保存 scrypt 参数与盐。

import { mkdir, readFile, readdir, writeFile, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { deriveKey, newSalt, open as unseal, seal, sha256, addressOf } from './crypto.js';

const KEYFILE = 'keyfile.json';
const STATEFILE = 'vault.bin';
const BLOCKS = 'blocks';
const CLIPS = 'clips';
const SCHEMA = 1;

export class VaultError extends Error {}

function emptyState() {
  return {
    schema: SCHEMA,
    createdAt: new Date().toISOString(),
    counter: 0,
    sessions: {},
    holds: [],
    annotations: [],
    requests: [],
    deliveries: [],
    audit: [],
  };
}

function validateState(state) {
  if (!state || state.schema !== SCHEMA) {
    throw new VaultError('不支持的资料库版本');
  }
  for (const key of ['sessions', 'holds', 'annotations', 'requests', 'deliveries', 'audit']) {
    if (!(key in state)) throw new VaultError(`资料库缺少 ${key}`);
  }
  return state;
}

async function writeAtomic(file, bytes, mode = 0o600) {
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(tmp, bytes, { mode });
  await rename(tmp, file);
}

export class Vault {
  constructor(dir, state, key, saltHex) {
    this.dir = dir;
    this.state = state;
    this.key = key;
    this.saltHex = saltHex;
  }

  static async exists(dir) {
    return existsSync(path.join(dir, KEYFILE));
  }

  static async init(dir, passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length < 8) {
      throw new VaultError('口令至少 8 个字符');
    }
    if (await Vault.exists(dir)) throw new VaultError(`资料库已存在: ${dir}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await mkdir(path.join(dir, BLOCKS), { recursive: true, mode: 0o700 });
    await mkdir(path.join(dir, CLIPS), { recursive: true, mode: 0o700 });
    const saltHex = newSalt();
    const key = deriveKey(passphrase, saltHex);
    const keyfile = { version: 1, kdf: 'scrypt', salt: saltHex, N: 16384, r: 8, p: 1 };
    await writeAtomic(path.join(dir, KEYFILE), Buffer.from(`${JSON.stringify(keyfile, null, 2)}\n`));
    const vault = new Vault(dir, emptyState(), key, saltHex);
    await vault.persist();
    return vault;
  }

  static async open(dir, passphrase) {
    const keyfilePath = path.join(dir, KEYFILE);
    let keyfile;
    try {
      keyfile = JSON.parse(await readFile(keyfilePath, 'utf8'));
    } catch {
      throw new VaultError(`资料库不存在或钥匙文件无法读取: ${dir}`);
    }
    if (keyfile.kdf !== 'scrypt') throw new VaultError('不支持的密钥派生方式');
    const key = deriveKey(passphrase, keyfile.salt);
    let plain;
    try {
      plain = unseal(await readFile(path.join(dir, STATEFILE)), key);
    } catch {
      throw new VaultError('无法解锁资料库：口令错误或资料损坏');
    }
    let state;
    try {
      state = JSON.parse(plain.toString('utf8'));
    } catch {
      throw new VaultError('资料库状态无法解析');
    }
    return new Vault(dir, validateState(state), key, keyfile.salt);
  }

  async persist() {
    const plain = Buffer.from(JSON.stringify(this.state));
    await writeAtomic(path.join(this.dir, STATEFILE), seal(plain, this.key));
  }

  blobPath(kind, address) {
    if (!/^[0-9a-f]{24}$/.test(address)) throw new VaultError('地址格式无效');
    const folder = kind === 'block' ? BLOCKS : kind === 'clip' ? CLIPS : null;
    if (!folder) throw new VaultError(`未知的存储类别: ${kind}`);
    return path.join(this.dir, folder, address);
  }

  /** 写入密文；相同内容在同一资料库内只保留一份。 */
  async putBlob(kind, bytes) {
    const digest = sha256(bytes);
    const address = addressOf(this.key, digest);
    const file = this.blobPath(kind, address);
    if (!existsSync(file)) {
      await writeAtomic(file, seal(bytes, this.key));
    }
    return { address, digest };
  }

  async getBlob(kind, address) {
    if (!/^[0-9a-f]{24}$/.test(address)) throw new VaultError('地址格式无效');
    const folder = kind === 'block' ? BLOCKS : CLIPS;
    const names = await readdir(path.join(this.dir, folder));
    const matches = names.filter(name => name.startsWith(address));
    if (matches.length !== 1) throw new VaultError('找不到唯一的音频密文');
    const sealed = await readFile(path.join(this.dir, folder, matches[0]));
    let bytes;
    try {
      bytes = unseal(sealed, this.key);
    } catch {
      throw new VaultError('音频密文完整性校验失败');
    }
    return { bytes, digest: sha256(bytes) };
  }

  async hasBlob(kind, address) {
    try {
      await this.getBlob(kind, address);
      return true;
    } catch {
      return false;
    }
  }

  async removeBlob(kind, address) {
    try {
      const folder = kind === 'block' ? BLOCKS : CLIPS;
      const names = await readdir(path.join(this.dir, folder));
      const matches = names.filter(name => name.startsWith(address));
      for (const match of matches) await rm(path.join(this.dir, folder, match), { force: true });
    } catch {
      // 删除派生密文失败不应破坏其他资料；保留文件比误删安全。
    }
  }

  nextNumber(prefix) {
    this.state.counter += 1;
    return `${prefix}-${String(this.state.counter).padStart(4, '0')}`;
  }

  audit(entry) {
    // 日志只保留类别、回执与时间范围，不写姓名、路径或会话内容。
    const record = {
      at: new Date().toISOString(),
      action: entry.action,
      ...(entry.receipt ? { receipt: entry.receipt } : {}),
      ...(entry.ranges ? { ranges: entry.ranges.map(range => range.slice()) } : {}),
    };
    this.state.audit.push(record);
    return record;
  }
}
