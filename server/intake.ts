// Phase 5 intake: "Fill the gaps". One endpoint. Each request may carry the owner's reply to the
// question on screen; the server writes it into the kit (no model call), runs the completeness
// check in code, and only if gaps remain asks Claude (Haiku) for the next question: one gap,
// one catalog component, one sentence. Every model turn goes through the same guards as the
// rest of the app: kill switch, tripwire, session, a per-session cap, a spend reservation.
import "server-only";
import { z } from "zod";
import { LIMITS } from "../core/limits.ts";
import { approxTokens } from "../core/kit.ts";
import { CURATED_FONTS, parseAnswer, parseCall, type ParsedCall } from "../core/catalog.ts";
import { EXTRACT_CHUNKS, type ExtractChunkId } from "../core/extract.ts";
import {
  ChangeTurnSchema,
  IntakeTurnSchema,
  applyAnswer,
  changePrompt,
  requestGap,
  describeAnswer,
  typedPalette,
  tidyPalettes,
  logoSizeCall,
  ownerHexes,
  findGaps,
  intakePrompt,
  oneSentence,
  shortAnswer,
  progress,
  rawCall,
  targetChunk,
  postsUseText,
  withOwnerFonts,
  type Gap,
  type IntakeChunks,
  type Resolution,
  type Resolutions,
  type Transcript,
} from "../core/intake.ts";
import { businessNameOf, kitFromChunks, logoScaleOf, ownerFonts } from "../core/session-kit.ts";
import { googleFont } from "../core/fonts.ts";
import { keepItem, pullOf, triage, undoRestore, writeConflict, type Plan, type Restore, type Settlement } from "../core/triage.ts";
import { CONTENT } from "./generated/content.ts";
import { Refusal, json, readJson } from "./http.ts";
import { assertGenerationOpen } from "./spend.ts";
import { loadSession, updateSession, type Session } from "./sessions.ts";
import { update } from "./store.ts";
import { guardedCall, notBilled, parseBody, freeText, id, type Deps } from "./handlers.ts";
import { chunkKey, kitChunks, starterChunkKey, starterMode } from "./kit-chunks.ts";
import type { ChunkRecord } from "./extract.ts";

// ---------- storage ----------

export type Turn = {
  id: string;
  gap: string;
  about: string;
  say: string;
  /** Null for a change request Specs answered in words, with nothing to pick. */
  call: ParsedCall | null;
  /** A change the owner asked for: their words, and where the answer goes. */
  asked?: string;
  request?: { chunk: ExtractChunkId };
  /** A change to the finished poster on screen, not the kit: the browser sends it to that poster. */
  poster?: boolean;
  /** Set once the owner replies. */
  answer?: string;
  skipped?: boolean;
};
export type Settled = Settlement & { restore: Restore[] };
export type IntakeState = {
  turns: Turn[];
  resolutions: Resolutions;
  modelTurns: number;
  running: boolean;
  /** Set once, on the first request after drafting: which gaps get asked, settled or skipped. */
  plan?: Plan;
  /** Settlements still standing (Undo removes one). */
  settled?: Settled[];
};

const intakeKey = (sid: string) => `intake/${sid}`;
const empty = (): IntakeState => ({ turns: [], resolutions: {}, modelTurns: 0, running: false });

/** The next gap to ask about: the first planned call still open. */
function nextGap(st: IntakeState, gaps: Gap[]): Gap | null {
  for (const id of st.plan?.ask ?? []) {
    const g = gaps.find((x) => x.id === id);
    if (g) return g;
  }
  return null;
}


const pendingOf = (st: IntakeState) => {
  const last = st.turns.at(-1);
  return last && last.call && last.answer === undefined && !last.skipped ? last : null;
};

