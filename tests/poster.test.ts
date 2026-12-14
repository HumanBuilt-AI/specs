// Posters painted whole by an image model: the code check that decides whether the owner sees one.
// Every model reply here is fake, so these cost nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgePoster, logoRect, LOGO_SPOT, maskPlan, repaintNote, words, PosterReadSchema, type PosterRead } from "../core/poster.ts";
import { imageOf, maskEdit, upscale } from "../core/nb3.ts";
import { decodePng, encodePng, pngSize } from "../server/png.ts";
import { knockoutPixels } from "../core/picks.ts";
import { logoSizeCall } from "../core/intake.ts";
import { sizePercent } from "../core/catalog.ts";
import { paintOpenAI } from "../core/image-openai.ts";
import { loadPrompt } from "../spike/lib/prompts.ts";

const COPY = [
  "Holiday Listening Party",
  "A night of music discovery, good drinks & great company.",
  "12/20/26 · 4:20PM – 10PM",
  "Alcoholic cocktails · Mocktails · Small food offerings",
];

const clean: PosterRead = {
  photo_text: [],
  logo_spot_clear: true,
  regions: [],
  text: ["HOLIDAY", "LISTENING PARTY", "A night of music discovery, good drinks & great company.", "12/20/26 · 4:20PM - 10PM", "Alcoholic cocktails · Mocktails · Small food offerings"],
  logo_text: ["Good Company", "Records & CDs · Minneapolis"],
  logo: "same",
  logo_count: 1,
  logo_notes: "Matches.",
  photo: "same",
  photo_notes: "Taped print of the lounge photo, cropped.",
  hard_to_read: [],
};

test("a poster with every word, one real logo and the owner's photo passes", () => {
  const v = judgePoster(clean, COPY, { photoGiven: true });
  assert.equal(v.pass, true, v.problems.join("; "));
  assert.deepEqual(v.problems, []);
});

test("the logo's own small print never fails a poster (run 3's false fail)", () => {
  const v = judgePoster({ ...clean, hard_to_read: ["RECORDS & CDS · MINNEAPOLIS"] }, COPY, { photoGiven: true });
  assert.equal(v.pass, true, v.problems.join("; "));
  // Even when the reader forgets to list it as logo text, a line sharing no real word with the copy is not ours.
  const v2 = judgePoster({ ...clean, logo_text: ["Good Company"], hard_to_read: ["RECORDS & CDS · MINNEAPOLIS"] }, COPY, { photoGiven: true });
  assert.equal(v2.pass, true, v2.problems.join("; "));
});

test("hard-to-read copy from the brief still fails", () => {
  const v = judgePoster({ ...clean, hard_to_read: ["Small food offerings"] }, COPY, { photoGiven: true });
  assert.equal(v.pass, false);
  assert.deepEqual(v.hardToRead, ["Small food offerings"]);
});

