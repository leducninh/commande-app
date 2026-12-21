// lib/offlinePreload.ts
// « Télécharger » (pastille réseau) : en plus du catalogue, lit une fois les
// données de TOUTES les pages, avec les mêmes fonctions que les écrans — chaque
// réponse part dans le cache des lectures (lib/rpcCache). Hors ligne, chaque
// page retrouve ainsi ses données même si elle n'a jamais été ouverte.
import * as odoo from "@/lib/odoo";
import type { SyncProgress } from "@/lib/sync";
import { CLIENT_FIELDS } from "@/lib/sync";
import { ALLDAY_FIELDS } from "@/lib/calendar";
import { getMineOnly } from "@/lib/clients";
import { cacheHits } from "@/lib/rpcCache";

const toOdoo = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const UPCOMING_DAYS = 14;   // préparation de RDV / historique des clients vus dans les 14 jours

// Éléments proposés à « Télécharger » (liste à cocher de la pastille réseau).
// « Historique de mes clients » est long : décoché par défaut (21/12/2026).
// « catalogue » est géré par lib/sync.preloadCatalog (articles, clients, tarifs, offres).
export const OFFLINE_ITEMS: { id: string; label: string; on: boolean }[] = [
  { id: "catalogue", label: "Catalogue, clients, tarifs et offres", on: true },
  { id: "Tableau de bord", label: "Tableau de bord", on: true },
  { id: "CA équipes", label: "CA équipes", on: true },
  { id: "Mes MEA", label: "Mes MEA", on: true },
  { id: "Calendrier", label: "Calendrier (−12 à +4 mois)", on: true },
  { id: "Priorités de visite", label: "Priorités de visite", on: true },
  { id: "Documents", label: "Documents", on: true },
  { id: "Commandes portail", label: "Commandes portail", on: true },
  { id: "Messages", label: "Messages", on: true },
  { id: "Signatures", label: "Signatures", on: true },
  { id: "Rapport périmés", label: "Rapport périmés", on: true },
  { id: "Préparation des prochains RDV", label: "Préparation des RDV des 14 prochains jours", on: true },
  { id: "Historique de mes clients", label: "Historique de mes clients (Très long)", on: false },
];

// ── Date du dernier téléchargement de chaque élément (sur l'appareil) ──
const TIMES_KEY = "flow_offline_item_at";
export function getItemTimes(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(TIMES_KEY) || "{}") || {}; } catch { return {}; }
}
export function setItemTime(id: string, at = Date.now()) {
  try { localStorage.setItem(TIMES_KEY, JSON.stringify({ ...getItemTimes(), [id]: at })); } catch {}
  if (_current === id) _current = null;
  setItemError(id, null);
  signalItem(null);
}
// Erreur du dernier essai de chaque élément (affichée dans la liste) et journal
// du téléchargement automatique (début / fin) — pour voir ce qui bloque.
const ERR_KEY = "flow_offline_item_err", AUTO_KEY = "flow_offline_auto";
export function getItemErrors(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(ERR_KEY) || "{}") || {}; } catch { return {}; }
}
function setItemError(id: string, msg: string | null) {
  try {
    const e = getItemErrors();
    if (msg) e[id] = msg.slice(0, 200); else delete e[id];
    localStorage.setItem(ERR_KEY, JSON.stringify(e));
  } catch {}
}
export interface AutoLog { startedAt?: number; endedAt?: number; due?: number }
export function getAutoLog(): AutoLog {
  try { return JSON.parse(localStorage.getItem(AUTO_KEY) || "{}") || {}; } catch { return {}; }
}
function setAutoLog(l: AutoLog) { try { localStorage.setItem(AUTO_KEY, JSON.stringify(l)); } catch {} }

// Élément en cours de téléchargement (auto ou manuel) : la liste « Télécharger »
// se met à jour en direct (événement « offline:item »).
let _current: string | null = null;
export function currentItem() { return _current; }
function signalItem(id: string | null | undefined) {
  if (id !== undefined && id !== null) _current = id;
  if (typeof window !== "undefined") { try { window.dispatchEvent(new CustomEvent("offline:item", { detail: _current })); } catch {} }
}
function startItem(id: string) { _current = id; signalItem(id); }
function endItems() { _current = null; signalItem(null); }
// Une page qui charge ses données EN LIGNE (pas depuis la copie locale) met à
// jour la date de son élément : la colonne « Dernière mise à jour » reflète
// aussi les pages consultées, pas seulement les téléchargements.
export function trackFresh<T>(id: string, p: Promise<T>): Promise<T> {
  const h0 = cacheHits();
  return p.then(v => { if (cacheHits() === h0) setItemTime(id); return v; });
}
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

