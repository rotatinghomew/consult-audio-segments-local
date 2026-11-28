// 半开毫秒区间运算。所有时间均为同一会话的时间轴。

export function assertRange(range, label = '区间') {
  if (!Array.isArray(range) || range.length !== 2) {
    throw new TypeError(`${label} 应为 [开始, 结束]`);
  }
  const [start, end] = range;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
    throw new RangeError(`${label} 应为非负整数且开始小于结束: ${JSON.stringify(range)}`);
  }
  return [start, end];
}

/** 两个半开区间是否真正重叠（首尾相接不算）。 */
export function overlaps(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

export function intersection(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return start < end ? [start, end] : null;
}

export function union(ranges) {
  const sorted = ranges.filter(Boolean).slice().sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      out.push([range[0], range[1]]);
    }
  }
  return out;
}

export function subtract(a, b) {
  const cut = intersection(a, b);
  if (!cut) return [a.slice()];
  const out = [];
  if (a[0] < cut[0]) out.push([a[0], cut[0]]);
  if (cut[1] < a[1]) out.push([cut[1], a[1]]);
  return out;
}

export function subtractAll(base, cuts) {
  let pieces = [base.slice()];
  for (const cut of cuts) {
    pieces = pieces.flatMap(piece => subtract(piece, cut));
  }
  return pieces;
}

/** 将相邻或重叠片段合并，返回总长度（不重复计入重叠时段）。 */
export function measure(ranges) {
  return union(ranges).reduce((sum, range) => sum + (range[1] - range[0]), 0);
}

export function formatRange(range) {
  return `${range[0]}–${range[1]} ms`;
}
