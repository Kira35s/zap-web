"use strict";
/* Zap Web — the browser side. Plain JS, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const view = $("#view");

const Z = {
  catalog: null,
  byKey: new Map(),
  cats: new Map(),            // category id → {id, kind, name, items: []}
  state: { favorites: [], resume: {}, recent: [], settings: {} },
  guide: new Map(),           // epg id → programmes [[start, stop, title, desc], …]
  details: new Map(),
};

/* ------------------------------------------------------------ helpers */

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const icon = (name) => h("i", { class: "icon", style: `--i:url(/icons/${name}.svg)` });

/** "|FR| TF1 HD" → "TF1 HD" */
function clean(name = "") {
  return name.replace(/^\s*(\|[^|]{1,14}\|\s*|\[[^\]]{1,14}\]\s*)+/, "").replace(/^[A-Z]{2,3}\s*[-:|]\s+/, "").trim() || name;
}
function norm(s = "") {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}
function initials(name) {
  return clean(name).split(/\s+/).slice(0, 3).map((w) => w[0]).join("").toUpperCase();
}
function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
  return (hh ? hh + ":" + String(mm).padStart(2, "0") : mm) + ":" + String(ss).padStart(2, "0");
}
function fmtRuntime(sec) {
  if (!sec) return "";
  const hh = Math.floor(sec / 3600), mm = Math.round((sec % 3600) / 60);
  return hh ? `${hh} h ${String(mm).padStart(2, "0")}` : `${mm} min`;
}
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
const now = () => Date.now() / 1000;
function kindOf(key) { return key.split(":")[1]; }   // l, m, s, e
function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}
async function api(path, opts = {}) {
  const r = await fetch("/api/" + path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}
function img(src, alt, fallback) {
  if (!src) return fallback;
  const i = h("img", { src, alt: "", loading: "lazy", decoding: "async", referrerpolicy: "no-referrer" });
  i.onerror = () => i.replaceWith(fallback);
  return i;
}
function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
function shuffle(list, seed) {
  // Deterministic per day so the home page doesn't jump around on every visit.
  let s = seed;
  const rand = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  return [...list].sort(() => rand() - 0.5);
}

/* ------------------------------------------------------------ state */

const saveState = debounce(() => {
  api("state", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Z.state) })
    .catch(() => {});
}, 600);

function isFav(key) { return Z.state.favorites.includes(key); }
function toggleFav(key) {
  const list = Z.state.favorites;
  const i = list.indexOf(key);
  if (i >= 0) list.splice(i, 1); else list.push(key);
  saveState();
  toast(i >= 0 ? "Retiré de Ma liste" : "Ajouté à Ma liste");
  return i < 0;
}
function setResume(key, pos, dur, extra) {
  if (!dur || dur < 60) return;
  if (pos > dur * 0.94 || pos < 15) {
    if (pos > dur * 0.94) { delete Z.state.resume[key]; saveState(); }
    return;
  }
  Z.state.resume[key] = { pos: Math.floor(pos), dur: Math.floor(dur), updated: Math.floor(now()), ...extra };
  saveState();
}
function pushRecent(key) {
  Z.state.recent = [key, ...Z.state.recent.filter((k) => k !== key)].slice(0, 24);
  saveState();
}
const settings = () => Z.state.settings || (Z.state.settings = {});

/* ------------------------------------------------------------ catalog */

async function loadCatalog(refresh = false) {
  const r = await fetch("/api/catalog" + (refresh ? "?refresh=1" : ""));
  const c = await r.json();
  if (!r.ok) throw new Error(c.error || "catalogue indisponible");
  Z.catalog = c;
  Z.byKey.clear();
  Z.cats.clear();
  for (const cat of c.categories) Z.cats.set(cat.id, { ...cat, name: clean(cat.name), items: [] });
  for (const list of [c.live, c.movies, c.series]) {
    for (const e of list) {
      e.d = clean(e.n);
      e.s = norm(e.d);
      Z.byKey.set(e.k, e);
      Z.cats.get(e.c)?.items.push(e);
    }
  }
  c.live.sort((a, b) => (a.x || 1e9) - (b.x || 1e9));
  for (const cat of Z.cats.values()) if (cat.kind === "l") cat.items.sort((a, b) => (a.x || 1e9) - (b.x || 1e9));
  Z.recentMovies = [...c.movies].sort((a, b) => (b.t || 0) - (a.t || 0));
  Z.recentSeries = [...c.series].sort((a, b) => (b.t || 0) - (a.t || 0));
}

function categoriesOf(kind) {
  return [...Z.cats.values()].filter((c) => c.kind === kind && c.items.length);
}

async function details(key) {
  if (Z.details.has(key)) return Z.details.get(key);
  const d = await api("details?key=" + encodeURIComponent(key));
  Z.details.set(key, d);
  return d;
}

async function loadGuide(entries) {
  const ids = [...new Set(entries.map((e) => e.g).filter((g) => g && !Z.guide.has(g)))];
  for (let i = 0; i < ids.length; i += 150) {
    const part = ids.slice(i, i + 150);
    const r = await api("guide?ids=" + encodeURIComponent(part.join(",")) + `&from=${now() - 3 * 3600}&to=${now() + 24 * 3600}`);
    if (r.state !== "ready") { setTimeout(() => route(), 5000); return false; }
    for (const id of part) Z.guide.set(id, r.programmes[id] || []);
  }
  return true;
}
function nowNext(e) {
  const list = (e.g && Z.guide.get(e.g)) || [];
  const t = now();
  const i = list.findIndex((p) => p[0] <= t && p[1] > t);
  return i < 0 ? [null, list.find((p) => p[0] > t) || null] : [list[i], list[i + 1] || null];
}

/* ------------------------------------------------------------ cards & shelves */

function posterCard(e, opts = {}) {
  const r = Z.state.resume[e.k];
  const ph = h("div", { class: "ph" }, e.d);
  const go = opts.onclick || (() => open(e));
  const card = h("div", { class: "card", tabindex: 0, title: e.d, onclick: go, onkeydown: (ev) => ev.key === "Enter" && go() },
    h("div", { class: "art" }, img(e.l, e.d, ph),
      isFav(e.k) ? h("i", { class: "icon star", style: "--i:url(/icons/star.svg)" }) : null,
      r ? h("div", { class: "progress" }, h("i", { style: { width: (100 * r.pos / r.dur).toFixed(1) + "%" } })) : null),
    opts.label === false ? null : h("div", { class: "label" }, opts.title || e.d),
    opts.sub ? h("div", { class: "sub" }, opts.sub) : null);
  return card;
}
function channelCard(e) {
  const [cur] = nowNext(e);
  return h("div", { class: "card wide", tabindex: 0, title: e.d, onclick: () => play(e), onkeydown: (ev) => ev.key === "Enter" && play(e) },
    h("div", { class: "art" }, img(e.l, e.d, h("div", { class: "ph" }, e.d)), h("span", { class: "live-dot" }, "DIRECT"),
      cur ? h("div", { class: "progress" }, h("i", { style: { width: (100 * (now() - cur[0]) / (cur[1] - cur[0])).toFixed(1) + "%" } })) : null),
    h("div", { class: "label" }, e.d),
    h("div", { class: "sub" }, cur ? cur[2] : ""));
}
function resumeCard(key) {
  const r = Z.state.resume[key];
  const e = Z.byKey.get(key);
  if (r.kind === "e") {
    const show = Z.byKey.get(r.sk);
    const ep = { k: key, d: r.name, l: r.logo || show?.l, n: r.name };
    return posterCard(ep, { title: show ? show.d : r.name, sub: r.name + " · reste " + fmtRuntime(r.dur - r.pos),
      onclick: async () => {
        if (!show) return toast("Série introuvable dans le catalogue");
        const d = await details(show.k).catch(() => ({}));
        const found = (d.episodes || []).find((x) => x.k === key);
        if (found) playEpisode(show, d.episodes, found, r.pos);
        else location.hash = "#/title/" + encodeURIComponent(show.k);
      } });
  }
  if (!e) return null;
  return posterCard(e, { sub: "Reste " + fmtRuntime(r.dur - r.pos) });
}

