/* Thesis review on the phone.
 *
 * Reads the Review list (notes/digests/*.md) and the benchmark rows waiting for verification
 * (benchmark/instruments.yaml) from the private thesis repo with Pyry's own GitHub token, which stays on this phone.
 * Taps never edit those files: each batch is saved as ONE NEW FILE, notes/phone/<time>-<random>.json, and the Mac app
 * replays it through its own buttons' code (src/thesiskit/phone.py), so Relevant still fetches the PDF and places
 * notes, and the marks still teach the agents. Until the Mac has done that, this page shows your marks from its own
 * memory. Works offline: the last data is kept on the phone and taps wait until there is a connection.
 */
{
const REPO = { owner: "qphgew9IJ", name: "thesis", branch: "main" };
const API = "https://api.github.com";
const INBOX = "notes/phone";
const PDF_BRANCH = "review-pdfs";   // the Mac's PDFs of papers waiting in Review (reviewpdfs.py)
const NOT_REASONS = ["off topic", "weak source", "too general", "already covered", "too old"];
const MIN_SCORE = 65;          // triage.MIN_SCORE: under it = archive
const RECENCY_BOOST = 5;       // triage.RECENCY_BOOST
const FLUSH_AFTER = 2500;      // ms of quiet before a batch is saved
const LS = { token: "tr_token", queue: "tr_queue", sent: "tr_sent", later: "tr_later", files: "tr_files",
             dismissed: "tr_dismissed", tab: "tr_tab", filter: "tr_filter", cur: "tr_cur", rowMode: "tr_rowmode" };
const GROUPS = [["What it is", ["name", "name_local", "agency", "ministry", "target_group", "target_definition", "eligibility", "budget_amount", "budget_currency", "budget_period", "years_start", "years_end", "status_in_force", "url"]],
  ["Why it's in the benchmark", ["type", "tags", "scope", "notes"]],
  ["Evidence that it works", ["eval_method", "eval_by", "eval_coverage", "eval_result", "eval_outcome", "evidence_label", "evaluation_summary", "evaluation_link"]]];
const ST = { open: "Needs a look", flag: "Flagged", auto: "Quote found", ok: "Checked", own: "Your coding" };
const CN = { FI: "Finland", SE: "Sweden", UK: "United Kingdom" };

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const isEmpty = v => v == null || v === "" || (Array.isArray(v) && !v.length);
const host = u => { try { return new URL(u).host.replace(/^www\./, ""); } catch { return u; } };
const safeUrl = u => /^https?:\/\//i.test(String(u || "")) ? String(u) : "";
const ICON = {
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  later: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7v5l3 2"/><circle cx="12" cy="12" r="8.5"/></svg>',
  prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
};

// ---------------------------------------------------------------- state
let token = lsGet(LS.token, "");
let queue = lsGet(LS.queue, []);      // actions not saved to GitHub yet
let sent = lsGet(LS.sent, []);        // {file, a, t}: saved, waiting for the Mac to apply them
let later = lsGet(LS.later, {});      // paper key -> time: shown after the rest
let myFiles = lsGet(LS.files, []);    // {file, t}: files this phone saved (to show their failures)
let dismissed = lsGet(LS.dismissed, []);
let tab = lsGet(LS.tab, "papers");
let filter = lsGet(LS.filter, "review");
let cur = lsGet(LS.cur, { papers: null, rows: null });
let data = null;                      // {digests: {name: text}, yaml, schema, outline, inbox: [names], log, at}
let model = null;                     // parsed: {papers, rows, cols, titles, failures}
let loading = false, flushing = false, flushTimer = null, offline = !navigator.onLine, lastError = "";
let noting = null;                    // field whose flag note is open
let rowMode = lsGet(LS.rowMode, "one"); // instruments: "one" field at a time | "all" fields
let fieldIdx = 0;                     // which uncertain field the one-at-a-time card shows

// ---------------------------------------------------------------- GitHub
async function gh(path, opts = {}) {
  const r = await fetch(API + path, {
    cache: "no-cache", ...opts,
    headers: { Authorization: "Bearer " + token, "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github+json", ...(opts.headers || {}) },
  });
  if (r.status === 401) throw Object.assign(new Error("GitHub refused the token (expired or revoked?)"), { auth: true });
  return r;
}
const repoPath = p => `/repos/${REPO.owner}/${REPO.name}/contents/${p.split("/").map(encodeURIComponent).join("/")}`;
async function raw(p, ref = REPO.branch, as = "text") {
  const r = await gh(repoPath(p) + "?ref=" + encodeURIComponent(ref), { headers: { Accept: "application/vnd.github.raw" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub ${r.status} reading ${p}`);
  return as === "buffer" ? r.arrayBuffer() : r.text();
}
async function list(p) {
  const r = await gh(repoPath(p) + "?ref=" + REPO.branch);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`GitHub ${r.status} listing ${p}`);
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}
const b64 = s => { const b = new TextEncoder().encode(s); let out = ""; for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(out); };

// ---------------------------------------------------------------- offline copy (IndexedDB)
const idb = () => new Promise((res, rej) => { const q = indexedDB.open("thesis-review", 1); q.onupgradeneeded = () => q.result.createObjectStore("kv"); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
async function idbGet(k) { try { const db = await idb(); return await new Promise(res => { const t = db.transaction("kv").objectStore("kv").get(k); t.onsuccess = () => res(t.result); t.onerror = () => res(undefined); }); } catch { return undefined; } }
async function idbSet(k, v) { try { const db = await idb(); await new Promise(res => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = res; }); } catch {} }

// ---------------------------------------------------------------- loading
async function load(quiet) {
  if (loading || !token) return;
  loading = true; paintSync();
  try {
    const [dl, yaml, schema, outline, inbox, pidx] = await Promise.all([list("notes/digests"), raw("benchmark/instruments.yaml"), raw("benchmark/schema.yaml"), raw("outline.yaml"), list(INBOX),
      raw("index.json", PDF_BRANCH).catch(() => null)]);
    const names = dl.filter(f => f.type === "file" && /\.md$/.test(f.name)).map(f => f.name).sort().reverse();
    const texts = await Promise.all(names.map(n => raw("notes/digests/" + n)));
    const log = inbox.some(f => f.name === "log.jsonl") ? await raw(INBOX + "/log.jsonl") : "";
    data = { digests: Object.fromEntries(names.map((n, i) => [n, texts[i] || ""])), yaml: yaml || "", schema: schema || "", outline: outline || "",
             inbox: inbox.map(f => f.name), log: log || "", pdfIndex: pidx || "", at: new Date().toISOString() };
    idbSet("data", data);
    offline = false; lastError = "";
    prune();
    build();
  } catch (e) {
    if (e.auth) { lastError = e.message; showSetup(e.message); }
    else { offline = !navigator.onLine || e instanceof TypeError; lastError = offline ? "" : e.message; if (!quiet) toast(offline ? "Offline: showing the last copy" : e.message); }
  } finally { loading = false; paint(); }
}

// A saved file is gone from notes/phone once the Mac applied it and synced: GitHub's data then holds those marks.
function prune() {
  const have = new Set(data.inbox);
  const now = Date.now();
  sent = sent.filter(s => have.has(s.file) || now - s.t < 90e3);
  lsSet(LS.sent, sent);
  myFiles = myFiles.filter(f => now - f.t < 14 * 864e5);
  lsSet(LS.files, myFiles);
}

// ---------------------------------------------------------------- parsing (same rules as triage.py)
const ITEM_RE = /^(\s*)- \[( |x|X|-)\] /;
const FIELDS = ["Score", "Source type", "Found for", "Imported", "Held", "Brief", "Fits", "Value", "Method", "Context", "Finding", "Relation", "Quality", "Resurfaced", "Verdict", "Placed", "Place failed", "Basis", "Abstract lookup"];
const FIELD_RE = new RegExp("^\\s+(" + FIELDS.join("|") + "):\\s?(.*)$");
const MARK = { " ": "none", x: "relevant", X: "relevant", "-": "not" };
const normTitle = t => String(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const cleanDoi = d => String(d || "").trim().replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "").toLowerCase();
function parseLine(rawLine) {
  const text = rawLine.replace(ITEM_RE, "");
  const m = text.match(/^\*\*(.+?)\*\* \(([^)]*)\)\.\s*(.*)$/);
  if (!m) return {};
  const year = m[2] === "n.d." ? "" : m[2], rest = m[3];
  const tm = rest.match(/(?:^|\s)(doi:(\S+)|no doi)((?: · .*)?)$/);
  if (!tm) return { title: m[1], year };
  const front = rest.slice(0, tm.index).trim(), tail = tm[3] || "";
  const vm = front.match(/\*([^*]+)\*\.$/);
  const authors = (vm ? front.slice(0, vm.index) : front).trim().replace(/\.+$/, "");
  const om = tail.match(/\[OA\]\(([^)\s]+)\)/);
  return { title: m[1], year, authors, venue: vm ? vm[1] : "", doi: tm[2] ? cleanDoi(tm[2]) : "", oa: om ? om[1] : "" };
}
function parseDigest(name, text) {
  const lines = text.split("\n"), out = [];
  let section = "";
  for (let i = 0; i < lines.length;) {
    const h = lines[i].match(/^##\s+(.*)$/);
    if (h) { section = h[1]; i++; continue; }
    const m = lines[i].match(ITEM_RE);
    if (!m) { i++; continue; }
    const rawLine = lines[i]; i++;
    const fields = {}, extra = [];
    while (i < lines.length && /^[ \t]/.test(lines[i]) && lines[i].trim() && !ITEM_RE.test(lines[i])) {
      const fm = lines[i].match(FIELD_RE);
      if (fm) fields[fm[1]] = fm[2].trim(); else extra.push(lines[i].trim());
      i++;
    }
    const meta = parseLine(rawLine);
    const key = meta.doi ? "doi:" + meta.doi : "t:" + normTitle(meta.title || rawLine.replace(ITEM_RE, "")).slice(0, 80);
    const sm = String(fields.Score || "").match(/^\s*(\d+)/);
    out.push({ digest: name, section, key, remoteMark: MARK[m[2]], meta, fields, abstract: extra.join(" ").replace(/<\/?abstract[^>]*>/g, "").trim(),
               score: sm ? Math.max(0, Math.min(100, +sm[1])) : null });
  }
  return out;
}
const isGrey = p => String(p.fields["Source type"] || "").toLowerCase().startsWith("grey");
const rank = p => { if (p.score == null) return -1; const age = Math.max(0, new Date().getFullYear() - (parseInt(String(p.meta.year).slice(0, 4)) || 0)); return isNaN(age) ? p.score : p.score + Math.max(0, RECENCY_BOOST - .5 * age); };

function outlineTitles(text) {
  const out = {};
  try {
    const walk = x => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === "object") { if (x.id && x.title) out[x.id] = x.title; Object.values(x).forEach(walk); } };
    walk(jsyaml.load(text));
  } catch {}
  return out;
}

// what this phone has decided on top of GitHub's data (queued, or saved and not applied yet)
function overlay() {
  const marks = {}, checks = {}, verified = {}, reasons = {};
  for (const a of [...sent.map(s => s.a), ...queue]) {
    if (a.do === "mark") { marks[a.digest + "|" + a.key] = a.mark; if (a.reason) reasons[a.digest + "|" + a.key] = a.reason; }
    else if (a.do === "reason") reasons[a.digest + "|" + a.key] = a.reason;
    else if (a.do === "check") { (checks[a.row] ||= {})[a.field] = a.s ? { s: a.s, note: a.note || "" } : null; }
    else if (a.do === "verify") verified[a.row] = true;
    else if (a.do === "unverify") verified[a.row] = false;
  }
  return { marks, checks, verified, reasons };
}

function build() {
  if (!data) return;
  const ov = overlay();
  const papers = Object.entries(data.digests).flatMap(([n, t]) => parseDigest(n, t));
  for (const p of papers) {
    const k = p.digest + "|" + p.key;
    p.mark = k in ov.marks ? ov.marks[k] : p.remoteMark;
    p.local = k in ov.marks && ov.marks[k] !== p.remoteMark;
    p.reason = ov.reasons[k] || "";
    const held = "Held" in p.fields, low = p.score != null && p.score < MIN_SCORE;
    p.bucket = p.mark !== "none" ? "decided" : (held || low) ? "archive" : isGrey(p) ? "grey" : "review";
    p.rank = rank(p);
  }
  let rows = [], cols = [];
  try {
    const sch = jsyaml.load(data.schema) || {};
    cols = (sch.columns || []).map(c => ({ sourced: true, ...c }));
    rows = (jsyaml.load(data.yaml) || []).filter(r => r && r.id);
  } catch (e) { toast("Couldn't read the benchmark: " + e.message); }
  const col = Object.fromEntries(cols.map(c => [c.key, c]));
  rows = rows.filter(r => r.scope !== "context" && (ov.verified[r.id] === false || (!r.verified && !ov.verified[r.id])));
  for (const r of rows) {
    r.sources ||= {};
    const base = { ...r, checks: r.checks || {} };
    r.touched = Object.keys(ov.checks[r.id] || {});
    r.checks = { ...(r.checks || {}) };
    for (const [f, v] of Object.entries(ov.checks[r.id] || {})) { if (v) r.checks[f] = v; else delete r.checks[f]; }
    r.evidence_label = evidenceLabel(r);
    r.fstat = Object.fromEntries(cols.map(c => [c.key, fieldStatus(r, c)]));
    base.evidence_label = r.evidence_label;
    r.look = new Set(cols.filter(c => ["open", "flag"].includes(fieldStatus(base, c)) || r.touched.includes(c.key)).map(c => c.key));
  }
  // failures the Mac reported for files this phone saved
  const mine = new Set(myFiles.map(f => f.file)), gone = new Set(dismissed);
  const failures = data.log.split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(e => e && !e.ok && mine.has(e.file) && !gone.has(e.file + "#" + (e.i ?? "")));
  let pidx = {};
  try { pidx = data.pdfIndex ? JSON.parse(data.pdfIndex) : {}; } catch {}
  model = { papers, rows, cols, col, titles: outlineTitles(data.outline), failures, pdfs: pidx.pdfs || {}, gaps: pidx.gaps || {}, pdfAt: pidx.generated || "" };
}

function evidenceLabel(r) {
  const m = String(r.eval_method || "").split(" ")[0];
  if (!m) return null;
  if (m === "0") return "None";
  if (m === "T" || m === "1") return "Weak";
  if (m === "2") return "Indicative";
  return ["independent", "commissioned"].includes(r.eval_by) && r.eval_coverage === "current" ? "Robust" : "Indicative";
}
const differs = ag => !!ag && ag.agree === false && !(ag.values || []).some(isEmpty);
// benchmark.field_status: ok / flag = Pyry's mark; own = his coding; empty = not found; auto = quote found on its page
// and nothing against it; open = everything else (needs a look)
function fieldStatus(r, c) {
  const k = c.key, mark = (r.checks[k] || {}).s;
  if (mark === "ok" || mark === "flag") return mark;
  if (c.computed) return "own";
  if (isEmpty(r[k])) return "empty";
  if (c.sourced === false) return "own";
  const src = r.sources[k] || [];
  const found = src.some(s => s.check === "quote found" && !["no", "unclear"].includes(s.support));
  const bad = src.some(s => s.check === "quote not on the page" || s.support === "no");
  return found && !bad && !differs((r.agreement || {})[k]) ? "auto" : "open";
}

// ---------------------------------------------------------------- actions and saving
function act(a) {
  queue.push({ ...a, t: Date.now() });
  lsSet(LS.queue, queue);
  build();
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flush, FLUSH_AFTER);
  paintSync();
}
async function flush() {
  clearTimeout(flushTimer);
  if (flushing || !queue.length || !token) return;
  if (!navigator.onLine) { offline = true; paintSync(); return; }
  flushing = true; paintSync();
  const batch = queue.slice();
  const now = new Date(), stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const file = `${stamp}-${Math.random().toString(36).slice(2, 8)}.json`;
  const body = { v: 1, by: "pyry", device: "phone", at: now.toISOString().replace(/\.\d+Z$/, "Z"), actions: batch.map(({ t, ...a }) => a) };
  try {
    const r = await gh(repoPath(`${INBOX}/${file}`), { method: "PUT", keepalive: true, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: `Phone review: ${summary(batch)}`, content: b64(JSON.stringify(body, null, 1) + "\n"), branch: REPO.branch }) });
    if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.text()).slice(0, 160)}`);
    queue = queue.slice(batch.length);
    sent.push(...batch.map(a => ({ file, a, t: Date.now() })));
    myFiles.push({ file, t: Date.now() });
    if (data) data.inbox.push(file);
    lsSet(LS.queue, queue); lsSet(LS.sent, sent); lsSet(LS.files, myFiles);
    offline = false; lastError = "";
  } catch (e) {
    if (e.auth) showSetup(e.message);
    offline = !navigator.onLine || e instanceof TypeError;
    lastError = offline ? "" : e.message;
    clearTimeout(flushTimer); flushTimer = setTimeout(flush, 30e3);
  } finally { flushing = false; paintSync(); if (queue.length && !flushTimer) flushTimer = setTimeout(flush, FLUSH_AFTER); }
}
function summary(batch) {
  const n = { mark: 0, check: 0, verify: 0, unverify: 0 };
  batch.forEach(a => n[a.do] = (n[a.do] || 0) + 1);
  return [n.mark && plural(n.mark, "paper mark"), n.check && plural(n.check, "field check"), n.verify && plural(n.verify, "row") + " verified", n.unverify && plural(n.unverify, "row") + " unverified"].filter(Boolean).join(", ");
}

// ---------------------------------------------------------------- painting
const main = $("#main"), bar = $("#actions");
function paint() {
  for (const b of document.querySelectorAll("[data-tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  paintSync();
  if (!token) { showSetup(); return; }
  if (!model) { main.innerHTML = `<p class="loading">${loading ? "Loading from GitHub…" : offline ? "Offline, and nothing saved on this phone yet." : esc(lastError || "Loading…")}</p>`; bar.innerHTML = ""; return; }
  const n = model.papers.filter(p => p.bucket === "review").length;
  $("#n-papers").textContent = n || "";
  $("#n-rows").textContent = model.rows.length || "";
  if (tab === "papers") paintPapers(); else paintRows();
}
function paintSync() {
  const dot = $("#syncdot"), st = $("#status");
  const waitingMac = sent.length, waiting = queue.length;
  dot.className = loading || flushing ? "busy" + (waiting ? " wait" : "") : offline ? "off" : waiting ? "wait" : "";
  const bits = [];
  if (offline) bits.push(waiting ? `Offline: ${plural(waiting, "tap")} will be saved when you're back online` : "Offline: showing the last copy");
  else if (waiting) bits.push(flushing ? "Saving…" : `${plural(waiting, "tap")} not saved yet`);
  if (lastError) bits.push(lastError);
  if (waitingMac && !offline) bits.push(`${plural(waitingMac, "mark")} saved, waiting for the Mac app to apply ${waitingMac === 1 ? "it" : "them"}`);
  st.textContent = bits.join(" · ");
}
function failuresHTML() {
  if (!model.failures.length) return "";
  const what = e => e.do === "mark" ? `${e.mark === "relevant" ? "Relevant" : e.mark === "not" ? "Not" : "Undo"} on ${esc(titleOf(e.digest, e.key))}` : e.do === "check" ? `${e.s || "clear"} on ${esc(e.row)} ${esc((model.col[e.field] || {}).label || e.field)}` : `${esc(e.do)} ${esc(e.row)}`;
  return `<div class="banner"><b>The Mac couldn't apply ${plural(model.failures.length, "tap")}</b><ul>${model.failures.slice(0, 6).map(e => `<li>${what(e)}: ${esc(e.error || "")}</li>`).join("")}</ul><button type="button" data-dismiss>Dismiss</button></div>`;
}
function factsHTML(p) {
  const f = p.fields, kind = String(f["Source type"] || "").split("·")[0].trim();
  const q = [kind === "grey" ? "policy document" : kind, f.Quality].filter(Boolean).join(" · ");
  const rows = [["Quality", q], ["Method", f.Method], ["Context", f.Context], ["Finding", f.Finding], ["Relation", f.Relation]]
    .filter(([, v]) => v && v !== "not stated");
  return rows.length ? `<dl class="facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd${k === "Relation" && /against|contradict|disagree/i.test(v) ? ' class="against"' : ""}>${esc(v)}</dd>`).join("")}</dl>` : "";
}
function titleOf(digest, key) { const p = model.papers.find(x => x.digest === digest && x.key === key); return p ? p.meta.title || key : key; }

// ---- papers
const FILTERS = [["review", "To review"], ["grey", "Policy docs"], ["archive", "Archive"], ["decided", "Decided"]];
function paperList() {
  const ps = model.papers.filter(p => p.bucket === filter);
  if (filter === "decided") return ps.sort((a, b) => (b.local - a.local) || (b.rank - a.rank));
  return ps.sort((a, b) => ((later[a.digest + "|" + a.key] || 0) - (later[b.digest + "|" + b.key] || 0)) || (b.rank - a.rank));
}
function paintPapers() {
  const ps = paperList();
  const counts = Object.fromEntries(FILTERS.map(([k]) => [k, model.papers.filter(p => p.bucket === k).length]));
  let i = ps.findIndex(p => p.digest + "|" + p.key === cur.papers);
  if (i < 0) i = 0;
  const p = ps[i];
  cur.papers = p ? p.digest + "|" + p.key : null; lsSet(LS.cur, cur);
  const chips = `<div class="chips" role="group" aria-label="Which papers">${FILTERS.map(([k, l]) => `<button type="button" class="chip" data-filter="${k}" aria-pressed="${filter === k}">${l} <b>${counts[k]}</b></button>`).join("")}</div>`;
  if (!p) {
    main.innerHTML = chips + failuresHTML() + `<div class="empty"><h2>${filter === "review" ? "All reviewed" : "Nothing here"}</h2><p>${filter === "review" ? "No papers wait for your mark. New searches show up here after the Mac or a thread pushes them." : ""}</p></div>`;
    bar.innerHTML = "";
    return;
  }
  const f = p.fields, why = String(f.Score || "").replace(/^\s*\d+\s*·?\s*/, "");
  const value = f.Value && f.Value !== "not given" ? f.Value : "";
  const pdf = model.pdfs[p.digest + "|" + p.key];
  const fits = String(f.Fits || "").split(",").map(s => s.trim()).filter(Boolean);
  const doiUrl = p.meta.doi ? "https://doi.org/" + p.meta.doi : "", oa = safeUrl(p.meta.oa);
  const isLater = !!later[p.digest + "|" + p.key];
  main.innerHTML = chips + failuresHTML() + `<article class="card" id="card">
        <div class="pos"><span>${i + 1} of ${ps.length}${isLater ? " · later" : ""}</span><span class="sp"></span>${p.score != null ? `<span class="meter" aria-hidden="true"><i style="width:${p.score}%"></i></span><span class="score">${p.score}<small>/100</small></span>` : ""}</div>
    <h1 class="title">${esc(p.meta.title || "(untitled)")}</h1>
    <div class="by">${esc(p.meta.authors || "")}${p.meta.year ? ` (${esc(p.meta.year)})` : ""}${p.meta.venue ? `. <span class="venue">${esc(p.meta.venue)}</span>` : ""}</div>
    ${value || why ? `<div class="why"><b>Why it matters for your thesis</b>${esc(value || why)}${value && why ? `<small>Score: ${esc(why)}</small>` : ""}</div>` : ""}
    ${factsHTML(p)}
    ${f.Brief ? `<p class="brief">${esc(f.Brief)}</p>` : ""}
    <div class="tags">${fits.map(id => { const g = model.gaps[id] || 0; return `<span class="tag${g >= 10 ? " gap" : ""}" title="${esc(id)}">${esc(model.titles[id] || id)}${g >= 10 ? ` · lacks ${g}%` : ""}</span>`; }).join("")}</div>
    ${fits.some(id => (model.gaps[id] || 0) >= 10) ? `<p class="gapnote">Fills a gap: a section it feeds still lacks evidence to write from.</p>` : ""}
    <div class="links">${pdf ? `<button type="button" class="lnk primary" data-read>Read PDF</button>` : ""}${oa ? `<a class="lnk" href="${esc(oa)}" target="_blank" rel="noopener">${pdf ? "Source" : "Open paper"}</a>` : ""}${doiUrl ? `<a class="lnk" href="${esc(doiUrl)}" target="_blank" rel="noopener">DOI</a>` : ""}${!pdf && model.pdfAt ? `<span class="nopdf">No free PDF found</span>` : ""}</div>
    ${p.mark !== "none" ? `<div class="markline ${p.mark}">${p.mark === "relevant" ? "Marked Relevant" : "Marked Not relevant"}${p.local ? " on this phone" : ""}${p.fields.Placed ? " · notes placed" : ""}${p.reason ? ` · ${esc(p.reason)}` : ""}</div>` : ""}
    ${pdf && pdf.deep ? deepHTML(p, pdf) : ""}
    ${p.abstract ? `<h2 class="sub">Abstract</h2><p class="abstract">${esc(p.abstract)}</p>` : ""}
    <details class="more"><summary>Where it came from</summary>
      ${f["Found for"] ? `<p><b>Found for:</b> ${esc(f["Found for"])}</p>` : ""}
      ${f.Held ? `<p><b>Held:</b> ${esc(f.Held)}</p>` : ""}
      ${f.Imported ? `<p><b>Imported:</b> ${esc(f.Imported)}</p>` : ""}
      <p><b>List:</b> ${esc(p.digest.replace(/\.md$/, ""))}${p.section ? " · " + esc(p.section) : ""}</p>
    </details>
  </article>`;
  bar.innerHTML = p.mark === "none"
    ? `<button type="button" class="act" data-mark="not">${ICON.x}Not</button><button type="button" class="act small" data-mark="later">${ICON.later}Later</button><button type="button" class="act primary" data-mark="relevant">${ICON.check}Relevant</button>`
    : `<button type="button" class="act small" data-step="-1" ${i ? "" : "disabled"}>${ICON.prev}</button><button type="button" class="act" data-mark="${p.mark === "relevant" ? "not" : "relevant"}">Change to ${p.mark === "relevant" ? "Not" : "Relevant"}</button><button type="button" class="act small" data-mark="none">Clear</button><button type="button" class="act small" data-step="1" ${i < ps.length - 1 ? "" : "disabled"}>${ICON.next}</button>`;
  setTimeout(prefetch, 400);
}
function markPaper(p, mark) {
  const ps = paperList(), i = ps.indexOf(p), k = p.digest + "|" + p.key;
  if (mark === "later") {
    later[k] = Date.now(); lsSet(LS.later, later);
    const next = paperList().find(x => x !== p && x.bucket === filter);
    cur.papers = next ? next.digest + "|" + next.key : k;
    paint(); toast("Moved to the end of the list"); return;
  }
  const before = p.mark;
  delete later[k]; lsSet(LS.later, later);
  act({ do: "mark", digest: p.digest, key: p.key, mark });
  const next = ps[i + 1] || ps[i - 1];
  if (filter !== "decided") cur.papers = next ? next.digest + "|" + next.key : null;
  paint(); window.scrollTo(0, 0);
  const undo = () => { act({ do: "mark", digest: p.digest, key: p.key, mark: before }); cur.papers = k; paint(); };
  if (mark === "not") askReason(p, undo);
  else toast(mark === "relevant" ? "Relevant: the Mac will fetch it and add notes" : "Mark cleared", undo);
  prefetch();
}

function askReason(p, undo) {
  const t = $("#toast");
  t.innerHTML = `<div class="why-not"><div class="wn-top"><span>Not relevant. Why? <small>optional</small></span><button type="button" data-undo>Undo</button></div><div class="chipsrow">${NOT_REASONS.map(r => `<button type="button" data-why="${esc(r)}">${esc(r)}</button>`).join("")}</div></div>`;
  t.classList.add("on", "wide");
  const close = () => t.classList.remove("on", "wide");
  t.onclick = e => {
    const w = e.target.closest("[data-why]");
    if (w) {
      close();
      const q = queue.find(a => a.do === "mark" && a.digest === p.digest && a.key === p.key && a.mark === "not");
      if (q) { q.reason = w.dataset.why; lsSet(LS.queue, queue); build(); paint(); }   // not saved yet: goes with the mark
      else act({ do: "reason", digest: p.digest, key: p.key, reason: w.dataset.why });
      toast(`Noted: ${w.dataset.why}`);
    } else if (e.target.closest("[data-undo]")) { close(); undo(); }
  };
  clearTimeout(toastT); toastT = setTimeout(close, 9000);
}

// ---------------------------------------------------------------- deep read (deepread.py on the Mac: deep/<hash>.json)
const deeps = {};   // file -> brief, or "loading" / "failed"
async function deepGet(file) {
  if (deeps[file] && deeps[file] !== "failed") return deeps[file];
  deeps[file] = "loading";
  try {
    let d = await idbGet("deep:" + file);
    if (!d) { const t = await raw(file, PDF_BRANCH); if (!t) throw new Error("not on GitHub"); d = JSON.parse(t); idbSet("deep:" + file, d); }
    return (deeps[file] = d);
  } catch { deeps[file] = "failed"; return null; }
}
function deepHTML(p, e) {
  const d = deeps[e.deep];
  if (!d || d === "loading" || d === "failed") {
    if (!d) deepGet(e.deep).then(() => { if (cur.papers === p.digest + "|" + p.key && tab === "papers" && $("#reader").hidden) paint(); });
    return `<section class="deep"><h2 class="sub">Deep read</h2><p class="dim">${d === "failed" ? (navigator.onLine ? "Couldn't load the deep read." : "Offline, and the deep read isn't on the phone yet.") : "Loading the deep read…"}</p></section>`;
  }
  const pg = x => x.page ? `<button type="button" class="pg" data-page="${+x.page}"${x.quote ? ` data-q="${esc(x.quote)}"` : ""}>p. ${+x.page}</button>` : "";
  const q = x => x.quote ? `<span class="qq">“${esc(x.quote)}”</span>` : "";
  const li = (h, xs, f) => xs && xs.length ? `<h3>${h}</h3><ul>${xs.map(f).join("")}</ul>` : "";
  const para = (h, v, cls) => v ? `<h3>${h}</h3><p${cls ? ` class="${cls}"` : ""}>${esc(v)}</p>` : "";
  return `<section class="deep"><h2 class="sub">Deep read of the whole PDF</h2>
    <p class="dim">${d.pages ? `${d.pages} pages` : ""}${d.partial ? ", the start only (long document)" : ""}. Tap a page to open it in the reader.</p>`
    + para("Summary", d.summary) + para("Argument", d.argument) + para("Data and method", d.data_method)
    + li("Findings", d.findings, x => `<li>${esc(x.text)} ${pg(x)}${q(x)}</li>`)
    + li("Answers to your section questions", d.answers, x => `<li><b>${esc(model.titles[x.section] || x.section || "")}</b>${x.question ? `<span class="dq">${esc(x.question)}</span>` : ""}${esc(x.answer || x.text || "")} ${pg(x)}${q(x)}</li>`)
    + li("Limitations", d.limitations, x => `<li>${esc(x.text)} ${pg(x)}</li>`)
    + para("Against common claims", d.against, "against") + para("How the thesis could use it", d.use)
    + `<p class="dim small">Quotes were checked on their PDF page${d.quotes_dropped ? `; ${d.quotes_dropped} that weren't there were left out` : ""}. Advice for deciding, not notes.</p></section>`;
}

// ---------------------------------------------------------------- PDF reader (pdf.js, vendor/pdfjs)
let PDFJS = null, reader = null;
async function pdfBytes(file) {
  let b = await idbGet("pdf:" + file);
  if (!b) { b = await raw(file, PDF_BRANCH, "buffer"); if (!b) throw new Error("The PDF is not on GitHub yet"); await idbSet("pdf:" + file, b); pdfKeep(file); }
  return b;
}
function pdfKeep(file) {   // keep the newest 30 PDFs on the phone
  const ks = lsGet("tr_pdfs", []).filter(x => x !== file); ks.push(file);
  while (ks.length > 30) { const old = ks.shift(); idbSet("pdf:" + old, undefined); }
  lsSet("tr_pdfs", ks);
}
function prefetch() {   // the next papers' PDFs, so they open at once (and offline)
  if (!model || !navigator.onLine) return;
  const ps = paperList(), i = Math.max(0, ps.findIndex(x => x.digest + "|" + x.key === cur.papers));
  ps.slice(i, i + 3).forEach(p => { const e = model.pdfs[p.digest + "|" + p.key]; if (e) { pdfBytes(e.file).catch(() => {}); if (e.deep && !deeps[e.deep]) deepGet(e.deep); } });
}
async function openReader(p, page = 0, quote = "") {
  const e = model.pdfs[p.digest + "|" + p.key]; if (!e) return;
  const el = $("#reader");
  el.hidden = false; document.body.classList.add("reading");
  el.innerHTML = `<div class="rd-top"><button type="button" class="icon" data-rd="close" aria-label="Close reader">${ICON.x}</button><div class="rd-t">${esc(p.meta.title || "")}</div><span class="rd-pg" id="rd-pg"></span><button type="button" class="icon" data-rd="out" aria-label="Zoom out">−</button><button type="button" class="icon" data-rd="in" aria-label="Zoom in">+</button></div>
    ${quote ? `<div class="rd-q" id="rd-q"><span>Look for on p. ${page}: “${esc(quote)}”</span><button type="button" class="icon" data-rd="q" aria-label="Hide">${ICON.x}</button></div>` : ""}
    <div class="rd-pages" id="rd-pages"><p class="loading">Loading PDF…</p></div>
    <div class="rd-bar">${p.mark === "none" ? `<button type="button" class="act" data-rdmark="not">${ICON.x}Not</button><button type="button" class="act small" data-rdmark="later">${ICON.later}Later</button><button type="button" class="act primary" data-rdmark="relevant">${ICON.check}Relevant</button>` : `<button type="button" class="act" data-rd="close">Back to the card</button>`}</div>`;
  reader = { p, zoom: 1, doc: null, page };
  try {
    if (!PDFJS) { PDFJS = await import("./vendor/pdfjs/pdf.min.mjs"); PDFJS.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.mjs"; }
    const bytes = await pdfBytes(e.file);
    const doc = await PDFJS.getDocument({ data: new Uint8Array(bytes.slice(0)), cMapUrl: "./vendor/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "./vendor/pdfjs/standard_fonts/", isEvalSupported: false }).promise;
    if (!reader || reader.p !== p) return;
    reader.doc = doc;
    drawPages();
  } catch (x) { const b = $("#rd-pages"); if (b) b.innerHTML = `<p class="loading">${esc(navigator.onLine ? "Couldn't open the PDF: " + x.message : "Offline, and this PDF isn't on the phone yet.")}</p>`; }
}
function drawPages() {
  const box = $("#rd-pages"), doc = reader && reader.doc; if (!box || !doc) return;
  const w = box.clientWidth - 16, dpr = Math.min(3, devicePixelRatio || 1);
  box.innerHTML = Array.from({ length: doc.numPages }, (_, i) => `<div class="rd-page" data-n="${i + 1}"><canvas></canvas></div>`).join("");
  const draw = async div => {
    if (div.dataset.done) return; div.dataset.done = "1";
    const pg = await doc.getPage(+div.dataset.n), vp0 = pg.getViewport({ scale: 1 });
    const scale = (w / vp0.width) * reader.zoom, vp = pg.getViewport({ scale: scale * dpr });
    const c = $("canvas", div); c.width = vp.width; c.height = vp.height; c.style.width = (vp.width / dpr) + "px"; c.style.height = (vp.height / dpr) + "px";
    div.style.minHeight = "";
    await pg.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
  };
  doc.getPage(1).then(pg => { const vp = pg.getViewport({ scale: 1 }); const h = (w / vp.width) * reader.zoom * vp.height; box.querySelectorAll(".rd-page").forEach(d => d.style.minHeight = h + "px");
    const go = reader && reader.page; if (go > 1 && go <= doc.numPages) { reader.page = 0; const el = box.querySelector(`.rd-page[data-n="${go}"]`); box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 8; which(); } });
  const io = new IntersectionObserver(es => es.forEach(en => { if (en.isIntersecting) draw(en.target); }), { root: box, rootMargin: "600px 0px" });
  const pages = [...box.querySelectorAll(".rd-page")], pg = $("#rd-pg");
  const which = () => { const top = box.scrollTop + box.clientHeight / 3; const cur = pages.find(d => d.offsetTop + d.offsetHeight > top) || pages[pages.length - 1]; if (cur && pg) pg.textContent = `${cur.dataset.n} / ${doc.numPages}`; };
  box.onscroll = which; setTimeout(which, 50);
  box.querySelectorAll(".rd-page").forEach(d => io.observe(d));
  reader.io && reader.io.disconnect(); reader.io = io;
}
function closeReader() {
  const el = $("#reader"); el.hidden = true; el.innerHTML = ""; document.body.classList.remove("reading");
  if (reader && reader.io) reader.io.disconnect();
  if (reader && reader.doc) reader.doc.destroy();
  reader = null;
}

// ---- instruments
function valText(c, v) {
  if (isEmpty(v)) return "";
  if (Array.isArray(v)) return v.join(", ");
  if (c && c.kind === "number" && typeof v === "number") return v.toLocaleString("en-GB");
  return String(v);
}
function quoteHTML(r, c) {
  if (c.sourced === false || c.computed) return "";
  const src = r.sources[c.key] || [], ag = (r.agreement || {})[c.key];
  const dis = differs(ag) ? `<div class="dis"><b>Runs disagreed</b> (${ag.runs || (ag.values || []).length} drafts): ${(ag.values || []).map(x => esc(valText(c, x))).join(" · ")}</div>` : "";
  if (!src.length) return `<div class="q none">No source for this value${dis}</div>`;
  const s = src.find(x => x.quote && x.check === "quote found") || src.find(x => x.quote) || src[0];
  const ck = (s.support === "supports" ? "supports the value · " : "") + (s.check === "quote found" ? "found on the page" : s.check === "quote not on the page" ? "not found on the page" : s.check || (s.quote ? "not checked" : "no quote"));
  const sup = s.support && s.support !== "supports" ? `<div class="dis">${s.support === "no" ? "Quotes don't show this value" : s.support === "unclear" ? "Can't tell from the quotes" : "Quotes show only part of it"}${s.support_why ? ": " + esc(s.support_why) : ""}</div>` : "";
  const u = safeUrl(s.url);
  const ctx = s.context ? (() => { const e = esc(s.context), qe = esc(s.quote || ""), i = qe ? e.toLowerCase().indexOf(qe.toLowerCase()) : -1;
    return `<div class="ctx">${i < 0 ? e : e.slice(0, i) + "<mark>" + e.slice(i, i + qe.length) + "</mark>" + e.slice(i + qe.length)}</div>`; })() : "";
  const when = s.retrieved ? ` · checked ${esc(s.retrieved)}` : "";
  return `<div class="q">${ctx || (s.quote ? `<div class="qt">“${esc(s.quote)}”</div>` : "")}${sup}<div class="qm">${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(s.title || host(u))}</a>` : ""}<span>${esc(ck)}${when}</span>${src.length > 1 ? `<span>+${src.length - 1} more</span>` : ""}</div>${dis}</div>`;
}
function fieldHTML(r, c) {
  const k = c.key, st = r.fstat[k], mark = r.checks[k] || {};
  const v = valText(c, r[k]), u = c.kind === "url" ? safeUrl(r[k]) : "";
  const btns = st === "own" ? "" : `<div class="fbtn"><button type="button" class="okb${st === "ok" ? " on" : ""}" data-ck="${k}" data-s="ok" aria-pressed="${st === "ok"}">${st === "ok" ? "Checked ✓" : "OK"}</button><button type="button" class="flb${st === "flag" ? " on" : ""}" data-ck="${k}" data-s="flag" aria-pressed="${st === "flag"}">${st === "flag" ? "Flagged" : "Flag"}</button></div>`;
  return `<div class="f ${st}" data-f="${k}"><div class="lab">${esc(c.label)}<span class="st">${ST[st] || ""}</span></div>
    <div class="val">${u ? `<a href="${esc(u)}" target="_blank" rel="noopener">${esc(host(u))}</a>` : esc(v)}</div>${quoteHTML(r, c)}${btns}
    ${st === "flag" && mark.note && noting !== k ? `<div class="fnote">${esc(mark.note)}</div>` : ""}
    ${noting === k ? `<div class="note"><textarea id="note-${k}" placeholder="What is wrong? (optional)">${esc(mark.note || "")}</textarea><div class="fbtn"><button type="button" data-note-save="${k}">Save note</button></div></div>` : ""}</div>`;
}
function paintRows() {
  const rows = model.rows;
  if (cur.rows === "list" || !rows.length) {
    main.innerHTML = failuresHTML() + (rows.length ? `<div class="rowlist">${rows.map(r => { const n = Object.values(r.fstat).filter(s => s === "open" || s === "flag").length;
      return `<button type="button" data-open="${esc(r.id)}"><div class="rid">${esc(r.id)}</div><div class="nm">${esc(r.name || "")}</div><div class="sub">${[r.agency, CN[r.country] || r.country, r.type].filter(Boolean).map(esc).join(" · ")}</div><div class="need">${n ? plural(n, "field") + " to look at" : "Ready to verify"}</div></button>`; }).join("")}</div>`
      : `<div class="empty"><h2>All verified</h2><p>No benchmark rows wait for you.</p></div>`);
    bar.innerHTML = "";
    return;
  }
  let i = rows.findIndex(r => r.id === cur.rows);
  if (i < 0) i = 0;
  const r = rows[i];
  if (cur.rows !== r.id) { noting = null; fieldIdx = 0; }
  cur.rows = r.id; lsSet(LS.cur, cur);
  const n = { open: 0, auto: 0, ok: 0, flag: 0, empty: 0 };
  Object.values(r.fstat).forEach(s => { if (s in n) n[s]++; });
  const left = n.open + n.flag;
  const groups = GROUPS.map(([h, ks]) => {
    const cs = ks.map(k => model.col[k]).filter(Boolean);
    const need = cs.filter(c => r.fstat[c.key] !== "empty" && (r.look.has(c.key) || ["open", "flag"].includes(r.fstat[c.key])));
    const rest = cs.filter(c => !need.includes(c) && r.fstat[c.key] !== "empty");
    const empty = cs.filter(c => r.fstat[c.key] === "empty");
    const nLeft = need.filter(c => ["open", "flag"].includes(r.fstat[c.key])).length;
    return `<section class="grp"><h2>${h}${nLeft ? `<small>${nLeft} to look at</small>` : need.length ? `<small style="color:var(--accent)">done</small>` : ""}</h2>
      ${need.map(c => fieldHTML(r, c)).join("")}
      ${rest.length ? `<details class="fold"${need.length ? "" : " open"}><summary>${plural(rest.length, "field")} already sure</summary>${rest.map(c => fieldHTML(r, c)).join("")}</details>` : ""}
      ${empty.length ? `<p class="small-list"><span>Not found:</span> ${empty.map(c => esc(c.label)).join(", ")}</p>` : ""}</section>`;
  }).join("");
  const url = safeUrl(r.url);
  const allSrc = Object.values(r.sources).flat(), dead = allSrc.filter(x => /page gone/.test(x.check || "")).length;
  const dates = allSrc.map(x => x.retrieved).filter(Boolean).sort();
  const label = r.evidence_label;
  const info = `<dl class="facts">
      <dt>Counts</dt><dd>${r.scope === "benchmark" ? "Yes, a benchmark row" : esc(r.scope || "")}${/borderline/i.test(r.notes || "") ? ` · <span class="against">borderline: see Notes</span>` : ""}</dd>
      <dt>Evidence</dt><dd>${label ? `<b class="ev ev-${esc(label)}">${esc(label)}</b>` : "not coded"}${r.eval_result ? ` · result ${esc(r.eval_result)}` : ""}${r.evaluation_summary ? `<div class="evs">${esc(String(r.evaluation_summary).slice(0, 220))}${String(r.evaluation_summary).length > 220 ? "…" : ""}</div>` : ""}</dd>
      <dt>Sources</dt><dd>${allSrc.length} pages${dates.length ? `, checked ${esc(dates[0])}${dates[0] !== dates[dates.length - 1] ? " – " + esc(dates[dates.length - 1]) : ""}` : ""}${dead ? ` · <span class="against">${dead} dead link${dead === 1 ? "" : "s"}</span>` : ""}</dd></dl>`;
  const seg = `<div class="chips" role="group" aria-label="How to check"><button type="button" class="chip" data-rowmode="one" aria-pressed="${rowMode === "one"}">One field at a time</button><button type="button" class="chip" data-rowmode="all" aria-pressed="${rowMode === "all"}">All fields</button></div>`;
  if (rowMode === "one") return paintFieldMode(r, i, rows, info, seg, url);
  main.innerHTML = failuresHTML() + `<div class="rowhead"><div class="pos"><span class="rid">${esc(r.id)}</span><span>${i + 1} of ${rows.length} to verify</span><span class="sp"></span><button type="button" class="chip" data-open="list">All rows</button></div>
    <h1>${esc(r.name || "")}</h1><div class="by">${[r.agency, CN[r.country] || r.country, r.type].filter(Boolean).map(esc).join(" · ")}</div>
    <div class="prog">${left ? `<span><i class="o"></i><b>${plural(left, "field")} need${left === 1 ? "s" : ""} your look</b></span>` : `<span><i class="c"></i><b>Nothing uncertain left: verify it</b></span>`}<span><i class="a"></i>${n.auto} pre-ticked</span>${n.ok ? `<span><i class="c"></i>${n.ok} checked by you</span>` : ""}${n.empty ? `<span><i></i>${n.empty} not found</span>` : ""}</div>
    ${info}${url ? `<div class="links"><a class="lnk" href="${esc(url)}" target="_blank" rel="noopener">Programme page</a></div>` : ""}</div>${seg}${groups}`;
  bar.innerHTML = `<button type="button" class="act small" data-row-step="-1" ${i ? "" : "disabled"} aria-label="Previous row">${ICON.prev}</button>
    <button type="button" class="act ${left ? "" : "primary"}" data-verify ${left ? "disabled" : ""}>${ICON.check}${left ? `${left} left to check` : "Verify row"}</button>
    <button type="button" class="act small" data-row-step="1" ${i < rows.length - 1 ? "" : "disabled"} aria-label="Next row">${ICON.next}</button>`;
  if (noting) { const t = $("#note-" + noting); if (t) t.focus(); }
}
// one uncertain field per screen with OK / Flag buttons (no swipes: Pyry, 2026-12-18); Verify at the end
function lookFields(r) {
  return GROUPS.flatMap(([, ks]) => ks).map(k => model.col[k]).filter(c => c && r.fstat[c.key] !== "empty" && (r.look.has(c.key) || ["open", "flag"].includes(r.fstat[c.key])));
}
function paintFieldMode(r, i, rows, info, seg, url) {
  const fs = lookFields(r), left = fs.filter(c => ["open", "flag"].includes(r.fstat[c.key])).length;
  fieldIdx = Math.max(0, Math.min(fieldIdx, fs.length));
  const head = `<div class="rowhead"><div class="pos"><span class="rid">${esc(r.id)}</span><span>${i + 1} of ${rows.length} to verify</span><span class="sp"></span><button type="button" class="chip" data-open="list">All rows</button></div>
    <h1>${esc(r.name || "")}</h1><div class="by">${[r.agency, CN[r.country] || r.country, r.type].filter(Boolean).map(esc).join(" · ")}</div>
    <details class="more"><summary>About this row</summary>${info}${url ? `<div class="links"><a class="lnk" href="${esc(url)}" target="_blank" rel="noopener">Programme page</a></div>` : ""}</details></div>`;
  const dots = `<div class="fdots" aria-hidden="true">${fs.map((c, j) => `<i class="${r.fstat[c.key]}${j === fieldIdx ? " cur" : ""}"></i>`).join("")}<i class="${left ? "" : "ok"}${fieldIdx === fs.length ? " cur" : ""}"></i></div>`;
  let body;
  if (fieldIdx < fs.length) {
    const c = fs[fieldIdx];
    body = `<div class="fpos">Field ${fieldIdx + 1} of ${fs.length}${left ? ` · ${left} still to check` : " · all checked"}</div><div class="fcard" id="fcard">${fieldHTML(r, c)}</div>`;
  } else {
    body = `<div class="fdone"><h2>${left ? `${left} field${left === 1 ? "" : "s"} still to check` : "All uncertain fields checked"}</h2><p>${left ? "Go back and tick or flag them, or flag what is wrong to fix on the Mac." : `${r.fstat ? Object.values(r.fstat).filter(x => x === "auto").length : 0} more were pre-ticked because their quote was found on the source page.`}</p></div>`;
  }
  main.innerHTML = failuresHTML() + head + seg + dots + body;
  bar.innerHTML = fieldIdx < fs.length
    ? `<button type="button" class="act small" data-fstep="-1" ${fieldIdx || i ? "" : "disabled"} aria-label="Previous">${ICON.prev}</button><button type="button" class="act" data-fck="flag">Flag</button><button type="button" class="act primary" data-fck="ok">${ICON.check}OK</button>`
    : `<button type="button" class="act small" data-fstep="-1" ${fs.length ? "" : "disabled"} aria-label="Previous">${ICON.prev}</button><button type="button" class="act ${left ? "" : "primary"}" data-verify ${left ? "disabled" : ""}>${ICON.check}Verify row</button><button type="button" class="act small" data-row-step="1" ${i < rows.length - 1 ? "" : "disabled"} aria-label="Next row">${ICON.next}</button>`;
  if (noting) { const t = $("#note-" + noting); if (t) t.focus(); }
}
function fieldCheck(field, s) {
  const r = model.rows.find(x => x.id === cur.rows); if (!r) return;
  if (s === "ok") { noting = null; if (r.fstat[field] !== "ok") act({ do: "check", row: r.id, field, s: "ok" }); fieldIdx++; }
  else { if (r.fstat[field] !== "flag") act({ do: "check", row: r.id, field, s: "flag" }); noting = field; }
  paint(); window.scrollTo(0, 0);
}
function check(field, s) {
  const r = model.rows.find(x => x.id === cur.rows); if (!r) return;
  const was = r.fstat[field];
  if (s === "flag") {
    if (was === "flag") { noting = null; act({ do: "check", row: r.id, field, s: null }); }
    else { noting = field; act({ do: "check", row: r.id, field, s: "flag" }); }
  } else {
    noting = null;
    act({ do: "check", row: r.id, field, s: was === "ok" ? null : "ok" });
  }
  const y = window.scrollY; paint(); window.scrollTo(0, y);
}
function verify() {
  const rows = model.rows, i = rows.findIndex(x => x.id === cur.rows), r = rows[i]; if (!r) return;
  act({ do: "verify", row: r.id });
  const next = rows[i + 1] || rows[i - 1];
  cur.rows = next ? next.id : null; noting = null; fieldIdx = 0;
  paint(); window.scrollTo(0, 0);
  toast(`${r.id} verified`, () => { act({ do: "unverify", row: r.id }); cur.rows = r.id; paint(); });
}

// ---------------------------------------------------------------- toast, sheets
let toastT = null;
function toast(msg, undo) {
  const t = $("#toast");
  t.innerHTML = `<span>${esc(msg)}</span>${undo ? `<button type="button">Undo</button>` : ""}`;
  t.onclick = null; t.classList.remove("wide");
  t.classList.add("on");
  if (undo) $("button", t).onclick = () => { t.classList.remove("on"); undo(); };
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("on"), undo ? 6000 : 3000);
}
function showSetup(err) {
  const sh = $("#sheet");
  sh.hidden = false;
  sh.innerHTML = `<div class="sh" role="dialog" aria-modal="true" aria-labelledby="sh-h">
    <div class="setup" style="margin:0;box-shadow:none;padding:4px">
    <div class="logo"><svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
    <h1 id="sh-h">Review your papers and benchmark rows on the phone</h1>
    <p>This page reads the thesis repo with a GitHub token that stays on this phone. Make one that can only touch the thesis repo:</p>
    <ol>
      <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → new fine-grained token</a>.</li>
      <li>Name it "Phone review", expiry as you like (1 year is fine).</li>
      <li>Repository access: <b>Only select repositories</b> → <b>${esc(REPO.owner)}/${esc(REPO.name)}</b>.</li>
      <li>Permissions → Repository permissions → <b>Contents: Read and write</b>. Nothing else.</li>
      <li>Generate, copy, and paste it here.</li>
    </ol>
    <input id="tok" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_…" aria-label="GitHub token">
    ${err ? `<p class="err">${esc(err)}</p>` : ""}
    <div class="row">${token ? `<button type="button" class="btn" data-close>Cancel</button>` : ""}<button type="button" class="btn primary" id="tok-save">Connect</button></div>
    </div></div>`;
  $("#tok-save").onclick = async () => {
    const v = $("#tok").value.trim(); if (!v) return;
    const b = $("#tok-save"); b.disabled = true; b.textContent = "Checking…";
    const old = token; token = v;
    try {
      const r = await gh(`/repos/${REPO.owner}/${REPO.name}`);
      if (!r.ok) throw new Error(r.status === 404 ? "This token can't see the thesis repo: pick it under Repository access." : `GitHub said ${r.status}`);
      const j = await r.json();
      if (j.permissions && !j.permissions.push) throw new Error("The token can read but not write: set Contents to Read and write.");
      lsSet(LS.token, v); sh.hidden = true; sh.innerHTML = ""; load();
    } catch (e) { token = old; showSetup(e.message); }
  };
}
function showMenu() {
  const sh = $("#sheet");
  sh.hidden = false;
  const at = data ? new Date(data.at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "never";
  sh.innerHTML = `<div class="sh" role="dialog" aria-modal="true" aria-labelledby="mh"><h2 id="mh">Thesis review</h2>
    <dl><dt>Repo</dt><dd>${esc(REPO.owner)}/${esc(REPO.name)}</dd><dt>Loaded</dt><dd>${esc(at)}</dd>
    <dt>Not saved yet</dt><dd>${queue.length}</dd><dt>Waiting for Mac</dt><dd>${sent.length}</dd></dl>
    <p>Your marks are saved to GitHub as small files. The Mac app applies them within a couple of minutes while it's open (or when you next open it), with the same effect as its own buttons: Relevant fetches the PDF and adds notes, and your marks teach the agents.</p>
    <div class="row"><button type="button" class="btn" id="m-reset-later">Clear "Later"</button><button type="button" class="btn" id="m-token">Change token</button></div>
    <div class="row"><button type="button" class="btn" id="m-out">Sign out</button><button type="button" class="btn primary" data-close>Done</button></div></div>`;
  $("#m-token").onclick = () => showSetup();
  $("#m-reset-later").onclick = () => { later = {}; lsSet(LS.later, later); sh.hidden = true; paint(); };
  $("#m-out").onclick = () => {
    if (queue.length && !$("#m-out").dataset.sure) { $("#m-out").dataset.sure = "1"; $("#m-out").textContent = `${plural(queue.length, "tap")} not saved: tap again`; return; }
    localStorage.removeItem(LS.token); token = ""; data = null; model = null; idbSet("data", null); sh.hidden = true; paint();
  };
}

// ---------------------------------------------------------------- events
document.addEventListener("click", e => {
  const t = e.target.closest("button"); if (!t) return;
  if (t.dataset.tab) { tab = t.dataset.tab; lsSet(LS.tab, tab); noting = null; paint(); window.scrollTo(0, 0); return; }
  if (t.dataset.filter) { filter = t.dataset.filter; lsSet(LS.filter, filter); cur.papers = null; paint(); return; }
  if (t.dataset.mark) { const p = model && paperList().find(x => x.digest + "|" + x.key === cur.papers); if (p) markPaper(p, t.dataset.mark); return; }
  if (t.dataset.step) { const ps = paperList(), i = ps.findIndex(x => x.digest + "|" + x.key === cur.papers), n = ps[i + +t.dataset.step]; if (n) { cur.papers = n.digest + "|" + n.key; paint(); window.scrollTo(0, 0); } return; }
  if (t.dataset.ck) { if (rowMode === "one") fieldCheck(t.dataset.ck, t.dataset.s); else check(t.dataset.ck, t.dataset.s); return; }
  if (t.dataset.fck) { const r = model.rows.find(x => x.id === cur.rows), fs = r ? lookFields(r) : []; if (fs[fieldIdx]) fieldCheck(fs[fieldIdx].key, t.dataset.fck); return; }
  if (t.dataset.fstep) { if (fieldIdx > 0) { fieldIdx--; noting = null; paint(); } else { const rs = model.rows, i = rs.findIndex(x => x.id === cur.rows); if (rs[i - 1]) { cur.rows = rs[i - 1].id; fieldIdx = 0; noting = null; paint(); } } window.scrollTo(0, 0); return; }
  if (t.dataset.rowmode) { rowMode = t.dataset.rowmode; lsSet(LS.rowMode, rowMode); fieldIdx = 0; noting = null; paint(); return; }
  if ("read" in t.dataset) { const p = paperList().find(x => x.digest + "|" + x.key === cur.papers); if (p) openReader(p); return; }
  if (t.dataset.page) { const p = paperList().find(x => x.digest + "|" + x.key === cur.papers); if (p) openReader(p, +t.dataset.page, t.dataset.q || ""); return; }
  if (t.dataset.rd === "close") { closeReader(); return; }
  if (t.dataset.rd === "q") { $("#rd-q")?.remove(); return; }
  if (t.dataset.rd === "in" || t.dataset.rd === "out") { if (reader) { reader.zoom = Math.max(.6, Math.min(3, reader.zoom * (t.dataset.rd === "in" ? 1.25 : .8))); drawPages(); } return; }
  if (t.dataset.rdmark) { const p = reader && reader.p; closeReader(); if (p) { const q = paperList().find(x => x.digest === p.digest && x.key === p.key); if (q) markPaper(q, t.dataset.rdmark); } return; }
  if (t.dataset.noteSave) {
    const k = t.dataset.noteSave, v = ($("#note-" + k) || {}).value || "";
    act({ do: "check", row: cur.rows, field: k, s: "flag", note: v.trim().slice(0, 300) }); noting = null;
    if (rowMode === "one") fieldIdx++;
    const y = window.scrollY; paint(); window.scrollTo(0, y); return;
  }
  if ("verify" in t.dataset) { verify(); return; }
  if (t.dataset.rowStep) { const rs = model.rows, i = rs.findIndex(x => x.id === cur.rows), n = rs[i + +t.dataset.rowStep]; if (n) { cur.rows = n.id; noting = null; fieldIdx = 0; paint(); window.scrollTo(0, 0); } return; }
  if (t.dataset.open) { cur.rows = t.dataset.open; noting = null; fieldIdx = 0; paint(); window.scrollTo(0, 0); return; }
  if ("dismiss" in t.dataset) { dismissed.push(...model.failures.map(e => e.file + "#" + (e.i ?? ""))); lsSet(LS.dismissed, dismissed.slice(-500)); build(); paint(); return; }
  if ("close" in t.dataset) { $("#sheet").hidden = true; return; }
  if (t.id === "sync") { flush(); load(); return; }
  if (t.id === "menu") { showMenu(); return; }
});
$("#sheet").addEventListener("click", e => { if (e.target.id === "sheet" && token) e.currentTarget.hidden = true; });
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && reader) { closeReader(); return; }
  if (e.target.closest("input,textarea") || !model) return;
  if (tab === "papers") {
    const p = paperList().find(x => x.digest + "|" + x.key === cur.papers);
    if (p && p.mark === "none" && e.key === "ArrowRight") markPaper(p, "relevant");
    if (p && p.mark === "none" && e.key === "ArrowLeft") markPaper(p, "not");
  }
});
addEventListener("online", () => { offline = false; flush(); load(true); });
addEventListener("offline", () => { offline = true; paintSync(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flush();
  else if (data && Date.now() - new Date(data.at) > 60e3) load(true);
});
addEventListener("pagehide", () => flush());

// ---------------------------------------------------------------- start
(async () => {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  const saved = await idbGet("data");
  if (saved) { data = saved; build(); }
  paint();
  if (token) { flush(); load(!!saved); }
})();
}
