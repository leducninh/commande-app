// lib/sign.ts
// Module « Contrats & signatures » : s'appuie sur Odoo Signature (sign.*).
//  - Modèles : sign.template actifs à UN seul rôle signataire (ex. « Customer »).
//  - Envoi par e-mail : sign.request créée → Odoo envoie le lien au signataire.
//  - Signature sur place : sign.request créée SANS e-mail (contexte no_sign_mail),
//    puis le module Odoo wala_signature_flow renvoie le lien de la page de
//    signature (wala.signature.flow.flow_sign_onsite_url) : le jeton du
//    signataire n'est lisible que par les administrateurs.
//  - PDF : liens publics Odoo /sign/download/<id>/<jeton de la demande>/(completed|origin).
import * as odoo from "@/lib/odoo";

export interface SignTemplate {
  id: number; name: string; tags: { id: number; name: string; color: number }[];
  roleId: number | null;          // rôle du signataire unique (null : plusieurs rôles → non géré)
  pages: number | null;
}
export interface SignContact {
  id: number; name: string; email: string; fn: string; phone: string;
  isCompany: boolean; signedBefore: number;   // nb de contrats déjà signés par ce contact
}
export type SignState = "sent" | "signed" | "canceled" | "expired" | "shared";
export interface SignRequest {
  id: number; reference: string; templateId: number | null; templateName: string;
  state: SignState; createdAt: string; lastAction: string; completedAt: string | null;
  validity: string | null; token: string; mine: boolean; author: string;
  signer: { id: number; name: string; email: string; signedAt: string | null; mailSent: boolean } | null;
  client: { id: number; name: string } | null;
}

const odooBase = (s: odoo.OdooSession) => s.config.url.replace(/\/+$/, "");
export const signedPdfUrl = (s: odoo.OdooSession, r: SignRequest) => `${odooBase(s)}/sign/download/${r.id}/${r.token}/completed`;
export const originPdfUrl = (s: odoo.OdooSession, r: SignRequest) => `${odooBase(s)}/sign/download/${r.id}/${r.token}/origin`;

export async function loadTemplates(session: odoo.OdooSession): Promise<SignTemplate[]> {
  const rows = await odoo.searchRead(session, "sign.template", [["active", "=", true]], ["name", "tag_ids", "responsible_count"], 0, "name");
  const tagIds = Array.from(new Set(rows.flatMap((r: any) => r.tag_ids || [])));
  const tags = tagIds.length ? await odoo.searchRead(session, "sign.template.tag", [["id", "in", tagIds]], ["name", "color"], 0).catch(() => []) : [];
  const tagMap = new Map<number, any>(tags.map((t: any) => [t.id, t]));
  // Rôle du signataire et nombre de pages : lus sur les champs du modèle.
  const items = rows.length ? await odoo.searchRead(session, "sign.item", [["template_id", "in", rows.map((r: any) => r.id)]], ["template_id", "responsible_id", "page"], 0).catch(() => []) : [];
  const roles = new Map<number, Set<number>>(); const pages = new Map<number, number>();
  for (const it of items) {
    const t = it.template_id?.[0]; if (!t) continue;
    if (it.responsible_id) { const s = roles.get(t) || new Set(); s.add(it.responsible_id[0]); roles.set(t, s); }
    pages.set(t, Math.max(pages.get(t) || 0, it.page || 0));
  }
  return rows.map((r: any) => {
    const rs = roles.get(r.id);
    return {
      id: r.id, name: r.name,
      tags: (r.tag_ids || []).map((id: number) => tagMap.get(id)).filter(Boolean).map((t: any) => ({ id: t.id, name: t.name, color: t.color || 0 })),
      roleId: rs && rs.size === 1 ? Array.from(rs)[0] : null,
      pages: pages.get(r.id) || null,
    };
  }).filter((t: SignTemplate) => t.roleId != null);
}