/** What the browser sees: the transcript, the question on screen, and the kit's progress. */
function view(st: IntakeState, chunks: IntakeChunks, gaps: Gap[]) {
  const open = new Set(gaps.map((g) => g.id));
  const calls = new Set((st.plan?.ask ?? []).filter((id) => open.has(id)).map((id) => {
    const g = pullOf(gaps.find((x) => x.id === id)!, chunks);
    return g.group ? `group:${g.group}` : id;
  }));
  return {
    done: gaps.length === 0,
    gapsLeft: gaps.length,
    /** Calls still to make, counting a group (palette, fonts, voice, photos) once. */
    callsLeft: calls.size,
    settled: (st.settled ?? []).map(({ gap, mode, about, text, why }) => ({ gap, mode, about, text, why })),
    turnsLeft: Math.max(0, LIMITS.intakeTurns - st.modelTurns),
    progress: progress(chunks, gaps),
    turns: st.turns.map(({ id, about, say, call, answer, skipped, asked, poster }) => ({ id, about, say, call, answer, skipped, asked, ...(poster ? { poster } : {}) })),
    changesLeft: Math.max(0, LIMITS.intakeTurns - st.modelTurns),
    pending: pendingOf(st)?.id ?? null,
  };
}

// ---------- the request ----------

const Body = z.strictObject({
  sessionId: id,
  /** Just report where things stand; never calls the model. */
  peek: z.boolean().optional(),
  /** Undo a settlement: the gap becomes a call for the owner. */
  undo: z.string().max(200).optional(),
  /** A change the owner asks for in their own words ("where's the pink?"), any time after drafting. */
  ask: freeText.refine((t) => t.trim().length > 0, { message: "Empty." }).optional(),
  /** With `ask`: the finished painted output on screen ("poster", "story"), so a change to it can go to it instead of the kit. */
  poster: z.string().trim().min(1).max(40).optional(),
  reply: z
    .union([
      z.strictObject({ turnId: id, answer: z.record(z.string(), z.unknown()) }),
      z.strictObject({ turnId: id, text: freeText.refine((s) => s.trim().length > 0, { message: "Empty." }) }),
      z.strictObject({ turnId: id, skip: z.literal(true) }),
    ])
    .optional(),
});

export async function intakeTurn(req: Request, deps: Deps) {
  const body = parseBody(Body, await readJson(req, LIMITS.jsonBodyBytes));
  const now = deps.now();
  const session = await loadSession(deps.kv, body.sessionId, now);
  const targets = session.extraction?.targets ?? {};
  const drafted = Object.values(targets).some((t) => t.status === "done");
  // A quick start's starter kit takes changes through Ask Specs too, but has no gaps to fill.
  const starter = starterMode(session) && !Object.values(targets).some((t) => t.status === "running");
  if (!starter && (!drafted || Object.values(targets).some((t) => t.status === "running"))) {
    throw new Refusal(409, "kit_not_ready", "Finish drafting the kit before filling the gaps.");
  }

  if (!starter) await planOnce(deps, session);
  if (body.undo) await undoSettlement(deps, session, body.undo);
  if (body.reply) await applyReply(deps, session, body.reply);
  if (body.ask) return json(await changeTurn(deps, session, body.ask.trim(), body.poster));
  if (starter) {
    // No planned calls on a starter kit: only what the owner asks for.
    const st = (await deps.kv.get<IntakeState>(intakeKey(session.id)))?.value ?? empty();
    const chunks = await kitChunks(deps, session);
    return json({ ...view(st, chunks, []), starter: true });
  }

  let st = (await deps.kv.get<IntakeState>(intakeKey(session.id)))?.value ?? empty();
  let chunks = await kitChunks(deps, session);
  let gaps = findGaps(chunks, st.resolutions);
  // Anything left that isn't a planned call (a doubt a conflict answer didn't cover) is skipped, not asked.
  if (gaps.length && !nextGap(st, gaps) && !pendingOf(st)) {
    const rest = gaps.map((g) => g.id);
    st = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({
      ...s,
      resolutions: { ...s.resolutions, ...Object.fromEntries(rest.map((id) => [id, { status: "skipped" as const }])) },
    }));
    chunks = await kitChunks(deps, session);
    gaps = findGaps(chunks, st.resolutions);
  }
  if (body.peek || !gaps.length || pendingOf(st)) return json(view(st, chunks, gaps));
  if (st.modelTurns >= LIMITS.intakeTurns) {
    return json({ ...view(st, chunks, gaps), capped: true });
  }

  await assertGenerationOpen(deps.kv, deps.settings, now);
  // Claim the turn so a double click can't start two model calls.
  await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => {
    if (s.running) throw new Refusal(409, "already_running", "The next question is already on its way.");
    if (pendingOf(s)) throw new Refusal(409, "already_asked", "Answer the question on screen first.");
    if (s.modelTurns >= LIMITS.intakeTurns) throw new Refusal(429, "intake_cap", `Intake is capped at ${LIMITS.intakeTurns} questions per session.`);
    return { ...s, running: true, modelTurns: s.modelTurns + 1 };
  });

  try {
    const turn = await nextTurn(deps, session, chunks, nextGap(st, gaps)!, gaps, st, body.reply && "text" in body.reply ? body.reply.text : undefined);
    const saved = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({ ...s, running: false, turns: [...s.turns, turn] }));
    return json(view(saved, chunks, gaps));
  } catch (err) {
    const refund = notBilled(err);
    await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({ ...s, running: false, modelTurns: s.modelTurns - (refund ? 1 : 0) }));
    throw err;
  }
}

