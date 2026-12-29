/* The film picker's back end.

   Two kinds of caller, each with its own key:
   - people  sign in with a personal code, then add films and ask for renders
   - the PC  asks for work with the machine key; nothing ever connects to it

   Without the three COHORT_ settings the whole API stays shut. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const PART = 4_000_000; // Netlify takes about 4.5 MB of binary per request
const SLOTS = 6;
const MAX_STILLS = 240;
const MAX_FILM = 60_000_000;
const MAX_FILMS = 60;
const MAX_VIDEO = 600_000_000;
const MAX_WAITING = 3;
const KEEP_RENDERS = 12;
const SESSION_DAYS = 30;
const QUALITY = ["preview", "full"];
const LIVE = ["preparing", "rendering", "uploading"];
const OVER = ["done", "failed", "cancelled"];

const sha = (s) => createHash("sha256").update(s).digest("hex");
const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
const bytes = (body, type) =>
  new Response(body, { headers: { "content-type": type, "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
class Refuse extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const need = (ok, message, status = 400) => { if (!ok) throw new Refuse(status, message); };
const whole = (n, lo, hi) => Number.isInteger(n) && n >= lo && n <= hi;
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

const body = async (request) => {
  need(Number(request.headers.get("content-length") || 0) < 100_000, "That's too large.", 413);
  try { const b = await request.json(); need(b && typeof b === "object", "Expected JSON."); return b; }
  catch (e) { if (e instanceof Refuse) throw e; throw new Refuse(400, "Expected JSON."); }
};
const binary = async (request, expected) => {
  need(expected <= PART, "That part is too large.", 413);
  const data = await request.arrayBuffer();
  need(data.byteLength === expected, "That part arrived incomplete.");
  return data;
};
const partCount = (size) => Math.ceil(size / PART);
const partSize = (size, n) => Math.min(PART, size - n * PART);

/* ---------------------------- who is asking ---------------------------- */

const settings = (env) => {
  const secret = env("COHORT_SECRET"), machine = env("COHORT_MACHINE_HASH");
  let people = null;
  try { people = JSON.parse(env("COHORT_PEOPLE")); } catch { /* not set up */ }
  need(secret?.length >= 32 && /^[0-9a-f]{64}$/.test(machine || "") && people && Object.keys(people).length, "This page isn't set up yet.", 503);
  return { secret, machine, people };
};
const seal = (s, name, until) =>
  createHmac("sha256", s.secret).update(`${name}\n${until}\n${s.people[name]}`).digest("base64url");
