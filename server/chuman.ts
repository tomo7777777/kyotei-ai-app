// 中穴15点＋万舟5点（記録だけ・公開ページには出さない）
// 対象: 朝のAIで1号艇の1着確率が60〜70%のレース。頭は朝のAIの1着確率上位2艇。
// 締切5分前ごろのオッズで、10倍以上の目を朝のAIの確率順に 頭ごと5点＋抑え5点（計15点）、
// さらに100倍以上の目を5点（頭は同じ2艇）。15点の確率合計が基準以上のレースだけ、1日3レースまで（判定した順）。
// 過去（7/6〜12/16）の同じ決め方での検証: 330R・回収92%（最大配当除く89%）・的中58%。7/6〜9/30で基準を決め、10/1〜11/10は76%、11/11〜12/16は72%。
import fs from "node:fs";
import path from "node:path";
import * as B from "./boatrace";
import { jstNowMin, toMin } from "./model";
import { getMorningP } from "./manshu";

export const CM_TH = 0.5595; // 7/6〜9/30で1日約2レースになる基準
export const CM_MAX = 3;
const DIR = path.resolve("data/chuman"); fs.mkdirSync(DIR, { recursive: true });

export type CmRec = {
  jcd: string; venue: string; rno: number; deadline: string | null; at: string;
  sel: boolean; w1: number; cov: number; heads: number[];
  buy: { combo: string; odds: number; p: number; kind: "chu" | "man" }[];
  result?: { trifecta: string | null; trifectaPay: number | null } | null;
};
const cache: Record<string, CmRec[]> = {};
const load = (hd: string): CmRec[] => (cache[hd] ??= (() => { try { return JSON.parse(fs.readFileSync(path.join(DIR, `${hd}.json`), "utf8")); } catch { return []; } })());
const save = (hd: string) => fs.writeFileSync(path.join(DIR, `${hd}.json`), JSON.stringify(cache[hd] ?? []));

type PlanRef = { jcd: string; venue: string; rno: number; deadline: string | null };
let planOf: (hd: string) => PlanRef[] | null = () => null;
export function setCmPlanSource(f: typeof planOf) { planOf = f; }

export function cmPick(mp: Record<string, number>, o: Record<string, number>) {
  const win = [1, 2, 3, 4, 5, 6].map((b) => Object.keys(mp).filter((c) => c[0] === String(b)).reduce((a, c) => a + mp[c], 0));
  const heads = [1, 2, 3, 4, 5, 6].sort((a, b) => win[b - 1] - win[a - 1]).slice(0, 2);
  const srt = Object.keys(mp).sort((a, b) => mp[b] - mp[a]);
  const ok = (c: string, lo: number) => (o[c] ?? 0) >= lo;
  const chu: string[] = [];
  for (const h of heads) chu.push(...srt.filter((c) => c[0] === String(h) && ok(c, 10)).slice(0, 5));
  chu.push(...srt.filter((c) => heads.includes(+c[0]) && ok(c, 10) && !chu.includes(c)).slice(0, 5));
  const man = srt.filter((c) => heads.includes(+c[0]) && ok(c, 100) && !chu.includes(c)).slice(0, 5);
  return { w1: win[0], heads, chu, man, cov: chu.reduce((a, c) => a + mp[c], 0) };
}