// « Effacer tous les téléchargements » : vide toutes les données hors ligne
// (catalogue, clients, tarifs, images, lots, cache des pages…) et leurs dates.
// La FILE D'ENVOI (commandes, notes, RDV… pas encore envoyés) est CONSERVÉE.
export async function clearOfflineData(): Promise<void> {
  const db = await import("@/lib/localdb");
  for (const st of [db.STORES.products, db.STORES.clients, db.STORES.pricelist, db.STORES.images, db.STORES.mea, db.STORES.favorites, db.STORES.meta, db.STORES.rpc])
    await db.clearStore(st).catch(() => {});
  try { localStorage.removeItem(TIMES_KEY); localStorage.removeItem("flow_pages_preload_at"); } catch {}
  signalItem(null);
}

// Téléchargement AUTOMATIQUE en tâche de fond (sans le bouton) : chaque élément
// au plus UNE FOIS PAR JOUR. L'historique des clients (très long) passe EN
// DERNIER, une fois tous les autres éléments téléchargés. Un seul passage à la fois. Le bouton « Télécharger » force, lui, le
// téléchargement, même déjà fait dans la journée.
let _autoRunning = false;
export function isAutoPreloading() { return _autoRunning; }
export async function autoPreload(session: odoo.OdooSession): Promise<string[]> {
  if (_autoRunning) return [];
  _autoRunning = true;
  try {
    const times = getItemTimes(), now = Date.now();
    const due = OFFLINE_ITEMS.filter(i => !(times[i.id] && sameDay(times[i.id], now))).map(i => i.id);
    if (!due.length) return [];
    setAutoLog({ startedAt: Date.now(), due: due.length });
    console.info("[Flow hors ligne] téléchargement automatique :", due.join(", "));
    // Ordre : les pages (rapides) d'abord, puis le catalogue (long), puis
    // l'historique des clients (très long) en dernier.
    const HIST = "Historique de mes clients";
    const only = due.filter(id => id !== "catalogue" && id !== HIST);
    if (only.length) await preloadOffline(session, undefined, { only });
    if (due.includes("catalogue")) {
      startItem("catalogue");
      try { await (await import("@/lib/sync")).preloadCatalog(session, () => {}); setItemTime("catalogue"); }
      catch (e: any) { setItemError("catalogue", String(e?.message || e)); signalItem(null); }
    }
    // Historique des clients : en dernier, une fois les autres éléments passés
    // (un élément en échec — droits, base… — ne le bloque pas).
    if (due.includes(HIST)) await preloadOffline(session, undefined, { only: [HIST] });
    setAutoLog({ ...getAutoLog(), endedAt: Date.now() });
    return due;
  } finally { _autoRunning = false; endItems(); }
}

