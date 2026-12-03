/* Chatbot du portfolio : bulle en bas à droite, questions envoyées au Worker
   Cloudflare indiqué dans l'attribut data-api de la balise <script>.
   Si data-api est vide, le widget ne s'affiche pas. */
(function () {
  "use strict";

  var script = document.currentScript || document.querySelector("script[data-api]");
  var API = script && (script.getAttribute("data-api") || "").trim().replace(/\/+$/, "");
  if (!API) return;

  var MAX = 500;
  var HISTO_ENVOYE = 6;
  var HISTO_GARDE = 30;
  var CLE = "chatbot-historique";
  var SUGGESTIONS = [
    "Quelles sont ses disponibilités ?",
    "Quelles technos maîtrise-t-il ?",
    "Parle-moi de son projet IntelliView",
    "Comment le contacter ?",
  ];
  var ACCUEIL = "Bonjour ! Je réponds aux questions sur le parcours, les compétences, les projets et la recherche de stage de Boris, à partir du contenu de ce site.";

  var historique = [];
  try { historique = JSON.parse(sessionStorage.getItem(CLE) || "[]"); } catch (e) { historique = []; }
  if (!Array.isArray(historique)) historique = [];

  function sauver() {
    try { sessionStorage.setItem(CLE, JSON.stringify(historique.slice(-HISTO_GARDE))); } catch (e) { /* navigation privée */ }
  }

  function el(tag, attrs, enfants) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (enfants || []).forEach(function (c) { n.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return n;
  }
  function svg(path) {
    var s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("aria-hidden", "true"); s.setAttribute("focusable", "false");
    s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2");
    s.setAttribute("stroke-linecap", "square");
    var p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path); s.appendChild(p);
    return s;
  }

  // Texte -> nœuds DOM avec liens cliquables (aucun innerHTML de la réponse).
  function texteAvecLiens(texte) {
    var frag = document.createDocumentFragment();
    var re = /(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
    var dernier = 0, m;
    while ((m = re.exec(texte))) {
      if (m.index > dernier) frag.appendChild(document.createTextNode(texte.slice(dernier, m.index)));
      var a = document.createElement("a");
      if (m[1]) {
        a.href = m[1]; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = m[1];
      } else {
        a.href = "mailto:" + m[2]; a.textContent = m[2];
      }
      frag.appendChild(a);
      dernier = re.lastIndex;
    }
    if (dernier < texte.length) frag.appendChild(document.createTextNode(texte.slice(dernier)));
    return frag;
  }

  /* ---------- construction du widget ---------- */
  var racine = el("div", { class: "chat" });
  var bulle = el("button", { class: "chat__bulle", type: "button", "aria-expanded": "false", "aria-controls": "chat-panneau" },
    [svg("M4 4h16v12H9l-5 4z"), "Une question ?"]);

  var fermer = el("button", { class: "chat__fermer", type: "button", "aria-label": "Fermer l'assistant" }, [svg("M5 5l14 14M19 5L5 19")]);
  var tete = el("div", { class: "chat__tete" }, [
    el("div", {}, [
      el("h2", { class: "chat__titre", id: "chat-titre", text: "Questions sur Boris" }),
      el("p", { class: "chat__sous", text: "Assistant IA · répond à partir de ce site" }),
    ]),
    fermer,
  ]);

  var fil = el("div", { class: "chat__fil", role: "log", "aria-live": "polite", "aria-relevant": "additions", "aria-label": "Conversation" });
  var suggestions = el("div", { class: "chat__suggestions", role: "group", "aria-label": "Questions suggérées" });
  SUGGESTIONS.forEach(function (q) {
    var b = el("button", { class: "chat__suggestion", type: "button", text: q });
    b.addEventListener("click", function () { envoyer(q); });
    suggestions.appendChild(b);
  });

  var champ = el("textarea", {
    class: "chat__champ", id: "chat-champ", rows: "1", maxlength: String(MAX),
    placeholder: "Votre question…", "aria-describedby": "chat-mention chat-compteur", autocomplete: "off",
  });
  var envoyerBtn = el("button", { class: "btn btn--plein chat__envoyer", type: "submit", text: "Envoyer" });
  var compteur = el("span", { class: "chat__compteur", id: "chat-compteur", "aria-live": "off", text: "0/" + MAX });
  var form = el("form", { class: "chat__form", novalidate: "" }, [
    el("label", { class: "sr-only", for: "chat-champ", text: "Votre question pour l'assistant" }),
    el("div", { class: "chat__ligne" }, [champ, envoyerBtn]),
    el("div", { class: "chat__pied" }, [
      el("span", { id: "chat-mention", text: "Les questions sont enregistrées anonymement pour améliorer les réponses." }),
      compteur,
    ]),
  ]);

  var panneau = el("div", { class: "chat__panneau", id: "chat-panneau", role: "dialog", "aria-modal": "false", "aria-labelledby": "chat-titre", hidden: "" },
    [tete, fil, suggestions, form]);

  racine.appendChild(bulle);
  racine.appendChild(panneau);
  document.body.appendChild(racine);

  /* ---------- messages ---------- */
  function ajouter(role, texte, erreur) {
    var cls = role === "user" ? "chat__msg chat__msg--moi" : erreur ? "chat__msg chat__msg--erreur" : "chat__msg chat__msg--bot";
    var prefixe = el("span", { class: "sr-only", text: role === "user" ? "Vous : " : "Assistant : " });
    var p = el("p", {}, [prefixe]);
    p.appendChild(texteAvecLiens(texte));
    var msg = el("div", { class: cls }, [p]);
    fil.appendChild(msg);
    fil.scrollTop = fil.scrollHeight;
    return msg;
  }

  function rendre() {
    fil.textContent = "";
    ajouter("assistant", ACCUEIL);
    historique.forEach(function (m) { ajouter(m.role, m.content); });
    suggestions.hidden = historique.length > 0;
  }

  var enCours = false;
  function majEtat() {
    var n = champ.value.length;
    compteur.textContent = n + "/" + MAX;
    compteur.classList.toggle("chat__compteur--max", n >= MAX);
    envoyerBtn.disabled = enCours || !champ.value.trim();
  }

  function envoyer(question) {
    question = String(question || "").trim().slice(0, MAX);
    if (!question || enCours) return;
    enCours = true;
    var precedent = historique.slice(-HISTO_ENVOYE);
    historique.push({ role: "user", content: question });
    sauver();
    ajouter("user", question);
    suggestions.hidden = true;
    champ.value = ""; ajusterHauteur(); majEtat();

    var attente = el("div", { class: "chat__msg chat__msg--bot chat__attente", role: "status" }, [
      el("span", { "aria-hidden": "true" }), el("span", { "aria-hidden": "true" }), el("span", { "aria-hidden": "true" }),
      el("span", { class: "sr-only", text: "L'assistant rédige une réponse…" }),
    ]);
    fil.appendChild(attente);
    fil.scrollTop = fil.scrollHeight;

    var controleur = "AbortController" in window ? new AbortController() : null;
    var minuterie = setTimeout(function () { if (controleur) controleur.abort(); }, 25000);

    fetch(API + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: question, history: precedent }),
      signal: controleur ? controleur.signal : undefined,
    })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, d: d }; });
      })
      .then(function (res) {
        attente.remove();
        if (res.ok && res.d.reponse) {
          historique.push({ role: "assistant", content: res.d.reponse });
          sauver();
          ajouter("assistant", res.d.reponse);
        } else {
          ajouter("assistant", res.d.error || "Une erreur est survenue. Vous pouvez contacter Boris directement.", true);
        }
      })
      .catch(function () {
        attente.remove();
        ajouter("assistant", "Impossible de joindre l'assistant pour le moment. Vous pouvez contacter Boris directement.", true);
      })
      .then(function () {
        clearTimeout(minuterie);
        enCours = false;
        majEtat();
        if (!panneau.hidden) champ.focus();
      });
  }

  function ajusterHauteur() {
    champ.style.height = "auto";
    champ.style.height = Math.min(champ.scrollHeight + 2, 128) + "px";
  }

  /* ---------- ouverture / fermeture ---------- */
  var dejaRendu = false;
  function ouvrir() {
    if (!dejaRendu) { rendre(); dejaRendu = true; }
    panneau.hidden = false;
    racine.classList.add("chat--ouvert");
    bulle.setAttribute("aria-expanded", "true");
    majEtat();
    champ.focus();
    fil.scrollTop = fil.scrollHeight;
  }
  function fermerPanneau() {
    panneau.hidden = true;
    racine.classList.remove("chat--ouvert");
    bulle.setAttribute("aria-expanded", "false");
    bulle.focus();
  }

  bulle.addEventListener("click", ouvrir);
  fermer.addEventListener("click", fermerPanneau);
  panneau.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { e.preventDefault(); fermerPanneau(); }
  });
  form.addEventListener("submit", function (e) { e.preventDefault(); envoyer(champ.value); });
  champ.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); envoyer(champ.value); }
  });
  champ.addEventListener("input", function () { ajusterHauteur(); majEtat(); });
})();
