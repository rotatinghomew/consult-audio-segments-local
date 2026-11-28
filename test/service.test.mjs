import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Service, VaultError } from '../src/service.js';
import { encodeWav, composeTimeline } from '../src/wav.js';
import { parseWav } from '../src/wav.js';
import { union, subtractAll, measure } from '../src/time.js';

const PASSPHRASE = 'test-passphrase-123';

function tone(ms, hz, offsetMs = 0, sampleRate = 8000) {
  const samples = Math.round((ms / 1000) * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = (offsetMs / 1000) + i / sampleRate;
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * hz * t) * 12000), i * 2);
  }
  return encodeWav(pcm);
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fixture({ sessions = ['S-1'], annotations = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'cv-fixture-'));
  const samplesDir = path.join(dir, 'samples');
  await import('node:fs/promises').then(fs => fs.mkdir(samplesDir));
  const manifest = [];
  const expected = new Map();
  for (const session of sessions) {
    const a = tone(1600, 220);
    const b = tone(1250, 330, 1250);
    // b 的前 350ms 与 a 的 1250–1600ms 逐样本相同：b 由同一录音的 1250ms 处截取。
    const aPcm = parseWav(a).data;
    const overlap = aPcm.subarray(1250 * 16, 1600 * 16);
    const full = Buffer.concat([overlap, parseWav(b).data.subarray(350 * 16)]);
    const merged = encodeWav(full);
    await writeFile(path.join(samplesDir, `${session}-a.wav`), a);
    await writeFile(path.join(samplesDir, `${session}-b.wav`), merged);
    manifest.push(
      { session, path: `${session}-a.wav`, startMs: 0, durationMs: 1600, sha256: digest(a) },
      { session, path: `${session}-b.wav`, startMs: 1250, durationMs: 1250, sha256: digest(merged) },
    );
    expected.set(session, Buffer.concat([parseWav(a).data, parseWav(b).data.subarray(350 * 16)]));
  }
  const manifestPath = path.join(samplesDir, 'audio-manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  const vaultDir = path.join(dir, 'vault');
  const service = await Service.init(vaultDir, PASSPHRASE);
  await service.importManifest(manifestPath, samplesDir);
  if (annotations) await service.addAnnotations(annotations);
  return { dir, vaultDir, service, manifestPath, samplesDir, expected };
}

async function withFixture(options, fn) {
  const f = await fixture(options);
  try {
    await fn(f);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
}

const defaultAnnotations = [
  { id: 'SP-1', revision: 1, session: 'S-1', subject: '患者甲', range: [0, 1800] },
  { id: 'SP-2', revision: 1, session: 'S-1', subject: '陪同人乙', range: [900, 1300] },
  { id: 'SP-3', revision: 1, session: 'S-1', subject: '患者丙', range: [1800, 2200] },
  { id: 'SP-3', revision: 2, session: 'S-1', subject: '患者丙', range: [1600, 2200] },
  { id: 'SP-4', revision: 1, session: 'S-1', subject: '说明人员', range: [2200, 2500] },
];

test('重叠的音频块按同一次录音拼装，重叠时段不重复计入', async () => {
  await withFixture({}, async ({ service, expected }) => {
    const timeline = await service.timeline('S-1');
    assert.equal(timeline.startMs, 0);
    assert.equal(timeline.endMs, 2500);
    assert.equal(timeline.data.length / 2, 2500 * 8);
    assert.ok(timeline.data.equals(expected.get('S-1')));
  });
});

test('重叠块逐样本不一致时拒绝猜测原音', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cv-conflict-'));
  try {
    const a = tone(500, 200);
    const b = tone(500, 400);
    const blocks = [
      { session: 'S-X', startMs: 0, durationMs: 500, endMs: 500, data: parseWav(a).data },
      { session: 'S-X', startMs: 250, durationMs: 500, endMs: 750, data: parseWav(b).data },
    ];
    assert.throws(() => composeTimeline(blocks, 'S-X'), /不一致/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('两个受保护角色同时发言时须对两者都获授权，并只遮蔽相应时段', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service, expected }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    assert.deepEqual(delivery.heardRanges, [[0, 1600]]);
    assert.deepEqual(
      delivery.masked.find(item => item.range[0] === 1600 && item.range[1] === 1800)?.reason,
      'co-speaker-not-cleared',
    );
    assert.equal(delivery.durationMs, 1600);
    const { bytes } = await service.exportClip(delivery.receipt);
    const pcm = parseWav(bytes).data;
    const original = expected.get('S-1').subarray(0, 1600 * 16);
    assert.ok(pcm.equals(original), '允许的原音应按原时间顺序、逐样本一致');
  });
});

