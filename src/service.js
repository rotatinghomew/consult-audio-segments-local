// 档案室业务层：导入原件、归属、授权、留存、交付与核验。
// 原则：
//  - 留存（hold）与播放授权是两件事，互不代替；
//  - 归属缺口、有效标注冲突不得默认归入当前患者；
//  - 一段里有多个在场主体时，须对每个主体都获授权才呈现原音；
//  - 交付保留原时间顺序，只给出被遮蔽的时间范围与原因类别。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Vault, VaultError } from './store.js';
import { encodeWav, loadBlocks, parseWav, composeTimeline, cutTimeline } from './wav.js';
import { annotationDigest, annotationsFor, assessScope } from './annotations.js';
import { assertRange, intersection, union, subtractAll, measure } from './time.js';
import { sha256 } from './crypto.js';

export { VaultError };

const PURPOSES = new Set(['说明查阅', '争议核对', '保全']);
const OPEN_DELIVERY = new Set(['draft', 'issued']);
const LIVE_DELIVERY = new Set(['draft', 'issued', 'claimed']);

function canonicalGrant(request) {
  return JSON.stringify({
    id: request.id,
    revision: request.revision,
    subjects: [...request.subjects].sort(),
    range: request.range,
    purpose: request.purpose,
  });
}

function mergeByReason(items) {
  const sorted = items
    .filter(item => item && Array.isArray(item.range) && item.range[0] < item.range[1])
    .map(item => ({ range: item.range.slice(), reason: item.reason }))
    .sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  const out = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && last.reason === item.reason && item.range[0] <= last.range[1]) {
      last.range[1] = Math.max(last.range[1], item.range[1]);
    } else {
      out.push(item);
    }
  }
  return out;
}

