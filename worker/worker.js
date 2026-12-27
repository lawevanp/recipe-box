// Recipe Box submissions - a Cloudflare Worker.
//
//   /               public page where anyone can send in a new recipe (plus optional dish photos)
//   /photos         public page for adding dish photos (or a cover photo) to a recipe already on the site
//   /edit           public page for suggesting changes to the text of a recipe already on the site
//   /admin          password-protected page where the owner approves or deletes submissions
//   /api/approved   read-only JSON list of approved submissions (used when adding them to the site)
//
// Once a submission is on the site (its id is in data/imported-submissions.txt), its photos are
// deleted from storage here, so storage doesn't fill up. That happens when /admin is opened and
// on the daily cron trigger (see SETUP.md). The same trigger auto-approves up to
// AUTO_APPROVE_PER_DAY new recipes a day.
//
// Setup (see SETUP.md): bind a KV namespace as SUBMISSIONS and add an ADMIN_PASSWORD secret.
// Optional spam check: TURNSTILE_SITE_KEY (variable) and TURNSTILE_SECRET_KEY (secret).

const SITE_URL = "https://lawevanp.github.io/recipe-box/";
const IMPORTED_URL = SITE_URL + "data/imported-submissions.txt";
const RECIPES_URL = SITE_URL + "data/recipes.txt";
const MAX_PHOTOS = 6;       // photos of the recipe itself (card, cookbook page...)
const MAX_DISH_PHOTOS = 6;  // photos of the finished dish
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const SUBMITS_PER_HOUR = 5;
// The daily cron approves at most this many waiting recipe submissions in any 24 hours, oldest
// first. Anything beyond that waits for the owner (or the next day), so a burst of spam can't
// cost more than this much work for the nightly routine that types recipes up. 0 turns it off.
// Photo/cover submissions and edits for existing recipes are never auto-approved.
const AUTO_APPROVE_PER_DAY = 10;
const MAX_EDIT_CHARS = 20000; // longest recipe text an edit can have
const LOGINS_PER_HOUR = 10;
const CATEGORIES = ["breakfast", "entree", "side", "soup", "bread", "dessert", "snack", "sauce"];
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (!env.SUBMISSIONS || !env.ADMIN_PASSWORD) {
        return text("This page isn't set up yet: the SUBMISSIONS storage or ADMIN_PASSWORD is missing.", 503);
      }
      if (path === "/" && request.method === "GET") return html(submitPage(env));
      if (path === "/photos" && request.method === "GET") return html(await photosPage(env, url));
      if (path === "/edit" && request.method === "GET") return html(await editPage(env, url));
      if (path === "/submit" && request.method === "POST") return await submit(request, env);
      if (path === "/admin" && request.method === "GET") return await adminPage(request, env, url);
      if (path === "/admin" && request.method === "POST") return await login(request, env);
      if (path === "/admin/action" && request.method === "POST") return await adminAction(request, env);
      if (path === "/admin/logout") return logout();
      if (path.startsWith("/photo/") && request.method === "GET") return await photo(request, env, path.slice(7));
      if (path === "/api/approved" && request.method === "GET") return await approvedApi(env, url);
      return text("Not found", 404);
    } catch (err) {
      console.error(err);
      return text("Something went wrong. Please try again.", 500);
    }
  },
  // Daily cron trigger: clear out photos of submissions that are now on the site, then
  // auto-approve up to AUTO_APPROVE_PER_DAY waiting recipes (oldest first).
  async scheduled(event, env, ctx) {
    if (!env.SUBMISSIONS) return;
    ctx.waitUntil((async () => {
      const subs = await allSubs(env);
      await cleanUpImported(env, await importedIds(), subs);
      await autoApprove(env, subs);
    })());
  },
};

// ---------------------------------------------------------------- helpers

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function html(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "x-frame-options": "DENY",
      "referrer-policy": "same-origin",
      ...headers,
    },
  });
}
const text = (body, status = 200) => new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (data) => new Response(JSON.stringify(data, null, 2), {
  headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" },
});
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { location: to, ...headers } });

async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const clientIp = (request) => request.headers.get("cf-connecting-ip") || "unknown";

// Allow `limit` actions per hour per visitor (stored as a counter that expires).
async function underLimit(env, kind, request, limit) {
  const key = `rl:${kind}:${await sha256(clientIp(request))}:${Math.floor(Date.now() / 3600000)}`;
  const count = parseInt((await env.SUBMISSIONS.get(key)) || "0", 10);
  if (count >= limit) return false;
  await env.SUBMISSIONS.put(key, String(count + 1), { expirationTtl: 3700 });
  return true;
}

async function adminToken(env) { return sha256(env.ADMIN_PASSWORD + "|recipe-box-admin"); }
async function isAdmin(request, env) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)rb_admin=([0-9a-f]{64})/);
  return !!m && m[1] === (await adminToken(env));
}

