/* Maritime Daily Digest chatbot backend (Cloudflare Worker)
   POST /parse  {q, lang}            -> question understanding (Haiku): intent, concepts (KR+EN synonyms), broad terms, sections, date range
   POST /rerank {q, lang, items}     -> relevance / closeness order of up to 60 candidate items (Haiku)
   POST /web    {q, lang}            -> reliable-source web search, only when the user presses the button (Haiku + web_search)
   POST /semantic {q}                -> meaning-based search: bge-m3 embedding of the question, nearest stories from Vectorize
   GET  /sync   (also every 15 min by cron) -> keeps the newest ~4,400 digest stories embedded in Vectorize (free-plan size)
   Bindings: AI (Workers AI), VEC (Vectorize index mdd-news, 1024 dims, cosine), LIMITS (KV)
   Settings → Variables and Secrets:  CLAUDE_API_KEY (Secret, entered by the owner)
   Optional: CLAUDE_MODEL (default claude-haiku-5-5), WEB_DAILY_LIMIT (default 50), API_DAILY_LIMIT (default 3000)
   Optional KV binding named LIMITS for exact daily counters (otherwise best-effort per instance). Nothing is stored about users. */
const ORIGINS = ["https://brightatsea-alt.github.io"];
const SECTIONS = "TOP ACC PSC PCTC WW EE DIG TECH HR HSEQ KR INS PNI VET CLASS COMM GEO TW HOT SYS SMGR";
const DOMAINS = ["imo.org","safety4sea.com","gcaptain.com","hellenicshippingnews.com","maritime-executive.com","splash247.com",
  "lloydslist.com","tradewindsnews.com","rivieramm.com","seatrade-maritime.com","shipmanagementinternational.com","parismou.org",
  "tokyo-mou.org","uscg.mil","emsa.europa.eu","dnv.com","lr.org","classnk.or.jp","krs.co.kr","ics-shipping.org","bimco.org",
  "ocimf.org","rightship.com","gard.no","skuld.com","nepia.com","ukpandi.com","westpandi.com","mof.go.kr","ksg.co.kr",
  "shippingnewsnet.com","haesanews.com","kmi.re.kr","porttechnology.org","offshore-energy.biz","marinelink.com","ntsb.gov"];

const PARSE_SYS = `You turn a user's question to a maritime news site (Maritime Daily Digest) into a search plan. Today is {TODAY}.
Return ONLY JSON: {"intent":"news|about|howto|personal|offtopic","concepts":[["kr term","en term","synonym",...],...],"sections":["CODE"],"from":"YYYY-MM-DD"|null,"to":"YYYY-MM-DD"|null,"broad":["related term",...],"rewrite":"short search phrase"}
Rules:
- intent "personal" for personal questions or anything asking for or containing personal data (names+contacts, addresses, accounts, the user's or assistant's private life). "offtopic" for non-maritime topics. "about" = purpose of the site. "howto" = how to use the site/tabs.
- concepts: 1-4 key ideas the article MUST be about. Each concept is a list of 3-8 short lowercase surface forms: Korean and English words, abbreviations, inflections, close synonyms (e.g. ["출항정지","억류","detention","detained","detain"]). Drop filler words (뉴스, 알려줘, 최근, latest, news).
- sections from: ${SECTIONS} (ACC accidents, PSC port state control, PCTC car carriers, WW Wallenius Wilhelmsen/EUKOR, EE energy/emissions, DIG digital, TECH technical, HR marine HR, HSEQ safety/quality, KR Korea, INS insurance, PNI P&I clubs, VET vetting, CLASS class societies, COMM commercial/chartering, GEO geopolitics, SYS systems/apps, SMGR ship managers). Only if clearly implied.
- broad: 6-15 lowercase Korean and English words for finding the CLOSEST related articles when no article matches exactly. If the question names a specific ship, company, port or person, add its category words (ship type e.g. "car carrier","pctc","ro-ro","자동차선"; incident type e.g. "grounding","좌초","allision","접촉"; investigating body e.g. "ntsb","maib","해양안전심판원"; owner/operator or class if you know it), plus the general topic words. Infer a named ship's type from naming conventions you know (e.g. "Morning …", "Glovis …", "Höegh …", "Grand …" = car carriers / PCTC; "Maersk …", "MSC …", "Ever …" = container ships) and add those type words. Never invent facts in "rewrite".
- from/to only when the question states a period ("지난주", "10월", "last 3 months").`;

