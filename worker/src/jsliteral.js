// Mini-parseur d'objets littéraux JavaScript (sous-ensemble de JSON5).
// Les Workers interdisent eval / new Function : on lit donc data/profil.js et
// data/projets.js avec ce parseur. Gère : objets, tableaux, chaînes "…" '…' `…`
// (sans interpolation), clés non quotées, virgules finales, commentaires,
// nombres, true / false / null / undefined.

export function parseLiteral(src) {
  let i = 0;
  const n = src.length;

  function fail(msg) {
    throw new SyntaxError(`${msg} (position ${i})`);
  }

  function skip() {
    while (i < n) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "﻿") i++;
      else if (c === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        if (end < 0) fail("commentaire non fermé");
        i = end + 2;
      } else break;
    }
  }

  function string() {
    const q = src[i++];
    let out = "";
    while (i < n) {
      const c = src[i++];
      if (c === q) return out;
      if (q === "`" && c === "$" && src[i] === "{") fail("interpolation non supportée");
      if (c === "\\") {
        const e = src[i++];
        const map = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0" };
        if (e in map) out += map[e];
        else if (e === "u") {
          if (src[i] === "{") {
            const end = src.indexOf("}", i);
            out += String.fromCodePoint(parseInt(src.slice(i + 1, end), 16));
            i = end + 1;
          } else {
            out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16));
            i += 4;
          }
        } else if (e === "x") {
          out += String.fromCharCode(parseInt(src.slice(i, i + 2), 16));
          i += 2;
        } else if (e === "\r" || e === "\n") {
          if (e === "\r" && src[i] === "\n") i++;
        } else out += e;
      } else out += c;
    }
    fail("chaîne non fermée");
  }

  function ident() {
    const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 200));
    if (!m) fail(`caractère inattendu « ${src[i]} »`);
    i += m[0].length;
    return m[0];
  }

  function value() {
    skip();
    const c = src[i];
    if (c === "{") return object();
    if (c === "[") return array();
    if (c === '"' || c === "'" || c === "`") {
      let s = string();
      // concaténation "a" + "b"
      for (;;) {
        const save = i;
        skip();
        if (src[i] === "+") {
          i++;
          skip();
          if (src[i] === '"' || src[i] === "'" || src[i] === "`") { s += string(); continue; }
        }
        i = save;
        return s;
      }
    }
    const num = /^[-+]?(\d[\d_]*\.?\d*(e[-+]?\d+)?|\.\d+)/i.exec(src.slice(i, i + 50));
    if (num) {
      i += num[0].length;
      return Number(num[0].replace(/_/g, ""));
    }
    const id = ident();
    if (id === "true") return true;
    if (id === "false") return false;
    if (id === "null") return null;
    if (id === "undefined") return undefined;
    fail(`valeur inconnue « ${id} »`);
  }

  function object() {
    i++;
    const obj = {};
    for (;;) {
      skip();
      if (src[i] === "}") { i++; return obj; }
      const key = src[i] === '"' || src[i] === "'" ? string() : /\d/.test(src[i]) ? String(value()) : ident();
      skip();
      if (src[i] !== ":") fail("« : » attendu");
      i++;
      obj[key] = value();
      skip();
      if (src[i] === ",") i++;
      else if (src[i] !== "}") fail("« , » ou « } » attendu");
    }
  }

  function array() {
    i++;
    const arr = [];
    for (;;) {
      skip();
      if (src[i] === "]") { i++; return arr; }
      arr.push(value());
      skip();
      if (src[i] === ",") i++;
      else if (src[i] !== "]") fail("« , » ou « ] » attendu");
    }
  }

  const v = value();
  skip();
  if (src[i] === ";") i++;
  skip();
  if (i < n) fail("contenu inattendu après la valeur");
  return v;
}

// Lit un fichier du type `window.NOM = { … };` et renvoie la valeur.
export function parseWindowAssignment(src, name) {
  const re = new RegExp(`window\\.${name}\\s*=`);
  const m = re.exec(src);
  if (!m) throw new SyntaxError(`window.${name} introuvable`);
  return parseLiteral(src.slice(m.index + m[0].length));
}
