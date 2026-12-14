// The painted-output job: a quick first look and the final painted side by side in the background,
// each read back and judged in code, one repaint of the final told what failed, then the B fallback.
// Painter and Claude are fakes, so nothing is spent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { respond } from "../server/http.ts";
import { startSession, createPost, writePost } from "../server/handlers.ts";
import { startPoster, posterStatus, posterImage, posterPlate, editPoster, posterVersion, type PosterTrigger } from "../server/poster.ts";
import { runPoster, type Paint, type Repair } from "../server/poster-run.ts";
import { decodePng, encodePng } from "../server/png.ts";
import { todaysSpend } from "../server/spend.ts";
import type { Deps } from "../server/handlers.ts";
import type { PosterRead } from "../core/poster.ts";
import { makeDeps, jsonReq, body, brief, COMPOSED } from "./helpers.ts";

const run = (fn: () => Promise<Response>) => respond(fn);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(3000, 7)]).toString("base64");

/** Every quoted line of the copy the read-back prompt was given, as the poster's text. */
const copyFrom = (user: string) => [...user.matchAll(/^\w+: "(.*)" \(\d+ characters\)$/gm)].map((m) => m[1]!);

type Take = "quick" | "final" | "repaint" | "masked";
/** Which take a painting prompt asked for. */
const takeOf = (prompt: string): Take => (/The last painting failed/.test(prompt) ? "repaint" : /a quick first look/.test(prompt) ? "quick" : "final");
/** Each fake painting is a PNG that ends with its take's name, so the fake read-back knows which it reads. */
const pngFor = (t: Take) => Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(t)]).toString("base64");
/** A real 64x96 gray PNG, for the masked repair (which decodes the painting). */
export const REAL = (() => {
  const rgb = new Uint8Array(64 * 96 * 3).fill(200);
  return encodePng(64, 96, rgb, 3).toString("base64");
})();
const realFor = (t: Take) => Buffer.concat([Buffer.from(REAL, "base64"), Buffer.from(t)]).toString("base64");
/** A masked repair's result has no marker (it's re-encoded): it's the one with the fake model's red in it. */
const isMasked = (base64: string) => {
  const px = decodePng(Buffer.from(base64, "base64"));
  if (!px) return false;
  for (let i = 0; i < px.rgb.length; i += 3) if (px.rgb[i] === 255 && px.rgb[i + 1] === 0) return true;
  return false;
};
const takeIn = (base64: string): Take => (Buffer.from(base64, "base64").toString("latin1").match(/(quick|final|repaint)$/)?.[1] as Take) ?? (isMasked(base64) ? "masked" : "final");

async function setup(opts: { reads?: Partial<Record<Take, (copy: string[]) => Partial<PosterRead>>>; paintFails?: boolean; format?: "poster" | "story" | "square"; repair?: Repair; realPng?: boolean } = {}) {
  const made = makeDeps();
  const base = made.deps.callStep;
  const steps: string[] = [];
  const paintPrompts: string[] = [];
  const paintImages: string[][] = [];
  const deps: Deps = { ...made.deps };
  deps.callStep = async (o) => {
    steps.push(o.step);
    if (o.step === "read_back") {
      const copy = copyFrom(o.user);
      const tweak = opts.reads?.[takeIn(o.images![0]!.base64)]?.(copy) ?? {};
      const data: PosterRead = { text: copy, photo_text: [], logo_text: [], logo: "missing", logo_count: 0, logo_notes: "", logo_spot_clear: true, photo: (o.images?.length ?? 0) === 3 ? "same" : "none_given", photo_notes: "", hard_to_read: [], regions: [], ...tweak };
      return { data: data as never, usage: { step: o.step, model: "claude-sonnet-5-5", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0.02 } };
    }
    if (o.step === "compose_print") return { data: { ...COMPOSED, rationale: [...COMPOSED.rationale, { decision: "art zones", choice: "A big record lower right.", reason: "Room for type top left.", cites: [] }] } as never, usage: { step: o.step, model: "claude-sonnet-5-5", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0.1 } };
    return base(o);
  };
  const paint: Paint = async (o) => {
    paintPrompts.push(o.text);
    paintImages.push((o.images ?? []).map((i) => takeIn(i.base64)));
    if (opts.paintFails) return { ok: false, error: "500 from the painter", billed: false, model: "gpt-image-2.5-sunburst" } as never;
    return { ok: true, base64: (opts.realPng ? realFor : pngFor)(takeOf(o.text)), mediaType: "image/png", model: "gpt-image-2.5-sunburst", usd: 0.2, seconds: 40 } as never;
  };
  const s = await body(await run(() => startSession(jsonReq("/api/session", { turnstileToken: "good-token" }), deps)));
  const sessionId = s.sessionId as string;
  const p = await body(await run(() => createPost(jsonReq("/api/posts", { sessionId, brand: "half-acre-club", intent: "promo", brief }), deps)));
  const postId = p.postId as string;
  await run(() => writePost(jsonReq("/api/posts/write", { sessionId, postId }), deps));
  const triggers: PosterTrigger[] = [];
  const starter = async (t: PosterTrigger) => {
    triggers.push(t);
    await runPoster(deps, t, "test-key", paint, opts.repair);
  };
  const status = async () => body(await run(() => posterStatus(jsonReq("/api/posters/status", { sessionId, postId }), deps)));
  const start = () => run(() => startPoster(jsonReq("/api/posters/start", { sessionId, postId, ...(opts.format ? { format: opts.format } : {}) }), deps, starter, true));
  return { deps, sessionId, postId, steps, paintPrompts, paintImages, triggers, starter, paint, status, start };
}

