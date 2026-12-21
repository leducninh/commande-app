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

const toOdoo = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const UPCOMING_DAYS = 14;   // préparation de RDV / historique des clients vus dans les 14 jours

// full : « Télécharger » à la main → fiche + historique de TOUS mes clients
// (année en cours). Sinon (rafraîchissement auto) : clients des prochains RDV.
const MAX_CLIENTS = 300;
export async function preloadOffline(session: odoo.OdooSession, onProgress?: (p: SyncProgress) => void, opts: { full?: boolean } = {}): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  const steps: [string, () => Promise<any>][] = [];
  const add = (label: string, fn: () => Promise<any>) => steps.push([label, fn]);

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
  if (opts.full) add("Historique de mes clients", async () => {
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
    try { await fn(); } catch (e: any) { errors.push(`${label} : ${e?.message || e}`); }
  }
  onProgress?.({ step: "Pages hors ligne prêtes", done: steps.length, total: steps.length } as SyncProgress);
  return { errors };
}