// Signataires possibles : le client (s'il a un e-mail) et ses contacts.
export async function loadContacts(session: odoo.OdooSession, clientId: number): Promise<SignContact[]> {
  const rows = await odoo.searchRead(session, "res.partner",
    ["|", ["id", "=", clientId], "&", ["parent_id", "=", clientId], ["type", "in", ["contact", "other"]]],
    ["name", "email", "function", "phone", "is_company"], 0, "name");
  const signed = await odoo.searchRead(session, "sign.request.item",
    [["partner_id", "in", rows.map((r: any) => r.id)], ["state", "=", "completed"]], ["partner_id"], 0).catch(() => []);
  const count = new Map<number, number>();
  signed.forEach((s: any) => { const p = s.partner_id?.[0]; if (p) count.set(p, (count.get(p) || 0) + 1); });
  return rows.map((r: any) => ({
    id: r.id, name: r.name || "", email: r.email || "", fn: r.function || "", phone: r.phone || "",
    isCompany: r.id === clientId || !!r.is_company, signedBefore: count.get(r.id) || 0,
  })).sort((a: SignContact, b: SignContact) => (b.signedBefore - a.signedBefore) || (Number(a.isCompany) - Number(b.isCompany)) || a.name.localeCompare(b.name));
}

export async function createContact(session: odoo.OdooSession, clientId: number, v: { name: string; email: string; fn: string }): Promise<number> {
  return odoo.create(session, "res.partner", { name: v.name.trim(), email: v.email.trim(), function: v.fn.trim() || false, parent_id: clientId, type: "contact" });
}
export async function updateContactEmail(session: odoo.OdooSession, partnerId: number, email: string) {
  await odoo.write(session, "res.partner", [partnerId], { email: email.trim() });
}

// Demandes : celles d'un client (tous auteurs), sinon toutes celles du commercial.
export async function loadRequests(session: odoo.OdooSession, clientId?: number): Promise<SignRequest[]> {
  const domain = clientId ? [["request_item_ids.partner_id", "child_of", clientId]] : [["create_uid", "=", session.uid]];
  const rows = await odoo.searchRead(session, "sign.request", domain,
    ["reference", "template_id", "state", "create_date", "last_action_date", "completion_date", "validity", "access_token", "request_item_ids", "create_uid"],
    300, "create_date desc, id desc");
  const itemIds = rows.flatMap((r: any) => r.request_item_ids || []);
  const items = itemIds.length ? await odoo.searchRead(session, "sign.request.item", [["id", "in", itemIds]],
    ["sign_request_id", "partner_id", "signer_email", "signing_date", "is_mail_sent"], 0) : [];
  const partnerIds = Array.from(new Set(items.map((i: any) => i.partner_id?.[0]).filter(Boolean)));
  const partners = partnerIds.length ? await odoo.searchRead(session, "res.partner", [["id", "in", partnerIds]], ["name", "commercial_partner_id"], 0) : [];
  const pMap = new Map<number, any>(partners.map((p: any) => [p.id, p]));
  const itemOf = new Map<number, any>();
  items.forEach((i: any) => { const r = i.sign_request_id?.[0]; if (r && !itemOf.has(r)) itemOf.set(r, i); });
  return rows.map((r: any) => {
    const it = itemOf.get(r.id); const p = it?.partner_id ? pMap.get(it.partner_id[0]) : null;
    const cp = p?.commercial_partner_id;
    return {
      id: r.id, reference: r.reference || r.template_id?.[1] || "Contrat",
      templateId: r.template_id?.[0] ?? null, templateName: r.template_id?.[1] || "",
      state: r.state, createdAt: r.create_date, lastAction: r.last_action_date || r.create_date,
      completedAt: r.completion_date || null, validity: r.validity || null, token: r.access_token || "",
      mine: r.create_uid?.[0] === session.uid, author: r.create_uid?.[1] || "",
      signer: it ? { id: it.partner_id?.[0] || 0, name: p?.name || it.partner_id?.[1] || "", email: it.signer_email || "", signedAt: it.signing_date || null, mailSent: !!it.is_mail_sent } : null,
      client: cp ? { id: cp[0], name: cp[1] } : null,
    };
  });
}

// Partenaire du commercial (copie du contrat signé).
async function myPartnerId(session: odoo.OdooSession): Promise<number | null> {
  const u = await odoo.searchRead(session, "res.users", [["id", "=", session.uid]], ["partner_id"], 1).catch(() => []);
  return u[0]?.partner_id?.[0] ?? null;
}

