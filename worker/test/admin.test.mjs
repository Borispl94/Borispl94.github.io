import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { makeEnv } from "./helpers.mjs";

const BASE = "https://portfolio-chatbot.example.workers.dev";

function adminReq(path, { method = "GET", password = "motdepasse-test", body, origin, xadmin = true } = {}) {
  const headers = { "CF-Connecting-IP": "203.0.113.9" };
  if (password !== null) headers.Authorization = `Bearer ${password}`;
  if (xadmin) headers["X-Admin"] = "1";
  if (origin) headers.Origin = origin;
  if (body) headers["Content-Type"] = "application/json";
  return new Request(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
}

test("GET /admin : page HTML avec en-têtes de sécurité", async () => {
  const res = await worker.fetch(new Request(BASE + "/admin"), makeEnv());
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
  const html = await res.text();
  assert.ok(!html.includes("__NONCE__"));
  assert.ok(!html.includes("motdepasse-test"));
});

test("mauvais mot de passe → 401, puis blocage après 10 échecs", async () => {
  const env = makeEnv();
  for (let i = 0; i < 10; i++) {
    assert.equal((await worker.fetch(adminReq("/admin/api/infos", { password: "faux" }), env)).status, 401);
  }
  assert.equal((await worker.fetch(adminReq("/admin/api/infos"), env)).status, 429);
});

test("appel cross-origin ou sans en-tête X-Admin → 403", async () => {
  const env = makeEnv();
  assert.equal((await worker.fetch(adminReq("/admin/api/infos", { origin: "https://evil.example" }), env)).status, 403);
  assert.equal((await worker.fetch(adminReq("/admin/api/infos", { xadmin: false }), env)).status, 403);
});

test("PUT puis GET des infos complémentaires", async () => {
  const env = makeEnv();
  const body = { texte: "  Mobile en Île-de-France.  ", qa: [{ q: "Permis ?", a: "Oui, permis B." }, { q: "vide", a: "" }] };
  const put = await worker.fetch(adminReq("/admin/api/infos", { method: "PUT", body }), env);
  assert.equal(put.status, 200);
  const got = await (await worker.fetch(adminReq("/admin/api/infos"), env)).json();
  assert.equal(got.texte, "Mobile en Île-de-France.");
  assert.deepEqual(got.qa, [{ q: "Permis ?", a: "Oui, permis B." }]);
  const tooLong = await worker.fetch(adminReq("/admin/api/infos", { method: "PUT", body: { texte: "x".repeat(20001) } }), env);
  assert.equal(tooLong.status, 400);
});

test("questions sans réponse : liste, marquer traitée, supprimer", async () => {
  const env = makeEnv();
  await env.CHATBOT_KV.put("q:1000-abc", JSON.stringify({ question: "Ancienne" }), { metadata: { date: "2026-01-01T00:00:00Z", traitee: false } });
  await env.CHATBOT_KV.put("q:2000-def", JSON.stringify({ question: "Récente" }), { metadata: { date: "2026-02-01T00:00:00Z", traitee: false } });

  const list = await (await worker.fetch(adminReq("/admin/api/questions"), env)).json();
  assert.deepEqual(list.map((q) => q.question), ["Récente", "Ancienne"]);

  const patch = await worker.fetch(adminReq("/admin/api/questions/" + encodeURIComponent("q:1000-abc"), { method: "PATCH", body: { traitee: true } }), env);
  assert.equal(patch.status, 200);
  assert.equal((await env.CHATBOT_KV.getWithMetadata("q:1000-abc")).metadata.traitee, true);

  const del = await worker.fetch(adminReq("/admin/api/questions/" + encodeURIComponent("q:2000-def"), { method: "DELETE" }), env);
  assert.equal(del.status, 200);
  assert.equal(await env.CHATBOT_KV.get("q:2000-def"), null);

  const bad = await worker.fetch(adminReq("/admin/api/questions/" + encodeURIComponent("infos"), { method: "DELETE" }), env);
  assert.equal(bad.status, 400, "impossible de supprimer une autre clé KV");
});