test("the quick take and the final paint side by side, and the final that passes is served", async () => {
  const { deps, sessionId, postId, steps, paintPrompts, start, status } = await setup({ format: "story" });
  const started = await start();
  assert.equal(started.status, 202);
  assert.equal((await body(started)).token, undefined, "the token never reaches the browser");
  const job = await status();
  assert.equal(job.status, "done");
  assert.equal(job.format, "story");
  assert.deepEqual((job.attempts as { n: number; pass: boolean }[]).map((a) => a.pass), [true, true]);
  assert.deepEqual(job.result, { attempt: 2, mediaType: "image/png" }, "the final wins");
  assert.equal(steps.filter((s) => s === "read_back").length, 2);
  assert.equal(paintPrompts.length, 2);
  // The painter never gets the logo, and is told which side strips a story trims off.
  for (const p of paintPrompts) {
    assert.match(p, /The logo file is kept back for code to place/);
    assert.match(p, /The logo spot: the top-left corner, from 8% across/);
    assert.match(p, /The outer 8% of the width on each side is trimmed off/);
  }
  const img = await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId }), deps));
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await img.arrayBuffer()).toString("base64"), pngFor("final"));
  const first = await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId, which: "first" }), deps));
  assert.equal(Buffer.from(await first.arrayBuffer()).toString("base64"), pngFor("quick"), "the first look is kept too");
  // Spend: both paintings and both read-backs count against the day.
  const spent = await todaysSpend(deps.kv, deps.now());
  assert.ok(spent.spentUsd >= 0.44, `spent ${spent.spentUsd}`);
});

