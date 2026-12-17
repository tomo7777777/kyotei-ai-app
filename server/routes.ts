import path from "node:path";
import type { Express } from "express";
import type { Server } from "node:http";
import * as cheerio from "cheerio";
import fs from "node:fs";
import { storage } from "./storage";
import * as B from "./boatrace";
import { analyze, jstNowMin, toMin, type Analysis } from "./model";
import { oriTick, getAshi, getVenueAshi, ORI_V } from "./oriten";
import { manshuTick, manshuResp, putMorningP, getMorningP, setManPlanSource } from "./manshu";
import { chumanTick, chumanResp, setCmPlanSource } from "./chuman";
import { head2Tick, head2Resp, setPfSource, head2Retro, setPlanSource, isHead2Race, loadH2 } from "./head2";
setInterval(() => B.runBg(oriTick).catch(() => {}), 3 * 60_000);
setTimeout(() => B.runBg(oriTick).catch(() => {}), 20_000);


import { insertMyBetSchema, insertMyRaceSchema } from "@shared/schema";

// ---------- analysis cache ----------
const anaCache = new Map<string, { at: number; data: Analysis }>();
const anaInflight = new Map<string, Promise<Analysis>>();
// 終わったレースの分析はディスクにも保存（サーバー再起動後もすぐ開ける）
const ANA_DIR = path.resolve("data/anacache"); fs.mkdirSync(ANA_DIR, { recursive: true });
function anaDiskGet(key: string): Analysis | null { try { return JSON.parse(fs.readFileSync(path.join(ANA_DIR, `${key}.json`), "utf8")); } catch { return null; } }
function anaDiskPut(key: string, a: Analysis) { if (a.status === "finished" && a.result?.finished) { try { fs.writeFileSync(path.join(ANA_DIR, `${key}.json`), JSON.stringify(a)); } catch {} } }
async function getAnalysis(jcd: string, rno: number, hd: string, maxAgeMs = 60_000): Promise<Analysis> {
  const key = `${hd}-${jcd}-${rno}`;
  if (!anaCache.has(key) && maxAgeMs > 0) { const d = anaDiskGet(key); if (d) anaCache.set(key, { at: Date.now(), data: d }); }
  const c = anaCache.get(key);
  if (c && Date.now() - c.at < maxAgeMs) return c.data;
  // finished races never change: keep them as long as the server runs (unless a fresh reload is requested)
  if (c && maxAgeMs > 0 && c.data.status === "finished" && c.data.result?.finished) return c.data;
  const run = () => {
    let p = anaInflight.get(key);
    if (!p) {
      p = analyze(jcd, rno, hd).then((data) => { anaCache.set(key, { at: Date.now(), data }); anaDiskPut(key, data); return data; }).finally(() => anaInflight.delete(key));
      anaInflight.set(key, p);
    }
    return p;
  };
  // serve a cached copy instantly (up to 30 min old) and refresh in the background;
  // the race page re-polls every 60s, so the fresh version appears shortly after
  if (c && maxAgeMs > 0 && Date.now() - c.at < 30 * 60_000) { run().catch(() => {}); return c.data; }
  return run();
}

