// lib/rpcCache.ts
// Mode hors ligne GÉNÉRAL : chaque LECTURE Odoo réussie (search_read, read,
// fields_get, read_group…) est copiée dans IndexedDB. Sans réseau, la même
// lecture renvoie la dernière réponse connue — toutes les pages restent
// consultables, avec les données de leur dernier passage en ligne (ou du
// préchargement, cf. lib/offlinePreload).
//
// Clé exacte = base + utilisateur + modèle + méthode + arguments. Clé « souple »
// = la même, dates remplacées (« aujourd'hui », « depuis 30 jours » changent
// chaque jour) : sert de secours si la clé exacte n'a jamais été vue.
import { kvGet, kvSet, STORES } from "@/lib/localdb";

const READ_METHODS = /^(search_read|read|search|search_count|search_fetch|fields_get|read_group|formatted_read_group|read_progress_bar|web_read_group|web_search_read|web_read|name_search|name_get|default_get|check_access_rights|has_group|get_views|load_views)$/;
export const isReadMethod = (method: string) => READ_METHODS.test(method || "");

// JSON à clés triées : même requête → même clé, quel que soit l'ordre des champs.
function stable(v: any): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
const DATE_RE = /\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g;

// Date → repère RELATIF (aujourd'hui, demain, début du mois, 1er janvier…) :
// « CA du jour », « du mois », « depuis le 1er janvier » gardent chacun leur
// propre clé d'un jour à l'autre, sans jamais se mélanger.
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function relDate(match: string): string {
  const day = match.slice(0, 10);
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth(), dd = now.getDate();
  const marks: [string, string][] = [
    [ymd(now), "T"], [ymd(new Date(y, m, dd + 1)), "T+1"], [ymd(new Date(y, m, dd - 1)), "T-1"],
    [now.toISOString().slice(0, 10), "T"],   // « aujourd'hui » en UTC (dates Odoo)
    [ymd(new Date(y, m, 1)), "M0"], [ymd(new Date(y, m + 1, 1)), "M+1"], [ymd(new Date(y, m - 1, 1)), "M-1"],
    [ymd(new Date(y, m + 1, 0)), "ME0"],
    [`${y}-01-01`, "Y0"], [`${y + 1}-01-01`, "Y+1"], [`${y - 1}-01-01`, "Y-1"],
    [`${y}-12-31`, "YE0"], [`${y - 1}-12-31`, "YE-1"],
  ];
  const hit = marks.find(([d]) => d === day);
  if (hit) return hit[1];
  const diff = Math.round((new Date(day + "T00:00:00").getTime() - new Date(y, m, dd).getTime()) / 86400000);
  return `T${diff >= 0 ? "+" : ""}${diff}`;
}

export function cacheKeys(db: string, uid: number, endpoint: string, params: any): { exact: string; loose: string } | null {
  if (endpoint !== "/web/dataset/call_kw" || !params || !isReadMethod(params.method)) return null;
  const { model, method, args, kwargs } = params;
  const base = `${db}|${uid}|${model}|${method}|`;
  const body = stable([args || [], kwargs || {}]);
  return { exact: base + body, loose: "~" + base + body.replace(DATE_RE, relDate) };
}

// Trop gros pour valoir une copie (le catalogue complet a déjà son propre cache).
const MAX_ROWS = 20000;

export function remember(keys: { exact: string; loose: string }, result: any): void {
  if (Array.isArray(result) && result.length > MAX_ROWS) return;
  const rec = { result, at: Date.now() };
  kvSet(STORES.rpc, keys.exact, rec).catch(() => {});
  kvSet(STORES.rpc, keys.loose, rec).catch(() => {});
}

export async function recall(keys: { exact: string; loose: string }): Promise<{ result: any; at: number } | undefined> {
  try { return (await kvGet(STORES.rpc, keys.exact)) || (await kvGet(STORES.rpc, keys.loose)); }
  catch { return undefined; }
}

// Signale à l'interface qu'une page affiche des données en cache (bandeau
// « données du … »). On garde la date la plus ANCIENNE servie depuis la coupure.
let _oldest: number | null = null;
let _hits = 0;   // nombre de réponses servies depuis la copie locale (cf. trackFresh)
export function cacheHits() { return _hits; }
export function markServedFromCache(at: number) {
  _hits++;
  if (_oldest === null || at < _oldest) _oldest = at;
  if (typeof window !== "undefined") { try { window.dispatchEvent(new CustomEvent("odoo:cache-served", { detail: _oldest })); } catch {} }
}
export function oldestServed(): number | null { return _oldest; }
export function resetServed() { _oldest = null; }

