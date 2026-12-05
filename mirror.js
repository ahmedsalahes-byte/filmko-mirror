// Second storage for the video parts: copies every Telegram part listed in the newest content export
// into private GitHub release assets (filmko-parts-mirror) on the project's accounts, 2 copies on 2 different owners.
// Zero Firestore reads: the list of parts, bot token and account tokens all come from the encrypted content export.
// State lives in backups/mirror-state.json (sha256 -> where the copies are). Adaptive: backs off on rate limits,
// re-checks that copied assets still exist and re-copies when missing, stops on a time budget and resumes next run.
const fs = require("fs");
const crypto = require("crypto");
const { execSync } = require("child_process");

const COPIES = parseInt(process.env.MIRROR_COPIES || "1", 10);
const BUDGET_MS = parseInt(process.env.MIRROR_BUDGET_MIN || "300", 10) * 60000;
const CONC = parseInt(process.env.MIRROR_CONC || "8", 10);
const T0 = Date.now();
const UA = { "User-Agent": "filmko-mirror" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function decryptContent(text, keyB64) {
  const raw = Buffer.from(String(text).trim().slice(3), "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), raw.subarray(0, 12));
  d.setAAD(Buffer.from("filmko-content")); d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8"));
}

const gh = async (token, method, url, body, headers = {}) => {
  for (let a = 0; a < 4; a++) {
    const r = await fetch(url.startsWith("http") ? url : "https://api.github.com" + url, {
      method, headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...UA, ...headers },
      body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
    });
    if ((r.status === 403 || r.status === 429) && a < 3) {
      const ra = parseInt(r.headers.get("retry-after") || "0", 10);
      await sleep(Math.min(120000, (ra || 30 * (a + 1)) * 1000)); continue;
    }
    return r;
  }
};

async function ensureRepo(owner, token) {
  const name = "filmko-parts-mirror";
  let r = await gh(token, "GET", `/repos/${owner}/${name}`);
  if (r.status === 200) return `${owner}/${name}`;
  const me = await (await gh(token, "GET", "/user")).json();
  if (!me.login) throw new Error("token invalid for " + owner);
  if (String(me.login).toLowerCase() !== owner.toLowerCase()) throw new Error("token belongs to " + me.login);
  r = await gh(token, "POST", "/user/repos", { name, private: true, auto_init: true, description: "filmko video parts second copy" });
  if (!r.ok && r.status !== 422) throw new Error(`create repo ${owner}: ${r.status}`);
  return `${owner}/${name}`;
}

const relCache = {};
function getRelease(t, tag) {
  const k = t.repo + "|" + tag;
  if (!relCache[k]) relCache[k] = getRelease0(t, tag).catch((e) => { delete relCache[k]; throw e; });
  return relCache[k];
}
async function getRelease0(t, tag) {
  const k = t.repo + "|" + tag;
  let r = await gh(t.token, "GET", `/repos/${t.repo}/releases/tags/${encodeURIComponent(tag)}`);
  if (r.status === 404) r = await gh(t.token, "POST", `/repos/${t.repo}/releases`, { tag_name: tag, name: tag, body: "filmko parts", draft: false, prerelease: false });
  if (!r.ok) throw new Error(`release ${t.repo} ${tag}: ${r.status}`);
  const j = await r.json();
  const names = new Set();
  for (let p = 1; p < 6; p++) {
    const a = await (await gh(t.token, "GET", `/repos/${t.repo}/releases/${j.id}/assets?per_page=100&page=${p}`)).json();
    if (!Array.isArray(a) || !a.length) break;
    a.forEach((x) => names.add(x.name));
    if (a.length < 100) break;
  }
  return { id: j.id, names };
}

async function tgDownload(bot, fileId, size, sha) {
  for (let a = 0; a < 4; a++) {
    const g = await (await fetch(`https://api.telegram.org/bot${bot}/getFile?file_id=${encodeURIComponent(fileId)}`)).json();
    if (!g.ok) {
      const ra = g.parameters && g.parameters.retry_after;
      if (ra) { await sleep(Math.min(60, ra) * 1000); continue; }
      throw new Error("tg getFile: " + String(g.description || "").slice(0, 60));
    }
    const r = await fetch(`https://api.telegram.org/file/bot${bot}/${g.result.file_path}`);
    if (!r.ok) { await sleep(2000 * (a + 1)); continue; }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length !== size) throw new Error(`size ${buf.length} != ${size}`);
    if (crypto.createHash("sha256").update(buf).digest("hex") !== sha) throw new Error("sha mismatch");
    return buf;
  }
  throw new Error("tg download failed");
}