// ---------- the owner's reply ----------

/** A kit built from the chunks as posts would use it now, with the session's uploaded fonts. */
function kitNow(chunks: Awaited<ReturnType<typeof kitChunks>>, session: Session) {
  const fonts = session.uploads.filter((u) => u.kind === "font" && u.family).map((u) => ({ family: u.family!, google: !!googleFont(u.family!) }));
  return kitFromChunks(chunks, { name: businessNameOf(chunks) ?? "Your business", fonts });
}

/** "Fonts: X for headings, Y for body text" from typed words on a font card, or null if they name no Google font. */
export function typedFonts(typed: string, asked: string | undefined, call: ParsedCall): string | null {
  const now = ownerFonts(typed);
  if (!now.heading && !now.body) return null;
  const before = asked ? ownerFonts(asked) : {};
  const options = call.component === "FontPairCard" ? call.props.options : [];
  const heading = now.heading ?? before.heading ?? options[0]?.display;
  const body = now.body ?? before.body ?? options[0]?.body;
  if (!heading || !body) return null;
  return `Fonts: ${heading} for headings, ${body} for body text`;
}

async function applyReply(deps: Deps, session: Session, reply: NonNullable<z.infer<typeof Body>["reply"]>) {
  const st = (await deps.kv.get<IntakeState>(intakeKey(session.id)))?.value ?? empty();
  const turn = pendingOf(st);
  if (!turn || turn.id !== reply.turnId) throw new Refusal(409, "stale_reply", "That question was already answered. Reload to see the next one.");

  const chunks = await kitChunks(deps, session);
  const gap = turn.request ? requestGap(turn.gap, turn.request.chunk, turn.about, turn.call?.component ?? null) : findGaps(chunks, st.resolutions).find((g) => g.id === turn.gap);
  const call = turn.call!;

  let text: string | undefined;
  let confirmed = false;
  if ("answer" in reply) {
    let answer: unknown;
    try {
      answer = parseAnswer(call.component, reply.answer);
    } catch {
      throw new Refusal(400, "bad_answer", `That answer doesn't fit the ${call.component} on screen.`);
    }
    text = describeAnswer(call, answer);
    // Name picked photos by file too, so posts and the live preview can find them.
    if (call.component === "PhotoPicker") {
      const ids = new Set(((answer as { photoIds?: string[] }).photoIds ?? []));
      const files = call.props.photos
        .filter((p) => ids.has(p.id))
        .map((p) => session.uploads.find((u) => `upload:${u.id}` === p.src)?.label)
        .filter(Boolean);
      if (files.length) text = `${text} (files: ${files.join(", ")})`;
    }
    confirmed = call.component === "SourceCard" && (answer as { action: string }).action === "confirm";
  } else if ("text" in reply) {
    // Typed answers are stored as the owner's words. They reach a prompt later only through asData.
    // A typed hex on a palette card becomes a palette, so the posts can use it.
    const palette = typedPalette(call, reply.text);
    // Fonts typed on a font card ("PlusJakartaSans") are set as fonts; a role they don't name keeps
    // what the owner asked for in the chat, then what the card offered.
    const fonts = call.component === "FontPairCard" ? typedFonts(reply.text, turn.asked, call) : null;
    text = palette ? `Palette: ${palette}` : fonts ? fonts : `Owner wrote: ${reply.text.trim()}`;
  }

  // Write the answer into the kit (skips and already-closed gaps change nothing).
  // The same answer also closes the other planned calls in its group (one palette, every color).
  const gaps = findGaps(chunks, st.resolutions);
  const head = gap && !turn.request ? pullOf(gap, chunks) : null;
  const covered = head?.group ? gaps.filter((g) => g.id !== head.id && (st.plan?.ask ?? []).includes(g.id) && pullOf(g, chunks).group === head.group) : [];
  if (text && gap) {
    if (gap.kind === "conflict") {
      const chunk = targetChunk(gap, call, head?.topic);
      const value = text.replace(/^Confirmed: /, "");
      const { drafts } = writeConflict(chunks, gap.conflict!, chunk, value, "owner");
      for (const [id, d] of Object.entries(drafts)) await writeChunk(deps, session, id as ExtractChunkId, () => d!);
    } else {
      // A corrected fact from a change request is written under its own label, so it replaces the old reading.
      const chunk = turn.request && call.component === "SourceCard" ? ((EXTRACT_CHUNKS.find((c) => c.id === call.props.chunk)?.id as ExtractChunkId | undefined) ?? gap.chunk as ExtractChunkId) : targetChunk(gap, call);
      await writeChunk(deps, session, chunk, (draft) => applyAnswer(draft, gap, call, text!, confirmed));
    }
    // Doubtful items the group answer covers are the owner's now.
    for (const g of covered.filter((x) => x.kind === "needs-review" && x.item)) {
      await writeChunk(deps, session, g.chunk as ExtractChunkId, (draft) => applyAnswer(draft, g, null, text!, true));
    }
  }

  await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => {
    const cur = pendingOf(s);
    if (!cur || cur.id !== turn.id) throw new Refusal(409, "stale_reply", "That question was already answered. Reload to see the next one.");
    const turns = s.turns.map((t) => (t.id === turn.id ? (text ? { ...t, answer: text } : { ...t, skipped: true }) : t));
    const res: Resolution = text ? { status: "answered", text } : { status: "skipped" };
    return { ...s, turns, resolutions: { ...s.resolutions, [turn.gap]: res, ...Object.fromEntries(covered.map((g) => [g.id, res])) } };
  });
}