test('同段两人发言时仅一方获授权则整段遮蔽', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '患者甲',
      subjects: ['患者甲'],
      range: [0, 1300],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    assert.deepEqual(delivery.heardRanges, [[0, 900]]);
    assert.deepEqual(delivery.masked, [{ range: [900, 1300], reason: 'co-speaker-not-cleared' }]);
  });
});

test('归属缺口不默认归入当前患者', async () => {
  const annotations = [
    { id: 'SP-1', revision: 1, session: 'S-1', subject: '患者甲', range: [0, 400] },
    { id: 'SP-2', revision: 1, session: 'S-1', subject: '陪同人乙', range: [800, 1200] },
  ];
  await withFixture({ annotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '患者甲',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 1200],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    assert.deepEqual(delivery.heardRanges, [
      [0, 400],
      [800, 1200],
    ]);
    assert.ok(delivery.masked.some(item => item.range[0] === 400 && item.range[1] === 800 && item.reason === 'attribution-gap'));
  });
});

test('两个有效标注互相冲突时不归入当前患者并遮蔽该时段', async () => {
  const annotations = [
    ...defaultAnnotations,
    { id: 'SP-9', revision: 2, session: 'S-1', subject: '患者甲', range: [2000, 2400] },
    { id: 'SP-9', revision: 2, session: 'S-1', subject: '患者丙', range: [2000, 2400] },
  ];
  await withFixture({ annotations }, async ({ service }) => {
    const status = service.attributionStatus('S-1');
    assert.ok(status.conflicts.some(conflict => conflict.id === 'SP-9'));
    const request = await service.createRequest({
      session: 'S-1',
      reader: '说明人员',
      subjects: ['患者甲', '患者丙', '说明人员'],
      range: [2000, 2500],
      purpose: '争议核对',
    });
    const delivery = await service.deliver(request.id);
    assert.ok(delivery.masked.some(item => item.range[0] === 2000 && item.range[1] === 2400 && item.reason === 'attribution-conflict'));
    assert.ok(!delivery.heardRanges.some(range => range[0] < 2400 && range[1] > 2000));
  });
});

test('说明覆盖按时间轴合并，重叠留存不重复计入', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    await service.createHold({ session: 'S-1', range: [0, 1000], receipt: 'EX-A' });
    await service.createHold({ session: 'S-1', range: [500, 1500], receipt: 'EX-B' });
    const coverage = service.holdCoverage('S-1');
    assert.equal(coverage.coverageMs, 1500);
    assert.deepEqual(coverage.ranges, [[0, 1500]]);
    assert.equal(measure([[0, 1000], [500, 1500]]), 1500);
  });
});

test('留存与播放授权是两件事，解除一份不留毁其他合法目的共用的保护材料', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const holdA = await service.createHold({ session: 'S-1', range: [0, 1000], receipt: 'EX-A' });
    await service.createHold({ session: 'S-1', range: [500, 1500], receipt: 'EX-B' });
    const before = await readdir(path.join(service.vault.dir, 'blocks'));
    const released = await service.releaseHold(holdA.receipt);
    assert.equal(released.status, 'released');
    assert.ok(released.dependents.some(item => item.receipt === 'EX-B'));
    // 原件保护材料不受任何授权或留存解除的影响。
    assert.ok((await readdir(path.join(service.vault.dir, 'blocks'))).length >= before.length);
    assert.equal(service.holdCoverage('S-1').coverageMs, 1000);
  });
});

test('未经授权时留存底稿仍保留，不因授权变化而销毁', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    await service.createHold({ session: 'S-1', range: [0, 2000], receipt: 'EX-HOLD' });
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    await service.revokeRequest(request.id);
    const hold = service.state.holds.find(item => item.receipt === 'EX-HOLD');
    assert.equal(hold.status, 'active');
    assert.ok(await service.vault.hasBlob('clip', hold.clip.address));
  });
});

test('授权调整停止未领取内容，保留已领取记录与授权快照', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const draft = await service.prepare(request.id);
    const issued = await service.deliver(request.id);
    const claimed = await service.deliver(request.id);
    await service.claim(claimed.receipt);
    const originalClip = { ...draft.clip };

    await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲'],
      range: [0, 2000],
      purpose: '说明查阅',
      supersedes: request.id,
    });

    assert.equal(service.getDelivery(draft.receipt).status, 'void');
    assert.equal(service.getDelivery(issued.receipt).status, 'void');
    assert.equal(await service.vault.hasBlob('clip', originalClip.address), false);

    const claimedView = await service.verify(claimed.receipt);
    assert.equal(claimedView.status, 'claimed');
    assert.deepEqual(claimedView.heardRanges, [[0, 1600]]);
    assert.deepEqual(claimedView.authorization.subjects, ['患者甲', '陪同人乙']);
    assert.ok(claimedView.followUps.some(item => item.action === 'authorization-withdrawn' && item.range[0] === 900));
  });
});