export async function createRequest(session: odoo.OdooSession, t: SignTemplate, signer: SignContact, clientName: string, mode: "email" | "onsite"): Promise<number> {
  const me = await myPartnerId(session);
  const reference = `${t.name} - ${clientName}`;
  const vals: any = {
    template_id: t.id, reference, subject: `Signature requise : ${t.name}`,
    request_item_ids: [[0, 0, { partner_id: signer.id, role_id: t.roleId }]],
  };
  if (me && me !== signer.id) vals.cc_partner_ids = [[6, 0, [me]]];
  // Sur place : pas d'e-mail au client (il signe sur la tablette).
  const kwargs = mode === "onsite" ? { context: { no_sign_mail: true } } : {};
  return odoo.callMethod(session, "sign.request", "create", [vals], kwargs);
}

export class OnsiteUnavailable extends Error {}

// Lien de la page de signature Odoo (module wala_signature_flow).
export async function onsiteUrl(session: odoo.OdooSession, requestId: number): Promise<string> {
  try {
    const r: any = await odoo.callMethod(session, "wala.signature.flow", "flow_sign_onsite_url", [requestId]);
    if (!r?.url) throw new Error("Lien de signature introuvable");
    return `${odooBase(session)}${r.url}`;
  } catch (e: any) {
    if (odoo.isNetworkError(e)) throw e;
    if (/wala\.signature\.flow|does not exist|n'existe pas|not found/i.test(String(e?.message || e))) throw new OnsiteUnavailable();
    throw e;
  }
}
// Le module wala_signature_flow est-il installé ? (appel de test, sans demande)
export async function onsiteAvailable(session: odoo.OdooSession): Promise<boolean> {
  try { await odoo.callMethod(session, "wala.signature.flow", "flow_sign_onsite_url", [0]); return true; }
  catch (e) { if (odoo.isNetworkError(e)) throw e; return false; }
}

export async function resend(session: odoo.OdooSession, requestId: number) {
  await odoo.callMethod(session, "sign.request", "send_signature_accesses", [[requestId]]);
}
export async function cancelRequest(session: odoo.OdooSession, requestId: number) {
  await odoo.callMethod(session, "sign.request", "cancel", [[requestId]]);
}

// ── Contrat conseillé d'après le « Statut client » (res.partner.x_statut_client_id) ──
// Statut « Compagnon » → modèle « … - Compagnon 2026 » (jamais les variantes (v2), (v3)…).
// Comparaison souple : accents, casse, année, (vN), pluriel et une lettre d'écart
// (« Herbacée » ↔ « Herbacées », « Anthylide » ↔ « Anthyllide »).
const tplKey = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/\(.*?\)/g, " ").replace(/\b(19|20)\d\d\b/g, " ").replace(/[^a-z]+/g, " ").trim()
  .split(" ").filter(Boolean).map(w => w.length > 3 ? w.replace(/s$/, "") : w).join(" ");
function oneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 5) return false;
  let i = 0, j = 0, diff = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++diff > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return diff + (a.length - i) + (b.length - j) <= 1;
}
const tplRank = (name: string) => {
  const y = name.match(/\b(19|20)\d\d\b/g); const v = name.match(/\(v(\d+)\)/i);
  return (y ? Math.max(...y.map(Number)) : 0) * 100 + (v ? Number(v[1]) : 1);
};
export function suggestTemplate(templates: SignTemplate[], status: string): SignTemplate | null {
  const k = tplKey(status); if (!k) return null;
  const tail = (n: string) => { const i = n.lastIndexOf(" - "); return i > 0 ? n.slice(i + 3) : n; };
  // Jamais les variantes « (v2) », « (v3) »… : seulement le modèle de base.
  const hits = templates.filter(t => !/\(v\d+\)/i.test(t.name) && oneEdit(tplKey(tail(t.name)), k));
  // Plusieurs années : la plus récente.
  return hits.sort((a, b) => tplRank(b.name) - tplRank(a.name))[0] || null;
}
export async function loadClientStatus(session: odoo.OdooSession, clientId: number): Promise<string> {
  const r = await odoo.searchRead(session, "res.partner", [["id", "=", clientId]], ["x_statut_client_id"], 1).catch(() => []);
  const v = r[0]?.x_statut_client_id;
  return Array.isArray(v) ? String(v[1] || "") : "";
}
