// A poster's background work (see server/poster.ts). Runs in a Netlify background function, so a
// step may take minutes. It first checks the job's token and claims the run, so a stray or
// repeated trigger (Netlify retries a failed background run) does nothing and spends nothing.
//
// Paint (prompts/poster-full.md, the OpenAI image model; the logo spot left as plain paper) → read back (prompts/read-back.md, Claude)
// → judge in code (core/poster.ts). A failed check is first repaired in place where it can be pinned
// to an area (Nano Banana 3 mask edit, prompts/mask-repair.md: only that area changes), then gets
// one whole repaint told what failed; a fail after that ends in "fallback". Nothing the checks
// haven't passed is ever served.
//
// The owner's changes to a finished poster (`kind: "edit"`, Dec 14) run here too: Nano Banana 3 edits
// the poster as it stands (prompts/poster-edit.md), the edit gets the same read-back and judgment,
// and only an edit that passes becomes a new version.
import "server-only";
import { ComposeSchema, TEXT_SLOTS, type Composition } from "../core/compose.ts";
import { checkBold, fillEchoes } from "../core/bold.ts";
import { asData, fillPrompt } from "../core/prompts.ts";
import { PosterReadSchema, judgePoster, logoSpotWords, maskPlan, maskRepairNote, repaintNote, repairReport, type MaskRect, type PosterRead, type PosterVerdict } from "../core/poster.ts";
import { paintOpenAI, OPENAI_WORST_USD } from "../core/image-openai.ts";
import { editImage, maskEdit, upscale, NB3_EDIT_WORST_USD, NB3_REPAIR_WORST_USD, NB3_PRINT_WORST_USD } from "../core/nb3.ts";
import type { SketchResult } from "../core/sketch.ts";
import { decodePng, encodePng, pngSize } from "./png.ts";
import type { Image } from "../core/claude.ts";
import { CONTENT } from "./generated/content.ts";
import { guardedCall, type Deps } from "./handlers.ts";
import { reserve, settle } from "./spend.ts";
import { updateSession } from "./sessions.ts";
import { inputs, pick, copyOf } from "./bold-run.ts";
import { loadPosterJob, posterImageKey, posterPlateKey, posterPrintKey, PRINT_PART_BYTES, updatePosterJob, type PosterAttempt, type PosterJob, type PosterTrigger } from "./poster.ts";
import { referenceImages } from "./references.ts";
import { OUTPUTS, canvasWords, keptWidth, type OutputFormat } from "../core/outputs.ts";

/** The painter, swappable in tests. Real runs use paintOpenAI. */
export type Paint = typeof paintOpenAI;
/** The masked repair (Nano Banana 3), swappable in tests. Without a Gemini key there's no masked repair. */
export type Repair = { geminiKey?: string; maskEdit?: typeof maskEdit; upscale?: typeof upscale; editImage?: typeof editImage };

/** Runs a poster job. Never throws: failures are written to the job for the browser. */
export async function runPoster(deps: Deps, t: PosterTrigger, openaiKey: string | undefined, paint: Paint = paintOpenAI, repair: Repair = {}): Promise<void> {
  if (t.kind === "edit") return runPosterEdit(deps, t, repair);
  const job = await loadPosterJob(deps.kv, t.sessionId, t.postId);
  if (!job || job.token !== t.token) return; // not a job we started
  let claimed = false;
  await updatePosterJob(deps.kv, t.sessionId, t.postId, (j) => {
    if (j.status !== "painting" || j.ran) return j;
    claimed = true;
    return { ...j, ran: true };
  });
  if (!claimed) return;
  try {
    if (!openaiKey) throw new Error("OPENAI_API_KEY isn't set.");
    await paintAndCheck(deps, t, openaiKey, paint, repair);
    await makePrint(deps, t, repair);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Poster failed:", message);
    await updatePosterJob(deps.kv, t.sessionId, t.postId, (j) => ({ ...j, status: "failed", stage: "Stopped", error: message.slice(0, 300) })).catch(() => {});
    // Our failure, not the owner's: the visit gets its poster back to try again.
    await updateSession(deps.kv, t.sessionId, (s) => ({ ...s, postersUsed: Math.max(0, (s.postersUsed ?? 1) - 1) })).catch(() => {});
  }
}