function hdOffset(days: number): string {
  const d = new Date(Date.now() + 9 * 3600_000 + days * 86400_000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

// ---------- venues with schedules ----------
async function venuesWithSchedule(hd: string) {
  const venues = await B.getVenues(hd);
  const withDl = await Promise.all(
    venues.map(async (v) => {
      const deadlines = await B.getDeadlines(v.jcd, hd).catch(() => [] as (string | null)[]);
      const now = jstNowMin(hd);
      const nextIdx = deadlines.findIndex((d) => d && (toMin(d) ?? 0) > now);
      return { ...v, deadlines, nextRace: nextIdx >= 0 ? nextIdx + 1 : null, finished: v.finished || (deadlines.length > 0 && nextIdx < 0) };
    }),
  );
  return withDl;
}

// ---------- AI picks background job ----------
type PickSummary = {
  hd: string; jcd: string; venue: string; rno: number; raceTitle: string; deadline: string | null;
  confidence: number; confidenceLabel: string;
  entries: { lane: number; name: string; cls: string; mark: string; winProb: number; tags: string[] }[];
  main: Analysis["main"]; value: Analysis["value"]; comment: string[];
  oddsAvailable: boolean; beforeAvailable: boolean; betTips?: Analysis["betTips"]; distortions?: Analysis["distortions"]; manshu?: Analysis["manshu"]; chuana?: Analysis["chuana"];
  hon?: { fav: number; favProb: number; qu: { combo: string; prob: number }[] } | null;
  exEv?: Analysis["exEv"];
  triEv?: Analysis["triEv"];
  himo?: Himo | null;
  h2c?: string[] | null;
  mp?: Record<string, number>;
};
// 今節好調の紐: 朝のAIで1号艇1着率80%以上のレースで、今節3走以上・平均着順2.5以内の選手（2〜6号艇）を2・3着に
type Himo = { lanes: { lane: number; n: number; avg: number }[]; picks: string[] };
const himoOf = (a: Analysis): Himo | null => {
  const e1 = a.entries.find((e) => e.lane === 1); if (!e1 || e1.winProb < 0.8) return null;
  const good = a.entries.filter((e) => e.lane >= 2).map((e) => { const r = (e.series || []).map((x) => parseInt(String(x.rank))).filter((x) => x >= 1 && x <= 6); return { lane: e.lane, n: r.length, avg: r.length ? r.reduce((p, q) => p + q, 0) / r.length : 9 }; }).filter((x) => x.n >= 3 && x.avg <= 2.5);
  if (good.length < 2 || good.length > 3) return null; // 好調4人以上は点数が多すぎるので対象外（最大6点）
  const picks: string[] = []; for (const b of good) for (const c of good) if (b.lane !== c.lane) picks.push(`1-${b.lane}-${c.lane}`);
  return { lanes: good.map((g) => ({ ...g, avg: Math.round(g.avg * 100) / 100 })), picks };
};
const honOf = (a: Analysis) => {
  const fav = [...a.entries].sort((x, y) => y.winProb - x.winProb)[0];
  const q = new Map<string, number>();
  for (const c of a.trifecta) { const d = c.combo.split("-").slice(0, 2).map(Number).sort(); const k = d.join("-"); q.set(k, (q.get(k) ?? 0) + c.prob); }
  const qu = Array.from(q.entries()).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([combo, prob]) => ({ combo, prob }));
  return fav ? { fav: fav.lane, favProb: fav.winProb, qu } : null;
};
// 頭2艇の中穴候補: 朝のAIで1号艇1着率が低いレースだけ、頭2艇（1号艇以外の1着率上位2艇）から始まる3連単をAIの確率順に16点
const h2cOf = (a: Analysis): string[] | null => {
  const e1 = a.entries.find((e) => e.lane === 1); if (!e1 || a.entries.length < 6 || e1.winProb > 0.25) return null;
  const heads = a.entries.filter((e) => e.lane !== 1).sort((x, y) => y.winProb - x.winProb).slice(0, 2).map((e) => e.lane);
  return a.trifecta.filter((c) => heads.includes(+c.combo[0])).sort((x, y) => (y.modelProb ?? y.prob) - (x.modelProb ?? x.prob)).slice(0, 16).map((c) => c.combo);
};
const summarize = (a: Analysis): PickSummary => ({
  hd: a.hd, jcd: a.jcd, venue: a.venue, rno: a.rno, raceTitle: a.raceTitle, deadline: a.deadline,
  confidence: a.confidence, confidenceLabel: a.confidenceLabel,
  entries: a.entries.map((e) => ({ lane: e.lane, name: e.name, cls: e.cls, mark: e.mark, winProb: e.winProb, tags: e.tags.slice(0, 3).map((t) => t.label) })),
  hon: honOf(a), exEv: a.exEv ?? [], triEv: a.triEv ?? [], himo: himoOf(a), h2c: h2cOf(a), mp: Object.fromEntries(a.trifecta.map((c) => [c.combo, Math.round((c.modelProb ?? c.prob) * 1e6) / 1e6])),
  main: a.main, value: a.value, comment: a.comment, betTips: a.betTips, distortions: a.distortions, manshu: a.manshu, chuana: a.chuana, oddsAvailable: a.oddsAvailable, beforeAvailable: a.beforeAvailable,
});

const jobState: Record<string, { running: boolean; done: number; total: number; updatedAt: string | null; ranked: PickSummary[]; error?: string }> = {};
const PICK_N = 5;
const S_TH = 0.947; // AI favourite win probability (morning), top 5% of races
const favP = (p: { entries: { winProb: number }[] }) => Math.max(0, ...p.entries.map((e) => e.winProb));

// ---------- morning plan (fixed for the whole day) ----------
type PlanItem = PickSummary & { tier: "S" | "other"; addedAt: string; late?: boolean; result?: B.Result | null; hit?: boolean; manshuHit?: boolean;
  manshuFinal?: Analysis["manshu"]; manshuFixedAt?: string; chuanaFinal?: Analysis["chuana"]; chuanaHit?: boolean; chuana5Hit?: boolean; chuanaMornHit?: boolean; manshuMornHit?: boolean; chuana5MornHit?: boolean; himoHit?: boolean };
type Plan = { hd: string; createdAt: string; items: PlanItem[] };
const PLAN_DIR = path.resolve("data/plans");
fs.mkdirSync(PLAN_DIR, { recursive: true });
const plans: Record<string, Plan> = {};
function loadPlan(hd: string): Plan | null {
  if (plans[hd]) return plans[hd];
  const f = path.join(PLAN_DIR, `${hd}.json`);
  if (fs.existsSync(f)) { try {
    const p: Plan = JSON.parse(fs.readFileSync(f, "utf8"));
    // tier always follows the morning (fixed) confidence and the current threshold
    for (const it of p.items) it.tier = favP(it) >= S_TH ? "S" : "other";
    plans[hd] = p; return p;
  } catch {} }
  return null;
}
// ---------- 2連単 期待値狙いの記録（締切前に最後に見えた買い目で成績を計算） ----------
const EX_DIR = path.resolve("data/exev"); fs.mkdirSync(EX_DIR, { recursive: true });
type ExRec = { jcd: string; rno: number; venue: string; deadline: string | null; combos: { combo: string; odds: number; ev: number; mixProb: number }[]; firstSeen: string; lastSeen: string; result?: { exacta: string | null; exactaPay: number | null } | null };
const exCache: Record<string, ExRec[]> = {};
function loadEx(hd: string): ExRec[] {
  if (exCache[hd]) return exCache[hd];
  const f = path.join(EX_DIR, `${hd}.json`);
  try { exCache[hd] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : []; } catch { exCache[hd] = []; }
  return exCache[hd];
}
function saveEx(hd: string, xs: ExRec[]) { exCache[hd] = xs; fs.writeFileSync(path.join(EX_DIR, `${hd}.json`), JSON.stringify(xs)); }
function updateEx(hd: string, ranked: PickSummary[]) {
  const xs = loadEx(hd); const now = new Date().toISOString(); const nowMin = jstNowMin(hd); let ch = false;
  for (const p of ranked) {
    const dl = toMin(p.deadline || "") ?? 0; if (dl <= nowMin) continue;
    const combos = (p.exEv ?? []).map((e) => ({ combo: e.combo, odds: e.odds, ev: e.ev, mixProb: e.mixProb }));
    const r = xs.find((x) => x.jcd === p.jcd && x.rno === p.rno);
    if (combos.length) { if (r) { r.combos = combos; r.lastSeen = now; } else xs.push({ jcd: p.jcd, rno: p.rno, venue: p.venue, deadline: p.deadline, combos, firstSeen: now, lastSeen: now }); ch = true; }
    else if (r && !r.result) { r.combos = []; r.lastSeen = now; ch = true; } // 直前で条件から外れたら買わない
  }
  if (ch) saveEx(hd, xs);
}
async function settleEx(hd: string) {
  const xs = loadEx(hd); const nowMin = jstNowMin(hd); let ch = false;
  for (const x of xs) {
    if (x.result || !x.combos.length || (toMin(x.deadline || "") ?? 9999) + 3 > nowMin) continue;
    const r = await B.getResult(x.jcd, x.rno, hd).catch(() => null);
    if (r?.finished) { x.result = { exacta: r.exacta, exactaPay: r.exactaPay }; ch = true; }
  }
  if (ch) saveEx(hd, xs);
}
function exStats(xs: ExRec[]) {
  let bets = 0, hits = 0, ret = 0, races = 0, hitRaces = 0;
  for (const x of xs) { if (!x.result || !x.combos.length) continue; races++; bets += x.combos.length; const h = x.combos.some((c) => c.combo === x.result!.exacta); if (h) { hits++; hitRaces++; ret += x.result.exactaPay ?? 0; } }
  return { races, bets, hits, inv: bets * 100, ret };
}
function exAll() {
  const fs_ = fs.readdirSync(EX_DIR).filter((f) => f.endsWith(".json")).sort();
  const days = fs_.map((f) => { const hd = f.slice(0, 8); return { hd, ...exStats(loadEx(hd)) }; }).filter((d) => d.races > 0);
  const t = days.reduce((a, d) => ({ races: a.races + d.races, bets: a.bets + d.bets, hits: a.hits + d.hits, inv: a.inv + d.inv, ret: a.ret + d.ret }), { races: 0, bets: 0, hits: 0, inv: 0, ret: 0 });
  return { days, total: t };
}
// ---------- 3連単 期待値狙い（中穴）の記録（result.exacta/exactaPay に3連単の着順と払戻を入れる）（締切前に最後に見えた買い目で成績を計算） ----------
const TRI_DIR = path.resolve("data/triev"); fs.mkdirSync(TRI_DIR, { recursive: true });
type TriRec = { jcd: string; rno: number; venue: string; deadline: string | null; combos: { combo: string; odds: number; ev: number; mixProb: number }[]; firstSeen: string; lastSeen: string; result?: { exacta: string | null; exactaPay: number | null } | null };
const triCache: Record<string, TriRec[]> = {};
function loadTri(hd: string): TriRec[] {
  if (triCache[hd]) return triCache[hd];
  const f = path.join(TRI_DIR, `${hd}.json`);
  try { triCache[hd] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : []; } catch { triCache[hd] = []; }
  return triCache[hd];
}
function saveTri(hd: string, xs: TriRec[]) { triCache[hd] = xs; fs.writeFileSync(path.join(TRI_DIR, `${hd}.json`), JSON.stringify(xs)); }
function updateTri(hd: string, ranked: PickSummary[]) {
  const xs = loadTri(hd); const now = new Date().toISOString(); const nowMin = jstNowMin(hd); let ch = false;
  for (const p of ranked) {
    const dl = toMin(p.deadline || "") ?? 0; if (dl <= nowMin) continue;
    const combos = (p.triEv ?? []).map((e) => ({ combo: e.combo, odds: e.odds, ev: e.ev, mixProb: e.mixProb }));
    const r = xs.find((x) => x.jcd === p.jcd && x.rno === p.rno);
    if (combos.length) { if (r) { r.combos = combos; r.lastSeen = now; } else xs.push({ jcd: p.jcd, rno: p.rno, venue: p.venue, deadline: p.deadline, combos, firstSeen: now, lastSeen: now }); ch = true; }
    else if (r && !r.result) { r.combos = []; r.lastSeen = now; ch = true; } // 直前で条件から外れたら買わない
  }
  if (ch) saveTri(hd, xs);
}
async function settleTri(hd: string) {
  const xs = loadTri(hd); const nowMin = jstNowMin(hd); let ch = false;
  for (const x of xs) {
    if (x.result || !x.combos.length || (toMin(x.deadline || "") ?? 9999) + 3 > nowMin) continue;
    const r = await B.getResult(x.jcd, x.rno, hd).catch(() => null);
    if (r?.finished) { x.result = { exacta: r.trifecta, exactaPay: r.trifectaPay }; ch = true; }
  }
  if (ch) saveTri(hd, xs);
}
function triStats(xs: TriRec[]) {
  let bets = 0, hits = 0, ret = 0, races = 0, hitRaces = 0;
  for (const x of xs) { if (!x.result || !x.combos.length) continue; races++; bets += x.combos.length; const h = x.combos.some((c) => c.combo === x.result!.exacta); if (h) { hits++; hitRaces++; ret += x.result.exactaPay ?? 0; } }
  return { races, bets, hits, inv: bets * 100, ret };
}
function triAll() {
  const fs_ = fs.readdirSync(TRI_DIR).filter((f) => f.endsWith(".json")).sort();
  const days = fs_.map((f) => { const hd = f.slice(0, 8); return { hd, ...triStats(loadTri(hd)) }; }).filter((d) => d.races > 0);
  const t = days.reduce((a, d) => ({ races: a.races + d.races, bets: a.bets + d.bets, hits: a.hits + d.hits, inv: a.inv + d.inv, ret: a.ret + d.ret }), { races: 0, bets: 0, hits: 0, inv: 0, ret: 0 });
  return { days, total: t };
}

// ---------- 展示タイム監視（桐生・戸田・江戸川・平和島・鳴門・福岡）: 3・4・5号艇が展示タイム1番ならお知らせ ----------
const TENJI_V: Record<string, string> = { "01": "桐生", "02": "戸田", "03": "江戸川", "04": "平和島", "14": "鳴門", "22": "福岡", "12": "住之江" };
const TENJI_DIR = path.resolve("data/tenji"); fs.mkdirSync(TENJI_DIR, { recursive: true });
type TenjiRec = { jcd: string; venue: string; rno: number; deadline: string | null; ex: (number | null)[] | null; st: (number | null)[] | null; course: number[] | null; best: number[]; center: boolean; at: string | null; tried?: boolean; pushed?: boolean; result?: { trifecta: string | null; trifectaPay: number | null; first: number | null } | null };
const tenjiCache: Record<string, TenjiRec[]> = {};
function loadTenji(hd: string): TenjiRec[] {
  if (tenjiCache[hd]) return tenjiCache[hd];
  const f = path.join(TENJI_DIR, `${hd}.json`);
  try { tenjiCache[hd] = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : []; } catch { tenjiCache[hd] = []; }
  return tenjiCache[hd];
}
function saveTenji(hd: string, xs: TenjiRec[]) { tenjiCache[hd] = xs; fs.writeFileSync(path.join(TENJI_DIR, `${hd}.json`), JSON.stringify(xs)); }
let tenjiUpdatedAt: string | null = null; let tenjiBusy = false;
// スマホ通知（無料の ntfy.sh）。チャンネル名は data/ntfy_topic.txt
const NTFY_TOPIC = (() => { try { return fs.readFileSync("data/ntfy_topic.txt", "utf8").trim(); } catch { return ""; } })();
const APP_URL = process.env.APP_URL || "https://www.perplexity.ai/computer/a/jing-ting-airaho-YInMlghkRPe8ipYp2GD3NQ";
async function pushTenji(x: TenjiRec) {
  if (!NTFY_TOPIC || !x.ex) return false;
  const lanes = x.best.filter((l) => l >= 3 && l <= 5);
  const times = x.ex.map((t, i) => `${i + 1}号艇 ${t ? t.toFixed(2) : "-"}${x.best.includes(i + 1) ? "（1番）" : ""}`).join("\n");
  // GitHub側が先に送っていれば送らない（ntfyの履歴で確認）
  try {
    const h = await fetch(`https://ntfy.sh/${NTFY_TOPIC}/json?poll=1&since=12h`, { signal: AbortSignal.timeout(15000) });
    const head = `${x.venue}${x.rno}R 展示1番`;
    if ((await h.text()).split("\n").filter(Boolean).some((l) => { try { return (JSON.parse(l).title || "").startsWith(head); } catch { return false; } })) return true;
  } catch {}
  try {
    const r = await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      topic: NTFY_TOPIC, priority: 4, tags: ["boat"], click: APP_URL,
      title: `${x.venue}${x.rno}R 展示1番は${lanes.join("・")}号艇（締切${x.deadline}）`,
      message: times,
    }) });
    return r.ok;
  } catch { return false; }
}
async function tenjiTick() {
  if (tenjiBusy) return; tenjiBusy = true;
  try {
    const hd = B.todayHd(); const now = jstNowMin(hd); const xs = loadTenji(hd); let ch = false;
    const venues = (await B.getVenues(hd).catch(() => [] as any[])).filter((v: any) => TENJI_V[v.jcd]);
    for (const v of venues) {
      const dls = await B.getDeadlines(v.jcd, hd).catch(() => [] as (string | null)[]);
      dls.forEach((d, i) => {
        if (!xs.find((x) => x.jcd === v.jcd && x.rno === i + 1)) { xs.push({ jcd: v.jcd, venue: TENJI_V[v.jcd], rno: i + 1, deadline: d, ex: null, st: null, course: null, best: [], center: false, at: null }); ch = true; }
      });
    }
    // 締切35分前〜締切の間で、展示タイムがまだ揃っていないレースを確認
    const due = xs.filter((x) => { const m = toMin(x.deadline || "") ?? -1; return (m - now <= 35 && m - now >= -1 && !(x.ex && x.ex.every((t) => t))) || (m - now < -1 && !x.ex && !x.tried); });
    due.forEach((x) => { if ((toMin(x.deadline || "") ?? 0) < now) x.tried = true; });
    await Promise.all(due.map(async (x) => {
      const b = await B.getBefore(x.jcd, x.rno, hd).catch(() => null);
      if (!b) return;
      const ex = [1, 2, 3, 4, 5, 6].map((l) => b.exTime[l] ?? null);
      if (!ex.some((t) => t)) return;
      x.ex = ex; x.st = [1, 2, 3, 4, 5, 6].map((l) => b.exST[l] ?? null); x.course = [1, 2, 3, 4, 5, 6].map((l) => b.exCourse[l] ?? l);
      const vals = ex.filter((t): t is number => !!t); const mn = Math.min(...vals);
      x.best = vals.length >= 5 ? ex.map((t, i) => (t === mn ? i + 1 : 0)).filter(Boolean) : [];
      x.center = x.best.some((l) => l >= 3 && l <= 5); x.at = new Date().toISOString(); ch = true;
      if (x.center && !x.pushed && (toMin(x.deadline || "") ?? 0) > jstNowMin(hd) && x.ex.every((t) => t)) x.pushed = await pushTenji(x);
    }));
    // 結果（センター1番のレースだけ）
    for (const x of xs) {
      if (!x.center || x.result || (toMin(x.deadline || "") ?? 9999) + 3 > now) continue;
      const r = await B.getResult(x.jcd, x.rno, hd).catch(() => null);
      if (r?.finished) { x.result = { trifecta: r.trifecta, trifectaPay: r.trifectaPay, first: r.trifecta ? Number(r.trifecta.split("-")[0]) : null }; ch = true; }
    }
    if (ch) saveTenji(hd, xs);
    tenjiUpdatedAt = new Date().toISOString();
  } catch (e: any) { console.log("tenji error", e?.message); } finally { tenjiBusy = false; }
}
setInterval(() => B.runBg(tenjiTick).catch(() => {}), 60_000);
// 頭2艇: 朝の予想（固定）の1着率を使う
setPfSource((hd, jcd, rno) => { const it = loadPlan(hd)?.items.find((x) => x.jcd === jcd && x.rno === rno); if (!it) return null; return { pf: [1, 2, 3, 4, 5, 6].map((l) => it.entries.find((e) => e.lane === l)?.winProb ?? null), names: [1, 2, 3, 4, 5, 6].map((l) => it.entries.find((e) => e.lane === l)?.name ?? "") }; });
setPlanSource((hd) => { const p = loadPlan(hd); if (!p) return null; return p.items.map((it) => ({ jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, addedAt: it.addedAt, h2c: it.h2c ?? null, entries: it.entries.map((e) => ({ lane: e.lane, name: e.name, winProb: e.winProb })) })); });
setManPlanSource((hd) => { const p = loadPlan(hd); if (!p) return null; return p.items.map((it) => ({ jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, addedAt: it.addedAt })); });
setInterval(() => B.runBg(head2Tick).catch(() => {}), 2 * 60_000);
setInterval(() => B.runBg(manshuTick).catch(() => {}), 2 * 60_000);
setCmPlanSource((hd) => { const p = loadPlan(hd); if (!p) return null; return p.items.map((it) => ({ jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline })); });
setInterval(() => B.runBg(chumanTick).catch(() => {}), 60_000);
setTimeout(() => B.runBg(tenjiTick).catch(() => {}), 5_000);
function tenjiAll() {
  const out: { races: number; win: number; wins: Record<string, number> } = { races: 0, win: 0, wins: {} };
  for (const f of fs.readdirSync(TENJI_DIR).filter((f) => f.endsWith(".json"))) for (const x of loadTenji(f.slice(0, 8))) {
    if (!x.center || !x.result?.first) continue; out.races++;
    if (x.best.includes(x.result.first)) out.win++;
    const k = String(x.result.first); out.wins[k] = (out.wins[k] ?? 0) + 1;
  }
  return out;
}