test('另一位查阅人的合法申请不受影响，可继续交付', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const escort = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const archivist = await service.createRequest({
      session: 'S-1',
      reader: '保全专员',
      subjects: ['患者甲', '陪同人乙', '患者丙', '说明人员'],
      range: [0, 2500],
      purpose: '争议核对',
    });
    await service.revokeRequest(escort.id);
    const delivery = await service.deliver(archivist.id);
    assert.deepEqual(delivery.heardRanges, [[0, 2500]]);
    const { bytes } = await service.exportClip(delivery.receipt);
    assert.equal(parseWav(bytes).durationMs, 2500);
  });
});

test('归属更正同时更新草稿、废止旧发布件、并给已领取记录留跟进', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const draft = await service.prepare(request.id);
    const issued = await service.deliver(request.id);
    const claimed = await service.deliver(request.id);
    await service.claim(claimed.receipt);

    // 更正：900–1600ms 改判为患者丙参与发言，陪同人乙对这段不再有完整授权。
    await service.addAnnotations([
      { id: 'SP-2', revision: 2, session: 'S-1', subject: '患者丙', range: [900, 1600] },
    ]);

    const draftNow = service.getDelivery(draft.receipt);
    assert.equal(draftNow.status, 'draft');
    assert.deepEqual(draftNow.heardRanges, [[0, 900]]);
    assert.ok(draftNow.masked.some(item => item.range[0] === 900 && item.range[1] >= 1600));
    assert.equal(service.getDelivery(issued.receipt).status, 'superseded');
    assert.equal(service.getDelivery(issued.receipt).supersededBy !== null, true);

    const claimedNow = await service.verify(claimed.receipt);
    assert.equal(claimedNow.status, 'claimed');
    assert.deepEqual(claimedNow.heardRanges, [[0, 1600]]);
    assert.equal(claimedNow.attribution.changedSinceDelivery, true);
    assert.ok(claimedNow.attribution.current.includes('SP-2@2'));
    assert.ok(claimedNow.followUps.some(item => item.action === 'recheck' && item.range[1] === 1600));
  });
});

test('核验说明实际听到的剪辑、归属与授权版本', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '保全专员',
      subjects: ['患者甲', '陪同人乙', '患者丙', '说明人员'],
      range: [0, 2500],
      purpose: '争议核对',
    });
    const delivery = await service.deliver(request.id);
    const view = await service.verify(delivery.receipt);
    assert.equal(view.clip.digest, delivery.clipDigest);
    assert.equal(view.clip.present, true);
    assert.equal(view.attribution.changedSinceDelivery, false);
    assert.deepEqual(view.authorization.subjects, ['患者甲', '陪同人乙', '患者丙', '说明人员']);
    assert.equal(view.authorization.requestId, request.id);
    assert.equal(view.authorization.revision, 1);
    assert.ok(view.attribution.digestAtDelivery.length === 64);
    assert.ok(view.authorization.digest.length === 64);
    const exported = await service.exportClip(delivery.receipt);
    assert.equal(exported.digest, view.clip.digest);
  });
});

test('持久化原件与私密片段均加密，错误口令无法解锁', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service, vaultDir, expected }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '保全专员',
      subjects: ['患者甲', '陪同人乙', '患者丙', '说明人员'],
      range: [0, 2500],
      purpose: '争议核对',
    });
    await service.deliver(request.id);
    await service.createHold({ session: 'S-1', range: [0, 2500], receipt: 'EX-H' });

    const pcm = expected.get('S-1');
    const marker = pcm.subarray(100 * 16, 140 * 16);
    const files = [];
    for (const folder of ['', 'blocks', 'clips']) {
      const base = path.join(vaultDir, folder);
      for (const name of await readdir(base, { withFileTypes: true })) {
        if (name.isFile()) files.push(path.join(base, name.name));
      }
    }
    assert.ok(files.some(file => file.endsWith('vault.bin')));
    for (const file of files) {
      const bytes = await readFile(file);
      assert.equal(bytes.includes(marker), false, `${file} 不得含明文音频`);
      if (!file.endsWith('keyfile.json')) {
        assert.notEqual(bytes.subarray(0, 4).toString(), 'RIFF', `${file} 不得含明文 WAV 头`);
      }
    }
    await assert.rejects(Service.open(vaultDir, 'wrong-passphrase'), VaultError);
    const reopened = await Service.open(vaultDir, PASSPHRASE);
    const timeline = await reopened.timeline('S-1');
    assert.ok(timeline.data.equals(pcm));
    const hold = reopened.state.holds.find(item => item.receipt === 'EX-H');
    const clip = await reopened.vault.getBlob('clip', hold.clip.address);
    assert.equal(parseWav(clip.bytes).durationMs, 2500);
  });
});

