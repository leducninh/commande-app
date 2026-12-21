// lib/offlineTasks.ts
// Écritures disponibles HORS LIGNE : chaque action est une « tâche » nommée.
// En ligne, elle s'exécute tout de suite ; sans réseau, elle est mise en file
// (IndexedDB) et rejouée au retour du réseau par la MÊME fonction (flushQueue).
// L'écran fait comme si c'était enregistré et l'annonce (« envoi au retour du réseau »).
import * as odoo from "@/lib/odoo";
import { enqueueTask } from "@/lib/localdb";

type Task = (session: odoo.OdooSession, ...args: any[]) => Promise<any>;

const TASKS: Record<string, Task> = {
  // Offre prévue / note / N/A d'une MEA (modèle Studio « Suivi MEA »). Rejoué :
  // on cherche d'abord la fiche du client pour cette MEA (pas de doublon si
  // plusieurs modifications ont été faites hors ligne).
  "mea.savePlan": async (session, t: any, campaign: string, clientId: number, plan: any) => {
    const { savePlan } = await import("@/lib/meaTracking");
    let id = plan.id > 0 ? plan.id : undefined;
    if (!id) {
      const [r] = await odoo.searchRead(session, t.model, [[t.partner, "=", clientId], [t.campaign, "=", campaign]], ["id"], 1);
      id = r?.id;
    }
    return savePlan(session, t, campaign, clientId, { ...plan, id });
  },
  // Message interne sur une commande (chatter).
  "order.message": (session, orderId: number, kwargs: any) =>
    odoo.callMethod(session, "sale.order", "message_post", [[orderId]], kwargs),
  // Commande portail : validation DC.
  "portal.validate": async (session, orderId: number, note: string) =>
    (await import("@/lib/portalOrders")).validatePortalOrder(session, orderId, note),
  // Commande existante modifiée (portail / devis) + note dans le chatter.
  "order.update": async (session, orderId: number, vals: any, body: string) => {
    await odoo.write(session, "sale.order", [orderId], vals);
    if (body) await odoo.callMethod(session, "sale.order", "message_post", [[orderId]], { body, message_type: "comment", subtype_xmlid: "mail.mt_note", body_is_html: true }).catch(() => {});
  },
  // Périmés : échange ajouté à une reprise enregistrée plus tôt.
  "perime.completeExchange": async (session, orderId: number, exchanges: any[], perimeType: any) =>
    (await import("@/lib/perimes")).completeExchange(session, orderId, exchanges, perimeType),
  // Signatures : envoi par e-mail (contact créé d'abord s'il a été ajouté hors ligne), relance, annulation.
  "sign.create": async (session, tpl: any, signer: any, clientName: string) => {
    const sg = await import("@/lib/sign");
    let s = signer;
    if (signer?._new) s = { ...signer, id: await sg.createContact(session, signer._new.clientId, signer._new.form) };
    return sg.createRequest(session, tpl, s, clientName, "email");
  },
  // RDV supprimé (unlink) — relance la synchro Outlook comme toute écriture de RDV.
  "event.delete": (session, eventId: number) => odoo.callMethod(session, "calendar.event", "unlink", [[eventId]]),
  "sign.resend": async (session, id: number) => (await import("@/lib/sign")).resend(session, id),
  "sign.cancel": async (session, id: number) => (await import("@/lib/sign")).cancelRequest(session, id),
  "sign.updateEmail": async (session, partnerId: number, email: string) => (await import("@/lib/sign")).updateContactEmail(session, partnerId, email),
};

export async function runTask(session: odoo.OdooSession, name: string, args: any[]) {
  const fn = TASKS[name];
  if (!fn) throw new Error(`Action inconnue : ${name}`);
  return fn(session, ...args);
}

// Exécute tout de suite, ou met en file si le réseau manque. Les erreurs
// MÉTIER d'Odoo (refus) remontent telles quelles à l'écran.
export async function runOrQueue<T = any>(session: odoo.OdooSession, name: string, label: string, args: any[]): Promise<{ queued: boolean; result?: T }> {
  try { return { queued: false, result: await runTask(session, name, args) }; }
  catch (e) {
    if (!odoo.isNetworkError(e)) throw e;
    await enqueueTask(label, { name, args: JSON.parse(JSON.stringify(args)) });
    return { queued: true };
  }
}