async function getSub(env, id) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  return env.SUBMISSIONS.get(`sub:${id}`, "json");
}
async function putSub(env, sub) {
  await env.SUBMISSIONS.put(`sub:${sub.id}`, JSON.stringify(sub), {
    metadata: { status: sub.status, createdAt: sub.createdAt },
  });
}
async function allSubs(env) {
  const subs = [];
  let cursor;
  do {
    const page = await env.SUBMISSIONS.list({ prefix: "sub:", cursor });
    for (const k of page.keys) {
      const s = await env.SUBMISSIONS.get(k.name, "json");
      if (s) subs.push(s);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const dishOf = (sub) => sub.dish || [];
const kindOf = (sub) => sub.kind || "recipe";

// Delete stored photos for submissions that are already on the site. The submission record
// itself (a few hundred bytes) is kept so it still shows under "On the site".
async function cleanUpImported(env, imported, subs) {
  for (const sub of subs) {
    if (!imported.has(sub.id) || sub.cleaned) continue;
    for (const p of [...sub.photos, ...dishOf(sub).map((d) => d.pid)]) await env.SUBMISSIONS.delete(`photo:${p}`);
    sub.cleaned = true;
    sub.cleanedAt = new Date().toISOString();
    await putSub(env, sub);
  }
}

// Approve the oldest waiting recipe submissions, up to the daily cap (counting any already
// auto-approved in the last 24 hours, so running the cron more often doesn't raise the cap).
// Dish photos are kept as sent; the nightly routine still screens every photo before adding.
async function autoApprove(env, subs, now = Date.now()) {
  const dayAgo = new Date(now - 24 * 3600 * 1000).toISOString();
  const recent = subs.filter((s) => s.autoApproved && (s.approvedAt || "") > dayAgo).length;
  const room = Math.max(0, AUTO_APPROVE_PER_DAY - recent);
  const waiting = subs
    .filter((s) => s.status === "pending" && kindOf(s) === "recipe" && !s.manualOnly)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .slice(0, room);
  for (const sub of waiting) {
    sub.status = "approved";
    sub.approvedAt = new Date(now).toISOString();
    sub.autoApproved = true;
    await putSub(env, sub);
  }
  return waiting.length;
}

const SMALL_WORDS = new Set(["a", "an", "and", "of", "de", "la", "the", "in", "with", "for", "or", "to"]);
function prettyTitle(raw) { // same as the site: "APPLE PIE (from Jane)" -> "Apple Pie (from Jane)"
  return raw.split(" ").map((word, i) => {
    if (!/[A-Z]/.test(word) || word !== word.toUpperCase()) return word;
    const lower = word.toLowerCase();
    if (i > 0 && SMALL_WORDS.has(lower)) return lower;
    return lower.replace(/(^|[-(/"])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  }).join(" ");
}

// ---- recipe text. tools/apply_edits.py splits and rebuilds recipes the same way; keep them in step.

const PHOTO_LINE = /^\s*(?:cover photo|photo):/i;
const CATEGORY_LINE = /^\s*category:/i;

// Tidy recipe text: plain newlines, no trailing spaces, no blank lines at the ends.
const tidyBody = (s) => String(s || "").replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, ""))
  .join("\n").replace(/^\n+|\n+$/g, "");

// One recipe block -> { title, category, body }. Photo lines are left out: edits never touch photos.
function splitRecipe(block) {
  const lines = block.trim().split(/\r?\n/);
  const cat = lines.slice(1).find((l) => CATEGORY_LINE.test(l)) || "";
  return {
    title: lines[0].trim(),
    category: cat.replace(CATEGORY_LINE, "").trim().toLowerCase(),
    body: tidyBody(lines.slice(1).filter((l) => !CATEGORY_LINE.test(l) && !PHOTO_LINE.test(l)).join("\n")),
  };
}
const sameRecipe = (a, b) => a.title === b.title && a.category === b.category && a.body === b.body;
const recipeHash = (r) => sha256(JSON.stringify([r.title, r.category, r.body]));

// Check an edited recipe. Returns { value } or { error }.
function checkEdit(form, before, recipes) {
  const value = {
    title: String(form.get("title") || "").replace(/\s+/g, " ").trim(),
    category: String(form.get("category") || ""),
    body: tidyBody(form.get("body")),
  };
  const lines = value.body.split("\n");
  if (!value.title) return { error: "The recipe needs a name." };
  if (value.title.length > 200 || /^[-=]{10,}$/.test(value.title)) return { error: "That recipe name won't work. Please shorten it." };
  if (!CATEGORIES.includes(value.category)) return { error: "Pick a dish type." };
  if (!value.body) return { error: "The recipe text can't be empty." };
  if (value.body.length > MAX_EDIT_CHARS) return { error: "That recipe is too long." };
  if (lines.some((l) => /^\s*(-{10,}|={10,})\s*$/.test(l))) return { error: "Please take out the long line of dashes. The site uses those to separate recipes." };
  if (lines.some((l) => CATEGORY_LINE.test(l) || PHOTO_LINE.test(l))) {
    return { error: "A line can't start with \"Category:\" or \"Photo:\". Use the dish type box, or the add photos page." };
  }
  if (value.title !== before.title && recipes.some((r) => r.title === value.title)) return { error: "Another recipe already has that name." };
  if (sameRecipe(value, before)) return { error: "Nothing has changed yet." };
  return { value };
}

// Line-by-line comparison: [[" " | "-" | "+", line], ...]
function diffLines(a, b) {
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end), y = b.slice(start, b.length - end);
  const out = a.slice(0, start).map((l) => [" ", l]);
  if (x.length * y.length > 250000) { // huge rewrite: show it as all old, then all new
    out.push(...x.map((l) => ["-", l]), ...y.map((l) => ["+", l]));
  } else {
    const n = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) {
      n[i][j] = x[i] === y[j] ? n[i + 1][j + 1] + 1 : Math.max(n[i + 1][j], n[i][j + 1]);
    }
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([" ", x[i]]); i++; j++; }
      else if (i < x.length && (j >= y.length || n[i + 1][j] >= n[i][j + 1])) out.push(["-", x[i++]]);
      else out.push(["+", y[j++]]);
    }
  }
  return out.concat(a.slice(a.length - end).map((l) => [" ", l]));
}
function diffHtml(before, after) {
  const flat = (r) => [r.title, `Dish type: ${r.category}`, "", ...r.body.split("\n")];
  const tag = { " ": "span", "-": "del", "+": "ins" };
  return `<div class="diff">${diffLines(flat(before), flat(after))
    .map(([t, l]) => `<${tag[t]}><b aria-hidden="true">${t === "-" ? "−" : t}</b>${esc(l) || " "}</${tag[t]}>`).join("")}</div>`;
}

// Recipes on the site: [{ title (exact first line in recipes.txt), name (pretty), hasCover, category, body }].
async function siteRecipes() {
  try {
    const r = await fetch(RECIPES_URL, { cf: { cacheTtl: 300 } });
    if (!r.ok) return [];
    const parts = (await r.text()).split(/^={10,}\s*$/m);
    return parts[parts.length - 1].split(/^-{10,}\s*$/m).map((b) => b.trim()).filter(Boolean).map((b) => {
      const title = b.split(/\r?\n/)[0].trim();
      const cover = b.match(/^Cover photo:\s*(photos\/[\w.-]+\.(?:jpe?g|png|webp|gif))/im);
      return { ...splitRecipe(b), title, name: prettyTitle(title), hasCover: !!cover, coverUrl: cover ? SITE_URL + cover[1] : "" };
    }).sort((a, b) => a.name.localeCompare(b.name));
  } catch { return []; }
}

// Submission ids already added to the site (listed in the site's repo).
async function importedIds() {
  try {
    const r = await fetch(IMPORTED_URL, { cf: { cacheTtl: 60 } });
    if (!r.ok) return new Set();
    return new Set((await r.text()).split(/\s+/).filter(Boolean));
  } catch { return new Set(); }
}

// ---------------------------------------------------------------- shared look

const STYLE = `
:root{--bg:#fbf8f3;--card:#fff;--ink:#2b2622;--muted:#6f655c;--accent:#c0562f;--accent-ink:#fff;--line:#e8e0d5;--chip:#f3ebe0;--bad:#a33a2a;--good:#2f6b3f}
@media (prefers-color-scheme:dark){:root{--bg:#1c1916;--card:#26221e;--ink:#f1ebe4;--muted:#b3a89c;--accent:#e27a52;--accent-ink:#1c1916;--line:#3a342e;--chip:#332d27;--bad:#f0957a;--good:#8fd19e;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px max(16px,env(safe-area-inset-right)) 48px max(16px,env(safe-area-inset-left))}
.wrap{max-width:720px;margin:0 auto;display:grid;gap:20px}
a{color:var(--accent)}
h1{margin:0;font-size:1.9rem;line-height:1.2}
h2{margin:0;font-size:1.2rem}
.sub{color:var(--muted);margin:4px 0 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;display:grid;gap:14px}
label{font-weight:600;display:block;margin-bottom:4px}
.hint{color:var(--muted);font-size:.9rem;font-weight:400}
input[type=text],input[type=password],select,textarea{width:100%;font:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
textarea{min-height:90px;resize:vertical}
.row{display:flex;flex-wrap:wrap;gap:12px}.row>*{flex:1 1 200px;min-width:0}
.btn,button{font:inherit;font-weight:600;border-radius:8px;padding:10px 16px;cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--ink);text-decoration:none;display:inline-block}
.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.danger{color:var(--bad)}
button:disabled{opacity:.55;cursor:default}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.drop{border:2px dashed var(--line);border-radius:10px;padding:22px 16px;text-align:center;cursor:pointer;display:block;color:var(--muted);font-weight:400}
.drop strong{display:block;color:var(--ink);font-size:1.05rem}
.drop input{position:absolute;width:1px;height:1px;opacity:0}
.thumbs{display:flex;flex-wrap:wrap;gap:8px}
.thumbs img{width:96px;height:96px;object-fit:cover;border-radius:6px;border:1px solid var(--line);background:var(--chip)}
.status{min-height:1.4em;color:var(--muted)}.status.err{color:var(--bad)}.status.ok{color:var(--good)}
.hp{position:absolute;left:-9999px}
.tabs{display:flex;flex-wrap:wrap;gap:6px}
.tabs a{padding:6px 14px;border-radius:999px;border:1px solid var(--line);text-decoration:none;color:var(--ink);font-weight:600}
.tabs a[aria-current=page]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.pill{font-size:.75rem;font-weight:700;letter-spacing:.04em;text-transform:uppercase;padding:3px 10px;border-radius:999px;background:var(--chip);color:var(--accent);white-space:nowrap}
.head{display:flex;justify-content:space-between;gap:12px;align-items:start;flex-wrap:wrap}
.meta{color:var(--muted);font-size:.9rem}
.actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.actions form{margin:0}
details summary{cursor:pointer;color:var(--bad);font-weight:600;list-style:none;padding:10px 0}
.empty{color:var(--muted);text-align:center;padding:28px 8px}
.notes{white-space:pre-wrap;border-left:3px solid var(--accent);padding-left:10px;margin:0}
.section-label{margin:0;font-size:1.05rem}
.dish{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.ph{border:1px solid var(--line);border-radius:10px;overflow:hidden;background:var(--bg);display:grid;position:relative}
.ph.off{opacity:.45}
.ph img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;background:var(--chip)}
.ph .pb{display:grid;gap:6px;padding:8px}
.ph input[type=text]{padding:6px 8px;font-size:.9rem}
.ph .opt{display:flex;gap:6px;align-items:center;font-weight:500;font-size:.9rem;margin:0;cursor:pointer}
.ph .x{position:absolute;top:6px;right:6px;padding:2px 9px;border-radius:999px;background:rgba(0,0,0,.6);color:#fff;border:0;font-size:.9rem}
.ph .star{position:absolute;top:6px;left:6px;font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;padding:2px 8px;border-radius:999px;background:var(--accent);color:var(--accent-ink)}
.nocover{font-weight:400;color:var(--muted);display:flex;gap:6px;align-items:center;margin:0;cursor:pointer}
.switch{color:var(--muted);margin:0}
.coverq{border:1px solid var(--accent);border-radius:10px;padding:14px;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
.coverq img{width:96px;height:72px;object-fit:cover;border-radius:6px;border:1px solid var(--line);background:var(--chip)}
.coverq>div{flex:1 1 220px;display:grid;gap:4px}
.coverq .opt{display:flex;gap:8px;align-items:center;margin:0;cursor:pointer;font-size:1.02rem}
.diff{border:1px solid var(--line);border-radius:8px;overflow:hidden;font-size:.95rem}
.diff>*{display:block;padding:2px 10px 2px 28px;position:relative;text-decoration:none;white-space:pre-wrap;overflow-wrap:anywhere}
.diff b{position:absolute;left:10px}
.diff del{background:color-mix(in srgb,var(--bad) 16%,transparent)}
.diff ins{background:color-mix(in srgb,var(--good) 18%,transparent)}
.editbox{min-height:340px}
details.plain summary{color:var(--accent)}
details.plain .fields{display:grid;gap:12px}
.warn{margin:0;color:var(--bad);font-weight:600}
.coverq input[type=checkbox]{width:20px;height:20px;accent-color:var(--accent)}
`;

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)}</title><style>${STYLE}</style></head><body><div class="wrap">${body}</div></body></html>`;
}

// ---------------------------------------------------------------- public submit pages

// Photo picker for dish photos: each photo gets a "Photo by" tag, and one can be the cover.
// Plain (backtick-free) client code, shared by both public pages.
const DISH_PICKER = `
function shrink(file,max,q){return (async()=>{try{const bmp=await createImageBitmap(file);const s=Math.min(1,max/Math.max(bmp.width,bmp.height));
  const c=document.createElement("canvas");c.width=Math.round(bmp.width*s);c.height=Math.round(bmp.height*s);
  c.getContext("2d").drawImage(bmp,0,0,c.width,c.height);
  return await new Promise((r)=>c.toBlob((b)=>r(b||file),"image/jpeg",q));}catch(e){return file;}})();}
function dishPicker(opts){
  // opts.toggle (photos page): one yes/no "use my photo as the cover" checkbox instead of a cover pick on every photo.
  // Only when it's ticked and there are several photos does each photo get a "use this one" choice.
  const items=[];let cover=0;const list=document.getElementById(opts.list);const none=opts.none&&document.getElementById(opts.none);
  const tog=opts.toggle&&document.getElementById(opts.toggle);const box=opts.toggleBox&&document.getElementById(opts.toggleBox);
  function render(){
    if(tog){if(!tog.checked||!items.length)cover=-1;else if(cover<0||cover>=items.length)cover=0;}
    if(box)box.hidden=!items.length;
    const pick=!tog||(tog.checked&&items.length>1);
    list.replaceChildren(...items.map((it,i)=>{
      const d=document.createElement("div");d.className="ph";
      const img=document.createElement("img");img.src=it.url;img.alt="Dish photo "+(i+1);
      const x=document.createElement("button");x.type="button";x.className="x";x.textContent="✕";x.setAttribute("aria-label","Remove photo "+(i+1));
      x.onclick=()=>{items.splice(i,1);if(cover===i)cover=items.length?0:-1;else if(cover>i)cover--;render();};
      const pb=document.createElement("div");pb.className="pb";
      const by=document.createElement("input");by.type="text";by.maxLength=80;by.placeholder="Photo by (optional)";by.value=it.by;
      by.setAttribute("aria-label","Who made or took photo "+(i+1));by.oninput=()=>{it.by=by.value;};
      pb.append(by);
      if(pick){const lab=document.createElement("label");lab.className="opt";
        const r=document.createElement("input");r.type="radio";r.name="coverpick";r.checked=cover===i;r.onchange=()=>{cover=i;render();};
        lab.append(r,tog?" Use this one as the cover":" Cover photo");pb.append(lab);}
      d.append(img,x,pb);
      if(cover===i){const s=document.createElement("span");s.className="star";s.textContent=tog?"New cover":"Cover";d.append(s);}
      return d;}));
    if(none){none.hidden=!items.length;none.querySelector("input").checked=cover<0&&items.length>0;}
  }
  document.getElementById(opts.input).addEventListener("change",(e)=>{
    for(const f of e.target.files){if(items.length>=opts.max)break;items.push({file:f,url:URL.createObjectURL(f),by:""});}
    e.target.value="";if(cover<0&&items.length&&!tog)cover=0;render();});
  if(none)none.querySelector("input").addEventListener("change",()=>{cover=-1;render();});
  if(tog)tog.addEventListener("change",render);
  return{count:()=>items.length,reset:()=>{items.length=0;cover=0;render();},render,
    async addTo(fd,defaultBy){for(const [i,it] of items.entries()){fd.append("dish",await shrink(it.file,1600,0.82),"dish-"+(i+1)+".jpg");fd.append("dishBy",it.by.trim()||defaultBy);}
      fd.set("cover",String(items.length?cover:-1));}};
}`;

function dishSection(heading, hint, { coverPicks = true } = {}) {
  return `
  <div><h2 class="section-label">${heading}</h2><p class="hint" style="margin:2px 0 0">${hint}</p></div>
  <label class="drop" for="dish">
    <input id="dish" type="file" accept="image/*" multiple>
    <strong>Tap to add photos of the dish</strong>
    Up to ${MAX_DISH_PHOTOS}. You can add who made it or took each photo.
  </label>
  <div class="dish" id="dishlist"></div>
  ${coverPicks ? `<label class="nocover" id="nocover" hidden><input type="radio" name="coverpick"> None of these as the cover photo</label>` : ""}`;
}

// The photos page's cover question. Its wording and the current cover depend on the recipe, so
// the page script fills them in (and refills them if the recipe dropdown changes).
const COVER_QUESTION = `
  <div class="coverq" id="coverbox" hidden>
    <img id="curcover" alt="Current cover photo" hidden onerror="this.hidden=true">
    <div>
      <label class="opt"><input type="checkbox" id="usecover"> <span id="coverask"></span></label>
      <span class="hint" id="coverhint"></span>
    </div>
  </div>`;

function submitScript(env, { needRecipePhotos }) {
  return `${env.TURNSTILE_SITE_KEY ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}
<script>${DISH_PICKER}
const MAX=${MAX_PHOTOS}; let files=[];
const $=(id)=>document.getElementById(id);
const dish=dishPicker({input:"dish",list:"dishlist",none:"nocover",toggle:"usecover",toggleBox:"coverbox",max:${MAX_DISH_PHOTOS}});
if($("target")){const t=$("target");
  // Ask about the cover in words that fit this recipe: replace the current one, or be the first one.
  const sync=()=>{const el=t.tagName==="SELECT"?t.selectedOptions[0]:t;const cur=(el&&el.dataset.cover)||"";
    $("usecover").checked=!cur;$("curcover").hidden=!cur;if(cur)$("curcover").src=cur;
    $("coverask").textContent=cur?"Replace the current cover photo with my photo":"Use my photo as this recipe's cover photo";
    $("coverhint").textContent=cur?"That's the current cover. A new cover appears once it's approved.":"This recipe doesn't have a cover photo yet.";
    dish.render();};
  t.addEventListener("change",sync);sync();}
if($("photos"))$("photos").addEventListener("change",(e)=>{files=[...e.target.files].slice(0,MAX);
  $("thumbs").replaceChildren(...files.map((f)=>Object.assign(document.createElement("img"),{src:URL.createObjectURL(f),alt:""})));});
$("f").addEventListener("submit",async(e)=>{e.preventDefault();const st=$("status"),btn=$("send");
  ${needRecipePhotos
    ? `if(!files.length){st.className="status err";st.textContent="Add at least one photo of the recipe.";return;}`
    : `if(!$("target").value){st.className="status err";st.textContent="Pick which recipe these photos are for.";return;}
  if(!dish.count()){st.className="status err";st.textContent="Add at least one photo.";return;}`}
  btn.disabled=true;st.className="status";st.textContent="Sending…";
  const fd=new FormData($("f"));fd.delete("photos");fd.delete("coverpick");
  for(const [i,f] of files.entries()){fd.append("photos",await shrink(f,2000,0.85),"photo-"+(i+1)+".jpg");}
  await dish.addTo(fd,($("name").value||"").trim());
  try{const r=await fetch("/submit",{method:"POST",body:fd});const msg=await r.text();
    if(r.ok){$("f").reset();files=[];if($("thumbs"))$("thumbs").replaceChildren();dish.reset();st.className="status ok";st.textContent=msg;}
    else{st.className="status err";st.textContent=msg;}
  }catch{st.className="status err";st.textContent="Couldn't send. Check your connection and try again.";}
  finally{btn.disabled=false;if(window.turnstile)turnstile.reset();}});
</script>`;
}

const spamFields = (env) => `
  <div class="hp" aria-hidden="true"><label for="website">Leave this empty</label><input id="website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
  ${env.TURNSTILE_SITE_KEY ? `<div class="cf-turnstile" data-sitekey="${esc(env.TURNSTILE_SITE_KEY)}"></div>` : ""}`;

function submitPage(env) {
  return page("Share a Recipe", `
<header>
  <h1>Share a recipe</h1>
  <p class="sub">Send a photo of a recipe card, cookbook page or handwritten note. It'll be checked before it goes on <a href="${SITE_URL}">Recipe Box</a>.</p>
  <p class="switch">Have a photo of a dish that's already on the site? <a href="/photos">Add photos to a recipe</a></p>
</header>
<form class="card" id="f" novalidate>
  <input type="hidden" name="kind" value="recipe">
  <label class="drop" for="photos">
    <input id="photos" name="photos" type="file" accept="image/*" multiple>
    <strong>Tap to take or choose photos of the recipe</strong>
    Up to ${MAX_PHOTOS}. Front and back of a card is fine.
  </label>
  <div class="thumbs" id="thumbs"></div>
  <div class="row">
    <div><label for="recipe">Recipe name <span class="hint">(optional)</span></label>
      <input id="recipe" name="recipe" type="text" maxlength="120" placeholder="e.g. Grandma's apple pie"></div>
    <div><label for="name">Your name <span class="hint">(optional, shown with the recipe)</span></label>
      <input id="name" name="name" type="text" maxlength="80" autocomplete="name"></div>
  </div>
  <div><label for="category">Dish type</label>
    <select id="category" name="category"><option value="">Not sure</option>
      ${CATEGORIES.map((c) => `<option>${c}</option>`).join("")}</select></div>
  <div><label for="notes">Notes <span class="hint">(optional)</span></label>
    <textarea id="notes" name="notes" maxlength="2000" placeholder="Anything to know about it: where it's from, changes you make…"></textarea></div>
  ${dishSection("Photos of the finished dish <span class=\"hint\">(optional)</span>", "These are shown on the recipe's page. The cover photo also appears on the recipe's card.")}
  ${spamFields(env)}
  <div class="actions"><button class="primary" id="send" type="submit">Send recipe</button></div>
  <div class="status" id="status" role="status"></div>
</form>
${submitScript(env, { needRecipePhotos: true })}`);
}

async function photosPage(env, url) {
  const recipes = await siteRecipes();
  const want = url.searchParams.get("recipe") || "";
  const picked = recipes.find((r) => r.title === want);
  const coverAttr = (r) => (r.coverUrl ? ` data-cover="${esc(r.coverUrl)}"` : "");
  // Opened from a recipe's "Add a photo" button: the recipe is fixed, no list to choose from.
  const recipeField = picked
    ? `<input type="hidden" id="target" name="target" value="${esc(picked.title)}"${coverAttr(picked)}>`
    : `<div><label for="target">Recipe</label>
    <select id="target" name="target" required>
      <option value="">Choose a recipe…</option>
      ${recipes.map((r) => `<option value="${esc(r.title)}"${coverAttr(r)}>${esc(r.name)}${r.hasCover ? "" : " · needs a cover photo"}</option>`).join("")}
    </select>
    ${recipes.length ? "" : `<p class="hint">Couldn't load the recipe list. Please try again in a minute.</p>`}</div>`;
  return page(picked ? `Add a Photo · ${picked.name}` : "Add Recipe Photos", `
<header>
  <h1>${picked ? `Add a photo of ${esc(picked.name)}` : "Add photos to a recipe"}</h1>
  <p class="sub">Made ${picked ? "it" : `something from <a href="${SITE_URL}">Recipe Box</a>`}? Share how it turned out. Photos are checked before they appear on the site.</p>
  ${picked ? `<p class="switch"><a href="/photos">Add photos to a different recipe</a></p>`
           : `<p class="switch">Sending a whole new recipe instead? <a href="/">Share a recipe</a></p>`}
</header>
<form class="card" id="f" novalidate>
  <input type="hidden" name="kind" value="photos">
  ${recipeField}
  <div><label for="name">Your name <span class="hint">(optional, shown with your photos)</span></label>
    <input id="name" name="name" type="text" maxlength="80" autocomplete="name"></div>
  ${dishSection("Your photos", "They go in the recipe's photo gallery.", { coverPicks: false })}
  ${COVER_QUESTION}
  <div><label for="notes">Notes <span class="hint">(optional, for the reviewer)</span></label>
    <textarea id="notes" name="notes" maxlength="1000"></textarea></div>
  ${spamFields(env)}
  <div class="actions"><button class="primary" id="send" type="submit">Send photos</button></div>
  <div class="status" id="status" role="status"></div>
</form>
${submitScript(env, { needRecipePhotos: false })}`);
}

// The name / dish type / text boxes, shared by the public edit page and the review page.
function editFields(r, key, formId = "") {
  const at = formId ? ` form="${formId}"` : "";
  return `
  <div class="row">
    <div><label for="title${key}">Recipe name</label>
      <input id="title${key}" name="title" type="text" maxlength="200" value="${esc(r.title)}"${at}></div>
    <div><label for="category${key}">Dish type</label>
      <select id="category${key}" name="category"${at}>${CATEGORIES.includes(r.category) ? "" : `<option value="">Choose…</option>`}
        ${CATEGORIES.map((c) => `<option${c === r.category ? " selected" : ""}>${c}</option>`).join("")}</select></div>
  </div>
  <div><label for="body${key}">Recipe</label>
    <p class="hint" style="margin:0 0 6px">Start each ingredient with "- " and each step with "1. ", "2. " and so on. A short line ending in ":" starts a new section.</p>
    <textarea class="editbox" id="body${key}" name="body" maxlength="${MAX_EDIT_CHARS}"${at}>${esc(r.body)}</textarea></div>`;
}

async function editPage(env, url) {
  const recipes = await siteRecipes();
  const want = url.searchParams.get("recipe") || "";
  const r = recipes.find((x) => x.title === want);
  if (!r) {
    return page("Suggest an Edit", `
<header><h1>Suggest an edit</h1>
  <p class="sub">${want && recipes.length ? "That recipe isn't on the site under that name any more. " : ""}Pick the recipe you'd like to change.</p></header>
<form class="card" method="get" action="/edit">
  <div><label for="recipe">Recipe</label><select id="recipe" name="recipe" required><option value="">Choose a recipe…</option>
    ${recipes.map((x) => `<option value="${esc(x.title)}">${esc(x.name)}</option>`).join("")}</select>
    ${recipes.length ? "" : `<p class="hint">Couldn't load the recipe list. Please try again in a minute.</p>`}</div>
  <div class="actions"><button class="primary" type="submit">Edit this recipe</button></div>
</form>`);
  }
  return page(`Edit · ${r.name}`, `
<header><h1>Edit ${esc(r.name)}</h1>
  <p class="sub">Change anything that needs fixing. Edits are checked before they appear on <a href="${SITE_URL}">Recipe Box</a>.</p>
  <p class="switch"><a href="/edit">Edit a different recipe</a> · <a href="/photos?recipe=${encodeURIComponent(r.title)}">Add photos instead</a></p></header>
<form class="card" id="f" novalidate>
  <input type="hidden" name="kind" value="edit">
  <input type="hidden" name="target" value="${esc(r.title)}">
  <input type="hidden" name="base" value="${await recipeHash(r)}">
  ${editFields(r, "")}
  <div><label for="name">Your name <span class="hint">(optional, only the reviewer sees it)</span></label>
    <input id="name" name="name" type="text" maxlength="80" autocomplete="name"></div>
  <div><label for="notes">Why the change? <span class="hint">(optional, for the reviewer)</span></label>
    <textarea id="notes" name="notes" maxlength="1000"></textarea></div>
  ${spamFields(env)}
  <div class="actions"><button class="primary" id="send" type="submit">Send edit</button></div>
  <div class="status" id="status" role="status"></div>
</form>
${env.TURNSTILE_SITE_KEY ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}
<script>
const f=document.getElementById("f"),st=document.getElementById("status"),btn=document.getElementById("send");
let sent=false,dirty=false;
f.addEventListener("input",()=>{dirty=true;});
addEventListener("beforeunload",(e)=>{if(dirty&&!sent)e.preventDefault();});
f.addEventListener("submit",async(e)=>{e.preventDefault();btn.disabled=true;st.className="status";st.textContent="Sending…";
  try{const r=await fetch("/submit",{method:"POST",body:new FormData(f)});const msg=await r.text();
    st.className="status "+(r.ok?"ok":"err");st.textContent=msg;sent=r.ok;
  }catch{st.className="status err";st.textContent="Couldn't send. Check your connection and try again.";}
  finally{btn.disabled=sent;if(!sent&&window.turnstile)turnstile.reset();}});
</script>`);
}

async function submitEdit(request, env, form, clip) {
  const recipes = await siteRecipes();
  if (!recipes.length) return text("Couldn't load the recipe list. Please try again in a minute.", 503);
  const now = recipes.find((r) => r.title === String(form.get("target") || ""));
  if (!now || String(form.get("base") || "") !== (await recipeHash(now))) {
    return text("This recipe changed on the site after you opened this page. Copy your changes, reload the page and add them again.", 409);
  }
  const before = { title: now.title, category: now.category, body: now.body };
  const { value, error } = checkEdit(form, before, recipes);
  if (error) return text(error, 400);
  await putSub(env, {
    id: crypto.randomUUID(),
    kind: "edit",
    createdAt: new Date().toISOString(),
    status: "pending",
    recipe: "",
    target: now.title,
    name: clip(form.get("name"), 80),
    category: "",
    notes: clip(form.get("notes"), 1000),
    photos: [],
    dish: [],
    before,
    after: value,
  });
  return text("Thanks! Your edit was sent and will show up once it's been checked.");
}

async function submit(request, env) {
  const form = await request.formData();
  if (form.get("website")) return text("Thanks! Your recipe was sent."); // honeypot: quietly drop bots

  if (env.TURNSTILE_SECRET_KEY) {
    const body = new FormData();
    body.append("secret", env.TURNSTILE_SECRET_KEY);
    body.append("response", String(form.get("cf-turnstile-response") || ""));
    body.append("remoteip", clientIp(request));
    const check = await (await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body })).json();
    if (!check.success) return text("The spam check didn't pass. Please reload the page and try again.", 400);
  }
  // The owner can fix as many recipes in a row as they like.
  const ownerEdit = form.get("kind") === "edit" && (await isAdmin(request, env));
  if (!ownerEdit && !(await underLimit(env, "submit", request, SUBMITS_PER_HOUR))) {
    return text("That's a lot of recipes at once! Please wait an hour and send the rest.", 429);
  }

  const kind = form.get("kind") === "photos" ? "photos" : "recipe";
  const files = (k, max) => form.getAll(k).filter((p) => typeof p === "object" && p.size > 0).slice(0, max);
  const photos = kind === "recipe" ? files("photos", MAX_PHOTOS) : [];
  const dish = files("dish", MAX_DISH_PHOTOS);
  const clip = (v, n) => String(v || "").trim().slice(0, n);
  if (form.get("kind") === "edit") return submitEdit(request, env, form, clip);

  let target = "";
  if (kind === "recipe" && !photos.length) return text("Add at least one photo of the recipe.", 400);
  if (kind === "photos") {
    if (!dish.length) return text("Add at least one photo.", 400);
    target = clip(form.get("target"), 200);
    if (!(await siteRecipes()).some((r) => r.title === target)) return text("Pick which recipe these photos are for.", 400);
  }
  for (const p of [...photos, ...dish]) {
    if (!PHOTO_TYPES.includes(p.type)) return text("Photos need to be JPEG, PNG, WebP or GIF.", 400);
    if (p.size > MAX_PHOTO_BYTES) return text("One of the photos is too large (over 8 MB).", 400);
  }

  const id = crypto.randomUUID();
  const photoIds = [];
  for (let i = 0; i < photos.length; i++) {
    const pid = `${id}-${i + 1}`;
    await env.SUBMISSIONS.put(`photo:${pid}`, await photos[i].arrayBuffer(), { metadata: { type: photos[i].type } });
    photoIds.push(pid);
  }
  const name = clip(form.get("name"), 80);
  const credits = form.getAll("dishBy");
  const cover = parseInt(String(form.get("cover") ?? "0"), 10);
  const dishList = [];
  for (let i = 0; i < dish.length; i++) {
    const pid = `${id}-d${i + 1}`;
    await env.SUBMISSIONS.put(`photo:${pid}`, await dish[i].arrayBuffer(), { metadata: { type: dish[i].type } });
    dishList.push({ pid, by: clip(credits[i], 80) || name, cover: i === cover });
  }
  const category = clip(form.get("category"), 20);
  await putSub(env, {
    id,
    kind,
    createdAt: new Date().toISOString(),
    status: "pending",
    recipe: kind === "recipe" ? clip(form.get("recipe"), 120) : "",
    target,
    name,
    category: kind === "recipe" && CATEGORIES.includes(category) ? category : "",
    notes: clip(form.get("notes"), 2000),
    photos: photoIds,
    dish: dishList,
  });
  return text(kind === "photos"
    ? "Thanks! Your photos were sent and will show up on the recipe once they've been checked."
    : "Thanks! Your recipe was sent and will be added once it's been checked.");
}

// ---------------------------------------------------------------- photos

async function photo(request, env, pid) {
  const m = pid.match(/^([0-9a-f-]{36})-(d?\d+)$/);
  if (!m) return text("Not found", 404);
  const sub = await getSub(env, m[1]);
  if (!sub || !(sub.photos.includes(pid) || dishOf(sub).some((d) => d.pid === pid))) return text("Not found", 404);
  // Approved photos are about to be public anyway; everything else is for the owner only.
  if (sub.status !== "approved" && !(await isAdmin(request, env))) return text("Not found", 404);
  const { value, metadata } = await env.SUBMISSIONS.getWithMetadata(`photo:${pid}`, "arrayBuffer");
  if (!value) return text("Not found", 404);
  return new Response(value, {
    headers: { "content-type": metadata?.type || "image/jpeg", "cache-control": "private, max-age=3600", "x-content-type-options": "nosniff" },
  });
}

// ---------------------------------------------------------------- admin

function loginPage(message = "") {
  return page("Recipe Submissions", `
<header><h1>Recipe submissions</h1><p class="sub">Sign in to review recipes people have sent.</p></header>
<form class="card" method="post" action="/admin">
  <input type="text" name="username" value="Recipe Box admin" autocomplete="username" hidden aria-hidden="true">
  <div><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required autofocus></div>
  <div class="actions"><button class="primary" type="submit">Sign in</button></div>
  ${message ? `<div class="status err">${esc(message)}</div>` : ""}
</form>`);
}

async function login(request, env) {
  if (!(await underLimit(env, "login", request, LOGINS_PER_HOUR))) {
    return html(loginPage("Too many tries. Wait an hour and try again."), 429);
  }
  const form = await request.formData();
  const given = await sha256(String(form.get("password") || "") + "|recipe-box-admin");
  if (given !== (await adminToken(env))) return html(loginPage("That password isn't right."), 401);
  return redirect("/admin", {
    "set-cookie": `rb_admin=${given}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`,
  });
}

function logout() {
  return redirect("/admin", { "set-cookie": "rb_admin=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict" });
}

async function adminPage(request, env, url) {
  if (!(await isAdmin(request, env))) return html(loginPage());
  const tab = ["pending", "approved", "added"].includes(url.searchParams.get("tab")) ? url.searchParams.get("tab") : "pending";
  const imported = await importedIds();
  const all = await allSubs(env);
  await cleanUpImported(env, imported, all); // photos already on the site don't need to be stored here
  const subs = all.map((s) => ({ ...s, shown: imported.has(s.id) ? "added" : s.status }));
  const count = (t) => subs.filter((s) => s.shown === t).length;
  const shown = subs.filter((s) => s.shown === tab);
  const labels = { pending: "To review", approved: "Approved", added: "On the site" };
  const pill = { pending: "Waiting for you", approved: "Approved", added: "On the site" };
  const pillFor = (s) => s.shown === "approved" && s.autoApproved ? "Auto-approved" : pill[s.shown];
  const site = shown.some((s) => kindOf(s) !== "recipe") ? await siteRecipes() : [];
  const withCover = new Set(site.filter((r) => r.hasCover).map((r) => r.title));

  const cards = shown.map((s) => {
    const isPhotos = kindOf(s) === "photos";
    const isEdit = kindOf(s) === "edit";
    const dish = dishOf(s);
    const editable = s.shown === "pending" && !s.cleaned;
    const title = isPhotos ? `Photos for ${prettyTitle(s.target)}` : isEdit ? `Edit to ${prettyTitle(s.target)}` : (s.recipe || "Untitled recipe");
    const dishHtml = !dish.length || s.cleaned ? "" : `
  <div><h3 class="section-label">${isPhotos ? "Photos" : "Dish photos"}</h3>
  ${editable ? `<p class="hint" style="margin:2px 0 0">Untick any photo you don't want. Pick the cover, and fix a name if needed.</p>` : ""}</div>
  <div class="dish">${dish.map((d, i) => `
    <div class="ph">
      <a href="/photo/${d.pid}" target="_blank" rel="noopener"><img src="/photo/${d.pid}" alt="Dish photo ${i + 1}" loading="lazy"></a>
      ${d.cover ? `<span class="star">Cover</span>` : ""}
      <div class="pb">${editable ? `
        <label class="opt"><input type="checkbox" name="keep" value="${d.pid}" form="ap-${s.id}" checked> Use this photo</label>
        <label class="opt"><input type="radio" name="cover" value="${d.pid}" form="ap-${s.id}"${d.cover ? " checked" : ""}> Cover photo</label>
        <input type="text" name="by:${d.pid}" value="${esc(d.by)}" maxlength="80" placeholder="Photo by" aria-label="Photo ${i + 1} by" form="ap-${s.id}">`
        : `<span class="meta">${d.by ? `📷 ${esc(d.by)}` : "No name given"}${d.cover ? " · cover" : ""}</span>`}
      </div>
    </div>`).join("")}
  </div>
  ${editable ? `<label class="nocover"><input type="radio" name="cover" value="" form="ap-${s.id}"${dish.some((d) => d.cover) ? "" : " checked"}> ${isPhotos && withCover.has(s.target) ? "Gallery only (keep the current cover)" : "No cover photo from this submission"}</label>` : ""}
  ${editable && isPhotos && withCover.has(s.target) ? `<p class="hint" style="margin:0">This recipe already has a cover. Picking a cover here replaces it when approved (the old cover stays in the gallery).</p>` : ""}`;

    // Edits: what changes, and (while waiting) boxes to adjust it before approving.
    let editHtml = "";
    if (isEdit) {
      const live = site.find((r) => r.title === s.target);
      const stale = s.shown !== "added" && site.length && !(live && sameRecipe(live, s.before));
      editHtml = `
  ${stale ? `<p class="warn">This recipe has changed on the site since this edit was sent, so it can't be added as it is. Delete it and make the change again from the recipe's page.</p>` : ""}
  ${diffHtml(s.before, s.after)}
  ${editable && s.after.title !== s.target ? `<p class="hint" style="margin:0">This renames the recipe, so links people saved to it and their ★ favorites for it will stop working.</p>` : ""}
  ${editable ? `<details class="plain"><summary>Adjust before approving…</summary><div class="fields">${editFields(s.after, `-${s.id}`, `ap-${s.id}`)}</div></details>` : ""}`;
    }

    return `
<article class="card">
  <div class="head"><h2>${esc(title)}</h2><span class="pill">${isPhotos ? "Photos · " : isEdit ? "Edit · " : ""}${pillFor(s)}</span></div>
  <div class="meta">Sent ${esc(new Date(s.createdAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }))}${s.name ? ` by ${esc(s.name)}` : ""}${s.category ? ` · ${esc(s.category)}` : ""}</div>
  ${s.photos.length && !s.cleaned ? `<div><h3 class="section-label">Recipe photos</h3></div>
  <div class="thumbs">${s.photos.map((p) => `<a href="/photo/${p}" target="_blank" rel="noopener"><img src="/photo/${p}" alt="Recipe photo" loading="lazy"></a>`).join("")}</div>` : ""}
  ${dishHtml}
  ${editHtml}
  ${s.cleaned && !isEdit ? `<p class="meta">The photos are on the site now, so they've been cleared from storage here.</p>` : ""}
  ${s.notes ? `<p class="notes">${esc(s.notes)}</p>` : ""}
  <div class="actions">
    ${s.shown === "pending" ? `<form method="post" action="/admin/action" id="ap-${s.id}"><input type="hidden" name="id" value="${esc(s.id)}"><input type="hidden" name="action" value="approve"><button type="submit" class="primary">Approve</button></form>` : ""}
    ${s.shown === "approved" ? actionButton(s.id, "unapprove", "Move back to review", "") : ""}
    <details><summary>Delete…</summary>
      <p class="meta">This removes the submission and its photos for good.${s.shown === "added" ? " Anything already on the site stays there." : ""}</p>
      ${actionButton(s.id, "delete", "Delete for good", "danger")}
    </details>
  </div>