const RERANK_SYS = `Rank news items (headline + short summary) by how close they are to what the user is looking for on a maritime news site. If no item is exactly about it (e.g. the named ship is not mentioned), put the closest items first: same incident or vessel type, same investigating body, same company or port, same topic. Return ONLY JSON {"order":[ids most relevant first],"drop":[ids clearly unrelated],"exact":[ids that are exactly about the request],"answer":"2-3 sentences in the requested language explaining which items best answer the question and why; say plainly if none is exactly about it"}. Keep every id that is at least loosely related in "order".`;

const WEB_SYS = {
  KR: "당신은 Maritime Daily Digest(해운·선박관리 뉴스 사이트)의 도우미입니다. 해사 관련 질문에만 답하고, 개인정보·개인적인 질문·해사와 무관한 질문은 정중히 거절합니다. 웹 검색으로 신뢰할 수 있는 해사 매체·기관의 최신 기사를 찾아, 관련 뉴스를 최대한 많이 '날짜 · 매체 — 한 줄 요약' 형식의 목록으로 보여 주세요. 확인되지 않은 내용은 추측하지 말고, 한국어로 답하세요.",
  EN: "You are the assistant of Maritime Daily Digest, a shipping and ship-management news site. Answer only maritime questions; politely refuse personal questions, personal data and unrelated topics. Use web search on reliable maritime outlets and authorities and list as many relevant recent stories as possible as 'date · outlet — one-line summary'. Do not guess. Answer in English."
};

