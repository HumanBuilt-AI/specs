"use client";

// Upload screen and Brand DNA reveal (spec, user flow steps 2 and 3). The browser only sends
// files and structured fields; the server writes every prompt. Extraction runs as many short
// calls (one per upload, then one per kit chunk) because the deployed function is cut off at
// about 30 seconds, and each answer is shown as soon as it lands.
import { Working } from "../ui/working.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LIMITS, charCount } from "../../core/limits.ts";
import { EXTRACT_CHUNKS, type ChunkDraft, type Conflicts, type Evidence } from "../../core/extract.ts";
import type { Swatch } from "../../core/colors.ts";
import { call, callPatiently, pool, sendForm, type ApiError } from "../lib/api.ts";
import { prepareImage } from "../lib/images.ts";
import { ReferencesStep } from "./references-step.tsx";
import { ColorsStep, FontsStep, PhotosStep, StepRail, addFiles, sameFile, type SetupStage } from "./setup-steps.tsx";
import { guessPurpose, notesPicks, type DocPurpose, type PaletteRole } from "../../core/picks.ts";
import { Turnstile } from "../lib/turnstile.tsx";
import Intake from "./intake.tsx";
import { BrandBoard } from "./brand-board.tsx";
import type { IntakeChunks } from "../../core/intake.ts";
import { businessNameOf } from "../../core/session-kit.ts";
import MakePosts from "./make-posts.tsx";
import { ReadingFinds } from "./reading-finds.tsx";

type UploadKindApi = "image" | "logo" | "pdf" | "url" | "pasted" | "note" | "doc" | "font";
type Upload = { id: string; kind: UploadKindApi; label: string; colors?: Swatch[]; pages?: number; family?: string };
type CallState = { status: "running" | "done" | "failed"; attempts: number };
type Item = ChunkDraft["items"][number] & { edited?: boolean };
type ChunkRecord =
  | { target: (typeof EXTRACT_CHUNKS)[number]["id"]; draft: ChunkDraft & { items: Item[] }; warnings: string[] }
  | { target: "conflicts"; conflicts: Conflicts["conflicts"]; warnings: string[] };
type Kit = {
  uploads: Upload[];
  extraction: { locked: boolean; reads: Record<string, CallState>; targets: Record<string, CallState> };
  evidence: { uploadId: string; upload: string; evidence: Evidence }[];
  chunks: ChunkRecord[];
};

const SESSION_KEY = "specs.sessionId";
const stageKey = (sid: string) => `specs.stage.${sid}`;
const HEX = /#[0-9a-f]{6}\b/gi;
const KIND_NAME: Record<UploadKindApi, string> = { image: "Photo", logo: "Logo", pdf: "PDF", url: "Website", pasted: "Website text", note: "Note", doc: "Text file", font: "Font" };
const DOC_FILE = /\.(txt|md|markdown|json|css|csv)$/i;
const fileKey = (f: File) => `${f.name}:${f.size}`;
const PURPOSE_TEXT: Record<DocPurpose, string> = { facts: "Facts", voice: "Voice", skip: "Leave out" };

const STATE_TEXT: Record<string, string> = {
  open: "Open",
  off: "Switched off right now. The demo brands still work.",
  closed_for_today: "Closed for today: the daily spending cap is reached.",
  not_configured: "Not set up on this server yet.",
  unreachable: "Couldn't check: the server didn't answer.",
};

/** Reads running at once. Each is one Claude call on one upload, so they don't wait on each other. */
const READ_AT_ONCE = 6;
const messageOf = (e: unknown) => (e as Error).message ?? "Something went wrong.";