const cookie = (value, age) => `cohort=${value}; Path=/api/cohort; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;

const personOf = (request, s) => {
  const raw = /(?:^|;\s*)cohort=([^;]+)/.exec(request.headers.get("cookie") || "")?.[1];
  const [n, until, mac] = (raw || "").split(".");
  if (!mac) return null;
  const name = Buffer.from(n, "base64url").toString();
  if (!Object.hasOwn(s.people, name) || !(Number(until) > Date.now())) return null;
  return same(mac, seal(s, name, until)) ? name : null;
};

/* ------------------------------- storage ------------------------------- */

const read = (store, key) => store.get(key, { type: "json" });
const names = async (store, prefix) => (await store.list({ prefix })).blobs.map((b) => b.key.slice(prefix.length));
const wipe = async (store, prefix) => { for (const k of await names(store, prefix)) await store.delete(prefix + k); };

const newId = () => Date.now().toString(36).padStart(9, "0") + randomBytes(5).toString("hex"); // sorts by age
const goodId = (id) => { need(/^[0-9a-z]{19}$/.test(id || ""), "No such thing.", 404); return id; };

const renderOf = async (store, id) => {
  const [ask, state, stop] = await Promise.all([read(store, `asks/${id}`), read(store, `states/${id}`), read(store, `stops/${id}`)]);
  if (!ask) return null;
  const r = { ...ask, status: "waiting", ...state };
  if (stop && !OVER.includes(r.status)) r.stopping = true;
  return r;
};

/* The PC may be off, so a waiting render is cancelled here and a running one by the PC. */
const finish = async (store, id, state) => {
  await store.setJSON(`states/${id}`, state);
  await store.delete(`open/${id}`);
  await store.delete(`stops/${id}`);
};

const tidy = async (store) => {
  const open = await names(store, "open/");
  const old = (await names(store, "asks/")).sort().reverse().slice(KEEP_RENDERS).filter((id) => !open.includes(id));
  for (const id of old) {
    await wipe(store, `videos/${id}/`);
    for (const k of ["states", "stops", "asks"]) await store.delete(`${k}/${id}`);
  }
};

/* -------------------------------- people ------------------------------- */

const people = {
  "GET films": async ({ store }) => {
    const films = (await Promise.all((await names(store, "films/")).map((id) => read(store, `films/${id}`)))).filter((f) => f?.ready);
    return json({ films: films.sort((a, b) => (a.id < b.id ? 1 : -1)).map(({ sizes, ready, ...f }) => ({ ...f, stills: sizes.length })) });
  },

  "POST films": async ({ store, request, me }) => {
    const b = await body(request);
    const name = clean(b.name, 80);
    need(name, "Give the film a name.");
    need(Array.isArray(b.sizes) && b.sizes.length >= 12 && b.sizes.length <= MAX_STILLS && b.sizes.every((n) => whole(n, 200, 2_000_000)), "Those stills don't look right.");
    need(whole(b.width, 64, 1920) && whole(b.height, 64, 1920), "Those stills don't look right.");
    const size = b.sizes.reduce((a, n) => a + n, 0);
    need(size <= MAX_FILM, "That film's stills are too large.", 413);
    need((await names(store, "films/")).length < MAX_FILMS, "The shelf is full. Remove a film first.", 409);
    const film = { id: newId(), name, start: Math.max(0, Math.round(Number(b.start) * 100) / 100 || 0), width: b.width, height: b.height, sizes: b.sizes, size, by: me, at: Date.now(), ready: false };
    await store.setJSON(`films/${film.id}`, film);
    return json({ id: film.id, part: PART, parts: partCount(size) }, 201);
  },

  "PUT films/:id/parts/:n": async ({ store, request, id, n }) => {
    const film = await read(store, `films/${id}`);
    need(film && !film.ready, "That film isn't waiting for stills.", 409);
    need(whole(n, 0, partCount(film.size) - 1), "No such part.");
    await store.set(`stills/${id}/${n}`, await binary(request, partSize(film.size, n)));
    return json({ ok: true });
  },

  "PUT films/:id/poster": async ({ store, request, id }) => {
    const film = await read(store, `films/${id}`);
    need(film && !film.ready, "That film isn't waiting for stills.", 409);
    const data = await request.arrayBuffer(), head = new Uint8Array(data, 0, Math.min(3, data.byteLength));
    need(data.byteLength <= 200_000 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff, "That picture doesn't look right.");
    await store.set(`posters/${id}`, data);
    return json({ ok: true });
  },

  "POST films/:id/ready": async ({ store, id }) => {
    const film = await read(store, `films/${id}`);
    need(film, "No such film.", 404);
    const have = await names(store, `stills/${id}/`);
    need(have.length === partCount(film.size) && (await store.getMetadata(`posters/${id}`)), "Some stills are missing. Try adding the film again.", 409);
    await store.setJSON(`films/${id}`, { ...film, ready: true });
    return json({ ok: true });
  },

  "GET films/:id/poster": async ({ store, id }) => {
    const data = await store.get(`posters/${id}`, { type: "arrayBuffer" });
    need(data, "No such film.", 404);
    return bytes(data, "image/jpeg");
  },

  "DELETE films/:id": async ({ store, id }) => {
    for (const r of await names(store, "open/")) {
      need(!(await read(store, `asks/${r}`))?.films.some((f) => f.id === id), "A render still needs that film.", 409);
    }
    await store.delete(`films/${id}`);
    await store.delete(`posters/${id}`);
    await wipe(store, `stills/${id}/`);
    return json({ ok: true });
  },

  "GET renders": async ({ store }) => {
    const ids = (await names(store, "asks/")).sort().reverse().slice(0, KEEP_RENDERS);
    const [machine, ...renders] = await Promise.all([read(store, "machine"), ...ids.map((id) => renderOf(store, id))]);
    return json({ now: Date.now(), machine, renders: renders.filter(Boolean) });
  },

  "POST renders": async ({ store, request, me }) => {
    const b = await body(request);
    need(Array.isArray(b.films) && b.films.length === SLOTS, "Pick six films.");
    need(QUALITY.includes(b.quality), "Pick preview or full quality.");
    const films = await Promise.all(b.films.map((id) => read(store, `films/${goodId(id)}`)));
    need(films.every((f) => f?.ready), "One of those films is gone. Pick another.", 409);
    need((await names(store, "open/")).length < MAX_WAITING, "Three renders are already lined up. Wait for one, or cancel one.", 409);
    const ask = { id: newId(), films: films.map(({ id, name }) => ({ id, name })), quality: b.quality, by: me, at: Date.now() };
    await store.setJSON(`asks/${ask.id}`, ask);
    await store.setJSON(`open/${ask.id}`, 1);
    await tidy(store);
    return json({ id: ask.id }, 201);
  },

  "POST renders/:id/cancel": async ({ store, id }) => {
    const r = await renderOf(store, id);
    need(r, "No such render.", 404);
    if (r.status === "waiting") await finish(store, id, { status: "cancelled", ended: Date.now() });
    else if (LIVE.includes(r.status)) await store.setJSON(`stops/${id}`, 1);
    return json({ ok: true });
  },

  "GET renders/:id/parts/:n": async ({ store, id, n }) => {
    const data = await store.get(`videos/${id}/${n}`, { type: "arrayBuffer" });
    need(data, "No such video.", 404);
    return bytes(data, "application/octet-stream");
  },
};

/* -------------------------------- the PC ------------------------------- */

const pc = {
  "POST machine/next": async ({ store, request }) => {
    const b = await body(request);
    await store.setJSON("machine", { seen: Date.now(), blender: clean(b.blender, 40) });
    for (const id of (await names(store, "open/")).sort()) {
      const r = await renderOf(store, id);
      if (!r || OVER.includes(r.status)) { await store.delete(`open/${id}`); continue; }
      if (r.stopping) { await finish(store, id, { status: "cancelled", ended: Date.now() }); continue; }
      const films = await Promise.all(r.films.map((f) => read(store, `films/${f.id}`)));
      if (!films.every((f) => f?.ready)) { await finish(store, id, { status: "failed", note: "One of the films was removed.", ended: Date.now() }); continue; }
      return json({ render: { id, quality: r.quality, films: films.map(({ id, name, sizes, size, width, height }) => ({ id, name, sizes, size, width, height, part: PART })) } });
    }
    return json({ render: null });
  },

  "GET machine/films/:id/parts/:n": async ({ store, id, n }) => {
    const data = await store.get(`stills/${id}/${n}`, { type: "arrayBuffer" });
    need(data, "No such part.", 404);
    return bytes(data, "application/octet-stream");
  },

  "POST machine/renders/:id": async ({ store, request, id }) => {
    const b = await body(request), r = await renderOf(store, id);
    need(r, "No such render.", 404);
    if (OVER.includes(r.status)) return json({ stop: true });
    need([...LIVE, ...OVER].includes(b.status), "Unknown status.");
    const now = Date.now();
    await store.setJSON("machine", { ...(await read(store, "machine")), seen: now });
    const state = { status: b.status, began: r.began || now, beat: now, frame: whole(b.frame, 0, 100_000) ? b.frame : r.frame || 0, frames: whole(b.frames, 1, 100_000) ? b.frames : r.frames || 0, firstFrame: b.status === "preparing" ? undefined : r.firstFrame, note: clean(b.note, 200) };
    if (state.status === "rendering" && !state.firstFrame) state.firstFrame = { at: now, frame: state.frame };
    if (b.status === "done") {
      need(whole(b.size, 1, MAX_VIDEO) && (await names(store, `videos/${id}/`)).length === partCount(b.size), "The video isn't all here.", 409);
      state.video = { size: b.size, parts: partCount(b.size) };
    }
    if (OVER.includes(b.status)) await finish(store, id, { ...state, ended: now });
    else await store.setJSON(`states/${id}`, state);
    return json({ stop: Boolean(r.stopping) });
  },

  "PUT machine/renders/:id/parts/:n": async ({ store, request, id, n, url }) => {
    const size = Number(url.searchParams.get("size")), r = await renderOf(store, id);
    need(r && !OVER.includes(r.status), "That render is over.", 409);
    need(whole(size, 1, MAX_VIDEO) && whole(n, 0, partCount(size) - 1), "No such part.");
    await store.set(`videos/${id}/${n}`, await binary(request, partSize(size, n)));
    return json({ ok: true });
  },
};

/* -------------------------------- routing ------------------------------ */

const match = (table, method, path) => {
  for (const [route, run] of Object.entries(table)) {
    const [m, pattern] = route.split(" "), a = pattern.split("/"), p = path.split("/");
    if (m !== method || a.length !== p.length) continue;
    if (!a.every((part, i) => part[0] === ":" || part === p[i])) continue;
    const got = {};
    a.forEach((part, i) => { if (part === ":id") got.id = goodId(p[i]); if (part === ":n") { need(/^\d{1,4}$/.test(p[i]), "No such part.", 404); got.n = Number(p[i]); } });
    return { run, ...got };
  }
  return null;
};

export async function handle(request, { store, env }) {
  try {
    const s = settings(env), url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/cohort\/?/, "").replace(/\/$/, ""), { method } = request;

    if (path.startsWith("machine/")) {
      const key = /^Bearer (\S{20,200})$/.exec(request.headers.get("authorization") || "")?.[1];
      need(key && same(sha(key), s.machine), "Wrong machine key.", 401);
      const hit = match(pc, method, path);
      need(hit, "No such thing.", 404);
      return await hit.run({ store, request, url, ...hit });
    }

    /* Browsers can't add this header across sites without asking first, and are never told yes. */
    if (method !== "GET") need(request.headers.get("x-cohort") === "1", "That didn't come from the page.", 403);

    if (path === "session" && method === "POST") {
      const code = clean((await body(request)).code, 200), hash = sha(code);
      let me = null;
      for (const [name, want] of Object.entries(s.people)) if (same(hash, want)) me = name;
      need(me, "That code isn't right.", 401);
      const until = Date.now() + SESSION_DAYS * 864e5;
      return json({ me }, 200, { "set-cookie": cookie(`${Buffer.from(me).toString("base64url")}.${until}.${seal(s, me, until)}`, SESSION_DAYS * 86400) });
    }
    if (path === "session" && method === "DELETE") return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });

    const me = personOf(request, s);
    need(me, "Sign in first.", 401);
    if (path === "session" && method === "GET") return json({ me });
    const hit = match(people, method, path);
    need(hit, "No such thing.", 404);
    return await hit.run({ store, request, url, me, ...hit });
  } catch (e) {
    if (e instanceof Refuse) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Something broke on the site. Try again." }, 500);
  }
}