function shelf(title, items, opts = {}) {
  if (!items.length) return null;
  const row = h("div", { class: "row" });
  const first = items.slice(0, opts.limit || 40);
  for (const it of first) {
    const c = typeof it === "function" ? it() : it;
    if (c) row.append(c);
  }
  if (!row.children.length) return null;
  const scroll = (dir) => row.scrollBy({ left: dir * row.clientWidth * 0.85 });
  return h("section", { class: "shelf" },
    h("div", { class: "shelf-head" }, h("h3", {}, title), opts.more ? h("a", { href: opts.more }, "Tout voir ›") : null),
    h("div", { class: "row-wrap" },
      h("button", { class: "row-arrow left", onclick: () => scroll(-1), "aria-label": "Précédent" }, "‹"),
      row,
      h("button", { class: "row-arrow right", onclick: () => scroll(1), "aria-label": "Suivant" }, "›")));
}

/** Render shelves lazily as they scroll into view: a provider can have hundreds of categories. */
function lazyShelves(container, makers) {
  let i = 0;
  const sentinel = h("div", { class: "sentinel" });
  container.append(sentinel);
  const io = new IntersectionObserver((entries) => {
    if (!entries.some((x) => x.isIntersecting)) return;
    for (let n = 0; n < 4 && i < makers.length; n++, i++) {
      const s = makers[i]();
      if (s) container.insertBefore(s, sentinel);
    }
    if (i >= makers.length) io.disconnect();
  }, { rootMargin: "800px" });
  io.observe(sentinel);
  view.cleanup.push(() => io.disconnect());
}

function lazyGrid(grid, items, make) {
  let i = 0;
  const sentinel = h("div", { class: "sentinel" });
  grid.after(sentinel);
  const more = () => {
    const frag = document.createDocumentFragment();
    for (const end = Math.min(items.length, i + 90); i < end; i++) frag.append(make(items[i]));
    grid.append(frag);
  };
  more();
  const io = new IntersectionObserver((en) => { if (en.some((x) => x.isIntersecting) && i < items.length) more(); }, { rootMargin: "1200px" });
  io.observe(sentinel);
  view.cleanup.push(() => io.disconnect());
}

/* ------------------------------------------------------------ pages */

const pages = {};

pages.home = async () => {
  const page = h("div");
  const hero = h("div", { class: "hero" });
  page.append(hero);
  const list = h("div", { class: "shelves" });
  page.append(list);
  view.append(page);

  // Banner: something recent with artwork, the same all day.
  const day = Math.floor(Date.now() / 86400000);
  const pool = [...Z.recentMovies.slice(0, 60), ...Z.recentSeries.slice(0, 40)].filter((e) => e.l);
  const pick = shuffle(pool, day)[0];
  if (pick) fillHero(hero, pick);
  else hero.remove();

  const resume = Object.entries(Z.state.resume).sort((a, b) => b[1].updated - a[1].updated).map(([k]) => () => resumeCard(k));
  const recent = Z.state.recent.map((k) => Z.byKey.get(k)).filter(Boolean);
  const favs = [...Z.state.favorites].reverse().map((k) => Z.byKey.get(k)).filter(Boolean);
  await loadGuide(recent);
  const makers = [
    () => shelf("Reprendre", resume),
    () => shelf("Chaînes regardées récemment", recent.map((e) => () => channelCard(e))),
    () => shelf("Ma liste", favs.map((e) => () => kindOf(e.k) === "l" ? channelCard(e) : posterCard(e)), { more: "#/list" }),
    () => shelf("Nouveaux films", Z.recentMovies.slice(0, 40).map((e) => () => posterCard(e)), { more: "#/movies/recent" }),
    () => shelf("Séries mises à jour", Z.recentSeries.slice(0, 40).map((e) => () => posterCard(e)), { more: "#/series/recent" }),
  ];
  const movies = categoriesOf("m"), shows = categoriesOf("s");
  for (let i = 0; i < 8; i++) {
    if (movies[i]) makers.push(() => shelf("Films · " + movies[i].name, movies[i].items.map((e) => () => posterCard(e)), { more: "#/movies/" + encodeURIComponent(movies[i].id) }));
    if (shows[i]) makers.push(() => shelf("Séries · " + shows[i].name, shows[i].items.map((e) => () => posterCard(e)), { more: "#/series/" + encodeURIComponent(shows[i].id) }));
  }
  lazyShelves(list, makers);
};

async function fillHero(hero, e) {
  const isSeries = kindOf(e.k) === "s";
  const bg = h("div", { class: "hero-bg" });
  const meta = h("div", { class: "meta" }, h("span", { class: "badge" }, isSeries ? "SÉRIE" : "FILM"), e.y ? h("span", {}, e.y) : null,
    e.r ? h("span", { class: "score" }, "★ " + e.r) : null);
  const plot = h("p", {}, e.p || "");
  const favBtn = h("button", { class: "btn", onclick: () => { toggleFav(e.k); favBtn.lastChild.textContent = isFav(e.k) ? "Dans ma liste" : "Ma liste"; } },
    icon(isFav(e.k) ? "check" : "add"), h("span", {}, isFav(e.k) ? "Dans ma liste" : "Ma liste"));
  hero.append(bg, h("div", { class: "hero-body" }, h("h2", {}, e.d), meta, plot,
    h("div", { class: "actions" },
      h("button", { class: "btn primary", onclick: () => isSeries ? open(e) : play(e) }, icon("play"), isSeries ? "Voir les épisodes" : "Lecture"),
      h("button", { class: "btn", onclick: () => open(e) }, icon("info"), "Plus d'infos"),
      favBtn)));
  const showBg = (url) => {
    const pre = new Image();
    pre.referrerPolicy = "no-referrer";
    pre.onload = () => { bg.style.backgroundImage = `url("${url}")`; bg.classList.add("ready"); };
    pre.src = url;
  };
  try {
    const d = await details(e.k);
    if (d.plot) plot.textContent = d.plot;
    if (d.genre) meta.append(h("span", {}, d.genre));
    if (d.runtime) meta.append(h("span", {}, fmtRuntime(d.runtime)));
    showBg(d.backdrop || d.cover || e.l);
  } catch { showBg(e.l); }
}