async function paintAndCheck(deps: Deps, t: PosterTrigger, apiKey: string, paint: Paint, repair: Repair) {
  const x = await inputs(deps, t);
  const set = (change: (j: PosterJob) => PosterJob) => updatePosterJob(deps.kv, t.sessionId, t.postId, change);
  const format: OutputFormat = (await loadPosterJob(deps.kv, t.sessionId, t.postId))?.format ?? (x.aspect === "1:1" ? "square" : "poster");
  const business = x.kit.id === "session" ? asData(x.kit.businessName) : x.kit.businessName;
  const copy = copyOf(x.slots);
  const copyList = TEXT_SLOTS.flatMap((s) => (x.slots[s] ? [x.slots[s]!] : []));
  const kit = pick(x.chunks, ["positioning-core", "energy", "references", "layout-system", "visual-system", "art-direction", "social-rules", "guardrails"]);
  // The painter never sees the logo: code sets the owner's real file in the logo spot afterwards
  // (the browser composites it), so it can't come back misspelled or twice (Nov 27 speed run 2).
  // The owner's reference images (a Cosmos board or their own picks) follow the photo.
  const refs: Image[] = x.post.brand === "session" ? (await referenceImages(deps, x.session)).map((r, i) => ({ ...r, label: `Reference poster ${i + 1}.` })) : [];
  const images: Image[] = [...(x.photo ? [x.photo] : []), ...refs];
  const imageList = [
    x.photo ? `1. The owner's photo. ${x.photoAlt}` : "No photo was given.",
    ...refs.map((_, i) => `${i + (x.photo ? 2 : 1)}. Reference poster ${i + 1}: match its texture, print quality and type treatment, never its words, logos or people.`),
    x.logo ? "The logo file is kept back for code to place." : "No logo file was given.",
  ].join("\n");
  const spot = logoSpotWords(keptWidth(format));
  // The 11x17 poster is painted at 1024x1536, far too small to print: once it passes, a print-size
  // copy is made (makePrint). Marked here, with done, so the browser keeps following the job.
  const printing = format === "poster" && Boolean(repair.geminiKey);
  const done = (attempt: number, mediaType: string) => set((j) => ({ ...j, status: "done", stage: "Done", result: { attempt, mediaType }, ...(printing ? { print: { status: "working" as const, attempt } } : {}) }));

  /** One take: paint (or repair in place), store, read back, judge. Returns the attempt (and keeps the verdict for a repaint). */
  const take = async (n: number, quality: "low" | "high", note: string, repairing?: { painting: Image; problems: string[] }, masked?: { rects: MaskRect[]; verdict: PosterVerdict }) => {
    const list = repairing ? `${imageList}\n${images.length + 1}. The last painting, which missed the checks in the take note: keep it, and change only what's listed.` : imageList;
    const filled = fillPrompt("poster-full", CONTENT.prompts["poster-full"], {
      business_name: business,
      intent: x.post.intent,
      canvas: canvasWords(format),
      images: list,
      copy,
      direction: `A printed ${OUTPUTS[format].label.toLowerCase()} for this brief. Its goal: ${asData(x.post.brief.goal)}`,
      kit,
      take_note: note,
      logo_spot: spot,
    });
    let r: SketchResult;
    if (masked && repairing) {
      const worst = NB3_REPAIR_WORST_USD;
      const reservation = await reserve(deps.kv, deps.settings, deps.now(), worst);
      r = await repairInPlace(repair, repairing.painting.base64, masked.rects, { business_name: business, copy, problems: maskRepairNote(masked.verdict) });
      await settle(deps.kv, reservation, r.ok ? r.usd : r.billed ? worst : 0);
    } else {
      const reservation = await reserve(deps.kv, deps.settings, deps.now(), OPENAI_WORST_USD);
      r = await paint({ apiKey, text: `${filled.system}\n\n${filled.user}`, images: repairing ? [...images, repairing.painting] : images, aspect: format === "square" ? "1:1" : "4:5", size: OUTPUTS[format].size, quality, timeoutMs: 240_000 });
      await settle(deps.kv, reservation, r.ok ? r.usd : r.billed ? OPENAI_WORST_USD : 0);
    }
    if (!r.ok) throw new Error(`The image model didn't paint the ${OUTPUTS[format].label.toLowerCase()}: ${r.error}`);
    const bytes = Buffer.from(r.base64, "base64");
    await deps.kv.putBytes(posterImageKey(t.sessionId, t.postId, n), bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { attempt: n, mediaType: r.mediaType });

    const { poster, read, verdict } = await checkPainting(deps, x, { copy, copyList, spot }, r);
    const problems = verdict.problems.slice(0, 12).map((p) => p.slice(0, 300));
    const attempt: PosterAttempt = { n, quality, pass: verdict.pass, problems, ...(repairing ? { repair: repairReport(repairing.problems, problems) } : {}), ...(masked ? { masked: true } : {}), model: r.model, seconds: r.seconds };
    const media = r.mediaType;
    // A first look that passed is shown while the final is still painting; the final replaces it.
    await set((j) => ({
      ...j,
      attempts: [...j.attempts, attempt],
      ...(verdict.pass && quality === "low" && j.status !== "done" ? { firstLook: { attempt: n, mediaType: media } } : {}),
      stage: j.status === "done" ? j.stage : quality === "low" ? "Painting the final version" : "Checking the final version",
    }));
    return { attempt, verdict, read, mediaType: media, painting: { ...poster, label: "The last painting." } };
  };

  // The quick take (about 20 s) and the final (about 35 s) paint side by side (Nov 27 speed run 2:
  // two at once is fine, six at once slowed every take). The first that passes is shown; the final wins.
  await set((j) => ({ ...j, status: "painting", stage: "Painting a first look" }));
  const [quick, final] = await Promise.allSettled([take(1, "low", "a quick first look: bold and simple, every word large"), take(2, "high", "your best version")]);
  if (final.status === "fulfilled" && final.value.verdict.pass) {
    await done(2, final.value.mediaType);
    return;
  }
  if (quick.status === "rejected" && final.status === "rejected") throw final.reason;
  // The final missed a check. The first look stays up meanwhile.
  const missed = final.status === "fulfilled" ? final.value.verdict : null;
  const repairing = final.status === "fulfilled" ? { painting: final.value.painting, problems: final.value.attempt.problems } : undefined;
  let n = 3;
  // First, where every problem can be pinned to an area, repair only that area (Nano Banana 3 mask
  // edit, Dec 14): the photo, the rest of the type and the art can't move. Cheap (about 3 cents).
  if (repair.geminiKey && final.status === "fulfilled" && missed) {
    const size = pngSize(Buffer.from(final.value.painting.base64, "base64"));
    const rects = size ? maskPlan(missed, final.value.read, size, { logoByCode: Boolean(x.logo), keep: keptWidth(format) }) : null;
    if (rects) {
      await set((j) => ({ ...j, status: "painting", stage: "Repairing what didn't pass" }));
      const fixed = await take(n++, "high", "", repairing, { rects, verdict: missed }).catch((err) => {
        console.error("Masked repair failed:", err instanceof Error ? err.message : String(err));
        return null;
      });
      if (fixed?.verdict.pass) {
        await done(fixed.attempt.n, fixed.mediaType);
        return;
      }
    }
  }
  // Then one whole repaint told what failed.
  await set((j) => ({ ...j, status: "painting", stage: "Repainting what didn't pass" }));
  const againN = n;
  const again = await take(againN, "high", missed ? repaintNote(missed) : "your best version", repairing).catch(() => null);
  if (again?.verdict.pass) {
    await done(againN, again.mediaType);
    return;
  }
  // The quick take passed even though the finals didn't: it becomes the result rather than nothing.
  if (quick.status === "fulfilled" && quick.value.verdict.pass) {
    await done(1, quick.value.mediaType);
    return;
  }
  // Nothing passed. The B version (a painted plate with the real type set over it by code, so
  // every word, the logo and the photo are exact by construction) exists for the square only so far.
  if (format !== "square") throw new Error(`None of the paintings passed the checks (${(missed ?? again?.verdict)?.problems.slice(0, 2).join("; ") ?? "no painting"}).`);
  const size = { width: 1080, height: 1080 };
  await set((j) => ({ ...j, status: "fallback", stage: "Building the backup version" }));
  await buildB(deps, t, x, apiKey, paint, set, { business, copy, kit, canvas: `${size.width} × ${size.height} px (1:1). The brand's safe margin is var(--safe-margin).` });
}