test("a final that fails gets one repaint told what failed", async () => {
  const { start, status, paintPrompts, paintImages } = await setup({ reads: { final: (copy) => ({ text: [...copy, "Free entry"] }) } });
  await start();
  const job = await status();
  assert.equal(job.status, "done");
  const attempts = job.attempts as { n: number; pass: boolean; problems: string[] }[];
  assert.deepEqual(attempts.find((a) => a.n === 2)?.pass, false);
  assert.match(attempts.find((a) => a.n === 2)!.problems.join(), /"free" is painted but isn't in the copy/);
  assert.deepEqual(job.result, { attempt: 3, mediaType: "image/png" });
  assert.equal(paintPrompts.length, 3);
  assert.match(paintPrompts[2]!, /The last painting failed these checks/);
  assert.match(paintPrompts[2]!, /"entry" is painted/);
  // Anti-slop rules (Nov 27): the repaint gets the failed painting to keep, makes the smallest change, and reports what it did.
  assert.equal(paintImages[2]!.at(-1), "final");
  assert.match(paintPrompts[2]!, /smallest change/);
  const repair = (attempts.find((a) => a.n === 3) as { repair?: { fixed: string[]; unresolved: string[]; introduced: string[] } }).repair;
  assert.equal(repair?.fixed.length, 2);
  assert.deepEqual([repair?.unresolved.length, repair?.introduced.length], [0, 0]);
});

/** A fake Nano Banana 3: answers a same-size, all-red PNG, and records what it was sent. */
function fakeNb3(answer?: { w: number; h: number }) {
  const sent: { base: string; mask: string; text: string }[] = [];
  const maskEdit: NonNullable<Repair["maskEdit"]> = async (o) => {
    sent.push({ base: o.base, mask: o.mask, text: o.text });
    const size = answer ?? decodePng(Buffer.from(o.base, "base64"))!;
    const red = new Uint8Array(size.w * size.h * 3);
    for (let i = 0; i < red.length; i += 3) red[i] = 255;
    return { ok: true, model: "gemini-nano-banana-3", mediaType: "image/png", base64: encodePng(size.w, size.h, red, 3).toString("base64"), usd: 0.0336, seconds: 9 };
  };
  return { sent, maskEdit };
}

test("a misspelt line is repaired in place: only its area changes, and no whole repaint runs", async () => {
  const nb3 = fakeNb3();
  const { start, status, paintPrompts, deps, sessionId, postId } = await setup({
    realPng: true,
    repair: { geminiKey: "gemini-test-key", maskEdit: nb3.maskEdit },
    reads: { final: (copy) => ({ text: [...copy.slice(1), "HINNEAPOLIS"], regions: [{ text: "HINNEAPOLIS", x: 40, y: 60, w: 20, h: 10 }] }) },
  });
  await start();
  const job = await status();
  assert.equal(job.status, "done", String(job.error));
  assert.deepEqual(job.result, { attempt: 3, mediaType: "image/png" });
  const a3 = (job.attempts as { n: number; masked?: boolean; model: string; pass: boolean }[]).find((a) => a.n === 3)!;
  assert.deepEqual([a3.masked, a3.model, a3.pass], [true, "gemini-nano-banana-3", true]);
  assert.equal(paintPrompts.length, 2, "no whole repaint");
  assert.equal(nb3.sent.length, 1);
  assert.match(nb3.sent[0]!.text, /"hinneapolis" is painted but isn't in the copy/);
  // The mask: white over the line's box plus padding, black elsewhere, the painting's own size.
  const mask = decodePng(Buffer.from(nb3.sent[0]!.mask, "base64"))!;
  assert.deepEqual([mask.w, mask.h], [64, 96]);
  const at = (x: number, y: number) => mask.rgb[(y * 64 + x) * 3];
  assert.equal(at(32, 62), 255);
  assert.equal(at(2, 2), 0);
  // The served poster: repaired pixels inside the mask, the original's everywhere else.
  const img = await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId }), deps));
  const served = decodePng(Buffer.from(await img.arrayBuffer()))!;
  const px = (x: number, y: number) => [...served.rgb.subarray((y * 64 + x) * 3, (y * 64 + x) * 3 + 3)];
  assert.deepEqual(px(32, 62), [255, 0, 0]);
  assert.deepEqual(px(2, 2), [200, 200, 200]);
});

test("a problem that can't be pinned to an area skips the masked repair and repaints whole", async () => {
  const nb3 = fakeNb3();
  const { start, status, paintPrompts } = await setup({
    realPng: true,
    repair: { geminiKey: "gemini-test-key", maskEdit: nb3.maskEdit },
    reads: { final: () => ({ photo: "changed" as const, photo_notes: "a new person" }) },
  });
  await start();
  const job = await status();
  assert.equal(nb3.sent.length, 0);
  assert.equal(paintPrompts.length, 3);
  assert.equal(job.status, "done");
  assert.deepEqual(job.result, { attempt: 3, mediaType: "image/png" });
});

test("a masked repair that answers the wrong size falls back to the whole repaint", async () => {
  const nb3 = fakeNb3({ w: 32, h: 48 });
  const { start, status, paintPrompts } = await setup({
    realPng: true,
    repair: { geminiKey: "gemini-test-key", maskEdit: nb3.maskEdit },
    reads: { final: () => ({ logo_spot_clear: false }) },
  });
  await start();
  const job = await status();
  assert.equal(nb3.sent.length, 1);
  assert.equal(paintPrompts.length, 3);
  assert.match(paintPrompts[2]!, /The last painting failed these checks/);
  assert.deepEqual(job.result, { attempt: 4, mediaType: "image/png" });
  const attempts = job.attempts as { n: number; masked?: boolean }[];
  assert.equal(attempts.some((a) => a.masked), false, "a failed masked call leaves no attempt");
});