function browse(kind) {
  return async (catId) => {
    const isMovie = kind === "m";
    const base = isMovie ? "#/movies" : "#/series";
    const cats = categoriesOf(kind);
    const page = h("div", { class: "page" });
    view.append(page);
    page.append(h("h1", {}, isMovie ? "Films" : "Séries",
      h("span", { class: "count" }, (isMovie ? Z.catalog.movies : Z.catalog.series).length.toLocaleString("fr-FR"))));
    const chips = h("div", { class: "chips" },
      h("a", { class: "chip" + (!catId ? " active" : ""), href: base }, "À la une"),
      h("a", { class: "chip" + (catId === "recent" ? " active" : ""), href: base + "/recent" }, "Récemment ajoutés"),
      h("a", { class: "chip" + (catId === "all" ? " active" : ""), href: base + "/all" }, "Tout"),
      cats.map((c) => h("a", { class: "chip" + (c.id === catId ? " active" : ""), href: base + "/" + encodeURIComponent(c.id) }, c.name)));
    page.append(chips);
    chips.querySelector(".active")?.scrollIntoView({ inline: "center", block: "nearest" });

    if (!catId) {
      // Shelves: continue, my list, then every category.
      const wrap = h("div", { style: { margin: "0 calc(-1 * var(--pad))" } });
      page.append(wrap);
      const resume = Object.entries(Z.state.resume).filter(([, r]) => (r.kind === "e") === !isMovie)
        .sort((a, b) => b[1].updated - a[1].updated).map(([k]) => () => resumeCard(k));
      const favs = [...Z.state.favorites].reverse().map((k) => Z.byKey.get(k)).filter((e) => e && kindOf(e.k) === kind);
      const recent = isMovie ? Z.recentMovies : Z.recentSeries;
      lazyShelves(wrap, [
        () => shelf("Reprendre", resume),
        () => shelf("Ma liste", favs.map((e) => () => posterCard(e))),
        () => shelf("Récemment ajoutés", recent.slice(0, 40).map((e) => () => posterCard(e)), { more: base + "/recent" }),
        ...cats.map((c) => () => shelf(c.name, c.items.map((e) => () => posterCard(e)), { more: base + "/" + encodeURIComponent(c.id) })),
      ]);
      return;
    }

    let items = catId === "recent" ? (isMovie ? Z.recentMovies : Z.recentSeries).slice(0, 500)
      : catId === "all" ? (isMovie ? Z.catalog.movies : Z.catalog.series) : (Z.cats.get(catId)?.items || []);
    const sorter = h("select", { onchange: () => { settings().sort = sorter.value; saveState(); route(); } },
      h("option", { value: "default" }, "Ordre du fournisseur"),
      h("option", { value: "new" }, "Plus récents"),
      h("option", { value: "az" }, "A → Z"),
      h("option", { value: "rating" }, "Mieux notés"),
      h("option", { value: "year" }, "Année"));
    sorter.value = settings().sort || "default";
    const sort = catId === "recent" ? "default" : sorter.value;
    items = [...items];
    if (sort === "new") items.sort((a, b) => (b.t || 0) - (a.t || 0));
    if (sort === "az") items.sort((a, b) => a.d.localeCompare(b.d, "fr"));
    if (sort === "rating") items.sort((a, b) => (parseFloat(b.r) || 0) - (parseFloat(a.r) || 0));
    if (sort === "year") items.sort((a, b) => (parseInt(b.y) || 0) - (parseInt(a.y) || 0));
    page.append(h("div", { class: "toolbar" }, catId !== "recent" ? sorter : null,
      h("span", { class: "muted" }, items.length.toLocaleString("fr-FR") + " titres")));
    const grid = h("div", { class: "grid" });
    page.append(grid);
    if (!items.length) grid.replaceWith(h("div", { class: "empty" }, "Rien ici."));
    else lazyGrid(grid, items, (e) => posterCard(e, { sub: [e.y, e.r ? "★ " + e.r : ""].filter(Boolean).join(" · ") }));
  };
}
pages.movies = browse("m");
pages.series = browse("s");

pages.live = async (catId) => {
  const cats = categoriesOf("l");
  const fav = Z.state.favorites.map((k) => Z.byKey.get(k)).filter((e) => e && kindOf(e.k) === "l");
  const recent = Z.state.recent.map((k) => Z.byKey.get(k)).filter(Boolean);
  catId = catId || settings().liveCat || (fav.length ? "fav" : cats[0]?.id);
  settings().liveCat = catId;
  const items = catId === "fav" ? fav : catId === "recent" ? recent : catId === "all" ? Z.catalog.live : (Z.cats.get(catId)?.items || []);

  const page = h("div", { class: "page" });
  view.append(page);
  const filter = h("input", { type: "search", placeholder: "Filtrer les catégories" });
  const side = h("div", { class: "side" }, filter);
  const catButton = (id, name, n) => h("button", { class: id === catId ? "active" : "", "data-name": norm(name),
    onclick: () => (location.hash = "#/live/" + encodeURIComponent(id)) }, h("span", {}, name), h("small", {}, n));
  side.append(catButton("fav", "★ Favoris", fav.length), catButton("recent", "Récentes", recent.length),
    catButton("all", "Toutes les chaînes", Z.catalog.live.length), ...cats.map((c) => catButton(c.id, c.name, c.items.length)));
  filter.oninput = () => { const q = norm(filter.value); for (const b of $$("button", side)) b.hidden = q && !b.dataset.name.includes(q); };

  const title = catId === "fav" ? "Favoris" : catId === "recent" ? "Récentes" : catId === "all" ? "Toutes les chaînes" : Z.cats.get(catId)?.name || "";
  const list = h("div", { class: "channels" });
  const main = h("div", {}, h("div", { class: "toolbar" }, h("h1", { style: { margin: 0 } }, title, h("span", { class: "count" }, items.length)),
    h("span", { class: "spacer" }), h("a", { class: "btn small", href: "#/guide/" + encodeURIComponent(catId) }, icon("guide"), "Guide")), list);
  page.append(h("div", { class: "live-layout" }, side, main));
  requestAnimationFrame(() => $(".active", side)?.scrollIntoView({ block: "center" }));
  if (!items.length) { list.append(h("div", { class: "empty" }, catId === "fav" ? "Aucune chaîne favorite : clique sur l'étoile d'une chaîne." : "Aucune chaîne.")); return; }

  const rows = new Map();
  const row = (e) => {
    const r = h("div", { class: "channel" + (Player.entry?.k === e.k ? " playing" : ""), tabindex: 0, onclick: () => play(e, items),
      onkeydown: (ev) => ev.key === "Enter" && play(e, items) },
      h("span", { class: "num" }, e.x || ""),
      h("div", { class: "logo" }, img(e.l, e.d, h("span", {}, initials(e.d)))),
      h("div", { style: { minWidth: 0 } }, h("div", { class: "name" }, e.d), h("div", { class: "epg" })),
      h("button", { class: "icon-button fav" + (isFav(e.k) ? " on" : ""), title: "Favori",
        onclick: (ev) => { ev.stopPropagation(); const on = toggleFav(e.k); ev.currentTarget.classList.toggle("on", on);
          ev.currentTarget.firstChild.style.setProperty("--i", `url(/icons/${on ? "star" : "star-outline"}.svg)`); } },
        icon(isFav(e.k) ? "star" : "star-outline")));
    rows.set(e.k, r);
    return r;
  };
  const fillEpg = () => {
    for (const [k, r] of rows) {
      const e = Z.byKey.get(k);
      const [cur, next] = nowNext(e);
      const box = $(".epg", r);
      box.replaceChildren(
        cur ? h("div", { class: "now" }, clock(cur[0]) + "  " + cur[2]) : null,
        cur ? h("div", { class: "bar" }, h("i", { style: { width: (100 * (now() - cur[0]) / (cur[1] - cur[0])).toFixed(1) + "%" } })) : null,
        next ? h("div", { class: "next" }, "Ensuite " + clock(next[0]) + "  " + next[2]) : null);
    }
  };
  let shown = 0;
  const more = async () => {
    const part = items.slice(shown, shown + 120);
    shown += part.length;
    list.append(...part.map(row));
    if (await loadGuide(part)) fillEpg();
  };
  await more();
  const sentinel = h("div", { class: "sentinel" });
  list.after(sentinel);
  const io = new IntersectionObserver((en) => { if (en.some((x) => x.isIntersecting) && shown < items.length) more(); }, { rootMargin: "800px" });
  io.observe(sentinel);
  const tick = setInterval(fillEpg, 30000);
  view.cleanup.push(() => { io.disconnect(); clearInterval(tick); });
};

