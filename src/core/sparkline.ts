/** Sparkline geometry + series statistics. Pure logic. */

export interface SeriesStats { min: number; max: number; avg: number; last: number; count: number; }

export function seriesStats(values: number[]): SeriesStats | undefined {
  const nums = values.filter((v) => Number.isFinite(v));
  if (!nums.length) { return undefined; }
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    min: Math.min(...nums),
    max: Math.max(...nums),
    avg: sum / nums.length,
    last: nums[nums.length - 1],
    count: nums.length,
  };
}

/** SVG polyline `points` attribute for the series inside width×height. */
export function sparklinePoints(values: number[], width = 160, height = 36, pad = 2): string {
  const nums = values.filter((v) => Number.isFinite(v));
  if (!nums.length) { return ''; }
  if (nums.length === 1) {
    return `${pad},${height / 2} ${width - pad},${height / 2}`;
  }
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const stepX = (width - pad * 2) / (nums.length - 1);
  return nums.map((v, i) => {
    const x = pad + i * stepX;
    const y = height - pad - ((v - min) / span) * (height - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
}

/** Extract a numeric value from an SNMP value string, if it is numeric. */
export function numericValue(value: string): number | undefined {
  const m = /^-?\d+(\.\d+)?/.exec(value.trim());
  if (!m) { return undefined; }
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : undefined;
}
