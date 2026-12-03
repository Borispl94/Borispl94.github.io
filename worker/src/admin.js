// Page d'administration privée du chatbot (route /admin).
// Authentification : mot de passe ADMIN_PASSWORD (secret Cloudflare) envoyé en
// en-tête Authorization: Bearer à chaque appel de /admin/api/*.
import { hashIp, consume, peek, hourBucket } from "./ratelimit.js";

const MAX_FAILS_PER_HOUR = 10;
const LIMITS = { texte: 20000, qa: 100, q: 500, a: 2000 };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

// Comparaison à temps constant (sur les empreintes, donc longueur fixe).
export async function safeEqual(a, b) {
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function authorize(request, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: "ADMIN_PASSWORD n'est pas défini sur le Worker." }, 500);
  const kv = env.CHATBOT_KV;
  const key = `adminfail:${await hashIp(request.headers.get("CF-Connecting-IP"), env.IP_SALT)}:${hourBucket()}`;
  if ((await peek(kv, key)) >= MAX_FAILS_PER_HOUR) {
    return json({ error: "Trop de tentatives. Réessayez dans une heure." }, 429);
  }
  const header = request.headers.get("Authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!given || !(await safeEqual(given, env.ADMIN_PASSWORD))) {
    await consume(kv, key, MAX_FAILS_PER_HOUR, 3600);
    return json({ error: "Mot de passe incorrect." }, 401);
  }
  return null;
}

export function sanitizeInfos(body) {
  if (!body || typeof body !== "object") return { error: "Format invalide." };
  const texte = typeof body.texte === "string" ? body.texte.trim() : "";
  if (texte.length > LIMITS.texte) return { error: `Texte limité à ${LIMITS.texte} caractères.` };
  const qa = (Array.isArray(body.qa) ? body.qa : [])
    .map((x) => ({
      q: typeof x?.q === "string" ? x.q.trim() : "",
      a: typeof x?.a === "string" ? x.a.trim() : "",
    }))
    .filter((x) => x.q && x.a);
  if (qa.length > LIMITS.qa) return { error: `${LIMITS.qa} paires question/réponse au maximum.` };
  if (qa.some((x) => x.q.length > LIMITS.q || x.a.length > LIMITS.a)) {
    return { error: `Question ≤ ${LIMITS.q} caractères, réponse ≤ ${LIMITS.a}.` };
  }
  return { infos: { texte, qa, maj: new Date().toISOString() } };
}

const ID_RE = /^q:\d+-[a-z0-9]+$/;

async function listQuestions(kv) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix: "q:", cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && keys.length < 1000);
  const recent = keys
    .sort((a, b) => parseInt(b.name.slice(2), 10) - parseInt(a.name.slice(2), 10))
    .slice(0, 300);
  const items = await Promise.all(
    recent.map(async (k) => {
      const v = await kv.get(k.name, "json");
      return {
        id: k.name,
        question: v?.question || "",
        date: k.metadata?.date || "",
        traitee: !!k.metadata?.traitee,
      };
    }),
  );
  return items.filter((x) => x.question);
}

async function handleApi(request, env, path) {
  const denied = await authorize(request, env);
  if (denied) return denied;
  const kv = env.CHATBOT_KV;

  if (path === "/admin/api/infos" && request.method === "GET") {
    return json((await kv.get("infos", "json")) || { texte: "", qa: [] });
  }
  if (path === "/admin/api/infos" && request.method === "PUT") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "JSON invalide." }, 400);
    }
    const r = sanitizeInfos(body);
    if (r.error) return json({ error: r.error }, 400);
    await kv.put("infos", JSON.stringify(r.infos));
    return json(r.infos);
  }
  if (path === "/admin/api/questions" && request.method === "GET") {
    return json(await listQuestions(kv));
  }
  const m = /^\/admin\/api\/questions\/(.+)$/.exec(path);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (!ID_RE.test(id)) return json({ error: "Identifiant invalide." }, 400);
    if (request.method === "DELETE") {
      await kv.delete(id);
      return json({ ok: true });
    }
    if (request.method === "PATCH") {
      const { value, metadata } = await kv.getWithMetadata(id);
      if (value == null) return json({ error: "Question introuvable." }, 404);
      let body = {};
      try {
        body = await request.json();
      } catch {
        /* défaut : traitée */
      }
      const traitee = body.traitee === undefined ? true : !!body.traitee;
      await kv.put(id, value, { metadata: { ...(metadata || {}), traitee } });
      return json({ ok: true, traitee });
    }
  }
  return json({ error: "Route inconnue." }, 404);
}