pages.guide = async (catId) => {
  const cats = categoriesOf("l");
  const fav = Z.state.favorites.map((k) => Z.byKey.get(k)).filter((e) => e && kindOf(e.k) === "l");
  catId = catId || settings().liveCat || (fav.length ? "fav" : cats[0]?.id);
  const channels = (catId === "fav" ? fav : (Z.cats.get(catId)?.items || [])).slice(0, 300);
  const page = h("div", { class: "page" });
  view.append(page);
  const select = h("select", { onchange: () => (location.hash = "#/guide/" + encodeURIComponent(select.value)) },
    h("option", { value: "fav" }, "★ Favoris"), cats.map((c) => h("option", { value: c.id }, c.name)));
  select.value = catId;
  page.append(h("div", { class: "toolbar" }, h("h1", { style: { margin: 0 } }, "Guide TV"), select,
    h("span", { class: "spacer" }), h("a", { class: "btn small", href: "#/live/" + encodeURIComponent(catId) }, icon("live"), "Liste")));
  if (!channels.length) { page.append(h("div", { class: "empty" }, "Aucune chaîne.")); return; }
  const status = h("div", { class: "loading", style: { minHeight: "30vh" } }, h("div", { class: "spinner" }), "Chargement du guide…");
  page.append(status);
  const ok = await loadGuide(channels);
  status.remove();
  if (!ok) { page.append(h("div", { class: "empty" }, "Le guide se télécharge encore, la page se mettra à jour toute seule.")); return; }

  const pxPerMin = 6;
  const start = Math.floor((now() - 30 * 60) / 1800) * 1800;
  const end = start + 12 * 3600;
  const width = ((end - start) / 60) * pxPerMin;
  const x = (t) => ((Math.max(t, start) - start) / 60) * pxPerMin;
  const grid = h("div", { class: "guide" });
  const times = h("div", { class: "guide-times", style: { width: width + "px" } });
  for (let t = start; t < end; t += 1800) times.append(h("span", { style: { left: x(t) + "px" } }, clock(t)));
  grid.append(h("div", { class: "guide-head" }, h("div", { class: "corner" }), times));
  const tip = h("div", { class: "guide-tip", hidden: true });
  document.body.append(tip);
  view.cleanup.push(() => tip.remove());
  const t0 = now();
  for (const e of channels) {
    const progs = h("div", { class: "guide-progs", style: { width: width + "px" } });
    for (const p of Z.guide.get(e.g) || []) {
      if (p[1] <= start || p[0] >= end) continue;
      const left = x(p[0]), w = x(Math.min(p[1], end)) - left;
      const live = p[0] <= t0 && p[1] > t0;
      const block = h("div", { class: "prog" + (live ? " now" : ""), style: { left: left + 1 + "px", width: Math.max(w - 2, 4) + "px" },
        onclick: () => live ? play(e, channels) : toast(`${clock(p[0])} – ${clock(p[1])} · ${p[2]}`),
        onmousemove: (ev) => { tip.hidden = false; tip.style.left = Math.min(ev.clientX + 14, innerWidth - 380) + "px"; tip.style.top = ev.clientY + 16 + "px"; },
        onmouseenter: () => tip.replaceChildren(h("b", {}, p[2]), h("div", { class: "muted" }, `${clock(p[0])} – ${clock(p[1])} · ${e.d}`), p[3] ? h("p", { style: { margin: "6px 0 0" } }, p[3]) : ""),
        onmouseleave: () => (tip.hidden = true) },
        h("b", {}, p[2]), h("small", {}, `${clock(p[0])} – ${clock(p[1])}`));
      progs.append(block);
    }
    grid.append(h("div", { class: "guide-row" },
      h("div", { class: "guide-chan", title: e.d, onclick: () => play(e, channels) }, img(e.l, e.d, h("span", {}, initials(e.d))), h("span", {}, e.d)),
      progs));
  }
  const line = h("div", { class: "now-line", style: { left: 200 + x(t0) + "px" } });
  grid.append(line);
  page.append(grid);
  grid.scrollLeft = Math.max(0, x(t0) - 120);
};

pages.list = async () => {
  const page = h("div", { class: "page" });
  view.append(page);
  page.append(h("h1", {}, "Ma liste"));
  const favs = [...Z.state.favorites].reverse().map((k) => Z.byKey.get(k)).filter(Boolean);
  if (!favs.length) { page.append(h("div", { class: "empty" }, "Ta liste est vide. Ajoute des films, des séries ou des chaînes avec l'étoile.")); return; }
  const groups = [["l", "Chaînes"], ["m", "Films"], ["s", "Séries"]];
  await loadGuide(favs.filter((e) => kindOf(e.k) === "l"));
  for (const [k, title] of groups) {
    const items = favs.filter((e) => kindOf(e.k) === k);
    if (!items.length) continue;
    page.append(h("h2", { class: "section-title" }, title));
    const grid = h("div", { class: "grid" + (k === "l" ? " wide" : "") }, items.map((e) => k === "l" ? channelCard(e) : posterCard(e)));
    page.append(grid);
  }
};

pages.search = async (q) => {
  q = decodeURIComponent(q || "");
  const page = h("div", { class: "page" });
  view.append(page);
  const terms = norm(q).split(/\s+/).filter(Boolean);
  if (!terms.length) { page.append(h("div", { class: "empty" }, "Tape un titre ou une chaîne.")); return; }
  const match = (e) => terms.every((t) => e.s.includes(t));
  const score = (e) => (e.s.startsWith(terms[0]) ? 0 : 1);
  const find = (list) => list.filter(match).sort((a, b) => score(a) - score(b));
  const live = find(Z.catalog.live), movies = find(Z.catalog.movies), series = find(Z.catalog.series);
  page.append(h("h1", {}, `Résultats pour « ${q} »`, h("span", { class: "count" }, (live.length + movies.length + series.length).toLocaleString("fr-FR"))));
  if (!live.length && !movies.length && !series.length) page.append(h("div", { class: "empty" }, "Aucun résultat."));
  await loadGuide(live.slice(0, 60));
  for (const [title, items, wide] of [["Chaînes", live, true], ["Films", movies], ["Séries", series]]) {
    if (!items.length) continue;
    page.append(h("h2", { class: "section-title" }, title, h("span", { class: "count" }, items.length)));
    const grid = h("div", { class: "grid" + (wide ? " wide" : "") });
    page.append(grid);
    lazyGrid(grid, items.slice(0, 600), (e) => wide ? channelCard(e) : posterCard(e, { sub: e.y }));
  }
};

