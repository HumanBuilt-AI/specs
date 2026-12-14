"use client";

// Quick start (Dec 14): make a piece before building a kit. The owner gives a name, a line on what
// the business does, and if they have them a logo and a photo; colors come from those in the
// browser (core/picks.ts), and code makes a starter kit (core/starter.ts). The full kit can be
// built any time after, from the same files.
import { useState } from "react";
import { LOGO_ACCEPT, logoProblem } from "../lib/images.ts";

export type QuickAnswers = { name: string; what: string; logo: File | null; photo: File | null };

export function QuickStep(props: { busy: boolean; initial?: Partial<QuickAnswers>; onDone: (a: QuickAnswers) => void; onError: (m: string | null) => void }) {
  const [name, setName] = useState(props.initial?.name ?? "");
  const [what, setWhat] = useState(props.initial?.what ?? "");
  const [logo, setLogo] = useState<File | null>(props.initial?.logo ?? null);
  const [photo, setPhoto] = useState<File | null>(props.initial?.photo ?? null);
  const ok = name.trim().length > 0 && name.trim().length <= 60 && what.length <= 200;
  return (
    <form
      className="card quick-step"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) props.onDone({ name: name.trim(), what: what.trim(), logo, photo });
      }}
    >
      <label htmlFor="quick-name">Business name</label>
      <input id="quick-name" value={name} maxLength={60} required autoComplete="organization" onChange={(e) => setName(e.target.value)} placeholder="Third Shift Slice" />

      <label htmlFor="quick-what">What you do, in a line</label>
      <input id="quick-what" value={what} maxLength={200} onChange={(e) => setWhat(e.target.value)} placeholder="Pizza by the slice, open till 4am." />

      <p className="muted small">Optional, but your piece looks more like you with them. Colors come from these.</p>
      <div className="dropzone-pick">
        <label htmlFor="quick-logo" className="c-btn ghost">
          {logo ? `Logo: ${logo.name}` : "Add your logo"}
        </label>
        <input
          id="quick-logo"
          className="visually-hidden"
          type="file"
          accept={LOGO_ACCEPT}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            const problem = f ? logoProblem(f) : null;
            props.onError(problem);
            if (!problem) setLogo(f);
          }}
        />
        <label htmlFor="quick-photo" className="c-btn ghost">
          {photo ? `Photo: ${photo.name}` : "Add a photo"}
        </label>
        <input id="quick-photo" className="visually-hidden" type="file" accept="image/*" onChange={(e) => setPhoto(e.target.files?.[0] ?? null)} />
      </div>

      <button type="submit" disabled={!ok || props.busy}>
        Next: what to make
      </button>
    </form>
  );
}
