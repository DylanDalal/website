/* dylandalal.com/cohort: pick six films, ask the PC for a new render.
   A film never leaves this computer whole. The page takes the 120 stills a reel holds
   (five seconds at 24 a second) and sends only those. */
const STILLS = 120, FPS = 24, WIDTH = 960, QUALITY = 0.86;
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null));
  return n;
};
const poster = (id) => `/api/cohort/films/${id}/poster`;

let films = [], renders = [], reels = Array(6).fill(null), current = 0, timer = 0, touched = false;
const videos = new Map(); // render id -> object URL, kept while the page is open

/* ------------------------------- talking ------------------------------- */

async function api(path, { method = "GET", json, data } = {}) {
  let r;
  try {
    r = await fetch(`/api/cohort/${path}`, {
      method,
      headers: { ...(method === "GET" ? {} : { "x-cohort": "1" }), ...(json ? { "content-type": "application/json" } : data ? { "content-type": "application/octet-stream" } : {}) },
      body: json ? JSON.stringify(json) : data,
    });
  } catch { throw new Error("Can't reach the site. Check your connection."); }
  if (r.ok && r.headers.get("content-type")?.startsWith("application/octet-stream")) return r.arrayBuffer();
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) throw Object.assign(new Error(body?.error || "The site didn't answer properly. Try again."), { status: r.status });
  return body;
}
/* A dropped connection shouldn't cost a whole upload. */
async function steady(path, options) {
  for (let go = 1; ; go++) {
    try { return await api(path, options); }
    catch (e) { if (go === 3 || (e.status && e.status < 500)) throw e; await new Promise((r) => setTimeout(r, go * 1500)); }
  }
}

/* -------------------------------- doors -------------------------------- */

const show = (what) => ["gate", "shut", "room"].forEach((id) => ($(id).hidden = id !== what));

async function enter() {
  clearTimeout(timer);
  try {
    const { me } = await api("session");
    $("me").textContent = `Signed in as ${me}`;
    $("who").hidden = false;
    show("room");
    await Promise.all([loadFilms(), poll()]);
  } catch (e) {
    $("who").hidden = true;
    if (e.status === 401) { show("gate"); $("code").focus(); }
    else { $("shut").textContent = e.message; show("shut"); }
  }
}
$("gate").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("gate-says").textContent = "";
  try { await api("session", { method: "POST", json: { code: $("code").value } }); $("code").value = ""; await enter(); }
  catch (e) { $("gate-says").textContent = e.message; $("code").select(); }
});
$("out").addEventListener("click", async () => { await api("session", { method: "DELETE" }).catch(() => {}); location.reload(); });

/* -------------------------------- reels -------------------------------- */

const filmOf = (id) => films.find((f) => f.id === id);
const picture = (id) => el("img", { src: poster(id), alt: "", loading: "lazy" });

function drawReels() {
  $("reels").replaceChildren(...reels.map((id, i) => {
    const film = filmOf(id);
    const b = el("button", { type: "button", className: "reel", onclick: () => { current = i; drawReels(); $("reels").children[i].firstChild.focus(); } },
      el("div", { className: "disc" }, film ? picture(id) : el("span", { textContent: i + 1 })),
      el("span", { className: film ? "name" : "name none", textContent: film ? film.name : "Empty" }));
    b.setAttribute("aria-pressed", String(i === current));
    b.setAttribute("aria-label", `Reel ${i + 1}: ${film ? film.name : "empty"}`);
    return el("li", {}, b);
  }));
  $("reel-hint").textContent = films.length ? `Choose a film below for reel ${current + 1}, or select another reel first.` : "";
  $("send").disabled = reels.some((id) => !filmOf(id));
}

function drawShelf() {
  $("shelf-empty").hidden = films.length > 0;
  $("shelf").replaceChildren(...films.map((f) => {
    const pick = el("button", { type: "button", className: "pick", onclick: () => {
      reels[current] = f.id;
      touched = true;
      const next = reels.findIndex((id) => !filmOf(id));
      current = next >= 0 ? next : (current + 1) % 6;
      drawReels();
    } }, picture(f.id));
    pick.setAttribute("aria-label", `Put ${f.name} on the selected reel`);
    const remove = el("button", { type: "button", className: "link", textContent: "Remove", onclick: async () => {
      if (remove.textContent === "Remove") { remove.textContent = "Remove for good?"; setTimeout(() => (remove.textContent = "Remove"), 4000); return; }
      try { await api(`films/${f.id}`, { method: "DELETE" }); await loadFilms(); } catch (e) { $("ask-says").textContent = e.message; }
    } });
    return el("li", {}, pick, el("span", { className: "name", textContent: f.name }),
      el("div", { className: "meta" }, el("span", { textContent: `From ${clock(f.start)}, by ${f.by}` }), remove));
  }));
}

async function loadFilms() {
  films = (await api("films")).films;
  reels = reels.map((id) => (filmOf(id) ? id : null));
  startFromLast();
  drawReels();
  drawShelf();
}
/* Swapping one film should mean touching one reel, so begin from the last render's six. */
function startFromLast() {
  if (touched || reels.some(Boolean) || !films.length || !renders.length) return;
  reels = renders[0].films.map((f) => (filmOf(f.id) ? f.id : null));
  current = Math.max(0, reels.indexOf(null));
}