// ---------- the plan: ask, settle, skip ----------

/** Runs triage once per session and writes every settlement into the kit, so the owner starts with only the calls that matter. */
async function planOnce(deps: Deps, session: Session) {
  const st = (await deps.kv.get<IntakeState>(intakeKey(session.id)))?.value ?? empty();
  if (st.plan) return;
  const chunks = await kitChunks(deps, session);
  const plan = triage(findGaps(chunks, st.resolutions), chunks);

  // Apply settlements one at a time against fresh chunks, so related items aren't written twice.
  const settled: Settled[] = [];
  for (const set of plan.settle) {
    const now = await kitChunks(deps, session);
    if (set.mode === "conflict") {
      const gap = findGaps(now, {}).find((g) => g.id === set.gap);
      if (!gap) continue;
      const { drafts, restore } = writeConflict(now, gap.conflict!, set.chunk, set.text, "settled");
      for (const [id, d] of Object.entries(drafts)) await writeChunk(deps, session, id as ExtractChunkId, () => d!);
      settled.push({ ...set, restore });
    } else {
      const gap = findGaps(now, {}).find((g) => g.id === set.gap);
      const draft = now[set.chunk]?.draft;
      if (!gap?.item || !draft) continue;
      const { draft: kept, restore } = keepItem(draft, gap.item.index, set.chunk);
      await writeChunk(deps, session, set.chunk, () => kept);
      settled.push({ ...set, restore });
    }
  }
  const res: Resolutions = {
    ...Object.fromEntries(settled.map((x) => [x.gap, { status: "settled" as const, text: x.text }])),
    ...Object.fromEntries(plan.skip.map((id) => [id, { status: "skipped" as const }])),
  };
  await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => (s.plan ? s : { ...s, plan, settled, resolutions: { ...s.resolutions, ...res } }));
}