pages.title = async (key) => {
  key = decodeURIComponent(key || "");
  const e = Z.byKey.get(key);
  if (!e) { view.append(h("div", { class: "page" }, h("div", { class: "empty" }, "Titre introuvable."))); return; }
  const isSeries = kindOf(key) === "s";
  const wrap = h("div", { class: "detail" });
  const bg = h("div", { class: "detail-bg" });
  const body = h("div", { class: "detail-body" });
  wrap.append(bg, body);
  view.append(wrap);
  const info = h("div", {}, h("div", { class: "loading", style: { minHeight: "30vh" } }, h("div", { class: "spinner" })));
  body.append(img(e.l, e.d, h("div", { class: "detail-poster" })) , info);
  body.firstChild.classList?.add("detail-poster");
  let d = {};
  try { d = await details(key); } catch (err) { toast("Fiche indisponible : " + err.message); }
  if (d.backdrop || d.cover) bg.style.backgroundImage = `url("${d.backdrop || d.cover}")`;
  const r = Z.state.resume[key];
  const favBtn = h("button", { class: "btn", onclick: () => { const on = toggleFav(key); favBtn.replaceChildren(icon(on ? "check" : "add"), on ? "Dans ma liste" : "Ma liste"); } },
    icon(isFav(key) ? "check" : "add"), isFav(key) ? "Dans ma liste" : "Ma liste");
  const actions = h("div", { class: "actions" });
  const year = e.y || (d.released || "").slice(0, 4);
  info.replaceChildren(
    h("h1", {}, e.d),
    h("div", { class: "meta" }, h("span", { class: "badge" }, isSeries ? "SÉRIE" : "FILM"), year ? h("span", {}, year) : null,
      d.runtime && !isSeries ? h("span", {}, fmtRuntime(d.runtime)) : null, (d.rating || e.r) ? h("span", { class: "score" }, "★ " + (d.rating || e.r)) : null,
      d.genre ? h("span", {}, d.genre) : null),
    h("p", { class: "plot" }, d.plot || e.p || ""),
    actions,
    h("dl", { class: "facts" },
      d.director ? [h("dt", {}, "Réalisation"), h("dd", {}, d.director)] : null,
      d.cast?.length ? [h("dt", {}, "Distribution"), h("dd", {}, d.cast.join(", "))] : null,
      d.country ? [h("dt", {}, "Pays"), h("dd", {}, d.country)] : null,
      d.released ? [h("dt", {}, "Sortie"), h("dd", {}, new Date(d.released).toLocaleDateString("fr-FR", { dateStyle: "long" }) || d.released)] : null,
      [h("dt", {}, "Catégorie"), h("dd", {}, h("a", { href: (isSeries ? "#/series/" : "#/movies/") + encodeURIComponent(e.c) }, Z.cats.get(e.c)?.name || ""))]));
  if (!isSeries) {
    if (r) actions.append(h("button", { class: "btn primary", onclick: () => play(e, null, r.pos) }, icon("play"), "Reprendre à " + fmtTime(r.pos)));
    actions.append(h("button", { class: "btn" + (r ? "" : " primary"), onclick: () => play(e, null, 0) }, icon(r ? "refresh" : "play"), r ? "Depuis le début" : "Lecture"));
  }
  actions.append(favBtn);
  if (d.trailer) actions.append(h("a", { class: "btn", href: "https://www.youtube.com/watch?v=" + encodeURIComponent(d.trailer), target: "_blank", rel: "noopener" }, icon("open-external"), "Bande-annonce"));

  if (isSeries) {
    const episodes = d.episodes || [];
    if (!episodes.length) { info.append(h("div", { class: "empty" }, "Aucun épisode.")); return; }
    const seasons = [...new Set(episodes.map((x) => x.s))].sort((a, b) => a - b);
    // Next episode: after the last one watched.
    const watched = Object.entries(Z.state.resume).filter(([, v]) => v.sk === key).sort((a, b) => b[1].updated - a[1].updated)[0];
    const startEp = watched ? episodes.find((x) => x.k === watched[0]) : episodes[0];
    const epEntry = (x) => ({ k: x.k, d: `S${x.s} E${x.e}${x.n && !/^S\d+E\d+$/i.test(x.n) ? " · " + x.n : ""}`, l: x.l || e.l, sk: key, ep: x });
    if (startEp) {
      const rr = Z.state.resume[startEp.k];
      actions.prepend(h("button", { class: "btn primary", onclick: () => playEpisode(e, episodes, startEp, rr?.pos || 0) }, icon("play"),
        (rr ? "Reprendre " : "Lecture ") + `S${startEp.s} E${startEp.e}`));
    }
    let season = settings()["season:" + key] || startEp?.s || seasons[0];
    if (!seasons.includes(season)) season = seasons[0];
    const chips = h("div", { class: "chips" });
    const list = h("div", { class: "episodes" });
    const show = () => {
      chips.replaceChildren(...seasons.map((s) => h("button", { class: "chip" + (s === season ? " active" : ""), onclick: () => { season = s; settings()["season:" + key] = s; show(); } }, "Saison " + s)));
      list.replaceChildren(...episodes.filter((x) => x.s === season).map((x) => {
        const rr = Z.state.resume[x.k];
        return h("div", { class: "episode", tabindex: 0, onclick: () => playEpisode(e, episodes, x, rr?.pos || 0) },
          h("div", { class: "n" }, x.e),
          h("div", { class: "thumb" }, img(x.l || e.l, "", h("div", {})), rr ? h("div", { class: "progress" }, h("i", { style: { width: (100 * rr.pos / rr.dur) + "%" } })) : null),
          h("div", {}, h("h4", {}, epEntry(x).d.replace(/^S\d+ E\d+ · /, "") || `Épisode ${x.e}`, x.d ? h("span", { class: "count" }, fmtRuntime(x.d)) : null), h("p", {}, x.p || "")));
      }));
    };
    show();
    info.append(h("div", { class: "seasons" }, seasons.length > 1 ? chips : h("h2", { class: "section-title" }, "Épisodes"), list));
  }
};

pages.settings = async () => {
  const page = h("div", { class: "page" });
  view.append(page);
  page.append(h("h1", {}, "Réglages"));
  const sources = await api("sources");
  const srcPanel = h("div", { class: "panel" }, h("h2", {}, "Sources"));
  for (const s of sources) {
    srcPanel.append(h("div", { class: "source" },
      h("div", { class: "what" }, h("b", {}, s.name || "Sans nom"), h("small", {}, s.type === "xtream" ? `Xtream · ${s.server} · ${s.username}` : `M3U · ${s.playlist}`)),
      h("button", { class: "btn small", onclick: () => form.fill(s) }, "Modifier"),
      h("button", { class: "btn small danger", onclick: async (ev) => {
        if (!confirmInline(ev.currentTarget)) return;
        await api("sources/" + s.id, { method: "DELETE" });
        toast("Source supprimée");
        await reload(); route();
      } }, "Supprimer")));
  }
  if (!sources.length) srcPanel.append(h("p", { class: "note" }, "Aucune source. Ajoute ton abonnement Xtream ou une playlist M3U."));
  page.append(srcPanel);

  const form = sourceForm(async () => { await reload(true); route(); });
  page.append(form.el);

  const s = settings();
  const prefs = h("div", { class: "panel" }, h("h2", {}, "Lecture"));
  const lang = h("select", {}, [["fr", "Français"], ["en", "Anglais"], ["", "Celle du fichier"]].map(([v, n]) => h("option", { value: v }, n)));
  lang.value = s.audioLang ?? "fr";
  lang.onchange = () => { s.audioLang = lang.value; saveState(); };
  const subs = h("select", {}, [["", "Désactivés"], ["forced", "Seulement les forcés"], ["fr", "Français"], ["en", "Anglais"]].map(([v, n]) => h("option", { value: v }, n)));
  subs.value = s.subLang ?? "forced";
  subs.onchange = () => { s.subLang = subs.value; saveState(); };
  const tc = h("select", {}, [["auto", "Automatique"], ["always", "Toujours"], ["never", "Jamais"]].map(([v, n]) => h("option", { value: v }, n)));
  tc.value = s.transcode || "auto";
  tc.onchange = () => { s.transcode = tc.value; saveState(); };
  prefs.append(
    h("div", { class: "switch" }, h("div", {}, "Langue audio préférée"), lang),
    h("div", { class: "switch" }, h("div", {}, "Sous-titres", h("small", {}, "Seulement les sous-titres texte (SRT, ASS…)")), subs),
    h("div", { class: "switch" }, h("div", {}, "Conversion vidéo", h("small", {}, "Le HEVC/H.265 est converti en H.264 quand le navigateur ne sait pas le lire (charge le processeur).")), tc));
  page.append(prefs);

  const data = h("div", { class: "panel" }, h("h2", {}, "Données"),
    h("div", { class: "switch" }, h("div", {}, "Catalogue", h("small", {}, `${Z.catalog.live.length.toLocaleString("fr-FR")} chaînes · ${Z.catalog.movies.length.toLocaleString("fr-FR")} films · ${Z.catalog.series.length.toLocaleString("fr-FR")} séries · mis à jour ${new Date(Z.catalog.built * 1000).toLocaleString("fr-FR")}`)),
      h("button", { class: "btn small", onclick: async (ev) => { ev.currentTarget.disabled = true; toast("Actualisation du catalogue et du guide…", 8000); await reload(true); toast("Catalogue à jour"); route(); } }, icon("refresh"), "Actualiser")),
    h("div", { class: "switch" }, h("div", {}, "Historique", h("small", {}, "Points de reprise et chaînes récentes")),
      h("button", { class: "btn small", onclick: (ev) => { if (!confirmInline(ev.currentTarget)) return; Z.state.resume = {}; Z.state.recent = []; saveState(); toast("Historique effacé"); } }, "Effacer")));
  page.append(data);
  page.append(h("p", { class: "note" }, "Zap Web tourne sur cet ordinateur : les flux passent par ffmpeg en local. Raccourcis du lecteur : Espace, ←/→ (avancer/reculer), ↑/↓ (chaîne), F (plein écran), M (muet), Échap."));
};

function confirmInline(btn) {
  if (btn.dataset.armed) return true;
  const text = btn.textContent;
  btn.dataset.armed = "1";
  btn.textContent = "Confirmer ?";
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = text; }, 3000);
  return false;
}