// ── RDV : cache PAR ENREGISTREMENT + filtre local ───────────────────────────
// L'agenda, le planning, les priorités de visite… lisent les RDV sur des
// périodes qui changent (semaine, mois, « 12 derniers mois »). Chaque RDV lu
// est gardé (par id) ; sans réseau, le domaine demandé est appliqué localement
// sur ces RDV — n'importe quelle semaine déjà couverte s'affiche.
const RECORD_MODELS = new Set(["calendar.event"]);
const recKey = (db: string, uid: number, model: string) => `rec|${db}|${uid}|${model}`;

export function rememberRecords(db: string, uid: number, params: any, result: any) {
  if (!params || params.method !== "search_read" || !RECORD_MODELS.has(params.model) || !Array.isArray(result)) return;
  const k = recKey(db, uid, params.model);
  kvGet<{ at: number; rows: Record<number, any> }>(STORES.rpc, k).then(cur => {
    const rows = cur?.rows || {};
    for (const r of result) if (r && r.id) rows[r.id] = { ...(rows[r.id] || {}), ...r };
    return kvSet(STORES.rpc, k, { at: Date.now(), rows });
  }).catch(() => {});
}

// RDV supprimé : retiré de la copie locale (sinon il réapparaîtrait hors ligne).
export function forgetRecord(db: string, uid: number, model: string, id: number) {
  const k = recKey(db, uid, model);
  kvGet<{ at: number; rows: Record<number, any> }>(STORES.rpc, k).then(cur => {
    if (!cur?.rows?.[id]) return;
    delete cur.rows[id];
    return kvSet(STORES.rpc, k, cur);
  }).catch(() => {});
}

const idOf = (v: any) => Array.isArray(v) ? v[0] : v;
// Évalue une condition simple ; undefined = opérateur non géré (on renonce).
function leaf(r: any, [f, op, val]: any[]): boolean | undefined {
  if (typeof f !== "string" || f.includes(".")) return undefined;
  let v = r[f];
  if (v === undefined) { if (f === "active") v = true; else return undefined; }
  const a = Array.isArray(v) && f !== "categ_ids" && f !== "partner_ids" ? idOf(v) : v;
  switch (op) {
    case "=": return Array.isArray(a) ? a.includes(val) : a === val || (val === false && !a);
    case "!=": return Array.isArray(a) ? !a.includes(val) : !(a === val || (val === false && !a));
    case "<": return a !== false && a != null && a < val;
    case "<=": return a !== false && a != null && a <= val;
    case ">": return a !== false && a != null && a > val;
    case ">=": return a !== false && a != null && a >= val;
    case "in": return Array.isArray(val) && (Array.isArray(a) ? a.some((x: any) => val.includes(x)) : val.includes(a));
    case "not in": return Array.isArray(val) && !(Array.isArray(a) ? a.some((x: any) => val.includes(x)) : val.includes(a));
    case "ilike": return String(Array.isArray(v) ? v[1] ?? "" : v ?? "").toLowerCase().includes(String(val).toLowerCase());
    default: return undefined;
  }
}
// Domaine Odoo en notation polonaise (« & » implicite entre les conditions).
function evalDomain(r: any, domain: any[]): boolean | undefined {
  let i = 0;
  const next = (): boolean | undefined => {
    const t = domain[i++];
    if (t === "&" || t === "|") { const x = next(), y = next(); if (x === undefined || y === undefined) return undefined; return t === "&" ? x && y : x || y; }
    if (t === "!") { const x = next(); return x === undefined ? undefined : !x; }
    if (Array.isArray(t)) return leaf(r, t);
    return undefined;
  };
  let ok: boolean | undefined = true;
  while (i < domain.length) { const x = next(); if (x === undefined) return undefined; ok = ok && x; }
  return ok;
}

export async function recallRecords(db: string, uid: number, params: any): Promise<{ result: any[]; at: number } | undefined> {
  if (!params || params.method !== "search_read" || !RECORD_MODELS.has(params.model)) return undefined;
  const cur = await kvGet<{ at: number; rows: Record<number, any> }>(STORES.rpc, recKey(db, uid, params.model)).catch(() => undefined);
  if (!cur?.rows) return undefined;
  const all = cur.rows;
  const domain: any[] = params.args?.[0] || [];
  const out: any[] = [];
  for (const r of Object.values(all)) { const m = evalDomain(r, domain); if (m === undefined) return undefined; if (m) out.push(r); }
  const order = String(params.kwargs?.order || "");
  const [of, dir] = order.split(/\s+/);
  if (of) out.sort((a, b) => (a[of] > b[of] ? 1 : a[of] < b[of] ? -1 : 0) * (/desc/i.test(dir || "") ? -1 : 1));
  const limit = Number(params.kwargs?.limit) || 0;
  return { result: limit ? out.slice(0, limit) : out, at: cur.at };
}