// ---------- 先読み: 今日の終わったレースと、夕方以降は翌日のレースを裏で分析しておく ----------
let warmBusy = false;
async function warmTick() {
  if (warmBusy) return; warmBusy = true;
  try {
    const hd = B.todayHd(); const now = jstNowMin(hd);
    const targets: { hd: string; jcd: string; rno: number }[] = [];
    const vs = await venuesWithSchedule(hd).catch(() => [] as any[]);
    for (const v of vs) (v.deadlines as (string | null)[]).forEach((d, i) => {
      const m = d ? toMin(d) : null; const key = `${hd}-${v.jcd}-${i + 1}`;
      if (m !== null && now >= m + 3) { const c = anaCache.get(key); if (!(c && c.data.status === "finished") && !fs.existsSync(path.join(ANA_DIR, `${key}.json`))) targets.push({ hd, jcd: v.jcd, rno: i + 1 }); }
    });
    if (now >= 18 * 60) {
      const t = hdOffset(1);
      const tv = await B.getVenues(t).catch(() => [] as any[]);
      for (const v of tv) for (let r = 1; r <= 12; r++) { const c = anaCache.get(`${t}-${v.jcd}-${r}`); if (!c || Date.now() - c.at > 3 * 3600_000) targets.push({ hd: t, jcd: v.jcd, rno: r }); }
    }
    let i = 0;
    await Promise.all(Array.from({ length: 6 }, async () => { while (i < targets.length) { const x = targets[i++]; await getAnalysis(x.jcd, x.rno, x.hd, 3 * 3600_000).catch(() => {}); } }));
  } catch (e: any) { console.log("warm error", e?.message); } finally { warmBusy = false; }
}
setInterval(() => B.runBg(warmTick).catch(() => {}), 10 * 60_000);
setTimeout(() => B.runBg(warmTick).catch(() => {}), 60_000);

// ---------- お気に入り選手（メモ付き） ----------
const FAV_FILE = path.resolve("data/favorites.json");
type Fav = { toban: string; name: string; cls: string; branch: string; memo: string; addedAt: string; updatedAt: string };
let favs: Fav[] = (() => { try { return JSON.parse(fs.readFileSync(FAV_FILE, "utf8")); } catch { return []; } })();
const saveFavs = () => fs.writeFileSync(FAV_FILE, JSON.stringify(favs, null, 1));
function favAppearances() {
  const set = new Set(favs.map((f) => f.toban)); const out: Record<string, { hd: string; jcd: string; venue: string; rno: number; deadline: string | null; lane: number; status: string; place: number | null }[]> = {};
  const days = new Set([B.todayHd(), hdOffset(1)]);
  for (const [key, c] of Array.from(anaCache.entries())) {
    const hd = key.slice(0, 8); if (!days.has(hd)) continue; const a = c.data;
    for (const e of a.entries) if (set.has(e.toban)) (out[e.toban] ??= []).push({ hd, jcd: a.jcd, venue: a.venue, rno: a.rno, deadline: a.deadline, lane: e.lane, status: a.status, place: a.result?.finished && a.result.order?.length ? (a.result.order.indexOf(e.lane) + 1 || null) : null });
  }
  for (const k in out) out[k].sort((x, y) => (x.hd + (x.deadline ?? "")).localeCompare(y.hd + (y.deadline ?? "")));
  return out;
}

