// Live sessions: created after the bot check and the per-IP limit, then used to count
// posts, regenerations and uploads against the spec's per-session caps.
import "server-only";
import { LIMITS, type PostIntent } from "../core/limits.ts";
import type { Plan, Written } from "../core/schemas.ts";
import type { Picks } from "../core/picks.ts";
import type { Starter } from "../core/starter.ts";
import type { References } from "../core/references.ts";
import type { DemoBrandId } from "./generated/content.ts";
import type { Brief } from "./pipeline.ts";
import { Refusal } from "./http.ts";
import { update, type KV } from "./store.ts";

export type PostRecord = {
  id: string;
  brand: DemoBrandId | "session";
  intent: PostIntent;
  brief: Brief;
  regenerationOf: string | null;
  status: "planning" | "planned" | "writing" | "written" | "failed";
  plan?: Plan;
  photo?: string | null;
  written?: Written;
  warnings: string[];
  /** The compose step's layouts for this post: at most two calls, the second fixing the first. */
  compose?: { attempts: number; running: boolean; last?: { html: string; css: string; errors: string[] } };
  /** The same brief written with no kit, for the with/without toggle. Made once. */
  baseline?: { status: "running" | "done"; template?: string; photo?: string | null; written?: Written };
};

export type UploadRecord = {
  id: string;
  kind: "pdf" | "image" | "logo" | "url" | "pasted" | "note" | "doc" | "font";
  /** A font file's family ("Plus Jakarta Sans") and format. */
  family?: string;
  fontExt?: "ttf" | "otf" | "woff" | "woff2";
  /** What the owner says a text file is for: facts about the business, or the voice to copy. */
  purpose?: "facts" | "voice";
  /** Display name, also how extraction cites it: the cleaned file name, the site, or "note". */
  label?: string;
  bytes?: number;
  pages?: number;
  mediaType?: string;
  url?: string;
  chars?: number;
  /** Main colors sampled from a photo or logo in the browser, largest share first. */
  colors?: { hex: string; share: number }[];
};

export type CallState = { status: "running" | "done" | "failed"; attempts: number };

/** Extraction progress. Results live under their own keys (see server/extract.ts). */
export type ExtractionState = {
  /** Set by the first assemble call: from then on the set of uploads is fixed. */
  locked: boolean;
  reads: Record<string, CallState>;
  targets: Record<string, CallState>;
};

export type Session = {
  id: string;
  createdAt: string;
  expiresAt: string;
  ipHash: string;
  postsUsed: number;
  regenerationsUsed: number;
  /** Bold passes taken (server/bold.ts); at most LIMITS.boldPerSession. */
  boldUsed?: number;
  /** Posters made (server/poster.ts); at most LIMITS.postersPerSession. */
  postersUsed?: number;
  uploads: UploadRecord[];
  posts: Record<string, PostRecord>;
  extraction?: ExtractionState;
  /** Hero photos, palette and fonts the owner set before anything was read (core/picks.ts). */
  picks?: Picks;
  /** A quick start: the name and line a piece can be made from before any kit is built (core/starter.ts). */
  starter?: Starter;
  /** Reference images and the density, contrast and texture sliders (core/references.ts, server/references.ts). */
  references?: References;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sessionKey = (id: string) => `session/${id}`;

export async function createSession(kv: KV, ipHash: string, now: Date): Promise<Session> {
  const id = crypto.randomUUID();
  const session: Session = {
    id,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + LIMITS.sessionHours * 3600_000).toISOString(),
    ipHash,
    postsUsed: 0,
    regenerationsUsed: 0,
    uploads: [],
    posts: {},
  };
  if (!(await kv.put(sessionKey(id), session, { ifNew: true }))) throw new Error("Session ID collision");
  return session;
}

const noSession = () => new Refusal(401, "no_session", "Start a live session first.");

export async function loadSession(kv: KV, id: string, now: Date): Promise<Session> {
  if (!UUID.test(id)) throw noSession();
  const s = (await kv.get<Session>(sessionKey(id)))?.value;
  if (!s) throw noSession();
  if (new Date(s.expiresAt) <= now) throw new Refusal(401, "session_expired", "This live session has ended. Start a new one.");
  return s;
}

/** Changes a session safely under concurrent requests. `change` may throw a Refusal to abort. */
export function updateSession(kv: KV, id: string, change: (s: Session) => Session): Promise<Session> {
  return update<Session>(kv, sessionKey(id), () => {
    throw noSession();
  }, change);
}

/** Per-IP live-session limit for today. Demo brands never come through here. */
export async function claimIpSlot(kv: KV, ipHash: string, day: string) {
  await update<{ count: number }>(kv, `ip/${day}/${ipHash}`, () => ({ count: 0 }), (c) => {
    if (c.count >= LIMITS.liveSessionsPerIpPerDay) {
      throw new Refusal(429, "ip_limit", `Each visitor can start ${LIMITS.liveSessionsPerIpPerDay} live sessions a day. The demo brands are unlimited.`);
    }
    return { count: c.count + 1 };
  });
}
