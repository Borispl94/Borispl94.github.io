// Outils de test : KV en mémoire et fetch simulé (site + Groq).
import { readFileSync } from "node:fs";

export const ROOT = new URL("../../", import.meta.url);
export const read = (p) => readFileSync(new URL(p, ROOT), "utf8");

export class MemoryKV {
  constructor() {
    this.store = new Map();
  }
  async get(key, type) {
    const e = this.store.get(key);
    if (!e) return null;
    return type === "json" ? JSON.parse(e.value) : e.value;
  }
  async getWithMetadata(key) {
    const e = this.store.get(key);
    return e ? { value: e.value, metadata: e.metadata ?? null } : { value: null, metadata: null };
  }
  async put(key, value, opts = {}) {
    this.store.set(key, { value: String(value), metadata: opts.metadata, ttl: opts.expirationTtl });
  }
  async delete(key) {
    this.store.delete(key);
  }
  async list({ prefix = "" } = {}) {
    const keys = [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([name, e]) => ({ name, metadata: e.metadata }));
    return { keys, list_complete: true };
  }
}

export function makeEnv(overrides = {}) {
  return {
    CHATBOT_KV: new MemoryKV(),
    GROQ_API_KEY: "gsk_test",
    ADMIN_PASSWORD: "motdepasse-test",
    GROQ_MODEL: "openai/gpt-oss-20b",
    REASONING_EFFORT: "low",
    SITE_URL: "https://borispl94.github.io/",
    ALLOWED_ORIGINS: "https://borispl94.github.io",
    ...overrides,
  };
}

// groq : fonction (body) => Response
export function installFetch(groq) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("data/profil.js")) return new Response(read("data/profil.js"));
    if (u.endsWith("data/projets.js")) return new Response(read("data/projets.js"));
    if (u.startsWith("https://api.groq.com/")) {
      const body = JSON.parse(init.body);
      calls.push({ url: u, headers: init.headers, body });
      return groq(body);
    }
    return new Response("not found", { status: 404 });
  };
  return calls;
}

export function groqReply(obj, status = 200) {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: typeof obj === "string" ? obj : JSON.stringify(obj) } }] }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

export function chatRequest(body, { origin = "https://borispl94.github.io", ip = "203.0.113.7", method = "POST" } = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  return new Request("https://portfolio-chatbot.example.workers.dev/api/chat", {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}
