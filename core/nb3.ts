// Nano Banana 3 (gemini-nano-banana-3) through the Gemini API's Interactions endpoint (Dec 14).
// Two jobs. A masked edit, where the model may change only the white area of a black-and-white
// mask, so a poster that failed one check is repaired in place instead of repainted whole. And an
// upscale, for the 11x17 poster's print copy (image in, no text: a prompt is refused). The
// caller passes the key; nothing here reads, stores or logs it. Request shape from Google's Nano
// Banana 3 developer guide (Dec 2026): the base image and the mask are labeled by an image_metadata
// annotation, the mask must be a lossless PNG the same size as the base, and the base must be opaque.
import { NB3 } from "./config.ts";
import type { SketchResult } from "./sketch.ts";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";

/** The worst a masked repair can cost: the 2K price, in case the model answers bigger than asked. */
export const NB3_REPAIR_WORST_USD = NB3.usdPerImage["2K"]!;
/** The worst an owner's edit can cost: the 4K price, in case the model answers bigger than asked. */
export const NB3_EDIT_WORST_USD = NB3.usdPerImage["4K"]!;
/** The worst a print copy can cost: the 8K price, in case the model answers bigger than asked. */
export const NB3_PRINT_WORST_USD = NB3.usdPerImage["8K"]!;

type Block = { type?: string; data?: string; mime_type?: string; mimeType?: string; content?: Block[] };
type Answer = { id?: string; error?: { message?: string }; output_image?: Block; outputs?: Block[]; steps?: { type?: string; content?: Block[] }[] };

/** The first image in an Interactions answer, wherever this version of the API puts it. */
export function imageOf(json: Answer): { mediaType: string; base64: string } | null {
  const blocks: Block[] = [
    ...(json.output_image ? [json.output_image] : []),
    ...(json.outputs ?? []),
    ...(json.steps ?? []).filter((s) => !s.type || s.type === "model_output").flatMap((s) => s.content ?? []),
  ];
  const img = blocks.find((b) => b.type === "image" && b.data);
  return img ? { mediaType: img.mime_type ?? img.mimeType ?? "image/png", base64: img.data! } : null;
}

export async function maskEdit(opts: {
  apiKey: string;
  /** The poster, as an opaque PNG. */
  base: string;
  /** Same size as the base: white where the model may paint, black where it must not. */
  mask: string;
  text: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<SketchResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const model = NB3.model;
  const started = Date.now();
  let res: Response;
  try {
    res = await doFetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        model,
        input: [
          { type: "image", mime_type: "image/png", data: opts.base, annotations: [{ type: "image_metadata", reference_type: "base_image" }] },
          { type: "image", mime_type: "image/png", data: opts.mask, annotations: [{ type: "image_metadata", reference_type: "mask" }] },
          { type: "text", text: opts.text },
        ],
        response_modalities: ["image"],
        response_format: { type: "image", mime_type: "image/png", image_size: NB3.repairSize },
        generation_config: { thinking_level: "minimal" },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    });
  } catch (err) {
    return { ok: false, model, error: `${model}: ${err instanceof Error ? err.name : "request failed"}`, billed: true };
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const json = (await res.json().catch(() => ({}))) as Answer;
  if (!res.ok) return { ok: false, model, error: `${model}: ${res.status} ${json.error?.message ?? ""}`.trim(), billed: false };
  const img = imageOf(json);
  if (!img) return { ok: false, model, error: `${model} returned no image`, billed: true };
  return { ok: true, model, mediaType: img.mediaType, base64: img.base64, usd: NB3.usdPerImage[NB3.repairSize] ?? NB3_REPAIR_WORST_USD, seconds };
}

/** Upscales one image to NB3.printSize. Text isn't allowed with the upscale task, so only the image goes. */
export async function upscale(opts: { apiKey: string; image: string; mediaType: string; timeoutMs?: number; fetchImpl?: typeof fetch }): Promise<SketchResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const model = NB3.model;
  const started = Date.now();
  let res: Response;
  try {
    res = await doFetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        model,
        input: [{ type: "image", mime_type: opts.mediaType, data: opts.image }],
        response_modalities: ["image"],
        response_format: { type: "image", mime_type: "image/jpeg", image_size: NB3.printSize },
        generation_config: { image_config: { task: "upscale" } },
      }),
      // Google suggests five minutes for 4K and 8K.
      signal: AbortSignal.timeout(opts.timeoutMs ?? 300_000),
    });
  } catch (err) {
    return { ok: false, model, error: `${model}: ${err instanceof Error ? err.name : "request failed"}`, billed: true };
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const json = (await res.json().catch(() => ({}))) as Answer;
  if (!res.ok) return { ok: false, model, error: `${model}: ${res.status} ${json.error?.message ?? ""}`.trim(), billed: false };
  const img = imageOf(json);
  if (!img) return { ok: false, model, error: `${model} returned no image`, billed: true };
  return { ok: true, model, mediaType: img.mediaType, base64: img.base64, usd: NB3.usdPerImage[NB3.printSize] ?? NB3_PRINT_WORST_USD, seconds };
}

/** An edit's answer, plus the interaction it was made in, so a follow-up ("a bit more") can continue it. */
export type EditResult = SketchResult & { interactionId?: string };

/**
 * An owner's change to a finished poster, in their words (Dec 14). The Interactions API keeps each
 * turn on Google's side for a while, so a follow-up names the last interaction and sends only the
 * words: the model edits its own last answer. When there's no earlier turn (or it has expired, which
 * the caller sees as a 4xx and retries without it), the poster goes with the words.
 */
export async function editImage(opts: {
  apiKey: string;
  /** The poster as it stands. Sent unless `previousId` is given. */
  image: { base64: string; mediaType: string };
  text: string;
  previousId?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<EditResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const model = NB3.model;
  const started = Date.now();
  let res: Response;
  try {
    res = await doFetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        model,
        ...(opts.previousId ? { previous_interaction_id: opts.previousId } : {}),
        input: [...(opts.previousId ? [] : [{ type: "image", mime_type: opts.image.mediaType, data: opts.image.base64 }]), { type: "text", text: opts.text }],
        response_modalities: ["image"],
        response_format: { type: "image", mime_type: "image/png", image_size: NB3.editSize },
        generation_config: { thinking_level: "minimal" },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 150_000),
    });
  } catch (err) {
    return { ok: false, model, error: `${model}: ${err instanceof Error ? err.name : "request failed"}`, billed: true };
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  const json = (await res.json().catch(() => ({}))) as Answer;
  if (!res.ok) return { ok: false, model, error: `${model}: ${res.status} ${json.error?.message ?? ""}`.trim(), billed: false };
  const img = imageOf(json);
  if (!img) return { ok: false, model, error: `${model} returned no image`, billed: true };
  return { ok: true, model, mediaType: img.mediaType, base64: img.base64, usd: NB3.usdPerImage[NB3.editSize] ?? NB3_EDIT_WORST_USD, seconds, ...(json.id ? { interactionId: json.id } : {}) };
}