export async function handleAdmin(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/admin") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return adminPage();
  }

  if (path.startsWith("/admin/api/")) {
    // Appels réservés à la page admin elle-même (même origine). L'en-tête
    // personnalisé impose un préflight CORS que le Worker n'accorde jamais.
    const origin = request.headers.get("Origin");
    if ((origin && origin !== url.origin) || request.headers.get("X-Admin") !== "1") {
      return json({ error: "Origine non autorisée." }, 403);
    }
    try {
      return await handleApi(request, env, path);
    } catch (err) {
      console.error("Admin :", err.message);
      return json({ error: "Erreur serveur." }, 500);
    }
  }
  return new Response("Not found", { status: 404 });
}

function adminPage() {
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}' https://fonts.googleapis.com`,
    "font-src https://fonts.gstatic.com",
    "connect-src 'self'",
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return new Response(ADMIN_HTML.replaceAll("__NONCE__", nonce), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "Cache-Control": "no-store",
    },
  });
}

const ADMIN_HTML = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Admin du chatbot</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link nonce="__NONCE__" rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@500;600&family=Newsreader:opsz,wght@6..72,400&family=IBM+Plex+Mono:wght@400&display=swap">
<style nonce="__NONCE__">
:root {
  --paper: oklch(84% 0.012 245); --sheet: oklch(93.5% 0.008 245); --ink: oklch(16% 0.020 245);
  --ink-2: oklch(24% 0.018 245); --muted: oklch(38% 0.016 245); --rule: oklch(73% 0.013 240);
  --rule-2: oklch(32% 0.018 240); --accent: oklch(45% 0.180 350); --accent-2: oklch(37% 0.160 350);
  --accent-ink: oklch(97% 0.006 245); --focus: oklch(46% 0.190 350); --ok: oklch(42% 0.11 155);
  --display: "Hanken Grotesk", ui-sans-serif, system-ui, sans-serif;
  --body: "Newsreader", ui-serif, Georgia, serif; --mono: "IBM Plex Mono", ui-monospace, Consolas, monospace;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink-2); font: 400 1.0625rem/1.5 var(--body); }
