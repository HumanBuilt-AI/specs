// The API's request handlers. Each one takes its dependencies as an argument so the tests can
// run every guard without Netlify, Cloudflare or Claude. Guards run cheapest first: body shape
// and size, then the kill switch and tripwire, then the session and its caps, then the spend
// reservation, and only then the call to Claude.
import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { LIMITS, POST_INTENTS, charCount } from "../core/limits.ts";
import { PlanSchema, WriteSchema } from "../core/schemas.ts";
import { StepError, worstCaseUsd, type CallExtras, type Image, type Usage } from "../core/claude.ts";
import type { StepName } from "../core/config.ts";
import { DEMO_BRAND_IDS } from "./generated/content.ts";
import { Refusal, json, readJson, clientIp, hashIp } from "./http.ts";
import type { KV } from "./store.ts";
import type { Settings } from "./settings.ts";
import { assertGenerationOpen, generationState, reserve, settle, dayKey } from "./spend.ts";
import type { VerifyTurnstile } from "./turnstile.ts";
import type { CallStep } from "./claude.ts";
import { createSession, loadSession, updateSession, claimIpSlot, type PostRecord, type UploadRecord } from "./sessions.ts";
import { planPrompt, resolvePlan, writePrompt, cleanWritten, estimateInputTokens } from "./pipeline.ts";
import { kitFor } from "./kit-source.ts";
import { checkDoc, checkFont, checkImage, checkPdf, checkUrl } from "./uploads.ts";
import { uploadLabel, type UploadKind } from "../core/extract.ts";
import { isHex } from "../core/colors.ts";
import { PicksSchema } from "../core/picks.ts";
import { StarterSchema } from "../core/starter.ts";

export type Deps = { kv: KV; settings: Settings; now: () => Date; verifyTurnstile: VerifyTurnstile; callStep: CallStep };

// ---------- body shape ----------

/** Field names that mean someone is trying to hand the server a prompt or model settings. */
const PROMPT_FIELDS = new Set([
  "prompt", "system", "messages", "message", "model", "max_tokens", "maxtokens", "temperature", "top_p", "top_k",
  "instructions", "tools", "tool_choice", "stop_sequences", "thinking", "output_config", "betas", "content", "input",
]);

const RAW_PROMPT = new Refusal(
  400,
  "raw_prompt_refused",
  "This endpoint doesn't take prompts or model settings. Send the structured fields only; the server writes every prompt.",
);

function refuseRawPrompt(fields: string[]) {
  if (fields.some((f) => PROMPT_FIELDS.has(f.toLowerCase()))) throw RAW_PROMPT;
}

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  if (typeof body === "string" || Array.isArray(body)) throw RAW_PROMPT;
  if (body && typeof body === "object") {
    refuseRawPrompt(Object.keys(body));
    const brief = (body as Record<string, unknown>).brief;
    if (brief && typeof brief === "object") refuseRawPrompt(Object.keys(brief));
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.join(".") || "body";
    if (issue.code === "unrecognized_keys") throw new Refusal(400, "unexpected_fields", `Unexpected field(s): ${issue.keys.join(", ")}.`);
    if (issue.code === "custom" && issue.message === "too_long") {
      throw new Refusal(400, "message_too_long", `"${where}" is capped at ${LIMITS.messageChars} characters.`);
    }
    throw new Refusal(400, "bad_fields", `"${where}": ${issue.message}`);
  }
  return parsed.data;
}

export const freeText = z.string().refine((s) => charCount(s) <= LIMITS.messageChars, { message: "too_long" });
export const id = z.string().min(1).max(64);

const StartSessionBody = z.strictObject({ turnstileToken: z.string().min(1).max(4096) });
const CreatePostBody = z.strictObject({
  sessionId: id,
  /** A demo brand, or "session" for the kit this session drafted from its own uploads. */
  brand: z.union([z.enum(DEMO_BRAND_IDS), z.literal("session")]),
  intent: z.enum(POST_INTENTS),
  brief: z.strictObject({ goal: freeText.refine((s) => s.trim().length > 0, { message: "Required." }), details: freeText }),
  regenerationOf: id.optional(),
});
const WritePostBody = z.strictObject({ sessionId: id, postId: id });

// ---------- one guarded Claude call ----------

/** True when the request never reached the model, so nothing was billed. */
export const notBilled = (err: unknown) =>
  (err instanceof Refusal && !BILLED.has(err)) || (err instanceof Anthropic.APIError && typeof err.status === "number");

