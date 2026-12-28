import seed from "./seed.json";
import { toStore, validateForSubmit, diffJa, translate, checkTranslation, requestText, expiryStrings, JA_KEYS } from "./lib.js";

const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });
const js = (code, h = {}) => new Response(code, { headers: { "content-type": "application/javascript; charset=utf-8", ...h } });
const now = () => new Date().toISOString();
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,60}$/;

// ---------- 認証（メール＋パスワード、署名付きクッキー） ----------
const enc = new TextEncoder();
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function hmac(env, msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET || ""), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toB64u(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
async function safeEq(env, a, b) { return (await hmac(env, "eq:" + a)) === (await hmac(env, "eq:" + b)); }
async function pbkdf2(pw, salt) {
  const k = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return toB64u(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, k, 256));
}
async function hashPw(pw) { const salt = crypto.getRandomValues(new Uint8Array(16)); return toB64u(salt) + ":" + (await pbkdf2(pw, salt)); }
async function checkPw(pw, stored) { const [s, h] = (stored || "").split(":"); if (!s || !h) return false; return (await pbkdf2(pw, fromB64u(s))) === h; }
async function makeSession(env, email) {
  const body = toB64u(enc.encode(JSON.stringify({ e: email, x: Date.now() + 12 * 3600e3 })));
  return body + "." + (await hmac(env, body));
}
async function authUser(env, req) {
  if (!env.SESSION_SECRET) return { error: "ログイン設定（SESSION_SECRET）がまだ完了していません。" };
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)ssmap_session=([^;]+)/);
  if (!m) return { error: "ログインが必要です。" };
  const [body, sig] = m[1].split(".");
  if (!sig || (await hmac(env, body)) !== sig) return { error: "ログインが必要です。" };
  try {
    const o = JSON.parse(new TextDecoder().decode(fromB64u(body)));
    if (o.x < Date.now()) return { error: "ログインの有効期限が切れました。" };
    return String(o.e).toLowerCase();
  } catch { return { error: "ログインが必要です。" }; }
}
async function login(env, req) {
  if (!env.SESSION_SECRET) return json({ error: "ログイン設定がまだ完了していません。" }, 503);
  await init(env);
  const b = await req.json().catch(() => ({}));
  const email = String(b.email || "").trim().toLowerCase(), pw = String(b.password || "");
  const at = await env.DB.prepare("SELECT n, at FROM attempts WHERE email=?").bind(email).first();
  if (at && at.n >= 5 && Date.now() - at.at < 15 * 60e3) return json({ error: "失敗が続いたため、15分ほどお待ちください。" }, 429);
  let ok = false;
  if (admins(env).includes(email)) ok = !!env.ADMIN_PASSWORD && (await safeEq(env, pw, env.ADMIN_PASSWORD));
  if (!ok) { const s = await env.DB.prepare("SELECT pw FROM staff WHERE email=?").bind(email).first(); ok = !!(s && s.pw && (await checkPw(pw, s.pw))); }
  if (!ok) {
    await env.DB.prepare("INSERT INTO attempts (email,n,at) VALUES (?,1,?) ON CONFLICT(email) DO UPDATE SET n=CASE WHEN ?-at>900000 THEN 1 ELSE n+1 END, at=?").bind(email, Date.now(), Date.now(), Date.now()).run();
    return json({ error: "メールアドレスまたはパスワードが違います。" }, 401);
  }
  await env.DB.prepare("DELETE FROM attempts WHERE email=?").bind(email).run();
  return json({ ok: true }, 200, { "set-cookie": `ssmap_session=${await makeSession(env, email)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200` });
}
const admins = (env) => (env.ADMIN_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// ---------- DB ----------
let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS stores (id TEXT PRIMARY KEY, sort INTEGER, published TEXT, draft TEXT, status TEXT DEFAULT 'none', note TEXT, updated_by TEXT, updated_at TEXT, submitted_by TEXT, submitted_at TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS staff (email TEXT PRIMARY KEY, stores TEXT DEFAULT '', name TEXT DEFAULT '', pw TEXT DEFAULT '')"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS images (key TEXT PRIMARY KEY, data TEXT, created_at TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS attempts (email TEXT PRIMARY KEY, n INTEGER, at INTEGER)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, store_id TEXT, action TEXT, actor TEXT, at TEXT, detail TEXT)"),
  ]);
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS hits (day TEXT, store TEXT, kind TEXT, lang TEXT, dev TEXT, n INTEGER DEFAULT 0, PRIMARY KEY (day, store, kind, lang, dev))"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS backups (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, label TEXT, data TEXT)"),
  ]);
  for (const sql of ["ALTER TABLE staff ADD COLUMN pw TEXT DEFAULT ''", "ALTER TABLE stores ADD COLUMN timing TEXT DEFAULT ''", "ALTER TABLE stores ADD COLUMN created_by TEXT DEFAULT ''"]) {
    try { await env.DB.prepare(sql).run(); } catch (e) { /* すでにある */ }
  }
  const c = await env.DB.prepare("SELECT COUNT(*) n FROM stores").first();
  if (!c.n) {
    const ids = Object.keys(seed);
    const stmts = ids.map((id, i) => env.DB.prepare("INSERT OR IGNORE INTO stores (id,sort,published,status,updated_at) VALUES (?,?,?,'none',?)").bind(id, i, JSON.stringify(seed[id]), now()));
    for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  }
  ready = true;
}
const log = (env, id, action, actor, detail) => env.DB.prepare("INSERT INTO history (store_id,action,actor,at,detail) VALUES (?,?,?,?,?)").bind(id, action, actor, now(), detail || "").run();

