// One place for the model, length cap and effort of every pipeline step.
// Change a step's model here and nowhere else.
export const STEPS = {
  // Plan and write run back to back before a poster's painter can start (~35 s on Scott's Dec 6
  // run). Plan only picks a layout, a photo and an angle, so it runs at low effort; write at medium.
  plan: { model: "claude-sonnet-5-5", max_tokens: 12000, effort: "low" },
  write: { model: "claude-sonnet-5-5", max_tokens: 12000, effort: "medium" },
  // Compose (phase 6): designs each post's layout from the kit's layout-system chunk. Code checks
  // the result (core/compose.ts); the six templates are the fallback.
  compose: { model: "claude-sonnet-5-5", max_tokens: 10000, effort: "medium" },
  // Bolder posts spike (Nov 6): an art director proposes three directions, a designer builds each
  // with a larger CSS toolkit, and a creative director picks the strongest from the renders.
  directions: { model: "claude-sonnet-5-5", max_tokens: 6000, effort: "medium" },
  compose_bold: { model: "claude-sonnet-5-5", max_tokens: 20000, effort: "high" },
  compose_print: { model: "claude-sonnet-5-5", max_tokens: 32000, effort: "high" }, // poster spike: print layouts with art zones run longer than posts
  art_critique: { model: "claude-sonnet-5-5", max_tokens: 6000, effort: "medium" },
  // Poster spike (Nov 27): reads every word an image model painted, to check it against the copy.
  read_back: { model: "claude-sonnet-5-5", max_tokens: 3000, effort: "low" },
  critique: { model: "claude-haiku-5-5", max_tokens: 8000, effort: "medium" }, // upgrade if it misses issues
  // Extraction (phase 4). Each call has to finish inside the deployed function's ~26 s Claude
  // timeout, so reading runs at low effort and assembling drafts one chunk per call.
  read: { model: "claude-sonnet-5-5", max_tokens: 6000, effort: "low" },
  assemble: { model: "claude-sonnet-5-5", max_tokens: 6000, effort: "medium" },
  // Intake (phase 5): one short turn per question, choosing a gap and one catalog component.
  intake: { model: "claude-haiku-5-5", max_tokens: 3000, effort: "low" },
} as const;

export type StepName = keyof typeof STEPS;

// Image-model spike (Nov 6, spike/sketch.ts only; the app doesn't call an image model). Google's
// Gemini image models via the Gemini API, key GEMINI_API_KEY in .env. The first model that the
// account can use wins; the rest are fallbacks in case a name has moved. Prices are USD per 1K
// image from Google's pricing page (checked Nov 6, 2026); check again before relying on them.
export const SKETCH = {
  models: ["gemini-3-pro-image", "gemini-3-pro-image-preview", "gemini-nano-banana-2.1"],
  imageSize: "1K",
  usdPerImage: { "gemini-3-pro-image": 0.134, "gemini-3-pro-image-preview": 0.134, "gemini-nano-banana-2.1": 0.067 } as Record<string, number>,
  takes: 3,
} as const;

// OpenAI's image models (Nov 27 poster spike only), key OPENAI_API_KEY in .env. The newest names
// weren't certain when this was written (Nov 27, 2026: OpenAI's docs list a 2.5 and a 2.6
// family), so the first name the account can use wins. Prices are GPT Image 1.5's high-quality
// square rate from OpenAI's model page; the newer models' prices weren't listed. Check before relying on them.
export const IMAGE_OPENAI = {
  models: ["gpt-image-2.6", "gpt-image-2.5-sunburst", "gpt-image-2.5", "gpt-image-1.5", "gpt-image-1"],
  quality: "high",
  usdPerImage: { "gpt-image-2.6": 0.2, "gpt-image-2.5-sunburst": 0.2, "gpt-image-2.5": 0.2, "gpt-image-1.5": 0.133, "gpt-image-1": 0.167 } as Record<string, number>,
} as const;

// Nano Banana 3 (Google, launched Dec 8, 2026) through the Gemini API's Interactions endpoint, key
// GEMINI_API_KEY. Two jobs (core/nb3.ts): a masked repair of a poster that failed a check, which
// repaints only the failed area, and the 11x17 poster's print copy (upscale to 4K). Paid tier only; prices per output image from the
// launch pricing (Dec 2026: 1K $0.0336, 2K $0.0504, 4K $0.113, 8K $0.3402). Check before relying on them.
export const NB3 = {
  model: "gemini-nano-banana-3",
  usdPerImage: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113, "8K": 0.3402 } as Record<string, number>,
  /** The size a masked repair asks for: the paintings are 1024 px wide, and mask edits top out at 2K. */
  repairSize: "1K",
  /** The 11x17 poster's print copy: 4K on the long side is about 240 dpi at 17 inches once trimmed. */
  printSize: "4K",
  /** An owner's change to a finished poster ("make the headline bigger"): 2K keeps it sharp; the paintings are 1024 px wide. */
  editSize: "2K",
} as const;

// USD per million tokens, for the cost line on the review page. Check current pricing before relying on it.
export const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
};

// Server-side refusal fallback: if a Sonnet or Opus step is declined, the API retries on a
// fallback model inside the same call. Haiku has no server-side fallback.
export const FALLBACK_MODELS = new Set(["claude-sonnet-5-5", "claude-opus-5-5"]);