test("a finished 11x17 poster gets a 4K print copy, served in parts; other outputs don't", async () => {
  const big = Buffer.alloc(5 * 1024 * 1024, 9);
  const sent: { image: string; mediaType: string }[] = [];
  const upscale: NonNullable<Repair["upscale"]> = async (o) => {
    sent.push({ image: o.image, mediaType: o.mediaType });
    return { ok: true, model: "gemini-nano-banana-3", mediaType: "image/jpeg", base64: big.toString("base64"), usd: 0.113, seconds: 18 };
  };
  const { deps, sessionId, postId, start, status } = await setup({ format: "poster", repair: { geminiKey: "gemini-test-key", upscale } });
  await start();
  const job = await status();
  assert.equal(job.status, "done");
  assert.deepEqual(job.print, { status: "ready", attempt: 2, mediaType: "image/jpeg", parts: 2, seconds: 18 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.image, pngFor("final"), "the checked painting is what gets upscaled");
  const part = async (n: number) => run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId, which: "print", part: n }), deps));
  const joined = Buffer.concat([Buffer.from(await (await part(0)).arrayBuffer()), Buffer.from(await (await part(1)).arrayBuffer())]);
  assert.ok(joined.equals(big));
  assert.equal((await part(2)).status, 404);

  const story = await setup({ format: "story", repair: { geminiKey: "gemini-test-key", upscale } });
  await story.start();
  assert.equal((await story.status()).print, undefined);
  assert.equal(sent.length, 1);
});

test("a print copy that fails leaves the poster done", async () => {
  const upscale: NonNullable<Repair["upscale"]> = async () => ({ ok: false, model: "gemini-nano-banana-3", error: "400 bad", billed: false });
  const { start, status, deps, sessionId, postId } = await setup({ format: "poster", repair: { geminiKey: "gemini-test-key", upscale } });
  await start();
  const job = await status();
  assert.equal(job.status, "done");
  assert.deepEqual(job.print, { status: "failed", attempt: 2 });
  assert.equal((await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId, which: "print" }), deps))).status, 404);
});

test("when both finals fail, a first look that passed becomes the result", async () => {
  const painted = () => ({ logo: "redrawn" as const, logo_count: 1 });
  const { start, status } = await setup({ reads: { final: painted, repaint: painted } });
  await start();
  const job = await status();
  assert.equal(job.status, "done");
  assert.deepEqual(job.result, { attempt: 1, mediaType: "image/png" });
  assert.match((job.attempts as { problems: string[] }[]).flatMap((a) => a.problems).join(), /a logo is painted/);
});

test("when nothing passes, the square builds the B fallback, and the failed paintings are never served", async () => {
  const painted = () => ({ logo: "redrawn" as const, logo_count: 1 });
  const { deps, sessionId, postId, start, status, steps, paintPrompts } = await setup({ format: "square", reads: { quick: painted, final: painted, repaint: painted } });
  await start();
  const job = await status();
  assert.equal(job.status, "b_ready", String(job.error));
  assert.equal((job.attempts as unknown[]).length, 3);
  assert.equal(job.result, undefined);
  assert.equal(job.firstLook, undefined);
  assert.equal((await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId }), deps))).status, 404, "a painting that failed is never served");
  assert.equal((await run(() => posterImage(jsonReq("/api/posters/image", { sessionId, postId, which: "first" }), deps))).status, 404);
  // B: a type layer checked in code, then a text-free plate painted around its art zones.
  assert.ok(steps.includes("compose_print"));
  assert.equal(paintPrompts.length, 4);
  assert.match(paintPrompts[3]!, /A big record lower right/);
  assert.match(paintPrompts[3]!, /no text at all/);
  const b = job.b as { html: string; usesPhoto: boolean };
  assert.match(b.html, /data-slot="headline"/);
  const plate = await run(() => posterPlate(jsonReq("/api/posters/plate", { sessionId, postId }), deps));
  assert.equal(plate.status, 200);
  assert.equal(plate.headers.get("content-type"), "image/png");
});

test("when nothing passes on a tall output, the job fails and the visit gets its output back", async () => {
  const painted = () => ({ logo: "redrawn" as const, logo_count: 1 });
  const { start, status } = await setup({ format: "poster", reads: { quick: painted, final: painted, repaint: painted } });
  await start();
  const job = await status();
  assert.equal(job.status, "failed");
  assert.match(String(job.error), /None of the paintings passed/);
  assert.equal((await start()).status, 202, "it can be started again");
});