main { max-width: 760px; margin: 0 auto; padding: 1rem 1rem 4rem; }
h1, h2 { font-family: var(--display); font-weight: 600; color: var(--ink); letter-spacing: -0.02em; margin: 0; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.2rem; }
header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: .75rem 0; border-bottom: 2px solid var(--rule-2); margin-bottom: 1.25rem; }
section { background: var(--sheet); border: 1px solid var(--rule); padding: 1rem; margin-bottom: 1.25rem; }
section > h2 { padding-bottom: .5rem; border-bottom: 1px solid var(--rule); margin-bottom: .75rem; }
label { display: block; font: 500 .875rem var(--display); color: var(--ink); margin: .75rem 0 .3rem; }
input, textarea { width: 100%; font: inherit; color: var(--ink); background: #fff; border: 1px solid var(--rule-2); border-radius: 2px; padding: .6rem .7rem; }
textarea { min-height: 8rem; resize: vertical; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
button { font: 500 .9375rem/1 var(--display); min-height: 44px; padding: .6rem 1rem; border: 1px solid var(--ink); border-radius: 2px; background: transparent; color: var(--ink); cursor: pointer; }
button:hover { background: var(--ink); color: var(--sheet); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
button.primary:hover { background: var(--accent-2); border-color: var(--accent-2); }
button.small { min-height: 36px; padding: .4rem .7rem; font-size: .8125rem; }
button[aria-pressed="true"] { background: var(--ink); color: var(--sheet); }
.row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin-top: .75rem; }
.qa { border-top: 1px solid var(--rule); padding-top: .5rem; margin-top: .75rem; }
.qa textarea { min-height: 4.5rem; }
.meta { font: 400 .8125rem var(--mono); color: var(--muted); }
.status { min-height: 1.5em; font: 500 .875rem var(--display); margin: .5rem 0 0; }
.status.err { color: var(--accent-2); } .status.ok { color: var(--ok); }
ul { list-style: none; margin: 0; padding: 0; }
li.q { border-top: 1px solid var(--rule); padding: .75rem 0; }
li.q p { margin: 0 0 .4rem; color: var(--ink); }
li.q.done p { color: var(--muted); text-decoration: line-through; text-decoration-color: var(--rule-2); }
.empty { color: var(--muted); font-style: italic; }
section > h2.qa-title { margin: 1.25rem 0 0; padding: 0; border: 0; font-size: 1rem; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <header><h1>Chatbot — admin</h1><button id="logout" class="small" type="button" hidden>Se déconnecter</button></header>

  <section id="login">
    <h2>Connexion</h2>
    <form id="login-form">
      <label for="pw">Mot de passe</label>
      <input id="pw" type="password" autocomplete="current-password" required>
      <div class="row"><button class="primary" type="submit">Se connecter</button></div>
      <p class="status" id="login-status" role="status"></p>
    </form>
  </section>

  <div id="app" hidden>
    <section aria-labelledby="t-infos">
      <h2 id="t-infos">Infos complémentaires</h2>
      <p class="meta">Actives immédiatement après enregistrement. Le bot peut s'en servir pour répondre mais ne les recopie pas telles quelles.</p>
      <label for="texte">Texte libre</label>
      <textarea id="texte" maxlength="20000" placeholder="Ex. : Boris est mobile en Île-de-France et ouvert au télétravail partiel."></textarea>
      <h2 class="qa-title">Questions / réponses</h2>
      <div id="qa-list"></div>
      <div class="row">
        <button id="qa-add" type="button">+ Ajouter une Q/R</button>
        <button id="save" class="primary" type="button">Enregistrer</button>
      </div>
      <p class="status" id="save-status" role="status"></p>
    </section>

    <section aria-labelledby="t-questions">
      <h2 id="t-questions">Questions sans réponse</h2>
      <div class="row" role="group" aria-label="Filtrer">
        <button class="small" type="button" data-filter="todo" aria-pressed="true">À traiter</button>
        <button class="small" type="button" data-filter="done" aria-pressed="false">Traitées</button>
        <button class="small" type="button" id="refresh">Actualiser</button>
      </div>
      <ul id="q-list" aria-live="polite"></ul>
    </section>
  </div>
</main>
<script nonce="__NONCE__">
(function () {
  "use strict";
  var KEY = "chatbot-admin-pw";
  var pw = "";
  try { pw = sessionStorage.getItem(KEY) || ""; } catch (e) {}
  var filter = "todo";
  var questions = [];
  var $ = function (id) { return document.getElementById(id); };

  function api(path, opts) {
    opts = opts || {};
    var headers = { "Authorization": "Bearer " + pw, "X-Admin": "1" };
    if (opts.body) headers["Content-Type"] = "application/json";
    return fetch("/admin/api/" + path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          if (r.status === 401) logout("Mot de passe incorrect.");
          if (!r.ok) throw new Error(d.error || ("Erreur " + r.status));
          return d;
        });
      });
  }
  function status(id, msg, ok) { var el = $(id); el.textContent = msg; el.className = "status " + (ok ? "ok" : "err"); }

  function logout(msg) {
    pw = ""; try { sessionStorage.removeItem(KEY); } catch (e) {}
    $("app").hidden = true; $("logout").hidden = true; $("login").hidden = false;
    if (msg) status("login-status", msg, false);
    $("pw").focus();
  }

  function qaRow(q, a) {
    var wrap = document.createElement("div");
    wrap.className = "qa";
    var n = document.querySelectorAll(".qa").length + 1;
    wrap.innerHTML = '<label>Question</label><input type="text" maxlength="500" class="qa-q">' +
      '<label>Réponse</label><textarea maxlength="2000" class="qa-a"></textarea>' +
      '<div class="row"><button type="button" class="small qa-del">Supprimer cette Q/R</button></div>';
    var ids = ["qa-q-" + n + "-" + Date.now(), "qa-a-" + n + "-" + Date.now()];
    var labels = wrap.querySelectorAll("label");
    labels[0].htmlFor = ids[0]; labels[1].htmlFor = ids[1];
    wrap.querySelector(".qa-q").id = ids[0]; wrap.querySelector(".qa-a").id = ids[1];
    wrap.querySelector(".qa-q").value = q || "";
    wrap.querySelector(".qa-a").value = a || "";
    wrap.querySelector(".qa-del").addEventListener("click", function () { wrap.remove(); status("save-status", "Q/R retirée — pensez à enregistrer.", false); });
    $("qa-list").appendChild(wrap);
    return wrap;
  }

  function loadInfos() {
    return api("infos").then(function (d) {
      $("texte").value = d.texte || "";
      $("qa-list").innerHTML = "";
      (d.qa || []).forEach(function (x) { qaRow(x.q, x.a); });
      if (d.maj) status("save-status", "Dernière mise à jour : " + new Date(d.maj).toLocaleString("fr-FR"), true);
    });
  }

  function save() {
    var qa = Array.prototype.map.call(document.querySelectorAll(".qa"), function (w) {
      return { q: w.querySelector(".qa-q").value, a: w.querySelector(".qa-a").value };
    });
    status("save-status", "Enregistrement…", true);
    api("infos", { method: "PUT", body: { texte: $("texte").value, qa: qa } })
      .then(function () { status("save-status", "Enregistré — actif immédiatement.", true); })
      .catch(function (e) { status("save-status", e.message, false); });
  }

  function renderQuestions() {
    var list = $("q-list");
    list.innerHTML = "";
    var shown = questions.filter(function (q) { return filter === "done" ? q.traitee : !q.traitee; });
    if (!shown.length) {
      var li = document.createElement("li"); li.className = "empty";
      li.textContent = filter === "done" ? "Aucune question traitée." : "Aucune question en attente.";
      list.appendChild(li); return;
    }
    shown.forEach(function (q) {
      var li = document.createElement("li");
      li.className = "q" + (q.traitee ? " done" : "");
      var p = document.createElement("p"); p.textContent = q.question;
      var meta = document.createElement("div"); meta.className = "meta";
      meta.textContent = q.date ? new Date(q.date).toLocaleString("fr-FR") : "";
      var row = document.createElement("div"); row.className = "row";
      var answer = document.createElement("button"); answer.type = "button"; answer.className = "small";
      answer.textContent = "Répondre (Q/R)";
      answer.addEventListener("click", function () {
        var w = qaRow(q.question, "");
        w.querySelector(".qa-a").focus();
        status("save-status", "Rédigez la réponse puis enregistrez.", true);
      });
      var toggle = document.createElement("button"); toggle.type = "button"; toggle.className = "small";
      toggle.textContent = q.traitee ? "Remettre à traiter" : "Marquer traitée";
      toggle.addEventListener("click", function () {
        api("questions/" + encodeURIComponent(q.id), { method: "PATCH", body: { traitee: !q.traitee } })
          .then(function () { q.traitee = !q.traitee; renderQuestions(); });
      });
      var del = document.createElement("button"); del.type = "button"; del.className = "small";
      del.textContent = "Supprimer";
      del.addEventListener("click", function () {
        if (!confirm("Supprimer définitivement cette question ?")) return;
        api("questions/" + encodeURIComponent(q.id), { method: "DELETE" })
          .then(function () { questions = questions.filter(function (x) { return x.id !== q.id; }); renderQuestions(); });
      });
      row.append(answer, toggle, del);
      li.append(p, meta, row);
      list.appendChild(li);
    });
  }

  function loadQuestions() {
    return api("questions").then(function (d) { questions = d; renderQuestions(); });
  }

  function start() {
    $("login").hidden = true; $("app").hidden = false; $("logout").hidden = false;
    Promise.all([loadInfos(), loadQuestions()]).catch(function (e) { if (pw) status("save-status", e.message, false); });
  }

  $("login-form").addEventListener("submit", function (e) {
    e.preventDefault();
    pw = $("pw").value;
    status("login-status", "Vérification…", true);
    api("infos").then(function () {
      try { sessionStorage.setItem(KEY, pw); } catch (err) {}
      $("pw").value = ""; status("login-status", "", true); start();
    }).catch(function (err) { if (pw) { pw = ""; } status("login-status", err.message, false); });
  });
  $("logout").addEventListener("click", function () { logout(""); });
  $("qa-add").addEventListener("click", function () { qaRow("", "").querySelector(".qa-q").focus(); });
  $("save").addEventListener("click", save);
  $("refresh").addEventListener("click", loadQuestions);
  document.querySelectorAll("[data-filter]").forEach(function (b) {
    b.addEventListener("click", function () {
      filter = b.getAttribute("data-filter");
      document.querySelectorAll("[data-filter]").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b)); });
      renderQuestions();
    });
  });

  if (pw) start(); else $("pw").focus();
})();
</script>
</body>
</html>`;
