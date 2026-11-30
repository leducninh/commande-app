// lib/caEquipes.ts
// Tableau « CA Equipes Terrain » du tableau de bord Flow : reprise de la feuille
// REPORTING du tableau de bord Odoo du même nom (Tableaux de bord → CA Equipes Terrain).
//
// Rien n'est recopié dans Flow : on lit le tableau de bord Odoo lui-même
// (spreadsheet.dashboard), on y prend
//   · les BUDGETS saisis dans les feuilles « Objectif terrain DIRECT » et
//     « Objectifs direct & indirect »,
//   · les ÉQUIPES et vendeurs (colonne A de REPORTING),
//   · les jours fériés (feuille « jours ouvrés ») pour le « temps passé »,
//   · la DÉFINITION des tableaux croisés qui alimentent les feuilles de données
//     (modèle, filtre, mesure, champ vendeur, champ date),
// puis on recalcule les montants en direct dans Odoo, comme les formules de REPORTING :
//   AUJOURD'HUI  cdes saisies = « Cde du jour » du jour ; cdes expédiées = « CA 2026 jour par vendeur » du jour
//   MOIS EN COURS réalisé = CA du mois ; budget = objectif DIRECT du mois ; écart = budget − réalisé ;
//                 R/O = réalisé / budget ; Cde en cours = « Cdes en cours » du mois
//   CUMUL YTD    réalisé = CA direct + CA indirect jusqu'à la fin du mois précédent ;
//                budget = objectifs direct & indirect des mois écoulés.
import * as odoo from "@/lib/odoo";

export const DASHBOARD_NAME = "CA Equipes Terrain";

export interface CaRow {
  name: string;
  todayOrders: number; todayShipped: number;
  month: number; monthBudget: number; pending: number;
  ytd: number; ytdBudget: number;
}
export interface CaGroup { name: string; rows: CaRow[]; total: CaRow; single: boolean }
export interface CaEquipes {
  today: Date; monthLabel: string; ytdLabel: string; timePct: number;   // temps passé (jours ouvrés écoulés / jours ouvrés du mois)
  groups: CaGroup[]; total: CaRow;
  warnings: string[];
}

const fold = (x: string) => String(x || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const MONTHS_FR = ["JANVIER", "FÉVRIER", "MARS", "AVRIL", "MAI", "JUIN", "JUILLET", "AOÛT", "SEPTEMBRE", "OCTOBRE", "NOVEMBRE", "DÉCEMBRE"];

// ── Feuilles du tableau de bord ─────────────────────────────────────────────
type Cells = Map<string, string>;                 // « A1 » → contenu (texte, nombre ou formule)
interface Sheet { id: string; name: string; cells: Cells }

const colIndex = (letters: string) => letters.split("").reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
const colLetters = (i: number) => { let s = ""; i += 1; while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); } return s; };
const splitRef = (ref: string) => { const m = /^([A-Z]+)(\d+)$/.exec(ref); return m ? { col: colIndex(m[1]), row: Number(m[2]) - 1 } : null; };

function readSheets(snapshot: any, revisions: any[]): Sheet[] {
  const sheets: Sheet[] = (snapshot?.sheets || []).map((s: any) => {
    const cells: Cells = new Map();
    for (const [ref, c] of Object.entries<any>(s.cells || {})) {
      const content = typeof c === "string" ? c : c && typeof c === "object" ? c.content : c;
      if (content != null && content !== "") cells.set(ref, String(content));
    }
    return { id: String(s.id), name: String(s.name || ""), cells };
  });
  // Modifications faites dans le tableau de bord depuis le dernier instantané.
  for (const rev of revisions || []) {
    for (const cmd of rev?.commands || []) {
      if (cmd?.type !== "UPDATE_CELL" || !("content" in cmd)) continue;
      const sh = sheets.find(s => s.id === String(cmd.sheetId)); if (!sh) continue;
      const ref = `${colLetters(cmd.col)}${cmd.row + 1}`;
      if (cmd.content == null || cmd.content === "") sh.cells.delete(ref); else sh.cells.set(ref, String(cmd.content));
    }
  }
  return sheets;
}
const sheetByName = (sheets: Sheet[], name: string) => sheets.find(s => fold(s.name) === fold(name)) || sheets.find(s => fold(s.name).startsWith(fold(name)));
const cell = (sh: Sheet, col: number, row: number) => sh.cells.get(`${colLetters(col)}${row + 1}`);
function rowsOf(sh: Sheet): Map<number, Map<number, string>> {
  const out = new Map<number, Map<number, string>>();
  sh.cells.forEach((v, ref) => { const p = splitRef(ref); if (!p) return; if (!out.has(p.row)) out.set(p.row, new Map()); out.get(p.row)!.set(p.col, v); });
  return out;
}

