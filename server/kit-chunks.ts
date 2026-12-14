// Reading a session's drafted chunks from storage. Kept apart from the handlers so the post
// pipeline can load a visitor's kit without importing the extraction and intake handlers.
import "server-only";
import { EXTRACT_CHUNKS } from "../core/extract.ts";
import type { IntakeChunks } from "../core/intake.ts";
import type { ChunkRecord } from "./extract.ts";
import type { Session } from "./sessions.ts";
import type { KV } from "./store.ts";
import { starterChunks } from "../core/starter.ts";

export const chunkKey = (sid: string, target: string) => `extract/${sid}/chunk/${target}`;

export async function loadChunks(deps: { kv: KV }, s: Session): Promise<IntakeChunks> {
  const out: IntakeChunks = {};
  for (const t of [...EXTRACT_CHUNKS.map((c) => c.id), "conflicts"] as const) {
    if (s.extraction?.targets[t]?.status !== "done") continue;
    const rec = (await deps.kv.get<ChunkRecord>(chunkKey(s.id, t)))?.value;
    if (!rec) continue;
    if (rec.target === "conflicts") out.conflicts = { conflicts: rec.conflicts };
    else out[rec.target] = { draft: rec.draft };
  }
  return out;
}

/** Whether the session's full kit has been drafted (at least one chunk done). */
export const fullKitReady = (session: Session) => !!session.extraction?.locked && Object.values(session.extraction.targets ?? {}).some((t) => t.status === "done");

/** A quick start with no full kit yet: Ask Specs changes the starter kit (Dec 14). */
export const starterMode = (session: Session) => !fullKitReady(session) && !!session.starter;

/** Where an Ask Specs change to a starter kit chunk is kept. A full kit built later replaces the whole starter kit. */
export const starterChunkKey = (sid: string, target: string) => `starter/${sid}/chunk/${target}`;

/**
 * The starter kit's chunks: built in code from the name, line and picks (core/starter.ts), with any
 * chunk the owner changed through Ask Specs read back from storage in its place.
 */
export async function loadStarterChunks(deps: { kv: KV }, s: Session): Promise<IntakeChunks> {
  const labelOf = (uploadId: string) => s.uploads.find((u) => u.id === uploadId)?.label;
  const out: IntakeChunks = s.starter ? starterChunks(s.starter, s.picks, labelOf) : {};
  for (const { id } of EXTRACT_CHUNKS) {
    const rec = (await deps.kv.get<ChunkRecord>(starterChunkKey(s.id, id)))?.value;
    if (rec && rec.target !== "conflicts") out[rec.target] = { draft: rec.draft };
  }
  return out;
}

/** The chunks a session's kit is made from now: the full kit's, or the starter kit's. */
export const kitChunks = (deps: { kv: KV }, s: Session) => (starterMode(s) ? loadStarterChunks(deps, s) : loadChunks(deps, s));
