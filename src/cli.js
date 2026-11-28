#!/usr/bin/env node
// 命令行入口。口令从环境变量 CVAULT_PASSPHRASE 读取，避免进入 shell 历史。
// 所有输出只含回执编号与时间范围，日常使用不需要知道会话内容。

import process from 'node:process';
import { writeFile } from 'node:fs/promises';
import { Service, VaultError } from './service.js';
import { formatRange } from './time.js';

const USAGE = `用法: node src/cli.js <命令> [选项]

资料库
  init --dir <目录>                       初始化加密资料库
  import --dir <目录> --manifest <文件> [--samples <目录>]

归属
  annotate --dir <目录> --file <标注.json> 追加归属标注（同 id 高修订覆盖）

授权与交付
  grant --dir <目录> --session <会话> --reader <查阅人> --subjects <甲,乙> --range <起,止> --purpose <用途> [--supersedes <申请>]
  revoke --dir <目录> --request <申请>
  prepare --dir <目录> --request <申请>    生成草稿剪辑（回执号）
  publish --dir <目录> --receipt <回执>
  deliver --dir <目录> --request <申请>    直接生成已发布剪辑
  claim --dir <目录> --receipt <回执>
  note --dir <目录> --receipt <回执>       生成说明稿
  verify --dir <目录> --receipt <回执>
  export --dir <目录> --receipt <回执> --out <文件>

留存
  hold --dir <目录> --session <会话> --range <起,止> [--receipt <回执>] [--note <备注>]
  release-hold --dir <目录> --hold <编号|回执>
  coverage --dir <目录> --session <会话>

检索
  search --dir <目录> [--from <毫秒>] [--to <毫秒>] [--receipt <回执>]
  audit --dir <目录>
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new VaultError(`无法识别的参数: ${token}`);
    const key = token.slice(2);
    const value = rest[i + 1];
    if (value == null || value.startsWith('--')) throw new VaultError(`参数 --${key} 缺少取值`);
    args[key] = value;
    i += 1;
  }
  return { command, args };
}

function parseRange(value, label = '--range') {
  if (!value) throw new VaultError(`缺少 ${label}`);
  const parts = value.split(',').map(part => Number(part.trim()));
  if (parts.length !== 2 || parts.some(part => !Number.isInteger(part))) {
    throw new VaultError(`${label} 应为 "开始,结束" 的整数毫秒`);
  }
  return parts;
}

function require(args, ...keys) {
  for (const key of keys) {
    if (args[key] == null) throw new VaultError(`缺少 --${key}`);
  }
}

async function connect(args) {
  require(args, 'dir');
  const passphrase = process.env.CVAULT_PASSPHRASE;
  if (!passphrase) throw new VaultError('请通过环境变量 CVAULT_PASSPHRASE 提供口令');
  return Service.open(args.dir, passphrase);
}

function write(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || command === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }

  if (command === 'init') {
    require(args, 'dir');
    const passphrase = process.env.CVAULT_PASSPHRASE;
    if (!passphrase) throw new VaultError('请通过环境变量 CVAULT_PASSPHRASE 提供口令');
    const service = await Service.init(args.dir, passphrase);
    await service.persist();
    write({ initialized: true, dir: args.dir });
    return 0;
  }

  const service = await connect(args);

  switch (command) {
    case 'import': {
      require(args, 'manifest');
      write(await service.importManifest(args.manifest, args.samples));
      break;
    }
    case 'annotate': {
      require(args, 'file');
      const { readFile } = await import('node:fs/promises');
      const raws = JSON.parse(await readFile(args.file, 'utf8'));
      write(await service.addAnnotations(raws));
      break;
    }
    case 'grant': {
      require(args, 'session', 'reader', 'subjects', 'range', 'purpose');
      write(
        await service.createRequest({
          session: args.session,
          reader: args.reader,
          subjects: args.subjects.split(',').map(subject => subject.trim()).filter(Boolean),
          range: parseRange(args.range),
          purpose: args.purpose,
          supersedes: args.supersedes ?? null,
        }),
      );
      break;
    }
    case 'revoke': {
      require(args, 'request');
      write(await service.revokeRequest(args.request));
      break;
    }
    case 'prepare': {
      require(args, 'request');
      write(await service.prepare(args.request));
      break;
    }
    case 'publish': {
      require(args, 'receipt');
      write(await service.publish(args.receipt));
      break;
    }
    case 'deliver': {
      require(args, 'request');
      write(await service.deliver(args.request));
      break;
    }
    case 'claim': {
      require(args, 'receipt');
      write(await service.claim(args.receipt));
      break;
    }
    case 'note': {
      require(args, 'receipt');
      write(await service.note(args.receipt));
      break;
    }
    case 'verify': {
      require(args, 'receipt');
      write(await service.verify(args.receipt));
      break;
    }
    case 'export': {
      require(args, 'receipt', 'out');
      const { bytes } = await service.exportClip(args.receipt);
      await writeFile(args.out, bytes, { mode: 0o600 });
      write({ receipt: args.receipt, out: args.out, bytes: bytes.length });
      break;
    }
    case 'hold': {
      require(args, 'session', 'range');
      write(
        await service.createHold({
          session: args.session,
          range: parseRange(args.range),
          receipt: args.receipt ?? null,
          note: args.note ?? null,
        }),
      );
      break;
    }
    case 'release-hold': {
      require(args, 'hold');
      write(await service.releaseHold(args.hold, { reason: args.reason ?? '留存到期' }));
      break;
    }
    case 'coverage': {
      require(args, 'session');
      const coverage = service.holdCoverage(args.session);
      write({
        recordingRange: coverage.recordingRange,
        ranges: coverage.ranges,
        coverageMs: coverage.coverageMs,
        summary: `说明覆盖 ${coverage.ranges.map(formatRange).join('、') || '无'}，合计 ${coverage.coverageMs} 毫秒`,
      });
      break;
    }
    case 'search': {
      write(
        service.search({
          from: args.from != null ? Number(args.from) : null,
          to: args.to != null ? Number(args.to) : null,
          receipt: args.receipt ?? null,
        }),
      );
      break;
    }
    case 'audit': {
      write(service.auditLog());
      break;
    }
    default:
      process.stderr.write(`未知命令: ${command}\n\n${USAGE}`);
      return 2;
  }
  return 0;
}

main().then(
  code => {
    process.exitCode = code;
  },
  error => {
    if (error instanceof VaultError) {
      process.stderr.write(`${error.message}\n`);
      if (error.blockers) process.stderr.write(`${JSON.stringify(error.blockers)}\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`${error.stack ?? error}\n`);
      process.exitCode = 1;
    }
  },
);