export default function BuildKit({ siteKey }: { siteKey: string }) {
  const [generation, setGeneration] = useState("checking");
  const [token, setToken] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // The form.
  const [photos, setPhotos] = useState<File[]>([]);
  const [logo, setLogo] = useState<File | null>(null);
  const [keepBox, setKeepBox] = useState(false);
  const [pdf, setPdf] = useState<File | null>(null);
  const [docs, setDocs] = useState<File[]>([]);
  const [purposes, setPurposes] = useState<Record<string, DocPurpose>>({});
  const [heroes, setHeroes] = useState<number[]>([]);
  const [stage, setStageState] = useState<SetupStage>("photos");
  const [palette, setPalette] = useState<{ role: PaletteRole; hex: string }[] | null>(null);
  const [fontFiles, setFontFiles] = useState<Record<string, File>>({});
  const [url, setUrl] = useState("");
  const [pasted, setPasted] = useState("");
  const [note, setNote] = useState("");
  const [dragging, setDragging] = useState(false);
  const [working, setWorking] = useState(false);
  // The text of the owner's text files, read in the browser at step 1, for the colors and fonts they name.
  const [docText, setDocText] = useState("");

  // What the server knows.
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [reads, setReads] = useState<Record<string, CallState>>({});
  const [targets, setTargets] = useState<Record<string, CallState>>({});
  const [evidence, setEvidence] = useState<Record<string, Evidence>>({});
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [chunks, setChunks] = useState<Record<string, ChunkRecord>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});

  useEffect(() => {
    fetch("/api/status")
      .then((r) => r.json())
      .then((d) => setGeneration(d.generation ?? "unreachable"))
      .catch(() => setGeneration("unreachable"));
  }, []);

  // Bumped when an answer or a chat change edits the kit, so posts already made pick it up.
  const [kitVersion, setKitVersion] = useState(0);
  const loadKit = useCallback(async (sid: string) => {
    const kit = await call<Kit>("/api/kit", { sessionId: sid });
    setUploads(kit.uploads);
    setReads(kit.extraction.reads);
    setTargets(kit.extraction.targets);
    setEvidence(Object.fromEntries(kit.evidence.map((e) => [e.uploadId, e.evidence])));
    setChunks(Object.fromEntries(kit.chunks.map((c) => [c.target, c])));
  }, []);

  const setStage = useCallback((sid: string, next: SetupStage) => {
    setStageState(next);
    try {
      sessionStorage.setItem(stageKey(sid), next);
    } catch {}
  }, []);

  // Pick up a session after a reload; sessions last a day on the server.
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = sessionStorage.getItem(SESSION_KEY);
    } catch {}
    if (!saved) return;
    let savedStage: string | null = null;
    try {
      savedStage = sessionStorage.getItem(stageKey(saved));
    } catch {}
    call<Kit>("/api/kit", { sessionId: saved })
      .then((kit) => {
        // Sessions from before the steps, or ones already drafting, go straight to the kit.
        // (Notes are read during the steps now, so a read alone doesn't mean drafting began.)
        const begun = kit.extraction.locked || Object.keys(kit.extraction.targets).length > 0;
        const stageSaved = savedStage === "words" ? "references" : (savedStage as SetupStage | null);
        const next: SetupStage = begun || (!stageSaved && kit.uploads.length) ? "built" : (stageSaved ?? "photos");
        setStageState(next === "photos" && kit.uploads.length ? "colors" : next);
        return loadKit(saved!);
      })
      .then(() => setSessionId(saved))
      .catch(() => {
        try {
          sessionStorage.removeItem(SESSION_KEY);
        } catch {}
      });
  }, [loadKit]);

  const onToken = useCallback((t: string | null) => setToken(t), []);

  /** This tab keeps its kit across reloads; starting over forgets it here and begins again. */
  function startOver() {
    if (!window.confirm("Start a new kit? This one stays saved until it expires, but this tab will forget it.")) return;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {}
    window.location.reload();
  }

  async function start() {
    setError(null);
    setBusy("Starting a session…");
    try {
      const d = await call<{ sessionId: string }>("/api/session", { turnstileToken: token });
      setSessionId(d.sessionId);
      setStage(d.sessionId, "photos");
      try {
        sessionStorage.setItem(SESSION_KEY, d.sessionId);
      } catch {}
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(null);
    }
  }

  // ---------- the extraction calls ----------

  const markRead = (id: string, s: CallState["status"]) => setReads((r) => ({ ...r, [id]: { status: s, attempts: (r[id]?.attempts ?? 0) + (s === "running" ? 1 : 0) } }));
  const markTarget = (t: string, s: CallState["status"]) => setTargets((r) => ({ ...r, [t]: { status: s, attempts: (r[t]?.attempts ?? 0) + (s === "running" ? 1 : 0) } }));

  async function readOne(sid: string, u: Upload) {
    markRead(u.id, "running");
    setFailures((f) => ({ ...f, [u.id]: "" }));
    try {
      const d = await callPatiently<{ evidence: Evidence }>("/api/extract/read", { sessionId: sid, uploadId: u.id });
      setEvidence((e) => ({ ...e, [u.id]: d.evidence }));
      markRead(u.id, "done");
    } catch (e) {
      markRead(u.id, "failed");
      setFailures((f) => ({ ...f, [u.id]: messageOf(e) }));
    }
  }

  async function draftOne(sid: string, target: string) {
    markTarget(target, "running");
    setFailures((f) => ({ ...f, [target]: "" }));
    try {
      const rec = await callPatiently<ChunkRecord>("/api/extract/assemble", { sessionId: sid, target });
      setChunks((c) => ({ ...c, [target]: rec }));
      markTarget(target, "done");
    } catch (e) {
      markTarget(target, "failed");
      setFailures((f) => ({ ...f, [target]: messageOf(e) }));
    }
  }

  async function draftAll(sid: string, skipDone: Record<string, CallState>, only?: (t: string) => boolean) {
    const todo = [...EXTRACT_CHUNKS.map((c) => c.id as string), "conflicts"].filter((t) => skipDone[t]?.status !== "done" && (!only || only(t)));
    if (!todo.length) return;
    // The first call writes the evidence into the prompt cache; the rest read it at a tenth of the price.
    const [first, ...rest] = todo;
    await draftOne(sid, first!);
    await pool(rest, 4, (t) => draftOne(sid, t));
  }

  // Uploads are read the moment they land, a few at a time, while the owner works through the
  // next steps. The queue lives across steps so the last one can wait for all of it.
  const queue = useRef({ slots: READ_AT_ONCE, waiting: [] as (() => void)[], jobs: [] as Promise<void>[], tried: new Set<string>() });
  const readSoon = (sid: string, u: Upload) => {
    const q = queue.current;
    q.tried.add(u.id);
    q.jobs.push(
      (async () => {
        if (q.slots === 0) await new Promise<void>((go) => q.waiting.push(go));
        q.slots--;
        try {
          await readOne(sid, u);
        } finally {
          q.slots++;
          q.waiting.shift()?.();
        }
      })(),
    );
  };
  const sendUpload = async (sid: string, fields: Record<string, string | Blob>, thumb?: Blob) => {
    const d = await sendForm<{ upload: Upload }>("/api/uploads", { sessionId: sid, ...fields });
    if (thumb) setThumbs((t) => ({ ...t, [d.upload.id]: URL.createObjectURL(thumb) }));
    setUploads((u) => [...u, d.upload]);
    // Font files aren't read; posts use them as they are.
    if (d.upload.kind !== "font") readSoon(sid, d.upload);
    return d.upload;
  };
  /** Runs each upload; one that won't go up (an odd format, a refused size) never stops the rest. */
  async function each<T>(list: T[], step: (x: T) => Promise<unknown>): Promise<string[]> {
    const problems: string[] = [];
    for (const x of list) {
      try {
        await step(x);
      } catch (e) {
        problems.push(messageOf(e));
      }
    }
    return problems;
  }
  const savePicks = (sid: string, picks: Record<string, unknown>) => call("/api/session/picks", { sessionId: sid, picks });

  /** Step 1 done: everything goes up and starts being read; photos' colors are sampled and notes read for colors and fonts in the browser. */
  async function submitPhotos() {
    if (!sessionId) return;
    const sid = sessionId;
    setError(null);
    const ids = new Map<File, string>();
    const kept = docs.filter((f) => (purposes[fileKey(f)] ?? guessPurpose(f.name)) !== "skip");
    setDocText((await Promise.all(kept.map((f) => f.text().catch(() => "")))).join("\n"));
    // A logo dropped in with the photos ("tss-logo.png") is still the logo, when the logo slot is empty.
    const logoFile = logo ?? photos.find((p) => /logo/i.test(p.name)) ?? null;
    // The website is the slowest read, so it goes up first and is read while the owner works on.
    const problems = url.trim() && !uploads.some((u) => u.kind === "url") ? await each([url.trim()], (u) => sendUpload(sid, { kind: "url", url: u })) : [];
    problems.push(...await each([...(logoFile ? [logoFile] : []), ...photos.filter((p) => p !== logoFile)], async (f) => {
      const kind = f === logoFile ? "logo" : "image";
      setBusy(kind === "logo" ? `Preparing ${f.name}…` : `Shrinking and uploading ${f.name}…`);
      const { file, colors } = await prepareImage(f, kind, { keepBox });
      const up = await sendUpload(sid, { kind, file, colors: JSON.stringify(colors) }, file);
      ids.set(f, up.id);
    }));
    // Then the words: quick to send, read in the background like the rest.
    const words: Record<string, string | Blob>[] = [
      ...(note.trim() ? [{ kind: "note", text: note }] : []),
      ...(pasted.trim() ? [{ kind: "pasted", text: pasted }] : []),
      ...kept.map((f) => ({ kind: "doc", file: f, purpose: purposes[fileKey(f)] ?? guessPurpose(f.name) })),
      ...(pdf ? [{ kind: "pdf", file: pdf }] : []),
    ];
    if (words.length) setBusy("Sending your notes…");
    problems.push(...(await each(words, (fields) => sendUpload(sid, fields))));
    const heroIds = heroes.map((i) => ids.get(photos[i]!)).filter((x): x is string => !!x);
    if (heroIds.length) problems.push(...(await each([heroIds], (h) => savePicks(sid, { heroes: h }))));
    setBusy(null);
    if (problems.length) setError(problems.join(" "));
    setStage(sid, "colors");
    draftEarly(sid);
  }

  async function submitColors(p: { role: PaletteRole; hex: string }[] | null) {
    if (!sessionId) return;
    setError(null);
    setPalette(p);
    if (p?.length) {
      const problems = await each([p], (x) => savePicks(sessionId, { palette: x }));
      if (problems.length) return setError(problems.join(" "));
    }
    setStage(sessionId, "fonts");
  }

  async function uploadFonts(files: File[]) {
    if (!sessionId) return;
    const sid = sessionId;
    setError(null);
    const fresh = files.filter((f) => !Object.values(fontFiles).some((h) => sameFile(h, f)));
    setBusy("Uploading your fonts…");
    const problems = await each(fresh, async (f) => {
      const up = await sendUpload(sid, { kind: "font", file: f });
      if (up.family) setFontFiles((m) => ({ ...m, [up.family!]: f }));
    });
    setBusy(null);
    if (problems.length) setError(problems.join(" "));
  }

  async function submitFonts(f: { heading: string; body: string } | null) {
    if (!sessionId) return;
    setError(null);
    if (f) {
      const problems = await each([f], (x) => savePicks(sessionId, { fonts: x }));
      if (problems.length) return setError(problems.join(" "));
    }
    setStage(sessionId, "references");
  }

  /**
   * While the owner picks colors, fonts and references, the chunks those picks don't touch are
   * drafted already, so "Build my kit" only waits for the rest (Scott's Dec 6 run sat ~70 s
   * there). Picks land in visual-system (and conflicts weighs everything), so those two wait.
   * Only when every read came back: a failed read is retried at build time, and chunks drafted
   * before it would miss what it found.
   */
  const early = useRef<Promise<void> | null>(null);
  const AFTER_PICKS = new Set(["visual-system", "conflicts"]);
  function draftEarly(sid: string) {
    early.current = (async () => {
      await Promise.all(queue.current.jobs);
      const kit = await call<Kit>("/api/kit", { sessionId: sid }).catch(() => null);
      if (!kit) return;
      const reads = kit.uploads.filter((u) => u.kind !== "font").map((u) => kit.extraction.reads[u.id]?.status);
      if (!reads.length || reads.some((r) => r !== "done")) return;
      await draftAll(sid, kit.extraction.targets, (t) => !AFTER_PICKS.has(t));
    })().catch(() => {});
  }

  /** The last step: everything went up at step 1, so wait for the reads and draft the kit. */
  async function buildKit() {
    if (!sessionId) return;
    setError(null);
    const sid = sessionId;
    setWorking(true);
    try {
      setStage(sid, "built");
      await Promise.all(queue.current.jobs);
      await early.current;
      const all = await call<Kit>("/api/kit", { sessionId: sid }).then((k) => k.uploads).catch(() => uploads);
      if (all.some((u) => u.kind !== "font")) await readAndDraftSteps(sid, all, queue.current.tried);
      else setError("There's nothing to read yet. Add a photo, a file or a few words about the business.");
    } finally {
      setBusy(null);
      setWorking(false);
    }
  }

  async function readAndDraft(sid: string, list: Upload[]) {
    setWorking(true);
    try {
      await readAndDraftSteps(sid, list, new Set());
    } finally {
      setWorking(false);
    }
  }

  async function readAndDraftSteps(sid: string, list: Upload[], tried: Set<string>) {
    const unread = list.filter((u) => u.kind !== "font" && !tried.has(u.id) && reads[u.id]?.status !== "done");
    await pool(unread, READ_AT_ONCE, (u) => readOne(sid, u));
    // One more try for any read that failed (a slow page, a timeout), then draft from what was read.
    let kit = await call<Kit>("/api/kit", { sessionId: sid }).catch(() => null);
    if (!kit) return;
    const retry = list.filter((u) => kit!.extraction.reads[u.id]?.status === "failed" && kit!.extraction.reads[u.id]!.attempts < LIMITS.extractAttempts);
    if (retry.length) {
      await pool(retry, READ_AT_ONCE, (u) => readOne(sid, u));
      kit = await call<Kit>("/api/kit", { sessionId: sid }).catch(() => null);
      if (!kit) return;
    }
    setReads(kit.extraction.reads);
    if (!Object.values(kit.extraction.reads).some((r) => r.status === "done")) {
      setError("None of the uploads could be read, so there's nothing to build from yet.");
      return;
    }
    await draftAll(sid, kit.extraction.targets);
  }

  async function edit(chunk: string, item: number, value: string | null) {
    if (!sessionId) return;
    try {
      const rec = await call<ChunkRecord>("/api/kit/edit", { sessionId, chunk, item, value });
      setChunks((c) => ({ ...c, [chunk]: rec }));
    } catch (e) {
      setError(messageOf(e));
    }
  }

  // ---------- view ----------

  const started = stage === "built";
  const photoReads = uploads.filter((u) => u.kind !== "font");
  const colorSources = useMemo(() => uploads.filter((u) => (u.kind === "logo" || u.kind === "image") && u.colors?.length).map((u) => ({ kind: u.kind as "logo" | "image", colors: u.colors! })), [uploads]);
  const uploadedFonts = useMemo(() => uploads.filter((u) => u.kind === "font" && u.family).map((u) => ({ family: u.family!, file: fontFiles[u.family!] })), [uploads, fontFiles]);
  const roleHex = (r: PaletteRole) => palette?.find((p) => p.role === r)?.hex;
  const tooLong = charCount(note) > LIMITS.messageChars || charCount(pasted) > LIMITS.pastedChars;
  // The gaps step starts once every chunk has finished drafting (or used up its tries).
  const targetIds = [...EXTRACT_CHUNKS.map((c) => c.id as string), "conflicts"];
  const draftingDone =
    targetIds.some((t) => targets[t]?.status === "done") &&
    targetIds.every((t) => targets[t]?.status === "done" || (targets[t]?.status === "failed" && targets[t]!.attempts >= LIMITS.extractAttempts));
  // Uploads that were never read, or drafting that stopped (a reload, a closed tab): offer to carry on.
  const anyRunning = Object.values(reads).some((r) => r?.status === "running") || Object.values(targets).some((t) => t?.status === "running");
  const stalled = started && !busy && !working && !anyRunning && !draftingDone && (uploads.some((u) => u.kind !== "font" && !reads[u.id]) || Object.values(reads).some((r) => r?.status === "done"));
  const labelOf = useMemo(() => Object.fromEntries(uploads.map((u) => [u.id, u.label])), [uploads]);
  const intakeChunks = useMemo<IntakeChunks>(() => {
    const out: IntakeChunks = {};
    for (const rec of Object.values(chunks)) {
      if (rec.target === "conflicts") out.conflicts = { conflicts: rec.conflicts };
      else out[rec.target] = { draft: rec.draft };
    }
    return out;
  }, [chunks]);
  const name = businessNameOf(intakeChunks);

  /** Text files and one PDF join the first step; anything else is named so nothing vanishes. */
  function onDrop(files: File[]): string | null {
    const pdfs = files.filter((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
    const docsIn = files.filter((f) => DOC_FILE.test(f.name));
    if (docsIn.length) setDocs((p) => addFiles(p, docsIn, LIMITS.docCount));
    if (pdfs[0]) setPdf(pdfs[0]);
    const left = files.length - Math.min(1, pdfs.length) - docsIn.length;
    return left > 0 ? `Specs takes photos, a logo, text files (.txt, .md, .json, .css) and one PDF here; fonts come in the Fonts step. ${left} ${left === 1 ? "file was" : "files were"} left out.` : null;
  }
  // Colors and fonts the owner's words name: their text files and typed words now, and what the
  // PDF and website reads found, once those land (they run in the background).
  const notes = useMemo(() => {
    const found = Object.values(evidence).flatMap((e) => e.facts.filter((f) => f.topic === "visual").map((f) => `${f.statement} ${f.quote}`));
    return notesPicks([docText, note, pasted, ...found].join("\n"));
  }, [docText, note, pasted, evidence]);

  return (
    <>
      {!sessionId && (
        <div className="card">
          <dl>
            <dt>Live extraction</dt>
            <dd>{STATE_TEXT[generation] ?? "Checking…"}</dd>
          </dl>
          {generation === "open" && (
            <>
              <p className="muted" style={{ marginTop: "1rem" }}>
                A quick check that you&rsquo;re a person, then you can upload.
              </p>
              <Turnstile siteKey={siteKey} onToken={onToken} />
              <button onClick={start} disabled={!token || !!busy}>
                Start
              </button>
            </>
          )}
        </div>
      )}

      {sessionId && !started && (
        <StepRail stage={stage} reading={stage !== "photos" ? { done: photoReads.filter((u) => reads[u.id]?.status === "done").length, total: photoReads.length } : undefined} />
      )}
      {sessionId && stage === "photos" && (
        <PhotosStep
          logo={logo}
          photos={photos}
          heroes={heroes}
          url={url}
          onUrl={setUrl}
          busy={!!busy}
          blocked={tooLong}
          hasWords={!!(docs.length || pdf || pasted.trim() || note.trim())}
          onLogo={(f) => (setLogo(f), setKeepBox(false))}
          keepBox={keepBox}
          onKeepBox={setKeepBox}
          onPhotos={setPhotos}
          onHeroes={setHeroes}
          onError={setError}
          onOther={onDrop}
          onNext={submitPhotos}
        >
          <h3 className="step-sub">Your words</h3>
          <p className="muted small">Facts and voice come from here: what you sell, prices, hours, how you talk, and any colors or fonts you already use.</p>
          <div
            className={`dropzone ${dragging ? "over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              setError(onDrop([...e.dataTransfer.files]));
            }}
          >
            <p className="dropzone-title">Notes, a brand file or a PDF</p>
            <p className="muted small">
              Up to {LIMITS.docCount} text files and one PDF of up to {LIMITS.pdfPages} pages. Hex codes and font names in them fill in the next two steps.
            </p>
            <div className="dropzone-pick">
              <label htmlFor="docs" className="c-btn ghost">
                Text files
              </label>
              <input id="docs" className="visually-hidden" type="file" accept=".txt,.md,.markdown,.json,.css,.csv,text/plain,text/markdown,application/json,text/css" multiple onChange={(e) => setDocs((p) => addFiles(p, [...(e.target.files ?? [])], LIMITS.docCount))} />
              <label htmlFor="pdf" className="c-btn ghost">
                Choose a PDF
              </label>
              <input id="pdf" className="visually-hidden" type="file" accept="application/pdf" onChange={(e) => setPdf(e.target.files?.[0] ?? null)} />
            </div>
          </div>
          {(docs.length > 0 || pdf) && (
            <ul className="dropped">
              {docs.map((f, i) => {
                const purpose = purposes[fileKey(f)] ?? guessPurpose(f.name);
                return (
                  <li key={fileKey(f)}>
                    <span className={purpose === "skip" ? "muted" : ""}>{f.name}</span>
                    <span className="purpose" role="radiogroup" aria-label={`What ${f.name} is for`}>
                      {(["facts", "voice", "skip"] as const).map((p) => (
                        <button key={p} type="button" role="radio" aria-checked={purpose === p} className={`c-chip ${purpose === p ? "on" : ""}`} onClick={() => setPurposes((m) => ({ ...m, [fileKey(f)]: p }))}>
                          {PURPOSE_TEXT[p]}
                        </button>
                      ))}
                    </span>
                    <button type="button" className="quiet" aria-label={`Remove ${f.name}`} onClick={() => setDocs((ds) => ds.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </li>
                );
              })}
              {pdf && (
                <li>
                  <span>{pdf.name}</span>
                  <button type="button" className="quiet" aria-label={`Remove ${pdf.name}`} onClick={() => setPdf(null)}>
                    Remove
                  </button>
                </li>
              )}
            </ul>
          )}
          {docs.some((f) => (purposes[fileKey(f)] ?? guessPurpose(f.name)) === "skip") && <p className="muted small">Files marked Leave out aren&rsquo;t uploaded. Prompts written for an image tool start there, since they aren&rsquo;t about your business.</p>}

          <label htmlFor="pasted">Or paste text from your site</label>
          <textarea id="pasted" value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="Your About page, a menu, a product description…" />
          <p className="counter">
            {charCount(pasted)} / {LIMITS.pastedChars}
          </p>

          <label htmlFor="note">Anything else?</label>
          <textarea id="note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="We're a family bakery, 30 years in Calumet." />
          <p className="counter">
            {charCount(note)} / {LIMITS.messageChars}
          </p>

        </PhotosStep>
      )}
      {sessionId && stage === "colors" && <ColorsStep sources={colorSources} fromNotes={notes.hexes} busy={!!busy} onDone={submitColors} />}
      {sessionId && stage === "fonts" && (
        <FontsStep
          colors={{ bg: roleHex("background") ?? "#F5F3EF", text: roleHex("text") ?? "#141414", head: roleHex("headings") ?? roleHex("text") ?? "#141414", accent: roleHex("accent") ?? null }}
          name=""
          uploaded={uploadedFonts}
          fromNotes={{ heading: notes.heading, body: notes.body, unknown: notes.unknownFonts }}
          busy={!!busy}
          onUpload={uploadFonts}
          onDone={submitFonts}
        />
      )}
      {sessionId && stage === "references" && <ReferencesStep sessionId={sessionId} onBack={() => setStage(sessionId, "fonts")} onDone={buildKit} />}

      {busy && <Working kind="reading" lead={busy} />}
      {error && <p className="error">{error}</p>}
      {stalled && sessionId && (
        <div className="card resume">
          <p>Your uploads are here, but the kit stopped before it was finished.</p>
          {Object.values(failures).find(Boolean) && <p className="muted small">Why: {Object.values(failures).find(Boolean)}</p>}
          <button onClick={() => readAndDraft(sessionId, uploads)}>Keep building</button>
        </div>
      )}

      {started && (
        <>
          <div className="reveal-head">
            <h2 className="reveal-title">
              {name ? `Here's ${name},` : "Here's your brand,"} <span>as your files describe it.</span>
            </h2>
            <button type="button" className="c-btn ghost" onClick={startOver} disabled={working}>
              Start a new kit
            </button>
          </div>
          {!draftingDone && (
            <ReadingFinds
              uploads={uploads}
              reads={reads}
              evidence={evidence}
              thumbs={thumbs}
              drafting={targetIds.filter((t) => targets[t]?.status === "done").length}
              draftTotal={targetIds.length}
            />
          )}
          <div className="reveal">
          <aside className="card reveal-files">
          <p className="eyebrow">Your materials</p>
          <div className="uploads">
            {uploads.map((u) => (
              <div className="upload-row" key={u.id}>
                <div>
                  <strong>{u.label}</strong> <span className="muted">· {KIND_NAME[u.kind]}</span>
                  {u.colors && u.colors.length > 0 && (
                    <div className="swatches" title="Colors sampled from the pixels">
                      {u.colors.map((c) => (
                        <span key={c.hex} className="swatch" style={{ background: c.hex }} title={`${c.hex} · ${Math.round(c.share * 100)}%`} />
                      ))}
                    </div>
                  )}
                  {evidence[u.id] && <p className="muted small">{evidence[u.id]!.summary}</p>}
                  {failures[u.id] && <p className="error small">{failures[u.id]}</p>}
                </div>
                {u.kind === "font" ? <span className="status done">Used in posts</span> : <span className={`status ${reads[u.id]?.status ?? "waiting"}`}>{statusText(reads[u.id])}</span>}
              </div>
            ))}
          </div>
          </aside>
          <BrandBoard chunks={intakeChunks} targets={targets} />
          </div>
          <details className="card kit-details">
          <summary>See every kit item and where it came from</summary>
          <p className="muted">Each item shows the upload it came from. Edit or delete anything that&rsquo;s wrong.</p>
          {[...EXTRACT_CHUNKS, { id: "conflicts" as const, title: "Where your uploads disagree" }].map((c) => (
            <ChunkCard
              key={c.id}
              title={c.title}
              state={targets[c.id]}
              record={chunks[c.id]}
              failure={failures[c.id]}
              onRetry={sessionId ? () => draftOne(sessionId, c.id) : undefined}
              onEdit={(i, v) => edit(c.id, i, v)}
            />
          ))}
          <p className="muted small">Uploads cited: {Object.values(labelOf).join(", ")}</p>
          </details>
          {sessionId && draftingDone && (
            <Intake
              sessionId={sessionId}
              chunks={intakeChunks} onKitChanged={() => {
                setKitVersion((v) => v + 1);
                return loadKit(sessionId).catch(() => {});
              }}
            />
          )}
          {sessionId && draftingDone && <MakePosts sessionId={sessionId} kitVersion={kitVersion} />}
        </>
      )}
    </>
  );
}

function statusText(s?: CallState) {
  if (!s) return "Waiting";
  if (s.status === "running") return "Reading…";
  if (s.status === "done") return "Read";
  return s.attempts >= LIMITS.extractAttempts ? "Couldn't read" : "Failed";
}

function ChunkCard(props: {
  title: string;
  state?: CallState;
  record?: ChunkRecord;
  failure?: string;
  onRetry?: () => void;
  onEdit: (item: number, value: string | null) => void;
}) {
  const { title, state, record, failure, onRetry, onEdit } = props;
  const canRetry = state?.status === "failed" && state.attempts < LIMITS.extractAttempts && onRetry;
  return (
    <section className={`card chunk ${record ? "landed" : ""}`}>
      <header className="chunk-head">
        <h3>{title}</h3>
        {record && record.target !== "conflicts" && <span className={`confidence ${record.draft.confidence}`}>{record.draft.confidence}</span>}
        {!record && <span className={`status ${state?.status ?? "waiting"}`}>{state?.status === "running" ? "Drafting…" : state?.status === "failed" ? "Failed" : "Waiting"}</span>}
      </header>
      {failure && <p className="error small">{failure}</p>}
      {canRetry && <button onClick={onRetry}>Try again</button>}
      {record?.target === "conflicts" &&
        (record.conflicts.length ? (
          <ul className="items">
            {record.conflicts.map((c, i) => (
              <li key={i}>
                <strong>{c.about}</strong>
                <ul>
                  {c.sides.map((s, j) => (
                    <li key={j}>
                      {s.says} <SourceTag upload={s.source.upload} location={s.source.location} />
                    </li>
                  ))}
                </ul>
                <p className="muted small">{c.suggestion}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None found.</p>
        ))}
      {record && record.target !== "conflicts" && (
        <>
          <p className="muted small">{record.draft.summary}</p>
          <ul className="items">
            {record.draft.items.map((item, i) => (
              <ItemRow key={`${i}-${item.label}-${item.value}`} item={item} onSave={(v) => onEdit(i, v)} onDelete={() => onEdit(i, null)} />
            ))}
          </ul>
          {record.draft.missing.length > 0 && (
            <p className="small">
              <strong>Not in your uploads:</strong> {record.draft.missing.join("; ")}
            </p>
          )}
          {record.warnings.map((w) => (
            <p key={w} className="small muted">
              ⚠ {w}
            </p>
          ))}
        </>
      )}
    </section>
  );
}

function ItemRow({ item, onSave, onDelete }: { item: Item; onSave: (v: string) => void; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.value);
  const hexes = item.value.match(HEX) ?? [];
  return (
    <li className="item">
      <div className="item-label">
        {item.label}
        {item.confidence !== "high" && !item.edited && <span className={`confidence ${item.confidence}`}>{item.confidence}</span>}
        {item.edited && <span className="confidence high">edited</span>}
      </div>
      {editing ? (
        <>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} />
          <p className="counter">
            {charCount(draft)} / {LIMITS.messageChars}
          </p>
          <div className="row">
            <button onClick={() => (onSave(draft), setEditing(false))} disabled={!draft.trim() || charCount(draft) > LIMITS.messageChars}>
              Save
            </button>
            <button className="quiet" onClick={() => (setDraft(item.value), setEditing(false))}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <div className="item-value">
          {hexes.map((h) => (
            <span key={h} className="swatch" style={{ background: h }} />
          ))}
          {item.value}
        </div>
      )}
      {item.why && <div className="small muted">Why: {item.why}</div>}
      <div className="sources">
        {item.edited ? <span className="source">you</span> : item.sources.map((s, j) => <SourceTag key={j} upload={s.upload} location={s.location} />)}
      </div>
      {!editing && (
        <div className="row">
          <button className="quiet" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button className="quiet" onClick={onDelete}>
            Delete
          </button>
        </div>
      )}
    </li>
  );
}

function SourceTag({ upload, location }: { upload: string; location: string }) {
  return (
    <span className="source" title={location}>
      {upload} · {location}
    </span>
  );
}