test("one poster per visit, a repeated trigger spends nothing, and a painter error fails the job", async () => {
  const a = await setup();
  await a.start();
  assert.equal((await a.start()).status, 200, "starting again returns the same job");
  // Netlify retries a background run: the job is already claimed, so nothing paints again.
  await runPoster(a.deps, a.triggers[0]!, "test-key", a.paint);
  assert.equal(a.paintPrompts.length, 2);
  // A forged token does nothing.
  await runPoster(a.deps, { ...a.triggers[0]!, token: "nope" }, "test-key", a.paint);
  assert.equal(a.paintPrompts.length, 2);

  const b = await setup({ paintFails: true });
  await b.start();
  const job = await b.status();
  assert.equal(job.status, "failed");
  assert.match(String(job.error), /didn't paint/);
  // Our failure gives the visit its poster back, so the owner can try again.
  const again = await b.start();
  assert.equal(again.status, 202, "a failed job can be started again");
  assert.equal(b.triggers.length, 2);
  assert.notEqual(b.triggers[0]!.token, b.triggers[1]!.token, "the retry gets a fresh token");
});

test("posters refuse to start without the painter's key", async () => {
  const { deps, sessionId, postId, starter } = await setup();
  const r = await run(() => startPoster(jsonReq("/api/posters/start", { sessionId, postId }), deps, starter, false));
  assert.equal(r.status, 503);
});

// ---------- the owner's changes to a finished poster (Nano Banana 3 edits, Dec 14) ----------

/** A fake edit model: answers a PNG that ends with "edit<n>", and remembers what it was sent. */
function fakeEditor(opts: { fail?: "expired" | "error"; id?: boolean } = {}) {
  const calls: { previousId?: string; image: string; text: string }[] = [];
  let n = 0;
  const editImage: NonNullable<Repair["editImage"]> = async (o) => {
    calls.push({ previousId: o.previousId, image: o.image.base64, text: o.text });
    if (opts.fail === "error") return { ok: false, model: "gemini-nano-banana-3", error: "500 down", billed: false };
    if (opts.fail === "expired" && o.previousId) return { ok: false, model: "gemini-nano-banana-3", error: "404 interaction not found", billed: false };
    n++;
    return { ok: true, model: "gemini-nano-banana-3", mediaType: "image/png", base64: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(`edit${n}`)]).toString("base64"), usd: 0.05, seconds: 12, ...(opts.id === false ? {} : { interactionId: `int-${n}` }) };
  };
  return { calls, editImage };
}

async function editSetup(editor: ReturnType<typeof fakeEditor>, reads: Partial<Record<Take, (copy: string[]) => Partial<PosterRead>>> = {}, format: "poster" | "story" = "story") {
  const upscale: NonNullable<Repair["upscale"]> = async () => ({ ok: true, model: "gemini-nano-banana-3", mediaType: "image/jpeg", base64: Buffer.from("print").toString("base64"), usd: 0.11, seconds: 9 });
  const ctx = await setup({ format, reads, repair: { geminiKey: "gemini-test-key", editImage: editor.editImage, upscale } });
  await ctx.start();
  const edit = (ask: string) => run(() => editPoster(jsonReq("/api/posters/edit", { sessionId: ctx.sessionId, postId: ctx.postId, ask }), ctx.deps, ctx.starter, true));
  const version = (attempt: number) => run(() => posterVersion(jsonReq("/api/posters/version", { sessionId: ctx.sessionId, postId: ctx.postId, attempt }), ctx.deps));
  const shown = async () => Buffer.from(await (await run(() => posterImage(jsonReq("/api/posters/image", { sessionId: ctx.sessionId, postId: ctx.postId }), ctx.deps))).arrayBuffer()).toString("latin1");
  const status = async () => (await ctx.status()) as unknown as EditView;
  return { ...ctx, status, edit, version, shown };
}

type EditView = { edit: { status: string; note: string }; versions: { attempt: number; ask?: string }[]; editsLeft: number; chain?: unknown; print: { status: string; attempt: number }; result: { attempt: number } };