/** Refusals raised after a call that cost money (a timeout, a declined or broken answer), so callers don't refund it. */
const BILLED = new WeakSet<Refusal>();
const billed = (r: Refusal) => (BILLED.add(r), r);

export async function guardedCall<S extends z.ZodType>(
  deps: Deps,
  step: StepName,
  prompt: { system: string; user: string; images?: Image[] } & CallExtras,
  schema: S,
  inputTokens = estimateInputTokens(prompt),
) {
  const worst = worstCaseUsd(step, inputTokens);
  const reservation = await reserve(deps.kv, deps.settings, deps.now(), worst);
  let result: { data: z.infer<S>; usage: Usage };
  try {
    result = await deps.callStep({ step, ...prompt, schema });
  } catch (err) {
    // Count what the call cost: its usage if it got a response, nothing if the API turned it
    // away, and the worst case if it timed out or the connection dropped mid-answer.
    const usd = err instanceof StepError ? err.usage.usd : notBilled(err) ? 0 : worst;
    await settle(deps.kv, reservation, usd);
    if (err instanceof StepError) {
      if (err.kind === "refusal") throw billed(new Refusal(422, "model_declined", "The model declined this request. Try rewording it."));
      if (err.kind === "paused") throw billed(new Refusal(502, "fetch_incomplete", "The website took too long to read. Paste its text into the box instead."));
      throw billed(new Refusal(502, "model_output", "The model's answer came back incomplete. Try again."));
    }
    if (err instanceof Refusal) throw err;
    if (usd === 0) throw new Refusal(502, "model_unavailable", "Claude is busy right now. Try again in a minute.");
    throw billed(new Refusal(502, "model_unavailable", "Claude didn't answer in time. Try again in a minute."));
  }
  await settle(deps.kv, reservation, result.usage.usd);
  return result;
}

// ---------- handlers ----------

export async function getStatus(deps: Deps) {
  return json({ generation: await generationState(deps.kv, deps.settings, deps.now()), limits: LIMITS });
}

export async function startSession(req: Request, deps: Deps) {
  const body = parseBody(StartSessionBody, await readJson(req, LIMITS.jsonBodyBytes));
  const now = deps.now();
  await assertGenerationOpen(deps.kv, deps.settings, now);

  const ip = clientIp(req);
  if (!(await deps.verifyTurnstile(body.turnstileToken, ip))) {
    throw new Refusal(403, "bot_check_failed", "The bot check didn't pass. Reload the page and try again.");
  }
  const ipHash = hashIp(ip, deps.settings.ipHashSalt!);
  await claimIpSlot(deps.kv, ipHash, dayKey(now));
  const session = await createSession(deps.kv, ipHash, now);
  return json(
    { sessionId: session.id, expiresAt: session.expiresAt, limits: { posts: LIMITS.postsPerSession, regenerations: LIMITS.regenerationsPerSession } },
    201,
  );
}

const UPLOAD_FIELDS = new Set(["sessionId", "kind", "file", "url", "text", "colors", "purpose"]);
// The biggest file plus room for the form's other fields.
const MAX_UPLOAD_BODY = Math.max(LIMITS.imageBytes, LIMITS.pdfBytes) + 64 * 1024;

const UPLOAD_CAPS: Record<UploadRecord["kind"], number> = {
  image: LIMITS.imageCount,
  logo: LIMITS.logoCount,
  pdf: LIMITS.pdfCount,
  url: LIMITS.urlCount,
  pasted: LIMITS.pastedCount,
  note: LIMITS.noteCount,
  doc: LIMITS.docCount,
  font: LIMITS.fontCount,
};
const UPLOAD_NAMES: Record<UploadRecord["kind"], string> = {
  image: "photos",
  logo: "logo",
  pdf: "PDF",
  url: "website address",
  pasted: "block of pasted website text",
  note: "note",
  doc: "text files",
  font: "font files",
};
const LABEL_KIND: Record<UploadRecord["kind"], UploadKind> = { image: "photo", logo: "logo", pdf: "pdf", url: "url", pasted: "pasted", note: "note", doc: "doc", font: "font" };

