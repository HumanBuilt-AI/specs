// A logo exported on a flat box (Good Company's PNG sits on cream) shows that box on every poster.
// Code clears it at upload, unless the owner keeps it (Scott, Dec 6): a design rule, so code, not
// the model. Pure: works on RGBA pixels, used by the browser before upload and by the tests.

/** How far (RGB distance) a pixel may sit from the box color and still be box. Covers JPEG noise. */
const NEAR = 30;
/** Past this the pixel is artwork; between NEAR and FAR it's an anti-aliased edge and fades. */
const FAR = 90;
/** The box must be this much of the border: a logo that touches its edges isn't on a box. */
const BORDER_SHARE = 0.85;

/**
 * Letter counters (the holes in o, d, a, p) are enclosed box color too. A small, compact enclosed
 * patch is a counter and clears with the box; a large or long thin one is artwork drawn in that
 * color (a figure's body, the grooves on a record) and stays.
 */
const COUNTER_MAX_SHARE = 0.004;
const COUNTER_MIN_FILL = 0.45;
const COUNTER_MAX_ASPECT = 3.5;

const dist = (px: ArrayLike<number>, i: number, c: readonly [number, number, number]) =>
  Math.hypot(px[i]! - c[0], px[i + 1]! - c[1], px[i + 2]! - c[2]);

/** The box color, if the border is (nearly) one opaque color; null for a logo already on transparency. */
export function boxColor(px: ArrayLike<number>, w: number, h: number): [number, number, number] | null {
  const border: number[] = [];
  for (let x = 0; x < w; x++) border.push(x, (h - 1) * w + x);
  for (let y = 1; y < h - 1; y++) border.push(y * w, y * w + w - 1);
  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  let opaque = 0;
  for (const p of border) {
    const i = p * 4;
    if (px[i + 3]! < 200) continue;
    opaque++;
    const key = ((px[i]! >> 4) << 8) | ((px[i + 1]! >> 4) << 4) | (px[i + 2]! >> 4);
    const b = buckets.get(key) ?? { n: 0, r: 0, g: 0, b: 0 };
    b.n++, (b.r += px[i]!), (b.g += px[i + 1]!), (b.b += px[i + 2]!);
    buckets.set(key, b);
  }
  if (opaque < border.length * 0.5) return null;
  const top = [...buckets.values()].sort((a, b) => b.n - a.n)[0];
  if (!top) return null;
  const c: [number, number, number] = [top.r / top.n, top.g / top.n, top.b / top.n];
  let near = 0;
  for (const p of border) if (px[p * 4 + 3]! >= 200 && dist(px, p * 4, c) <= NEAR) near++;
  return near >= border.length * BORDER_SHARE ? c : null;
}

/**
 * Clears a flat background box in place: everything box-colored that touches the edge, plus letter
 * counters, becomes transparent, and anti-aliased edges fade with the box color taken out so no
 * halo is left. True when it changed the logo; false when there was no box or clearing it would
 * leave (almost) nothing.
 */
export function clearFlatBackground(px: Uint8ClampedArray | number[], w: number, h: number): boolean {
  const c = boxColor(px, w, h);
  if (!c) return false;
  const n = w * h;
  const isBox = new Uint8Array(n);
  for (let p = 0; p < n; p++) if (px[p * 4 + 3]! >= 40 && dist(px, p * 4, c) <= NEAR) isBox[p] = 1;

  // Label each connected box region (4-neighbors); a region touching the edge is the box itself.
  const region = new Int32Array(n).fill(-1);
  const clear = new Uint8Array(n);
  const stack: number[] = [];
  let label = 0;
  for (let start = 0; start < n; start++) {
    if (!isBox[start] || region[start] !== -1) continue;
    const cells: number[] = [];
    let edge = false, x0 = w, x1 = 0, y0 = h, y1 = 0;
    region[start] = label;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop()!;
      cells.push(p);
      const x = p % w, y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) {
        if (q >= 0 && isBox[q] && region[q] === -1) {
          region[q] = label;
          stack.push(q);
        }
      }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const counter = cells.length <= n * COUNTER_MAX_SHARE && cells.length / (bw * bh) >= COUNTER_MIN_FILL && Math.max(bw, bh) / Math.min(bw, bh) <= COUNTER_MAX_ASPECT;
    if (edge || counter) for (const p of cells) clear[p] = 1;
    label++;
  }

  let cleared = 0;
  for (let p = 0; p < n; p++) if (clear[p]) cleared++;
  if (cleared < n * 0.05 || cleared > n * 0.97) return false;

  // Edge pixels next to cleared ones: fade by how close they are to the box color, and take the
  // box color out of them (un-blend), so a cream fringe doesn't ring the artwork.
  const fade = new Float32Array(n).fill(1);
  for (let p = 0; p < n; p++) {
    if (clear[p]) continue;
    const x = p % w;
    const touches = (x > 0 && clear[p - 1]) || (x < w - 1 && clear[p + 1]) || (p >= w && clear[p - w]) || (p + w < n && clear[p + w]);
    if (!touches) continue;
    const d = dist(px, p * 4, c);
    if (d < FAR) fade[p] = Math.max(0, (d - NEAR) / (FAR - NEAR));
  }
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (clear[p]) {
      px[i + 3] = 0;
      continue;
    }
    const a = fade[p]!;
    if (a >= 1) continue;
    if (a <= 0.02) {
      px[i + 3] = 0;
      continue;
    }
    for (let k = 0; k < 3; k++) px[i + k] = Math.max(0, Math.min(255, Math.round((px[i + k]! - c[k]! * (1 - a)) / a)));
    px[i + 3] = Math.round(px[i + 3]! * a);
  }
  return true;
}