/** Undo puts the kit back as the uploads had it and makes the gap the owner's next call. */
async function undoSettlement(deps: Deps, session: Session, gapId: string) {
  const st = (await deps.kv.get<IntakeState>(intakeKey(session.id)))?.value ?? empty();
  const set = st.settled?.find((x) => x.gap === gapId);
  if (!set) throw new Refusal(404, "no_settlement", "That wasn't settled for you, or it's already undone.");
  if (pendingOf(st)) throw new Refusal(409, "already_asked", "Answer the question on screen first.");
  const byChunk = new Map<ExtractChunkId, Restore[]>();
  for (const r of set.restore) byChunk.set(r.chunk, [...(byChunk.get(r.chunk) ?? []), r]);
  for (const [chunk, restore] of byChunk) await writeChunk(deps, session, chunk, (draft) => undoRestore(draft ?? { summary: "", confidence: "medium", items: [], missing: [] }, restore));
  await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => {
    const resolutions = { ...s.resolutions };
    delete resolutions[gapId];
    return {
      ...s,
      resolutions,
      settled: (s.settled ?? []).filter((x) => x.gap !== gapId),
      plan: s.plan ? { ...s.plan, ask: [gapId, ...s.plan.ask.filter((id) => id !== gapId)] } : s.plan,
    };
  });
}

/** Updates one chunk's draft. A chunk that was never drafted is created from the owner's answer. */
type Draft = Parameters<typeof applyAnswer>[0];
async function writeChunk(deps: Deps, session: Session, chunk: ExtractChunkId, change: (d: Draft) => NonNullable<Draft>) {
  if (starterMode(session)) {
    // A starter kit chunk is built in code; the changed one is kept apart, and a full kit replaces it.
    const base = (await kitChunks(deps, session))[chunk]?.draft;
    await update<ChunkRecord | null>(deps.kv, starterChunkKey(session.id, chunk), () => null, (rec) => ({ target: chunk, draft: change(rec && rec.target !== "conflicts" ? rec.draft : base), warnings: [] }) as ChunkRecord);
    return;
  }
  await update<ChunkRecord | null>(deps.kv, chunkKey(session.id, chunk), () => null, (rec) => {
    const draft = rec && rec.target !== "conflicts" ? rec.draft : undefined;
    return { target: chunk, draft: change(draft), warnings: rec?.warnings ?? [] } as ChunkRecord;
  });
  if (session.extraction?.targets[chunk]?.status !== "done") {
    await updateSession(deps.kv, session.id, (s) => {
      const ex = s.extraction!;
      return { ...s, extraction: { ...ex, targets: { ...ex.targets, [chunk]: { status: "done", attempts: ex.targets[chunk]?.attempts ?? 0 } } } };
    });
  }
}

// ---------- a change the owner asks for ----------

const LOGO_WORDS = /\b(logo|wordmark|lockup)\b/i;

/**
 * The owner typed a change ("there's no logo", "where's the pink?"). A planned call on screen
 * steps aside (it comes back after), and Specs answers with the one component that makes the
 * change, or a sentence when there's nothing to pick. One guarded Haiku call, inside the same cap.
 */