/** Colors sampled in the browser: a short JSON list of hex values and shares, nothing else. */
function parseColors(raw: FormDataEntryValue | null): { hex: string; share: number }[] | undefined {
  if (raw === null) return undefined;
  if (typeof raw !== "string" || raw.length > 1024) throw new Refusal(400, "bad_fields", `"colors" must be a short JSON list.`);
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new Refusal(400, "bad_fields", `"colors" must be a JSON list.`);
  }
  const ok =
    Array.isArray(list) &&
    list.length <= LIMITS.colorsPerImage &&
    list.every((c) => c && typeof c === "object" && Object.keys(c).every((k) => k === "hex" || k === "share") && isHex(c.hex) && typeof c.share === "number" && c.share >= 0 && c.share <= 1);
  if (!ok) throw new Refusal(400, "bad_fields", `"colors" takes up to ${LIMITS.colorsPerImage} entries like {"hex":"#f2e8d5","share":0.4}.`);
  return (list as { hex: string; share: number }[]).map((c) => ({ hex: c.hex.toLowerCase(), share: c.share }));
}

export async function upload(req: Request, deps: Deps) {
  if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
    throw new Refusal(415, "multipart_only", "Upload one file or URL per request as multipart/form-data.");
  }
  if (Number(req.headers.get("content-length") ?? "0") > MAX_UPLOAD_BODY) {
    throw new Refusal(413, "upload_too_large", `Uploads are capped at ${Math.round(LIMITS.imageBytes / 1024 / 1024)} MB per file.`);
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new Refusal(400, "bad_form", "The upload couldn't be read.");
  }
  const fields = [...new Set(form.keys())];
  refuseRawPrompt(fields);
  const extra = fields.filter((f) => !UPLOAD_FIELDS.has(f));
  if (extra.length) throw new Refusal(400, "unexpected_fields", `Unexpected field(s): ${extra.join(", ")}.`);
  if (fields.some((f) => form.getAll(f).length > 1)) {
    throw new Refusal(400, "one_per_request", "Send one file or one URL per request.");
  }

  const kind = form.get("kind");
  const file = form.get("file");
  const rawUrl = form.get("url");
  const text = form.get("text");
  const uploadId = crypto.randomUUID();
  let record: UploadRecord;
  let stored: ArrayBuffer | null = null;
  // Check the upload itself before touching the session, so over-cap files are refused cheaply.
  if (kind === "image" || kind === "logo" || kind === "pdf") {
    if (!(file instanceof File)) throw new Refusal(400, "bad_fields", `"file" is required for kind "${kind}".`);
    const label = uploadLabel(LABEL_KIND[kind], file.name);
    if (kind === "pdf") record = { id: uploadId, kind, label, ...(await checkPdf(file)) };
    else record = { id: uploadId, kind, label, ...(await checkImage(file)), colors: parseColors(form.get("colors")) };
    stored = await file.arrayBuffer();
  } else if (kind === "doc" || kind === "font") {
    if (!(file instanceof File)) throw new Refusal(400, "bad_fields", `"file" is required for kind "${kind}".`);
    const label = uploadLabel(LABEL_KIND[kind], file.name);
    if (kind === "font") {
      record = { id: uploadId, kind, label, ...(await checkFont(file)) };
      stored = await file.arrayBuffer();
    } else {
      const { text: docText, ...rest } = await checkDoc(file);
      const purpose = form.get("purpose");
      if (purpose !== null && purpose !== "facts" && purpose !== "voice") throw new Refusal(400, "bad_fields", `"purpose" must be "facts" or "voice".`);
      record = { id: uploadId, kind, label, ...rest, ...(purpose ? { purpose } : {}) };
      stored = new TextEncoder().encode(docText).buffer as ArrayBuffer;
    }
  } else if (kind === "url") {
    if (typeof rawUrl !== "string") throw new Refusal(400, "bad_fields", `"url" is required for kind "url".`);
    const url = checkUrl(rawUrl);
    record = { id: uploadId, kind, url, label: uploadLabel("url", null, url) };
  } else if (kind === "pasted" || kind === "note") {
    if (typeof text !== "string" || !text.trim()) throw new Refusal(400, "bad_fields", `"text" is required for kind "${kind}".`);
    const cap = kind === "note" ? LIMITS.messageChars : LIMITS.pastedChars;
    if (charCount(text) > cap) throw new Refusal(413, kind === "note" ? "message_too_long" : "pasted_too_long", `The ${UPLOAD_NAMES[kind]} is capped at ${cap} characters.`);
    record = { id: uploadId, kind, label: uploadLabel(kind, null), chars: charCount(text) };
    stored = new TextEncoder().encode(text).buffer as ArrayBuffer;
  } else {
    throw new Refusal(400, "bad_fields", `"kind" must be "image", "logo", "pdf", "doc", "font", "url", "pasted" or "note".`);
  }
  if (kind !== "doc" && form.has("purpose")) throw new Refusal(400, "unexpected_fields", `"purpose" only goes with a text file.`);
  if (kind !== "image" && kind !== "logo" && form.has("colors")) throw new Refusal(400, "unexpected_fields", `"colors" only goes with a photo or logo.`);

  const sessionId = String(form.get("sessionId") ?? "");
  const now = deps.now();
  await loadSession(deps.kv, sessionId, now);
  const session = await updateSession(deps.kv, sessionId, (s) => {
    // A logo can still be added after drafting: nothing reads it, it just signs the posts.
    if (s.extraction?.locked && record.kind !== "logo" && record.kind !== "font") throw new Refusal(409, "extraction_started", "The kit is already being built from these uploads. Start a new session to add more.");
    const have = s.uploads.filter((u) => u.kind === record.kind).length;
    const cap = UPLOAD_CAPS[record.kind];
    if (have >= cap) {
      throw new Refusal(409, "upload_cap", `A session takes ${cap} ${UPLOAD_NAMES[record.kind]} at most, and this one has ${have}.`);
    }
    // Two files with the same name would be cited the same way; number the second.
    const taken = new Set(s.uploads.map((u) => u.label));
    let label = record.label!;
    for (let i = 2; taken.has(label); i++) label = `${record.label} (${i})`;
    record = { ...record, label };
    return { ...s, uploads: [...s.uploads, record] };
  });
  if (stored) {
    await deps.kv.putBytes(`upload/${sessionId}/${uploadId}`, stored, { kind: record.kind, bytes: stored.byteLength });
  }
  const counts = Object.fromEntries(Object.keys(UPLOAD_CAPS).map((k) => [k, session.uploads.filter((u) => u.kind === k).length]));
  return json({ upload: record, counts }, 201);
}