test('日常检索与日志只含范围、状态与回执，不含人员或会话', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    await service.verify(delivery.receipt);
    await service.createHold({ session: 'S-1', range: [0, 1000], receipt: 'EX-1' });

    const serializedSearch = JSON.stringify(service.search({ from: 0, to: 2500 }));
    const serializedAudit = JSON.stringify(service.auditLog());
    for (const secret of ['患者甲', '陪同人乙', 'S-1', '说明查阅', 'audio-manifest']) {
      assert.equal(serializedSearch.includes(secret), false);
      assert.equal(serializedAudit.includes(secret), false);
    }
    const hits = service.search({ from: 900, to: 1000 });
    assert.ok(hits.every(hit => /^(R|LR|EX|HL)-/.test(hit.receipt)));
    assert.ok(hits.every(hit => Object.keys(hit).sort().join(',') === 'ranges,receipt,status'));
  });
});

test('说明稿只给出可听范围与遮蔽时间段，不暴露他人讨论内容', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    const note = await service.note(delivery.receipt);
    assert.deepEqual(note.heardRanges, [[0, 1600]]);
    assert.match(note.text, /1600–1800/);
    for (const secret of ['患者丙', '说明人员', 'S-1', '患者甲']) {
      assert.equal(note.text.includes(secret), false);
    }
  });
});

test('时间轴运算正确处理半开区间与遮蔽', () => {
  assert.deepEqual(subtractAll([0, 100], [[10, 20], [50, 60]]), [[0, 10], [20, 50], [60, 100]]);
  assert.deepEqual(union([[0, 10], [5, 20], [30, 40]]), [[0, 20], [30, 40]]);
  assert.equal(measure([[0, 10], [5, 20]]), 20);
});

test('多段获准内容按原时间顺序拼接，输出偏移与源范围对应', async () => {
  const annotations = [
    { id: 'SP-1', revision: 1, session: 'S-1', subject: '患者甲', range: [0, 400] },
    { id: 'SP-2', revision: 1, session: 'S-1', subject: '患者甲', range: [600, 1000] },
  ];
  await withFixture({ annotations }, async ({ service, expected }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '患者甲',
      subjects: ['患者甲'],
      range: [0, 1000],
      purpose: '说明查阅',
    });
    const delivery = await service.deliver(request.id);
    assert.deepEqual(delivery.heardRanges, [
      [0, 400],
      [600, 1000],
    ]);
    const view = await service.verify(delivery.receipt);
    assert.deepEqual(
      view.segments.map(segment => segment.outputRange),
      [
        [0, 400],
        [400, 800],
      ],
    );
    const { bytes } = await service.exportClip(delivery.receipt);
    const pcm = parseWav(bytes).data;
    const original = expected.get('S-1');
    assert.ok(pcm.subarray(0, 400 * 16).equals(original.subarray(0, 400 * 16)));
    assert.ok(pcm.subarray(400 * 16).equals(original.subarray(600 * 16, 1000 * 16)));
    // 遮蔽时段明确可查，但说明文字不解释里面是谁在说话。
    assert.deepEqual(
      view.masked.filter(item => item.reason === 'attribution-gap').map(item => item.range),
      [
        [400, 600],
        [1000, 1000],
      ].filter(range => range[0] < range[1]),
    );
  });
});

test('草稿不能领取，撤回后也不能导出，重复领取失败', async () => {
  await withFixture({ annotations: defaultAnnotations }, async ({ service }) => {
    const request = await service.createRequest({
      session: 'S-1',
      reader: '陪同人乙',
      subjects: ['患者甲', '陪同人乙'],
      range: [0, 2000],
      purpose: '说明查阅',
    });
    const draft = await service.prepare(request.id);
    await assert.rejects(service.claim(draft.receipt), /草稿/);
    await service.publish(draft.receipt);
    await service.claim(draft.receipt);
    await assert.rejects(service.claim(draft.receipt), /不能领取/);

    const second = await service.deliver(request.id);
    await service.revokeRequest(request.id);
    await assert.rejects(service.exportClip(second.receipt), /不可导出|已撤回/);
    await assert.rejects(service.claim(second.receipt), /撤回/);
  });
});