// ---------- 販売用「本日の鉄板」: 本命Sで自信度90以上、推奨5点のうち朝の確率20%以上の3連単だけ ----------
const TEPPAN_CONF = 90, TEPPAN_PROB = 0.2;
function teppanOf(it: PlanItem) {
  if (it.tier !== "S" || it.confidence < TEPPAN_CONF) return null;
  const pk = it.main.slice(0, 5).filter((m) => m.prob >= TEPPAN_PROB);
  if (!pk.length) return null;
  const r = it.result?.finished ? it.result : null;
  return { jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, raceTitle: it.raceTitle, confidence: it.confidence, addedAt: it.addedAt,
    picks: pk.map((m) => ({ combo: m.combo, prob: Math.round(m.prob * 1000) / 1000 })),
    result: r ? { trifecta: r.trifecta, trifectaPay: r.trifectaPay } : null, hit: r ? !!r.trifecta && pk.some((m) => m.combo === r.trifecta) : null };
}
// ---------- 的中重視: 本命Sで自信度90以上のレースを、朝のAIの確率順に10点（鉄板の条件とは別に記録） ----------
// 過去（6〜10月・約2万レース）の検証で的中率71〜78%、11/11〜11/22の実戦で63%。保存は18点、使うのは上位10点（上位3点が本線、残りが抑え。各目の朝の確率も返す）
export const HIT_N = 10;
const HIT_DIR = path.resolve("data/hit18"); fs.mkdirSync(HIT_DIR, { recursive: true });
const hitCache: Record<string, Record<string, string[]>> = {};
const loadHit = (hd: string) => (hitCache[hd] ??= (() => { try { return JSON.parse(fs.readFileSync(path.join(HIT_DIR, `${hd}.json`), "utf8")); } catch { return {}; } })());
function hitPicks(hd: string, it: PlanItem): string[] | null {
  if (it.tier !== "S" || it.confidence < 90) return null;
  const d = loadHit(hd); const k = `${it.jcd}-${it.rno}`;
  if (d[k]) return d[k].slice(0, HIT_N);
  const mp = getMorningP(hd, it.jcd, it.rno); if (!mp || Object.keys(mp).length < 60) return null;
  d[k] = Object.keys(mp).sort((a, b) => mp[b] - mp[a]).slice(0, 18);
  fs.writeFileSync(path.join(HIT_DIR, `${hd}.json`), JSON.stringify(d));
  return d[k].slice(0, HIT_N);
}
function hitOf(hd: string, it: PlanItem) {
  const pk = hitPicks(hd, it); if (!pk) return null;
  const r = it.result?.finished ? it.result : null;
  const mp = getMorningP(hd, it.jcd, it.rno);
  return { jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, raceTitle: it.raceTitle, confidence: it.confidence, addedAt: it.addedAt, picks: pk, probs: pk.map((c) => (mp ? Math.round((mp[c] ?? 0) * 1000) / 1000 : null)),
    result: r ? { trifecta: r.trifecta, trifectaPay: r.trifectaPay } : null, hit: r ? !!r.trifecta && pk.includes(r.trifecta) : null };
}
// ---------- 無料予想: 全レースのうち、朝のAIで3連単上位8点の確率の合計が高い3レース（一度決めたら変えない） ----------
// 11/11〜12/14の朝の予想で数えると的中率73%・回収率86%（10点2レースは76%・80%）
export const FREE_N = 8, FREE_RACES = 3;
const FREE_DIR = path.resolve("data/free"); fs.mkdirSync(FREE_DIR, { recursive: true });
type FreeSel = { jcd: string; rno: number; picks: string[]; cov: number };
const freeCache: Record<string, FreeSel[]> = {};
function freeSel(hd: string, items: PlanItem[]): FreeSel[] | null {
  if (freeCache[hd]) return freeCache[hd];
  const f = path.join(FREE_DIR, `${hd}.json`);
  try { return (freeCache[hd] = JSON.parse(fs.readFileSync(f, "utf8"))); } catch { /* not yet */ }
  if (!items.length) return null;
  const t0 = items.map((it) => it.addedAt).sort()[0];
  const c: FreeSel[] = [];
  for (const it of items.filter((x) => x.addedAt === t0)) {
    const mp = getMorningP(hd, it.jcd, it.rno); if (!mp || Object.keys(mp).length < 60) continue;
    const pk = Object.keys(mp).sort((a, b) => mp[b] - mp[a]).slice(0, FREE_N);
    c.push({ jcd: it.jcd, rno: it.rno, picks: pk, cov: Math.round(pk.reduce((a, k) => a + mp[k], 0) * 1000) / 1000 });
  }
  if (c.length < 20) return null; // 朝の予想がそろってから決める
  const out = c.sort((a, b) => b.cov - a.cov).slice(0, FREE_RACES);
  fs.writeFileSync(f, JSON.stringify(out));
  return (freeCache[hd] = out);
}
function freeRaces(hd: string, items: PlanItem[]) {
  const sel = freeSel(hd, items) ?? [];
  return sel.map((s) => {
    const it = items.find((x) => x.jcd === s.jcd && x.rno === s.rno); if (!it) return null;
    const r = it.result?.finished ? it.result : null; const mp = getMorningP(hd, it.jcd, it.rno);
    return { jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, raceTitle: it.raceTitle, confidence: it.confidence, addedAt: it.addedAt, cov: s.cov, picks: s.picks,
      probs: s.picks.map((c) => (mp ? Math.round((mp[c] ?? 0) * 1000) / 1000 : null)),
      result: r ? { trifecta: r.trifecta, trifectaPay: r.trifectaPay } : null, hit: r ? !!r.trifecta && s.picks.includes(r.trifecta) : null };
  }).filter((x): x is NonNullable<typeof x> => !!x).sort((a, b) => (a.deadline ?? "").localeCompare(b.deadline ?? ""));
}
function free() {
  const today = B.todayHd(); const rec = records().free;
  const tp = loadPlan(today);
  const files = fs.readdirSync(PLAN_DIR).filter((f) => /^\d{8}\.json$/.test(f)).map((f) => f.slice(0, 8)).filter((hd) => hd < today).sort().reverse();
  const yp = files[0] ? loadPlan(files[0]) : null;
  const hits: any[] = [];
  for (const hd of files) { const p = loadPlan(hd); if (!p) continue; for (const x of freeRaces(hd, p.items).reverse()) if (x.hit) hits.push({ hd, ...x }); if (hits.length >= 10) break; }
  return { hd: today, n: FREE_N, createdAt: tp?.createdAt ?? null, races: tp ? freeRaces(today, tp.items) : [], yesterday: yp && files[0] ? { hd: files[0], races: freeRaces(files[0], yp.items) } : null, recentHits: hits.slice(0, 10), record: rec };
}
// ---------- SG・G1: SG・G1開催の全レースを、朝のAIの3連単上位8点で（朝に確定・変えない） ----------
// 11/11〜12/14のSG・G1 372レースで数えると的中率46%・回収率79%
export const SGG_N = 8;
const GRADE_DIR = path.resolve("data/grade"); fs.mkdirSync(GRADE_DIR, { recursive: true });
type GradeMap = Record<string, { grade: string; title: string; day: string }>;
const gradeCache: Record<string, GradeMap> = {};
function gradeOf(hd: string): GradeMap | null {
  if (gradeCache[hd]) return gradeCache[hd];
  try { return (gradeCache[hd] = JSON.parse(fs.readFileSync(path.join(GRADE_DIR, `${hd}.json`), "utf8"))); } catch { return null; }
}
async function warmGrade(hd: string) {
  if (gradeOf(hd)) return;
  try {
    const v = await B.getVenues(hd); if (!v.length) return;
    const g: GradeMap = Object.fromEntries(v.map((x) => [x.jcd, { grade: x.grade, title: x.title, day: x.day }]));
    fs.writeFileSync(path.join(GRADE_DIR, `${hd}.json`), JSON.stringify(g)); gradeCache[hd] = g;
  } catch { /* 取れなければ次回 */ }
}
const isSgg = (g?: { grade: string }) => !!g && /^(SG|G1)/.test(g.grade);
function sggPicks(hd: string, it: PlanItem): { picks: string[]; probs: number[] } | null {
  const mp = getMorningP(hd, it.jcd, it.rno);
  if (mp && Object.keys(mp).length >= 60) { const pk = Object.keys(mp).sort((a, b) => mp[b] - mp[a]).slice(0, SGG_N); return { picks: pk, probs: pk.map((c) => Math.round(mp[c] * 1000) / 1000) }; }
  return null;
}
// 厳選: その日のSG・G1全レースのうち、8点で当たるAIの見込み（確率の合計）が高い3レース
export const SGG_PICK = 3;
function sggCov(hd: string, it: PlanItem): number | null { const mp = getMorningP(hd, it.jcd, it.rno); if (!mp || Object.keys(mp).length < 60) return null; return Object.values(mp).sort((a, b) => b - a).slice(0, SGG_N).reduce((a, b) => a + b, 0); }
function sggPickKeys(hd: string, items: PlanItem[]): Set<string> {
  const g = gradeOf(hd); if (!g) return new Set();
  const c = items.filter((it) => isSgg(g[it.jcd])).map((it) => ({ k: `${it.jcd}-${it.rno}`, v: sggCov(hd, it) })).filter((x) => x.v != null) as { k: string; v: number }[];
  return new Set(c.sort((a, b) => b.v - a.v).slice(0, SGG_PICK).map((x) => x.k));
}
async function sgg() {
  const today = B.todayHd();
  const files = fs.readdirSync(PLAN_DIR).filter((f) => /^\d{8}\.json$/.test(f)).map((f) => f.slice(0, 8)).sort();
  for (const hd of files) await warmGrade(hd);
  await warmGrade(today);
  const g = gradeOf(today) ?? {}; const tp = loadPlan(today);
  const pickSet = sggPickKeys(today, tp?.items ?? []); const rec = records();
  const venues: any[] = [];
  for (const [jcd, info] of Object.entries(g)) {
    if (!isSgg(info)) continue;
    const items = (tp?.items ?? []).filter((x) => x.jcd === jcd).sort((a, b) => a.rno - b.rno);
    const races = items.map((it) => {
      const sp = sggPicks(today, it); const r = it.result?.finished ? it.result : null;
      return { jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, raceTitle: it.raceTitle, confidence: it.confidence, addedAt: it.addedAt,
        entries: it.entries.map((e) => ({ lane: e.lane, name: e.name, cls: e.cls, mark: e.mark })), comment: it.comment?.[0] ?? "",
        pick: pickSet.has(`${jcd}-${it.rno}`), cov: (() => { const c = sggCov(today, it); return c == null ? null : Math.round(c * 1000) / 1000; })(),
        picks: sp?.picks ?? [], probs: sp?.probs ?? [], result: r ? { trifecta: r.trifecta, trifectaPay: r.trifectaPay } : null, hit: r && sp ? !!r.trifecta && sp.picks.includes(r.trifecta) : null };
    }).filter((x) => x.picks.length);
    venues.push({ jcd, venue: items[0]?.venue ?? jcd, grade: info.grade, title: info.title, day: info.day, races });
  }
  return { hd: today, n: SGG_N, createdAt: tp?.createdAt ?? null, venues, record: rec.sgg, pickRecord: rec.sggPick };
}
// ---------- 今日の1レース: AIの理由を3行で（朝のAIの材料だけで自動で作る。専門用語はやさしい言葉に言い換える） ----------
const plainTag = (t: string): string | null => {
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^イン逃げ(\d+)%/))) return `1コースからの1着率が${m[1]}%`;
  if ((m = t.match(/^ST速い ([\d.]+)/))) return `スタートが速い（平均${m[1]}秒）`;
  if (/^ST遅め/.test(t)) return "スタートが遅い";
  if (t === "ST安定") return "スタートが安定している";
  if (t === "ST不安定") return "スタートにばらつきがある";
  if (t === "攻め型（センター）") return "3・4コースから攻めて勝つことがある";
  if (t === "外枠でも絡む") return "外の枠からでも3着以内によく来る";
  if (t === "ヒモ向き") return "2・3着によく来る";
  if (t === "当地巧者") return "この場が得意";
  if (t === "当地苦手") return "この場を苦手にしている";
  if ((m = t.match(/^モーター強 (\d+)%/))) return `モーターが良い（2着以内率${m[1]}%）`;
  if (/^モーター弱/.test(t)) return "モーターが弱い";
  if (t === "展示1位") return "展示タイムが一番";
  if (t === "展示最下位") return "展示タイムが一番遅い";
  if (t === "今節好調") return "今節の調子が良い";
  if (t === "今節不調") return "今節の調子が悪い";
  if (/^差し巧者/.test(t)) return "2コースから差して勝つのがうまい";
  if (t === "前付け傾向" || t === "内寄り進入派") return "内のコースを取りにくることがある";
  if (/^F\d持ち/.test(t)) return "フライングを持っていてスタートを慎重に行きそう";
  return null;
};
const GOOD_TAG = /^(イン逃げ|ST速い|ST安定|攻め型|外枠でも絡む|当地巧者|モーター強|展示1位|今節好調|差し巧者)/;
const BAD_TAG = /^(ST遅め|ST不安定|当地苦手|モーター弱|展示最下位|今節不調|F\d持ち)/;
const pct = (p: number) => (p < 0.01 ? "1%未満" : `${Math.round(p * 100)}%`);
const shortName = (n: string) => n.replace(/\s+/g, "");
function reasonsOf(it: PlanItem): string[] {
  const es = it.entries; if (!es?.length) return [];
  const fav = [...es].sort((a, b) => b.winProb - a.winProb)[0];
  const others = es.filter((e) => e.lane !== fav.lane);
  const out: string[] = [];
  // 1行目: 頭（1着）の理由
  const cm = (it.comment?.[0] ?? "").match(/(\d)コース（当地1着率(\d+)%）/);
  const favGood = fav.tags.filter((t) => GOOD_TAG.test(t) && !/^(イン逃げ|攻め型|外枠でも絡む|差し巧者)/.test(t)).map(plainTag).filter((x): x is string => !!x);
  const l1 = [`1着は${fav.lane}号艇 ${shortName(fav.name)}（${fav.cls}）`];
  if (cm) l1.push(`${it.venue}の${cm[1]}コースは1着率${cm[2]}%`);
  if (favGood.length) l1.push(favGood.slice(0, 2).join("、"));
  out.push(`${l1.join("。")}。AIの1着確率は${pct(fav.winProb)}。`);
  // 2行目: 相手（2・3着）
  const picks = it.main.slice(0, 5).filter((m) => m.prob >= TEPPAN_PROB).map((m) => m.combo.split("-").map(Number));
  const sec = Array.from(new Set(picks.map((c) => c[1]))), thd = Array.from(new Set(picks.map((c) => c[2])));
  const s1 = es.find((e) => e.lane === sec[0]);
  const fits = (e: { lane: number }, t: string) => !/^(イン逃げ|イン弱め)/.test(t) && (!/^攻め型/.test(t) || (e.lane >= 3 && e.lane <= 4)) && (!/^差し巧者/.test(t) || e.lane === 2) && (!/^外枠でも絡む/.test(t) || e.lane >= 4);
  const qu = it.hon?.qu?.find((q) => q.combo === [fav.lane, sec[0]].sort((a, b) => a - b).join("-"));
  if (s1) {
    const sTag = s1.tags.filter((t) => fits(s1, t)).map(plainTag).filter((x): x is string => !!x && !/苦手|弱い|悪い|遅|ばらつき|最も遅|一番遅/.test(x))[0];
    const l2 = [`2着の本線は${s1.lane}号艇 ${shortName(s1.name)}（${s1.cls}）${sTag ? `で、${sTag}` : ""}`];
    if (qu) l2.push(`この2艇で1・2着になる確率は${pct(qu.prob)}`);
    const mates = Array.from(new Set([...sec, ...thd])).filter((l) => l !== fav.lane);
    if (sec.length > 1) l2.push(`2・3着は${mates.join("・")}号艇で、着順の入れ替わりも押さえる`);
    else if (thd.length) l2.push(`3着は${thd.join("・")}号艇まで押さえる`);
    out.push(`${l2.join("。")}。`);
  }
  // 3行目: 不安材料
  const favBad = fav.tags.filter((t) => BAD_TAG.test(t)).map(plainTag).filter((x): x is string => !!x);
  const DT = /^(攻め型|ST速い|展示1位|モーター強|今節好調|差し巧者)/;
  const danger = others.filter((e) => e.lane !== s1?.lane && e.tags.some((t) => DT.test(t) && fits(e, t))).sort((a, b) => b.winProb - a.winProb)[0];
  const maxO = Math.max(...others.map((e) => e.winProb));
  if (favBad.length) out.push(`不安材料は${fav.lane}号艇で、${favBad[0]}。それでも、ほかの艇の1着確率は一番高くて${pct(maxO)}。`);
  else if (danger) { const dt = danger.tags.filter((t) => DT.test(t) && fits(danger, t)).map(plainTag).filter((x): x is string => !!x)[0]; out.push(`気をつけたいのは${danger.lane}号艇 ${shortName(danger.name)}で、${dt}。ただしAIの1着確率は${pct(danger.winProb)}にとどまる。`); }
  else out.push(`ほかの5艇は1着確率がどれも${pct(maxO)}以下で、1号艇を脅かす艇は見当たらない。`.replace("1号艇", `${fav.lane}号艇`));
  return out.slice(0, 3);
}
// ---------- 今日の1レース: 本命の対象のうち、最初に決まった予想の中で自信度が一番高い1レース（一度決めたら変えない） ----------
function best1Of(hd: string, items: PlanItem[], before?: (it: PlanItem) => boolean): PlanItem | null {
  const c = items.filter((it) => teppanOf(it) && (!before || before(it)));
  if (!c.length) return null;
  const t0 = c.map((it) => it.addedAt).sort()[0];
  const topP = (it: PlanItem) => Math.max(...it.main.slice(0, 5).map((m) => m.prob));
  return c.filter((it) => it.addedAt === t0).sort((a, b) => b.confidence - a.confidence || topP(b) - topP(a) || (a.deadline ?? "").localeCompare(b.deadline ?? ""))[0];
}
function teppan() {
  const today = B.todayHd(); const allRec = records(); const rec = allRec.honS90;
  const day = (hd: string) => { const p = loadPlan(hd); return p ? p.items.map(teppanOf).filter((x): x is NonNullable<ReturnType<typeof teppanOf>> => !!x).sort((a, b) => (a.deadline ?? "").localeCompare(b.deadline ?? "")) : []; };
  const files = fs.readdirSync(PLAN_DIR).filter((f) => /^\d{8}\.json$/.test(f)).map((f) => f.slice(0, 8)).filter((hd) => hd < today).sort().reverse();
  const hits: ({ hd: string } & NonNullable<ReturnType<typeof teppanOf>>)[] = [];
  for (const hd of files) { for (const x of day(hd).reverse()) if (x.hit) hits.push({ hd, ...x }); if (hits.length >= 10) break; }
  const tp = loadPlan(today);
  const bt = tp ? best1Of(today, tp.items, (it) => { const a = new Date(new Date(it.addedAt).getTime() + 9 * 3600_000); const ah = a.toISOString().slice(0, 10).replace(/-/g, ""); const dl = it.deadline ? toMin(it.deadline) : null; return ah < today || (ah === today && dl !== null && a.getUTCHours() * 60 + a.getUTCMinutes() < dl); }) : null;
  const btr = bt ? teppanOf(bt) : null;
  const best = { race: btr && bt ? { ...btr, reasons: reasonsOf(bt) } : null, record: allRec.best1 };
  const kata = { n: HIT_N, races: tp ? tp.items.map((it) => hitOf(today, it)).filter((x): x is NonNullable<ReturnType<typeof hitOf>> => !!x).sort((a, b) => (a.deadline ?? "").localeCompare(b.deadline ?? "")) : [], record: allRec.hit18 };
  return { hd: today, createdAt: tp?.createdAt ?? null, races: day(today), yesterday: files[0] ? { hd: files[0], races: day(files[0]) } : null, recentHits: hits.slice(0, 10), record: rec, best, kata };
}

