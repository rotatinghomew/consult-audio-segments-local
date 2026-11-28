// 归属标注：同一 id 的新修订覆盖旧修订；没有替代关系的标注允许同时出现。
// 归属缺口与有效标注冲突都不可默认归到当前患者名下。

import { assertRange, intersection, union } from './time.js';
import { createHash } from 'node:crypto';

export function normalizeAnnotation(raw) {
  if (!raw || typeof raw !== 'object') throw new TypeError('标注应为对象');
  const { id, session, subject } = raw;
  if (typeof id !== 'string' || id === '') throw new TypeError('标注缺少 id');
  if (typeof session !== 'string' || session === '') throw new TypeError(`标注 ${id} 缺少 session`);
  if (typeof subject !== 'string' || subject === '') throw new TypeError(`标注 ${id} 缺少 subject`);
  const revision = raw.revision;
  if (!Number.isInteger(revision) || revision < 1) {
    throw new RangeError(`标注 ${id} 的 revision 应为正整数`);
  }
  const range = assertRange(raw.range, `标注 ${id} 的区间`);
  return { id, revision, session, subject, range };
}

function canonical(ann) {
  return `${ann.id}@${ann.revision}:${ann.session}:${ann.subject}:${ann.range[0]}-${ann.range[1]}`;
}

/**
 * 解析当前有效标注。
 * - 每个 id 只保留最高 revision；
 * - 同一 id 的最高 revision 若出现两份内容不同且彼此没有替代关系的记录，视为冲突；
 * - 冲突 id 的全部记录都不作为有效归属，其时段必须遮蔽。
 * @returns {{active: object[], conflicts: Array<{id: string, revision: number, ranges: Array}>}}
 */
export function resolveAnnotations(raws) {
  const byId = new Map();
  for (const raw of raws) {
    const ann = normalizeAnnotation(raw);
    if (!byId.has(ann.id)) byId.set(ann.id, []);
    byId.get(ann.id).push(ann);
  }
  const active = [];
  const conflicts = [];
  for (const [id, records] of byId) {
    const maxRevision = Math.max(...records.map(record => record.revision));
    const latest = records.filter(record => record.revision === maxRevision);
    const distinct = new Set(latest.map(canonical));
    if (distinct.size > 1) {
      conflicts.push({
        id,
        session: latest[0].session,
        revision: maxRevision,
        ranges: union(latest.map(record => record.range)).map(range => range.slice()),
      });
    } else {
      active.push(latest[0]);
    }
  }
  active.sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1] || a.id.localeCompare(b.id));
  conflicts.sort((a, b) => a.id.localeCompare(b.id));
  return { active, conflicts };
}

export function annotationsFor(raws, session) {
  const resolved = resolveAnnotations(raws);
  return {
    active: resolved.active.filter(ann => ann.session === session),
    conflicts: resolved.conflicts.filter(conflict => conflict.session === session),
  };
}

/** 把区间按“覆盖主体的集合”与冲突时段切成连续片段。 */
export function subjectSegments(active, range, conflictRanges = []) {
  const [from, to] = assertRange(range);
  const bounds = new Set([from, to]);
  for (const ann of active) {
    const clipped = intersection(ann.range, [from, to]);
    if (!clipped) continue;
    bounds.add(clipped[0]);
    bounds.add(clipped[1]);
  }
  for (const conflict of conflictRanges) {
    const clipped = intersection(conflict, [from, to]);
    if (!clipped) continue;
    bounds.add(clipped[0]);
    bounds.add(clipped[1]);
  }
  const points = [...bounds].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i];
    const end = points[i + 1];
    if (start === end) continue;
    const mid = start + (end - start) / 2;
    const conflict = conflictRanges.some(range2 => range2[0] <= mid && mid < range2[1]);
    const subjects = [
      ...new Set(active.filter(ann => ann.range[0] <= mid && mid < ann.range[1]).map(ann => ann.subject)),
    ].sort();
    const last = out[out.length - 1];
    if (last && last.range[1] === start && last.conflict === conflict && sameSubjects(last.subjects, subjects)) {
      last.range[1] = end;
    } else {
      out.push({ range: [start, end], subjects, conflict });
    }
  }
  return out;
}

function sameSubjects(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function attributionGaps(active, range, conflictRanges = []) {
  return subjectSegments(active, range, conflictRanges)
    .filter(segment => !segment.conflict && segment.subjects.length === 0)
    .map(segment => segment.range);
}

export function concurrentSegments(active, range, conflictRanges = []) {
  return subjectSegments(active, range, conflictRanges)
    .filter(segment => !segment.conflict && segment.subjects.length > 1)
    .map(segment => ({ range: segment.range, subjects: segment.subjects }));
}

/** 归属快照摘要，用于回执核验和更正后的版本比较。 */
export function annotationDigest(active, conflicts = []) {
  const lines = active.map(canonical);
  for (const conflict of conflicts) {
    for (const range of conflict.ranges) {
      lines.push(`!${conflict.id}@${conflict.revision}:${conflict.session}:${range[0]}-${range[1]}`);
    }
  }
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/**
 * 授权核查：只有覆盖该时段的每个主体都已获授权，才允许呈现原音；
 * 冲突和缺口一律遮蔽，不默认放行。
 */
export function assessScope(active, range, authorizedSubjects, conflicts = []) {
  const authorized = new Set(authorizedSubjects);
  const conflictRanges = union(conflicts.flatMap(conflict => conflict.ranges));
  const segments = subjectSegments(active, range, conflictRanges);
  const allowed = [];
  const masked = [];
  for (const segment of segments) {
    if (segment.conflict) {
      masked.push({ range: segment.range, reason: 'attribution-conflict' });
    } else if (segment.subjects.length === 0) {
      masked.push({ range: segment.range, reason: 'attribution-gap' });
    } else if (segment.subjects.every(subject => authorized.has(subject))) {
      allowed.push(segment.range);
    } else {
      masked.push({
        range: segment.range,
        reason: segment.subjects.length > 1 ? 'co-speaker-not-cleared' : 'speaker-not-cleared',
      });
    }
  }
  return {
    allowed: union(allowed),
    masked: mergeMasked(masked),
    concurrent: concurrentSegments(active, range, conflictRanges),
    gaps: attributionGaps(active, range, conflictRanges),
    conflictRanges,
  };
}

function mergeMasked(masked) {
  const sorted = masked.slice().sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  const out = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && last.reason === item.reason && item.range[0] <= last.range[1]) {
      last.range[1] = Math.max(last.range[1], item.range[1]);
    } else {
      out.push({ range: item.range.slice(), reason: item.reason });
    }
  }
  return out;
}
