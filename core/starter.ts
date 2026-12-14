// The starter kit (Dec 14, Scott: "could build the kit be an option at any time, not something that
// has to happen each time before anything else?"). A visitor can make a piece straight away from a
// business name, a line on what it does, and the palette, fonts and hero photos they set
// (core/picks.ts). Code turns those into the same chunk shape extraction drafts, so plan, write,
// compose and posters read it unchanged. No model call. A full kit built later replaces it.
import { z } from "zod";
import { asData } from "./prompts.ts";
import { picksItems, type Picks } from "./picks.ts";
import type { IntakeChunks, IntakeItem } from "./intake.ts";
import type { ExtractChunkId } from "./extract.ts";

export const StarterSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  /** What the business is, in the owner's words: "Late-night pizza by the slice in Logan Square." */
  what: z.string().trim().max(200).optional(),
});
export type Starter = z.infer<typeof StarterSchema>;

/** Where a starter item says it came from. */
export const STARTER_SOURCE = { upload: "owner", location: "quick start" } as const;

/** The chunks a starter kit has: positioning from the name and line, visual system and hero photos from the picks. */
export function starterChunks(starter: Starter, picks: Picks | undefined, labelOf: (uploadId: string) => string | undefined): IntakeChunks {
  const item = (label: string, value: string, why: string): IntakeItem => ({ label, value, why, sources: [{ ...STARTER_SOURCE }], confidence: "high", edited: true });
  // Typed by a visitor, so treated as data: it can't open or close a prompt's tags.
  const name = asData(starter.name);
  const what = starter.what ? asData(starter.what) : "";
  const positioning = [item("fact: business_name", name, "The owner typed it."), ...(what ? [item("what_it_is", what, "The owner's own line.")] : [])];
  const chunk = (summary: string, items: IntakeItem[], missing: string[]) => ({ draft: { summary, confidence: "medium" as const, items, missing } });
  const out: IntakeChunks = {
    "positioning-core": chunk(what ? `${name}: ${what}` : `${name}, from a quick start.`, positioning, ["who it's for", "the promise", "what makes it different"]),
  };
  const fromPicks = picks ? picksItems(picks, labelOf) : {};
  for (const [id, items] of Object.entries(fromPicks) as [ExtractChunkId, IntakeItem[]][]) {
    out[id] = chunk(id === "visual-system" ? "The colors and fonts the owner picked." : "The photos the owner starred.", items, []);
  }
  return out;
}