test("invented and missing words fail, and the repaint is told which", () => {
  const v = judgePoster({ ...clean, text: [...clean.text.slice(0, 3), "Free entry", "Alcoholic cocktails · Mocktails"] }, COPY, { photoGiven: true });
  assert.equal(v.pass, false);
  assert.ok(v.invented.includes("free") && v.invented.includes("entry"));
  assert.ok(v.missing.includes("12/20/26") && v.missing.includes("offerings"));
  const note = repaintNote(v);
  assert.match(note, /"free" is painted but isn't in the copy/);
  assert.match(note, /"offerings" from the copy is missing/);
});

test("a redrawn or repeated logo fails", () => {
  assert.equal(judgePoster({ ...clean, logo: "redrawn", logo_notes: "Letters respaced." }, COPY, { photoGiven: true }).pass, false);
  const twice = judgePoster({ ...clean, logo_count: 2 }, COPY, { photoGiven: true });
  assert.equal(twice.pass, false);
  assert.match(twice.problems.join(), /appears 2 times/);
});

test("a repainted photo fails, so no invented people or shop pass as the owner's", () => {
  const v = judgePoster({ ...clean, photo: "changed", photo_notes: "Faces and the wall sign are repainted." }, COPY, { photoGiven: true });
  assert.equal(v.pass, false);
  assert.match(v.problems.join(), /photo is repainted or changed/);
  // With no owner photo given there is nothing to keep.
  assert.equal(judgePoster({ ...clean, photo: "none_given" }, COPY, { photoGiven: false }).pass, true);
  assert.equal(judgePoster({ ...clean, photo: "missing" }, COPY, { photoGiven: true }).pass, false);
});

test("words() treats dashes and punctuation alike", () => {
  assert.deepEqual(words("4:20PM – 10PM"), words("4:20pm - 10pm"));
  assert.deepEqual(words("company."), ["company"]);
});

test("the read-back prompt fills with and without a photo, and the schema takes a model reply", () => {
  const withPhoto = loadPrompt("read-back", { copy: COPY.join("\n"), photo_line: "The owner's photo is the third.", logo_line: "The logo spot is the top-left corner." });
  assert.match(withPhoto.user, /photo is the third/);
  assert.match(withPhoto.system, /logo_text/);
  assert.equal(PosterReadSchema.safeParse(clean).success, true);
  assert.equal(PosterReadSchema.safeParse({ ...clean, photo: "maybe" }).success, false);
});

test("the OpenAI painter moves to the next model on a 404 and never sends the key elsewhere", async () => {
  const seen: { url: string; auth: string; model: string }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    const model = String((init.body as FormData).get("model"));
    seen.push({ url, auth: String((init.headers as Record<string, string>).authorization), model });
    if (seen.length === 1) return new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 });
    return new Response(JSON.stringify({ data: [{ b64_json: Buffer.from("png").toString("base64") }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await paintOpenAI({ apiKey: "test-key", text: "Paint.", images: [{ mediaType: "image/png", base64: Buffer.from("x").toString("base64") }], aspect: "1:1", fetchImpl: fake });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0]!.model, seen[1]!.model);
  for (const s of seen) {
    assert.equal(s.url, "https://api.openai.com/v1/images/edits");
    assert.equal(s.auth, "Bearer test-key");
  }
});

test("words already in the owner's photo, like the shop's own sign, aren't invented copy", () => {
  const v = judgePoster({ ...clean, photo_text: ["good company RECORDS & CDs"], text: [...clean.text, "good company RECORDS & CDs"] }, COPY, { photoGiven: true });
  assert.equal(v.pass, true, v.problems.join("; "));
});

test("with the logo set by code, a painted logo or a cluttered logo spot fails, and an empty spot passes", () => {
  const empty = { ...clean, logo: "missing" as const, logo_count: 0, logo_text: [] };
  assert.equal(judgePoster(empty, COPY, { photoGiven: true, logoByCode: true }).pass, true);
  // Nov 27 speed run 2: the painter misspelled the logo's small line and painted it twice.
  const painted = judgePoster({ ...clean, logo: "redrawn", logo_count: 2 }, COPY, { photoGiven: true, logoByCode: true });
  assert.equal(painted.pass, false);
  assert.match(painted.problems.join(), /a logo is painted/);
  assert.doesNotMatch(painted.problems.join(), /appears 2 times/);
  // The brand's mark on its own product box in the scene is fine (Scott, Nov 27, ODDIO): the reader
  // lists its words as logo text and doesn't count it, so nothing fails.
  const onBox = judgePoster({ ...empty, logo: "same", logo_count: 0, logo_text: ["ODDIO"], text: [...clean.text, "ODDIO"] }, COPY, { photoGiven: true, logoByCode: true });
  assert.equal(onBox.pass, true, onBox.problems.join("; "));
  const cluttered = judgePoster({ ...empty, logo_spot_clear: false }, COPY, { photoGiven: true, logoByCode: true });
  assert.match(cluttered.problems.join(), /logo spot isn't plain paper/);
});

test("the logo fits inside its spot, keeping its shape", () => {
  const wide = logoRect(1024, 1536, 800, 200);
  assert.deepEqual([wide.x, wide.y], [61, 77]);
  assert.ok(wide.w <= 1024 * LOGO_SPOT.w + 1 && wide.h <= 1536 * LOGO_SPOT.h + 1);
  assert.ok(Math.abs(wide.w / wide.h - 4) < 0.05);
  const tall = logoRect(1080, 1080, 300, 600);
  assert.ok(tall.h <= 1080 * LOGO_SPOT.h + 1 && Math.abs(tall.w / tall.h - 0.5) < 0.05);
});

test("the owner's logo size scales the logo, capped inside the clear area", () => {
  const base = logoRect(1024, 1536, 800, 400);
  const big = logoRect(1024, 1536, 800, 400, 1.5);
  assert.ok(big.w > base.w * 1.3, `${big.w} vs ${base.w}`);
  // Nov 27 ODDIO poster: a big logo ran past the clear area onto the headline. It now stops a gap short of its edges.
  for (const [lw, lh] of [[800, 400], [300, 600], [900, 100]] as const) {
    const huge = logoRect(1024, 1536, lw, lh, 3);
    assert.ok(huge.x + huge.w <= 1024 * (LOGO_SPOT.clear.w - 0.02), `right edge: ${huge.x + huge.w}`);
    assert.ok(huge.y + huge.h <= 1536 * (LOGO_SPOT.clear.h - 0.02), `bottom edge: ${huge.y + huge.h}`);
  }
});

test("a plum logo is left as is on a cream patch and knocked out on plum (Nov 27 live poster)", () => {
  // A few plum pixels and transparent ones, like a logo PNG with a cut-out background.
  const plum = [0x36, 0x1e, 0x39, 255];
  const clear = [0, 0, 0, 0];
  const px = () => [...Array(40).fill(plum).flat(), ...Array(20).fill(clear).flat()];
  const onCream = px();
  assert.equal(knockoutPixels(onCream, "#F5EEE3", "#F5EEE3"), false, "plum reads on cream, so it stays plum");
  const onPlum = px();
  assert.equal(knockoutPixels(onPlum, "#361E39", "#F5EEE3"), true);
  assert.deepEqual(onPlum.slice(0, 3), [0xf5, 0xee, 0xe3]);
});

test("saying the logo is hard to see or too small offers the logo size slider", () => {
  assert.ok(logoSizeCall("the logo is way too small"));
  assert.ok(Math.abs(sizePercent((logoSizeCall("the logo is too small", 1)!.props as { value: number }).value) - 125) <= 2, "too small starts the slider bigger");
  assert.ok(logoSizeCall("I can barely see the logo, it's hard to see"));
  assert.ok(logoSizeCall("make the logo 150%"));
  assert.equal(logoSizeCall("change the headline font"), null);
});

// Masked repairs (Dec 14, Nano Banana 3): repaint only the area a check failed in.
const SIZE = { w: 1000, h: 1500 };

test("a misspelt word is pinned to its line's box, padded", () => {
  const read: PosterRead = { ...clean, text: ["HOLIDAY", "LISTENING PRTY", ...clean.text.slice(2)], regions: [{ text: "LISTENING PRTY", x: 10, y: 30, w: 50, h: 8 }] };
  const v = judgePoster(read, COPY, { photoGiven: true });
  assert.equal(v.pass, false);
  const rects = maskPlan(v, read, SIZE, { logoByCode: false });
  assert.deepEqual(rects, [{ x: 70, y: 405, w: 560, h: 210 }]);
});

test("the logo spot that isn't clear masks the spot's clear area, inside the kept width", () => {
  const read: PosterRead = { ...clean, logo_count: 0, logo_spot_clear: false };
  const v = judgePoster(read, COPY, { photoGiven: true, logoByCode: true });
  const rects = maskPlan(v, read, SIZE, { logoByCode: true, keep: 0.84 })!;
  assert.equal(rects.length, 1);
  assert.equal(rects[0]!.x, Math.round((0.08 - 0.03) * 1000));
  assert.equal(rects[0]!.y, 0);
  assert.equal(rects[0]!.w, Math.round((0.08 + LOGO_SPOT.clear.w * 0.84 + 0.03) * 1000) - 50);
});

test("problems that can't be pinned to an area mean a whole repaint", () => {
  const changed: PosterRead = { ...clean, photo: "changed", photo_notes: "new people" };
  assert.equal(maskPlan(judgePoster(changed, COPY, { photoGiven: true }), changed, SIZE, { logoByCode: false }), null, "a changed photo");
  const dropped: PosterRead = { ...clean, text: clean.text.slice(1) };
  assert.equal(maskPlan(judgePoster(dropped, COPY, { photoGiven: true }), dropped, SIZE, { logoByCode: false }), null, "a word missing with nothing misspelt");
  const noBox: PosterRead = { ...clean, text: [...clean.text, "Free entry"] };
  assert.equal(maskPlan(judgePoster(noBox, COPY, { photoGiven: true }), noBox, SIZE, { logoByCode: false }), null, "no box for the invented line");
  const huge: PosterRead = { ...noBox, regions: [{ text: "Free entry", x: 0, y: 0, w: 90, h: 70 }] };
  assert.equal(maskPlan(judgePoster(huge, COPY, { photoGiven: true }), huge, SIZE, { logoByCode: false }), null, "most of the poster is a repaint anyway");
  assert.equal(maskPlan(judgePoster(clean, COPY, { photoGiven: true }), clean, SIZE, { logoByCode: false }), null, "a pass needs no repair");
});

test("PNGs round-trip through the encoder and decoder, size from the header", () => {
  const rgb = new Uint8Array(5 * 4 * 3).map((_, i) => (i * 37) % 256);
  const png = encodePng(5, 4, rgb, 3);
  assert.deepEqual(pngSize(png), { w: 5, h: 4 });
  assert.deepEqual([...decodePng(png)!.rgb], [...rgb]);
  const gray = decodePng(encodePng(3, 2, new Uint8Array([0, 50, 100, 150, 200, 255]), 1))!;
  assert.deepEqual([...gray.rgb.subarray(0, 6)], [0, 0, 0, 50, 50, 50]);
  assert.equal(decodePng(Buffer.from("not a png")), null);
});

test("the Nano Banana 3 mask edit sends a labeled base and mask, and finds the image in the answer", async () => {
  let sent: { url: string; headers: Record<string, string>; body: { model: string; input: { type: string; annotations?: { reference_type: string }[] }[] } } | null = null;
  const fake = (async (url: string, init: RequestInit) => {
    sent = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
    return new Response(JSON.stringify({ steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text: "Done." }, { type: "image", mime_type: "image/png", data: "QUJD" }] }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await maskEdit({ apiKey: "gemini-test-key", base: "QkFTRQ==", mask: "TUFTSw==", text: "Fix it.", fetchImpl: fake });
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.base64, "QUJD");
  assert.equal(sent!.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
  assert.equal(sent!.headers["x-goog-api-key"], "gemini-test-key");
  assert.equal(sent!.body.model, "gemini-nano-banana-3");
  assert.deepEqual(sent!.body.input.map((i) => i.annotations?.[0]?.reference_type ?? i.type), ["base_image", "mask", "text"]);
  assert.deepEqual(imageOf({ output_image: { type: "image", data: "eHl6" } }), { mediaType: "image/png", base64: "eHl6" });
  assert.equal(imageOf({ steps: [] }), null);
  const refused = await maskEdit({ apiKey: "k", base: "", mask: "", text: "", fetchImpl: (async () => new Response(JSON.stringify({ error: { message: "bad mask" } }), { status: 400 })) as unknown as typeof fetch });
  assert.deepEqual(refused.ok ? null : [refused.error, refused.billed], ["gemini-nano-banana-3: 400 bad mask", false]);
});

test("the print upscale sends the image alone with the upscale task, and asks for a 4K JPEG", async () => {
  let body: { input: { type: string }[]; generation_config: { image_config: { task: string } }; response_format: { mime_type: string; image_size: string } } | null = null;
  const fake = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ output_image: { type: "image", mime_type: "image/jpeg", data: "QUJD" } }), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await upscale({ apiKey: "k", image: "QkFTRQ==", mediaType: "image/png", fetchImpl: fake });
  assert.deepEqual(r.ok ? [r.mediaType, r.base64, r.usd] : null, ["image/jpeg", "QUJD", 0.113]);
  assert.deepEqual(body!.input.map((i) => i.type), ["image"], "text is refused with the upscale task");
  assert.equal(body!.generation_config.image_config.task, "upscale");
  assert.deepEqual([body!.response_format.mime_type, body!.response_format.image_size], ["image/jpeg", "4K"]);
});