</article>`;
  }).join("");

  const empty = {
    pending: AUTO_APPROVE_PER_DAY
      ? `Nothing to review right now. New recipes are approved automatically once a day (up to ${AUTO_APPROVE_PER_DAY} a day); photos and edits wait here for you.`
      : "Nothing to review right now. New submissions will show up here.",
    approved: "Nothing approved is waiting. When there is, ask Claude Code to add the approved submissions to Recipe Box.",
    added: "Recipes, photos and edits that have been added to the site show up here.",
  }[tab];

  return html(page("Recipe Submissions", `
<header class="head">
  <div><h1>Recipe submissions</h1>
  <p class="sub">Public forms: <a href="/">new recipe</a> · <a href="/photos">add photos</a> · <a href="/admin/logout">Sign out</a></p></div>
</header>
<nav class="tabs" aria-label="Show">
  ${Object.entries(labels).map(([t, l]) => `<a href="/admin?tab=${t}"${t === tab ? ' aria-current="page"' : ""}>${l} (${count(t)})</a>`).join("")}
</nav>
${cards || `<div class="empty">${empty}</div>`}
${tab === "approved" && shown.length ? `<p class="meta">To put these on the site, ask Claude Code: "add the approved submissions to Recipe Box". Once they're on the site, their photos are cleared from storage here automatically.</p>` : ""}`), 200, { "cache-control": "no-store" });
}

function actionButton(id, action, label, cls) {
  return `<form method="post" action="/admin/action"><input type="hidden" name="id" value="${esc(id)}"><input type="hidden" name="action" value="${action}"><button type="submit" class="${cls}">${label}</button></form>`;
}

async function deleteSub(env, sub) {
  for (const p of [...sub.photos, ...dishOf(sub).map((d) => d.pid)]) await env.SUBMISSIONS.delete(`photo:${p}`);
  await env.SUBMISSIONS.delete(`sub:${sub.id}`);
}

async function adminAction(request, env) {
  if (!(await isAdmin(request, env))) return redirect("/admin");
  const form = await request.formData();
  const sub = await getSub(env, String(form.get("id") || ""));
  if (!sub) return redirect("/admin");
  const action = form.get("action");
  if (action === "approve" && kindOf(sub) === "edit") {
    const { value, error } = checkEdit(form, sub.before, await siteRecipes());
    if (error) {
      return html(page("Not approved", `<header><h1>Not approved yet</h1><p class="sub">${esc(error)}</p></header>