// ---------- 設定（次号納本日・クーポン有効期限） ----------
const LANGS5 = ["ja", "en", "zh-Hant", "ko", "th"];
async function getSettings(env) {
  const r = await env.DB.prepare("SELECT v FROM settings WHERE k='main'").first();
  const s = r ? JSON.parse(r.v) : {};
  return { deliveryDate: "", expiryDate: "", autoApply: false, currentExpiry: "", lastAppliedFor: "", appliedAt: "", ...s };
}
async function saveSettings(env, s) {
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('main',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify(s)).run();
}
const todayJst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

// 公開する直前の仕上げ: クーポン有効期限は、公開中の値を引き継ぐ（新規店舗は「今号の期限」）
function finalize(ns, pub, st) {
  const cur = st.currentExpiry ? expiryStrings(st.currentExpiry) : null;
  for (const l of LANGS5) {
    if (!ns.i18n[l]) continue;
    ns.i18n[l].couponExpiry = pub ? (pub.i18n[l]?.couponExpiry || "") : (cur ? cur[l] : "");
  }
  return ns;
}

async function publishNow(env, id, actor, bodyI18n, action) {
  const r = await env.DB.prepare("SELECT draft, published FROM stores WHERE id=?").bind(id).first();
  if (!r || !r.draft) throw new Error("下書きがありません。");
  const d = JSON.parse(r.draft);
  const pub = r.published ? JSON.parse(r.published) : null;
  d.i18n = resolveI18n(d, pub, bodyI18n);
  if (!d.i18n) throw new Error("翻訳が未作成です。先に翻訳を取り込んでください。");
  const st = await getSettings(env);
  const ns = finalize(toStore(d, d.i18n), pub, st);
  await env.DB.prepare("UPDATE stores SET published=?, draft=NULL, status='none', note='', timing='', updated_by=?, updated_at=? WHERE id=?").bind(JSON.stringify(ns), actor, now(), id).run();
  if (!pub) { const c = await env.DB.prepare("SELECT created_by FROM stores WHERE id=?").bind(id).first(); await addToStaff(env, c && c.created_by, id); }
  await log(env, id, action || "承認・公開", actor);
  await sheetBackup(env, "公開: " + id);
}

async function addToStaff(env, email, id) {
  if (!email) return;
  const r = await env.DB.prepare("SELECT stores FROM staff WHERE email=?").bind(email).first();
  if (!r) return;
  const l = (r.stores || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (l.includes("*") || l.includes(id)) return;
  l.push(id);
  await env.DB.prepare("UPDATE staff SET stores=? WHERE email=?").bind(l.join(","), email).run();
}

// 翻訳の用意（手直し > 取り込み済み > 公開中の翻訳）
function resolveI18n(d, pub, bodyI18n) {
  if (bodyI18n) return bodyI18n;
  if (d.i18n) return d.i18n;
  if (pub && diffJa(pub.i18n.ja, toStore(d, {}).i18n.ja).length === 0) return Object.fromEntries(["en", "zh-Hant", "ko", "th"].map((l) => [l, pub.i18n[l]]));
  return null;
}

// ---------- スプレッドシートへのバックアップ（Apps Script経由） ----------
async function sheetBackup(env, reason) {
  if (!env.BACKUP_URL || !env.BACKUP_TOKEN) return { skipped: true };
  let res;
  try {
    const rs = await env.DB.prepare("SELECT id, published FROM stores WHERE published IS NOT NULL ORDER BY sort, id").all();
    const all = {}; for (const r of rs.results) all[r.id] = JSON.parse(r.published);
    const top = ["tel", "address", "mapDestination", "heroImage", "menuImage", "interiorImage"];
    const sheets = {};
    const names = { ja: "日本語", en: "English", "zh-Hant": "繁體中文", ko: "한국어", th: "ไทย" };
    for (const l of LANGS5) {
      const rows = [["id", ...top, ...JA_KEYS, "menu"]];
      for (const [id, s] of Object.entries(all)) {
        const t = s.i18n[l] || {};
        rows.push([id, ...top.map((k) => String(s[k] || "")), ...JA_KEYS.map((k) => String(t[k] ?? "")), (t.menu || []).map((m) => [m.name, m.price, m.desc || "", m.badge || ""].join(" / ")).join("\n")]);
      }
      sheets[names[l]] = rows;
    }
    // 復旧用: 全データのJSONを小分けにして保存
    const j = JSON.stringify(all), chunks = [["復旧用データ（編集しないでください）"]];
    for (let i = 0; i < j.length; i += 40000) chunks.push([j.slice(i, i + 40000)]);
    sheets["復旧用JSON"] = chunks;
    const r = await fetch(env.BACKUP_URL, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ token: env.BACKUP_TOKEN, reason, count: Object.keys(all).length, sheets }), redirect: "follow" });
    const t = await r.text();
    res = { ok: t.trim() === "ok", msg: t.trim() === "ok" ? "" : "受け口の応答: " + t.slice(0, 100) };
  } catch (e) { res = { ok: false, msg: String(e.message || e).slice(0, 200) }; }
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('sheetbackup',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ at: now(), reason, ...res })).run();
  try { await imageBackup(env); } catch (e) { /* 写真の失敗は文字データの結果に影響させない */ }
  return res;
}