let busy = false;
export async function chumanTick() {
  if (busy) return; busy = true;
  try {
    const hd = B.todayHd(); const now = jstNowMin(hd); const xs = load(hd); let ch = false;
    const items = [...(planOf(hd) ?? [])].sort((a, b) => (toMin(a.deadline || "") ?? 0) - (toMin(b.deadline || "") ?? 0));
    for (const it of items) {
      const m = toMin(it.deadline || ""); if (m === null || m - now > 5 || m - now < 1) continue;
      if (xs.find((x) => x.jcd === it.jcd && x.rno === it.rno)) continue;
      const mp = getMorningP(hd, it.jcd, it.rno); if (!mp || Object.keys(mp).length < 60) continue;
      const w1 = Object.keys(mp).filter((c) => c[0] === "1").reduce((a, c) => a + mp[c], 0);
      if (w1 < 0.6 || w1 >= 0.7) continue;
      const o = await B.getOdds3t(it.jcd, it.rno, hd).catch(() => ({} as Record<string, number>)); if (Object.keys(o).length < 100) continue;
      const pk = cmPick(mp, o);
      const sel = pk.chu.length > 0 && pk.cov >= CM_TH && xs.filter((x) => x.sel).length < CM_MAX;
      const r5 = (x: number) => Math.round(x * 1e5) / 1e5;
      const buy = sel ? [...pk.chu.map((c) => ({ combo: c, odds: o[c], p: r5(mp[c]), kind: "chu" as const })), ...pk.man.map((c) => ({ combo: c, odds: o[c], p: r5(mp[c]), kind: "man" as const }))] : [];
      xs.push({ jcd: it.jcd, venue: it.venue, rno: it.rno, deadline: it.deadline, at: new Date().toISOString(), sel, w1: Math.round(w1 * 1e4) / 1e4, cov: Math.round(pk.cov * 1e4) / 1e4, heads: pk.heads, buy }); ch = true;
    }
    for (const x of xs) {
      if (!x.sel || x.result?.trifecta || (toMin(x.deadline || "") ?? 9999) + 3 > now) continue;
      const r = await B.getResult(x.jcd, x.rno, hd).catch(() => null);
      if (r?.finished) { x.result = { trifecta: r.trifecta, trifectaPay: r.trifectaPay }; ch = true; }
    }
    if (ch) save(hd);
  } catch (e: any) { console.log("chuman error", e?.message); } finally { busy = false; }
}

// 結果が入っていない過去の日も取りに行く
let fillBusy = false;
async function fillPast() {
  if (fillBusy) return; fillBusy = true;
  try {
    const today = B.todayHd();
    for (const f of fs.readdirSync(DIR).filter((f) => /^\d{8}\.json$/.test(f))) {
      const hd = f.slice(0, 8); if (hd >= today) continue; let ch = false;
      for (const x of load(hd)) { if (!x.sel || x.result?.trifecta) continue; const r = await B.getResult(x.jcd, x.rno, hd).catch(() => null); if (r?.finished) { x.result = { trifecta: r.trifecta, trifectaPay: r.trifectaPay }; ch = true; } }
      if (ch) save(hd);
    }
  } catch {} finally { fillBusy = false; }
}

function stat(xs: CmRec[]) {
  let n = 0, hit = 0, inv = 0, ret = 0, man = 0;
  for (const x of xs) {
    if (!x.sel || !x.result?.trifecta) continue; n++; inv += x.buy.length * 100;
    const b = x.buy.find((b) => b.combo === x.result!.trifecta);
    if (b) { hit++; ret += x.result.trifectaPay ?? 0; if (b.kind === "man") man++; }
  }
  return { n, hit, inv, ret, man };
}
export function chumanResp() {
  const hd = B.todayHd(); B.runBg(fillPast).catch(() => {});
  const files = fs.readdirSync(DIR).filter((f) => /^\d{8}\.json$/.test(f)).sort();
  const days = files.map((f) => ({ hd: f.slice(0, 8), ...stat(load(f.slice(0, 8))) })).filter((d) => d.n > 0);
  const total = days.reduce((a, d) => ({ n: a.n + d.n, hit: a.hit + d.hit, inv: a.inv + d.inv, ret: a.ret + d.ret, man: a.man + d.man }), { n: 0, hit: 0, inv: 0, ret: 0, man: 0 });
  const maxPay = Math.max(0, ...files.flatMap((f) => load(f.slice(0, 8)).filter((x) => x.sel && x.result?.trifecta && x.buy.some((b) => b.combo === x.result!.trifecta)).map((x) => x.result!.trifectaPay ?? 0)));
  // 終わったレースだけ（締切前の買い目は出さない）
  const recent = files.slice().reverse().flatMap((f) => load(f.slice(0, 8)).filter((x) => x.sel && x.result?.trifecta).map((x) => ({ hd: f.slice(0, 8), ...x })).reverse()).slice(0, 30);
  return { hd, th: CM_TH, max: CM_MAX, judged: load(hd).length, todaySel: load(hd).filter((x) => x.sel).length, total, maxPay, days, recent };
}