function dedupe(list, key) {
  const seen = new Set();
  return list.filter(item => {
    const value = key(item);
    if (seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

export class Service {
  constructor(vault) {
    this.vault = vault;
    this.state = vault.state;
  }

  static async init(dir, passphrase) {
    return new Service(await Vault.init(dir, passphrase));
  }

  static async open(dir, passphrase) {
    return new Service(await Vault.open(dir, passphrase));
  }

  async persist() {
    await this.vault.persist();
  }

  // ================= 原件 =================

  async importManifest(manifestPath, samplesDir = path.dirname(manifestPath)) {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!Array.isArray(manifest)) throw new VaultError('音频清单应为数组');
    const blocks = await loadBlocks(manifest, name => readFile(path.join(samplesDir, name)));
    const sessions = new Set();
    for (const block of blocks) {
      const { address, digest } = await this.vault.putBlob('block', block.bytes);
      const record = (this.state.sessions[block.session] ??= {
        blocks: [],
        createdAt: new Date().toISOString(),
      });
      const existing = record.blocks.find(item => item.path === block.path);
      if (existing && existing.sha256 !== block.sha256) {
        throw new VaultError(
          `块 ${block.path} 已归档为另一份原件（摘要不同），不能静默覆盖；如需新版本请使用新的块名`,
        );
      }
      if (existing) {
        existing.startMs = block.startMs;
        existing.durationMs = block.durationMs;
        existing.address = address;
        existing.digest = digest;
      } else {
        record.blocks.push({ path: block.path, startMs: block.startMs, durationMs: block.durationMs, sha256: block.sha256, address, digest });
      }
      sessions.add(block.session);
    }
    for (const session of sessions) {
      const timeline = await this.timeline(session);
      const record = this.state.sessions[session];
      record.startMs = timeline.startMs;
      record.endMs = timeline.endMs;
      record.timelineDigest = sha256(timeline.data);
    }
    this.vault.audit({
      action: 'import-audio',
      ranges: [...sessions].map(session => [this.state.sessions[session].startMs, this.state.sessions[session].endMs]),
    });
    await this.persist();
    return [...sessions].map(session => this.sessionSummary(session));
  }

  sessionSummary(session) {
    const record = this.state.sessions[session];
    if (!record) throw new VaultError(`会话 ${session} 尚未导入音频`);
    return {
      session,
      startMs: record.startMs,
      endMs: record.endMs,
      timelineDigest: record.timelineDigest,
      blocks: record.blocks.map(block => ({
        startMs: block.startMs,
        durationMs: block.durationMs,
        sha256: block.sha256,
      })),
    };
  }

  recordingRange(session) {
    const record = this.state.sessions[session];
    if (!record) throw new VaultError(`会话 ${session} 尚未导入音频`);
    return [record.startMs, record.endMs];
  }

  async timeline(session) {
    const record = this.state.sessions[session];
    if (!record || record.blocks.length === 0) throw new VaultError(`会话 ${session} 尚未导入音频`);
    const blocks = [];
    for (const block of record.blocks) {
      const { bytes, digest } = await this.vault.getBlob('block', block.address);
      if (digest !== block.digest || sha256(bytes) !== block.sha256) {
        throw new VaultError(`会话 ${session} 的音频块完整性校验失败`);
      }
      const wav = parseWav(bytes, block.path);
      blocks.push({ ...block, session, data: wav.data, durationMs: wav.durationMs });
    }
    return composeTimeline(blocks, session);
  }

  async exportClip(receiptId) {
    const delivery = this.getDelivery(receiptId);
    if (!['issued', 'claimed'].includes(delivery.status)) {
      throw new VaultError(`交付 ${receiptId} 当前不可导出（状态：${delivery.status}）`);
    }
    if (!delivery.clip?.present) throw new VaultError(`交付 ${receiptId} 的剪辑已撤回`);
    const { bytes } = await this.vault.getBlob('clip', delivery.clip.address);
    this.vault.audit({ action: 'export-clip', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return { receipt: delivery.receipt, digest: delivery.clip.digest, bytes };
  }

  // ================= 归属 =================

  async addAnnotations(raws) {
    if (!Array.isArray(raws)) throw new VaultError('标注应为数组');
    const sessions = new Set();
    for (const raw of raws) {
      const already = this.state.annotations.some(
        item =>
          item.id === raw.id &&
          item.revision === raw.revision &&
          item.session === raw.session &&
          item.subject === raw.subject &&
          item.range?.[0] === raw.range?.[0] &&
          item.range?.[1] === raw.range?.[1],
      );
      if (!already) {
        const stored = structuredClone(raw);
        annotationsFor([...this.state.annotations, stored], raw.session);
        this.state.annotations.push(stored);
      }
      sessions.add(raw.session);
    }
    for (const session of sessions) await this.refreshSession(session);
    this.vault.audit({ action: 'annotations-updated', ranges: raws.map(raw => raw.range).filter(Array.isArray) });
    await this.persist();
    return [...sessions].map(session => this.attributionStatus(session));
  }

  /** 归属查询只返回版本、缺口与冲突区间，不返回发言内容。 */
  attributionStatus(session) {
    const { active, conflicts } = annotationsFor(this.state.annotations, session);
    const range = this.recordingRange(session);
    const scope = assessScope(active, range, [], conflicts);
    return {
      versions: active.map(ann => `${ann.id}@${ann.revision}`),
      digest: annotationDigest(active, conflicts),
      conflicts: conflicts.map(conflict => ({ id: conflict.id, ranges: conflict.ranges })),
      gaps: scope.gaps,
      concurrent: scope.concurrent,
    };
  }

  // ================= 授权 =================

  async createRequest({ session, reader, subjects, range, purpose, receipt, supersedes = null }) {
    this.recordingRange(session);
    assertRange(range, '查阅区间');
    if (typeof reader !== 'string' || reader === '') throw new VaultError('缺少查阅人');
    if (!PURPOSES.has(purpose)) throw new VaultError(`不支持的用途: ${purpose}`);
    if (!Array.isArray(subjects) || subjects.length === 0) throw new VaultError('授权主体不能为空');
    const unique = [...new Set(subjects)];
    if (unique.length !== subjects.length || unique.some(subject => typeof subject !== 'string' || !subject)) {
      throw new VaultError('授权主体重复或格式无效');
    }
    if (receipt && this.receiptExists(receipt)) throw new VaultError(`回执编号已存在: ${receipt}`);

    let previous = null;
    if (supersedes) {
      previous = this.getRequest(supersedes);
      if (previous.status !== 'active') throw new VaultError(`申请 ${supersedes} 不是生效状态`);
      if (previous.session !== session || previous.reader !== reader) {
        throw new VaultError('授权调整应针对同一会话与同一查阅人');
      }
    }

    const id = this.vault.nextNumber('LR');
    const request = {
      id,
      session,
      reader,
      subjects: unique,
      range: range.slice(),
      purpose,
      status: 'active',
      revision: previous ? previous.revision + 1 : 1,
      previous: previous ? previous.id : null,
      receipt: receipt ?? `${id}-EX`,
      createdAt: new Date().toISOString(),
    };
    this.state.requests.push(request);

    if (previous) {
      previous.status = 'superseded';
      previous.supersededAt = new Date().toISOString();
      previous.supersededBy = request.id;
      await this.withdrawUnclaimed(previous, { reason: 'authorization-changed', nextSubjects: unique });
    }

    this.vault.audit({ action: 'grant', receipt: request.receipt, ranges: [request.range] });
    await this.persist();
    return this.requestView(request);
  }

  getRequest(id) {
    const request = this.state.requests.find(item => item.id === id);
    if (!request) throw new VaultError(`找不到申请 ${id}`);
    return request;
  }

  requestView(request) {
    return {
      id: request.id,
      receipt: request.receipt,
      reader: request.reader,
      session: request.session,
      subjects: [...request.subjects],
      range: request.range.slice(),
      purpose: request.purpose,
      status: request.status,
      revision: request.revision,
      previous: request.previous,
      supersededBy: request.supersededBy ?? null,
    };
  }

  async revokeRequest(id, { reason = '授权撤回' } = {}) {
    const request = this.getRequest(id);
    if (request.status !== 'active') throw new VaultError(`申请 ${id} 不是生效状态`);
    request.status = 'revoked';
    request.revokedAt = new Date().toISOString();
    await this.withdrawUnclaimed(request, { reason: 'authorization-revoked', nextSubjects: [] });
    this.vault.audit({ action: 'revoke-grant', receipt: request.receipt, ranges: [request.range] });
    await this.persist();
    return { ...this.requestView(request), reason };
  }

  /**
   * 授权变化只作用于尚未领取的内容：
   *  - 草稿、已发布未领取的剪辑立即撤回并解除密文（若没有其他合法用途共享同一片段）；
   *  - 已领取的记录保留当时的范围与授权快照，另记需要跟进的时间范围。
   * 留存底稿不受影响。
   */
  async withdrawUnclaimed(request, { reason, nextSubjects }) {
    for (const delivery of this.state.deliveries) {
      if (delivery.requestId !== request.id) continue;
      if (OPEN_DELIVERY.has(delivery.status)) {
        delivery.status = 'void';
        delivery.voidedAt = new Date().toISOString();
        delivery.voidReason = reason;
        await this.releaseClip(delivery, reason);
      } else if (delivery.status === 'claimed') {
        const heard = union(delivery.segments.map(segment => segment.sourceRange));
        const { active, conflicts } = annotationsFor(this.state.annotations, delivery.session);
        const scope = assessScope(active, delivery.requestedRange, nextSubjects, conflicts);
        const withdrawn = union(heard.flatMap(range => subtractAll(range, scope.allowed)));
        delivery.followUps = mergeFollowUps(delivery.followUps, [
          ...withdrawn.map(range => ({ range, action: 'authorization-withdrawn' })),
        ]);
        delivery.followUpsAt = new Date().toISOString();
      }
    }
  }

  // ================= 交付 =================

  async prepare(requestId) {
    const request = this.getRequest(requestId);
    if (request.status !== 'active') throw new VaultError(`申请 ${requestId} 不是生效状态`);
    const delivery = await this.render(request, 'draft');
    this.vault.audit({ action: 'prepare-clip', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return this.deliveryView(delivery);
  }

  async publish(receiptId) {
    const delivery = this.getDelivery(receiptId);
    if (delivery.status !== 'draft') throw new VaultError(`交付 ${receiptId} 不是草稿状态`);
    if (this.getRequest(delivery.requestId).status !== 'active') {
      throw new VaultError('授权已变化，不能发布该剪辑');
    }
    delivery.status = 'issued';
    delivery.issuedAt = new Date().toISOString();
    this.vault.audit({ action: 'publish-clip', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return this.deliveryView(delivery);
  }

  async deliver(requestId) {
    const request = this.getRequest(requestId);
    if (request.status !== 'active') throw new VaultError(`申请 ${requestId} 不是生效状态`);
    const delivery = await this.render(request, 'issued');
    delivery.issuedAt = new Date().toISOString();
    this.vault.audit({ action: 'issue-clip', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return this.deliveryView(delivery);
  }

  getDelivery(receiptId) {
    const delivery = this.state.deliveries.find(item => item.receipt === receiptId);
    if (!delivery) throw new VaultError(`找不到交付 ${receiptId}`);
    return delivery;
  }

  /**
   * 生成一次交付。遮蔽项分三类记录：录音范围之外、归属缺口/冲突、授权不足。
   * 重叠音频块已在时间轴拼装时去重，不会重复计入。
   */
  async render(request, status) {
    const timeline = await this.timeline(request.session);
    const covered = intersection(request.range, [timeline.startMs, timeline.endMs]);
    const outside = [];
    if (!covered) {
      outside.push({ range: request.range.slice(), reason: 'outside-recording' });
    } else {
      if (request.range[0] < covered[0]) {
        outside.push({ range: [request.range[0], covered[0]], reason: 'outside-recording' });
      }
      if (request.range[1] > covered[1]) {
        outside.push({ range: [covered[1], request.range[1]], reason: 'outside-recording' });
      }
    }
    const { active, conflicts } = annotationsFor(this.state.annotations, request.session);
    const scope = covered
      ? assessScope(active, covered, request.subjects, conflicts)
      : { allowed: [], masked: [], concurrent: [], gaps: [] };
    const cut = cutTimeline(timeline, scope.allowed);
    const clipBytes = encodeWav(cut.pcm);
    const digest = sha256(clipBytes);
    const { address } = await this.vault.putBlob('clip', clipBytes);
    const masked = mergeByReason([...outside, ...scope.masked]);
    const delivery = {
      receipt: this.vault.nextNumber('R'),
      requestId: request.id,
      session: request.session,
      reader: request.reader,
      purpose: request.purpose,
      status,
      requestedRange: request.range.slice(),
      coveredRange: covered ? covered.slice() : null,
      heardRanges: union(cut.segments.map(segment => segment.sourceRange)),
      segments: cut.segments.map(segment => ({
        sourceRange: segment.sourceRange.slice(),
        outputRange: segment.outputRange.slice(),
      })),
      masked,
      maskedForNote: pickNoteMask(masked),
      concurrent: scope.concurrent.map(item => item.range.slice()),
      gaps: scope.gaps.map(item => item.slice()),
      clip: { digest, address, durationMs: cut.durationMs, present: true },
      annotationVersions: active.map(ann => `${ann.id}@${ann.revision}`),
      annotationDigest: annotationDigest(active, conflicts),
      authorizationSnapshot: {
        requestId: request.id,
        revision: request.revision,
        subjects: [...request.subjects],
        digest: createHash('sha256').update(canonicalGrant(request)).digest('hex'),
      },
      createdAt: new Date().toISOString(),
      followUps: [],
    };
    this.state.deliveries.push(delivery);
    return delivery;
  }

  async claim(receiptId) {
    const delivery = this.getDelivery(receiptId);
    if (delivery.status === 'draft') throw new VaultError('草稿尚未发布，不能领取');
    if (delivery.status === 'void' || delivery.status === 'superseded') {
      throw new VaultError(`交付 ${receiptId} 已撤回，不能领取`);
    }
    if (delivery.status !== 'issued') throw new VaultError(`交付 ${receiptId} 当前不能领取`);
    if (this.getRequest(delivery.requestId).status !== 'active') {
      throw new VaultError('授权已变化，不能领取该剪辑');
    }
    delivery.status = 'claimed';
    delivery.claimedAt = new Date().toISOString();
    this.vault.audit({ action: 'claim-clip', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return this.deliveryView(delivery);
  }

  deliveryView(delivery) {
    return {
      receipt: delivery.receipt,
      requestId: delivery.requestId,
      reader: delivery.reader,
      status: delivery.status,
      requestedRange: delivery.requestedRange.slice(),
      heardRanges: delivery.heardRanges.map(range => range.slice()),
      masked: delivery.masked.map(item => ({ range: item.range.slice(), reason: item.reason })),
      maskedForNote: delivery.maskedForNote ? delivery.maskedForNote.slice() : null,
      durationMs: delivery.clip.durationMs,
      clipDigest: delivery.clip.digest,
      annotationVersions: delivery.annotationVersions.slice(),
      annotationDigest: delivery.annotationDigest,
      authorization: {
        requestId: delivery.authorizationSnapshot.requestId,
        revision: delivery.authorizationSnapshot.revision,
        subjects: [...delivery.authorizationSnapshot.subjects],
        digest: delivery.authorizationSnapshot.digest,
      },
      followUps: delivery.followUps.map(item => ({ range: item.range.slice(), action: item.action })),
      supersededBy: delivery.supersededBy ?? null,
    };
  }

  /**
   * 面向领取人的说明稿：只讲本人能听的范围、被遮蔽的时间范围和类别。
   * 不出现其他在场人的会话内容、主题或身份细节。
   */
  async note(receiptId) {
    const delivery = this.getDelivery(receiptId);
    if (!['draft', 'issued', 'claimed'].includes(delivery.status)) {
      throw new VaultError(`交付 ${receiptId} 已撤回，没有可用的说明稿`);
    }
    const { active, conflicts } = annotationsFor(this.state.annotations, delivery.session);
    const currentDigest = annotationDigest(active, conflicts);
    const labels = maskReasonLabels();
    const heardText =
      delivery.heardRanges.length === 0
        ? '本次没有可播放的时段。'
        : `本次可听取 ${delivery.heardRanges.map(range => `${range[0]}–${range[1]} 毫秒`).join('、')}。`;
    const maskedText =
      delivery.masked.length === 0
        ? '没有遮蔽时段。'
        : `有 ${delivery.masked.length} 段内容被遮蔽，未予播放：${delivery.masked
            .map(item => `${item.range[0]}–${item.range[1]} 毫秒（${labels[item.reason] ?? '限制'}）`)
            .join('；')}。`;
    return {
      receipt: delivery.receipt,
      reader: delivery.reader,
      purpose: delivery.purpose,
      heardRanges: delivery.heardRanges.map(range => range.slice()),
      masked: delivery.masked.map(item => ({ range: item.range.slice(), reason: item.reason })),
      maskedForNote: delivery.maskedForNote ? delivery.maskedForNote.slice() : null,
      text: [
        `回执 ${delivery.receipt}（申请 ${delivery.requestId}，用途：${delivery.purpose}）`,
        heardText,
        maskedText,
        `依据归属 ${delivery.annotationVersions.join('、') || '无'}，授权 ${delivery.authorizationSnapshot.requestId} 第 ${delivery.authorizationSnapshot.revision} 版。`,
        currentDigest === (delivery.annotationDigestAtDelivery ?? delivery.annotationDigest)
          ? '归属自交付以来未变更。'
          : '归属在交付后已有更正，当前说明以最新版本为准。',
      ].join('\n'),
    };
  }

  // ================= 归属更正后的刷新 =================

  async refreshSession(session) {
    const affected = this.state.deliveries.filter(
      delivery => delivery.session === session && LIVE_DELIVERY.has(delivery.status),
    );
    for (const delivery of affected) {
      if (delivery.status === 'claimed') {
        this.refreshClaimed(delivery);
        continue;
      }
      const request = this.getRequest(delivery.requestId);
      if (request.status !== 'active') continue;
      const replacement = await this.render(request, delivery.status === 'draft' ? 'draft' : 'issued');
      if (delivery.status === 'draft') {
        // 尚在制作的剪辑就地更新，保留同一回执编号。
        await this.releaseClip(delivery, 'replaced');
        Object.assign(delivery, {
          coveredRange: replacement.coveredRange,
          heardRanges: replacement.heardRanges,
          segments: replacement.segments,
          masked: replacement.masked,
          maskedForNote: replacement.maskedForNote,
          concurrent: replacement.concurrent,
          gaps: replacement.gaps,
          clip: replacement.clip,
          annotationVersions: replacement.annotationVersions,
          annotationDigest: replacement.annotationDigest,
          authorizationSnapshot: replacement.authorizationSnapshot,
          refreshedAt: new Date().toISOString(),
        });
        this.state.deliveries.splice(this.state.deliveries.indexOf(replacement), 1);
        this.vault.audit({ action: 'refresh-draft', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
      } else {
        // 已发布未领取：旧版撤回，换新回执，旧回执仍可核对当时内容。
        replacement.issuedAt = new Date().toISOString();
        delivery.status = 'superseded';
        delivery.supersededAt = new Date().toISOString();
        delivery.supersededBy = replacement.receipt;
        delivery.followUps = mergeFollowUps(delivery.followUps, [
          { range: delivery.requestedRange.slice(), action: 'superseded-by-annotation-update' },
        ]);
        await this.releaseClip(delivery, 'superseded');
        this.vault.audit({
          action: 'refresh-issued',
          receipt: replacement.receipt,
          ranges: [delivery.requestedRange],
        });
      }
    }
    await this.persist();
  }

  /** 已领取的材料不改写，只记录当时声音范围与需跟进的部分。 */
  refreshClaimed(delivery) {
    const snapshot = delivery.authorizationSnapshot;
    const { active, conflicts } = annotationsFor(this.state.annotations, delivery.session);
    const scope = assessScope(active, delivery.requestedRange, snapshot.subjects, conflicts);
    const heard = union(delivery.segments.map(segment => segment.sourceRange));
    const recheck = union(heard.flatMap(range => subtractAll(range, scope.allowed)));
    const available = union(scope.allowed.flatMap(range => subtractAll(range, heard)));
    delivery.followUps = mergeFollowUps(delivery.followUps, [
      ...recheck.map(range => ({ range, action: 'recheck' })),
      ...available.map(range => ({ range, action: 'available-after-correction' })),
    ]);
    delivery.followUpsAt = new Date().toISOString();
    delivery.previousAnnotationVersions = delivery.annotationVersions;
    delivery.annotationVersions = active.map(ann => `${ann.id}@${ann.revision}`);
    delivery.annotationDigestAtDelivery ??= delivery.annotationDigest;
    delivery.annotationDigest = annotationDigest(active, conflicts);
  }

  // ================= 留存 =================

  async createHold({ session, range, receipt = null, note = null }) {
    this.recordingRange(session);
    assertRange(range, '留存区间');
    if (receipt && this.receiptExists(receipt)) throw new VaultError(`回执编号已存在: ${receipt}`);
    const timeline = await this.timeline(session);
    const covered = intersection(range, [timeline.startMs, timeline.endMs]);
    let clip = null;
    if (covered) {
      const cut = cutTimeline(timeline, [covered]);
      const bytes = encodeWav(cut.pcm);
      const { address } = await this.vault.putBlob('clip', bytes);
      clip = {
        digest: sha256(bytes),
        address,
        durationMs: cut.durationMs,
        range: covered.slice(),
        present: true,
      };
    }
    const hold = {
      id: this.vault.nextNumber('HL'),
      receipt: receipt ?? this.vault.nextNumber('EX'),
      session,
      range: range.slice(),
      coveredRange: covered ? covered.slice() : null,
      coverageMs: covered ? covered[1] - covered[0] : 0,
      clip,
      note,
      status: 'active',
      createdAt: new Date().toISOString(),
      releases: [],
    };
    this.state.holds.push(hold);
    this.vault.audit({ action: 'hold', receipt: hold.receipt, ranges: [hold.range] });
    await this.persist();
    return this.holdView(hold);
  }

  holdView(hold) {
    return {
      id: hold.id,
      receipt: hold.receipt,
      range: hold.range.slice(),
      coveredRange: hold.coveredRange ? hold.coveredRange.slice() : null,
      coverageMs: hold.coverageMs,
      status: hold.status,
      note: hold.note,
      createdAt: hold.createdAt,
      releasedAt: hold.releasedAt ?? null,
      releases: (hold.releases ?? []).map(release => ({ ...release })),
    };
  }

  /**
   * 解除一份留存。其他合法目的仍依赖同一份保护材料时，只解除本次留存的登记，
   * 共享的密文继续保留；原件始终不因解除留存而删除。
   */
  async releaseHold(idOrReceipt, { reason = '留存到期' } = {}) {
    const hold = this.state.holds.find(item => item.id === idOrReceipt || item.receipt === idOrReceipt);
    if (!hold) throw new VaultError(`找不到留存 ${idOrReceipt}`);
    if (hold.status !== 'active') throw new VaultError(`留存 ${hold.receipt} 已解除`);
    const dependents = this.holdDependents(hold);
    hold.status = 'released';
    hold.releasedAt = new Date().toISOString();
    hold.releases.push({ at: hold.releasedAt, reason });
    const sharedRetained = this.clipStillNeeded(hold.clip?.digest, hold);
    await this.releaseHoldClip(hold);
    this.vault.audit({ action: 'release-hold', receipt: hold.receipt, ranges: [hold.range] });
    await this.persist();
    return {
      ...this.holdView(hold),
      sharedMaterialsRetained: sharedRetained,
      dependents: dependents.map(item => ({ receipt: item.receipt, range: item.range.slice() })),
    };
  }

  /** 解除前的依赖清单，用于向档案员说明哪些材料会继续保留。 */
  holdDependents(hold) {
    const dependents = [];
    for (const other of this.state.holds) {
      if (other === hold || other.status !== 'active') continue;
      const overlap = intersection(other.range, hold.range);
      if (overlap) dependents.push({ id: other.id, receipt: other.receipt, range: overlap });
    }
    for (const request of this.state.requests) {
      if (request.status !== 'active' || request.session !== hold.session) continue;
      if (!['保全', '争议核对'].includes(request.purpose)) continue;
      const overlap = intersection(request.range, hold.range);
      if (overlap) dependents.push({ id: request.id, receipt: request.receipt, range: overlap });
    }
    for (const delivery of this.state.deliveries) {
      if (!LIVE_DELIVERY.has(delivery.status) || delivery.session !== hold.session) continue;
      if (delivery.clip?.digest !== hold.clip?.digest) continue;
      dependents.push({ id: delivery.receipt, receipt: delivery.receipt, range: delivery.requestedRange.slice() });
    }
    return dedupe(dependents, item => item.receipt);
  }

  /** 说明覆盖：按同一会话的绝对时间轴合并，重叠块的同一时段只计一次。 */
  holdCoverage(session) {
    const recording = this.recordingRange(session);
    const active = this.state.holds.filter(hold => hold.status === 'active' && hold.session === session);
    const ranges = union(active.map(hold => intersection(hold.range, recording)).filter(Boolean));
    return {
      recordingRange: recording,
      ranges,
      coverageMs: measure(ranges),
      holds: active.map(hold => ({ receipt: hold.receipt, range: hold.range.slice() })),
    };
  }

  // ================= 核验与检索 =================

  /** 正式核验：说明实际听到哪版剪辑、依据哪次归属与授权。 */
  async verify(receiptId) {
    const delivery = this.getDelivery(receiptId);
    const present = await this.vault.hasBlob('clip', delivery.clip.address);
    const { active, conflicts } = annotationsFor(this.state.annotations, delivery.session);
    const currentVersions = active.map(ann => `${ann.id}@${ann.revision}`);
    const currentDigest = annotationDigest(active, conflicts);
    delivery.lastVerifiedAt = new Date().toISOString();
    this.vault.audit({ action: 'verify', receipt: delivery.receipt, ranges: [delivery.requestedRange] });
    await this.persist();
    return {
      receipt: delivery.receipt,
      requestId: delivery.requestId,
      reader: delivery.reader,
      session: delivery.session,
      purpose: delivery.purpose,
      status: delivery.status,
      requestedRange: delivery.requestedRange.slice(),
      heardRanges: delivery.heardRanges.map(range => range.slice()),
      segments: delivery.segments.map(segment => ({
        sourceRange: segment.sourceRange.slice(),
        outputRange: segment.outputRange.slice(),
      })),
      masked: delivery.masked.map(item => ({ range: item.range.slice(), reason: item.reason })),
      clip: {
        digest: delivery.clip.digest,
        durationMs: delivery.clip.durationMs,
        present,
      },
      attribution: {
        atDelivery: delivery.annotationVersions.slice(),
        digestAtDelivery: delivery.annotationDigestAtDelivery ?? delivery.annotationDigest,
        current: currentVersions,
        currentDigest,
        changedSinceDelivery:
          (delivery.annotationDigestAtDelivery ?? delivery.annotationDigest) !== currentDigest,
      },
      authorization: {
        requestId: delivery.authorizationSnapshot.requestId,
        revision: delivery.authorizationSnapshot.revision,
        subjects: [...delivery.authorizationSnapshot.subjects],
        digest: delivery.authorizationSnapshot.digest,
      },
      claimedAt: delivery.claimedAt ?? null,
      createdAt: delivery.createdAt,
      voidedAt: delivery.voidedAt ?? null,
      supersededBy: delivery.supersededBy ?? null,
      followUps: delivery.followUps.map(item => ({ range: item.range.slice(), action: item.action })),
      lastVerifiedAt: delivery.lastVerifiedAt,
    };
  }

  /** 日常检索只返回回执编号、时间范围与状态。 */
  search({ from = null, to = null, receipt = null } = {}) {
    const query = [from ?? Number.MIN_SAFE_INTEGER, to ?? Number.MAX_SAFE_INTEGER];
    if (query[0] >= query[1]) throw new VaultError('检索范围无效');
    const hitsRange = range => Boolean(intersection(range, query));
    const hits = [];
    for (const delivery of this.state.deliveries) {
      if (receipt && delivery.receipt !== receipt) continue;
      if (!hitsRange(delivery.requestedRange)) continue;
      hits.push({ receipt: delivery.receipt, ranges: [delivery.requestedRange.slice()], status: delivery.status });
    }
    for (const hold of this.state.holds) {
      if (receipt && hold.receipt !== receipt) continue;
      if (!hitsRange(hold.range)) continue;
      hits.push({ receipt: hold.receipt, ranges: [hold.range.slice()], status: hold.status });
    }
    for (const request of this.state.requests) {
      if (receipt && request.receipt !== receipt) continue;
      if (!hitsRange(request.range)) continue;
      hits.push({ receipt: request.receipt, ranges: [request.range.slice()], status: request.status });
    }
    return dedupe(hits, hit => hit.receipt).sort((a, b) => a.receipt.localeCompare(b.receipt));
  }

  auditLog() {
    return this.state.audit.map(entry => structuredClone(entry));
  }

  // ================= 内部 =================

  receiptExists(receipt) {
    return (
      this.state.holds.some(hold => hold.receipt === receipt) ||
      this.state.requests.some(request => request.receipt === receipt) ||
      this.state.deliveries.some(delivery => delivery.receipt === receipt)
    );
  }

  async releaseClip(delivery, why) {
    const digest = delivery.clip?.digest;
    if (!digest) return;
    delivery.clip = { ...delivery.clip, present: false, withdrawnAt: new Date().toISOString(), why };
    if (!this.clipStillNeeded(digest, delivery)) await this.vault.removeBlob('clip', delivery.clip.address);
  }

  async releaseHoldClip(hold) {
    const digest = hold.clip?.digest;
    if (!digest) return;
    hold.clip = { ...hold.clip, present: false, withdrawnAt: new Date().toISOString() };
    if (!this.clipStillNeeded(digest, hold)) await this.vault.removeBlob('clip', hold.clip.address);
  }

  clipStillNeeded(digest, except) {
    return (
      this.state.deliveries.some(
        delivery => delivery !== except && delivery.clip?.digest === digest && delivery.clip?.present && !['void', 'superseded'].includes(delivery.status),
      ) ||
      this.state.holds.some(hold => hold !== except && hold.clip?.digest === digest && hold.clip?.present)
    );
  }
}

/** 说明遮蔽时只挑一段代表区间，不列举无关时段的细节。 */
function pickNoteMask(masked) {
  if (masked.length === 0) return null;
  const outside = masked.find(item => item.reason === 'outside-recording');
  if (outside) return outside.range.slice();
  const widest = masked
    .slice()
    .sort((a, b) => (b.range[1] - b.range[0]) - (a.range[1] - a.range[0]) || a.range[0] - b.range[0])[0];
  return widest.range.slice();
}

/** 遮蔽原因的文字标签不含任何身份信息。 */
function maskReasonLabels() {
  return {
    'outside-recording': '超出本段录音',
    'attribution-gap': '该时段归属不明',
    'attribution-conflict': '该时段归属标注互相冲突',
    'speaker-not-cleared': '该时段发言人的查阅授权不完整',
    'co-speaker-not-cleared': '该时段发言人的查阅授权不完整',
  };
}

function mergeFollowUps(existing, additions) {
  const merged = [...existing, ...additions].map(item => ({
    range: item.range.slice(),
    action: item.action,
  }));
  const sorted = merged.sort(
    (a, b) => a.action.localeCompare(b.action) || a.range[0] - b.range[0] || a.range[1] - b.range[1],
  );
  const out = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && last.action === item.action && item.range[0] <= last.range[1]) {
      last.range[1] = Math.max(last.range[1], item.range[1]);
    } else {
      out.push(item);
    }
  }
  return out;
}