// ---------- 記録開始からの成績（本命S・好調の紐） ----------
type RecDay = { hd: string; n: number; hit: number; inv: number; ret: number };
type RecOut = { from: string | null; days: RecDay[]; total: { n: number; hit: number; inv: number; ret: number }; pending: number };
let recFillBusy = false;
function records() {
  const files = fs.readdirSync(PLAN_DIR).filter((f) => /^\d{8}\.json$/.test(f)).map((f) => f.slice(0, 8)).sort();
  const today = B.todayHd();
  const mk = (): RecOut => ({ from: null, days: [], total: { n: 0, hit: 0, inv: 0, ret: 0 }, pending: 0 });
  const out = { honS: mk(), himo: mk(), honS90: mk(), honS90all: mk(), hit18: mk(), best1: mk(), free: mk(), sgg: mk(), sggPick: mk() };
  const missing: { hd: string; it: PlanItem }[] = [];
  for (const hd of files) {
    const p = loadPlan(hd); if (!p) continue;
    // 締切前に決まっていた予想だけを数える
    const before = (it: PlanItem) => { const a = new Date(new Date(it.addedAt).getTime() + 9 * 3600_000); const ah = a.toISOString().slice(0, 10).replace(/-/g, ""); const dl = it.deadline ? toMin(it.deadline) : null; return ah < hd || (ah === hd && dl !== null && a.getUTCHours() * 60 + a.getUTCMinutes() < dl); };
    const add = (o: RecOut, it: PlanItem, picks: string[]) => {
      if (!before(it)) return;
      const r = it.result;
      if (!r?.finished) { if (hd < today || (it.deadline && jstNowMin(hd) > (toMin(it.deadline) ?? 0) + 15)) { o.pending++; missing.push({ hd, it }); } return; }
      let d = o.days.find((x) => x.hd === hd); if (!d) { d = { hd, n: 0, hit: 0, inv: 0, ret: 0 }; o.days.push(d); o.from ??= hd; }
      const h = !!r.trifecta && picks.includes(r.trifecta);
      d.n++; d.inv += picks.length * 100; if (h) { d.hit++; d.ret += r.trifectaPay ?? 0; }
    };
    const sgPick = sggPickKeys(hd, p.items);
    for (const it of p.items) {
      if (it.tier === "S") add(out.honS, it, it.main.slice(0, 5).map((m) => m.combo));
      if (it.himo && it.himo.picks.length <= 6) add(out.himo, it, it.himo.picks);
      // 本命Sで自信度90以上のレースの、推奨5点のうち確率20%以上の目だけ
      if (it.tier === "S" && it.confidence >= 90) add(out.honS90all, it, it.main.slice(0, 5).map((m) => m.combo));
      if (it.tier === "S" && it.confidence >= 90) { const pk = it.main.slice(0, 5).filter((m) => m.prob >= 0.2).map((m) => m.combo); if (pk.length) add(out.honS90, it, pk); }
      { const hp = hitPicks(hd, it); if (hp) add(out.hit18, it, hp); }
      if (isSgg(gradeOf(hd)?.[it.jcd])) { const sp = sggPicks(hd, it); if (sp) { add(out.sgg, it, sp.picks); if (sgPick.has(`${it.jcd}-${it.rno}`)) add(out.sggPick, it, sp.picks); } }
    }
    { const b = best1Of(hd, p.items, before); if (b) add(out.best1, b, b.main.slice(0, 5).filter((m) => m.prob >= 0.2).map((m) => m.combo)); }
    for (const fs_ of freeSel(hd, p.items) ?? []) { const it = p.items.find((x) => x.jcd === fs_.jcd && x.rno === fs_.rno); if (it) add(out.free, it, fs_.picks); }
  }
  for (const o of [out.honS, out.himo, out.honS90, out.honS90all, out.hit18, out.best1, out.free, out.sgg, out.sggPick]) for (const d of o.days) { o.total.n += d.n; o.total.hit += d.hit; o.total.inv += d.inv; o.total.ret += d.ret; }
  // 結果が入っていない過去のレースは裏で取りに行く
  if (missing.length && !recFillBusy) {
    recFillBusy = true;
    B.runBg(async () => {
      const touched = new Set<string>();
      for (const m of missing.slice(0, 60)) { const r = await B.getResult(m.it.jcd, m.it.rno, m.hd).catch(() => null); if (r?.finished) { m.it.result = r; touched.add(m.hd); } }
      for (const hd of Array.from(touched)) { const p = loadPlan(hd); if (p) savePlan(p); }
    }).catch(() => {}).finally(() => { recFillBusy = false; });
  }
  return out;
}
function savePlan(p: Plan) { plans[p.hd] = p; fs.writeFileSync(path.join(PLAN_DIR, `${p.hd}.json`), JSON.stringify(p)); }
function updatePlan(hd: string, ranked: PickSummary[]) {
  const now = new Date().toISOString();
  let plan = loadPlan(hd); let changed = false;
  if (!plan && ranked.length === 0) return;
  // 朝の予想は5時以降に作る（前のアプリと同じ時刻。深夜0時台だと前日の結果が成績に入りきらない可能性がある）
  if (!plan && hd === B.todayHd() && jstNowMin(hd) < 5 * 60) return;
  if (!plan) { plan = { hd, createdAt: now, items: [] }; changed = true; }
  const have = new Set(plan.items.map((i) => `${i.jcd}-${i.rno}`));
  for (const p of ranked) {
    if (have.has(`${p.jcd}-${p.rno}`)) continue;
    if (p.mp) putMorningP(hd, p.jcd, p.rno, p.mp);
    const { mp: _mp, ...p0 } = p;
    plan.items.push({ ...p0, tier: favP(p) >= S_TH ? "S" : "other", addedAt: now, late: plan.items.length > 0 });
    changed = true;
  }
  if (changed) savePlan(plan);
}
async function settlePlan(hd: string) {
  const plan = loadPlan(hd); if (!plan) return;
  const nowMin = jstNowMin(hd); let changed = false;
  const due = plan.items.filter((i) => (!i.result?.finished || i.result.winPay === undefined) && (toMin(i.deadline || "") ?? 9999) + 3 <= nowMin);
  const batch = due.slice(0, 40); if (due.length) console.log("settle due", due.length);
  for (let k = 0; k < batch.length; k += 6) await Promise.all(batch.slice(k, k + 6).map(async (i) => {
    const r = await B.getResult(i.jcd, i.rno, hd).catch(() => null);
    if (r?.finished) { i.result = r; i.hit = !!(r.trifecta && i.main.slice(0, 5).some((m) => m.combo === r.trifecta)); i.manshuHit = !!(r.trifecta && i.manshuFinal?.picks.some((m) => m.combo === r.trifecta)); i.chuanaHit = !!(r.trifecta && i.chuanaFinal?.picks.some((m) => m.combo === r.trifecta)); i.chuana5Hit = !!(r.trifecta && i.chuanaFinal?.alt5?.picks.some((m) => m.combo === r.trifecta)); i.chuanaMornHit = !!(r.trifecta && i.chuana?.picks.some((m) => m.combo === r.trifecta)); i.manshuMornHit = !!(r.trifecta && i.manshu?.picks.some((m) => m.combo === r.trifecta)); i.chuana5MornHit = !!(r.trifecta && i.chuana?.alt5?.picks.some((m) => m.combo === r.trifecta)); i.himoHit = !!(r.trifecta && i.himo?.picks.includes(r.trifecta)); changed = true; }
  }));
  if (changed) savePlan(plan);
}
export function getPlanItem(hd: string, jcd: string, rno: number) {
  const p = loadPlan(hd); const it = p?.items.find((i) => i.jcd === jcd && i.rno === rno);
  return it ? { createdAt: it.addedAt, tier: it.tier, confidence: it.confidence, main: it.main.slice(0, 5), entries: it.entries, manshu: it.manshu ?? null, manshuFixed: true, chuana: it.chuana ?? null, hon: it.hon ?? null } : null;
}
function getPreDeadline(hd: string, jcd: string, rno: number) {
  const f = path.join(LOG_DIR, `${hd}.jsonl`); if (!fs.existsSync(f)) return null;
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line) continue;
    try { const d = JSON.parse(line); if (d.jcd === jcd && d.rno === rno && (d.stage ?? 5) === 5) {
      const top = Object.entries(d.finalP as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([combo, prob]) => ({ combo, prob, odds: d.odds3?.[combo] ?? null }));
      return { at: d.at, main: top, confidence: d.confidence };
    } } catch {}
  }
  return null;
}