<p><a href="/admin?tab=pending">Back to review</a></p>`), 400);
    }
    sub.after = value;
    sub.status = "approved";
    sub.approvedAt = new Date().toISOString();
    await putSub(env, sub);
    return redirect("/admin?tab=pending");
  }
  if (action === "approve") {
    // Drop dish photos the reviewer unticked, and apply their cover pick and name fixes.
    const keep = new Set(form.getAll("keep").map(String));
    const cover = String(form.get("cover") || "");
    const kept = [];
    for (const d of dishOf(sub)) {
      if (!keep.has(d.pid)) { await env.SUBMISSIONS.delete(`photo:${d.pid}`); continue; }
      const by = form.get(`by:${d.pid}`);
      kept.push({ ...d, by: by === null ? d.by : String(by).trim().slice(0, 80), cover: d.pid === cover });
    }
    if (kindOf(sub) === "photos" && !kept.length) { await deleteSub(env, sub); return redirect("/admin?tab=pending"); }
    sub.dish = kept;
    sub.status = "approved";
    sub.approvedAt = new Date().toISOString();
    await putSub(env, sub);
    return redirect("/admin?tab=pending");
  }
  if (action === "unapprove") {
    // Moved back by the owner: it stays for manual review and is never auto-approved again.
    sub.status = "pending";
    sub.autoApproved = false;
    sub.manualOnly = true;
    await putSub(env, sub);
    return redirect("/admin?tab=approved");
  }
  if (action === "delete") { await deleteSub(env, sub); return redirect("/admin"); }
  return redirect("/admin");
}

// ---------------------------------------------------------------- approved list (read-only)

async function approvedApi(env, url) {
  const subs = (await allSubs(env)).filter((s) => s.status === "approved" && !s.cleaned);
  return json(subs.map((s) => ({
    id: s.id,
    kind: kindOf(s),          // "recipe" (a new recipe), "photos" (photos for one on the site) or "edit" (new text for one)
    target: s.target || "",   // for "photos" and "edit": the recipe's exact title line in data/recipes.txt
    createdAt: s.createdAt,
    recipe: s.recipe,
    name: s.name,
    category: s.category,
    notes: s.notes,
    photos: s.photos.map((p) => `${url.origin}/photo/${p}`),
    dish: dishOf(s).map((d) => ({ url: `${url.origin}/photo/${d.pid}`, by: d.by, cover: d.cover })),
    ...(kindOf(s) === "edit" ? { before: s.before, after: s.after } : {}),
  })));
}