function sourceForm(done) {
  const f = (name, label, attrs = {}) => h("label", { class: "field" + (attrs.full ? " full" : ""), "data-f": name }, label, h("input", { name, ...attrs, full: null }));
  const type = h("select", { name: "type" }, h("option", { value: "xtream" }, "Xtream Codes"), h("option", { value: "m3u" }, "Playlist M3U"));
  const title = h("h2", {}, "Ajouter une source");
  const el = h("form", { class: "panel", autocomplete: "off" }, title,
    h("div", { class: "form" },
      h("label", { class: "field" }, "Type", type),
      f("name", "Nom", { placeholder: "Mon abonnement" }),
      f("server", "Serveur", { placeholder: "http://exemple.com:8080", full: true }),
      f("username", "Identifiant"),
      f("password", "Mot de passe", { type: "password" }),
      f("playlist", "Adresse de la playlist M3U", { placeholder: "https://…/playlist.m3u", full: true }),
      f("epg", "Guide XMLTV (facultatif)", { placeholder: "Laisser vide pour celui du fournisseur", full: true })),
    h("input", { type: "hidden", name: "id" }),
    h("div", { class: "actions", style: { marginTop: "16px" } }, h("button", { class: "btn primary", type: "submit" }, "Enregistrer"),
      h("button", { class: "btn", type: "reset" }, "Annuler")));
  const sync = () => {
    const x = type.value === "xtream";
    for (const n of ["server", "username", "password"]) $(`[data-f=${n}]`, el).hidden = !x;
    $("[data-f=playlist]", el).hidden = x;
  };
  type.onchange = sync;
  sync();
  el.onreset = () => setTimeout(() => { title.textContent = "Ajouter une source"; el.elements.id.value = ""; el.elements.password.placeholder = ""; sync(); });
  el.onsubmit = async (ev) => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(el));
    data.type = type.value;
    const btn = $("button[type=submit]", el);
    btn.disabled = true;
    btn.textContent = "Chargement du catalogue…";
    try {
      await api("sources", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
      toast("Source enregistrée");
      await done();
    } catch (err) { toast("Erreur : " + err.message, 5000); btn.disabled = false; btn.textContent = "Enregistrer"; }
  };
  return {
    el,
    fill(s) {
      title.textContent = "Modifier « " + (s.name || "source") + " »";
      type.value = s.type === "xtream" ? "xtream" : "m3u";
      for (const n of ["id", "name", "server", "username", "playlist", "epg"]) el.elements[n].value = s[n] || "";
      el.elements.password.value = "";
      el.elements.password.placeholder = s.hasPassword ? "Inchangé" : "";
      sync();
      el.scrollIntoView({ behavior: "smooth" });
    },
  };
}

async function reload(refresh) {
  Z.guide.clear();
  Z.details.clear();
  await loadCatalog(refresh);
}

/* ------------------------------------------------------------ navigation */

function open(e) {
  const k = kindOf(e.k);
  if (k === "l") return play(e);
  location.hash = "#/title/" + encodeURIComponent(e.k);
}

const scrollMemory = new Map();
async function route() {
  const hash = location.hash.slice(2) || "home";
  const [name, ...rest] = hash.split("/");
  const arg = rest.join("/");
  for (const fn of view.cleanup || []) fn();
  scrollMemory.set(route.last, scrollY);
  view.cleanup = [];
  view.replaceChildren();
  route.last = hash;
  for (const a of $$("[data-tab]")) a.classList.toggle("active", a.dataset.tab === name || (name === "title" && false));
  if (name !== "search") $("#search").value = "";
  if (!Z.catalog) return;
  const fn = pages[name] || pages.home;
  try {
    await fn(arg ? decodeURIComponent(arg) : "");
  } catch (err) {
    console.error(err);
    view.append(h("div", { class: "page" }, h("div", { class: "banner" }, "Erreur : " + err.message)));
  }
  scrollTo(0, scrollMemory.get(hash) || 0);
}

addEventListener("hashchange", route);
addEventListener("scroll", () => $("#header").classList.toggle("solid", scrollY > 30), { passive: true });
$("#search").addEventListener("input", debounce((ev) => {
  const q = ev.target.value.trim();
  if (q) location.hash = "#/search/" + encodeURIComponent(q);
  else if (location.hash.startsWith("#/search")) history.back();
}, 250));
addEventListener("keydown", (ev) => {
  if (!Player.open && ev.key === "/" && document.activeElement.tagName !== "INPUT") { ev.preventDefault(); $("#search").focus(); }
});

/* ------------------------------------------------------------ player */

const video = $("#video");
const Player = {
  open: false, entry: null, list: null, offset: 0, duration: 0, live: false,
  probe: null, audio: 0, sub: -1, transcode: false, session: "", attempt: 0,
  extra: {}, subTimer: 0, saveTimer: 0, idleTimer: 0, episodes: null, show: null,
};

function playEpisode(show, episodes, ep, start = 0) {
  const entry = { k: ep.k, d: `${show.d} · S${ep.s} E${ep.e}`, l: ep.l || show.l, n: ep.n };
  Player.episodes = episodes;
  Player.show = show;
  play(entry, null, start, { kind: "e", sk: show.k, name: `S${ep.s} E${ep.e}${ep.n && !/^S\d+\s*E\d+$/i.test(ep.n) ? " · " + ep.n : ""}`, logo: ep.l || show.l, runtime: ep.d });
}

async function play(e, list = null, start = null, extra = {}) {
  const kind = kindOf(e.k);
  if (kind !== "e") { Player.episodes = null; Player.show = null; }
  if (Player.open) stopPlayback(false);
  Object.assign(Player, { open: true, entry: e, list: kind === "l" ? (list || Player.list || Z.catalog.live) : null, live: kind === "l",
    offset: 0, duration: 0, probe: null, audio: 0, sub: -1, attempt: 0, extra, session: Math.random().toString(36).slice(2) });
  $("#player").hidden = false;
  document.body.style.overflow = "hidden";
  $("#pTitle").textContent = kind === "e" ? (Player.show?.d || e.d) : e.d;
  $("#pSub").textContent = kind === "e" ? extra.name || "" : "";
  $("#pFav").hidden = kind === "e";
  setFavIcon();
  for (const id of ["pPrev", "pNext", "pLive"]) $("#" + id).hidden = !Player.live;
  for (const id of ["pBack", "pFwd", "pSeek"]) $("#" + id).hidden = Player.live;
  $("#pAudio").hidden = $("#pSubs").hidden = true;
  $("#pNextEp").hidden = !nextEpisode();
  $("#pMenu").hidden = true;
  showMessage("");
  spinner(true);
  wake();
  if (Player.live) {
    pushRecent(e.k);
    updateLiveInfo();
    loadGuide([e]).then(updateLiveInfo);
    for (const r of $$(".channel.playing")) r.classList.remove("playing");
    Player.transcode = settings().transcode === "always" || !!settings().needsTc?.[e.k];
    return startStream(0);
  }
  if (start == null) start = Z.state.resume[e.k]?.pos || 0;
  const mode = settings().transcode || "auto";
  try {
    const p = await api("probe?key=" + encodeURIComponent(e.k));
    if (Player.entry !== e) return;
    Player.probe = p;
    Player.duration = p.duration || extra.runtime || 0;
    Player.audio = pickAudio(p.audio);
    Player.sub = pickSub(p.subtitles);
    const vc = p.video?.codec;
    const canHevc = video.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') || video.canPlayType('video/mp4; codecs="hvc1.2.4.L120.90"');
    Player.transcode = mode === "always" || (mode === "auto" && vc && !["h264"].includes(vc) && !(vc === "hevc" && canHevc && !/10/.test(p.video.pix || "")) );
    if (mode === "auto" && vc === "hevc" && canHevc && /10/.test(p.video.pix || "")) {
      Player.transcode = !video.canPlayType('video/mp4; codecs="hvc1.2.4.L120.90"');
    }
    $("#pAudio").hidden = p.audio.length < 2;
    $("#pSubs").hidden = !p.subtitles.some((s) => s.text);
  } catch (err) {
    if (Player.entry !== e) return;
    Player.duration = extra.runtime || 0;
    Player.transcode = mode === "always";
  }
  startStream(start);
}

