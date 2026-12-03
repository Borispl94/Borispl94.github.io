// Construit le contexte de connaissances du bot à chaque requête :
//  1. data/profil.js et data/projets.js lus depuis le site en ligne,
//  2. les « infos complémentaires » stockées dans KV (clé "infos").
import { parseWindowAssignment } from "./jsliteral.js";

// Champs sans intérêt pour répondre (chemins d'images, réglages d'affichage…)
const IGNORED_KEYS = new Set([
  "photo", "photoAlt", "visuel", "visuelAlt", "logo", "captures", "depotGithub",
  "demoPrompt", "phare", "site", "afficherTelephone", "fichier", "apercu", "badge",
]);

// Sérialise un objet en texte indenté compact (plus économe en tokens que JSON).
export function toCompactText(value, indent = "") {
  const lines = [];
  const isEmpty = (v) =>
    v == null || v === "" || v === false ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0);

  function scalar(v) {
    return v === true ? "oui" : String(v).replace(/\s+/g, " ").trim();
  }
  function isFlat(o) {
    return Object.values(o).every((v) => typeof v !== "object" || v === null);
  }

  function walk(v, ind, label) {
    const prefix = label ? `${ind}${label}: ` : ind;
    if (Array.isArray(v)) {
      if (v.every((x) => typeof x !== "object" || x === null)) {
        lines.push(prefix + v.map(scalar).join(" ; "));
        return;
      }
      if (label) lines.push(`${ind}${label}:`);
      for (const item of v) {
        if (item && typeof item === "object" && isFlat(item)) {
          const parts = Object.entries(item)
            .filter(([k, x]) => !IGNORED_KEYS.has(k) && !isEmpty(x))
            .map(([, x]) => scalar(x));
          lines.push(`${ind}- ${parts.join(" — ")}`);
        } else {
          const start = lines.length;
          walk(item, ind + "  ");
          if (lines.length > start) lines[start] = `${ind}- ` + lines[start].slice(ind.length + 2);
        }
      }
      return;
    }
    if (v && typeof v === "object") {
      if (label) lines.push(`${ind}${label}:`);
      const sub = label ? ind + "  " : ind;
      for (const [k, x] of Object.entries(v)) {
        if (IGNORED_KEYS.has(k) || isEmpty(x)) continue;
        walk(x, sub, k);
      }
      return;
    }
    lines.push(prefix + scalar(v));
  }

  walk(value, indent);
  return lines.join("\n");
}

export function profileToText(profil) {
  const p = structuredClone(profil);
  if (p.contact && p.contact.afficherTelephone === false) delete p.contact.telephone;
  if (p.cv) p.cv = { miseAJour: p.cv.miseAJour, versions: (p.cv.fichiers || []).map((f) => f.libelle) };
  if (p.identite?.recherche?.badge) p.identite.disponibilite = p.identite.recherche.badge;
  return toCompactText(p);
}

export function projectsToText(projets) {
  return projets.map((p) => `## Projet « ${p.nom} »\n${toCompactText(p)}`).join("\n\n");
}

export function infosToText(infos) {
  if (!infos) return "";
  const parts = [];
  if (infos.texte && infos.texte.trim()) parts.push(infos.texte.trim());
  for (const qa of infos.qa || []) {
    if (qa && qa.q && qa.a) parts.push(`Q : ${qa.q.trim()}\nR : ${qa.a.trim()}`);
  }
  return parts.join("\n\n");
}

// Dernier contexte valide, gardé en mémoire de l'isolate si le site est injoignable.
let lastSite = null;

async function fetchText(url) {
  const res = await fetch(url, { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!res.ok) throw new Error(`HTTP ${res.status} pour ${url}`);
  return res.text();
}

export async function loadSiteData(siteUrl) {
  const base = siteUrl.endsWith("/") ? siteUrl : siteUrl + "/";
  try {
    const [profilSrc, projetsSrc] = await Promise.all([
      fetchText(base + "data/profil.js"),
      fetchText(base + "data/projets.js"),
    ]);
    const profil = parseWindowAssignment(profilSrc, "PROFIL");
    const projets = parseWindowAssignment(projetsSrc, "PROJETS");
    lastSite = { profil, projets };
    return lastSite;
  } catch (err) {
    if (lastSite) return lastSite;
    throw err;
  }
}

export async function loadInfos(kv) {
  const infos = await kv.get("infos", "json");
  return infos && typeof infos === "object" ? infos : { texte: "", qa: [] };
}

export async function buildKnowledge(env) {
  const [{ profil, projets }, infos] = await Promise.all([
    loadSiteData(env.SITE_URL),
    loadInfos(env.CHATBOT_KV),
  ]);
  const complement = infosToText(infos);
  const text = [
    "# Profil",
    profileToText(profil),
    "# Projets",
    projectsToText(projets),
    complement ? "# Informations complémentaires (fournies par Boris)\n" + complement : "",
  ].filter(Boolean).join("\n\n");
  return { text, contact: profil.contact || {} };
}