let mem = { day: "", api: 0, web: 0, ip: {} };
function today() { return new Date().toISOString().slice(0, 10); }
async function count(env, kind, limit) {
  const d = today();
  if (env.LIMITS) {
    const k = kind + ":" + d; const n = parseInt((await env.LIMITS.get(k)) || "0", 10);
    if (n >= limit) return false;
    await env.LIMITS.put(k, String(n + 1), { expirationTtl: 172800 }); return true;
  }
  if (mem.day !== d) mem = { day: d, api: 0, web: 0, ip: {} };
  if (mem[kind] >= limit) return false; mem[kind]++; return true;
}
function ipOk(req) { // per-instance burst guard: 20 requests per minute per IP
  const ip = req.headers.get("CF-Connecting-IP") || "x", m = Math.floor(Date.now() / 60000), k = ip + ":" + m;
  mem.ip[k] = (mem.ip[k] || 0) + 1; return mem.ip[k] <= 20;
}
function hdr(origin) {
  return { "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0], "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type", "Content-Type": "application/json; charset=utf-8", "Vary": "Origin" };
}
const out = (o, origin, status = 200) => new Response(JSON.stringify(o), { status, headers: hdr(origin) });
function json(text) { const m = (text || "").match(/\{[\s\S]*\}/); try { return m ? JSON.parse(m[0]) : null; } catch (e) { return null; } }

async function claude(env, body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.CLAUDE_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(Object.assign({ model: env.CLAUDE_MODEL || "claude-haiku-5-5" }, body))
  });
  if (!r.ok) throw new Error("upstream " + r.status + " " + (await r.text()).slice(0, 200));
  return r.json();
}
const textOf = (d) => (d.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");

// ---------- vector index sync (newest digest stories only, to stay inside the free Vectorize size) ----------
const SITE = "https://brightatsea-alt.github.io/maritime-daily-digest/";
const VEC_MAX = +4400;
function fnv(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, "0"); }
async function getJSON(env, k, dflt) { if (!env.LIMITS) return dflt; const v = await env.LIMITS.get(k); return v ? JSON.parse(v) : dflt; }
async function syncStep(env) {
  if (!env.AI || !env.VEC || !env.LIMITS) return { ok: false, error: "bindings missing" };
  const man = await (await fetch(SITE + "manifest.json?t=" + Date.now(), { cf: { cacheTtl: 0 } })).json();
  const dates = Array.isArray(man) ? man : (man.dates || man.manifest || []);
  const done = await getJSON(env, "vx:done", {});           // { date: count }
  let cum = 0, target = null;
  for (const d of dates) {                                    // newest first
    if (done[d] != null) { cum += done[d]; continue; }
    target = d; break;
  }
  // drop dates that fall outside the window (oldest first)
  const keep = {}; let c2 = 0; const drop = [];
  for (const d of dates) { if (done[d] == null) continue; if (c2 + done[d] <= VEC_MAX) { keep[d] = done[d]; c2 += done[d]; } else drop.push(d); }
  for (const d of Object.keys(done)) if (!dates.includes(d)) drop.push(d);
  if (drop.length) {
    const d = drop[0]; const ids = await getJSON(env, "vx:ids:" + d, []);
    for (let i = 0; i < ids.length; i += 500) await env.VEC.deleteByIds(ids.slice(i, i + 500));
    delete done[d]; await env.LIMITS.put("vx:done", JSON.stringify(done)); await env.LIMITS.delete("vx:ids:" + d);
    return { ok: true, action: "dropped", date: d, stored: c2 };
  }
  if (!target) return { ok: true, action: "up to date", stored: cum, dates: Object.keys(done).length };
  const src = await (await fetch(SITE + "digest-" + target + ".js?t=" + Date.now())).text();
  const at = src.indexOf("]=", src.indexOf("DIGEST_ARCHIVE["));
  const dg = JSON.parse(src.slice(at + 2).trim().replace(/;\s*$/, ""));
  const items = [], seen = {};
  for (const sec of dg.sections || []) for (const it of sec.items || []) {
    const h = fnv((it.url || it.link || "") + "|" + (it.title || it.k || "")); if (seen[h]) continue; seen[h] = 1;
    const txt = [it.title, it.eTitle, (it.kSum || "").slice(0, 300), (it.eSum || "").slice(0, 300), it.src].filter(Boolean).join(" \n ");
    items.push({ id: target + ":" + h, txt });
  }
  if (cum + items.length > VEC_MAX) {
    const idx = dates.filter((d) => done[d] != null), oldest = idx[idx.length - 1];
    if (!oldest || oldest > target) return { ok: true, action: "window full", stored: cum };
    const ids0 = await getJSON(env, "vx:ids:" + oldest, []);
    for (let i = 0; i < ids0.length; i += 500) await env.VEC.deleteByIds(ids0.slice(i, i + 500));
    delete done[oldest]; await env.LIMITS.put("vx:done", JSON.stringify(done)); await env.LIMITS.delete("vx:ids:" + oldest);
    return { ok: true, action: "made room", dropped: oldest, next: target };
  }
  const ids = [];
  for (let i = 0; i < items.length; i += 25) {
    const part = items.slice(i, i + 25);
    const e = await env.AI.run("@cf/baai/bge-m3", { text: part.map((x) => x.txt) });
    const vs = e.data || e.response || [];
    await env.VEC.upsert(part.map((x, j) => ({ id: x.id, values: vs[j] })).filter((x) => x.values));
    part.forEach((x) => ids.push(x.id));
  }
  done[target] = ids.length;
  await env.LIMITS.put("vx:ids:" + target, JSON.stringify(ids));
  await env.LIMITS.put("vx:done", JSON.stringify(done));
  return { ok: true, action: "indexed", date: target, items: ids.length, stored: cum + ids.length };
}

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(syncStep(env).then((r) => console.log("sync", JSON.stringify(r))).catch((e) => console.log("sync-error", String(e)))); },
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { headers: hdr(origin) });
    const path = new URL(req.url).pathname.replace(/\/+$/, "");
    if (req.method === "GET" && (path === "" || path === "/health")) return out({ ok: true, key: !!env.CLAUDE_API_KEY, v: 5, vec: !!env.VEC, ai: !!env.AI }, origin);
    if (req.method === "GET" && path === "/sync") return out(await syncStep(env), origin);
    if (req.method !== "POST") return out({ error: "POST only" }, origin, 405);
    if (!ORIGINS.includes(origin)) return out({ error: "origin" }, origin, 403);
    if (!env.CLAUDE_API_KEY) return out({ error: "no key" }, origin, 503);
    if (!ipOk(req)) return out({ error: "rate" }, origin, 429);
    let b = {}; try { b = await req.json(); } catch (e) {}
    const q = String(b.q || "").slice(0, 300).trim(), lang = b.lang === "EN" ? "EN" : "KR";
    if (!q) return out({ error: "empty" }, origin, 400);
    try {
      if (path === "/parse") {
        if (!(await count(env, "api", +(env.API_DAILY_LIMIT || 3000)))) return out({ error: "daily" }, origin, 429);
        const d = await claude(env, { max_tokens: 1200, system: PARSE_SYS.replace("{TODAY}", today()), messages: [{ role: "user", content: q }] });
        const raw = textOf(d), p = json(raw) || {};
        if (!p.concepts) console.log("parse-unreadable", d.stop_reason, raw.slice(0, 500));
        const concepts = (Array.isArray(p.concepts) ? p.concepts : []).slice(0, 4)
          .map((c) => (Array.isArray(c) ? c : [c]).map((t) => String(t).toLowerCase().trim()).filter((t) => t && t.length <= 40).slice(0, 12)).filter((c) => c.length);
        return out({ intent: p.intent || "news", concepts, sections: (p.sections || []).filter((s) => SECTIONS.split(" ").includes(s)),
          from: p.from || null, to: p.to || null,
          broad: (Array.isArray(p.broad) ? p.broad : []).map((t) => String(t).toLowerCase().trim()).filter((t) => t && t.length <= 40).slice(0, 20), rewrite: String(p.rewrite || "").slice(0, 120) }, origin);
      }
      if (path === "/rerank") {
        if (!(await count(env, "api", +(env.API_DAILY_LIMIT || 3000)))) return out({ error: "daily" }, origin, 429);
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 60).map((x) => ({ id: +x.id, t: String(x.t || "").slice(0, 320) }));
        if (!items.length) return out({ order: [] }, origin);
        const list = items.map((x) => x.id + ": " + x.t).join("\n"), hint = String(b.hint || "").slice(0, 300);
        const d = await claude(env, { max_tokens: 1400, system: RERANK_SYS + (lang === "EN" ? " Write the answer in English." : " Write the answer in Korean."), messages: [{ role: "user", content: "Question: " + q + (hint ? "\nSearch hints (likely category of what is asked): " + hint : "") + "\n\nItems:\n" + list }] });
        const p = json(textOf(d)) || {}, ids = new Set(items.map((x) => x.id));
        return out({ order: (p.order || []).map(Number).filter((i) => ids.has(i)), drop: (p.drop || []).map(Number).filter((i) => ids.has(i)), exact: (p.exact || []).map(Number).filter((i) => ids.has(i)), answer: String(p.answer || "").slice(0, 700) }, origin);
      }
      if (path === "/semantic") {
        if (!env.AI || !env.VEC) return out({ ids: [], error: "no vector index" }, origin);
        if (!(await count(env, "api", +(env.API_DAILY_LIMIT || 3000)))) return out({ error: "daily" }, origin, 429);
        const e = await env.AI.run("@cf/baai/bge-m3", { text: [q] });
        const v = (e.data || e.response || [])[0];
        if (!v) return out({ ids: [] }, origin);
        const r = await env.VEC.query(v, { topK: 100 });
        return out({ ids: (r.matches || []).map((m) => [String(m.id).split(":")[1], Math.round(m.score * 1000) / 1000]) }, origin);
      }
      if (path === "/web") {
        if (!(await count(env, "web", +(env.WEB_DAILY_LIMIT || 50)))) return out({ error: "daily" }, origin, 429);
        const d = await claude(env, { max_tokens: 1500, system: WEB_SYS[lang],
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2, allowed_domains: DOMAINS }],
          messages: [{ role: "user", content: q }] });
        let answer = "", sources = [], seen = {};
        for (const blk of d.content || []) {
          if (blk.type === "text") { answer += blk.text; for (const c of blk.citations || []) if (c.url && !seen[c.url]) { seen[c.url] = 1; sources.push({ title: c.title || c.url, url: c.url }); } }
          if (blk.type === "web_search_tool_result" && Array.isArray(blk.content)) for (const s of blk.content) if (s.url && !seen[s.url]) { seen[s.url] = 1; sources.push({ title: s.title || s.url, url: s.url }); }
        }
        return out({ answer: answer.trim(), sources: sources.slice(0, 25) }, origin);
      }
      return out({ error: "not found" }, origin, 404);
    } catch (e) {
      console.log("worker-error", String(e.message || e).slice(0, 300));
      return out({ error: String(e.message || e).slice(0, 200) }, origin, 502);
    }
  }
};
