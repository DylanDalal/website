/* eslint-disable no-restricted-globals */
/* Runs converter.py in Pyodide, off the main thread. The Python files are
   the same ones the command-line tool uses — nothing is ported to JS.
   Pyodide only ships as an ES module, so this is served untouched (not
   bundled) and started as a module worker. */

const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/";

let ready = null;
let web = null;
let pyodide = null;

const boot = async ({ converterUrl, webUrl }) => {
  const { loadPyodide } = await import(`${PYODIDE}pyodide.mjs`);
  pyodide = await loadPyodide({ indexURL: PYODIDE });
  /* converter.py prints one line per traced letter */
  pyodide.setStdout({
    batched: (line) => {
      const m = /^\s*Traced (.)/.exec(line);
      if (m) self.postMessage({ type: "traced", char: m[1] });
    },
  });
  await pyodide.loadPackage(["numpy", "pillow", "fonttools", "brotli", "micropip"]);
  await pyodide.pyimport("micropip").install("potracer==0.0.4");
  const sources = await Promise.all(
    [converterUrl, webUrl].map(async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not load ${url}`);
      return res.text();
    })
  );
  pyodide.FS.writeFile("/home/pyodide/converter.py", sources[0]);
  pyodide.FS.writeFile("/home/pyodide/web.py", sources[1]);
  web = pyodide.pyimport("web");
};

/* Python tracebacks end with "ValueError: the message" */
const readable = (err) => {
  const lines = String((err && err.message) || err).trim().split("\n");
  const last = lines[lines.length - 1].trim();
  return last.replace(/^[A-Za-z_.]*(Error|Exception):\s*/, "") || "Something went wrong.";
};

self.onmessage = async ({ data }) => {
  if (data.type === "init") {
    ready = boot(data).then(
      () => self.postMessage({ type: "ready" }),
      (err) => {
        self.postMessage({ type: "bootError", message: readable(err) });
        throw err;
      }
    );
    ready.catch(() => {});
    return;
  }
  if (data.type !== "build") return;
  try {
    await ready;
    const path = `/tmp/sheet${data.extension}`;
    pyodide.FS.writeFile(path, new Uint8Array(data.image));
    const result = web.build(path, JSON.stringify(data.layout));
    const out = result.toJs({ dict_converter: Object.fromEntries });
    result.destroy();
    pyodide.FS.unlink(path);
    const ttf = out.ttf.slice().buffer;
    const woff2 = out.woff2.slice().buffer;
    self.postMessage(
      { type: "built", id: data.id, stem: out.stem, characters: out.characters, ttf, woff2 },
      [ttf, woff2]
    );
  } catch (err) {
    self.postMessage({ type: "buildError", id: data.id, message: readable(err) });
  }
};