test("a change the owner asks for is made, checked, and becomes a new version; a follow-up continues the same edit", async () => {
  const editor = fakeEditor();
  const { edit, status, shown, version, steps } = await editSetup(editor);
  assert.match(await shown(), /final$/);
  assert.equal((await edit("Make the headline bigger")).status, 202);
  let job = await status();
  assert.equal(job.edit.status, "done");
  assert.equal(job.versions.length, 2);
  assert.equal(job.versions[1]!.ask, "Make the headline bigger");
  assert.equal(job.editsLeft, 3);
  assert.equal(job.chain, undefined, "the interaction id never reaches the browser");
  assert.match(await shown(), /edit1$/);
  assert.match(editor.calls[0]!.text, /Make the headline bigger/);
  assert.match(Buffer.from(editor.calls[0]!.image, "base64").toString("latin1"), /final$/, "the first change edits the finished painting");
  assert.equal(editor.calls[0]!.previousId, undefined);
  assert.equal(steps.filter((s) => s === "read_back").length, 3, "the change is read back like a painting");

  await edit("a bit more");
  assert.equal(editor.calls[1]!.previousId, "int-1", "a follow-up continues the last edit");
  job = await status();
  assert.equal(job.versions.length, 3);
  assert.match(await shown(), /edit2$/);

  // Step back to the original: a change from there starts fresh from that painting.
  assert.equal((await version(job.versions[0]!.attempt)).status, 200);
  assert.match(await shown(), /final$/);
  await edit("move the photo up");
  assert.equal(editor.calls[2]!.previousId, undefined);
  assert.match(Buffer.from(editor.calls[2]!.image, "base64").toString("latin1"), /final$/);
});

test("a change that fails the checks leaves the poster as it was, and still counts", async () => {
  const editor = fakeEditor();
  const misspelt = (copy: string[]) => ({ text: copy.map((l, i) => (i === 0 ? `${l}x` : l)) });
  const ctx = await editSetup(editor);
  // Every read-back after the poster is done reads the edit; make edits misspell.
  const base = ctx.deps.callStep;
  ctx.deps.callStep = async (o) => {
    const r = await base(o);
    if (o.step === "read_back" && /edit\d$/.test(Buffer.from(o.images![0]!.base64, "base64").toString("latin1"))) return { ...r, data: { ...(r.data as PosterRead), ...misspelt(copyFrom(o.user)) } as never };
    return r;
  };
  await ctx.edit("Make the headline bigger");
  const job = await ctx.status();
  assert.equal(job.edit.status, "failed");
  assert.match(job.edit.note, /didn't pass the checks/);
  assert.equal(job.versions.length, 1);
  assert.equal(job.editsLeft, 3);
  assert.match(await ctx.shown(), /final$/);
});

test("an expired interaction falls back to sending the poster; an edit model error gives the change back", async () => {
  const expired = fakeEditor({ fail: "expired" });
  const a = await editSetup(expired);
  // Pretend an earlier edit made the poster shown.
  const found = (await a.deps.kv.get<Record<string, unknown>>(`poster/${a.sessionId}/${a.postId}`))!;
  assert.ok(await a.deps.kv.put(`poster/${a.sessionId}/${a.postId}`, { ...found.value, chain: { interactionId: "old", attempt: 2 } }, { ifMatch: found.etag }));
  await a.edit("bigger headline");
  assert.deepEqual(expired.calls.map((c) => c.previousId), ["old", undefined]);
  assert.equal((await a.status()).edit.status, "done");

  const broken = fakeEditor({ fail: "error" });
  const b = await editSetup(broken);
  await b.edit("bigger headline");
  const job = await b.status();
  assert.equal(job.edit.status, "failed");
  assert.equal(job.editsLeft, 4, "our failure doesn't use up a change");
  assert.equal(job.versions.length, 1);
});

test("changes are capped per output, refused before the poster is done, and off without a Gemini key", async () => {
  const editor = fakeEditor();
  const ctx = await editSetup(editor);
  for (let i = 0; i < 4; i++) assert.equal((await ctx.edit(`change ${i}`)).status, 202);
  const capped = await ctx.edit("one more");
  assert.equal(capped.status, 429);
  assert.equal((await body(capped) as { error: { code: string } }).error.code, "edit_cap");
  const off = await run(() => editPoster(jsonReq("/api/posters/edit", { sessionId: ctx.sessionId, postId: ctx.postId, ask: "x" }), ctx.deps, ctx.starter, false));
  assert.equal(off.status, 503);
  assert.equal((await ctx.version(40)).status, 404);
});

test("an 11x17 change gets its own print copy; stepping back brings the earlier print back", async () => {
  const editor = fakeEditor();
  const { edit, status, version } = await editSetup(editor, {}, "poster");
  let job = await status();
  assert.equal(job.print.attempt, 2);
  await edit("Make the headline bigger");
  job = await status();
  assert.equal(job.print.status, "ready");
  assert.equal(job.print.attempt, job.result.attempt);
  assert.notEqual(job.result.attempt, 2);
  await version(2);
  job = await status();
  assert.equal(job.print.attempt, 2);
});