// Dates : numéro de série tableur (1899-12-30) ou date saisie (jj/mm/aaaa, aaaa-mm-jj, m/j/aaaa selon la langue).
const fromSerial = (n: number) => new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000);
function parseDate(v: string | undefined, dayFirst: boolean): Date | null {
  if (v == null) return null;
  const t = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(t)) { const n = Number(t); return n > 20000 && n < 80000 ? fromSerial(n) : null; }
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(t);
  if (m) {
    let a = +m[1], b = +m[2]; const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    const df = a > 12 ? true : b > 12 ? false : dayFirst;
    if (!df) [a, b] = [b, a];
    return new Date(Date.UTC(y, b - 1, a));
  }
  return null;
}
const num = (v: string | undefined) => { const n = Number(String(v ?? "").replace(/\s/g, "").replace(",", ".")); return Number.isFinite(n) ? n : 0; };
const ymKey = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();

// ── Tableaux croisés (définitions Odoo 16 → 19) ─────────────────────────────
interface PivotDef { model: string; domain: any[]; context: any; measure: string; groupBys: string[]; domainOk: boolean }
function pivotDefs(snapshot: any): Map<string, PivotDef> {
  const out = new Map<string, PivotDef>();
  for (const [id, p] of Object.entries<any>(snapshot?.pivots || {})) {
    if (!p?.model) continue;
    let domain = p.domain;
    let domainOk = true;
    if (typeof domain === "string") {
      try { domain = JSON.parse(domain.replace(/'/g, '"').replace(/\(/g, "[").replace(/\)/g, "]").replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false").replace(/\bNone\b/g, "null")); }
      catch { domain = []; domainOk = false; }
    }
    const m0 = (p.measures || [])[0];
    const measure = typeof m0 === "string" ? m0 : m0?.fieldName || m0?.field || m0?.name || "";
    const gb = (x: any) => typeof x === "string" ? x.split(":")[0] : x?.fieldName || x?.name || "";
    const groupBys = [...(p.rows || p.rowGroupBys || []), ...(p.columns || p.colGroupBys || [])].map(gb).filter(Boolean);
    out.set(String(p.formulaId ?? id), { model: p.model, domain: Array.isArray(domain) ? domain : [], context: p.context || {}, measure, groupBys, domainOk });
    out.set(String(id), out.get(String(p.formulaId ?? id))!);
  }
  return out;
}
// Tableau croisé qui alimente une feuille : 1er =PIVOT(…) / =ODOO.PIVOT…(…) de la feuille.
function pivotOfSheet(sh: Sheet | undefined, defs: Map<string, PivotDef>): PivotDef | null {
  if (!sh) return null;
  for (const v of Array.from(sh.cells.values())) {
    const m = /PIVOT(?:\.[A-Z]+)?\(\s*"?([\w.]+)"?/i.exec(v);
    if (m && defs.has(m[1])) return defs.get(m[1])!;
  }
  return null;
}

// Somme de la mesure par vendeur (nom replié) sur une période.
interface Source { def: PivotDef; userField: string; dateField: string; dateType: string }
async function sourceOf(session: odoo.OdooSession, def: PivotDef | null): Promise<Source | null> {
  if (!def || !def.measure) return null;
  const fields: Record<string, any> = await odoo.callMethod(session, def.model, "fields_get", [def.groupBys], { attributes: ["type", "relation"] });
  const dateField = def.groupBys.find(f => ["date", "datetime"].includes(fields[f]?.type));
  const userField = def.groupBys.find(f => fields[f]?.type === "many2one");
  if (!dateField || !userField) return null;
  return { def, userField, dateField, dateType: fields[dateField].type };
}
const isoDay = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
// Bornes [from, to[ en jours ; un champ date-heure est comparé à minuit heure locale (convertie en UTC).
function bound(src: Source, d: Date) {
  if (src.dateType === "date") return isoDay(d);
  const local = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return local.toISOString().slice(0, 19).replace("T", " ");
}
async function sumByUser(session: odoo.OdooSession, src: Source | null, from: Date, to: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!src) return out;
  const domain = [...src.def.domain, [src.dateField, ">=", bound(src, from)], [src.dateField, "<", bound(src, to)]];
  const kw = { context: src.def.context };
  let rows: any[];
  try {
    rows = await odoo.callMethod(session, src.def.model, "formatted_read_group", [domain, [src.userField], [`${src.def.measure}:sum`]], kw);
    for (const r of rows) { const u = r[src.userField]; out.set(fold(Array.isArray(u) ? u[1] : "Aucun"), (out.get(fold(Array.isArray(u) ? u[1] : "Aucun")) || 0) + (Number(r[`${src.def.measure}:sum`]) || 0)); }
    return out;
  } catch (e) {
    if (odoo.isNetworkError(e)) throw e;
  }
  rows = await odoo.callMethod(session, src.def.model, "read_group", [domain, [src.def.measure], [src.userField]], { ...kw, lazy: false });
  for (const r of rows) { const u = r[src.userField]; const k = fold(Array.isArray(u) ? u[1] : "Aucun"); out.set(k, (out.get(k) || 0) + (Number(r[src.def.measure]) || 0)); }
  return out;
}

