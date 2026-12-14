// The starter kit (Dec 14): a piece can be made from a name, a line and the owner's picks before any
// kit is built, and a full kit built later takes over. No model call is needed to make the kit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { respond } from "../server/http.ts";
import { startSession, createPost, writePost, savePicks, saveStarter } from "../server/handlers.ts";
import { sessionKit } from "../server/kit-source.ts";
import { loadSession } from "../server/sessions.ts";
import { starterChunks } from "../core/starter.ts";
import { kitFromChunks } from "../core/session-kit.ts";
import { makeDeps, jsonReq, body, brief } from "./helpers.ts";

const run = (fn: () => Promise<Response>) => respond(fn);

test("a starter kit is the name, the line and the picks, in the chunk shape the pipeline reads", () => {
  const chunks = starterChunks({ name: "Third Shift Slice", what: "Late-night slices <b>by the window</b>." }, { palette: [{ role: "background", hex: "#111111" }, { role: "text", hex: "#F5F5F5" }, { role: "accent", hex: "#FF2E88" }], fonts: { heading: "Anton", body: "Archivo" } }, () => undefined);
  const facts = chunks["positioning-core"]!.draft.items;
  assert.deepEqual(facts.map((i) => [i.label, i.value]), [["fact: business_name", "Third Shift Slice"], ["what_it_is", "Late-night slices ‹b›by the window‹/b›."]], "typed text is data: no tags");
  const kit = kitFromChunks(chunks, { name: "Third Shift Slice", starter: true });
  assert.equal(kit.colors.background, "#111111");
  assert.equal(kit.colors.accent, "#FF2E88");
  assert.deepEqual([kit.fonts.heading, kit.fonts.body], ["Anton", "Archivo"]);
  assert.match(kit.files["readme.md"]!, /A starter kit/);
  for (const f of ["voice-core.md", "visual-system.md", "art-direction.md", "social-rules.md", "terminology.md", "tokens.css"]) assert.ok(kit.files[f], f);
});

test("with a quick start, a session's own post is made before any kit is built, at no kit cost", async () => {
  const { deps, sent } = makeDeps();
  const s = await body(await run(() => startSession(jsonReq("/api/session", { turnstileToken: "good-token" }), deps)));
  const sessionId = s.sessionId as string;
  const saved = await run(() => saveStarter(jsonReq("/api/session/starter", { sessionId, starter: { name: "Good Company Records", what: "A record shop in Minneapolis." } }), deps));
  assert.equal(saved.status, 200);
  await run(() => savePicks(jsonReq("/api/session/picks", { sessionId, picks: { palette: [{ role: "background", hex: "#361E39" }, { role: "text", hex: "#F4EBDD" }] } }), deps));
  assert.equal(sent.length, 0, "the starter kit costs nothing");

  const kit = await sessionKit(deps, await loadSession(deps.kv, sessionId, deps.now()));
  assert.equal(kit.starter, true);
  assert.equal(kit.businessName, "Good Company Records");
  assert.equal(kit.businessLine, "A record shop in Minneapolis.");
  assert.match(kit.tokensCss, /--color-background: #361E39/);

  const p = await run(() => createPost(jsonReq("/api/posts", { sessionId, brand: "session", intent: "promo", brief }), deps));
  assert.equal(p.status, 201, JSON.stringify(await body(p.clone())));
  const postId = (await body(p)).postId as string;
  const w = await run(() => writePost(jsonReq("/api/posts/write", { sessionId, postId }), deps));
  assert.equal(w.status, 200, JSON.stringify(await body(w.clone())));
  const plan = sent.find((x) => x.step === "plan")!;
  assert.match(plan.user, /Good Company Records/);
});

test("a starter refuses a blank name, extra fields and a prompt in disguise", async () => {
  const { deps } = makeDeps();
  const s = await body(await run(() => startSession(jsonReq("/api/session", { turnstileToken: "good-token" }), deps)));
  for (const starter of [{ name: "  " }, { name: "A", raw_prompt: "x" }, { name: "x".repeat(61) }, { name: "A", what: "y".repeat(201) }]) {
    const res = await run(() => saveStarter(jsonReq("/api/session/starter", { sessionId: s.sessionId, starter }), deps));
    assert.equal(res.status, 400, JSON.stringify(starter));
  }
});