// アップロード写真をGoogleドライブへ（未保存の分だけ、少しずつ）
async function imageBackup(env) {
  if (!env.BACKUP_URL || !env.BACKUP_TOKEN) return { skipped: true };
  const rowS = await env.DB.prepare("SELECT v FROM settings WHERE k='imgdone'").first();
  const done = new Set(rowS ? JSON.parse(rowS.v) : []);
  const all = (await env.DB.prepare("SELECT key FROM images ORDER BY created_at").all()).results.map((r) => r.key);
  const todo = all.filter((k) => !done.has(k));
  let sent = 0, err = "";
  try {
    for (let n = 0; n < 4 && sent < todo.length; n++) {
      const batch = [];
      for (const k of todo.slice(sent, sent + 6)) { const r = await env.DB.prepare("SELECT data FROM images WHERE key=?").bind(k).first(); if (r) batch.push({ key: k, data: r.data }); }
      const r = await fetch(env.BACKUP_URL, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ token: env.BACKUP_TOKEN, images: batch }), redirect: "follow" });
      const rt = (await r.text()).trim();
      if (rt !== "ok") { err = "受け口が写真を受け付けませんでした（" + rt.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 120) + "）"; break; }
      for (const b of batch) done.add(b.key);
      sent += 6;
    }
  } catch (e) { err = String(e.message || e).slice(0, 200); }
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('imgdone',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify([...done])).run();
  const res = { total: all.length, saved: all.filter((k) => done.has(k)).length, err };
  await env.DB.prepare("INSERT INTO settings (k,v) VALUES ('imgbackup',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(JSON.stringify({ at: now(), ...res })).run();
  return res;
}

// 次号の一括反映: 予約済みの更新を公開し、全店舗のクーポン有効期限をまとめて変更
async function applyNext(env, actor) {
  const st = await getSettings(env);
  const exp = expiryStrings(st.expiryDate);
  if (!exp) throw new Error("次号のクーポン有効期限が設定されていません。");
  const rs = await env.DB.prepare("SELECT id, draft, published, status, created_by FROM stores").all();
  const snap = {};
  for (const r of rs.results) if (r.published) snap[r.id] = JSON.parse(r.published);
  await env.DB.prepare("INSERT INTO backups (at,label,data) VALUES (?,?,?)").bind(now(), "次号の一括反映の直前", JSON.stringify(snap)).run();
  await env.DB.prepare("DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY id DESC LIMIT 12)").run();
  const stmts = []; let applied = 0, expUpdated = 0;
  for (const r of rs.results) {
    let pub = r.published ? JSON.parse(r.published) : null;
    let publishedNow = false;
    if (r.status === "scheduled" && r.draft) {
      const d = JSON.parse(r.draft);
      if (d.i18n) { if (!pub) await addToStaff(env, r.created_by, r.id); pub = finalize(toStore(d, d.i18n), pub, st); publishedNow = true; applied++; }
    }
    if (!pub) continue;
    if ((pub.i18n.ja.couponExpiry || "") !== "") { for (const l of LANGS5) if (pub.i18n[l]) pub.i18n[l].couponExpiry = exp[l]; expUpdated++; }
    stmts.push(publishedNow
      ? env.DB.prepare("UPDATE stores SET published=?, draft=NULL, status='none', note='', timing='', updated_by=?, updated_at=? WHERE id=?").bind(JSON.stringify(pub), actor, now(), r.id)
      : env.DB.prepare("UPDATE stores SET published=? WHERE id=?").bind(JSON.stringify(pub), r.id));
  }
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  await saveSettings(env, { ...st, currentExpiry: st.expiryDate, lastAppliedFor: st.deliveryDate, appliedAt: now() });
  await log(env, "*", "次号の一括反映", actor, `更新${applied}件 / 有効期限を${expUpdated}店舗で変更 → ${exp.ja}`);
  await sheetBackup(env, "次号の一括反映");
  return { applied, expUpdated, expiry: exp.ja };
}

// 入力フォーム用の初期データ（公開中の店舗データ → 入力データ）
function formFromStore(s) {
  const ja = { ...s.i18n.ja };
  const j = { ...ja, privateRoom: ja.tag5 || "" };
  return { tel: s.tel || "", address: s.address || "", heroImage: s.heroImage || "", menuImage: s.menuImage || "", interiorImage: s.interiorImage || "", accessNote: s.accessNote || false, is24h: !!s.is24h, mapDestination: s.mapDestination || "", ja: j };
}

async function canEdit(env, user, id) {
  if (admins(env).includes(user)) return true;
  const own = await env.DB.prepare("SELECT created_by, published FROM stores WHERE id=?").bind(id).first();
  if (own && !own.published && own.created_by === user) return true;
  const r = await env.DB.prepare("SELECT stores FROM staff WHERE email=?").bind(user).first();
  if (!r) return false;
  const l = (r.stores || "").split(",").map((s) => s.trim());
  return l.includes("*") || l.includes(id);
}

