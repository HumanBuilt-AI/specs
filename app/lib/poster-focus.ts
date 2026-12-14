// Which finished painted output (poster, story, Instagram post) is on screen, so Ask Specs can send a
// change meant for it ("make the headline bigger") to that output instead of the kit (Dec 14). The
// newest finished one wins. Plain module state plus a window event: the chat and the poster cards
// live in different parts of the build page.
"use client";

export type OpenPoster = { postId: string; label: string };

const EDIT_EVENT = "specs:poster-edit";
let open: OpenPoster | null = null;

export function setOpenPoster(p: OpenPoster) {
  open = p;
}

export function clearOpenPoster(postId: string) {
  if (open?.postId === postId) open = null;
}

export function openPoster(): OpenPoster | null {
  return open;
}

/** Hands the owner's words to the poster card showing that post. */
export function sendPosterEdit(postId: string, ask: string) {
  window.dispatchEvent(new CustomEvent(EDIT_EVENT, { detail: { postId, ask } }));
}

/** A poster card listens for changes meant for it. Returns the unsubscribe. */
export function onPosterEdit(postId: string, fn: (ask: string) => void): () => void {
  const listen = (e: Event) => {
    const d = (e as CustomEvent<{ postId: string; ask: string }>).detail;
    if (d?.postId === postId) fn(d.ask);
  };
  window.addEventListener(EDIT_EVENT, listen);
  return () => window.removeEventListener(EDIT_EVENT, listen);
}