// ── Jours ouvrés ────────────────────────────────────────────────────────────
function timePassed(today: Date, holidays: Set<string>): number {
  const y = today.getUTCFullYear(), m = today.getUTCMonth();
  const days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  let total = 0, done = 0;
  for (let d = 1; d <= days; d++) {
    const dt = new Date(Date.UTC(y, m, d)); const wd = dt.getUTCDay();
    if (wd === 0 || wd === 6 || holidays.has(isoDay(dt))) continue;
    total++; if (d <= today.getUTCDate()) done++;
  }
  return total ? done / total : 0;
}

// ── Chargement ──────────────────────────────────────────────────────────────
export async function loadCaEquipes(session: odoo.OdooSession, now = new Date()): Promise<CaEquipes> {
  const dash: any[] = await odoo.searchRead(session, "spreadsheet.dashboard", [["name", "ilike", DASHBOARD_NAME]], ["id", "name"], 5);
  if (!dash.length) throw new Error(`Tableau de bord Odoo « ${DASHBOARD_NAME} » introuvable (ou pas d'accès).`);
  const d0 = dash.find(d => fold(d.name) === fold(DASHBOARD_NAME)) || dash[0];
  let snapshot: any = null, revisions: any[] = [];
  try {
    const r: any = await odoo.callMethod(session, "spreadsheet.dashboard", "get_readonly_dashboard", [[d0.id]]);
    snapshot = typeof r?.snapshot === "string" ? JSON.parse(r.snapshot) : r?.snapshot || r?.data || null;
    revisions = r?.revisions || [];
  } catch (e) { if (odoo.isNetworkError(e)) throw e; }
  if (!snapshot) {
    const [row] = await odoo.searchRead(session, "spreadsheet.dashboard", [["id", "=", d0.id]], ["spreadsheet_data"], 1);
    snapshot = row?.spreadsheet_data ? JSON.parse(row.spreadsheet_data) : null;
  }
  if (!snapshot) throw new Error(`Contenu du tableau de bord « ${DASHBOARD_NAME} » illisible.`);

  const sheets = readSheets(snapshot, revisions);
  const dayFirst = !/^m/i.test(String(snapshot?.settings?.locale?.dateFormat || "dd/mm/yyyy"));
  const defs = pivotDefs(snapshot);
  const warnings: string[] = [];

  const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const tomorrow = new Date(today.getTime() + 86400000);
  const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
  const yearStart = new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  // Cumul arrêté à la fin du mois précédent (en janvier : rien d'écoulé).

  // Sources (tableaux croisés des feuilles de données).
  const srcOf = async (sheetName: string) => {
    const src = await sourceOf(session, pivotOfSheet(sheetByName(sheets, sheetName), defs)).catch(e => { if (odoo.isNetworkError(e)) throw e; return null; });
    if (!src) warnings.push(`Feuille « ${sheetName} » : tableau croisé non reconnu.`);
    else if (!src.def.domainOk) warnings.push(`Feuille « ${sheetName} » : filtre du tableau croisé illisible, non appliqué.`);
    return src;
  };
  const [sCdeJour, sCa, sPending, sIndirect] = await Promise.all([srcOf("Cde du jour"), srcOf("CA 2026 jour par vendeur"), srcOf("Cdes en cours"), srcOf("CA INDIRECT")]);
  const [todayOrders, todayShipped, month, pending, ytdDirect, ytdIndirect] = await Promise.all([
    sumByUser(session, sCdeJour, today, tomorrow),
    sumByUser(session, sCa, today, tomorrow),
    sumByUser(session, sCa, monthStart, nextMonth),
    sumByUser(session, sPending, monthStart, nextMonth),
    sumByUser(session, sCa, yearStart, monthStart),
    sumByUser(session, sIndirect, yearStart, monthStart),
  ]);

  // Budgets.
  const budDirect = new Map<string, number>();       // vendeur → objectif DIRECT du mois en cours
  const budYtd = new Map<string, number>();          // vendeur → objectifs direct & indirect des mois écoulés
  const curYm = ymKey(today);
  // « Objectif terrain DIRECT » : B vendeur · C objectif · D mois (fin de mois).
  // « Objectifs direct & indirect » : A vendeur · B mois (début de mois) · C objectif.
  const readBudget = (sheetName: string, cName: number, cAmount: number, cDate: number, keep: (d: Date) => boolean, into: Map<string, number>) => {
    const sh = sheetByName(sheets, sheetName);
    if (!sh) { warnings.push(`Feuille « ${sheetName} » introuvable : budget vide.`); return; }
    rowsOf(sh).forEach(r => {
      const name = (r.get(cName) || "").trim(); const dt = parseDate(r.get(cDate), dayFirst); const amount = r.get(cAmount);
      if (!name || name.startsWith("=") || !dt || amount == null || !/^-?[\d\s]+([.,]\d+)?$/.test(amount.trim()) || !keep(dt)) return;
      into.set(fold(name), (into.get(fold(name)) || 0) + num(amount));
    });
  };
  readBudget("Objectif terrain DIRECT", 1, 2, 3, dt => ymKey(dt) === curYm, budDirect);
  readBudget("Objectifs direct & indirect", 0, 2, 1, dt => dt.getUTCFullYear() === today.getUTCFullYear() && ymKey(dt) < curYm, budYtd);

  // Jours fériés (feuille « jours ouvrés », toutes les dates qui y figurent hors calendrier de travail).
  const holidays = new Set<string>();
  const shJ = sheetByName(sheets, "jours ouvrés");
  // Colonne C (celle des formules NETWORKDAYS / WORKDAY de la feuille).
  if (shJ) rowsOf(shJ).forEach((r, row) => { if (row === 0) return; const d = parseDate(r.get(2), dayFirst); if (d) holidays.add(isoDay(d)); });

  // Équipes : colonne A de REPORTING (« EQUIPE … » puis ses vendeurs ; un vendeur seul = son propre groupe).
  const rep = sheetByName(sheets, "REPORTING");
  const groups: CaGroup[] = [];
  const mkRow = (name: string): CaRow => {
    const k = fold(name);
    return {
      name, todayOrders: todayOrders.get(k) || 0, todayShipped: todayShipped.get(k) || 0,
      month: month.get(k) || 0, monthBudget: budDirect.get(k) || 0, pending: pending.get(k) || 0,
      ytd: (ytdDirect.get(k) || 0) + (ytdIndirect.get(k) || 0), ytdBudget: budYtd.get(k) || 0,
    };
  };
  if (rep) {
    const rows = rowsOf(rep);
    const maxRow = Math.max(0, ...Array.from(rows.keys()));
    let cur: CaGroup | null = null;
    for (let r = 0; r <= maxRow; r++) {
      const a = (cell(rep, 0, r) || "").trim();
      if (!a || a.startsWith("=")) { cur = null; continue; }
      if (/total/i.test(a) || /^(aujourd|mois|cumul|date|cdes?|r[ée]alis|budget|ecart)/i.test(a)) continue;
      if (/^[ée]quipe\b/i.test(a)) { cur = { name: a, rows: [], total: mkRow(a), single: false }; groups.push(cur); continue; }
      // Ligne vendeur : doit porter des chiffres (formules) à droite.
      const hasData = Array.from((rows.get(r) || new Map()).keys()).some(c => c > 0);
      if (!hasData) continue;
      if (cur) cur.rows.push(mkRow(a));
      else groups.push({ name: a, rows: [mkRow(a)], total: mkRow(a), single: true });
    }
  }
  if (!groups.length) throw new Error("Feuille REPORTING du tableau de bord : équipes introuvables.");
  const sum = (name: string, rs: CaRow[]): CaRow => rs.reduce((t, x) => ({
    name, todayOrders: t.todayOrders + x.todayOrders, todayShipped: t.todayShipped + x.todayShipped, month: t.month + x.month,
    monthBudget: t.monthBudget + x.monthBudget, pending: t.pending + x.pending, ytd: t.ytd + x.ytd, ytdBudget: t.ytdBudget + x.ytdBudget,
  }), { name, todayOrders: 0, todayShipped: 0, month: 0, monthBudget: 0, pending: 0, ytd: 0, ytdBudget: 0 });
  for (const g of groups) if (!g.single) g.total = sum(g.name, g.rows);
  const total = sum("TOTAL EQUIPES", groups.map(g => g.total));

  const prevMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
  return {
    today, monthLabel: MONTHS_FR[today.getUTCMonth()],
    ytdLabel: today.getUTCMonth() === 0 ? "—" : `${MONTHS_FR[prevMonth.getUTCMonth()]} ${prevMonth.getUTCFullYear()}`,
    timePct: timePassed(today, holidays), groups, total, warnings,
  };
}