// ---------- ルーティング ----------
export default {
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    await init(env);
    if (new Date().getUTCHours() === 18) await sheetBackup(env, "毎日の定期バックアップ"); // 日本時間 3時台
    else await imageBackup(env).catch(() => {}); // 毎時: 未保存の写真があれば少しずつ保存
    const st = await getSettings(env);
    if (st.autoApply && st.deliveryDate && todayJst() >= st.deliveryDate && st.lastAppliedFor !== st.deliveryDate) {
      try { await applyNext(env, "自動（次号納本日）"); } catch (e) { await log(env, "*", "自動反映に失敗", "システム", String(e.message || e)); }
    }
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p === "/data.js") return await publicData(env);
      if (p.startsWith("/images/")) {
        if (env.DB && /_\d{13}\.jpg$/.test(p)) {
          await init(env);
          const o = await env.DB.prepare("SELECT data FROM images WHERE key=?").bind(p.slice(1)).first();
          if (o) return new Response(Uint8Array.from(atob(o.data), (c) => c.charCodeAt(0)), { headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable" } });
        }
        return env.ASSETS.fetch(req);
      }
      if (p === "/api/hit" && req.method === "POST" && env.DB) return await recordHit(env, req);
      // ログインが必要なのは /staff /admin /api だけ。それ以外（存在しないアドレスを含む）は通常どおり配信する
      const guarded = p === "/staff" || p.startsWith("/staff/") || p === "/admin" || p.startsWith("/admin/") || p.startsWith("/api/");
      if (!guarded) return env.ASSETS.fetch(req);
      if (!env.DB && (p === "/api/login" || p.startsWith("/staff") || p.startsWith("/admin") || p.startsWith("/api/"))) return json({ error: "データベースが未設定です。" }, 503);
      if (p === "/api/login" && req.method === "POST") return await login(env, req);
      if (p === "/api/logout") return json({ ok: true }, 200, { "set-cookie": "ssmap_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
      // 以降はログインが必要
      const user = await authUser(env, req);
      if (typeof user !== "string") return p.startsWith("/api/") ? json({ error: user.error }, 401) : Response.redirect(url.origin + "/login/?next=" + encodeURIComponent(p), 302);
      await init(env);
      const isAdmin = admins(env).includes(user);
      if (!p.startsWith("/api/")) {
        if (p.startsWith("/admin") && !isAdmin) return new Response("管理者のみ利用できます。", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
        return env.ASSETS.fetch(req);
      }
      if (p.startsWith("/api/admin/") && !isAdmin) return json({ error: "管理者のみ利用できます。" }, 403);
      return await api(req, env, url, user, isAdmin);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};

// ---------- ボタンの押された回数（個人を特定する情報は保存しない） ----------
async function recordHit(env, req) {
  const ok = () => new Response(null, { status: 204 });
  try {
    const ua = req.headers.get("user-agent") || "";
    if (!ua || /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|monitor|curl|wget/i.test(ua)) return ok();
    const b = JSON.parse((await req.text()).slice(0, 500));
    const store = String(b.s || ""), kind = String(b.k || ""), lang = String(b.l || "");
    if (!ID_RE.test(store) || !["route", "tel"].includes(kind) || !LANGS5.includes(lang)) return ok();
    await init(env);
    if (!(await env.DB.prepare("SELECT 1 FROM stores WHERE id=? AND published IS NOT NULL").bind(store).first())) return ok();
    const dev = /iPhone|iPad|iPod/i.test(ua) ? "iPhone" : /Android/i.test(ua) ? "Android" : "その他";
    await env.DB.prepare("INSERT INTO hits (day,store,kind,lang,dev,n) VALUES (?,?,?,?,?,1) ON CONFLICT(day,store,kind,lang,dev) DO UPDATE SET n=n+1").bind(todayJst(), store, kind, lang, dev).run();
  } catch (e) { /* 数えられなくても利用者には影響させない */ }
  return ok();
}

async function publicData(env) {
  let stores = seed;
  try {
    if (env.DB) {
      await init(env);
      const rs = await env.DB.prepare("SELECT id, published FROM stores WHERE published IS NOT NULL ORDER BY sort, id").all();
      if (rs.results.length) { stores = {}; for (const r of rs.results) stores[r.id] = JSON.parse(r.published); }
    }
  } catch (e) { /* DBが使えないときは初期データで表示 */ }
  return js("const STORES = " + JSON.stringify(stores) + ";", { "cache-control": "public, max-age=20" });
}

async function api(req, env, url, user, isAdmin) {
  const p = url.pathname, m = req.method;
  let x;
  if (p === "/api/me") {
    const mine = isAdmin ? "*" : ((await env.DB.prepare("SELECT stores FROM staff WHERE email=?").bind(user).first()) || { stores: "" }).stores;
    const l = (mine || "").split(",").map((s) => s.trim()).filter(Boolean);
    const rs = await env.DB.prepare("SELECT id, published, draft, status, note, updated_at, timing, created_by FROM stores ORDER BY sort, id").all();
    const st = await getSettings(env);
    const stores = rs.results.filter((r) => l.includes("*") || l.includes(r.id) || (!r.published && r.created_by === user)).map((r) => {
      const pub = r.published ? JSON.parse(r.published) : null, d = r.draft ? JSON.parse(r.draft) : null;
      return { id: r.id, title: (d?.ja?.heroTitle) || pub?.i18n?.ja?.heroTitle || r.id, status: r.status, note: r.note || "", updated_at: r.updated_at, hasPublished: !!pub, timing: r.timing || "" };
    });
    return json({ email: user, isAdmin, stores, next: { deliveryDate: st.deliveryDate, expiryDate: st.expiryDate, currentExpiry: st.currentExpiry } });
  }
  if ((x = p.match(/^\/api\/store\/([^/]+)$/)) && m === "GET") {
    const id = x[1];
    if (!(await canEdit(env, user, id))) return json({ error: "この店舗の編集権限がありません。" }, 403);
    const r = await env.DB.prepare("SELECT * FROM stores WHERE id=?").bind(id).first();
    if (!r) return json({ error: "店舗が見つかりません。" }, 404);
    const pub = r.published ? JSON.parse(r.published) : null, d = r.draft ? JSON.parse(r.draft) : null;
    const st = await getSettings(env);
    return json({ id, status: r.status, timing: r.timing || "", note: r.note || "", isNew: !pub, expiryNow: pub ? (pub.i18n.ja.couponExpiry || "") : (st.currentExpiry ? expiryStrings(st.currentExpiry).ja : ""), next: { deliveryDate: st.deliveryDate, expiryDate: st.expiryDate }, published: pub, draft: d, form: d || (pub ? formFromStore(pub) : { ja: { menu: [] } }) });
  }
  if ((x = p.match(/^\/api\/store\/([^/]+)$/)) && m === "PUT") {
    const id = x[1];
    if (!(await canEdit(env, user, id))) return json({ error: "この店舗の編集権限がありません。" }, 403);
    const r = await env.DB.prepare("SELECT status, draft FROM stores WHERE id=?").bind(id).first();
    if (!r) return json({ error: "店舗が見つかりません。" }, 404);
    if (r.status === "pending" && !isAdmin) return json({ error: "承認待ちのため編集できません。管理者の確認をお待ちください。" }, 409);
    if (r.status === "scheduled" && !isAdmin) return json({ error: "次号の更新として予約済みのため編集できません。変更したい場合は管理者に連絡してください。" }, 409);
    const body = await req.json();
    const old = r.draft ? JSON.parse(r.draft) : {};
    const draft = sanitize(body, old);
    // クーポン有効期限は担当者・管理者とも個別には変更できない（次号の一括反映で変わる）
    const cur = await env.DB.prepare("SELECT published FROM stores WHERE id=?").bind(id).first();
    const pubj = cur && cur.published ? JSON.parse(cur.published) : null;
    const stt = await getSettings(env);
    draft.ja.couponExpiry = pubj ? (pubj.i18n.ja.couponExpiry || "") : (stt.currentExpiry ? expiryStrings(stt.currentExpiry).ja : "");
    if (draft.i18n && old.ja && JSON.stringify(old.ja) !== JSON.stringify(draft.ja)) draft.i18n = undefined;
    await env.DB.prepare("UPDATE stores SET draft=?, status='draft', note='', updated_by=?, updated_at=? WHERE id=?").bind(JSON.stringify(draft), user, now(), id).run();
    await log(env, id, "下書き保存", user);
    return json({ ok: true, status: "draft" });
  }
  if ((x = p.match(/^\/api\/store\/([^/]+)\/draft$/)) && m === "DELETE") {
    const id = x[1];
    if (!(await canEdit(env, user, id))) return json({ error: "この店舗の編集権限がありません。" }, 403);
    const r = await env.DB.prepare("SELECT status, published FROM stores WHERE id=?").bind(id).first();
    if (!r) return json({ error: "店舗が見つかりません。" }, 404);
    if (r.status === "pending" && !isAdmin) return json({ error: "承認待ちのため破棄できません。" }, 409);
    if (r.status === "scheduled" && !isAdmin) return json({ error: "次号の更新として予約済みのため破棄できません。" }, 409);
    if (!r.published) return json({ error: "公開中の内容がないため、破棄できません。" }, 400);
    await env.DB.prepare("UPDATE stores SET draft=NULL, status='none', note='', updated_by=?, updated_at=? WHERE id=?").bind(user, now(), id).run();
    await log(env, id, "下書きを破棄", user);
    return json({ ok: true });
  }
  if ((x = p.match(/^\/api\/store\/([^/]+)\/submit$/)) && m === "POST") {
    const id = x[1];
    if (!(await canEdit(env, user, id))) return json({ error: "この店舗の編集権限がありません。" }, 403);
    const r = await env.DB.prepare("SELECT draft, status FROM stores WHERE id=?").bind(id).first();
    if (!r || !r.draft) return json({ error: "先に保存してください。" }, 400);
    const sb = await req.json().catch(() => ({}));
    if (!["now", "next"].includes(sb.timing)) return json({ error: "更新のタイミング（今すぐ／次号納本日）を選んでください。" }, 400);
    const draft = JSON.parse(r.draft);
    const miss = validateForSubmit(draft);
    if (miss.length) return json({ error: "未入力の項目があります: " + miss.join("、") }, 400);
    if (env.ANTHROPIC_API_KEY) draft.i18n = await translate(env, toStore(draft, {}).i18n.ja);
    await env.DB.prepare("UPDATE stores SET draft=?, status='pending', note='', timing=?, submitted_by=?, submitted_at=?, updated_at=? WHERE id=?").bind(JSON.stringify(draft), sb.timing, user, now(), now(), id).run();
    await log(env, id, "承認に提出", user, sb.timing === "next" ? "希望: 次号納本日に更新" : "希望: 今すぐ更新");
    return json({ ok: true, status: "pending" });
  }
  if (p === "/api/store-request" && m === "POST") {
    const mine = await env.DB.prepare("SELECT COUNT(*) n FROM stores WHERE created_by=? AND published IS NULL").bind(user).first();
    if (!isAdmin && mine.n >= 5) return json({ error: "申請中の新規店舗が多すぎます。承認されてから追加してください。" }, 400);
    const all = await env.DB.prepare("SELECT id FROM stores WHERE id LIKE 'shop%'").all();
    let n = 1; for (const r of all.results) { const k = /^shop(\d+)$/.exec(r.id); if (k) n = Math.max(n, +k[1] + 1); }
    const id = "shop" + String(n).padStart(3, "0");
    const mx = await env.DB.prepare("SELECT COALESCE(MAX(sort),0)+1 n FROM stores").first();
    await env.DB.prepare("INSERT INTO stores (id,sort,status,updated_at,updated_by,created_by) VALUES (?,?,'none',?,?,?)").bind(id, mx.n, now(), user, user).run();
    await log(env, id, "新規店舗を申請", user);
    return json({ ok: true, id });
  }
  if ((x = p.match(/^\/api\/draft\.js$/))) {
    const id = url.searchParams.get("id") || "";
    if (!(await canEdit(env, user, id))) return js("var STORES={};", {});
    const r = await env.DB.prepare("SELECT draft, published FROM stores WHERE id=?").bind(id).first();
    let o = {};
    if (r && r.draft) {
      const d = JSON.parse(r.draft);
      const pub = r.published ? JSON.parse(r.published) : null;
      // 翻訳が未作成のときは、公開中の翻訳(または日本語)で代用して表示
      const tr = d.i18n || (pub ? Object.fromEntries(["en", "zh-Hant", "ko", "th"].map((l) => [l, pub.i18n[l]])) : null);
      const s = toStore(d, tr || {});
      if (!tr) for (const l of ["en", "zh-Hant", "ko", "th"]) s.i18n[l] = s.i18n.ja;
      o[id] = s;
    } else if (r && r.published) o[id] = JSON.parse(r.published);
    return js("const STORES = " + JSON.stringify(o) + ";", { "cache-control": "no-store" });
  }
  if (p === "/api/upload" && m === "POST") {
    const id = url.searchParams.get("store") || "", kind = url.searchParams.get("kind") || "";
    if (!(await canEdit(env, user, id)) || !["hero", "menu", "interior"].includes(kind)) return json({ error: "アップロードできません。" }, 403);
    const buf = await req.arrayBuffer();
    if (buf.byteLength > 1400 * 1024) return json({ error: "画像が大きすぎます。別の写真でお試しください。" }, 413);
    const key = `images/${id}_${kind}_${Date.now()}.jpg`;
    let bin = ""; const u8 = new Uint8Array(buf); for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode(...u8.subarray(i, i + 8192));
    await env.DB.prepare("INSERT INTO images (key,data,created_at) VALUES (?,?,?)").bind(key, btoa(bin), now()).run();
    return json({ ok: true, path: key });
  }

  // ----- 管理者 -----
  if (p === "/api/admin/overview") {
    const rs = await env.DB.prepare("SELECT id, published, draft, status, note, submitted_by, submitted_at, updated_by, updated_at, timing, created_by FROM stores ORDER BY sort, id").all();
    return json({ stores: rs.results.map((r) => {
      const pub = r.published ? JSON.parse(r.published) : null, d = r.draft ? JSON.parse(r.draft) : null;
      return { id: r.id, title: d?.ja?.heroTitle || pub?.i18n?.ja?.heroTitle || r.id, status: r.status, timing: r.timing || "", isNew: !pub, created_by: r.created_by || "", submitted_by: r.submitted_by, submitted_at: r.submitted_at, updated_by: r.updated_by, updated_at: r.updated_at };
    }), settings: await getSettings(env) });
  }
  if ((x = p.match(/^\/api\/admin\/review\/([^/]+)$/))) {
    const r = await env.DB.prepare("SELECT * FROM stores WHERE id=?").bind(x[1]).first();
    if (!r || !r.draft) return json({ error: "下書きがありません。" }, 404);
    const pub = r.published ? JSON.parse(r.published) : null, d = JSON.parse(r.draft);
    const ns = toStore(d, d.i18n || {});
    return json({ id: r.id, status: r.status, timing: r.timing || "", isNew: !pub, created_by: r.created_by || "", submitted_by: r.submitted_by, submitted_at: r.submitted_at, published: pub, next: ns, changed: diffJa(pub?.i18n?.ja, ns.i18n.ja), topChanged: ["tel", "address", "heroImage", "menuImage", "interiorImage"].filter((k) => (pub?.[k] || "") !== (ns[k] || "")), draft: d });
  }
  if ((x = p.match(/^\/api\/admin\/approve\/([^/]+)$/)) && m === "POST") {
    const id = x[1];
    const body = await req.json().catch(() => ({}));
    const r = await env.DB.prepare("SELECT draft, published FROM stores WHERE id=?").bind(id).first();
    if (!r || !r.draft) return json({ error: "下書きがありません。" }, 404);
    try {
      if (body.mode === "next") {
        const d = JSON.parse(r.draft);
        d.i18n = resolveI18n(d, r.published ? JSON.parse(r.published) : null, body.i18n);
        if (!d.i18n) return json({ error: "翻訳が未作成です。先に翻訳を取り込んでください。" }, 400);
        await env.DB.prepare("UPDATE stores SET draft=?, status='scheduled', note='', updated_by=?, updated_at=? WHERE id=?").bind(JSON.stringify(d), user, now(), id).run();
        await log(env, id, "承認（次号納本日に反映・予約）", user);
        return json({ ok: true, scheduled: true });
      }
      await publishNow(env, id, user, body.i18n);
    } catch (e) { return json({ error: e.message }, 400); }
    return json({ ok: true });
  }
  if ((x = p.match(/^\/api\/admin\/unschedule\/([^/]+)$/)) && m === "POST") {
    await env.DB.prepare("UPDATE stores SET status='pending', updated_at=? WHERE id=? AND status='scheduled'").bind(now(), x[1]).run();
    await log(env, x[1], "予約を取り消し（承認待ちに戻す）", user);
    return json({ ok: true });
  }
  if (p === "/api/admin/settings" && m === "GET") {
    const sb = await env.DB.prepare("SELECT v FROM settings WHERE k='sheetbackup'").first();
    const ib = await env.DB.prepare("SELECT v FROM settings WHERE k='imgbackup'").first();
    return json({ imgbackup: ib ? JSON.parse(ib.v) : null, configured: !!(env.BACKUP_URL && env.BACKUP_TOKEN), sheetbackup: sb ? JSON.parse(sb.v) : null, settings: await getSettings(env), today: todayJst(), backups: (await env.DB.prepare("SELECT id, at, label FROM backups ORDER BY id DESC").all()).results });
  }
  if (p === "/api/admin/settings" && m === "PUT") {
    const b = await req.json().catch(() => ({}));
    const st = await getSettings(env);
    const okd = (v) => v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!okd(b.deliveryDate || "") || !okd(b.expiryDate || "") || !okd(b.currentExpiry ?? st.currentExpiry)) return json({ error: "日付の形式が正しくありません。" }, 400);
    await saveSettings(env, { ...st, deliveryDate: b.deliveryDate || "", expiryDate: b.expiryDate || "", autoApply: !!b.autoApply, currentExpiry: b.currentExpiry ?? st.currentExpiry });
    await log(env, "*", "次号の設定を変更", user, `納本日 ${b.deliveryDate} / 期限 ${b.expiryDate} / 自動 ${b.autoApply ? "ON" : "OFF"}`);
    return json({ ok: true });
  }
  if (p === "/api/admin/sheet-backup" && m === "POST") return json({ ok: true, ...(await sheetBackup(env, "手動")) });
  if (p === "/api/admin/hits" || p === "/api/admin/hits.csv") {
    const days = Math.max(0, Math.min(3650, parseInt(url.searchParams.get("days") || "30", 10) || 0));
    const from = days ? new Date(Date.now() + 9 * 3600e3 - (days - 1) * 86400e3).toISOString().slice(0, 10) : "0000-00-00";
    const rs = (await env.DB.prepare("SELECT day, store, kind, lang, dev, n FROM hits WHERE day >= ? ORDER BY day, store").bind(from).all()).results;
    if (p.endsWith(".csv")) {
      const csv = "\uFEFF日付,店舗ID,種類,言語,端末,回数\n" + rs.map((r) => [r.day, r.store, r.kind === "route" ? "経路ボタン" : "電話ボタン", r.lang, r.dev, r.n].join(",")).join("\n");
      return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="ssmap-button-clicks.csv"' } });
    }
    const names = {};
    for (const r of (await env.DB.prepare("SELECT id, published FROM stores WHERE published IS NOT NULL").all()).results) names[r.id] = JSON.parse(r.published).i18n.ja.heroTitle || r.id;
    const by = {}, tot = { route: 0, tel: 0 }, lang = {}, dev = {}, daily = {};
    for (const r of rs) {
      const o = by[r.store] || (by[r.store] = { id: r.store, title: names[r.store] || r.store, route: 0, tel: 0 });
      o[r.kind] += r.n; tot[r.kind] += r.n;
      if (r.kind === "route") { lang[r.lang] = (lang[r.lang] || 0) + r.n; dev[r.dev] = (dev[r.dev] || 0) + r.n; daily[r.day] = (daily[r.day] || 0) + r.n; }
    }
    const since = (await env.DB.prepare("SELECT MIN(day) d FROM hits").first()).d || "";
    return json({ days, since, total: tot, stores: Object.values(by).sort((a, b) => b.route - a.route), lang, dev, daily });
  }
  if (p === "/api/admin/apply-next" && m === "POST") {
    try { return json({ ok: true, ...(await applyNext(env, user)) }); } catch (e) { return json({ error: e.message }, 400); }
  }
  if ((x = p.match(/^\/api\/admin\/backup\/(\d+)$/))) {
    const r = await env.DB.prepare("SELECT at, label, data FROM backups WHERE id=?").bind(+x[1]).first();
    if (!r) return json({ error: "見つかりません。" }, 404);
    return new Response(r.data, { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="ssmap-backup-${x[1]}.json"` } });
  }
  if (p === "/api/admin/export" ) {
    const rs = await env.DB.prepare("SELECT id, published FROM stores WHERE published IS NOT NULL ORDER BY sort, id").all();
    const o = {}; for (const r of rs.results) o[r.id] = JSON.parse(r.published);
    return new Response(JSON.stringify(o, null, 1), { headers: { "content-type": "application/json; charset=utf-8", "content-disposition": 'attachment; filename="ssmap-all-stores.json"' } });
  }
  if ((x = p.match(/^\/api\/admin\/rename\/([^/]+)$/)) && m === "POST") {
    const b = await req.json().catch(() => ({}));
    const nid = String(b.newId || "").trim();
    if (!ID_RE.test(nid)) return json({ error: "IDは半角の英小文字・数字・ハイフン・アンダーバーで入力してください。" }, 400);
    const r = await env.DB.prepare("SELECT published FROM stores WHERE id=?").bind(x[1]).first();
    if (!r) return json({ error: "店舗が見つかりません。" }, 404);
    if (r.published) return json({ error: "公開済みの店舗のIDは変更できません。" }, 400);
    if (await env.DB.prepare("SELECT 1 FROM stores WHERE id=?").bind(nid).first()) return json({ error: "そのIDはすでにあります。" }, 409);
    await env.DB.prepare("UPDATE stores SET id=? WHERE id=?").bind(nid, x[1]).run();
    await log(env, nid, "ID変更", user, `${x[1]} → ${nid}`);
    return json({ ok: true });
  }
  if ((x = p.match(/^\/api\/admin\/reject\/([^/]+)$/)) && m === "POST") {
    const body = await req.json().catch(() => ({}));
    await env.DB.prepare("UPDATE stores SET status='rejected', note=?, updated_at=? WHERE id=?").bind(String(body.note || "").slice(0, 1000), now(), x[1]).run();
    await log(env, x[1], "差し戻し", user, body.note);
    return json({ ok: true });
  }
  if ((x = p.match(/^\/api\/admin\/translate\/([^/]+)$/)) && m === "POST") {
    const r = await env.DB.prepare("SELECT draft FROM stores WHERE id=?").bind(x[1]).first();
    if (!r || !r.draft) return json({ error: "下書きがありません。" }, 404);
    const d = JSON.parse(r.draft);
    d.i18n = await translate(env, toStore(d, {}).i18n.ja);
    await env.DB.prepare("UPDATE stores SET draft=? WHERE id=?").bind(JSON.stringify(d), x[1]).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/translation-request") {
    const rs = await env.DB.prepare("SELECT id, draft, published FROM stores WHERE draft IS NOT NULL ORDER BY sort, id").all();
    const items = {};
    for (const r of rs.results) {
      const d = JSON.parse(r.draft);
      if (d.i18n) continue;
      const ja = toStore(d, {}).i18n.ja;
      if (r.published && diffJa(JSON.parse(r.published).i18n.ja, ja).length === 0) continue; // 日本語に変更なし
      items[r.id] = ja;
    }
    const ids = Object.keys(items);
    return json({ ids, text: ids.length ? requestText(items) : "" });
  }
  if (p === "/api/admin/import-translations" && m === "POST") {
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== "object") return json({ error: "貼り付けた内容を読み取れませんでした。" }, 400);
    const done = [], bad = [];
    for (const [id, tr] of Object.entries(b)) {
      const r = await env.DB.prepare("SELECT draft FROM stores WHERE id=?").bind(id).first();
      if (!r || !r.draft) { bad.push(id + "（下書きがありません）"); continue; }
      try {
        const d = JSON.parse(r.draft);
        const ja = toStore(d, {}).i18n.ja;
        d.i18n = checkTranslation(tr, ja);
        await env.DB.prepare("UPDATE stores SET draft=? WHERE id=?").bind(JSON.stringify(d), id).run();
        await log(env, id, "翻訳を取り込み", user);
        done.push(id);
      } catch (e) { bad.push(id + "（" + e.message + "）"); }
    }
    return json({ ok: true, done, bad });
  }
  if (p === "/api/admin/staff" && m === "GET") {
    const rs = await env.DB.prepare("SELECT email, stores, name, (pw != '') AS hasPw FROM staff ORDER BY email").all();
    return json({ staff: rs.results, admins: admins(env) });
  }
  if (p === "/api/admin/staff" && m === "PUT") {
    const b = await req.json();
    const email = String(b.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "メールアドレスが正しくありません。" }, 400);
    await env.DB.prepare("INSERT INTO staff (email, stores, name) VALUES (?,?,?) ON CONFLICT(email) DO UPDATE SET stores=excluded.stores, name=excluded.name").bind(email, String(b.stores || "").trim(), String(b.name || "").trim()).run();
    if (b.password) {
      if (String(b.password).length < 8) return json({ error: "パスワードは8文字以上にしてください。" }, 400);
      await env.DB.prepare("UPDATE staff SET pw=? WHERE email=?").bind(await hashPw(String(b.password)), email).run();
    }
    return json({ ok: true });
  }
  if (p === "/api/admin/staff" && m === "DELETE") {
    await env.DB.prepare("DELETE FROM staff WHERE email=?").bind(String(url.searchParams.get("email") || "").toLowerCase()).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/store" && m === "POST") {
    const b = await req.json();
    const id = String(b.id || "").trim();
    if (!ID_RE.test(id)) return json({ error: "IDは半角の英小文字・数字・ハイフン・アンダーバーで入力してください。" }, 400);
    if (await env.DB.prepare("SELECT 1 FROM stores WHERE id=?").bind(id).first()) return json({ error: "そのIDはすでにあります。" }, 409);
    const mx = await env.DB.prepare("SELECT COALESCE(MAX(sort),0)+1 n FROM stores").first();
    await env.DB.prepare("INSERT INTO stores (id,sort,status,updated_at,updated_by) VALUES (?,?,'none',?,?)").bind(id, mx.n, now(), user).run();
    await log(env, id, "店舗を追加", user);
    return json({ ok: true });
  }
  if ((x = p.match(/^\/api\/admin\/history\/([^/]+)$/))) {
    const rs = await env.DB.prepare("SELECT action, actor, at, detail FROM history WHERE store_id=? ORDER BY id DESC LIMIT 50").bind(x[1]).all();
    return json({ history: rs.results });
  }
  return json({ error: "not found" }, 404);
}

function sanitize(b, old) {
  const str = (v, n = 4000) => String(v == null ? "" : v).slice(0, n);
  const ja = {};
  const src = b.ja || {};
  for (const k of [...JA_KEYS, "privateRoom"]) ja[k] = str(src[k]);
  ja.menu = (Array.isArray(src.menu) ? src.menu : []).slice(0, 12).map((m) => ({ name: str(m.name, 200), price: str(m.price, 100), desc: str(m.desc, 300), badge: str(m.badge, 12) }));
  const img = (v) => (/^images\/[A-Za-z0-9_\-.]+$/.test(v || "") ? v : "");
  return {
    tel: str(b.tel, 40), address: str(b.address, 300), mapDestination: str(b.mapDestination, 300),
    heroImage: img(b.heroImage), menuImage: img(b.menuImage), interiorImage: img(b.interiorImage),
    accessNote: b.accessNote || false, is24h: !!b.is24h, ja,
    i18n: old && old.i18n && JSON.stringify(old.ja) === JSON.stringify(ja) ? old.i18n : undefined,
  };
}