async function changeTurn(deps: Deps, session: Session, message: string, openPoster?: string) {
  const now = deps.now();
  // No logo uploaded: the browser offers the logo slot, no model call needed.
  if (LOGO_WORDS.test(message) && !session.uploads.some((u) => u.kind === "logo")) {
    const st = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({
      ...s,
      turns: [...s.turns.filter((t) => t !== pendingOf(s)), { id: crypto.randomUUID(), gap: "request:logo", about: "Add a logo", say: "Your kit has no logo yet, so posts sign with your name in type. Add one here and every post carries it.", call: null, asked: message }],
    }));
    const chunks = await kitChunks(deps, session);
    return { ...view(st, chunks, findGaps(chunks, st.resolutions)), needLogo: true };
  }

  // Logo size: a slider built in code, no model call.
  const sizeCall = logoSizeCall(message, logoScaleOf((await kitChunks(deps, session))["visual-system"]?.draft.items ?? []));
  if (sizeCall) {
    const st = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({
      ...s,
      turns: [...s.turns.filter((t) => t !== pendingOf(s)), { id: crypto.randomUUID(), gap: `request:${crypto.randomUUID().slice(0, 8)}`, about: "Logo size", say: "Slide to size your logo; every post signs at that size.", call: sizeCall, asked: message, request: { chunk: "visual-system" } }],
    }));
    const chunks = await kitChunks(deps, session);
    return view(st, chunks, findGaps(chunks, st.resolutions));
  }

  await assertGenerationOpen(deps.kv, deps.settings, now);
  const claimed = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => {
    if (s.running) throw new Refusal(409, "already_running", "Specs is still answering. One moment.");
    if (s.modelTurns >= LIMITS.intakeTurns) throw new Refusal(429, "intake_cap", `This session has used its ${LIMITS.intakeTurns} changes. You can still edit anything in the kit below.`);
    return { ...s, running: true, modelTurns: s.modelTurns + 1 };
  });

  try {
    const chunks = await kitChunks(deps, session);
    const photos = session.uploads.filter((u) => u.kind === "image" && u.label);
    const now = kitNow(chunks, session);
    const transcript: Transcript = claimed.turns
      .filter((t) => t.answer || t.skipped)
      .map((t) => ({ gap: t.gap, say: t.say, component: t.call?.component ?? "none", answer: t.answer ?? "skipped" }));
    const prompt = changePrompt(CONTENT.prompts.change, {
      chunks,
      transcript,
      photos: photos.map((p) => p.label!),
      sampled: session.uploads.filter((u) => u.colors?.length).map((u) => ({ upload: u.label ?? "photo", colors: u.colors!.slice(0, 5).map((c) => c.hex) })),
      fonts: CURATED_FONTS,
      message,
      postsUse: postsUseText(now),
      openPoster,
    });
    const { data } = await guardedCall(deps, "intake", prompt, ChangeTurnSchema, approxTokens(prompt.system + prompt.user));

    let call: ParsedCall | null = null;
    // A change to the open poster: no card, the browser sends the owner's words to that poster.
    const toPoster = Boolean(openPoster) && data.target === "poster";
    if (toPoster) {
      const about = data.about.replace(/\s+/g, " ").trim().slice(0, 60) || "Change the poster";
      const turn: Turn = { id: crypto.randomUUID(), gap: `request:${crypto.randomUUID().slice(0, 8)}`, about, say: shortAnswer(data.say), call: null, asked: message, poster: true };
      const saved = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({ ...s, running: false, turns: [...s.turns.filter((t) => t !== pendingOf(s)), turn] }));
      const after = await kitChunks(deps, session);
      return view(saved, after, findGaps(after, saved.resolutions));
    }
    if (data.component !== "none") {
      const out = rawCall({ say: data.say, component: data.component, props: data.props });
      if (!out.ok) throw new Refusal(502, "model_output", "That answer came back malformed. Try again.");
      let raw: unknown = out.call;
      const photoProps = out.call.props as { photos?: unknown };
      if (out.call.component === "PhotoPicker" && Array.isArray(photoProps.photos)) {
        const known = (photoProps.photos as { src?: unknown }[]).flatMap((p) => {
          const u = photos.find((x) => x.label === p.src);
          return u ? [{ ...p, src: `upload:${u.id}` }] : [];
        });
        raw = { ...out.call, props: { ...photoProps, photos: known } };
      }
      // Palettes are tidied in code, and a color the owner typed is always on offer.
      const swatchProps = out.call.props as { options?: unknown };
      if (out.call.component === "SwatchPicker" && Array.isArray(swatchProps.options)) {
        raw = { ...out.call, props: { ...swatchProps, options: tidyPalettes(swatchProps.options as Parameters<typeof tidyPalettes>[0], ownerHexes(message)) } };
      }
      // Fonts the owner named are always the first option, exactly as named.
      const fontProps = out.call.props as { options?: unknown };
      if (out.call.component === "FontPairCard" && Array.isArray(fontProps.options)) {
        raw = { ...out.call, props: { ...fontProps, options: withOwnerFonts(fontProps.options as Parameters<typeof withOwnerFonts>[0], message, now.fonts) } };
      }
      const parsed = parseCall(raw);
      if (!parsed.ok) throw new Refusal(502, "model_output", "That answer came back malformed. Try again.");
      call = parsed.call;
    }
    const about = data.about.replace(/\s+/g, " ").trim().slice(0, 60) || "Your change";
    const turn: Turn = { id: crypto.randomUUID(), gap: `request:${crypto.randomUUID().slice(0, 8)}`, about, say: call ? oneSentence(data.say) : shortAnswer(data.say), call, asked: message, request: { chunk: data.chunk } };
    // The planned call on screen steps aside; its gap is still open, so it's asked again after.
    const saved = await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({ ...s, running: false, turns: [...s.turns.filter((t) => t !== pendingOf(s)), turn] }));
    const after = await kitChunks(deps, session);
    return view(saved, after, findGaps(after, saved.resolutions));
  } catch (err) {
    const refund = notBilled(err);
    await update<IntakeState>(deps.kv, intakeKey(session.id), empty, (s) => ({ ...s, running: false, modelTurns: s.modelTurns - (refund ? 1 : 0) }));
    throw err;
  }
}

