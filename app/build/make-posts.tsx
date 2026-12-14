"use client";

// Make something (build plan "Specs: new kit flow", Nov 27) from the visitor's own kit: pick the
// output (Poster 11×17, Story 9:16 or Instagram 1:1), say what it's for, and Specs writes the copy
// from the kit (plan, then write), then paints it (app/build/poster-card.tsx follows the job). Every
// output is painted the same way; the instant HTML post and "Make it bolder" are gone. A post type
// is optional.
import { useCallback, useEffect, useRef, useState } from "react";
import { LIMITS, POST_INTENTS, charCount, type PostIntent } from "../../core/limits.ts";
import { buildComposedPage, TEXT_SLOTS, type TextSlot } from "../../core/compose.ts";
import { OUTPUTS, OUTPUT_FORMATS, type OutputFormat } from "../../core/outputs.ts";
import type { TemplateId } from "../../core/templates.ts";
import { call, callAgainIfDropped, isDropped } from "../lib/api.ts";
import { withFontFiles } from "../lib/fonts.ts";
import { clearBox, logoDataUrl, useLogoFor } from "../lib/logo.ts";
import { KitDownload } from "../ui/KitDownload.tsx";
import { Working } from "../ui/working.tsx";
import { PosterCard } from "./poster-card.tsx";
import { PRINT_TEXTURE_CSS } from "../../core/print.ts";

type Note = { decision: string; choice: string; reason: string; cites: string[] };
type Kit = {
  businessName: string;
  files: Record<string, string>;
  tokensCss: string;
  wordmarkLines: string[];
  fontsHref: string;
  photos: { file: string; uploadId?: string }[];
  logoUploadId: string | null;
  fontFiles?: { uploadId: string; family: string; ext: "ttf" | "otf" | "woff" | "woff2" }[];
};
type Slots = Record<string, string | null>;
type Made = {
  id: string;
  /** Stays the same when the server's id replaces the temporary one, so the card isn't remounted. */
  uid: string;
  format: OutputFormat;
  goal: string;
  stage: string | null;
  error?: string;
  /** The written copy and photo, for the backup version if no painting passes. */
  copy?: { slots: Record<TextSlot, string | null>; photo: { src: string; alt: string } | null };
  /** What it was made from (Dec 14): a quick start's starter kit, or the full kit. */
  kit?: "starter" | "full";
  /** The brief it was made from, so a starter piece can be remade with the full kit. */
  brief?: Brief;
  /** A remake's original, so the two sit side by side. */
  remakeOf?: string;
};

/** Pieces made this visit, kept across the full kit's steps and a reload (the jobs live on the server). */
const madeKey = (sid: string) => `specs.made.${sid}`;
function loadMade(sid: string): Made[] {
  try {
    const list = JSON.parse(sessionStorage.getItem(madeKey(sid)) ?? "[]") as Made[];
    return Array.isArray(list) ? list.filter((m) => m && typeof m.id === "string" && !m.stage) : [];
  } catch {
    return [];
  }
}
function saveMade(sid: string, made: Made[]) {
  try {
    // Photos travel as data URLs; too big to keep, and only the backup version uses them.
    const slim = made.filter((m) => !m.stage && !m.error && m.copy).map((m) => ({ ...m, copy: m.copy ? { ...m.copy, photo: null } : undefined }));
    sessionStorage.setItem(madeKey(sid), JSON.stringify(slim));
  } catch {}
}