/** Reads every word of a painting back (Claude) and judges it in code against the copy, the photo and the logo spot. */
async function checkPainting(deps: Deps, x: Awaited<ReturnType<typeof inputs>>, o: { copy: string; copyList: string[]; spot: string }, painting: { base64: string; mediaType: string }) {
  const rb = fillPrompt("read-back", CONTENT.prompts["read-back"], {
    copy: o.copy,
    photo_line: x.photo ? "The owner's photo is the third." : "No owner photo is given.",
    logo_line: x.logo ? `The logo spot is ${o.spot}. The real logo goes there later, so the painting should have none.` : "No logo spot: the business name is painted where the logo would go.",
  });
  const poster: Image = { mediaType: painting.mediaType as Image["mediaType"], base64: painting.base64, label: "Image 1: the poster." };
  const checkImages: Image[] = [
    poster,
    ...(x.logo ? [{ ...x.logo, label: "Image 2: the brand's real logo." }] : [{ ...poster, label: "Image 2: no logo file was given; ignore this image and answer logo: missing." }]),
    ...(x.photo ? [{ ...x.photo, label: "Image 3: the owner's photo." }] : []),
  ];
  const read = await guardedCall(deps, "read_back", { ...rb, images: checkImages }, PosterReadSchema);
  const verdict = judgePoster(read.data, o.copyList, { photoGiven: Boolean(x.photo), logoGiven: Boolean(x.logo), logoByCode: Boolean(x.logo) });
  return { poster, read: read.data as PosterRead, verdict };
}