function runPickJob(hd: string) { return B.runBg(() => runPickJobInner(hd)); }
async function runPickJobInner(hd: string) {
  const st = (jobState[hd] = jobState[hd] || { running: false, done: 0, total: 0, updatedAt: null, ranked: [] });
  if (st.running) return;
  st.running = true;
  try {
    const venues = await venuesWithSchedule(hd);
    const now = jstNowMin(hd);
    const targets: { jcd: string; rno: number }[] = [];
    for (const v of venues) {
      if (v.finished) continue;
      v.deadlines.forEach((d, i) => {
        const m = d ? toMin(d) : null;
        if (m !== null && m > now + 1) targets.push({ jcd: v.jcd, rno: i + 1 });
      });
    }
    st.total = targets.length;
    st.done = 0;
    const results: Analysis[] = [];
    let idx = 0;
    const worker = async () => {
      while (idx < targets.length) {
        const t = targets[idx++];
        try {
          results.push(await getAnalysis(t.jcd, t.rno, hd, 4 * 60_000));
        } catch {}
        st.done++;
      }
    };
    await Promise.all(Array.from({ length: 16 }, () => worker())); // boatrace.jp is slow per page (~10s) but fine in parallel
    const ranked = results
      .filter((a) => a.status === "upcoming")
      .sort((a, b) => (b.oddsAvailable ? 1 : 0) - (a.oddsAvailable ? 1 : 0) || b.confidence - a.confidence)
      .map(summarize);
    st.ranked = ranked;
    st.updatedAt = new Date().toISOString();
    updatePlan(hd, ranked);
    for (const p of ranked) delete p.mp; // 朝の確率は data/mp に保存済み。画面用データには載せない
    try { updateEx(hd, ranked); } catch {}
    try { updateTri(hd, ranked); } catch {}
    // persist current top picks; drop upcoming picks that fell out of the top list
    const top = ranked.slice(0, PICK_N);
    for (const p of top) storage.upsertPick({ hd, jcd: p.jcd, rno: p.rno, confidence: p.confidence, payload: JSON.stringify(p), deadline: p.deadline || "" });
    const nowMin = jstNowMin(hd);
    for (const p of storage.listPicks(hd)) {
      const m = toMin(p.deadline) ?? 0;
      if (m > nowMin + 1 && !top.find((t) => t.jcd === p.jcd && t.rno === p.rno)) storage.deletePick(p.id);
    }
    st.error = undefined;
  } catch (e: any) {
    st.error = String(e?.message || e);
  } finally {
    st.running = false;
  }
}

