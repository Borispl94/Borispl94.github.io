import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiteral, parseWindowAssignment } from "../src/jsliteral.js";
import { profileToText, projectsToText, infosToText } from "../src/knowledge.js";
import { read } from "./helpers.mjs";

test("jsliteral : syntaxe JS courante", () => {
  const v = parseLiteral(`{
    // commentaire
    a: "x", 'b': 'y\\'z', c: [1, 2.5, -3,], /* bloc */ d: { e: true, f: null, },
    g: "un " + "deux", h: \`gabarit\`,
  };`);
  assert.deepEqual(v, { a: "x", b: "y'z", c: [1, 2.5, -3], d: { e: true, f: null }, g: "un deux", h: "gabarit" });
});

test("jsliteral : refuse le code exécutable", () => {
  assert.throws(() => parseLiteral("{ a: fetch('x') }"));
  assert.throws(() => parseLiteral("{ a: `${1}` }"));
});

test("lit les vrais data/profil.js et data/projets.js", () => {
  const profil = parseWindowAssignment(read("data/profil.js"), "PROFIL");
  const projets = parseWindowAssignment(read("data/projets.js"), "PROJETS");
  assert.equal(profil.identite.prenom, "Boris");
  assert.match(profil.contact.email, /@/);
  assert.ok(projets.length > 0);
  assert.ok(projets.every((p) => /^[a-z0-9-]+$/.test(p.id)));
});

test("contexte compact : taille raisonnable, sans chemins d'images", () => {
  const profil = parseWindowAssignment(read("data/profil.js"), "PROFIL");
  const projets = parseWindowAssignment(read("data/projets.js"), "PROJETS");
  const text = profileToText(profil) + "\n" + projectsToText(projets);
  assert.ok(text.length < 16000, `contexte trop long : ${text.length}`);
  assert.ok(!text.includes("assets/"), "les chemins assets/ doivent être retirés");
  assert.ok(text.includes(profil.contact.email));
  for (const p of projets) assert.ok(text.includes(p.nom));
});

test("téléphone masqué si afficherTelephone vaut false", () => {
  const text = profileToText({ contact: { email: "a@b.fr", afficherTelephone: false, telephone: "0600000000" } });
  assert.ok(!text.includes("0600000000"));
});

test("infos complémentaires : texte + Q/R", () => {
  const t = infosToText({ texte: "Mobile en IDF.", qa: [{ q: "Permis ?", a: "Oui." }, { q: "", a: "ignoré" }] });
  assert.equal(t, "Mobile en IDF.\n\nQ : Permis ?\nR : Oui.");
});