async function buildB(
  deps: Deps,
  t: PosterTrigger,
  x: Awaited<ReturnType<typeof inputs>>,
  apiKey: string,
  paint: Paint,
  set: (change: (j: PosterJob) => PosterJob) => Promise<PosterJob>,
  o: { business: string; copy: string; kit: string; canvas: string },
) {
  const printKit = fillPrompt("print-kit", CONTENT.prompts["print-kit"], {}).system;
  const plateType = fillPrompt("plate-type", CONTENT.prompts["plate-type"], { fit: "Design the type layer for a painted plate." }).system;
  const designKit = pick(x.chunks, ["energy", "layout-system", "visual-system", "art-direction", "social-rules"]);
  const photoLine = x.photo ? `The first image attached. ${x.photoAlt}` : "None.";
  const logoLine = x.logo
    ? `The ${x.photo ? "second" : "first"} image attached: the brand's real logo, placed by code in the wordmark slot.`
    : `No logo image; the wordmark slot gets the lockup lines: ${x.kit.wordmarkLines.map(asData).join(" / ")}.`;
  const images: Image[] = [...(x.photo ? [x.photo] : []), ...(x.logo ? [x.logo] : [])];

  // The type layer, checked in code (every slot, the photo when there is one), with one fix.
  let layer: Composition | null = null;
  let last: { c: Composition; errors: string[] } | null = null;
  for (let n = 1; n <= 2 && !layer; n++) {
    const feedback = last ? `<previous_attempt_sent_back>\nYour previous HTML:\n${last.c.html}\n\nYour previous CSS:\n${last.c.css}\n\nProblems found by code:\n${last.errors.map((e) => `- ${e}`).join("\n")}\n</previous_attempt_sent_back>` : "";
    const p = fillPrompt("compose-bold", CONTENT.prompts["compose-bold"], { kit: designKit, tokens: x.kit.tokensCss, business_name: o.business, intent: x.post.intent, goal: asData(x.post.brief.goal), direction: "A printed poster for this post, as strong as a screen-printed flyer. Its art is painted afterwards under your type.", canvas: o.canvas, copy: o.copy, photo: photoLine, logo: logoLine, feedback });
    const out = await guardedCall(deps, "compose_print", { system: `${p.system}\n\n${printKit}\n\n${plateType}`, user: p.user, images }, ComposeSchema);
    const check = checkBold(out.data, x.slots, Boolean(x.photo));
    if (check.ok) layer = out.data;
    else last = { c: out.data, errors: check.errors };
  }
  if (!layer) throw new Error(`The backup layout didn't pass the checks: ${last?.errors.join("; ") ?? "no layout"}`);

  // The plate: text-free art, painted around the type layer's art zones.
  await set((j) => ({ ...j, stage: "Painting the backup art" }));
  const artZones = layer.rationale.find((r) => /art/i.test(r.decision))?.choice ?? "Paper texture over the whole canvas, with the illustration in the open areas.";
  const pp = fillPrompt("plate", CONTENT.prompts.plate, {
    business_name: o.business,
    intent: x.post.intent,
    canvas: o.canvas,
    art_zones: asData(artZones),
    zones: "Not measured. Keep plain, calm paper wherever the art zones above leave room for the type, the logo and the photo.",
    kit: pick(x.chunks, ["energy", "visual-system", "art-direction"]),
    take: "1",
    take_note: "the brand's signature look",
  });
  const reservation = await reserve(deps.kv, deps.settings, deps.now(), OPENAI_WORST_USD);
  const r = await paint({ apiKey, text: `${pp.system}\n\n${pp.user}`, images: [], aspect: "1:1", timeoutMs: 240_000 });
  await settle(deps.kv, reservation, r.ok ? r.usd : r.billed ? OPENAI_WORST_USD : 0);
  if (!r.ok) throw new Error(`The image model didn't paint the backup art: ${r.error}`);
  const bytes = Buffer.from(r.base64, "base64");
  await deps.kv.putBytes(posterPlateKey(t.sessionId, t.postId), bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, { mediaType: r.mediaType });
  await set((j) => ({
    ...j,
    status: "b_ready",
    stage: "Done",
    b: { html: fillEchoes(layer!.html, x.slots).slice(0, 30000), css: layer!.css.slice(0, 30000), usesPhoto: Boolean(x.photo) && /data-slot=["']?photo/.test(layer!.html), rationale: layer!.rationale.slice(0, 12), plateMediaType: r.mediaType },
  }));
}

/**
 * Repairs only the masked areas of a painting with Nano Banana 3, then sets the repaired areas back
 * into the original pixels, so nothing outside the mask can change even by a shade (the model may
 * nudge a few pixels outside it while blending). Any surprise (a painting that isn't a plain PNG, an
 * answer of another size) is a failed take, and the whole repaint runs instead.
 */
async function repairInPlace(repair: Repair, painting: string, rects: MaskRect[], values: { business_name: string; copy: string; problems: string }): Promise<SketchResult> {
  const edit = repair.maskEdit ?? maskEdit;
  const px = decodePng(Buffer.from(painting, "base64"));
  if (!px || !repair.geminiKey) return { ok: false, model: null, error: "The painting couldn't be read for a masked repair.", billed: false };
  const { w, h } = px;
  const mask = new Uint8Array(w * h);
  for (const r of rects) for (let y = r.y; y < Math.min(h, r.y + r.h); y++) mask.fill(255, y * w + r.x, y * w + Math.min(w, r.x + r.w));
  const filled = fillPrompt("mask-repair", CONTENT.prompts["mask-repair"], values);
  // Base and mask both go as lossless, opaque PNGs (the API refuses a transparent base).
  const r = await edit({ apiKey: repair.geminiKey, base: encodePng(w, h, px.rgb, 3).toString("base64"), mask: encodePng(w, h, mask, 1).toString("base64"), text: `${filled.system}\n\n${filled.user}` });
  if (!r.ok) return r;
  const out = r.mediaType === "image/png" ? decodePng(Buffer.from(r.base64, "base64")) : null;
  if (!out || out.w !== w || out.h !== h) return { ok: false, model: r.model, error: `${r.model} answered ${out ? `${out.w}x${out.h}` : "an unreadable image"}, not ${w}x${h}`, billed: true };
  const merged = px.rgb.slice();
  for (let i = 0; i < w * h; i++) if (mask[i]) merged.set(out.rgb.subarray(i * 3, i * 3 + 3), i * 3);
  return { ...r, mediaType: "image/png", base64: encodePng(w, h, merged, 3).toString("base64") };
}

/**
 * The print copy of a finished 11x17 poster (Dec 14): Nano Banana 3's upscale task takes the 1024x1536
 * painting to 4K (about 2730x4096, roughly 240 dpi at 17 inches once trimmed), as a JPEG so it
 * stays a few MB. Upscaling repaints nothing, so the checked painting is still what's printed; the
 * browser sets the logo on it the same way. A failure leaves the screen-size poster as it is.
 */
async function makePrint(deps: Deps, t: PosterTrigger, repair: Repair) {
  const job = await loadPosterJob(deps.kv, t.sessionId, t.postId);
  if (job?.status !== "done" || job.print?.status !== "working" || !job.result || !repair.geminiKey) return;
  const attempt = job.result.attempt;
  // Kept by the painting it was made from; shown only while that version is the one shown.
  const setPrint = (print: NonNullable<PosterJob["print"]>) =>
    updatePosterJob(deps.kv, t.sessionId, t.postId, (j) => ({ ...j, ...(j.result?.attempt === attempt ? { print } : {}), ...(j.versions?.length ? { prints: { ...j.prints, [String(attempt)]: print } } : {}) }));
  try {
    const bytes = await deps.kv.getBytes(posterImageKey(t.sessionId, t.postId, attempt));
    if (!bytes) throw new Error("The finished poster wasn't found.");
    const reservation = await reserve(deps.kv, deps.settings, deps.now(), NB3_PRINT_WORST_USD);
    const r = await (repair.upscale ?? upscale)({ apiKey: repair.geminiKey, image: Buffer.from(bytes).toString("base64"), mediaType: job.result.mediaType });
    await settle(deps.kv, reservation, r.ok ? r.usd : r.billed ? NB3_PRINT_WORST_USD : 0);
    if (!r.ok) throw new Error(r.error);
    const out = Buffer.from(r.base64, "base64");
    const parts = Math.ceil(out.byteLength / PRINT_PART_BYTES);
    for (let i = 0; i < parts; i++) {
      const slice = out.subarray(i * PRINT_PART_BYTES, (i + 1) * PRINT_PART_BYTES);
      await deps.kv.putBytes(posterPrintKey(t.sessionId, t.postId, i, attempt), slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer, { part: i });
    }
    await setPrint({ status: "ready", attempt, mediaType: r.mediaType, parts, seconds: r.seconds });
  } catch (err) {
    console.error("Print copy failed:", err instanceof Error ? err.message : String(err));
    await setPrint({ status: "failed", attempt }).catch(() => {});
  }
}

/** Width over height of a PNG or JPEG, or null when it can't be read cheaply. */
function aspectOf(base64: string): number | null {
  const b = Buffer.from(base64, "base64");
  const png = pngSize(b);
  if (png) return png.w / png.h;
  // JPEG: walk the markers to the first start-of-frame.
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return b.readUInt16BE(i + 7) / Math.max(1, b.readUInt16BE(i + 5));
    i += 2 + len;
  }
  return null;
}

/**
 * The owner's change to a finished poster (see editPoster in server/poster.ts). Claims the edit,
 * asks Nano Banana 3 for it (continuing the last edit's interaction when the poster shown is the one
 * it made), checks the answer like any painting, and keeps it only if it passes. Never throws.
 */
async function runPosterEdit(deps: Deps, t: PosterTrigger, repair: Repair): Promise<void> {
  const job = await loadPosterJob(deps.kv, t.sessionId, t.postId);
  if (!job || job.token !== t.token) return; // not a job we started
  let claimed = false;
  await updatePosterJob(deps.kv, t.sessionId, t.postId, (j) => {
    if (j.edit?.status !== "working" || j.edit.ran) return j;
    claimed = true;
    return { ...j, edit: { ...j.edit, ran: true } };
  });
  if (!claimed) return;
  const set = (change: (j: PosterJob) => PosterJob) => updatePosterJob(deps.kv, t.sessionId, t.postId, change);
  const ask = job.edit?.ask ?? "";
  // A check the edit didn't pass counts as a change used (it was painted); our own failure gives it back.
  const failed = (note: string, giveBack: boolean) =>
    set((j) => ({ ...j, edit: { status: "failed", ask, ran: true, note: note.slice(0, 300) }, ...(giveBack ? { editsUsed: Math.max(0, (j.editsUsed ?? 1) - 1) } : {}) })).catch(() => {});
  try {
    if (!repair.geminiKey) throw new Error("GEMINI_API_KEY isn't set.");
    const cur = (await loadPosterJob(deps.kv, t.sessionId, t.postId))!;
    const from = cur.result;
    if (cur.status !== "done" || !from) throw new Error("The poster isn't finished.");
    const x = await inputs(deps, t);
    const format: OutputFormat = cur.format ?? (x.aspect === "1:1" ? "square" : "poster");
    const bytes = await deps.kv.getBytes(posterImageKey(t.sessionId, t.postId, from.attempt));
    if (!bytes) throw new Error("The poster wasn't found.");
    const base64 = Buffer.from(bytes).toString("base64");
    const business = x.kit.id === "session" ? asData(x.kit.businessName) : x.kit.businessName;
    const copy = copyOf(x.slots);
    const copyList = TEXT_SLOTS.flatMap((s) => (x.slots[s] ? [x.slots[s]!] : []));
    const spot = logoSpotWords(keptWidth(format));
    const filled = fillPrompt("poster-edit", CONTENT.prompts["poster-edit"], { business_name: business, logo_spot: spot, copy, ask: asData(ask) });
    const text = `${filled.system}\n\n${filled.user}`;
    const edit = repair.editImage ?? editImage;
    // Continue the last edit's conversation only when the poster shown is the one it made.
    const previousId = cur.chain?.attempt === from.attempt ? cur.chain.interactionId : undefined;
    const reservation = await reserve(deps.kv, deps.settings, deps.now(), NB3_EDIT_WORST_USD);
    let r = await edit({ apiKey: repair.geminiKey, image: { base64, mediaType: from.mediaType }, text, previousId });
    // Google keeps an interaction for a while, not forever: an expired one is refused, so send the poster instead.
    if (!r.ok && previousId && !r.billed) r = await edit({ apiKey: repair.geminiKey, image: { base64, mediaType: from.mediaType }, text });
    await settle(deps.kv, reservation, r.ok ? r.usd : r.billed ? NB3_EDIT_WORST_USD : 0);
    if (!r.ok) throw new Error(r.error);
    const before = aspectOf(base64);
    const after = aspectOf(r.base64);
    if (before && after && Math.abs(after / before - 1) > 0.02) {
      await failed("The change came back a different shape, so your poster is as it was.", false);
      return;
    }
    const n = Math.max(0, ...cur.attempts.map((a) => a.n), ...(cur.versions ?? []).map((v) => v.attempt)) + 1;
    const out = Buffer.from(r.base64, "base64");
    await deps.kv.putBytes(posterImageKey(t.sessionId, t.postId, n), out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer, { attempt: n, mediaType: r.mediaType });
    const { verdict } = await checkPainting(deps, x, { copy, copyList, spot }, r);
    const problems = verdict.problems.slice(0, 12).map((p) => p.slice(0, 300));
    const attempt: PosterAttempt = { n, quality: "high", pass: verdict.pass, problems, edit: ask.slice(0, 300), model: r.model, seconds: r.seconds };
    if (!verdict.pass) {
      await set((j) => ({ ...j, attempts: [...j.attempts, attempt] }));
      await failed(`That change didn't pass the checks (${problems[0] ?? "a check failed"}), so your poster is as it was.`, false);
      return;
    }
    const interactionId = (r as { interactionId?: string }).interactionId;
    const printing = format === "poster";
    await set((j) => {
      const { print: _shown, ...rest } = j;
      return {
        ...rest,
        attempts: [...j.attempts, attempt],
        versions: [...(j.versions ?? []), { attempt: n, mediaType: r.mediaType, ask: ask.slice(0, 300) }],
        result: { attempt: n, mediaType: r.mediaType },
        edit: { status: "done", ask, ran: true },
        ...(printing ? { print: { status: "working" as const, attempt: n } } : {}),
        ...(interactionId ? { chain: { interactionId, attempt: n } } : {}),
      };
    });
    if (printing) await makePrint(deps, t, repair);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Poster edit failed:", message);
    await failed("The change didn't go through, so your poster is as it was. Nothing was used up.", true);
  }
}
