// A logo on a flat box (Good Company's PNG on cream, Dec 6) loses the box at upload; its artwork
// drawn in the box color (a figure's body) stays, and letter counters clear with the box.
import { test } from "node:test";
import assert from "node:assert/strict";
import { boxColor, clearFlatBackground } from "../core/logo-background.ts";

const CREAM = [247, 242, 234], PLUM = [54, 30, 57];
const W = 400, H = 240; // counters are a small share of a real logo, so the test logo is logo-sized

/** A cream box with a plum ring (an "o" with a small counter) and a plum outline around a big cream body. */
function logo(): Uint8ClampedArray {
  const px = new Uint8ClampedArray(W * H * 4);
  const set = (x: number, y: number, c: number[]) => px.set([...c, 255], (y * W + x) * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, CREAM);
  // The "o": a ring of radius 6..12 around (40, 60); its counter (radius < 6) is enclosed cream.
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = Math.hypot(x - 40, y - 60);
    if (d >= 6 && d <= 12) set(x, y, PLUM);
  }
  // The "body": a plum outline 3 px thick around a 70 x 70 cream square at (100..170, 25..95).
  for (let y = 22; y < 98; y++) for (let x = 97; x < 173; x++) {
    const inside = x >= 100 && x < 170 && y >= 25 && y < 95;
    if (!inside) set(x, y, PLUM);
  }
  return px;
}
const alpha = (px: Uint8ClampedArray, x: number, y: number) => px[(y * W + x) * 4 + 3];

test("the box clears, a letter counter clears, a large shape drawn in the box color stays", () => {
  const px = logo();
  assert.ok(boxColor(px, W, H), "a cream border is a box");
  assert.equal(clearFlatBackground(px, W, H), true);
  assert.equal(alpha(px, 2, 2), 0, "the corner (box) is cleared");
  assert.equal(alpha(px, 40, 60), 0, "the o's counter is cleared");
  assert.equal(alpha(px, 135, 60), 255, "the body stays cream");
  assert.equal(alpha(px, 40, 51), 255, "the ring stays");
});

test("a logo already on transparency, or one that fills its edges, is left alone", () => {
  const clear = new Uint8ClampedArray(W * H * 4);
  assert.equal(clearFlatBackground(clear, W, H), false);
  const busy = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p++) busy.set([(p * 37) % 256, (p * 91) % 256, (p * 13) % 256, 255], p * 4);
  assert.equal(boxColor(busy, W, H), null, "a photo-like edge isn't a box");
  assert.equal(clearFlatBackground(busy, W, H), false);
});