export async function createPost(req: Request, deps: Deps) {
  const body = parseBody(CreatePostBody, await readJson(req, LIMITS.jsonBodyBytes));
  const now = deps.now();
  await assertGenerationOpen(deps.kv, deps.settings, now);
  const session0 = await loadSession(deps.kv, body.sessionId, now);
  // Before claiming a post: a session kit that isn't ready refuses here, at no cost.
  const kit = await kitFor(deps, session0, body.brand);

  // Claim a post (or the one regeneration) before calling Claude, so parallel requests can't overshoot.
  const postId = crypto.randomUUID();
  const regenerationOf = body.regenerationOf ?? null;
  const claimed = await updateSession(deps.kv, body.sessionId, (s) => {
    if (regenerationOf) {
      if (!s.posts[regenerationOf]) throw new Refusal(404, "no_post", "There's no such post in this session to regenerate.");
      if (s.regenerationsUsed >= LIMITS.regenerationsPerSession) {
        throw new Refusal(429, "regeneration_cap", `A session gets ${LIMITS.regenerationsPerSession} regeneration, and it's been used.`);
      }
    } else if (s.postsUsed >= LIMITS.postsPerSession) {
      throw new Refusal(429, "post_cap", `A session makes ${LIMITS.postsPerSession} posts, and they've all been made.`);
    }
    const post: PostRecord = { id: postId, brand: body.brand, intent: body.intent, brief: body.brief, regenerationOf, status: "planning", warnings: [] };
    return {
      ...s,
      postsUsed: s.postsUsed + (regenerationOf ? 0 : 1),
      regenerationsUsed: s.regenerationsUsed + (regenerationOf ? 1 : 0),
      posts: { ...s.posts, [postId]: post },
    };
  });

  let planned;
  try {
    planned = await guardedCall(deps, "plan", planPrompt(kit, body.intent, body.brief), PlanSchema);
  } catch (err) {
    // Give the slot back only if nothing was spent; otherwise the post counts.
    const refund = notBilled(err);
    await updateSession(deps.kv, body.sessionId, (s) => ({
      ...s,
      postsUsed: s.postsUsed - (refund && !regenerationOf ? 1 : 0),
      regenerationsUsed: s.regenerationsUsed - (refund && regenerationOf ? 1 : 0),
      posts: { ...s.posts, [postId]: { ...s.posts[postId]!, status: "failed" } },
    }));
    throw err;
  }

  const { template, photo, warnings } = resolvePlan(kit, planned.data);
  const session = await updateSession(deps.kv, body.sessionId, (s) => ({
    ...s,
    posts: { ...s.posts, [postId]: { ...s.posts[postId]!, status: "planned", plan: planned.data, photo, warnings } },
  }));
  return json(
    {
      postId,
      plan: { template: template.id, photo, angle: planned.data.angle, rationale: planned.data.rationale },
      warnings,
      ...remaining(session.postsUsed, session.regenerationsUsed),
    },
    201,
  );
}