function pickAudio(tracks) {
  const want = settings().audioLang ?? "fr";
  if (!want) return 0;
  const codes = want === "fr" ? ["fre", "fra", "fr", "fre"] : ["eng", "en"];
  const i = tracks.findIndex((t) => codes.includes((t.lang || "").toLowerCase()) || norm(t.title).includes(want === "fr" ? "fr" : "eng"));
  return i < 0 ? 0 : i;
}
function pickSub(subs) {
  const want = settings().subLang ?? "forced";
  const text = subs.map((s, i) => ({ ...s, i })).filter((s) => s.text);
  const audioLang = (Player.probe?.audio[Player.audio]?.lang || "").toLowerCase();
  const fr = (s) => ["fre", "fra", "fr"].includes((s.lang || "").toLowerCase());
  if (want === "forced") {
    const f = text.find((s) => (s.forced || /forc/i.test(s.title)) && (fr(s) || !s.lang));
    return f && ["fre", "fra", "fr"].includes(audioLang) ? f.i : -1;
  }
  if (want === "fr") return (text.find((s) => fr(s) && !s.forced && !/forc/i.test(s.title)) || text.find(fr))?.i ?? -1;
  if (want === "en") return text.find((s) => ["eng", "en"].includes((s.lang || "").toLowerCase()))?.i ?? -1;
  return -1;
}

function streamUrl(start) {
  const p = new URLSearchParams({ key: Player.entry.k, session: Player.session });
  if (start > 0) p.set("t", start.toFixed(1));
  if (Player.audio) p.set("audio", Player.audio);
  if (Player.sub >= 0) p.set("sub", Player.sub);
  if (Player.transcode) p.set("transcode", "1");
  else if (Player.probe?.video?.codec === "hevc") p.set("vc", "hevc");
  p.set("n", Date.now());
  return "/stream?" + p;
}

function startStream(start) {
  Player.offset = start;
  Player.session = Math.random().toString(36).slice(2);
  resetSubtitles();
  spinner(true);
  video.src = streamUrl(start);
  video.volume = settings().volume ?? 1;
  video.muted = !!settings().muted;
  $("#pVol").value = video.muted ? 0 : video.volume;
  video.play().catch(() => {});
  clearInterval(Player.saveTimer);
  Player.saveTimer = setInterval(saveProgress, 10000);
}