// ---------- the next question ----------

async function nextTurn(deps: Deps, session: Session, chunks: IntakeChunks, gap: Gap, open: Gap[], st: IntakeState, ownerMessage?: string): Promise<Turn> {
  // The gap code picked, then the open calls the same answer covers.
  const group = pullOf(gap, chunks).group;
  const covered = group ? open.filter((g) => g.id !== gap.id && (st.plan?.ask ?? []).includes(g.id) && pullOf(g, chunks).group === group) : [];
  const gaps = [gap, ...covered];
  const photos = session.uploads.filter((u) => u.kind === "image" && u.label);
  const transcript: Transcript = st.turns
    .filter((t) => t.answer || t.skipped)
    .map((t) => ({ gap: t.gap, say: t.say, component: t.call?.component ?? "none", answer: t.answer ?? "skipped" }));
  const prompt = intakePrompt(CONTENT.prompts.intake, {
    chunks,
    gaps,
    transcript,
    photos: photos.map((p) => p.label!),
    sampled: session.uploads.filter((u) => u.colors?.length).map((u) => ({ upload: u.label ?? "photo", colors: u.colors!.slice(0, 5).map((c) => c.hex) })),
    fonts: CURATED_FONTS,
    ownerMessage,
  });
  const { data } = await guardedCall(deps, "intake", prompt, IntakeTurnSchema, approxTokens(prompt.system + prompt.user));

  const out = rawCall(data);
  if (!out.ok) throw new Refusal(502, "model_output", "The next question came back malformed. Try again.");
  // Photos are named by upload in the prompt; the browser fetches them by upload id.
  let raw: unknown = out.call;
  const photoProps = out.call.props as { photos?: unknown };
  if (out.call.component === "PhotoPicker" && Array.isArray(photoProps.photos)) {
    const known = (photoProps.photos as { src?: unknown }[]).flatMap((p) => {
      const u = photos.find((x) => x.label === p.src);
      return u ? [{ ...p, src: `upload:${u.id}` }] : [];
    });
    raw = { ...out.call, props: { ...photoProps, photos: known } };
  }
  const parsed = parseCall(raw);
  if (!parsed.ok) throw new Refusal(502, "model_output", "The next question came back malformed. Try again.");

  return { id: crypto.randomUUID(), gap: gap.id, about: gap.about, say: oneSentence(data.say), call: parsed.call };
}

// ---------- photos for PhotoPicker ----------

const ImageBody = z.strictObject({ sessionId: id, uploadId: id });

/** Returns one uploaded photo or logo to its own session, so PhotoPicker can show it. */
export async function uploadImage(req: Request, deps: Deps) {
  const body = parseBody(ImageBody, await readJson(req, LIMITS.jsonBodyBytes));
  const session = await loadSession(deps.kv, body.sessionId, deps.now());
  const up = session.uploads.find((u) => u.id === body.uploadId && (u.kind === "image" || u.kind === "logo" || u.kind === "font"));
  if (!up) throw new Refusal(404, "no_upload", "There's no such photo in this session.");
  const bytes = await deps.kv.getBytes(`upload/${session.id}/${up.id}`);
  if (!bytes) throw new Refusal(404, "no_upload", "That photo's file is missing.");
  // A font file goes back as an opaque download; the browser turns it into a data URL for the post.
  const type = up.kind === "font" ? `font/${up.fontExt ?? "ttf"}` : (up.mediaType ?? "image/jpeg");
  return new Response(bytes, { headers: { "content-type": type, "cache-control": "private, max-age=3600" } });
}
