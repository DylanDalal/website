/* node --test netlify/cohort/api.test.mjs */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { handle, PART } from "./api.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const memory = () => {
  const m = new Map();
  return {
    m,
    get: async (k, { type }) => { const v = m.get(k); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
    set: async (k, v) => void m.set(k, v),
    setJSON: async (k, v) => void m.set(k, JSON.stringify(v)),
    getMetadata: async (k) => (m.has(k) ? { etag: "x" } : null),
    delete: async (k) => void m.delete(k),
    list: async ({ prefix }) => ({ blobs: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
  };
};
const KEY = "machine-key-machine-key-machine-key";
const setup = () => {
  const store = memory(), vars = { COHORT_SECRET: "s".repeat(40), COHORT_MACHINE_HASH: sha(KEY), COHORT_PEOPLE: JSON.stringify({ Dylan: sha("dylan-code"), "Zoë Q.": sha("zoe-code") }) };
  const call = async (method, path, { json, data, cookie, key, page = true, headers = {} } = {}) => {
    const r = await handle(new Request(`https://x.test/api/cohort/${path}`, { method, body: json ? JSON.stringify(json) : data, headers: { ...(page && method !== "GET" ? { "x-cohort": "1" } : {}), ...(cookie ? { cookie } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } }), { store, env: (n) => vars[n] });
    return { status: r.status, cookie: r.headers.get("set-cookie")?.split(";")[0], body: r.headers.get("content-type") === "application/json" ? await r.json() : await r.arrayBuffer() };
  };
  return { store, vars, call, login: async (code = "dylan-code") => (await call("POST", "session", { json: { code } })).cookie };
};
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const addFilm = async (call, cookie, name = "Film", sizes = Array(20).fill(500)) => {
  const { body } = await call("POST", "films", { cookie, json: { name, start: 1.5, width: 960, height: 540, sizes } });
  const size = sizes.reduce((a, b) => a + b, 0);
  for (let n = 0; n < body.parts; n++) assert.equal((await call("PUT", `films/${body.id}/parts/${n}`, { cookie, data: new Uint8Array(Math.min(PART, size - n * PART)) })).status, 200);
  await call("PUT", `films/${body.id}/poster`, { cookie, data: JPEG });
  assert.equal((await call("POST", `films/${body.id}/ready`, { cookie })).status, 200);
  return body.id;
};

test("shut until it is set up", async () => {
  for (const name of ["COHORT_SECRET", "COHORT_MACHINE_HASH", "COHORT_PEOPLE"]) {
    const t = setup(); delete t.vars[name];
    assert.equal((await t.call("GET", "films")).status, 503);
    assert.equal((await t.call("POST", "machine/next", { json: {}, key: KEY })).status, 503);
  }
  const t = setup(); t.vars.COHORT_PEOPLE = "{}";
  assert.equal((await t.call("GET", "films")).status, 503);
});

test("only people with a code get in, and removing them ends their sign-in", async () => {
  const t = setup();
  assert.equal((await t.call("POST", "session", { json: { code: "nope" } })).status, 401);
  for (const [m, p] of [["GET", "films"], ["GET", "renders"], ["POST", "films"], ["POST", "renders"]]) assert.equal((await t.call(m, p, m === "POST" ? { json: {} } : {})).status, 401);
  const cookie = await t.login(), zoe = await t.login("zoe-code");
  assert.deepEqual((await t.call("GET", "session", { cookie })).body, { me: "Dylan" });
  assert.deepEqual((await t.call("GET", "session", { cookie: zoe })).body, { me: "Zoë Q." });
  const [n, until, mac] = cookie.slice(7).split(".");
  for (const bad of [`${n}.${Number(until) + 1}.${mac}`, `${Buffer.from("Zoë Q.").toString("base64url")}.${until}.${mac}`, `${n}.${until}.`, `${Buffer.from("__proto__").toString("base64url")}.${until}.${mac}`, "x"])
    assert.equal((await t.call("GET", "films", { cookie: `cohort=${bad}` })).status, 401);
  assert.equal((await t.call("POST", "films", { cookie, json: {}, page: false })).status, 403);
  t.vars.COHORT_PEOPLE = JSON.stringify({ Dylan: sha("a-new-code") });
  assert.equal((await t.call("GET", "films", { cookie })).status, 401);
  assert.equal((await t.call("GET", "films", { cookie: zoe })).status, 401);
});

test("the two kinds of key don't cross over", async () => {
  const t = setup(), cookie = await t.login();
  assert.equal((await t.call("POST", "machine/next", { cookie, json: {} })).status, 401);
  assert.equal((await t.call("POST", "machine/next", { key: "wrong-key-wrong-key-wrong", json: {} })).status, 401);
  assert.equal((await t.call("GET", "films", { key: KEY })).status, 401);
});

test("bad films are refused", async () => {
  const t = setup(), cookie = await t.login(), good = { name: "A", start: 0, width: 960, height: 540, sizes: Array(20).fill(500) };
  for (const change of [{ name: " " }, { sizes: [] }, { sizes: Array(241).fill(500) }, { sizes: Array(20).fill("500") }, { sizes: Array(20).fill(-1) }, { width: 1e6 }, { sizes: Array(240).fill(1_900_000) }])
    assert.ok([400, 413].includes((await t.call("POST", "films", { cookie, json: { ...good, ...change } })).status), JSON.stringify(change).slice(0, 60));
  const { id } = (await t.call("POST", "films", { cookie, json: { ...good, name: "  <b>Hi</b>\u202e\n x " } })).body;
  assert.equal(JSON.parse(t.store.m.get(`films/${id}`)).name, "<b>Hi</b> x");
  assert.equal((await t.call("PUT", `films/${id}/parts/0`, { cookie, data: new Uint8Array(3) })).status, 400);
  assert.equal((await t.call("PUT", `films/${id}/parts/1`, { cookie, data: new Uint8Array(3) })).status, 400);
  assert.equal((await t.call("PUT", `films/${id}/poster`, { cookie, data: new TextEncoder().encode("<svg>") })).status, 400);
  assert.equal((await t.call("POST", `films/${id}/ready`, { cookie })).status, 409);
  assert.equal((await t.call("GET", "films", { cookie })).body.films.length, 0);
  for (const p of ["films/..%2Fmachine/poster", "films/../machine", "renders/x/parts/0"]) assert.equal((await t.call("GET", p, { cookie })).status, 404);
});

test("a film over one part, a render from ask to video", async () => {
  const t = setup(), cookie = await t.login();
  const big = await addFilm(t.call, cookie, "Big", Array(30).fill(200_000)), b = await addFilm(t.call, cookie, "B"), films = [big, b, b, b, b, b];
  assert.equal((await t.call("PUT", `films/${b}/parts/0`, { cookie, data: new Uint8Array(10000) })).status, 409, "a finished film can't be changed");
  assert.equal((await t.call("POST", "renders", { cookie, json: { films: films.slice(1), quality: "full" } })).status, 400);
  assert.equal((await t.call("POST", "renders", { cookie, json: { films, quality: "full; rm -rf" } })).status, 400);
  const { id } = (await t.call("POST", "renders", { cookie, json: { films, quality: "preview" } })).body;
  assert.equal((await t.call("DELETE", `films/${b}`, { cookie })).status, 409);
  const job = (await t.call("POST", "machine/next", { key: KEY, json: { blender: "5" } })).body.render;
  assert.equal(job.id, id); assert.equal(job.films.length, 6);
  assert.equal((await t.call("GET", `machine/films/${big}/parts/1`, { key: KEY })).body.byteLength, 2_000_000);
  const at = `machine/renders/${id}`;
  await t.call("POST", at, { key: KEY, json: { status: "rendering", frame: 3, frames: 10 } });
  let seen = (await t.call("GET", "renders", { cookie })).body.renders[0];
  assert.deepEqual([seen.status, seen.frame, seen.frames, seen.firstFrame.frame], ["rendering", 3, 10, 3]);
  assert.equal((await t.call("POST", at, { key: KEY, json: { status: "done", size: PART + 5 } })).status, 409, "not done without its video");
  await t.call("PUT", `${at}/parts/0?size=${PART + 5}`, { key: KEY, data: new Uint8Array(PART) });
  await t.call("PUT", `${at}/parts/1?size=${PART + 5}`, { key: KEY, data: new Uint8Array(5) });
  assert.equal((await t.call("POST", at, { key: KEY, json: { status: "done", size: PART + 5 } })).status, 200);
  seen = (await t.call("GET", "renders", { cookie })).body.renders[0];
  assert.deepEqual([seen.status, seen.video.parts], ["done", 2]);
  assert.equal((await t.call("GET", `renders/${id}/parts/1`, { cookie })).body.byteLength, 5);
  assert.equal((await t.call("POST", "machine/next", { key: KEY, json: {} })).body.render, null);
  assert.equal((await t.call("DELETE", `films/${b}`, { cookie })).status, 200);
});

test("cancelling, before and during", async () => {
  const t = setup(), cookie = await t.login(), f = await addFilm(t.call, cookie), json = { films: Array(6).fill(f), quality: "full" };
  const a = (await t.call("POST", "renders", { cookie, json })).body.id;
  await t.call("POST", `renders/${a}/cancel`, { cookie });
  assert.equal((await t.call("POST", "machine/next", { key: KEY, json: {} })).body.render, null);
  const b = (await t.call("POST", "renders", { cookie, json })).body.id, at = `machine/renders/${b}`;
  assert.equal((await t.call("POST", at, { key: KEY, json: { status: "preparing" } })).body.stop, false);
  await t.call("POST", `renders/${b}/cancel`, { cookie });
  assert.equal((await t.call("GET", "renders", { cookie })).body.renders[0].stopping, true);
  assert.equal((await t.call("POST", at, { key: KEY, json: { status: "rendering", frame: 1, frames: 9 } })).body.stop, true);
  await t.call("POST", at, { key: KEY, json: { status: "cancelled" } });
  assert.equal((await t.call("GET", "renders", { cookie })).body.renders[0].status, "cancelled");
  assert.equal((await t.call("POST", at, { key: KEY, json: { status: "rendering", frame: 2, frames: 9 } })).body.stop, true, "over stays over");
});

test("the queue and the shelf of videos stay small", async () => {
  const t = setup(), cookie = await t.login(), f = await addFilm(t.call, cookie), json = { films: Array(6).fill(f), quality: "preview" };
  for (let i = 0; i < 3; i++) assert.equal((await t.call("POST", "renders", { cookie, json })).status, 201);
  assert.equal((await t.call("POST", "renders", { cookie, json })).status, 409);
  for (let i = 0; i < 15; i++) {
    const { id } = (await t.call("POST", "machine/next", { key: KEY, json: {} })).body.render, at = `machine/renders/${id}`;
    await t.call("PUT", `${at}/parts/0?size=5`, { key: KEY, data: new Uint8Array(5) });
    await t.call("POST", at, { key: KEY, json: { status: "done", size: 5 } });
    await new Promise((r) => setTimeout(r, 2));
    await t.call("POST", "renders", { cookie, json });
  }
  const count = (p) => [...t.store.m.keys()].filter((k) => k.startsWith(p)).length;
  assert.equal(count("asks/"), 12); assert.ok(count("videos/") <= 12); assert.equal(count("open/"), 3);
});