/* ------------------------------- a film -------------------------------- */

const clock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
const film = $("film");
let looping = 0, taking = false;

$("add").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", () => {
  const file = $("file").files[0];
  $("file").value = "";
  if (!file) return;
  $("cut-says").textContent = "";
  $("took").hidden = true;
  $("take").disabled = true;
  $("name").value = file.name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").slice(0, 80);
  film.src = URL.createObjectURL(file);
  $("cutter").showModal();
});
film.addEventListener("loadedmetadata", () => {
  if (!film.videoWidth || !Number.isFinite(film.duration)) return unreadable();
  $("start").max = Math.max(0, film.duration - STILLS / FPS).toFixed(2);
  $("start").value = 0;
  $("take").disabled = false;
  scrub();
});
const unreadable = () => {
  $("take").disabled = true;
  $("cut-says").textContent = "This browser can't open that file. Export it as an H.264 MP4 and add that.";
};
film.addEventListener("error", () => film.getAttribute("src") && !taking && unreadable());
const scrub = () => { const s = Number($("start").value); $("at").textContent = clock(s); film.currentTime = s; film.play().catch(() => {}); };
$("start").addEventListener("input", scrub);
film.addEventListener("timeupdate", () => {
  const s = Number($("start").value);
  if (!taking && !looping && (film.currentTime >= s + STILLS / FPS || film.ended)) { looping = 1; film.currentTime = s; film.play().catch(() => {}).finally(() => (looping = 0)); }
});
const closeCutter = () => {
  film.pause();
  URL.revokeObjectURL(film.src);
  film.removeAttribute("src");
  film.load();
  $("cutter").close();
};
$("drop").addEventListener("click", () => { taking = false; closeCutter(); });
$("cutter").addEventListener("cancel", (e) => { e.preventDefault(); taking = false; closeCutter(); });

const jump = (t) => new Promise((ok, no) => {
  const late = setTimeout(() => no(new Error("The browser got stuck reading that film. Export it as an H.264 MP4 and try again.")), 15000);
  film.addEventListener("seeked", () => { clearTimeout(late); ok(); }, { once: true });
  film.currentTime = t;
});
const jpeg = (canvas, q) => new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("The browser couldn't save a still."))), "image/jpeg", q));

async function takeStills(start, tell) {
  film.pause();
  const scale = Math.min(1, WIDTH / Math.max(film.videoWidth, film.videoHeight));
  const canvas = el("canvas", { width: Math.round(film.videoWidth * scale), height: Math.round(film.videoHeight * scale) });
  const c = canvas.getContext("2d", { alpha: false });
  const count = Math.min(STILLS, Math.max(12, Math.floor((film.duration - start) * FPS)));
  const stills = [];
  for (let i = 0; i < count; i++) {
    if (!taking) return null;
    await jump(Math.min(film.duration - 0.001, start + (i + 0.5) / FPS)); // the middle of each frame, clear of its edges
    c.drawImage(film, 0, 0, canvas.width, canvas.height);
    stills.push(jpeg(canvas, QUALITY)); // copies the canvas now, so the next frame needn't wait for it
    if (i % 8 === 7) await stills[i];
    tell((i + 1) / count);
  }
  const done = await Promise.all(stills);
  const small = el("canvas", { width: 480, height: 270 }), s = small.getContext("2d");
  const first = await createImageBitmap(done[Math.floor(count / 2)]);
  const k = Math.max(480 / first.width, 270 / first.height);
  s.drawImage(first, (480 - first.width * k) / 2, (270 - first.height * k) / 2, first.width * k, first.height * k);
  return { stills: done, poster: await jpeg(small, 0.8), width: canvas.width, height: canvas.height };
}

$("cut").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (taking) return;
  const start = Number($("start").value), name = $("name").value.trim(), say = $("cut-says"), bar = $("took");
  const controls = ["take", "start", "name"].map($);
  taking = true;
  say.textContent = "";
  bar.hidden = false;
  controls.forEach((x) => (x.disabled = true));
  let id = null;
  try {
    const got = await takeStills(start, (p) => (bar.value = p * 0.5));
    if (!got) return;
    const all = new Blob(got.stills);
    const made = await api("films", { method: "POST", json: { name, start, width: got.width, height: got.height, sizes: got.stills.map((b) => b.size) } });
    id = made.id;
    for (let n = 0; n < made.parts; n++) {
      if (!taking) throw new Error("stopped");
      await steady(`films/${id}/parts/${n}`, { method: "PUT", data: await all.slice(n * made.part, (n + 1) * made.part).arrayBuffer() });
      bar.value = 0.5 + (0.5 * (n + 1)) / made.parts;
    }
    await steady(`films/${id}/poster`, { method: "PUT", data: await got.poster.arrayBuffer() });
    await steady(`films/${id}/ready`, { method: "POST" });
    id = null;
    closeCutter();
    await loadFilms();
  } catch (e) {
    if (taking) { say.textContent = e.message; bar.hidden = true; }
  } finally {
    taking = false;
    controls.forEach((x) => (x.disabled = false));
    if (id) api(`films/${id}`, { method: "DELETE" }).catch(() => {});
  }
});