function save(state, status) {
  fs.mkdirSync("backups", { recursive: true });
  fs.writeFileSync("backups/mirror-state.json", JSON.stringify(state));
  fs.writeFileSync("backups/mirror-status.json", JSON.stringify(status));
}
function push(msg) {
  try {
    execSync('git config user.name "filmko-backup" && git config user.email "backup@users.noreply.github.com" && git add backups/mirror-state.json backups/mirror-status.json', { stdio: "pipe" });
    execSync(`git diff --cached --quiet || git commit -qm "${msg}"`, { stdio: "pipe", shell: "/bin/bash" });
    for (let i = 0; i < 4; i++) { try { execSync("git pull -q --rebase && git push -q", { stdio: "pipe" }); return; } catch (e) { execSync("sleep 5"); } }
  } catch (e) { console.error("push failed", String(e.message).slice(0, 120)); }
}

(async () => {
  const ck = process.env.CONTENT_KEY;
  if (!ck) throw new Error("CONTENT_KEY missing");
  let cf = null;
  try { cf = JSON.parse(fs.readFileSync("backups/status.json", "utf8")).content; } catch (e) {}
  if (!cf || !fs.existsSync("backups/" + cf)) cf = fs.readdirSync("backups").filter((f) => f.startsWith("content-")).sort().pop();
  if (!cf) throw new Error("no content export yet");
  const out = decryptContent(fs.readFileSync("backups/" + cf, "utf8"), ck);
  const plain = (x) => (x.data && x.data.plain) || x.data || {};
  const sec = (id) => (out.secrets || []).find((x) => x.id === id);
  const bots = String(plain(sec("jobsecrets")).TG_BOT_TOKEN || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!bots.length) throw new Error("no bot token");

  // targets: one per distinct owner among the app's enabled GitHub accounts
  const items = [...(plain(sec("src_backup")).items || []), ...(plain(sec("src_video")).items || [])];
  const owners = {};
  for (const it of items) {
    const repo = it && it.extra && it.extra.repo;
    if (!it || !it.enabled || !it.key || !repo) continue;
    const o = String(repo).split("/")[0].toLowerCase();
    if (!owners[o]) owners[o] = { owner: String(repo).split("/")[0], token: it.key };
  }
  const targets = [];
  const dead = {};
  for (const o of Object.values(owners)) {
    try { targets.push({ ...o, repo: await ensureRepo(o.owner, o.token) }); } catch (e) { dead[o.owner] = String(e.message).slice(0, 80); }
  }
  if (targets.length < 1) throw new Error("no usable target: " + JSON.stringify(dead));
  const copies = Math.min(COPIES, targets.length);

  // parts
  const parts = [];
  const seen = new Set();
  for (const [work, qs] of Object.entries(out.manifests || {})) {
    for (const [q, m] of Object.entries(qs)) {
      for (const p of m.parts || []) {
        if (seen.has(p.sha256)) continue; seen.add(p.sha256);
        parts.push({ work, q, i: p.i, file_id: p.file_id, bot: p.bot || 0, size: p.size, sha: p.sha256, chat: m.chat });
      }
    }
  }
  let state = { parts: {} };
  try { state = JSON.parse(fs.readFileSync("backups/mirror-state.json", "utf8")); } catch (e) {}
  const bytes = parts.reduce((a, p) => a + p.size, 0);
  const status = { at: Date.now(), total: parts.length, bytes, targets: targets.map((t) => t.owner), dead, want: copies, done: 0, failed: 0, errs: {} };
  const tidx = (sha) => parseInt(sha.slice(0, 8), 16) % targets.length;
  const jobs = [];
  for (const p of parts) {
    const have = (state.parts[p.sha] && state.parts[p.sha].r) || [];
    for (let c = 0; c < copies; c++) {
      const t = targets[(tidx(p.sha) + c) % targets.length];
      jobs.push({ p, t, c, have: have.find((x) => x.o === t.owner) });
    }
  }
  jobs.sort((a, b) => a.c - b.c); // all first copies before any second copy
  let n = 0, since = 0, stop = false;
  const failCount = {};
  const work = async () => {
    for (;;) {
      if (stop || Date.now() - T0 > BUDGET_MS) { stop = true; return; }
      const j = jobs[n++]; if (!j) return;
      const { p, t } = j;
      const tag = "w-" + p.work;
      const asset = `${p.q}_${String(p.i).padStart(4, "0")}_${p.sha.slice(0, 8)}.bin`;
      try {
        const rel = await getRelease(t, tag);
        if (j.have && rel.names.has(j.have.a)) { status.done++; continue; }
        if (rel.names.has(asset)) { // already there (state lost): record it
          const e = state.parts[p.sha] = state.parts[p.sha] || { size: p.size, r: [] };
          if (!e.r.find((x) => x.o === t.owner)) e.r.push({ o: t.owner, repo: t.repo, tag, a: asset });
          status.done++; continue;
        }
        const buf = await tgDownload(bots[Math.min(p.bot, bots.length - 1)] || bots[0], p.file_id, p.size, p.sha);
        const r = await gh(t.token, "POST", `https://uploads.github.com/repos/${t.repo}/releases/${rel.id}/assets?name=${encodeURIComponent(asset)}`, buf, { "Content-Type": "application/octet-stream", "Content-Length": String(buf.length) });
        if (!r.ok && r.status !== 422) throw new Error("upload " + r.status);
        rel.names.add(asset);
        const e = state.parts[p.sha] = state.parts[p.sha] || { size: p.size, r: [] };
        e.r = e.r.filter((x) => x.o !== t.owner); e.r.push({ o: t.owner, repo: t.repo, tag, a: asset });
        status.done++; since++;
        if (since >= 120) { since = 0; status.at = Date.now(); save(state, status); push("mirror progress"); }
      } catch (e) {
        const m = String(e.message || e).slice(0, 60);
        status.failed++; status.errs[m] = (status.errs[m] || 0) + 1;
        failCount[p.sha] = (failCount[p.sha] || 0) + 1;
        if (/rate|403|429/.test(m)) await sleep(30000);
      }
    }
  };
  await Promise.all(Array.from({ length: CONC }, work));
  const copied = parts.filter((p) => state.parts[p.sha] && state.parts[p.sha].r.length >= 1).length;
  const full = parts.filter((p) => state.parts[p.sha] && state.parts[p.sha].r.length >= copies).length;
  status.at = Date.now(); status.copied1 = copied; status.copiedFull = full; status.copiedBytes = parts.filter((p) => state.parts[p.sha]).reduce((a, p) => a + p.size, 0);
  status.complete = full === parts.length; status.stoppedByBudget = stop;
  save(state, status); push("mirror state");
  console.log(JSON.stringify({ total: parts.length, copied1: copied, full, failed: status.failed, errs: status.errs, targets: status.targets, dead }));
})().catch((e) => { console.error(e); try { fs.mkdirSync("backups", { recursive: true }); fs.writeFileSync("backups/mirror-status.json", JSON.stringify({ at: Date.now(), error: String(e.message || e).slice(0, 200) })); push("mirror error"); } catch (x) {} process.exit(1); });