const tokenHex = (css: string, name: string) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`))?.[1] ?? null;
const INTENT_LABEL: Record<PostIntent, string> = { promo: "Promo", announcement: "Announcement", event: "Event", testimonial: "Testimonial", tip: "Tip" };
const messageOf = (e: unknown) => (isDropped(e) ? "The connection dropped before this came back. Try making it again." : e instanceof Error ? e.message : "Something went wrong.");

/** What to make and what it's for: the brief step, and "Make another" on the results screen. */
export type Brief = { format: OutputFormat; goal: string; details: string; intent: PostIntent | null };
export const EMPTY_BRIEF: Brief = { format: "poster", goal: "", details: "", intent: null };
export const briefTooLong = (b: Brief) => charCount(b.goal) > LIMITS.messageChars || charCount(b.details) > LIMITS.messageChars;
/** The owner kept their logo's background box on the Logo step (core/logo-background.ts). */
export const keepBoxKey = (sid: string) => `specs.keepBox.${sid}`;

export function BriefForm(props: { brief: Brief; onChange: (b: Brief) => void; onSubmit: () => void; busy?: boolean; left?: number; submitLabel?: string }) {
  const { brief: b, onChange } = props;
  const set = (change: Partial<Brief>) => onChange({ ...b, ...change });
  const left = props.left ?? LIMITS.postersPerSession;
  return (
    <form
      className="card make-brief setup-step"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      <h2 className="step-title">
        What are we making? <span>And what is it for?</span>
      </h2>
      <div className="output-picker" role="radiogroup" aria-label="What to make">
        {OUTPUT_FORMATS.map((f) => (
          <button key={f} type="button" role="radio" aria-checked={b.format === f} className="output-choice" onClick={() => set({ format: f })}>
            <span className="output-thumb" style={{ aspectRatio: OUTPUTS[f].css }} aria-hidden="true" />
            <b>{OUTPUTS[f].label}</b>
            <span className="muted small">{OUTPUTS[f].use}</span>
          </button>
        ))}
      </div>
      <label htmlFor="make-goal">What should it do?</label>
      <input id="make-goal" value={b.goal} onChange={(e) => set({ goal: e.target.value })} placeholder="Get people to the holiday listening party" />
      <label htmlFor="make-details">The true details</label>
      <textarea id="make-details" value={b.details} onChange={(e) => set({ details: e.target.value })} placeholder="The date, the time, the offer. Only what's true." />
      <span className="muted small">What kind of piece, if it helps (optional)</span>
      <div className="c-seg c-seg-optional" role="radiogroup" aria-label="What kind of piece (optional)">
        {POST_INTENTS.map((i) => (
          <button key={i} type="button" role="radio" aria-checked={b.intent === i} onClick={() => set({ intent: b.intent === i ? null : i })}>
            {INTENT_LABEL[i]}
          </button>
        ))}
      </div>
      <div className="c-row-between">
        <span className="muted small">
          {left} of {LIMITS.postersPerSession} left this visit
        </span>
        <button type="submit" aria-busy={props.busy} disabled={props.busy || !b.goal.trim() || briefTooLong(b) || left <= 0}>
          {props.busy ? "Writing…" : (props.submitLabel ?? `Make the ${OUTPUTS[b.format].label.toLowerCase()}`)}
        </button>
      </div>
    </form>
  );
}

/**
 * The results screen: the pieces being made and made, the kit to download, and "Make another".
 * A brief from the brief step is made as soon as the kit is ready.
 */
export default function MakePosts({ sessionId, kitVersion = 0, initialBrief, starter = false }: { sessionId: string; kitVersion?: number; initialBrief?: Brief | null; starter?: boolean }) {
  const [kit, setKit] = useState<Kit | null>(null);
  const [kitError, setKitError] = useState<string | null>(null);
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [logoRaw, setLogo] = useState<string | null>(null);
  // A logo that would vanish on the kit's background is shown as a knockout.
  const logo = useLogoFor(logoRaw, kit?.tokensCss);
  const [brief, setBrief] = useState<Brief>(EMPTY_BRIEF);
  const [showForm, setShowForm] = useState(!initialBrief);
  const [ready, setReady] = useState(false);
  const madeFirst = useRef(false);
  const [made, setMade] = useState<Made[]>(() => loadMade(sessionId));
  useEffect(() => saveMade(sessionId, made), [sessionId, made]);
  const [left, setLeft] = useState<number>(LIMITS.postersPerSession);
  const [busy, setBusy] = useState(false);

  const loadKit = useCallback(async () => {
    setKitError(null);
    try {
      const k = await withFontFiles(sessionId, await call<Kit>("/api/kit/files", { sessionId }));
      setKit(k);
      // Photos travel as data URLs, so the backup version's PNG export carries them too.
      const urls: Record<string, string> = {};
      for (const p of k.photos) {
        if (!p.uploadId) continue;
        const res = await fetch("/api/uploads/image", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, uploadId: p.uploadId }) });
        if (res.ok) urls[p.file] = await dataUrl(await res.blob());
      }
      setPhotos(urls);
      if (k.logoUploadId) {
        // A second pass at clearing a flat box, right before the logo is placed: the upload's pass
        // missed one on Scott's Dec 6 run, and kits from before it never had one.
        let kept = false;
        try {
          kept = sessionStorage.getItem(keepBoxKey(sessionId)) === "1";
        } catch {}
        const d = await logoDataUrl(sessionId, k.logoUploadId);
        setLogo(d && !kept ? await clearBox(d) : d);
      }
      setReady(true);
    } catch (e) {
      setKitError(messageOf(e));
    }
  }, [sessionId]);

  useEffect(() => {
    void loadKit();
  }, [loadKit]);

  // The kit changed (a chat change, an answer): reload it, so the next output uses it.
  const [seenVersion, setSeenVersion] = useState(kitVersion);
  useEffect(() => {
    if (kitVersion === seenVersion) return;
    setSeenVersion(kitVersion);
    void loadKit();
  }, [kitVersion, seenVersion, loadKit]);

  const patch = (id: string, change: Partial<Made>) => setMade((ms) => ms.map((m) => (m.id === id ? { ...m, ...change } : m)));

  // The brief from the brief step is made as soon as the kit, photos and logo are in.
  useEffect(() => {
    if (!ready || !initialBrief || madeFirst.current) return;
    madeFirst.current = true;
    void make(initialBrief);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, initialBrief]);

  async function make(b: Brief, remakeOf?: string) {
    if (!kit) return;
    setBusy(true);
    setShowForm(false);
    const tempId = crypto.randomUUID();
    const brief = { goal: b.goal.trim(), details: b.details.trim() };
    const chosen = b.format;
    const intent = b.intent;
    const fresh: Made = { id: tempId, uid: tempId, format: chosen, goal: brief.goal, stage: "Writing the words from your kit…", kit: starter ? "starter" : "full", brief: b, ...(remakeOf ? { remakeOf } : {}) };
    // A remake sits right before its original, so the two read side by side.
    setMade((ms) => {
      const at = remakeOf ? ms.findIndex((m) => m.uid === remakeOf) : -1;
      return at >= 0 ? [...ms.slice(0, at), fresh, ...ms.slice(at)] : [fresh, ...ms];
    });
    let id = tempId;
    try {
      // The words come from the kit and the brief (plan, then write); the painter only paints them.
      const planned = await call<{ postId: string; plan: { template: TemplateId; photo: string | null; angle: string; rationale: Note[] } }>("/api/posts", {
        sessionId,
        brand: "session",
        // A post type is optional; without one, the copy is written as an announcement.
        intent: intent ?? "announcement",
        brief,
      });
      id = planned.postId;
      setMade((ms) => ms.map((m) => (m.id === tempId ? { ...m, id } : m)));
      setBrief(EMPTY_BRIEF);
      // Writing twice returns the first answer, so a dropped connection is simply tried again.
      const written = await callAgainIfDropped<{ template: TemplateId; photo: string | null; slots: Slots }>("/api/posts/write", { sessionId, postId: id });
      const photoSrc = written.photo ? (photos[written.photo] ?? null) : null;
      const alt = `${kit.businessName}: ${written.slots.headline ?? written.slots.quote ?? ""}`.slice(0, 200);
      patch(id, { stage: null, copy: { slots: Object.fromEntries(TEXT_SLOTS.map((k) => [k, written.slots[k] ?? null])) as Record<TextSlot, string | null>, photo: photoSrc ? { src: photoSrc, alt } : null } });
    } catch (e) {
      patch(id, { stage: null, error: messageOf(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="make-posts">
      <h2>
        Your {made.length > 1 ? "pieces" : "piece"}. <span>Painted from your kit, every word checked.</span>
      </h2>
      {kitError && (
        <p className="error">
          {kitError}{" "}
          <button type="button" className="link" onClick={() => void loadKit()}>
            Try again
          </button>
        </p>
      )}
      {kit && (
        <>
          <div className="posts-grid">
            {made.map((m) => (
              <article key={m.uid} data-post-id={m.id} className="posts-item">
                <header>
                  <span className="eyebrow">
                    {OUTPUTS[m.format].label}
                    {m.kit === "starter" ? " · starter kit" : m.remakeOf ? " · full kit" : ""}
                  </span>
                  <p className="posts-goal">{m.goal}</p>
                  {m.stage && <Working kind="making" lead={m.stage} />}
                  {m.error && <p className="error small">{m.error}</p>}
                  {!starter && m.kit === "starter" && m.brief && !made.some((x) => x.remakeOf === m.uid) && (
                    <button type="button" className="c-btn ghost" onClick={() => void make(m.brief!, m.uid)} disabled={busy || left <= 0}>
                      Remake with my full kit
                    </button>
                  )}
                </header>
                {m.copy && (
                  <PosterCard
                    sessionId={sessionId}
                    postId={m.id}
                    format={m.format}
                    logo={logoRaw}
                    look={{ text: tokenHex(kit.tokensCss, "color-text"), scale: Number(kit.tokensCss.match(/--logo-scale:\s*([\d.]+)/)?.[1] ?? 1) || 1 }}
                    onStart={() => setLeft((n) => Math.max(0, n - 1))}
                    pageForB={(b) =>
                      buildComposedPage({ composition: { html: b.html, css: b.css }, slots: m.copy!.slots, aspect: "1:1", tokensCss: kit.tokensCss, fontsHref: kit.fontsHref, wordmarkLines: kit.wordmarkLines, logoSrc: logo, photo: b.usesPhoto ? m.copy!.photo : null }).replace("</head>", `<style>${PRINT_TEXTURE_CSS}</style></head>`)
                    }
                  />
                )}
              </article>
            ))}
          </div>
          {showForm ? (
            <BriefForm brief={brief} onChange={setBrief} onSubmit={() => void make(brief)} busy={busy} left={left} />
          ) : (
            <div className="c-row-between make-another">
              <span className="muted small">
                {left} of {LIMITS.postersPerSession} left this visit
              </span>
              <button type="button" className="c-btn ghost" onClick={() => setShowForm(true)} disabled={busy || left <= 0}>
                Make another
              </button>
            </div>
          )}

          <div className="card posts-kit">
            <div>
              <p className="eyebrow">{starter ? "Your starter kit" : "Your brand kit"}</p>
              <p>
                {starter
                  ? "Your name, colors and fonts, as files any AI tool can read. The full kit adds your voice, facts and style."
                  : `${Object.keys(kit.files).length} files, ready to drop into any AI tool or hand to a freelancer. Everything above is made from it.`}
              </p>
            </div>
            <KitDownload slug={kit.businessName.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40) || "brand"} name={kit.businessName} files={kit.files} />
          </div>

        </>
      )}
    </section>
  );
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