// ---------- pre-deadline odds logger (for honest ROI validation at purchase time) ----------
const LOG_DIR = path.resolve("data/oddslog");
fs.mkdirSync(LOG_DIR, { recursive: true });
const logged = new Set<string>();
for (const f of fs.readdirSync(LOG_DIR)) for (const line of fs.readFileSync(path.join(LOG_DIR, f), "utf8").split("\n")) {
  if (!line) continue; try { const d = JSON.parse(line); logged.add(`${d.hd}-${d.jcd}-${d.rno}-${d.stage ?? 5}`); } catch {}
}
let logRunning = false;
async function logTick() {
  if (logRunning) return; logRunning = true;
  try {
    const hd = B.todayHd(); const now = jstNowMin(hd);
    const venues = await venuesWithSchedule(hd);
    const due: { jcd: string; rno: number; deadline: string; stage: number }[] = [];
    const STAGES = [10, 5, 2];
    for (const v of venues) v.deadlines.forEach((d, i) => {
      const m = d ? toMin(d) : null;
      if (m === null) return;
      const left = m - now;
      STAGES.forEach((st, k) => {
        const lower = STAGES[k + 1] ?? 0;
        if (left <= st && left > lower && !logged.has(`${hd}-${v.jcd}-${i + 1}-${st}`)) due.push({ jcd: v.jcd, rno: i + 1, deadline: d!, stage: st });
      });
    });
    // 万舟狙い: fix the 10 points ~10 minutes before the deadline (exhibition + odds known)
    const plan = loadPlan(hd);
    if (plan) {
      const fix = plan.items.filter((i) => !i.manshuFixedAt && i.deadline && (toMin(i.deadline) ?? 0) - now <= 10 && (toMin(i.deadline) ?? 0) - now > 0);
      let changed = false;
      await Promise.all(fix.map(async (i) => {
        try {
          const a = await getAnalysis(i.jcd, i.rno, hd, 0);
          if (a.status !== "upcoming") return;
          i.manshuFinal = a.manshu ? { ...a.manshu, fixedAt: new Date().toISOString() } : null;
          i.chuanaFinal = a.chuana ? { ...a.chuana, fixedAt: new Date().toISOString() } : null;
          i.manshuFixedAt = new Date().toISOString(); changed = true;
        } catch {}
      }));
      if (changed) savePlan(plan);
    }
    await Promise.all(due.map(async (t) => {
      try {
        const [a, tan, ex, qu, before] = await Promise.all([
          getAnalysis(t.jcd, t.rno, hd, 0), B.getOddsTan(t.jcd, t.rno, hd), B.getOdds2t(t.jcd, t.rno, hd), B.getOdds2f(t.jcd, t.rno, hd), B.getBefore(t.jcd, t.rno, hd).catch(() => null),
        ]);
        if (!Object.keys(tan).length) return;
        const r5 = (x: number) => Math.round(x * 1e6) / 1e6;
        const modelP: Record<string, number> = {}; const finalP: Record<string, number> = {}; const odds3: Record<string, number> = {};
        for (const c of a.trifecta) { modelP[c.combo] = r5(c.modelProb); finalP[c.combo] = r5(c.prob); if (c.odds) odds3[c.combo] = c.odds; }
        const rec = { hd, jcd: t.jcd, rno: t.rno, deadline: t.deadline, stage: t.stage, at: new Date().toISOString(), modelKind: a.modelKind, confidence: a.confidence, tan, ex, qu, odds3, modelP, finalP, extra: before?.extra ?? null, betTips: a.betTips };
        fs.appendFileSync(path.join(LOG_DIR, `${hd}.jsonl`), JSON.stringify(rec) + "\n");
        logged.add(`${hd}-${t.jcd}-${t.rno}-${t.stage}`);
      } catch {}
    }));
  } catch {} finally { logRunning = false; }
}
setInterval(() => B.runBg(logTick), 60_000);

// ---------- 締切直前と確定後のオッズ記録（検証用。予想・成績には使わない） ----------
// stage 1 = 締切90秒前〜30秒前、stage 0 = 締切30秒前〜締切、stage -1 = 締切10〜40分後（確定オッズ）
const LATE_DIR = path.resolve("data/oddslate");
fs.mkdirSync(LATE_DIR, { recursive: true });
const lateLogged = new Set<string>();
for (const f of fs.readdirSync(LATE_DIR)) for (const line of fs.readFileSync(path.join(LATE_DIR, f), "utf8").split("\n")) {
  if (!line) continue; try { const d = JSON.parse(line); lateLogged.add(`${d.hd}-${d.jcd}-${d.rno}-${d.stage}`); } catch {}
}
let lateRunning = false;
async function lateTick() {
  if (lateRunning) return; lateRunning = true;
  try {
    const hd = B.todayHd(); const nowSec = jstNowMin(hd) * 60 + new Date().getUTCSeconds();
    const venues = await venuesWithSchedule(hd);
    const due: { jcd: string; rno: number; deadline: string; stage: number; left: number }[] = [];
    for (const v of venues) v.deadlines.forEach((d, i) => {
      const m = d ? toMin(d) : null; if (m === null) return;
      const left = m * 60 - nowSec; const rno = i + 1;
      const st = left <= 90 && left > 30 ? 1 : left <= 30 && left > 0 ? 0 : left <= -600 && left > -2400 ? -1 : null;
      if (st !== null && !lateLogged.has(`${hd}-${v.jcd}-${rno}-${st}`)) due.push({ jcd: v.jcd, rno, deadline: d!, stage: st, left });
    });
    await Promise.all(due.map(async (t) => {
      try {
        const ttl = t.stage >= 0 ? 3_000 : 60_000;
        const [odds3, tan] = await Promise.all([B.getOdds3t(t.jcd, t.rno, hd, ttl), B.getOddsTan(t.jcd, t.rno, hd, ttl).catch(() => ({}))]);
        if (Object.keys(odds3).length < 60) return;
        const rec = { hd, jcd: t.jcd, rno: t.rno, deadline: t.deadline, stage: t.stage, secLeft: t.left, at: new Date().toISOString(), odds3, tan };
        fs.appendFileSync(path.join(LATE_DIR, `${hd}.jsonl`), JSON.stringify(rec) + "\n");
        lateLogged.add(`${hd}-${t.jcd}-${t.rno}-${t.stage}`);
      } catch {}
    }));
  } catch {} finally { lateRunning = false; }
}
setInterval(() => B.runBg(lateTick), 15_000);
export function oddsLogStats() {
  const files = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith(".jsonl")).sort();
  const seen = new Set<string>();
  for (const f of files) for (const l of fs.readFileSync(path.join(LOG_DIR, f), "utf8").split("\n")) { if (!l) continue; try { const d = JSON.parse(l); seen.add(`${d.hd}-${d.jcd}-${d.rno}`); } catch {} }
  const races = seen.size;
  return { days: files.map((f) => f.slice(0, 8)), races };
}

