// lib/joinOrders.ts
// « Commandes à joindre » : commandes du client (et de sa famille) à expédier
// avec la commande en cours. Partagé par la saisie de commande et la reprise des
// périmés (retours DC du 14/12/2026).
//
// Filtre (demande du 14/12/2026) : commandes confirmées pas encore livrées, ou
// devis portant l'étiquette « Validé DC » — hors BC de reprise de périmés.
import * as odoo from "@/lib/odoo";
import { resolveClientFamily } from "@/lib/perimes";
import { orderMeta } from "@/lib/orderOffers";
import { messageText } from "@/lib/text";

export interface JoinableOrder {
  id: number; name: string; date_order?: string; amount_total?: number; user_id?: any; state: string;
  client_order_ref?: string | false;
  _type: string;   // Type de commande (libellé)
  _note: string;   // note interne (champ dédié, sinon dernière note du chatter)
}

export async function loadJoinableOrders(session: odoo.OdooSession, client: any): Promise<JoinableOrder[]> {
  const family = await resolveClientFamily(session, client).catch(() => [client.id]);
  // Type de commande, référence client et note interne : le détail de la
  // commande d'un coup d'œil, sans ouvrir Odoo.
  const meta = await orderMeta(session).catch(() => null);
  const extra = [meta?.typeField, meta?.internalNoteField].filter((f): f is string => !!f);
  const rows = await odoo.searchRead(session, "sale.order",
    [["partner_id", "child_of", family],
     "|", "&", ["state", "=", "sale"], ["delivery_status", "=", "pending"],
          "&", ["state", "=", "draft"], ["tag_ids.name", "ilike", "Validé DC"],
     "|", ["client_order_ref", "=", false], ["client_order_ref", "not like", "PERIM-"]],
    ["id", "name", "date_order", "amount_total", "user_id", "state", "client_order_ref", ...extra], 30, "date_order desc");
  const typeOf = (o: any) => {
    const v = meta?.typeField ? o[meta.typeField] : null;
    if (Array.isArray(v)) return String(v[1] || "");
    return v ? String(meta?.typeOptions.find(t => t.value === v)?.label || v) : "";
  };
  // Note interne : champ dédié s'il existe, sinon dernière note du chatter
  // (hors message automatique « Devis créé dans Flow »).
  const noteBy = new Map<number, string>();
  if (meta?.internalNoteField) rows.forEach((o: any) => { const t = messageText(String(o[meta.internalNoteField!] || "")).trim(); if (t) noteBy.set(o.id, t); });
  else if (rows.length) {
    const msgs = await odoo.searchRead(session, "mail.message",
      [["model", "=", "sale.order"], ["res_id", "in", rows.map((o: any) => o.id)], ["message_type", "=", "comment"], ["subtype_id.internal", "=", true]],
      ["res_id", "body"], 200, "id desc").catch(() => [] as any[]);
    for (const m of msgs) {
      if (noteBy.has(m.res_id)) continue;
      const t = messageText(String(m.body || "")).replace(/\s+/g, " ").trim();
      if (t && !/^Devis créé dans Flow/.test(t)) noteBy.set(m.res_id, t);
    }
  }
  return rows.map((o: any) => ({ ...o, _type: typeOf(o), _note: noteBy.get(o.id) || "" }));
}

// Lien visible des DEUX côtés dans Odoo : champ « Commandes jointes » (texte ou
// many2many) sur la commande principale et sur chaque jointe, note interne sur
// chacune. `setMain` : écrire aussi le champ sur la commande principale (déjà
// fait à la création par la saisie de commande). Renvoie les problèmes rencontrés
// et si le champ existe.
export async function linkJoinedOrders(
  session: odoo.OdooSession, mainId: number, joined: { id: number; name: string }[], clientName: string, setMain = false,
): Promise<{ mainName: string; problems: string[]; hasField: boolean }> {
  const mainName = (await odoo.searchRead(session, "sale.order", [["id", "=", mainId]], ["name"], 1).catch(() => [] as any[]))[0]?.name || `#${mainId}`;
  const jm = await orderMeta(session).catch(() => null);
  const problems: string[] = [];
  if (setMain && jm?.joinedField) {
    await odoo.write(session, "sale.order", [mainId], {
      [jm.joinedField]: jm.joinedKind === "text" ? joined.map(o => o.name).join(", ") : [[6, 0, joined.map(o => o.id)]],
    }).catch((e: any) => problems.push(`${mainName} : champ non écrit (${e?.message || e})`));
  }
  // Champ « Commandes jointes » : la nouvelle commande sur chaque jointe.
  if (jm?.joinedField && jm.joinedKind === "text") {
    // Chaque jointe reçoit les numéros des autres commandes du groupe (ajoutés à ce qu'elle avait déjà).
    const cur = await odoo.searchRead(session, "sale.order", [["id", "in", joined.map(o => o.id)]], ["id", jm.joinedField], 0).catch(() => [] as any[]);
    for (const o of joined) {
      const had = String(cur.find((r: any) => r.id === o.id)?.[jm.joinedField] || "").split(/[,;\s]+/).filter(Boolean);
      const all = Array.from(new Set([...had, mainName, ...joined.filter(x => x.id !== o.id).map(x => x.name)]));
      await odoo.write(session, "sale.order", [o.id], { [jm.joinedField]: all.join(", ") })
        .catch((e: any) => problems.push(`${o.name} : champ non écrit (${e?.message || e})`));
    }
  } else if (jm?.joinedField) {
    await odoo.write(session, "sale.order", joined.map(o => o.id), { [jm.joinedField]: [[4, mainId]] })
      .catch((e: any) => problems.push(`lien non écrit (${e?.message || e})`));
  }
  // Note interne sur chaque commande jointe, et rappel sur la nouvelle.
  const others = (o: { id: number }) => [mainName, ...joined.filter(x => x.id !== o.id).map(x => x.name)].join(", ");
  for (const o of joined) {
    await odoo.callMethod(session, "sale.order", "message_post", [[o.id]], {
      body: `Jointe à la commande <strong>${mainName}</strong> (${clientName}) — à expédier ensemble avec ${others(o)}.`,
      message_type: "comment", subtype_xmlid: "mail.mt_note", body_is_html: true,
    }).catch((e: any) => problems.push(`${o.name} : note non ajoutée (${e?.message || e})`));
  }
  await odoo.callMethod(session, "sale.order", "message_post", [[mainId]], {
    body: `Commandes jointes : <strong>${joined.map(o => o.name).join(", ")}</strong> — à expédier ensemble.`,
    message_type: "comment", subtype_xmlid: "mail.mt_note", body_is_html: true,
  }).catch(() => {});
  return { mainName, problems, hasField: !!jm?.joinedField };
}