export async function writePost(req: Request, deps: Deps) {
  const body = parseBody(WritePostBody, await readJson(req, LIMITS.jsonBodyBytes));
  const now = deps.now();
  await assertGenerationOpen(deps.kv, deps.settings, now);
  const session0 = await loadSession(deps.kv, body.sessionId, now);

  // Already written (the browser lost the answer on the way back): send it again, no second model call.
  const done = session0.posts[body.postId];
  if (done?.written) {
    const kit = await kitFor(deps, session0, done.brand);
    const { template, photo } = resolvePlan(kit, done.plan!);
    return json({ postId: done.id, template: template.id, photo, slots: done.written.slots, rationale: done.written.rationale, warnings: done.warnings });
  }

  // Each plan gets written once; claiming "writing" stops a second, parallel write.
  let post!: PostRecord;
  await updateSession(deps.kv, body.sessionId, (s) => {
    const p = s.posts[body.postId];
    if (!p) throw new Refusal(404, "no_post", "There's no such post in this session.");
    if (p.status !== "planned") throw new Refusal(409, "not_ready", `This post can't be written now (it's ${p.status}).`);
    post = { ...p, status: "writing" };
    return { ...s, posts: { ...s.posts, [p.id]: post } };
  });

  let kit;
  try {
    kit = await kitFor(deps, session0, post.brand);
  } catch (err) {
    await updateSession(deps.kv, body.sessionId, (s) => ({ ...s, posts: { ...s.posts, [post.id]: { ...s.posts[post.id]!, status: "planned" } } }));
    throw err;
  }
  const { template, photo } = resolvePlan(kit, post.plan!);
  let written;
  try {
    written = await guardedCall(deps, "write", writePrompt(kit, post.intent, post.brief, post.plan!, photo), WriteSchema);
  } catch (err) {
    const back = notBilled(err) ? "planned" : "failed";
    await updateSession(deps.kv, body.sessionId, (s) => ({ ...s, posts: { ...s.posts, [post.id]: { ...s.posts[post.id]!, status: back } } }));
    throw err;
  }

  const cleaned = cleanWritten(template, written.data);
  const warnings = [...post.warnings, ...cleaned.warnings];
  await updateSession(deps.kv, body.sessionId, (s) => ({
    ...s,
    posts: { ...s.posts, [post.id]: { ...s.posts[post.id]!, status: "written", written: cleaned.written, warnings } },
  }));
  return json({ postId: post.id, template: template.id, photo, slots: cleaned.written.slots, rationale: cleaned.written.rationale, warnings });
}

const remaining = (posts: number, regens: number) => ({
  postsLeft: LIMITS.postsPerSession - posts,
  regenerationsLeft: LIMITS.regenerationsPerSession - regens,
});

// ---------- a quick start ----------

const StarterBody = z.strictObject({ sessionId: id, starter: StarterSchema });

/**
 * Saves the business name and line a starter kit is made from (core/starter.ts). No model call, so
 * it's free. Any time: a full kit built later takes over, and the starter's name fills in if the
 * uploads never said it.
 */
export async function saveStarter(req: Request, deps: Deps) {
  const body = parseBody(StarterBody, await readJson(req, LIMITS.jsonBodyBytes));
  await loadSession(deps.kv, body.sessionId, deps.now());
  const s = await updateSession(deps.kv, body.sessionId, (s) => ({ ...s, starter: body.starter }));
  return json({ starter: s.starter });
}

// ---------- what the owner sets before reading ----------

const PicksBody = z.strictObject({ sessionId: id, picks: PicksSchema });

/**
 * Saves the hero photos, palette or fonts the owner set (each step sends its own part; later
 * parts are merged in). No model call. Only before drafting starts: after that, the chat and the
 * intake calls change the kit instead.
 */
export async function savePicks(req: Request, deps: Deps) {
  const body = parseBody(PicksBody, await readJson(req, LIMITS.jsonBodyBytes));
  await loadSession(deps.kv, body.sessionId, deps.now());
  const s = await updateSession(deps.kv, body.sessionId, (s) => {
    if (s.extraction?.locked) throw new Refusal(409, "extraction_started", "The kit is already being drafted. Change colors or fonts in the chat instead.");
    const photos = new Set(s.uploads.filter((u) => u.kind === "image").map((u) => u.id));
    if (body.picks.heroes?.some((h) => !photos.has(h))) throw new Refusal(400, "bad_fields", "A starred photo isn't one of this session's photos.");
    return { ...s, picks: { ...s.picks, ...body.picks } };
  });
  return json({ picks: s.picks });
}
