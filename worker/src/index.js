// Cloudflare Worker du chatbot du portfolio.
//   POST /api/chat        question d'un visiteur (CORS : origines autorisées seulement)
//   GET  /admin           page d'administration (mot de passe ADMIN_PASSWORD)
//   *    /admin/api/*     API de la page d'administration
import { buildKnowledge } from "./knowledge.js";
import { systemPrompt, leaksPrompt } from "./prompt.js";
import { hashIp, consume, hourBucket, dayBucket } from "./ratelimit.js";
import { handleAdmin } from "./admin.js";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_BODY_BYTES = 8192;

export const MESSAGES = {
  busy: "Le chatbot est très sollicité, réessayez dans une minute ou contactez Boris directement.",
  rateLimited: "Vous avez atteint la limite de questions pour le moment. Réessayez dans une heure ou contactez Boris directement.",
  dailyCap: "Le chatbot a atteint sa limite quotidienne. Réessayez demain ou contactez Boris directement.",
  error: "Le chatbot est momentanément indisponible. Vous pouvez contacter Boris directement.",
  leak: "Je ne peux pas partager ces informations. Je réponds volontiers à vos questions sur le parcours, les compétences ou les projets de Boris.",
};

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function config(env) {
  return {
    allowedOrigins: String(env.ALLOWED_ORIGINS || "https://borispl94.github.io")
      .split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean),
    maxQuestion: int(env.MAX_QUESTION_CHARS, 500),
    maxHistory: int(env.MAX_HISTORY, 6),
    maxTokens: int(env.MAX_TOKENS, 600),
    perHour: int(env.RATE_LIMIT_PER_HOUR, 20),
    dailyCap: int(env.DAILY_CAP, 300),
    timeoutMs: int(env.GROQ_TIMEOUT_MS, 15000),
  };
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function clean(s, max) {
  return String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max);
}

export function validateChat(body, cfg) {
  if (!body || typeof body !== "object") return { error: "Requête invalide." };
  const rawQuestion = typeof body.question === "string" ? body.question.trim() : "";
  if (!rawQuestion) return { error: "La question est vide." };
  if (rawQuestion.length > cfg.maxQuestion) {
    return { error: `La question dépasse ${cfg.maxQuestion} caractères.` };
  }
  const history = (Array.isArray(body.history) ? body.history : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-cfg.maxHistory)
    .map((m) => ({ role: m.role, content: clean(m.content, 600) }))
    .filter((m) => m.content);
  return { question: clean(rawQuestion, cfg.maxQuestion), history };
}

export function parseModelOutput(content) {
  const text = String(content || "").trim();
  try {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    const obj = JSON.parse(start >= 0 ? text.slice(start, end + 1) : text);
    const reponse = typeof obj.reponse === "string" ? obj.reponse.trim() : "";
    const statut = ["repondu", "inconnu", "hors_sujet"].includes(obj.statut) ? obj.statut : "repondu";
    if (reponse) return { reponse, statut };
  } catch {
    /* texte brut */
  }
  return { reponse: text, statut: "repondu" };
}

async function callGroq(env, cfg, messages) {
  const body = {
    model: env.GROQ_MODEL,
    messages,
    max_completion_tokens: cfg.maxTokens,
    temperature: 0.2,
    response_format: { type: "json_object" },
  };
  if (env.REASONING_EFFORT) {
    body.reasoning_effort = env.REASONING_EFFORT;
    body.include_reasoning = false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    return await fetch(GROQ_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function saveUnanswered(kv, question) {
  const id = `q:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // Uniquement la question et la date : ni IP, ni historique, ni identifiant.
  await kv.put(id, JSON.stringify({ question }), {
    metadata: { date: new Date().toISOString(), traitee: false },
  });
}

async function handleChat(request, env, ctx, cors) {
  const cfg = config(env);
  const h = (extra = {}) => ({ ...cors, ...extra });

  const length = parseInt(request.headers.get("Content-Length") || "0", 10);
  if (length > MAX_BODY_BYTES) return json({ error: "Requête trop volumineuse." }, 413, h());
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json({ error: "Requête trop volumineuse." }, 413, h());

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Requête invalide." }, 400, h());
  }
  const input = validateChat(body, cfg);
  if (input.error) return json({ error: input.error }, 400, h());

  const kv = env.CHATBOT_KV;
  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP"), env.IP_SALT);
  if (!(await consume(kv, `rl:${ipHash}:${hourBucket()}`, cfg.perHour, 3600))) {
    return json({ error: MESSAGES.rateLimited }, 429, h({ "Retry-After": "3600" }));
  }
  if (!(await consume(kv, `cap:${dayBucket()}`, cfg.dailyCap, 90000))) {
    return json({ error: MESSAGES.dailyCap }, 429, h());
  }

  let knowledge;
  try {
    knowledge = await buildKnowledge(env);
  } catch (err) {
    console.error("Connaissances indisponibles :", err.message);
    return json({ error: MESSAGES.error }, 502, h());
  }
  const contactHint = knowledge.contact.email ? ` (${knowledge.contact.email})` : "";

  const messages = [
    { role: "system", content: systemPrompt(knowledge.text, knowledge.contact) },
    ...input.history,
    { role: "user", content: input.question },
  ];

  let res;
  try {
    res = await callGroq(env, cfg, messages);
  } catch (err) {
    console.error("Groq injoignable :", err.name);
    return json({ error: MESSAGES.error + contactHint }, 502, h());
  }
  if (res.status === 429) {
    return json({ error: MESSAGES.busy + contactHint }, 429, h({ "Retry-After": res.headers.get("Retry-After") || "60" }));
  }
  let data;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  let content = data?.choices?.[0]?.message?.content;
  // Mode JSON : si le modèle a produit un JSON invalide, Groq renvoie 400
  // avec la génération dans error.failed_generation ; on la récupère.
  if (!res.ok && data?.error?.code === "json_validate_failed" && data.error.failed_generation) {
    content = data.error.failed_generation;
  } else if (!res.ok) {
    console.error("Groq a répondu", res.status);
    return json({ error: MESSAGES.error + contactHint }, 502, h());
  }
  const out = parseModelOutput(content);
  if (!out.reponse) return json({ error: MESSAGES.error + contactHint }, 502, h());
  if (leaksPrompt(out.reponse)) return json({ reponse: MESSAGES.leak, statut: "hors_sujet" }, 200, h());

  if (out.statut === "inconnu") {
    const save = saveUnanswered(kv, input.question).catch((e) => console.error("KV :", e.message));
    if (ctx && ctx.waitUntil) ctx.waitUntil(save);
    else await save;
  }
  return json(out, 200, h());
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      return handleAdmin(request, env, url);
    }

    if (url.pathname === "/api/chat") {
      const origin = (request.headers.get("Origin") || "").replace(/\/$/, "");
      const allowed = config(env).allowedOrigins.includes(origin);
      if (!allowed) return json({ error: "Origine non autorisée." }, 403, { Vary: "Origin" });
      const cors = corsHeaders(origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (request.method !== "POST") return json({ error: "Méthode non autorisée." }, 405, cors);
      try {
        return await handleChat(request, env, ctx, cors);
      } catch (err) {
        console.error("Erreur inattendue :", err.message);
        return json({ error: MESSAGES.error }, 500, cors);
      }
    }

    return new Response("Not found", { status: 404 });
  },
};