// Sound but no picture: the browser can't decode the video (HEVC…). Ask ffmpeg
// whether the input has a picture at all (radios don't) and convert if so.
video.addEventListener("loadedmetadata", async () => {
  if (!Player.open || Player.transcode || video.videoWidth > 0) return;
  const session = Player.session;
  for (let i = 0; i < 6; i++) {
    const info = await api("session?session=" + session).catch(() => ({}));
    if (Player.session !== session) return;
    if (info.inputs || info.video) {
      if (info.video) {
        if (Player.live) { (settings().needsTc ||= {})[Player.entry.k] = 1; saveState(); }
        fallback("vidéo " + info.video.toUpperCase());
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
});

function fallback(why) {
  if (!Player.open) return;
  if (!Player.transcode) {
    Player.transcode = true;
    toast("Conversion vidéo activée (" + why + ")");
    startStream(position());
  } else if (Player.attempt < 2) {
    Player.attempt++;
    setTimeout(() => Player.open && startStream(position()), 1500);
  } else {
    spinner(false);
    showMessage("Impossible de lire ce flux. Le fournisseur ne répond peut-être pas, ou la connexion est déjà utilisée.");
  }
}

function position() { return Player.live ? 0 : Player.offset + (video.currentTime || 0); }

function saveProgress() {
  if (!Player.open || Player.live || !Player.entry) return;
  const ex = Player.extra.kind === "e" ? { kind: "e", sk: Player.extra.sk, name: Player.extra.name, logo: Player.extra.logo } : { kind: kindOf(Player.entry.k) };
  setResume(Player.entry.k, position(), Player.duration, ex);
}

function stopPlayback(close = true) {
  saveProgress();
  clearInterval(Player.saveTimer);
  clearInterval(Player.subTimer);
  video.removeAttribute("src");
  video.load();
  fetch("/api/stop", { method: "POST" }).catch(() => {});
  if (close) {
    Player.open = false;
    Player.entry = null;
    $("#player").hidden = true;
    document.body.style.overflow = "";
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (/^#\/(home|title|movies|series|list)/.test(location.hash) || !location.hash) route();
  }
}

function spinner(on) { $("#pSpin").hidden = !on; }
function showMessage(msg) { const m = $("#pMsg"); m.hidden = !msg; m.textContent = msg; }
function setFavIcon() {
  const on = Player.entry && isFav(Player.entry.k);
  $("#pFav").classList.toggle("on", !!on);
  $("#pFav .icon").style.setProperty("--i", `url(/icons/${on ? "star" : "star-outline"}.svg)`);
}

function updateLiveInfo() {
  if (!Player.live || !Player.entry) return;
  const [cur, next] = nowNext(Player.entry);
  $("#pSub").textContent = (Player.entry.x ? Player.entry.x + " · " : "") +
    (cur ? `${cur[2]}  (${clock(cur[0])} – ${clock(cur[1])})` : "") + (next ? `   ·   Ensuite : ${next[2]}` : "");
  $("#pLiveFill").style.width = cur ? (100 * (now() - cur[0]) / (cur[1] - cur[0])).toFixed(1) + "%" : "0";
  $("#pLive").hidden = !cur;
  $("#pTime").textContent = cur ? `${clock(now())}` : "DIRECT";
}

function zap(dir) {
  if (!Player.live || !Player.list?.length) return;
  const i = Player.list.findIndex((x) => x.k === Player.entry.k);
  const next = Player.list[(i + dir + Player.list.length) % Player.list.length];
  play(next, Player.list);
}

function nextEpisode() {
  if (!Player.episodes || !Player.entry) return null;
  const i = Player.episodes.findIndex((x) => x.k === Player.entry.k);
  return i >= 0 ? Player.episodes[i + 1] || null : null;
}

/* subtitles: ffmpeg writes WebVTT next to the video; we poll and add cues. */
function resetSubtitles() {
  clearInterval(Player.subTimer);
  if (!Player.track) {
    Player.track = video.addTextTrack("subtitles", "Sous-titres", "fr");
  }
  for (const c of [...(Player.track.cues || [])]) Player.track.removeCue(c);
  Player.track.mode = Player.sub >= 0 ? "showing" : "hidden";
  Player.seen = new Set();
  if (Player.sub < 0) return;
  const session = Player.session;
  const poll = async () => {
    if (Player.session !== session) return;
    const text = await fetch("/api/subtitles?session=" + session).then((r) => r.text()).catch(() => "");
    if (Player.session !== session) return;
    for (const cue of parseVtt(text)) {
      const id = cue.start.toFixed(2) + cue.text;
      if (Player.seen.has(id)) continue;
      Player.seen.add(id);
      try { Player.track.addCue(new VTTCue(cue.start, cue.end, cue.text)); } catch {}
    }
  };
  Player.subTimer = setInterval(poll, 2000);
  setTimeout(poll, 800);
}
function parseVtt(text) {
  const cues = [];
  const ts = (s) => { const p = s.trim().split(":").map(parseFloat); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
  for (const block of text.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const [a, b] = lines[i].split("-->");
    const body = lines.slice(i + 1).join("\n").trim();
    if (body) cues.push({ start: ts(a), end: ts(b.trim().split(/\s+/)[0]), text: body });
  }
  return cues;
}

function menu(title, items, current, choose) {
  const m = $("#pMenu");
  if (!m.hidden && m.dataset.title === title) { m.hidden = true; return; }
  m.dataset.title = title;
  m.replaceChildren(h("h5", {}, title), ...items.map(([value, label, note]) =>
    h("button", { class: value === current ? "on" : "", onclick: () => { m.hidden = true; choose(value); } }, label, note ? h("small", {}, note) : null)));
  m.hidden = false;
}
const langName = (code) => ({ fre: "Français", fra: "Français", fr: "Français", eng: "Anglais", en: "Anglais", spa: "Espagnol", ger: "Allemand", deu: "Allemand",
  ita: "Italien", ara: "Arabe", por: "Portugais", jpn: "Japonais", tur: "Turc", dut: "Néerlandais", nld: "Néerlandais" }[(code || "").toLowerCase()] || code || "");

$("#pAudio").onclick = () => menu("Audio", Player.probe.audio.map((t, i) => [i, t.title || langName(t.lang) || "Piste " + (i + 1), [langName(t.lang), t.codec?.toUpperCase(), t.channels > 2 ? t.channels - 1 + ".1" : ""].filter(Boolean).join(" · ")]),
  Player.audio, (i) => { Player.audio = i; startStream(position()); });
$("#pSubs").onclick = () => menu("Sous-titres", [[-1, "Désactivés"], ...Player.probe.subtitles.map((s, i) => [i, s.title || langName(s.lang) || "Piste " + (i + 1), s.text ? langName(s.lang) + (s.forced ? " · forcés" : "") : "image, non pris en charge"]).filter((x, i) => i === 0 || Player.probe.subtitles[x[0]].text)],
  Player.sub, (i) => { Player.sub = i; startStream(position()); });
$("#pNextEp").onclick = () => {
  const ep = nextEpisode();
  if (ep) { saveProgress(); playEpisode(Player.show, Player.episodes, ep, Z.state.resume[ep.k]?.pos || 0); }
};

video.addEventListener("playing", () => { spinner(false); showMessage(""); Player.attempt = 0; });
video.addEventListener("waiting", () => spinner(true));
video.addEventListener("error", () => { if (Player.open && video.getAttribute("src")) fallback("format non lu"); });
video.addEventListener("ended", () => {
  if (!Player.open) return;
  if (Player.live) return fallback("flux interrompu");
  if (Player.duration && position() < Player.duration - 30) return startStream(position()); // connection dropped
  setResume(Player.entry.k, Player.duration, Player.duration, {});
  const ep = nextEpisode();
  if (ep) playEpisode(Player.show, Player.episodes, ep, 0);
  else stopPlayback();
});
video.addEventListener("timeupdate", () => {
  if (Player.live) return;
  const pos = position(), dur = Player.duration;
  $("#pTime").textContent = fmtTime(pos) + (dur ? " / " + fmtTime(dur) : "");
  const pct = dur ? Math.min(100, (100 * pos) / dur) : 0;
  $("#pFill").style.width = pct + "%";
  $("#pKnob").style.left = pct + "%";
});
setInterval(() => Player.open && updateLiveInfo(), 15000);

function seekTo(t) {
  if (Player.live || !Player.open) return;
  t = Math.max(0, Math.min(t, (Player.duration || t + 1) - 3));
  startStream(t);
  wake();
}
const seekBar = $("#pSeek");
const seekAt = (ev) => { const r = seekBar.getBoundingClientRect(); return Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * Player.duration; };
seekBar.addEventListener("click", (ev) => Player.duration && seekTo(seekAt(ev)));
seekBar.addEventListener("mousemove", (ev) => {
  if (!Player.duration) return;
  const tip = $("#pTip"), r = seekBar.getBoundingClientRect();
  tip.hidden = false;
  tip.style.left = ev.clientX - r.left + "px";
  tip.textContent = fmtTime(seekAt(ev));
});
seekBar.addEventListener("mouseleave", () => ($("#pTip").hidden = true));

function togglePlay() { if (video.paused) video.play().catch(() => {}); else video.pause(); }
video.addEventListener("play", () => $("#pPlay .icon").style.setProperty("--i", "url(/icons/pause.svg)"));
video.addEventListener("pause", () => $("#pPlay .icon").style.setProperty("--i", "url(/icons/play.svg)"));
$("#pPlay").onclick = togglePlay;
$("#pBack").onclick = () => seekTo(position() - 10);
$("#pFwd").onclick = () => seekTo(position() + 30);
$("#pPrev").onclick = () => zap(-1);
$("#pNext").onclick = () => zap(1);
$("#pClose").onclick = () => stopPlayback();
$("#pFav").onclick = () => { toggleFav(Player.entry.k); setFavIcon(); };
$("#pFull").onclick = () => document.fullscreenElement ? document.exitFullscreen() : $("#player").requestFullscreen().catch(() => {});
$("#pVol").oninput = (ev) => { video.volume = +ev.target.value; video.muted = video.volume === 0; settings().volume = video.volume || settings().volume; settings().muted = video.muted; saveState(); };
video.addEventListener("click", () => { $("#pMenu").hidden = true; togglePlay(); wake(); });
video.addEventListener("dblclick", () => $("#pFull").onclick());

function wake() {
  const p = $("#player");
  p.classList.remove("idle");
  clearTimeout(Player.idleTimer);
  Player.idleTimer = setTimeout(() => { if (!video.paused && $("#pMenu").hidden) p.classList.add("idle"); }, 3500);
}
$("#player").addEventListener("mousemove", wake);

addEventListener("keydown", (ev) => {
  if (!Player.open || ev.target.tagName === "INPUT" && ev.target.type !== "range") return;
  const k = ev.key;
  const done = () => { ev.preventDefault(); wake(); };
  if (k === " " || k === "k") { togglePlay(); done(); }
  else if (k === "Escape") { if (!$("#pMenu").hidden) $("#pMenu").hidden = true; else if (!document.fullscreenElement) stopPlayback(); done(); }
  else if (k === "f") { $("#pFull").onclick(); done(); }
  else if (k === "m") { video.muted = !video.muted; settings().muted = video.muted; saveState(); toast(video.muted ? "Son coupé" : "Son rétabli", 1200); done(); }
  else if (k === "ArrowLeft" && !Player.live) { seekTo(position() - 10); done(); }
  else if (k === "ArrowRight" && !Player.live) { seekTo(position() + 30); done(); }
  else if ((k === "ArrowUp" || k === "PageUp") && Player.live) { zap(-1); done(); }
  else if ((k === "ArrowDown" || k === "PageDown") && Player.live) { zap(1); done(); }
  else if (k === "ArrowUp") { video.volume = Math.min(1, video.volume + 0.1); $("#pVol").value = video.volume; done(); }
  else if (k === "ArrowDown") { video.volume = Math.max(0, video.volume - 0.1); $("#pVol").value = video.volume; done(); }
  else if (k === "n" && nextEpisode()) { $("#pNextEp").onclick(); done(); }
});
addEventListener("beforeunload", () => { saveProgress(); if (Player.open) navigator.sendBeacon("/api/stop"); });

/* ------------------------------------------------------------ start */

(async function start() {
  view.cleanup = [];
  view.replaceChildren(h("div", { class: "loading" }, h("div", { class: "spinner" }), h("div", {}, "Chargement du catalogue…", h("br"), h("small", {}, "La première fois, cela peut prendre une minute."))));
  try {
    Z.state = await api("state");
    Z.state.settings ||= {};
    const sources = await api("sources");
    if (!sources.length) {
      Z.catalog = { live: [], movies: [], series: [], categories: [], built: 0 };
      location.hash = "#/settings";
      return route();
    }
    await loadCatalog();
    if (Z.catalog.errors?.length) toast(Z.catalog.errors.join(" · "), 6000);
  } catch (err) {
    view.replaceChildren(h("div", { class: "page" }, h("div", { class: "banner" }, "Le catalogue n'a pas pu être chargé : " + err.message),
      h("a", { class: "btn", href: "#/settings", onclick: () => setTimeout(() => location.reload()) }, "Vérifier les sources")));
    return;
  }
  route();
})();