setTimeout(() => runPickJob(B.todayHd()), 2000);
setInterval(() => B.runBg(() => settlePlan(B.todayHd())).catch((e) => console.log("settle error", e?.message)), 3 * 60_000);
setInterval(() => B.runBg(() => settleEx(B.todayHd())).catch(() => {}), 3 * 60_000);
setInterval(() => B.runBg(() => settleTri(B.todayHd())).catch(() => {}), 3 * 60_000);
setTimeout(() => settlePlan(B.todayHd()).catch((e) => console.log("settle error", e?.message)), 15_000);
setInterval(() => runPickJob(B.todayHd()), 5 * 60_000);

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  app.get("/api/meta", (_req, res) => {
    res.json({ today: hdOffset(0), tomorrow: hdOffset(1), nowMin: jstNowMin(hdOffset(0)) });
  });

  app.get("/api/venues", async (req, res) => {
    const hd = String(req.query.hd || B.todayHd());
    try {
      res.json(await venuesWithSchedule(hd));
    } catch (e: any) {
      res.status(502).json({ message: "レース場情報の取得に失敗しました: " + e.message });
    }
  });

  app.get("/api/ashi/venues", (req, res) => {
    const hd = String(req.query.hd || B.todayHd());
    res.json(Object.keys(ORI_V).map((j) => { const v = getVenueAshi(j, hd); return { jcd: j, venue: ORI_V[j], from: v.from, to: v.to, days: v.days, racers: v.rows.length }; }));
  });
  app.get("/api/ashi/venue", (req, res) => {
    const jcd = String(req.query.jcd || ""); if (!ORI_V[jcd]) return res.status(400).json({ message: "対象外の場です" });
    res.json(getVenueAshi(jcd, String(req.query.hd || B.todayHd())));
  });
  app.get("/api/ashi", async (req, res) => {
    const hd = String(req.query.hd || B.todayHd()); const jcd = String(req.query.jcd || ""); const rno = parseInt(String(req.query.rno || "0"));
    if (!/^\d{2}$/.test(jcd) || !(rno >= 1 && rno <= 12)) return res.status(400).json({ message: "パラメータが不正です" });
    try {
      const c = anaCache.get(`${hd}-${jcd}-${rno}`)?.data;
      const entries = c ? c.entries.map((e) => ({ lane: e.lane, toban: e.toban })) : (await B.getCard(jcd, rno, hd)).entries.map((e) => ({ lane: e.lane, toban: e.toban }));
      const h2 = isHead2Race(hd, jcd, rno); const vn = h2 ? loadH2(hd).find((x) => x.jcd === jcd && x.rno === rno)?.venue ?? null : null;
      res.json(await getAshi(jcd, hd, rno, entries, h2, vn));
    } catch (e: any) { res.status(500).json({ message: e?.message || "取得に失敗しました" }); }
  });
  app.get("/api/race", async (req, res) => {
    const hd = String(req.query.hd || B.todayHd());
    const jcd = String(req.query.jcd || "");
    const rno = parseInt(String(req.query.rno || "0"));
    if (!/^\d{2}$/.test(jcd) || !(rno >= 1 && rno <= 12)) return res.status(400).json({ message: "パラメータが不正です" });
    try {
      const a = await getAnalysis(jcd, rno, hd, req.query.fresh ? 0 : 60_000);
      res.json({ ...a, plan: getPlanItem(hd, jcd, rno), pre: a.status !== "upcoming" ? getPreDeadline(hd, jcd, rno) : null });
    } catch (e: any) {
      res.status(502).json({ message: "レース情報の取得に失敗しました: " + e.message });
    }
  });

  app.get("/api/racer/:toban", async (req, res) => {
    const toban = req.params.toban;
    if (!/^\d{4}$/.test(toban)) return res.status(400).json({ message: "登録番号は4桁です" });
    try {
      const [course, prof] = await Promise.all([
        B.getRacerCourse(toban),
        B.fetchHtml(`https://www.boatrace.jp/owpc/pc/data/racersearch/profile?toban=${toban}`, 12 * 3600_000),
      ]);
      const $ = cheerio.load(prof);
      const dl: Record<string, string> = {};
      $("dl dt").each((_, dt) => { dl[$(dt).text().trim()] = $(dt).next("dd").text().replace(/\s+/g, " ").trim(); });
      const name = $(".racer1_bodyName").text().replace(/\s+/g, " ").trim();
      if (!name) return res.status(404).json({ message: "選手が見つかりません" });
      res.json({ toban, name, kana: $(".racer1_bodyKana").text().trim(), profile: dl, course });
    } catch (e: any) {
      res.status(502).json({ message: "選手情報の取得に失敗しました: " + e.message });
    }
  });

  app.get("/api/manshu", (req, res) => { try { res.json(manshuResp(String(req.query.hd || B.todayHd()))); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/head2", (req, res) => { try { B.runBg(() => head2Retro(String(req.query.hd || B.todayHd()))).catch(() => {}); res.json(head2Resp(String(req.query.hd || B.todayHd()))); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/sgg", async (_req, res) => { try { res.json(await sgg()); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/chuman", (_req, res) => { try { res.json(chumanResp()); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/free", (_req, res) => { try { res.json(free()); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/teppan", (_req, res) => { try { res.json(teppan()); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/records", (_req, res) => { try { res.json(records()); } catch (e: any) { res.status(500).json({ message: e?.message }); } });
  app.get("/api/picks", async (req, res) => {
    const hd = String(req.query.hd || B.todayHd());
    const st = jobState[hd];
    if (!st || (!st.running && (!st.updatedAt || Date.now() - Date.parse(st.updatedAt) > 5 * 60_000))) runPickJob(hd);
    const s = jobState[hd];
    const nowMin = jstNowMin(hd);
    const history: any[] = [];
    const plan = loadPlan(hd);
    res.json({
      plan: plan ? { createdAt: plan.createdAt, items: plan.items.map(({ entries, ...rest }) => {
        const live = (s?.ranked || []).find((r) => r.jcd === rest.jcd && r.rno === rest.rno);
        const fav = entries.slice().sort((a, b) => b.winProb - a.winProb)[0];
        const lfav = live ? live.entries.slice().sort((a, b) => b.winProb - a.winProb)[0] : null;
        return { ...rest, entries: entries.slice().sort((a, b) => b.winProb - a.winProb).slice(0, 2),
          live: live ? { confidence: live.confidence, favLane: lfav?.lane ?? null, favName: lfav?.name ?? "", favChanged: !!(lfav && fav && lfav.lane !== fav.lane) } : null };
      }) } : null,
      status: { running: s?.running ?? true, done: s?.done ?? 0, total: s?.total ?? 0, updatedAt: s?.updatedAt ?? null, error: s?.error },
      picks: (s?.ranked || []).filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin).slice(0, PICK_N),
      others: (s?.ranked || []).filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin).slice(PICK_N, PICK_N + 10),
      distorted: (s?.ranked || [])
        .filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin && (p.distortions?.length ?? 0) > 0)
        .sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0))
        .slice(0, 15),
      targets: (s?.ranked || [])
        .filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin && p.betTips?.some((t) => t.highlight))
        .sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0))
        .slice(0, 12),
      exev: (() => {
        const xs = loadEx(hd);
        const up = (s?.ranked || []).filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin && (p.exEv?.length ?? 0) > 0)
          .sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0))
          .map((p) => ({ hd: p.hd, jcd: p.jcd, rno: p.rno, venue: p.venue, deadline: p.deadline, entries: p.entries.slice().sort((a, b) => b.winProb - a.winProb).slice(0, 2), exEv: p.exEv }));
        const done = xs.filter((x) => (toMin(x.deadline || "") ?? 0) <= nowMin && x.combos.length).sort((a, b) => (toMin(b.deadline || "") ?? 0) - (toMin(a.deadline || "") ?? 0));
        return { upcoming: up, done, today: exStats(xs), all: exAll(), updatedAt: s?.updatedAt ?? null };
      })(),
      triev: (() => {
        const xs = loadTri(hd);
        const up = (s?.ranked || []).filter((p) => (toMin(p.deadline || "") ?? 0) > nowMin && (p.triEv?.length ?? 0) > 0)
          .sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0))
          .map((p) => ({ hd: p.hd, jcd: p.jcd, rno: p.rno, venue: p.venue, deadline: p.deadline, entries: p.entries.slice().sort((a, b) => b.winProb - a.winProb).slice(0, 2), exEv: p.triEv! }));
        const done = xs.filter((x) => (toMin(x.deadline || "") ?? 0) <= nowMin && x.combos.length).sort((a, b) => (toMin(b.deadline || "") ?? 0) - (toMin(a.deadline || "") ?? 0));
        return { upcoming: up, done, today: triStats(xs), all: triAll(), updatedAt: s?.updatedAt ?? null };
      })(),
      history,
    });
  });

  app.get("/api/favorites", (_req, res) => { res.json({ favorites: favs, appearances: favAppearances() }); });
  app.put("/api/favorites/:toban", (req, res) => {
    const t = String(req.params.toban); if (!/^\d{4}$/.test(t)) return res.status(400).json({ message: "登録番号が不正です" });
    const b = req.body || {}; const now = new Date().toISOString(); const f = favs.find((x) => x.toban === t);
    if (f) { f.name = b.name || f.name; f.cls = b.cls || f.cls; f.branch = b.branch || f.branch; f.updatedAt = now; }
    else favs.unshift({ toban: t, name: String(b.name || ""), cls: String(b.cls || ""), branch: String(b.branch || ""), memo: "", addedAt: now, updatedAt: now });
    saveFavs(); res.json({ ok: true });
  });
  app.patch("/api/favorites/:toban", (req, res) => {
    const f = favs.find((x) => x.toban === String(req.params.toban)); if (!f) return res.status(404).json({ message: "お気に入りにありません" });
    f.memo = String(req.body?.memo ?? "").slice(0, 2000); f.updatedAt = new Date().toISOString(); saveFavs(); res.json({ ok: true });
  });
  app.delete("/api/favorites/:toban", (req, res) => { favs = favs.filter((x) => x.toban !== String(req.params.toban)); saveFavs(); res.json({ ok: true }); });

  app.get("/api/tenji", (_req, res) => {
    const hd = B.todayHd(); const xs = loadTenji(hd);
    res.json({ hd, venues: TENJI_V, races: [...xs].sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0)), updatedAt: tenjiUpdatedAt, all: tenjiAll(), ntfyTopic: NTFY_TOPIC || null });
  });

  app.get("/api/backtest", (_req, res) => {
    try {
      const rep = JSON.parse(fs.readFileSync("backtest/report.json", "utf8"));
      let live = null; try { live = JSON.parse(fs.readFileSync("backtest/live_eval.json", "utf8")); } catch {}
      let evChoice = null; try { evChoice = JSON.parse(fs.readFileSync("backtest/ev_choice.json", "utf8")); } catch {}
      let manshu = null; try { manshu = JSON.parse(fs.readFileSync("backtest/manshu_summary.json", "utf8")); } catch {}
      res.json({ ...rep, liveLog: oddsLogStats(), live, evChoice, manshu });
    } catch {
      res.status(404).json({ message: "検証データはまだありません" });
    }
  });

  app.post("/api/picks/refresh", (req, res) => {
    const hd = String(req.body?.hd || B.todayHd());
    runPickJob(hd);
    res.json({ ok: true });
  });

  // ---------- My races ----------
  app.get("/api/myraces", async (_req, res) => {
    const races = storage.listMyRaces().sort((a, b) => (a.hd + a.jcd + String(a.rno).padStart(2, "0")).localeCompare(b.hd + b.jcd + String(b.rno).padStart(2, "0")));
    const out = await Promise.all(
      races.map(async (r) => {
        const bets = storage.listBets(r.id);
        try {
          const a = await getAnalysis(r.jcd, r.rno, r.hd, 90_000);
          const evBets = bets.map((b) => {
            const list = b.type === "2t" ? a.exacta : a.trifecta;
            const c = list.find((x) => x.combo === b.combo);
            const hit = a.result?.finished ? (b.type === "2t" ? a.result.exacta === b.combo : a.result.trifecta === b.combo) : null;
            const pay = hit ? ((b.type === "2t" ? a.result!.exactaPay : a.result!.trifectaPay) ?? 0) * (b.amount / 100) : 0;
            return { ...b, prob: c?.prob ?? null, odds: c?.odds ?? null, ev: c?.ev ?? null, hit, pay };
          });
          const stake = evBets.reduce((s, b) => s + b.amount, 0);
          const expReturn = evBets.reduce((s, b) => s + (b.ev ?? 0) * b.amount, 0);
          return {
            ...r, venue: a.venue, raceTitle: a.raceTitle, deadline: a.deadline, status: a.status,
            confidence: a.confidence, confidenceLabel: a.confidenceLabel, oddsAvailable: a.oddsAvailable,
            bestEv: a.trifecta.filter((t) => t.prob >= 0.01 && t.ev !== null).sort((x, y) => (y.ev ?? 0) - (x.ev ?? 0)).slice(0, 5),
            main: a.main, result: a.result, bets: evBets, stake, expReturn,
            entries: a.entries.map((e) => ({ lane: e.lane, name: e.name, mark: e.mark, winProb: e.winProb })),
          };
        } catch (e: any) {
          return { ...r, venue: B.VENUES[r.jcd], error: e.message, bets };
        }
      }),
    );
    res.json(out);
  });

  app.post("/api/myraces", (req, res) => {
    const parsed = insertMyRaceSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "入力が不正です" });
    res.json(storage.addMyRace(parsed.data));
  });
  app.delete("/api/myraces/:id", (req, res) => {
    storage.deleteMyRace(parseInt(req.params.id));
    res.json({ ok: true });
  });
  app.post("/api/bets", (req, res) => {
    const parsed = insertMyBetSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "入力が不正です" });
    const b = parsed.data;
    const ok = b.type === "3t" ? /^[1-6]-[1-6]-[1-6]$/.test(b.combo) && new Set(b.combo.split("-")).size === 3 : /^[1-6]-[1-6]$/.test(b.combo) && new Set(b.combo.split("-")).size === 2;
    if (!ok) return res.status(400).json({ message: "買い目の形式が不正です（例: 1-2-3）" });
    res.json(storage.addBet(b));
  });
  app.delete("/api/bets/:id", (req, res) => {
    storage.deleteBet(parseInt(req.params.id));
    res.json({ ok: true });
  });

  return httpServer;
}
