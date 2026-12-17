const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;

function parseVersion(value: string) {
  const parts = semver.exec(value);
  if (parts && !parts[4]?.split('.').some(part => /^0\d+$/.test(part))) return parts;
}

export function isMarketReleaseVersion(value: string): boolean {
  return !value.includes('+') && parseVersion(value) !== undefined;
}

export function compareText(a: string, b: string) { return a < b ? -1 : a === b ? 0 : 1; }

export function compareVersion(a: string, b: string): number {
  const ap = parseVersion(a.trim().replace(/^v/, '')), bp = parseVersion(b.trim().replace(/^v/, ''));
  // A bundled development plugin may have an opaque version. It cannot establish an upgrade order.
  if (!ap || !bp) return 0;
  const numeric = (x: string, y: string) => x.length - y.length || compareText(x, y);
  for (let i = 1; i <= 3; i++) { const delta = numeric(ap[i], bp[i]); if (delta) return delta; }
  if (!ap[4] || !bp[4]) return Number(!ap[4]) - Number(!bp[4]);
  const x = ap[4].split('.'), y = bp[4].split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
    if (xn && yn) return numeric(x[i], y[i]);
    return xn === yn ? compareText(x[i], y[i]) : xn ? -1 : 1;
  }
  return x.length - y.length;
}