/* ------------------------------- renders ------------------------------- */

const ago = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const long = (ms) => { const m = Math.round(ms / 60000); return m < 2 ? "about a minute" : m < 90 ? `about ${m} minutes` : `about ${Math.round(m / 60)} hours`; };

const RUNNING = ["preparing", "rendering", "uploading"];
function describe(r, now, on) {
  if (r.stopping) return "Stopping";
  if (RUNNING.includes(r.status) && !on) return `Paused at frame ${r.frame} of ${r.frames || "?"}. It carries on when the PC is back`;
  switch (r.status) {
    case "waiting": return on ? "Lined up" : "Waiting for the PC to come on";
    case "preparing": return "Putting the films on the reels";
    case "rendering": {
      const done = r.frame - r.firstFrame.frame, left = done > 2 ? ((now - r.firstFrame.at) / done) * (r.frames - r.frame) : 0;
      return `Frame ${r.frame} of ${r.frames}${left ? `, ${long(left)} left` : ""}`;
    }
    case "uploading": return "Sending the video back";
    case "done": return `Finished ${ago(now - r.ended)}`;
    case "cancelled": return "Cancelled";
    default: return `Didn't finish${r.note ? `: ${r.note}` : ""}`;
  }
}

/* Each row is rebuilt only when it changes, so a playing video isn't cut off. */
const drawn = new Map();
function drawRenders(now, machine) {
  const on = Boolean(machine) && now - machine.seen < 150000;
  $("pc").textContent = !machine ? "The PC hasn't connected yet." : on ? "The PC is on." : `The PC was last seen ${ago(now - machine.seen)}. Renders wait for it.`;
  const rows = renders.map((r) => {
    const words = describe(r, now, on), mark = JSON.stringify([words, r.status, videos.get(r.id)]);
    const old = drawn.get(r.id);
    if (old?.mark === mark) return old.row;
    const actions = el("span");
    const row = el("li", {}, el("div", { className: "line" }, el("span", { textContent: `${r.quality === "full" ? "Full quality" : "Preview"}, asked by ${r.by}. ${words}.` }), actions),
      el("p", { className: "films", textContent: r.films.map((f) => f.name).join(", ") }));
    if (["waiting", ...RUNNING].includes(r.status) && !r.stopping) actions.append(el("button", { type: "button", className: "link", textContent: "Cancel", onclick: () => api(`renders/${r.id}/cancel`, { method: "POST" }).then(poll, (e) => ($("ask-says").textContent = e.message)) }));
    if (RUNNING.includes(r.status)) { const bar = el("progress", { max: r.frames || 1, value: r.frame }); bar.setAttribute("aria-label", "Progress"); row.append(bar); }
    if (r.status === "done") {
      const url = videos.get(r.id);
      if (url) {
        row.append(el("video", { src: url, controls: true, playsInline: true, loop: true }));
        actions.append(el("a", { href: url, download: `cohort-${r.quality}-${new Date(r.at).toISOString().slice(0, 16).replace(/[T:]/g, "-")}.mp4`, textContent: "Download", className: "link" }));
      } else {
        const watch = el("button", { type: "button", className: "quiet", textContent: "Watch", onclick: async () => {
          watch.disabled = true;
          try {
            const parts = [];
            for (let n = 0; n < r.video.parts; n++) { watch.textContent = `Loading ${Math.round((n / r.video.parts) * 100)}%`; parts.push(await steady(`renders/${r.id}/parts/${n}`)); }
            videos.set(r.id, URL.createObjectURL(new Blob(parts, { type: "video/mp4" })));
            drawRenders(now, machine);
          } catch (e) { $("ask-says").textContent = e.message; watch.disabled = false; watch.textContent = "Watch"; }
        } });
        actions.append(watch);
      }
    }
    drawn.set(r.id, { mark, row });
    return row;
  });
  const list = $("renders");
  if (rows.length !== list.children.length || rows.some((x, i) => list.children[i] !== x)) list.replaceChildren(...rows);
}

async function poll() {
  clearTimeout(timer);
  let wait = 30000;
  try {
    const s = await api("renders"), first = !renders.length;
    renders = s.renders;
    if (first && renders.length) { startFromLast(); drawReels(); }
    drawRenders(s.now, s.machine);
    if (renders.some((r) => ["waiting", ...RUNNING].includes(r.status))) wait = 8000;
  } catch (e) { if (e.status === 401) return location.reload(); }
  if (!document.hidden) timer = setTimeout(poll, wait);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("room").hidden) poll(); });

$("ask").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("ask-says").textContent = "";
  $("send").disabled = true;
  try { await api("renders", { method: "POST", json: { films: reels, quality: new FormData(event.target).get("quality") } }); await poll(); }
  catch (e) { $("ask-says").textContent = e.message; if (e.status === 409) await loadFilms().catch(() => {}); }
  drawReels();
});

enter();