// only : éléments cochés (sans « catalogue ») ; absent = tous sauf l'historique.
// Historique : fiche + historique de TOUS mes clients (année en cours).
const MAX_CLIENTS = 300;
export async function preloadOffline(session: odoo.OdooSession, onProgress?: (p: SyncProgress) => void, opts: { full?: boolean; only?: string[] } = {}): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  const steps: [string, () => Promise<any>][] = [];
  const wanted = (label: string) => opts.only ? opts.only.includes(label) : label !== "Historique de mes clients" || !!opts.full;
  const add = (label: string, fn: () => Promise<any>) => { if (wanted(label)) steps.push([label, fn]); };

  // Écrans « tableau de bord ».
  add("Tableau de bord", async () => (await import("@/lib/salesStats")).loadSalesStats(session));
  add("CA équipes", async () => (await import("@/lib/caEquipes")).loadCaEquipes(session));
  add("Mes MEA", async () => {
    const mine = getMineOnly();
    const d = await (await import("@/lib/meaTracking")).loadMeaData(session, mine);
    const m = await import("@/components/MeaTracking");
    const ids = d.clients.map((c: any) => c.id);
    await Promise.all([m.loadIndirect(session, ids), m.loadGroups(session, ids), m.loadNextVisits(session)]);
  });
  // Agenda, planning, priorités de visite : tous les RDV de -12 à +4 mois
  // (filtrés localement ensuite, cf. recallRecords), + étiquettes.
  add("Calendrier", async () => {
    const from = new Date(); from.setMonth(from.getMonth() - 12);
    const to = new Date(); to.setMonth(to.getMonth() + 4);
    const meta: any = await odoo.callMethod(session, "calendar.event", "fields_get", [], { attributes: ["type"] }).catch(() => ({}));
    const want = ["id", "name", "start", "stop", "categ_ids", ...ALLDAY_FIELDS, "location", "description", "x_studio_code_client_cli_calendar", "x_studio_annul", "active", "res_model", "res_id", "partner_ids", "user_id"];
    const fields = want.filter(f => !Object.keys(meta).length || meta[f]);
    await odoo.searchRead(session, "calendar.event",
      [["user_id", "=", session.uid], ["start", ">=", toOdoo(from)], ["start", "<=", toOdoo(to)], ["active", "in", [true, false]]], fields, 0, "start asc");
    await odoo.searchRead(session, "calendar.event.type", [], ["id", "color", "name"], 500);
  });
  add("Priorités de visite", () => odoo.searchRead(session, "res.partner",
    [["user_id", "=", session.uid], ["customer_rank", ">", 0], ["parent_id", "=", false], ["active", "=", true], ["x_ca_n_1", ">", 0]],
    CLIENT_FIELDS, 0, "x_ca_n_1 desc"));
  // Listes.
  add("Documents", async () => (await import("@/lib/documents")).loadDocuments(session));
  add("Commandes portail", async () => (await import("@/lib/portalOrders")).loadPortalOrders(session));
  add("Messages", async () => (await import("@/lib/orderMessages")).loadPendingThreads(session));
  add("Signatures", async () => {
    const sg = await import("@/lib/sign");
    await Promise.all([sg.loadRequests(session), sg.loadTemplates(session), sg.onsiteAvailable(session)]);
  });
  add("Rapport périmés", async () => {
    const [{ loadPerimesReport }, { periodRange }] = await Promise.all([import("@/lib/perimesReport"), import("@/components/PerimesReportScreen")]);
    for (const p of ["month", "quarter", "year"] as const)
      await loadPerimesReport((m, d, f, l = 0, o = "") => odoo.searchRead(session, m, d, f, l, o), periodRange(p));
  });
  // Clients des RDV à venir : préparation de RDV + historique des commandes.
  add("Préparation des prochains RDV", async () => {
    const to = new Date(); to.setDate(to.getDate() + UPCOMING_DAYS);
    const evs: any[] = await odoo.searchRead(session, "calendar.event",
      [["user_id", "=", session.uid], ["start", ">=", toOdoo(new Date())], ["start", "<=", toOdoo(to)], ["res_model", "=", "res.partner"]], ["res_id"], 0);
    const ids = Array.from(new Set(evs.map(e => Number(e.res_id)).filter(Boolean))).slice(0, 40);
    if (!ids.length) return;
    const clients: any[] = await odoo.searchRead(session, "res.partner", [["id", "in", ids]], CLIENT_FIELDS, 0);
    const [{ loadRdvPrep }, { warmClient }] = await Promise.all([import("@/lib/rdvPrep"), import("@/components/OrderScreen")]);
    for (const c of clients) {
      await loadRdvPrep(session, c).catch(() => {});
      await warmClient(session, c).catch(() => {});
    }
  });
  // Fiche + historique (commandes, factures, palmarès, MEA, gratuités) de tous
  // mes clients, par ordre de CA N-1 — 3 clients à la fois.
  add("Historique de mes clients", async () => {
    const clients: any[] = await odoo.searchRead(session, "res.partner",
      [["user_id", "=", session.uid], ["customer_rank", ">", 0], ["parent_id", "=", false], ["active", "=", true]],
      CLIENT_FIELDS, MAX_CLIENTS, "x_ca_n_1 desc");
    const { warmClient } = await import("@/components/OrderScreen");
    let done = 0, i = 0;
    const worker = async () => {
      while (i < clients.length) {
        const c = clients[i++];
        await warmClient(session, c).catch(e => { if (odoo.isNetworkError(e)) throw e; });
        done++;
        onProgress?.({ step: `Historique des clients (${done}/${clients.length})`, done, total: clients.length });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  });

  for (let i = 0; i < steps.length; i++) {
    const [label, fn] = steps[i];
    onProgress?.({ step: `Pages hors ligne : ${label}`, done: i, total: steps.length } as SyncProgress);
    startItem(label);
    try { await fn(); setItemTime(label); }
    catch (e: any) { errors.push(`${label} : ${e?.message || e}`); setItemError(label, String(e?.message || e)); signalItem(null); }
  }
  onProgress?.({ step: "Pages hors ligne prêtes", done: steps.length, total: steps.length } as SyncProgress);
  return { errors };
}
