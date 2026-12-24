// lib/perimes.ts
// Retour de produits périmés : un seul BC contenant les produits repris en
// quantité NÉGATIVE (la « réduction ») et les produits d'échange en positif,
// plus un mouvement de stock vers un emplacement rebut au nom du commercial.
//
// Tout passe par JSON-RPC avec la session du commercial — aucune route dédiée,
// aucun compte technique. Si Odoo refuse la création d'emplacement ou de
// réception faute de droits stock, le BC est quand même créé : c'est la partie
// qui compte, le rangement physique peut être fait par l'entrepôt.

import * as odoo from "@/lib/odoo";
import { FLOW_FIELD, hasFlowField } from "@/lib/flowFlag";
import { orderMeta } from "@/lib/orderOffers";
import * as db from "@/lib/localdb";

const MONTHS_FR = ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin",
  "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"];

// D'où vient le prix affiché sur une ligne de reprise — l'UI doit le montrer,
// un prix estimé ne doit jamais passer pour un prix facturé.
// "client" = prix catalogue actuel au tarif actuel du client (reprise sans lot, 24/12/2026).
export type PriceSource = "facture" | "catalogue" | "manuel" | "client";

export interface PerimeLine {
  product: any;
  qty: number;
  unitPrice: number;   // prix de reprise unitaire = prix payé × (1 − décote)
  basePrice: number;   // prix payé par le client, AVANT décote
  source: PriceSource;
  invoiceDate?: string;
  orderName?: string;   // commande d'origine, pour vérifier un prix douteux
  orderId?: number;     // id de cette commande, pour l'ouvrir dans Odoo
  suspicious?: boolean; // prix retrouvé incohérent avec le catalogue
  lot?: string;
  lotId?: number;       // id du lot Odoo EXISTANT — à réutiliser, pas à recréer
  deliveredQty?: number; // quantité réellement livrée de ce lot à ce client
  decotePct?: number;    // décote du barème (Statut client / réseau), ex. 20 — 24/12/2026
  paidGross?: number;    // prix unitaire de la ligne de la commande d'origine (avant remise)
  paidDiscount?: number; // remise de cette ligne, en %
}

// ── Barème par statut client ─────────────────────────────────────────────────
// Indexé sur res.partner.x_statut_client_id.
//
// ATTENTION au sens de la colonne « décote » : c'est un COEFFICIENT DE
// RESTITUTION, pas une remise. 0,8 = 80 % du prix payé rendu en valeur de reprise.
// Le tableau le prouve de lui-même : Partenaire vaut 0 avec le RSF le plus bas
// (5 %), Rose vaut 0,8 avec le plus haut (32,5 %) — la colonne monte avec le
// statut. Interprétée comme une remise, Partenaire deviendrait le statut le plus
// généreux, ce qui contredit tout le reste de la grille.
//
//   valeur de reprise = prix payé × taux
//   taux 0  →  aucune reprise (Partenaire)
export interface Bareme { taux: number; rsf: number }

export const BAREME_BY_STATUT: Record<string, Bareme> = {
  partenaire:         { taux: 0,   rsf: 0.05 },
  ambassadeur:        { taux: 0.8, rsf: 0.17 },
  compagnon:          { taux: 0.7, rsf: 0.13 },
  challenger:         { taux: 0.5, rsf: 0.08 },
  naturaliafranchise: { taux: 0.5, rsf: 0.15 },
  lvcfranchise:       { taux: 0.5, rsf: 0.15 },
  biocbon:            { taux: 0.5, rsf: 0.15 },
  sobio:              { taux: 0.5, rsf: 0.15 },
  leauvive:           { taux: 0.5, rsf: 0.15 },
  lcb:                { taux: 0.5, rsf: 0.15 },
  marcelfils:         { taux: 0.5, rsf: 0.15 },
  mybioshop:          { taux: 0.5, rsf: 0.15 },
  elsieambassadeur:   { taux: 0.8, rsf: 0.17 },
  elsiecompagnon:     { taux: 0.8, rsf: 0.13 },
  bourrache:          { taux: 0.5, rsf: 0.225 },
  calendula:          { taux: 0.5, rsf: 0.245 },
  anthyllide:         { taux: 0.7, rsf: 0.275 },
  prunelier:          { taux: 0.7, rsf: 0.295 },
  rose:               { taux: 0.8, rsf: 0.325 },
  // Autres orthographes vues dans la liste des décotes du 23/12/2026
  // (Rose 20 %, Prunelier 30 %, Calendula 50 %, Bourrache 50 %, Anthyllide 30 %,
  // Ambassadeur 20 %, Compagnon 30 %, Challenger 50 % — décote = 1 − taux).
  anthillide:         { taux: 0.7, rsf: 0.275 },
  campagnon:          { taux: 0.7, rsf: 0.13 },
};

// Statut inconnu → aucune reprise plutôt qu'un taux par défaut inventé. Une
// valeur de reprise fausse partirait en avoir sans que personne ne la remarque.
export const BAREME_INCONNU: Bareme = { taux: 0, rsf: 0 };

// Clé réduite aux lettres et chiffres : absorbe accents, casse, espaces,
// apostrophes droites ou typographiques et esperluettes.
// « Bio C'Bon », « bio c’bon », « BIO C BON » → « biocbon ».
export function statutKey(client: any): string {
  const v = client?.x_statut_client_id;
  const label = Array.isArray(v) ? String(v[1] || "") : "";
  return label.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function statutLabel(client: any): string {
  const v = client?.x_statut_client_id;
  return Array.isArray(v) ? String(v[1] || "") : "";
}

export function baremeFor(client: any): Bareme {
  return BAREME_BY_STATUT[statutKey(client)] || BAREME_INCONNU;
}

// ── Adhérent réseau (GC Bio : Marcel & Fils, SoBio, Bio c'Bon, LCB…) ─────────
// Pour les clients d'un réseau, le barème se lit sur res.partner.x_adherent_reseau_id
// (et non sur le Statut client). Le libellé est comparé souplement : accents,
// casse, « & » / « et », espaces, et nom du réseau contenu dans le libellé
// (« GC Bio - Marcel et Fils » → marcelfils).
export function reseauKey(label: string): string {
  return label.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/\bet\b/g, " ").replace(/[^a-z0-9]/g, "");
}
export function baremeForReseau(label: string): Bareme | null {
  const k = reseauKey(label);
  if (!k) return null;
  if (BAREME_BY_STATUT[k]) return BAREME_BY_STATUT[k];
  // Nom du réseau contenu dans le libellé : la clé la plus longue gagne.
  const hit = Object.keys(BAREME_BY_STATUT).filter(b => b.length >= 3 && k.includes(b)).sort((a, b) => b.length - a.length)[0];
  return hit ? BAREME_BY_STATUT[hit] : null;
}

// Adhérent réseau du client (sinon de sa maison mère). Gardé sur l'appareil
// pour l'usage hors ligne. "" = aucun réseau.
export async function loadAdherentReseau(session: odoo.OdooSession, client: any): Promise<string> {
  const key = `perime_reseau_${client.id}`;
  try {
    const ids = [client.id, ...(Array.isArray(client.parent_id) && client.parent_id[0] ? [client.parent_id[0]] : [])];
    const rows = await odoo.searchRead(session, "res.partner", [["id", "in", ids]], ["x_adherent_reseau_id"], 0);
    const label = (id: number) => { const v = rows.find((r: any) => r.id === id)?.x_adherent_reseau_id; return Array.isArray(v) ? String(v[1] || "") : ""; };
    const out = label(client.id) || (ids[1] ? label(ids[1]) : "");
    try { localStorage.setItem(key, out); } catch {}
    return out;
  } catch (e) {
    if (odoo.isNetworkError(e)) { try { return localStorage.getItem(key) || ""; } catch {} }
    return "";
  }
}

// Barème retenu : celui de l'Adhérent réseau s'il est au barème, sinon le Statut client.
export function resolveBareme(client: any, reseau: string): { bareme: Bareme; source: "reseau" | "statut"; label: string } {
  const r = reseau ? baremeForReseau(reseau) : null;
  if (r) return { bareme: r, source: "reseau", label: reseau };
  return { bareme: baremeFor(client), source: "statut", label: statutLabel(client) };
}

// Valeur de reprise unitaire.
//
// `source` compte : quand le prix vient d'une facture, il est DÉJÀ net de la
// remise réellement consentie — réappliquer le RSF le décompterait deux fois.
// Le RSF ne sert que de repli, pour estimer ce que le client a payé quand on
// n'a pas retrouvé le lot et qu'on part du prix catalogue.
export function reprisePrice(basePrice: number, b: Bareme, source: PriceSource): number {
  const paid = source === "facture" || source === "client" ? basePrice : basePrice * (1 - b.rsf);
  // Arrondi au centime : ce prix part tel quel dans price_unit d'une ligne de
  // vente. Un 12,11136 € non arrondi produit des écarts de centimes à la facture
  // et s'affiche mal partout.
  return Math.max(0, Math.round(paid * b.taux * 100) / 100);
}

// ── Prix réellement payé par le client, retrouvé par le numéro de lot ────────
// Le lot vit sur stock.move.line, le prix négocié sur sale.order.line. Le pont
// entre les deux est stock.move.sale_line_id.
//
// Renvoie null si ce lot n'a jamais été livré à ce client : l'appelant bascule
// alors sur le prix catalogue, en le signalant.
export async function findPaidPriceByLot(
  session: odoo.OdooSession,
  clientIds: number | number[],
  productId: number,
  lot: string,
): Promise<{ netUnit: number; gross: number; discount: number; date: string; orderName: string; orderId?: number; lotId: number } | null> {
  const wanted = normalizeLot(lot);
  if (!wanted) return null;

  const family = Array.isArray(clientIds) ? clientIds : [clientIds];
  const mls = await odoo.searchRead(session, "stock.move.line",
    [["picking_id.partner_id", "child_of", family],
     ["picking_id.picking_type_id.code", "=", "outgoing"],
     ["product_id", "=", productId],
     ["state", "=", "done"],
     ["lot_id", "!=", false]],
    ["product_id", "lot_id", "move_id", "date"], 200, "date desc");

  // Comparaison normalisée côté JS : le `ilike` d'Odoo ne sait pas ignorer les
  // espaces internes, « AB 123 » doit pourtant retrouver « AB123 ».
  const hits = mls.filter((m: any) => normalizeLot(m.lot_id?.[1] || "") === wanted);
  if (!hits.length) return null;

  const prices = await resolveNetPrices(session, hits.map((h: any) => h.move_id?.[0]));
  for (const h of hits) {          // déjà triés du plus récent au plus ancien
    const p = prices.get(h.move_id?.[0]);
    if (p) return { netUnit: p.netUnit, gross: p.gross, discount: p.discount, date: String(h.date || "").slice(0, 10), orderName: p.orderName, orderId: p.orderId, lotId: h.lot_id?.[0] };
  }
  return null;
}

// Prix unitaire net (remise déduite) de la ligne de vente à l'origine de chaque
// mouvement. Le pont stock → vente est stock.move.sale_line_id.
export interface PaidLine { netUnit: number; gross: number; discount: number; orderName: string; orderId?: number }

async function resolveNetPrices(
  session: odoo.OdooSession,
  moveIds: (number | undefined)[],
): Promise<Map<number, PaidLine>> {
  const out = new Map<number, PaidLine>();
  const ids = Array.from(new Set(moveIds.filter((v): v is number => !!v)));
  if (!ids.length) return out;

  const moves = await odoo.searchRead(session, "stock.move",
    [["id", "in", ids]], ["id", "sale_line_id"], ids.length);
  const saleLineIds = Array.from(new Set(
    moves.map((m: any) => m.sale_line_id?.[0]).filter(Boolean)));
  if (!saleLineIds.length) return out;

  // order_id : le n° de commande est indispensable pour vérifier un prix suspect
  // (un testeur « payé 234,62 € » doit pouvoir être retracé en un clic).
  const sols = await odoo.searchRead(session, "sale.order.line",
    [["id", "in", saleLineIds]],
    ["id", "price_unit", "discount", "price_subtotal", "product_uom_qty", "order_id"],
    saleLineIds.length);
  const bySol = new Map<number, any>(sols.map((s: any) => [s.id, s]));

  for (const m of moves) {
    const sol = m.sale_line_id?.[0] ? bySol.get(m.sale_line_id[0]) : null;
    if (!sol) continue;

    // Prix payé = prix unitaire de la ligne × (1 − remise de la ligne) : exactement
    // ce qu'affiche la commande dans Odoo (ex. 10,24 € −17 % = 8,50 €).
    //
    // Repli sur sous-total ÷ quantité seulement quand le prix unitaire est
    // incohérent : certaines commandes portent le TOTAL de la ligne dans price_unit
    // (un testeur ressorti à 234,62 € au lieu de quelques euros).
    const qty = Number(sol.product_uom_qty) || 0;
    const subtotal = Number(sol.price_subtotal) || 0;
    let gross = Number(sol.price_unit) || 0;
    const discount = Number(sol.discount) || 0;
    const fromLine = gross * (1 - discount / 100);
    const fromSub = qty > 0 ? subtotal / qty : fromLine;
    let netUnit = fromLine;
    if (qty > 1 && fromSub > 0 && fromLine > fromSub * 1.5) {
      netUnit = fromSub;
      gross = discount < 100 ? fromSub / (1 - discount / 100) : fromSub;
    }

    out.set(m.id, {
      netUnit: Math.round(netUnit * 100) / 100,
      gross: Math.round(gross * 100) / 100, discount,
      orderName: String(sol.order_id?.[1] || ""),
      orderId: sol.order_id?.[0],
    });
  }
  return out;
}

// Un prix retrouvé très supérieur au prix catalogue du produit est douteux :
// ligne de vente mal rattachée au mouvement, ou prix exprimé pour un carton.
// On ne l'applique pas en silence.
export function isPaidPriceSuspicious(netUnit: number, lstPrice: number): boolean {
  if (!lstPrice || lstPrice <= 0) return false;
  return netUnit > lstPrice * 2.5;
}

// ── Cache des lots livrés, pour la recherche hors ligne ──────────────────────
// Rempli à l'ouverture de l'écran quand le réseau est là. Un client jamais ouvert
// en ligne n'aura donc pas ses lots — même limite que les favoris et le CA, et
// l'écran le dit plutôt que de laisser croire que le lot n'existe pas.
const LOTS_LIMIT = 400;

export async function cacheClientLots(
  session: odoo.OdooSession,
  clientId: number,
  family: number[],
): Promise<number> {
  const mls = await readMoveLines(session,
    [["picking_id.partner_id", "child_of", family],
     ["picking_id.picking_type_id.code", "=", "outgoing"],
     ["state", "=", "done"],
     ["lot_id", "!=", false]]);
  if (!mls.length) { await db.kvSet(db.STORES.favorites, `lots-${clientId}`, []); return 0; }
  const returned = await alreadyReturned(session, family, Array.from(new Set(mls.map(r => r.lot_id?.[0]).filter(Boolean))) as number[]);
  const hits = await buildLotHits(session, mls, LOTS_LIMIT, returned);
  await db.kvSet(db.STORES.favorites, `lots-${clientId}`, hits);
  return hits.length;
}

export async function searchCachedLots(clientId: number, query: string): Promise<LotHit[]> {
  const all = (await db.kvGet<LotHit[]>(db.STORES.favorites, `lots-${clientId}`)) || [];
  const q = normalizeLot(query);
  if (!q) return [];
  // Comme en ligne : lot, puis code (si chiffres), puis nom de l'article.
  const t = query.trim().toLowerCase();
  const hasDigit = /\d/.test(t);
  const out: LotHit[] = [];
  for (const h of all) {
    const match = normalizeLot(h.lot).includes(q) ? "lot"
      : hasDigit && String(h.product?.default_code || "").toLowerCase().includes(t) ? "code"
      : String(h.product?.name || "").toLowerCase().includes(t) ? "name" : null;
    if (match) out.push({ ...h, match });
  }
  return out;
}

// ── Périmètre client ─────────────────────────────────────────────────────────
// Un même client existe souvent sous PLUSIEURS fiches res.partner : la société,
// ses adresses de livraison, et parfois de vrais doublons créés par import (deux
// fiches sœurs portant le même code). `child_of` seul ne couvre que la première
// famille — une livraison partie sur la fiche jumelle reste invisible.
//
// On élargit donc au CODE CLIENT (`ref`), qui est la clé métier commune aux
// doublons, puis on applique child_of sur toute la famille obtenue.
export async function resolveClientFamily(
  session: odoo.OdooSession,
  client: any,
): Promise<number[]> {
  const ids = new Set<number>([client.id]);
  if (client.parent_id?.[0]) ids.add(client.parent_id[0]);
  const ref = String(client.ref || "").trim();
  if (ref) {
    try {
      const twins = await odoo.searchRead(session, "res.partner",
        [["ref", "=", ref], ["active", "=", true]], ["id"], 20);
      for (const t of twins) ids.add(t.id);
    } catch { /* on garde au moins la fiche courante */ }
  }
  return Array.from(ids);
}

// ── Recherche PAR NUMÉRO DE LOT ──────────────────────────────────────────────
// Le geste terrain : le commercial lit le lot sur le pot périmé et le tape. On
// remonte le produit ET le prix payé en une fois, sans qu'il ait à identifier la
// référence lui-même.
//
// Bornée aux lots réellement livrés À CE CLIENT : un lot vendu ailleurs n'a pas
// à apparaître, et ça garde la requête légère.
export interface LotHit {
  product: any;
  lot: string;
  lotId: number;
  deliveredQty: number;
  netUnit: number | null;   // null = ligne de vente introuvable
  paidGross?: number;       // prix unitaire de la ligne d'origine, avant remise
  paidDiscount?: number;    // remise de cette ligne, en %
  date: string;
  orderName: string;
  orderId?: number;
  match?: "lot" | "code" | "name";   // trouvé par le n° de lot, le code ou le nom de l'article
}

export async function searchDeliveredLots(
  session: odoo.OdooSession,
  clientIds: number | number[],
  query: string,
  limit = 20,
): Promise<LotHit[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  // child_of sur TOUTE la famille de fiches (société, adresses de livraison et
  // doublons partageant le même code) — voir resolveClientFamily.
  const family = Array.isArray(clientIds) ? clientIds : [clientIds];
  // picking_type_id.code = outgoing : SANS ce filtre, nos propres transferts de
  // rebut — qui portent le même client et le même lot — ressortaient comme des
  // livraisons, avec un prix inconnu et une quantité livrée gonflée.
  const base = [["picking_id.partner_id", "child_of", family],
    ["picking_id.picking_type_id.code", "=", "outgoing"],
    ["state", "=", "done"],
    ["lot_id", "!=", false]];
  // Recherche dans les BL du client : par n° de LOT, puis par CODE article (si
  // la saisie contient des chiffres), puis par NOM d'article (21/12/2026).
  const hasDigit = /\d/.test(q);
  const [byLot, byCode, byName] = await Promise.all([
    readMoveLines(session, [...base, ["lot_id.name", "ilike", q]]),
    hasDigit ? readMoveLines(session, [...base, ["product_id.default_code", "ilike", q]]) : Promise.resolve([] as any[]),
    readMoveLines(session, [...base, ["product_id.name", "ilike", q]]),
  ]);
  const seenMl = new Set<number>();
  const mls: any[] = [];
  for (const [rows, match] of [[byLot, "lot"], [byCode, "code"], [byName, "name"]] as const)
    for (const r of rows) if (!seenMl.has(r.id)) { seenMl.add(r.id); mls.push({ ...r, _match: match }); }
  if (!mls.length) return [];
  const lotIds = Array.from(new Set(mls.map(r => r.lot_id?.[0]).filter(Boolean))) as number[];
  const returned = await alreadyReturned(session, family, lotIds);
  // Recherche par article : un même produit peut avoir beaucoup de lots livrés.
  return buildLotHits(session, mls, byCode.length || byName.length ? Math.max(limit, 80) : limit, returned);
}

// Où ce lot a-t-il été livré, tous clients confondus ? Sert au diagnostic quand
// la recherche bornée au client ne donne rien : soit il est parti ailleurs, soit
// il est chez une fiche voisine (autre adresse, autre société du groupe).
export interface LotRecipient { id: number; name: string; ref: string }

export interface LotDiagnosis {
  // Fiches PORTANT LE NOM DU CLIENT qui ont reçu ce lot — la seule chose utile :
  // « est-ce une autre fiche de mon client ? »
  sameName: LotRecipient[];
  // Le lot figure sur une livraison NON validée pour ce client.
  pendingStates: string[];
  // Nombre total de livraisons validées de ce lot, tous clients confondus.
  totalDeliveries: number;
}

// Diagnostic ciblé. Lister les destinataires d'un lot de production n'apprend
// rien : il part chez des centaines de clients, et un échantillon arbitraire de
// six noms (les premiers par ordre alphabétique) induit en erreur.
export async function diagnoseLot(
  session: odoo.OdooSession,
  query: string,
  clientName: string,
  family: number[],
): Promise<LotDiagnosis> {
  const q = query.trim();
  const out: LotDiagnosis = { sameName: [], pendingStates: [], totalDeliveries: 0 };

  // 1. Des fiches portant le même nom que le client ont-elles reçu ce lot ?
  try {
    const rows = await odoo.searchRead(session, "stock.move.line",
      [["state", "=", "done"], ["lot_id.name", "ilike", q],
       ["picking_id.picking_type_id.code", "=", "outgoing"],
       ["picking_id.partner_id.name", "ilike", clientName]],
      ["picking_id"], 100, "date desc");
    const pids = Array.from(new Set(rows.map((r: any) => r.picking_id?.[0]).filter(Boolean)));
    if (pids.length) {
      const pickings = await odoo.searchRead(session, "stock.picking",
        [["id", "in", pids]], ["partner_id"], pids.length);
      const partnerIds = Array.from(new Set(
        pickings.map((p: any) => p.partner_id?.[0]).filter(Boolean)));
      if (partnerIds.length) {
        const partners = await odoo.searchRead(session, "res.partner",
          [["id", "in", partnerIds]], ["id", "name", "ref"], partnerIds.length);
        out.sameName = partners.map((p: any) => ({
          id: p.id, name: String(p.name || ""), ref: String(p.ref || ""),
        }));
      }
    }
  } catch { /* diagnostic best effort */ }

  // 2. Le lot est-il sur une livraison de CE client encore non validée ? C'est le
  //    cas le plus fréquent quand le commercial « le voit dans une commande ».
  try {
    const pending = await odoo.searchRead(session, "stock.move.line",
      [["state", "!=", "done"], ["lot_id.name", "ilike", q],
       ["picking_id.partner_id", "child_of", family]],
      ["state"], 20);
    out.pendingStates = Array.from(new Set(pending.map((p: any) => String(p.state))));
  } catch { /* idem */ }

  // 3. Volume total, pour dire si le lot est largement diffusé.
  try {
    const all = await odoo.searchRead(session, "stock.move.line",
      [["state", "=", "done"], ["lot_id.name", "ilike", q]], ["id"], 500);
    out.totalDeliveries = all.length;
  } catch { /* idem */ }

  return out;
}

// Le lot existe-t-il dans Odoo, indépendamment du client ? Sert uniquement à
// écrire un message utile : « inconnu dans Odoo » et « jamais livré à ce
// client » appellent des réactions très différentes du commercial.
export async function lotExistsAnywhere(
  session: odoo.OdooSession,
  query: string,
): Promise<boolean> {
  // Le modèle a été renommé stock.production.lot → stock.lot en Odoo 17.
  for (const model of ["stock.lot", "stock.production.lot"]) {
    try {
      const r = await odoo.searchRead(session, model, [["name", "ilike", query.trim()]], ["id"], 1);
      return r.length > 0;
    } catch (e) {
      if (odoo.isNetworkError(e)) throw e;
      // Modèle inexistant sur cette version → on tente l'autre nom.
    }
  }
  return false;
}

// stock.move.line : la quantité réalisée s'appelle `quantity` en Odoo 17 et
// `qty_done` en 16. Demander un champ inexistant fait échouer TOUTE la requête,
// d'où la tentative puis le repli. La valeur est normalisée en `_qty`.
async function readMoveLines(session: odoo.OdooSession, domain: any[]): Promise<any[]> {
  const base = ["product_id", "lot_id", "move_id", "date"];
  try {
    const rows = await odoo.searchRead(session, "stock.move.line",
      [...domain], [...base, "quantity"], 200, "date desc");
    return rows.map((r: any) => ({ ...r, _qty: Number(r.quantity) || 0 }));
  } catch (e) {
    if (odoo.isNetworkError(e)) throw e;
    const rows = await odoo.searchRead(session, "stock.move.line",
      [...domain], [...base, "qty_done"], 200, "date desc");
    return rows.map((r: any) => ({ ...r, _qty: Number(r.qty_done) || 0 }));
  }
}

// Quantités DÉJÀ reprises pour ce client, par (produit, lot). Sans ça, on
// pourrait reprendre dix fois le même lot de cinq unités.
async function alreadyReturned(
  session: odoo.OdooSession,
  family: number[],
  lotIds: number[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!lotIds.length) return out;
  try {
    const rows = await readMoveLines(session,
      [["picking_id.partner_id", "child_of", family],
       ["picking_id.picking_type_id.code", "=", "incoming"],
       ["state", "=", "done"],
       ["lot_id", "in", lotIds]]);
    for (const r of rows) {
      const pid = r.product_id?.[0];
      const lot = String(r.lot_id?.[1] || "");
      if (!pid || !lot) continue;
      const key = `${pid}|${normalizeLot(lot)}`;
      out.set(key, (out.get(key) || 0) + (r._qty || 0));
    }
  } catch { /* best effort : sans info, on ne bloque pas */ }
  return out;
}

async function buildLotHits(
  session: odoo.OdooSession,
  mls: any[],
  limit: number,
  returned?: Map<string, number>,
): Promise<LotHit[]> {

  // Un même lot a pu partir en plusieurs livraisons : on garde la plus récente,
  // c'est elle qui porte le prix le plus représentatif.
  const seen = new Map<string, any>();
  for (const m of mls) {
    const pid = m.product_id?.[0];
    const lot = String(m.lot_id?.[1] || "");
    if (!pid || !lot) continue;
    const key = `${pid}|${normalizeLot(lot)}`;
    const prev = seen.get(key);
    if (prev) {
      // Plusieurs livraisons du même lot : on cumule les quantités, sinon le
      // plafond de reprise serait celui d'une seule expédition.
      prev._total = (prev._total || prev._qty || 0) + (m._qty || 0);
      continue;
    }
    if (seen.size >= limit) continue;
    seen.set(key, { ...m, _total: m._qty || 0 });
  }
  const rows = Array.from(seen.values());

  const [prices, products] = await Promise.all([
    resolveNetPrices(session, rows.map(r => r.move_id?.[0])),
    odoo.searchRead(session, "product.product",
      [["id", "in", Array.from(new Set(rows.map(r => r.product_id[0])))]],
      ["id", "name", "default_code", "lst_price", "product_tmpl_id"], 0),
  ]);
  const byProduct = new Map<number, any>(products.map((p: any) => [p.id, p]));

  return rows
    .map(r => {
      const product = byProduct.get(r.product_id[0]);
      if (!product) return null;
      const p = prices.get(r.move_id?.[0]);
      return {
        product,
        lot: String(r.lot_id[1]),
        lotId: r.lot_id[0],
        // Reprenable = livré − déjà repris.
        deliveredQty: Math.max(0, (Number(r._total) || 0)
          - (returned?.get(`${r.product_id[0]}|${normalizeLot(String(r.lot_id[1]))}`) || 0)),
        netUnit: p ? p.netUnit : null,
        paidGross: p?.gross,
        paidDiscount: p?.discount,
        date: String(r.date || "").slice(0, 10),
        orderName: p?.orderName || "",
        orderId: p?.orderId,
        match: r._match,
      } as LotHit;
    })
    .filter((x): x is LotHit => x !== null);
}

// ── Articles livrés au client, SANS lot (24/12/2026) ─────────────────────────
// Les DC ne saisissent jamais de n° de lot : ils cherchent l'article par nom ou
// par code. Pour chaque article : total livré sur TOUTES les livraisons validées
// du client, moins tout ce qui est déjà revenu (reprises précédentes, retours —
// réceptions du client non annulées, en attente comprises), = reprenable.
export interface DeliveredProduct {
  product: any;
  delivered: number;
  returned: number;
  deliveredQty: number;   // reprenable = livré − déjà repris
}

async function readMoves(session: odoo.OdooSession, domain: any[]): Promise<{ pid: number; qty: number }[]> {
  const map = (rows: any[], f: string) => rows.map((r: any) => ({ pid: r.product_id?.[0], qty: Number(r[f]) || 0 })).filter(r => r.pid);
  try {
    return map(await odoo.searchRead(session, "stock.move", domain, ["product_id", "quantity"], 10000), "quantity");
  } catch (e) {
    if (odoo.isNetworkError(e)) throw e;
    return map(await odoo.searchRead(session, "stock.move", domain, ["product_id", "product_uom_qty"], 10000), "product_uom_qty");
  }
}

export async function loadDeliveredProducts(
  session: odoo.OdooSession,
  clientId: number,
  family: number[],
): Promise<DeliveredProduct[]> {
  const [out, back] = await Promise.all([
    readMoves(session, [["picking_id.partner_id", "child_of", family],
      ["picking_id.picking_type_id.code", "=", "outgoing"], ["state", "=", "done"]]),
    readMoves(session, [["picking_id.partner_id", "child_of", family],
      ["picking_id.picking_type_id.code", "=", "incoming"], ["state", "!=", "cancel"]]),
  ]);
  const sum = (rows: { pid: number; qty: number }[]) => {
    const m = new Map<number, number>();
    for (const r of rows) m.set(r.pid, (m.get(r.pid) || 0) + r.qty);
    return m;
  };
  const deliv = sum(out), ret = sum(back);
  const ids = Array.from(deliv.keys());
  const products: any[] = ids.length ? await odoo.callMethod(session, "product.product", "search_read", [], {
    domain: [["id", "in", ids]], fields: ["id", "name", "default_code", "lst_price", "product_tmpl_id", "active"],
    context: { active_test: false } }) : [];
  const hits = products.map(p => {
    const d = deliv.get(p.id) || 0, r = ret.get(p.id) || 0;
    return { product: p, delivered: d, returned: r, deliveredQty: Math.max(0, d - r) };
  }).filter(h => h.delivered > 0);
  try { await db.kvSet(db.STORES.favorites, `delivered-${clientId}`, hits); } catch {}
  return hits;
}

export async function cachedDeliveredProducts(clientId: number): Promise<DeliveredProduct[] | null> {
  try { return (await db.kvGet<DeliveredProduct[]>(db.STORES.favorites, `delivered-${clientId}`)) || null; }
  catch { return null; }
}

// Filtre local : code (si la saisie contient des chiffres) puis nom, sans accents.
export function filterDelivered(all: DeliveredProduct[], query: string): DeliveredProduct[] {
  const fold = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const q = fold(query.trim());
  if (q.length < 2) return [];
  const words = q.split(/\s+/).filter(Boolean);
  const hasDigit = /\d/.test(q);
  const byCode = (a: DeliveredProduct, b: DeliveredProduct) =>
    String(a.product.default_code || "").localeCompare(String(b.product.default_code || ""), "fr", { numeric: true });
  const code = hasDigit ? all.filter(h => fold(String(h.product.default_code || "")).includes(q)).sort(byCode) : [];
  const seen = new Set(code.map(h => h.product.id));
  const name = all.filter(h => !seen.has(h.product.id) && words.every(w => fold(String(h.product.name || "")).includes(w))).sort(byCode);
  return [...code, ...name].slice(0, 60);
}

// ── « Enregistrer, échanger plus tard » : reprise gardée SUR L'APPAREIL ──────
// (24/12/2026) Rien n'est créé dans Odoo — ni devis, ni transfert de rebut —
// tant que l'échange (ou l'avoir) n'est pas fait. Propre à l'utilisateur connecté.
export interface SavedReprise {
  id: string;
  clientId: number;
  clientName: string;
  createdAt: string;      // ISO
  returns: PerimeLine[];
  exchanges?: ExchangeLine[];   // échange déjà commencé, repris tel quel
  value: number;          // valeur reprise (décote appliquée)
}
const savedKey = (session: odoo.OdooSession) => `reprises-later-${session.uid}`;
async function allSaved(session: odoo.OdooSession): Promise<SavedReprise[]> {
  try { return (await db.kvGet<SavedReprise[]>(db.STORES.favorites, savedKey(session))) || []; } catch { return []; }
}
export async function listSavedReprises(session: odoo.OdooSession, clientId: number): Promise<SavedReprise[]> {
  return (await allSaved(session)).filter(r => r.clientId === clientId);
}
export async function saveReprise(session: odoo.OdooSession, r: SavedReprise): Promise<void> {
  const all = (await allSaved(session)).filter(x => x.id !== r.id);
  await db.kvSet(db.STORES.favorites, savedKey(session), [r, ...all]);
}
export async function deleteSavedReprise(session: odoo.OdooSession, id: string): Promise<void> {
  await db.kvSet(db.STORES.favorites, savedKey(session), (await allSaved(session)).filter(x => x.id !== id));
}

// Un lot saisi « ab-123 » doit retrouver « AB-123 ».
export function normalizeLot(s: string): string {
  return String(s || "").trim().toUpperCase().replace(/\s+/g, "");
}

export interface ExchangeLine {
  product: any;
  qty: number;
  unitPrice: number;
}

// Nom de l'emplacement : « Rebut Caroline 2026 Mars ».
export function rebutLocationName(repName: string, d = new Date()): string {
  const clean = (repName || "Commercial").trim().replace(/\s+/g, " ");
  return `Rebut ${clean} ${d.getFullYear()} ${MONTHS_FR[d.getMonth()]}`;
}

// Cherche l'emplacement du mois, le crée s'il manque. Renvoie null si le
// commercial n'a pas les droits stock (AccessError) — le flux continue sans.
// Renvoie l'id, ou une erreur EXPLICITE. Ne jamais renvoyer null muet : attribuer
// à tort un échec aux « droits manquants » envoie sur une fausse piste.
// Type de l'emplacement rebut. NE PAS mettre "internal" :
//
//   internal  → compte dans le stock disponible ET dans la valorisation au bilan.
//               Les périmés deviendraient du stock vendable, réservables sur une
//               commande, et gonfleraient l'inventaire comptable.
//   inventory → « perte d'inventaire ». Emplacement virtuel : sort de la
//               valorisation et du stock disponible, tout en gardant la traçabilité
//               complète (produit, lot, date, client d'origine, commercial).
//
// C'est la sémantique correcte d'une mise au rebut. Si la comptabilité préfère
// tenir physiquement les périmés avant destruction, repasser à "internal" et
// prévoir un stock.scrap derrière — mais c'est un arbitrage à valider avec eux.
const REBUT_USAGE = "inventory";

export async function resolveRebutLocation(
  session: odoo.OdooSession,
  repName: string,
): Promise<{ id: number } | { error: string }> {
  const name = rebutLocationName(repName);
  try {
    // Sans filtre sur usage : si l'emplacement a été créé en "internal" par une
    // version précédente, on le retrouve quand même pour ne pas en faire un second.
    // scrap_location (« Est un emplacement de rebut ? ») n'existe pas sur toutes
    // les versions d'Odoo : le LIRE faisait échouer toute la recherche (« Invalid
    // field 'scrap_location' on 'stock.location' ») et aucun transfert n'était créé.
    let hasScrapField = true;
    let found: any[];
    try {
      found = await odoo.searchRead(session, "stock.location",
        [["name", "=", name]], ["id", "usage", "scrap_location"], 1);
    } catch (e) {
      if (odoo.isNetworkError(e)) throw e;
      hasScrapField = false;
      found = await odoo.searchRead(session, "stock.location",
        [["name", "=", name]], ["id", "usage"], 1);
    }

    if (found.length) {
      const loc = found[0];
      // AUTO-RÉPARATION. Un emplacement rebut resté en "internal" fait compter les
      // périmés dans le stock disponible et dans la valorisation. Le corriger ici
      // évite d'avoir à le refaire à la main pour chaque commercial, chaque mois.
      if (loc.usage !== REBUT_USAGE || (hasScrapField && !loc.scrap_location)) {
        try {
          await odoo.write(session, "stock.location", [loc.id],
            hasScrapField ? { usage: REBUT_USAGE, scrap_location: true } : { usage: REBUT_USAGE });
        } catch (e: any) {
          // Odoo refuse de changer le type d'un emplacement qui contient encore
          // du stock. Il faut le vider avant — on le dit explicitement.
          return { error: `l'emplacement « ${name} » est encore en « interne » et Odoo refuse de le convertir `
            + `(${e?.message || "erreur inconnue"}). Vide-le dans Odoo — Stock → Ajustements d'inventaire, `
            + `mets les quantités à 0 pour cet emplacement — puis relance.` };
        }
      }
      return { id: loc.id };
    }

    // Parent : la branche « Rebut » si elle existe, sinon on crée à la racine.
    let parentId: number | null = null;
    const rebut = await odoo.searchRead(session, "stock.location",
      [["name", "=", "Rebut"]], ["id"], 1);
    if (rebut.length) parentId = rebut[0].id;

    const base = {
      name,
      usage: REBUT_USAGE,
      ...(parentId ? { location_id: parentId } : {}),
    };
    // scrap_location : la case « Est un emplacement de rebut ? » d'Odoo. Elle
    // marque l'emplacement comme destination de mise au rebut, ce qui le sort des
    // flux de réapprovisionnement et le rend explicite en inventaire.
    let id: number;
    if (!hasScrapField) {
      id = await odoo.create(session, "stock.location", base);
    } else {
      try {
        id = await odoo.create(session, "stock.location", { ...base, scrap_location: true });
      } catch (e) {
        if (odoo.isNetworkError(e)) throw e;
        // Champ absent sur cette version : l'emplacement reste valable sans.
        id = await odoo.create(session, "stock.location", base);
      }
    }
    return { id };
  } catch (e: any) {
    return { error: `emplacement « ${name} » : ${e?.message || "erreur inconnue"}` };
  }
}

// Textes du transfert de rebut (origine, note, libellé de chaque ligne) — les
// mêmes que l'app crée le transfert elle-même ou que le module Odoo le fasse.
type RebutOpts = {
  clientId: number; clientName: string; clientRef?: string; repName: string;
  lines: PerimeLine[]; localRef: string; orderName?: string;
};
function rebutTexts(opts: RebutOpts): { origin: string; note: string; labels: string[] } {
  const dateStr = new Date().toLocaleDateString("fr-FR");
  // origin = « Document d'origine » d'Odoo : c'est LE champ qu'un gestionnaire
  // regarde et qui est indexé dans la recherche. On y met le n° de BC, et la
  // clé locale derrière pour l'anti-doublon.
  const origin = [opts.orderName, `Retour périmés`, opts.localRef].filter(Boolean).join(" · ");
  const note = [
    `RETOUR PÉRIMÉS`,
    `Client : ${opts.clientName}${opts.clientRef ? ` (${opts.clientRef})` : ""}`,
    `Commercial : ${opts.repName}`,
    `Date de reprise : ${dateStr}`,
    opts.orderName ? `Échange : BC ${opts.orderName}` : `Échange : BC en attente`,
    ``,
    `Produits repris :`,
    ...opts.lines.map(l =>
      `• ${l.product.name}${l.lot ? ` — lot ${l.lot}` : ""} × ${l.qty}`
      + ` — ${l.source === "facture" ? "payé" : l.source === "client" ? "prix client" : "estimé"} ${l.basePrice.toFixed(2)} €`
      + ` → reprise ${l.unitPrice.toFixed(2)} €`),
  ].join("\n");
  // Le libellé de ligne porte lot + BC + date : dans l'entrepôt, on lit la
  // ligne du mouvement, pas la note du transfert.
  const labels = opts.lines.map(l => {
    const parts = [l.product.name];
    if (l.lot) parts.push(`lot ${l.lot}`);
    parts.push(`retour périmé ${opts.clientName}`);
    if (opts.orderName) parts.push(`éch. ${opts.orderName}`);
    parts.push(dateStr);
    return parts.join(" — ");
  });
  return { origin, note, labels };
}

// Module Odoo « Import de commandes clients par Claude » 1.54+ : il crée
// l'emplacement rebut du mois ET le transfert avec ses propres droits — les
// commerciaux n'ont pas les droits Inventaire. null = module absent ou plus
// ancien (l'app fait alors le travail elle-même, comme avant).
async function rebutViaModule(
  session: odoo.OdooSession, opts: RebutOpts,
): Promise<{ id: number; name: string; warning?: string } | { error: string } | null> {
  const { origin, note, labels } = rebutTexts(opts);
  try {
    const r: any = await odoo.callMethod(session, "flow.rebut", "flow_rebut_transfer", [
      rebutLocationName(opts.repName), opts.clientId, origin, opts.localRef, note,
      opts.lines.map((l, i) => ({ product_id: l.product.id, qty: l.qty, label: labels[i], lot: l.lot || null, lot_id: l.lotId || null })),
    ]);
    return { id: r.id, name: r.name, ...(r.warning ? { warning: r.warning } : {}) };
  } catch (e: any) {
    if (odoo.isNetworkError(e)) throw e;
    const msg = String(e?.message || e);
    if (/flow\.rebut|flow_rebut_transfer|does not exist|n'existe pas|not found/i.test(msg)) return null;
    return { error: `transfert : ${msg}` };
  }
}

// Réception des produits repris vers l'emplacement rebut.
// `localRef` sert de clé anti-doublon : on ne crée rien si un picking porte déjà
// cette origine (rejeu de la file de synchro après coupure réseau).
export async function createRebutPicking(
  session: odoo.OdooSession,
  opts: {
    clientId: number; clientName: string; clientRef?: string; repName: string;
    locationId: number; lines: PerimeLine[]; localRef: string;
    orderName?: string;   // n° du BC d'échange, pour le lien croisé
  },
): Promise<{ id: number; name: string; warning?: string } | { error: string }> {
  try {
    // `ilike` et non `=` : origin contient aussi le n° de BC, mais la clé
    // d'idempotence doit rester retrouvable dedans.
    const existing = await odoo.searchRead(session, "stock.picking",
      [["origin", "ilike", opts.localRef]], ["id", "name"], 1);
    if (existing.length) return { id: existing[0].id, name: existing[0].name };

    const types = await odoo.searchRead(session, "stock.picking.type",
      [["code", "=", "incoming"]], ["id", "default_location_src_id"], 1);
    if (!types.length) return { error: "aucun type d'opération « réception » trouvé dans Odoo" };

    // Emplacement SOURCE. Obligatoire sur stock.move : sans lui, Odoo refuse la
    // création (« un champ obligatoire n'est pas défini — Source Location »).
    // Pour une reprise, la marchandise vient de chez le client.
    const srcId = await resolveCustomerLocation(session, opts.clientId, types[0].default_location_src_id?.[0]);
    if (!srcId) return { error: "emplacement source (client) introuvable" };

    // product_uom est lui aussi requis : un create brut ne déclenche pas les
    // onchange qui le rempliraient depuis le produit.
    const uoms = await odoo.searchRead(session, "product.product",
      [["id", "in", Array.from(new Set(opts.lines.map(l => l.product.id)))]],
      ["id", "uom_id"], 0);
    const uomByProduct = new Map<number, number>(
      uoms.map((p: any) => [p.id, p.uom_id?.[0]]).filter((e: any) => e[1]));

    const { origin, note, labels } = rebutTexts(opts);

    // user_id = le commercial connecté. Sans ce champ, le seul moyen de savoir qui
    // a fait la reprise serait de lire le NOM de l'emplacement — impossible à
    // exploiter proprement dans un tableau croisé. Avec lui, « regrouper par
    // Responsable » fonctionne nativement dans Odoo.
    const pickingVals: any = {
      partner_id: opts.clientId,
      picking_type_id: types[0].id,
      location_id: srcId,
      location_dest_id: opts.locationId,
      user_id: session.uid,
      origin,
      note,
    };
    let pickingId: number;
    try {
      pickingId = await odoo.create(session, "stock.picking", pickingVals);
    } catch (e) {
      if (odoo.isNetworkError(e)) throw e;
      delete pickingVals.user_id;   // champ absent sur cette version
      pickingId = await odoo.create(session, "stock.picking", pickingVals);
    }

    // Mouvements créés séparément avec picking_id : évite le champ one2many du
    // picking, renommé move_lines → move_ids entre Odoo 16 et 17.
    // Le libellé de ligne porte lot + BC + date : dans l'entrepôt, on lit la
    // ligne du mouvement, pas la note du transfert.
    // Un stock.move par ligne de reprise → correspondance 1:1 avec son lot.
    const lineByMove = new Map<number, PerimeLine>();
    for (const l of opts.lines) {
      const uom = uomByProduct.get(l.product.id);
      const label = labels[opts.lines.indexOf(l)];
      // name ET description_picking : c'est `description_picking` qui s'affiche
      // sur la ligne d'un transfert et sur le bon imprimé, `name` reste le
      // libellé technique du mouvement.
      const moveVals: any = {
        name: label,
        description_picking: label,
        product_id: l.product.id,
        product_uom_qty: l.qty,
        ...(uom ? { product_uom: uom } : {}),
        picking_id: pickingId,
        location_id: srcId,
        location_dest_id: opts.locationId,
      };
      const moveId = await createTolerant(session, "stock.move", moveVals);
      lineByMove.set(moveId, l);
    }

    const created = await odoo.searchRead(session, "stock.picking",
      [["id", "=", pickingId]], ["name"], 1);
    const name = created[0]?.name || String(pickingId);

    // Sans cette séquence, le transfert reste en BROUILLON et rien n'arrive dans
    // l'emplacement rebut. Et sans lot_name, Odoo refuse la validation d'un
    // produit tracé (« Vous devez fournir un lot/numéro de série »).
    const done = await confirmAndValidate(session, pickingId, lineByMove);
    if (done) return { id: pickingId, name, warning: done };
    return { id: pickingId, name };
  } catch (e: any) {
    return { error: `transfert : ${e?.message || "erreur inconnue"}` };
  }
}

// Création qui s'adapte à la version d'Odoo : un champ disparu (ex. `name` sur
// stock.move, supprimé en Odoo 18+ ; `product_uom` renommé `product_uom_id`)
// fait échouer TOUTE la création avec « Invalid field 'x' in 'modèle' ». On
// retire (ou renomme) le champ cité et on recommence.
const RENAMED: Record<string, string> = { product_uom: "product_uom_id" };
async function createTolerant(session: odoo.OdooSession, model: string, vals: any): Promise<number> {
  const v = { ...vals };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await odoo.create(session, model, v);
    } catch (e: any) {
      if (odoo.isNetworkError(e)) throw e;
      const m = /Invalid field ['"]?([\w.]+)['"]? (?:in|on) ['"]?[\w.]+/i.exec(String(e?.message || ""));
      const f = m?.[1];
      if (!f || !(f in v)) throw e;
      const to = RENAMED[f];
      if (to && !(to in v)) v[to] = v[f];
      delete v[f];
    }
  }
  return odoo.create(session, model, v);
}

// Reprises déjà créées, retrouvées par la référence PERIM- portée par le BC.
// Répond à « où est passé mon BC ? » sans avoir à fouiller Odoo.
export async function recentReprises(
  session: odoo.OdooSession,
  clientId?: number,
  limit = 100,
): Promise<any[]> {
  const domain: any[] = [["client_order_ref", "like", "PERIM-"]];
  if (clientId) domain.push(["partner_id", "child_of", clientId]);
  return odoo.searchRead(session, "sale.order", domain,
    ["id", "name", "date_order", "amount_total", "state", "partner_id", "client_order_ref"],
    limit, "id desc");
}

// Détail d'un BC de reprise (historique déroulant) : lignes reprises (négatives)
// et produits d'échange, tels qu'Odoo les a enregistrés.
export async function repriseLines(session: odoo.OdooSession, orderId: number): Promise<any[]> {
  return odoo.searchRead(session, "sale.order.line",
    [["order_id", "=", orderId], ["display_type", "=", false]],
    ["id", "name", "product_id", "product_uom_qty", "price_unit", "price_subtotal"], 0, "sequence, id");
}

// Lien direct vers un enregistrement Odoo. Le format /web#… reste accepté par les
// versions récentes, qui le redirigent vers leurs nouvelles URL.
export function odooRecordUrl(session: odoo.OdooSession, model: string, id: number): string {
  return `${session.config.url.replace(/\/$/, "")}/web#id=${id}&model=${model}&view_type=form`;
}

// Gratuités allemandes : références commençant par 8 (ex. 8010116 Baume lacté
// nettoyant). Jamais reprises ni proposées en échange — retirées des listes.
export function isGermanFreebie(p: any): boolean {
  return /^8/.test(String(p?.default_code || "").trim());
}

// Retrouve le lot EXISTANT d'un produit par son nom. Sans ça, passer lot_name à
// Odoo aboutit à la création d'un lot en double, ce qui casse la traçabilité :
// le même numéro se retrouve sur deux enregistrements distincts.
async function findExistingLotId(
  session: odoo.OdooSession,
  productId: number,
  lotName: string,
): Promise<number | null> {
  const wanted = normalizeLot(lotName);
  if (!wanted) return null;
  // stock.production.lot renommé stock.lot en Odoo 17 : on essaie les deux.
  for (const model of ["stock.lot", "stock.production.lot"]) {
    try {
      const rows = await odoo.searchRead(session, model,
        [["product_id", "=", productId], ["name", "ilike", lotName.trim()]],
        ["id", "name"], 20);
      const exact = rows.find((r: any) => normalizeLot(r.name) === wanted);
      if (exact) return exact.id;
      if (rows.length === 1) return rows[0].id;   // correspondance partielle unique
      return null;
    } catch (e) {
      if (odoo.isNetworkError(e)) throw e;
      // modèle inexistant sur cette version → on tente l'autre nom
    }
  }
  return null;
}

// Confirme le transfert, renseigne les lots, puis valide. Renvoie "" si tout
// s'est bien passé, sinon un avertissement lisible — le transfert existe alors
// mais reste à finir à la main dans Odoo.
async function confirmAndValidate(
  session: odoo.OdooSession,
  pickingId: number,
  lineByMove: Map<number, PerimeLine>,
): Promise<string> {
  try {
    const ctx = { skip_expired: true, skip_backorder: true };
    await odoo.callMethod(session, "stock.picking", "action_confirm", [[pickingId]], { context: ctx });
    try { await odoo.callMethod(session, "stock.picking", "action_assign", [[pickingId]], { context: ctx }); } catch {}

    let mls = await odoo.searchRead(session, "stock.move.line",
      [["picking_id", "=", pickingId]], ["id", "move_id", "product_id"], 0);

    // Selon la configuration, la confirmation ne crée pas toujours les lignes
    // d'opération : on les crée alors nous-mêmes.
    if (!mls.length) {
      for (const [moveId, l] of Array.from(lineByMove.entries())) {
        await createTolerant(session, "stock.move.line", {
          move_id: moveId, picking_id: pickingId,
          product_id: l.product.id,
          ...(await lotVals(session, l)),
        });
      }
      mls = await odoo.searchRead(session, "stock.move.line",
        [["picking_id", "=", pickingId]], ["id", "move_id", "product_id"], 0);
    }

    for (const ml of mls) {
      const l = lineByMove.get(ml.move_id?.[0]);
      if (!l) continue;
      const vals: any = await lotVals(session, l);
      // Odoo 17 : `quantity`. Odoo 16 : `qty_done`. On tente, puis on replie.
      try {
        await odoo.write(session, "stock.move.line", [ml.id], { ...vals, quantity: l.qty });
      } catch {
        await odoo.write(session, "stock.move.line", [ml.id], { ...vals, qty_done: l.qty });
      }
    }

    // Contexte de validation. Sans ces drapeaux, Odoo renvoie un assistant au lieu
    // de valider, et le transfert reste en brouillon :
    //   skip_expired    → module product_expiry : « ce transfert contient des lots
    //                     périmés, confirmez-vous ? ». Ici c'est le principe même
    //                     de l'opération, la question n'a pas lieu d'être posée.
    //   skip_backorder  → pas de reliquat : on reprend exactement ce qui est saisi.
    const validateCtx = {
      skip_expired: true,
      skip_backorder: true,
      picking_ids_not_to_backorder: [pickingId],
    };

    const res: any = await odoo.callMethod(
      session, "stock.picking", "button_validate", [[pickingId]], { context: validateCtx });
    // Un retour de type dict avec res_model = assistant (backorder, lots…) :
    // Odoo n'a PAS validé, il attend une réponse humaine.
    if (res && typeof res === "object" && res.res_model) {
      // Un assistant subsiste malgré le contexte : on tente de le valider
      // directement, il expose toujours une méthode de confirmation.
      const wizardId = res.res_id || res.context?.default_pick_ids;
      if (res.res_id) {
        for (const m of ["process", "action_confirm", "action_validate"]) {
          try {
            await odoo.callMethod(session, res.res_model, m, [[wizardId]], { context: validateCtx });
            const st = await odoo.searchRead(session, "stock.picking",
              [["id", "=", pickingId]], ["state"], 1);
            if (st[0]?.state === "done") return "";
          } catch { /* méthode absente sur cet assistant : on essaie la suivante */ }
        }
      }
      return `transfert créé mais non validé — Odoo demande une confirmation (${res.res_model})`;
    }
    return "";
  } catch (e: any) {
    return `transfert créé mais non validé : ${e?.message || "erreur inconnue"}`;
  }
}

// lot_id si le lot existe déjà dans Odoo (cas normal : il vient d'une livraison
// à ce client), lot_name seulement en dernier recours. L'inverse créait un
// doublon de lot à chaque reprise.
async function lotVals(session: odoo.OdooSession, l: PerimeLine): Promise<any> {
  if (!l.lot) return {};
  if (l.lotId) return { lot_id: l.lotId };
  const id = await findExistingLotId(session, l.product.id, l.lot);
  return id ? { lot_id: id } : { lot_name: l.lot };
}

// Emplacement d'où vient la marchandise reprise : l'emplacement client propre à
// la fiche s'il est défini, sinon l'emplacement « client » générique d'Odoo,
// sinon celui par défaut du type d'opération.
async function resolveCustomerLocation(
  session: odoo.OdooSession,
  clientId: number,
  fallbackId?: number,
): Promise<number | null> {
  try {
    const rows = await odoo.searchRead(session, "res.partner",
      [["id", "=", clientId]], ["property_stock_customer"], 1);
    const id = rows[0]?.property_stock_customer?.[0];
    if (id) return id;
  } catch { /* champ absent ou illisible : on continue */ }
  try {
    const locs = await odoo.searchRead(session, "stock.location",
      [["usage", "=", "customer"]], ["id"], 1);
    if (locs.length) return locs[0].id;
  } catch { /* idem */ }
  return fallbackId || null;
}

// Le BC unique : repris en négatif + échange en positif.
export function buildExchangeOrderPayload(opts: {
  clientId: number; pricelistId: number | false;
  returns: PerimeLine[]; exchanges: ExchangeLine[];
  repName: string; localRef: string; freeType?: string; tagIds?: number[];
  serviceProductId?: number;   // article de service portant la reprise
  later?: boolean;             // « échanger plus tard » : reprise seule, non soldée
}): any {
  const noteLines = opts.returns.map(
    r => `• ${r.product.name}${r.lot ? ` (lot ${r.lot})` : ""} × ${r.qty}`);
  const lines = opts.later ? { returns: returnBals(opts.returns), exchanges: [] as Bal<ExchangeLine>[] } : balancedLines(opts.returns, opts.exchanges);
  return {
    partner_id: opts.clientId,
    state: "draft",
    ...(opts.pricelistId ? { pricelist_id: opts.pricelistId } : {}),
    client_order_ref: opts.localRef,
    ...(opts.tagIds && opts.tagIds.length ? { tag_ids: [[6, 0, opts.tagIds]] } : {}),
    note: [`Retour périmés — ${opts.repName}`, ...(opts.later ? ["ÉCHANGE À FAIRE : la valeur reprise reste due au client (à compléter depuis Flow, Retour périmés)."] : []), ...noteLines].join("\n"),
    order_line: [
      // Repris : ligne négative = la réduction accordée au client, au PRIX PAYÉ ;
      // le taux de reprise (ex. 80 %) est porté par la remise de la ligne.
      //
      // Sur l'ARTICLE DE SERVICE quand il existe : aucun mouvement de stock n'est
      // généré, le physique reste porté par le seul transfert de rebut. À défaut,
      // repli sur le produit lui-même — mais Odoo créera alors un second circuit
      // logistique à la confirmation, en doublon du transfert de rebut.
      ...lines.returns.map(({ line: r, price, discount }) => [0, 0, {
        product_id: opts.serviceProductId || r.product.id,
        product_uom_qty: -Math.abs(r.qty),
        price_unit: price,
        // Remise TOUJOURS envoyée (même 0) : sinon Odoo y met la remise de la
        // liste de prix du client (ex. 17 %) et le BC ne tombe plus à 0 €.
        discount,
        name: repriseLineName(r),
      }]),
      // Échange : produits neufs au prix client ; remise éventuelle = solde à 0.
      ...lines.exchanges.map(({ line: e, price, discount }) => [0, 0, {
        product_id: e.product.id,
        product_uom_qty: e.qty,
        price_unit: price,
        discount,   // idem : pas de remise de liste de prix ajoutée par Odoo
        ...(opts.freeType ? { type_gratuit: opts.freeType } : {}),
      }]),
    ],
  };
}

// Description d'une ligne reprise : produit, lot, référence et DÉCOTE du barème
// en % (prix payé → prix repris, ex. « décote 20 % ») — 21/12/2026. La remise
// de la ligne peut être un peu plus forte (complément pour solder le BC à 0 €).
export function repriseLineName(r: PerimeLine): string {
  const base = r.basePrice > 0 ? r.basePrice : r.unitPrice;
  // Décote du barème (Statut client) quand elle est connue — pas celle recalculée
  // depuis le prix arrondi (20,05 % au lieu de 20 %).
  const pct = r.decotePct != null ? r.decotePct : base > 0 ? Math.round((1 - r.unitPrice / base) * 10000) / 100 : 0;
  const d = Math.abs(pct - Math.round(pct)) < 0.05 ? String(Math.round(pct)) : pct.toFixed(2).replace(".", ",");
  return `Reprise périmé — ${r.product.name}`
    + (r.lot ? ` — lot ${r.lot}` : "")
    + (r.product.default_code ? ` [${r.product.default_code}]` : "")
    + ` — décote ${d} %`;
}

// ── BC toujours à 0 € : vrais prix + remises ──────────────────────────────────
// Chaque ligne garde son vrai prix (prix payé pour la reprise, prix catalogue +
// remise client pour l'échange). Le taux de reprise est une remise sur la ligne reprise, et l'écart
// entre reprise et échange est absorbé par une remise SUPPLÉMENTAIRE sur le côté
// le plus élevé : échange au-delà de la reprise → remise sur l'échange ; reprise
// non utilisée → remise sur la reprise. Calculé avec l'arrondi d'Odoo (prix et
// remise à 2 décimales, sous-total arrondi par ligne) pour tomber pile à 0.
type Bal<T> = { line: T; qty: number; price: number; discount: number };
const r2 = (n: number) => Math.round(n * 100) / 100;
// 16,99 % (arrondi du prix client) → 17 % : la remise affichée est celle du tarif.
const snapPct = (d: number) => Math.abs(d - Math.round(d)) < 0.05 ? Math.round(d) : d;
const subtotal = (b: Bal<any>) => r2(b.qty * b.price * (1 - b.discount / 100));
const sumOf = (bs: Bal<any>[]) => r2(bs.reduce((s, b) => s + subtotal(b), 0));

// Lignes reprises SANS équilibrage : prix payé + remise = taux de reprise.
// (« Échanger plus tard » et « Avoir » : la valeur de reprise reste due au client.)
export function returnBals(returns: PerimeLine[]): Bal<PerimeLine>[] {
  return returns.map(r => {
    const price = r2(r.basePrice > 0 ? r.basePrice : r.unitPrice);
    const discount = r.decotePct != null ? r.decotePct
      : price > 0 ? r2(Math.min(100, Math.max(0, (1 - r.unitPrice / price) * 100))) : 0;
    return { line: r, qty: Math.abs(r.qty), price, discount };
  });
}

export function balancedLines(returns: PerimeLine[], exchanges: ExchangeLine[]) {
  const ret: Bal<PerimeLine>[] = returnBals(returns);
  // Échange : PRIX CATALOGUE + remise du client dans la colonne Remise (ex.
  // 15,62 € − 17 %), comme une commande normale — avant : prix client net,
  // remise 0 (21/12/2026). Sans prix catalogue : prix client, remise 0.
  const exc: Bal<ExchangeLine>[] = exchanges.map(e => {
    const lst = r2(Number(e.product?.lst_price) || 0), net = r2(e.unitPrice);
    return lst > 0 && lst >= net
      ? { line: e, qty: e.qty, price: lst, discount: snapPct(r2((1 - net / lst) * 100)) }
      : { line: e, qty: e.qty, price: net, discount: 0 };
  });

  const R = sumOf(ret), E = sumOf(exc);
  if (R !== E) {
    // Côté à réduire et montant à atteindre.
    const [side, target] = E > R ? [exc as Bal<any>[], R] : [ret as Bal<any>[], E];
    const total = E > R ? E : R;
    const f = total > 0 ? target / total : 0;
    for (const b of side) b.discount = r2(Math.min(100, 100 * (1 - (1 - b.discount / 100) * f)));
    // Reste d'arrondi (quelques centimes) : on ajuste la remise de la plus grosse
    // ligne par pas de 0,01 % jusqu'à tomber pile.
    const big = side.reduce((a, b) => (b.qty * b.price > a.qty * a.price ? b : a), side[0]);
    for (let i = 0; big && i < 400; i++) {
      const diff = r2(sumOf(side) - target);
      if (diff === 0) break;
      big.discount = r2(Math.min(100, Math.max(0, big.discount + (diff > 0 ? 0.01 : -0.01))));
    }
  }
  return { returns: ret, exchanges: exc };
}

// Écart à compenser pour un BC à 0 € (montants arrondis par ligne, comme Odoo).
// > 0 : la reprise dépasse l'échange ; < 0 : l'échange dépasse la reprise.
export function balanceAdjustment(returns: PerimeLine[], exchanges: ExchangeLine[]): number {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  // Prix unitaire arrondi d'abord : c'est ce qu'Odoo enregistre (7,024 → 7,02).
  const ret = returns.reduce((s, l) => s + r2(Math.abs(l.qty) * r2(l.unitPrice)), 0);
  const exc = exchanges.reduce((s, l) => s + r2(l.qty * r2(l.unitPrice)), 0);
  return r2(ret - exc);
}

// Valeur totale des produits repris (positive).
// Valeur d'une ligne reprise, calculée comme Odoo la comptera : prix × qté ×
// (1 − décote du barème), arrondi au centime par ligne.
export function returnLineValue(l: PerimeLine): number {
  if (l.decotePct != null && l.basePrice > 0) return r2(Math.abs(l.qty) * l.basePrice * (1 - l.decotePct / 100));
  return Math.abs(l.qty) * l.unitPrice;
}
export function returnsValue(lines: PerimeLine[]): number {
  return r2(lines.reduce((s, l) => s + returnLineValue(l), 0));
}

export function exchangesValue(lines: ExchangeLine[]): number {
  return lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
}

// ── Soumission d'une reprise ─────────────────────────────────────────────────
// UNE seule fonction pour le chemin en ligne ET pour le rejeu de la file hors
// ligne. Deux implémentations parallèles finiraient forcément par diverger, et
// c'est précisément sur le rejeu — rarement testé — que ça se paierait.
export interface RepriseInput {
  clientId: number;
  clientName: string;
  clientRef?: string;
  pricelistId: number | false;
  repName: string;
  localRef: string;          // clé d'idempotence, générée UNE fois à la saisie
  returns: PerimeLine[];
  exchanges: ExchangeLine[];
  freeType?: string;
  // exchange (défaut) : BC soldé à 0 € par l'échange ;
  // later : BC de reprise seule, étiquette « Échange à faire », échange complété plus tard ;
  // refund : avoir client en BROUILLON (pas de BC), montant = valeur de reprise.
  mode?: "exchange" | "later" | "refund";
}

export interface RepriseResult {
  orderId: number;
  orderName: string;
  pickingName: string | null;
  stockError: string;
  kind?: "order" | "refund";
  refundPosted?: boolean;      // avoir validé (moins de 50 € HT) — sinon brouillon
  refundError?: string;
  refundNotified?: string;     // brouillon envoyé pour validation à … (e-mail)
}

// Commande de périmés : Type de commande « Geste Co » et Note interne
// « Geste Co Périmés » (champs repérés par libellé, cf. orderMeta) — 21/12/2026.
export const GESTE_CO_NOTE = "GESTE CO PERIMES";
async function gesteCoFields(session: odoo.OdooSession): Promise<Record<string, any>> {
  const meta = await orderMeta(session).catch(e => { if (odoo.isNetworkError(e)) throw e; return null; });
  if (!meta) return {};
  const out: Record<string, any> = {};
  if (meta.typeField) {
    const key = (l: string) => l.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
    const opt = meta.typeOptions.find(o => key(o.label) === "gesteco")
      || meta.typeOptions.find(o => key(o.label).startsWith("gesteco"));
    if (opt) out[meta.typeField] = opt.value;
  }
  if (meta.internalNoteField) out[meta.internalNoteField] = GESTE_CO_NOTE;
  return out;
}

export async function submitReprise(
  session: odoo.OdooSession,
  input: RepriseInput,
): Promise<RepriseResult> {
  if (input.mode === "refund") return submitRefund(session, input);
  // Idempotence : si ce localRef a déjà produit un BC, on ne recrée rien. C'est
  // ce qui rend le rejeu sûr après une coupure réseau en plein envoi.
  const existing = await odoo.searchRead(session, "sale.order",
    [["client_order_ref", "=", input.localRef]], ["id", "name"], 1);

  let orderId: number;
  let orderName: string;

  if (existing.length) {
    orderId = existing[0].id;
    orderName = String(existing[0].name);
  } else {
    const service = await findRepriseService(session);
    const tags = await getPerimeTagIds(session);
    const later = input.mode === "later";
    const laterTag = later ? await laterTagId(session) : null;
    const payload = buildExchangeOrderPayload({
      clientId: input.clientId,
      pricelistId: input.pricelistId,
      returns: input.returns,
      exchanges: later ? [] : input.exchanges,
      repName: input.repName,
      localRef: input.localRef,
      freeType: input.freeType,
      tagIds: [...tags.ids, ...(laterTag ? [laterTag] : [])],
      serviceProductId: service?.id,
      later,
    });
    // Case « Flow » cochée, comme les devis de la prise de commande.
    if (await hasFlowField(session)) payload[FLOW_FIELD] = true;
    Object.assign(payload, await gesteCoFields(session));
    orderId = await odoo.create(session, "sale.order", payload);
    orderName = String(orderId);
    try {
      const rows = await odoo.searchRead(session, "sale.order",
        [["id", "=", orderId]], ["name"], 1);
      if (rows[0]?.name) orderName = rows[0].name;
    } catch {}
  }

  // Volet stock. Un échec ici ne doit pas faire perdre le BC : il est déjà créé,
  // et le rejeu retombera sur le court-circuit d'idempotence ci-dessus.
  const rebutOpts: RebutOpts = {
    clientId: input.clientId, clientName: input.clientName, clientRef: input.clientRef,
    repName: input.repName, lines: input.returns, localRef: input.localRef, orderName,
  };
  let r = await rebutViaModule(session, rebutOpts);
  if (!r) {
    const loc = await resolveRebutLocation(session, input.repName);
    if ("error" in loc) {
      return { orderId, orderName, pickingName: null, stockError: loc.error };
    }
    r = await createRebutPicking(session, { ...rebutOpts, locationId: loc.id });
  }
  if ("error" in r) {
    return { orderId, orderName, pickingName: null, stockError: r.error };
  }

  // Lien croisé BC → transfert.
  try {
    const cur = await odoo.searchRead(session, "sale.order", [["id", "=", orderId]], ["note"], 1);
    const note = String(cur[0]?.note || "");
    if (!note.includes(r.name)) {
      await odoo.write(session, "sale.order", [orderId], {
        note: `${note}\n\nTransfert de rebut : ${r.name} → ${rebutLocationName(input.repName)}`,
      });
    }
  } catch {}

  return { orderId, orderName, pickingName: r.name, stockError: r.warning || "", kind: "order" };
}

// ── Avoir financier (au lieu de l'échange) ───────────────────────────────────
// Avoir client (account.move out_refund) laissé en BROUILLON (validation par la
// compta dans Odoo, décision du 11/12/2026) : une ligne par produit
// repris, au prix payé avec le taux de reprise en remise (mêmes lignes que le BC).
// Taxes et compte de produit : ceux de l'article, calculés par Odoo. Référence
// = localRef (PERIM-…) : idempotence au rejeu, comme le BC.
// Avoirs de périmés : validés automatiquement sous ce montant (HT) ; au-delà,
// laissés en brouillon et envoyés pour validation par e-mail.
export const REFUND_AUTO_LIMIT = 50;
export const REFUND_VALIDATOR_EMAIL = "s.giraud@drhauschka.fr";

// E-mail de demande de validation : message sur l'avoir, adressé à la fiche
// contact de la validatrice (Odoo l'envoie par e-mail). Renvoie son nom.
async function notifyRefundValidator(session: odoo.OdooSession, moveId: number, input: RepriseInput, total: number): Promise<string> {
  const users: any[] = await odoo.searchRead(session, "res.users",
    ["|", ["login", "=ilike", REFUND_VALIDATOR_EMAIL], ["email", "=ilike", REFUND_VALIDATOR_EMAIL]], ["partner_id", "name"], 1).catch(() => []);
  let partnerId: number | null = Array.isArray(users[0]?.partner_id) ? users[0].partner_id[0] : null;
  let who = users[0]?.name || "";
  if (!partnerId) {
    const ps: any[] = await odoo.searchRead(session, "res.partner", [["email", "=ilike", REFUND_VALIDATOR_EMAIL]], ["id", "name"], 1).catch(() => []);
    if (ps.length) { partnerId = ps[0].id; who = ps[0].name; }
  }
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const amount = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(total);
  const lines = input.returns.map(r => `<li>${esc(r.product.name)}${r.lot ? ` (lot ${esc(r.lot)})` : ""} × ${Math.abs(r.qty)}</li>`).join("");
  const subject = `Avoir périmés à valider — ${input.clientName} — ${amount} HT`;
  const body = `<p>Bonjour,</p><p>Avoir de reprise de périmés <strong>à valider</strong> : <strong>${amount} HT</strong> pour <strong>${esc(input.clientName)}</strong> (saisi par ${esc(input.repName)} dans Flow, ${REFUND_AUTO_LIMIT} € ou plus).</p><ul>${lines}</ul>`;
  // 1) Vrai e-mail (mail.mail) à son adresse, quel que soit son réglage de
  //    notifications Odoo ; trace dans le chatter de l'avoir.
  let mailed = false;
  try {
    const mid = await odoo.create(session, "mail.mail", { subject, body_html: body, email_to: REFUND_VALIDATOR_EMAIL, model: "account.move", res_id: moveId, auto_delete: false });
    await odoo.callMethod(session, "mail.mail", "send", [[mid]]).catch(() => {});   // sinon : envoyé par la file d'Odoo
    mailed = true;
  } catch (e) { if (odoo.isNetworkError(e)) throw e; }
  // 2) Message sur l'avoir : note interne si l'e-mail est parti, sinon message
  //    adressé à sa fiche (e-mail ou notification Odoo selon son réglage).
  if (!mailed && !partnerId) throw new Error(`e-mail impossible (droits) et aucun contact Odoo avec l'adresse ${REFUND_VALIDATOR_EMAIL}`);
  await odoo.callMethod(session, "account.move", "message_post", [[moveId]], mailed
    ? { body: `${body}<p><em>Demande de validation envoyée par e-mail à ${esc(who || REFUND_VALIDATOR_EMAIL)}.</em></p>`, message_type: "comment", subtype_xmlid: "mail.mt_note", body_is_html: true }
    : { body, subject, message_type: "comment", subtype_xmlid: "mail.mt_comment", body_is_html: true, partner_ids: [partnerId] });
  return who || REFUND_VALIDATOR_EMAIL;
}

async function submitRefund(session: odoo.OdooSession, input: RepriseInput): Promise<RepriseResult> {
  const existing = await odoo.searchRead(session, "account.move",
    [["move_type", "=", "out_refund"], ["ref", "=", input.localRef]], ["id", "name", "state"], 1);
  let id: number;
  if (existing.length) id = existing[0].id;
  else {
    const service = await findRepriseService(session);
    id = await odoo.create(session, "account.move", {
      move_type: "out_refund",
      partner_id: input.clientId,
      ref: input.localRef,
      invoice_origin: `Reprise périmés — ${input.repName}`,
      narration: [`Avoir reprise de périmés — ${input.repName}`,
        ...input.returns.map(r => `• ${r.product.name}${r.lot ? ` (lot ${r.lot})` : ""} × ${r.qty}`)].join("\n"),
      // Avoir : prix REPRIS directement (décote déjà appliquée), remise 0 % —
      // la décote reste indiquée dans la description (21/12/2026).
      invoice_line_ids: input.returns.map(r => [0, 0, {
        product_id: service?.id || r.product.id,
        quantity: Math.abs(r.qty),
        price_unit: r2(r.unitPrice),
        discount: 0,
        name: repriseLineName(r),
      }]),
    });
  }
  // Avoir de MOINS DE 50 € HT : validé tout de suite. Au-delà : brouillon, et
  // e-mail à Sissi pour validation (21/12/2026).
  let refundPosted = existing[0]?.state === "posted";
  let refundError = "", refundNotified = "";
  const total = r2(returnsValue(input.returns));
  if (!refundPosted && total < REFUND_AUTO_LIMIT) {
    try { await odoo.callMethod(session, "account.move", "action_post", [[id]]); refundPosted = true; }
    catch (e: any) { if (odoo.isNetworkError(e)) throw e; refundError = String(e?.message || e); }
  } else if (!refundPosted && !existing.length) {
    try { refundNotified = await notifyRefundValidator(session, id, input, total); }
    catch (e: any) { if (odoo.isNetworkError(e)) throw e; refundError = `e-mail de validation non envoyé : ${e?.message || e}`; }
  }
  let name = String(id);
  try { const r = await odoo.searchRead(session, "account.move", [["id", "=", id]], ["name"], 1); if (r[0]?.name) name = String(r[0].name); } catch {}

  const rebutOpts: RebutOpts = {
    clientId: input.clientId, clientName: input.clientName, clientRef: input.clientRef,
    repName: input.repName, lines: input.returns, localRef: input.localRef, orderName: name,
  };
  let r = await rebutViaModule(session, rebutOpts);
  if (!r) {
    const loc = await resolveRebutLocation(session, input.repName);
    if ("error" in loc) return { orderId: id, orderName: name, pickingName: null, stockError: loc.error, kind: "refund", refundPosted, refundError, refundNotified };
    r = await createRebutPicking(session, { ...rebutOpts, locationId: loc.id });
  }
  if ("error" in r) return { orderId: id, orderName: name, pickingName: null, stockError: r.error, kind: "refund", refundPosted, refundError, refundNotified };
  return { orderId: id, orderName: name, pickingName: r.name, stockError: r.warning || "", kind: "refund", refundPosted, refundError, refundNotified };
}

// ── « Échanger plus tard » ───────────────────────────────────────────────────
export const LATER_TAG = "Échange à faire";
let _laterTag: number | null = null;
export async function laterTagId(session: odoo.OdooSession): Promise<number | null> {
  if (_laterTag) return _laterTag;
  const tags = await odoo.searchRead(session, "crm.tag", [["name", "ilike", "change"]], ["id", "name"], 0);
  const hit = tags.find((t: any) => /^[ée]change\s*[àa]\s*faire$/i.test(String(t.name || "").trim()));
  if (hit) return (_laterTag = hit.id);
  try { return (_laterTag = await odoo.create(session, "crm.tag", { name: LATER_TAG })); }
  catch (e) { if (odoo.isNetworkError(e)) throw e; return null; }
}

// Reprises en attente d'échange d'un client : devis PERIM- portant l'étiquette.
export async function pendingExchanges(session: odoo.OdooSession, clientId: number): Promise<any[]> {
  const tag = await laterTagId(session);
  if (!tag) return [];
  return odoo.searchRead(session, "sale.order",
    [["client_order_ref", "like", "PERIM-"], ["partner_id", "child_of", clientId], ["tag_ids", "in", [tag]], ["state", "=", "draft"]],
    ["id", "name", "date_order", "amount_total"], 0, "id desc");
}

// Retire une ancienne reprise de la liste « Échanges en attente » : on enlève
// juste l'étiquette « Échange à faire », le BC reste tel quel dans Odoo (24/12/2026).
export async function dismissPendingExchange(session: odoo.OdooSession, orderId: number): Promise<void> {
  const tag = await laterTagId(session);
  if (!tag) return;
  await odoo.write(session, "sale.order", [orderId], { tag_ids: [[3, tag]] });
}

// Complète l'échange d'une reprise enregistrée plus tôt : ajoute les produits
// d'échange au BC et le solde à 0 € (même règle que l'échange immédiat), puis
// retire l'étiquette « Échange à faire ».
export async function completeExchange(session: odoo.OdooSession, orderId: number, exchanges: ExchangeLine[], freeType?: string): Promise<void> {
  const rows = await odoo.searchRead(session, "sale.order.line",
    [["order_id", "=", orderId], ["display_type", "=", false], ["product_uom_qty", "<", 0]],
    ["id", "product_id", "product_uom_qty", "price_unit", "discount", "name"], 0, "sequence, id");
  if (!rows.length) throw new Error("Aucune ligne de reprise sur ce BC.");
  // Lignes reprises telles qu'enregistrées : prix payé + remise = taux de reprise.
  const virt: PerimeLine[] = rows.map((l: any) => ({
    product: { id: l.product_id?.[0], name: l.name }, qty: Math.abs(l.product_uom_qty),
    basePrice: l.price_unit, unitPrice: r2(l.price_unit * (1 - (l.discount || 0) / 100)), source: "facture",
  }));
  const b = balancedLines(virt, exchanges);
  const tag = await laterTagId(session);
  await odoo.write(session, "sale.order", [orderId], {
    order_line: [
      ...b.returns.map((x, i) => [1, rows[i].id, { discount: x.discount }]),
      ...b.exchanges.map(({ line: e, price, discount }) => [0, 0, {
        product_id: e.product.id, product_uom_qty: e.qty, price_unit: price, discount,
        ...(freeType ? { type_gratuit: freeType } : {}),
      }]),
    ],
    ...(tag ? { tag_ids: [[3, tag]] } : {}),
  });
}

// ── Article de service portant la reprise ────────────────────────────────────
// Une ligne de vente sur un produit STOCKABLE en quantité négative déclenche
// tout le circuit logistique d'Odoo à la confirmation du BC : WH/RET, WH/OUT,
// WH/PICK… Le produit rentrerait donc DEUX fois — une par ce circuit, une par
// notre transfert de rebut.
//
// Un article de type SERVICE ne génère aucun mouvement de stock. La ligne
// négative devient une pure réduction financière, et le physique reste porté par
// le seul transfert de rebut, avec ses lots.
// On ne met en cache QUE le résultat positif. Mémoriser un « introuvable »
// obligeait à recharger toute l'app après avoir créé l'article dans Odoo.
let _serviceCache: { id: number; name: string } | null = null;

const REPRISE_RE = /(repris|retour|geste).*(p[ée]rim)|p[ée]rim.*(repris|retour|geste)/i;

export async function findRepriseService(
  session: odoo.OdooSession,
): Promise<{ id: number; name: string } | null> {
  if (_serviceCache) return _serviceCache;
  try {
    // Filtrage côté Odoo sur le nom ou la référence interne. Un simple
    // [["type","=","service"]] plafonné ramenait les 300 premiers par ordre
    // alphabétique — « Reprise périmés » pouvait tomber au-delà.
    //
    // Deux variantes d'écriture : `ilike` ignore la casse mais PAS les accents,
    // donc « perim » ne trouve pas « périmés ».
    const rows = await odoo.searchRead(session, "product.product",
      ["&", ["type", "=", "service"],
        "|", "|", "|",
        ["name", "ilike", "repris"],
        ["name", "ilike", "périm"],
        ["name", "ilike", "perim"],
        ["default_code", "ilike", "périm"]],
      ["id", "name", "default_code"], 50, "name");

    const hit = rows.find((r: any) =>
      REPRISE_RE.test(String(r.name || "")) || REPRISE_RE.test(String(r.default_code || "")));
    if (hit) {
      _serviceCache = { id: hit.id, name: String(hit.name) };
      return _serviceCache;
    }
    // Repli : un seul service correspondant, on le prend même si le libellé
    // s'écarte du motif attendu.
    if (rows.length === 1) {
      _serviceCache = { id: rows[0].id, name: String(rows[0].name) };
      return _serviceCache;
    }
    return null;
  } catch {
    return null;
  }
}

// Mise en file d'une reprise saisie hors ligne. Le localRef est déjà fixé, donc
// le rejeu ne peut pas produire de doublon.
export async function queueReprise(input: RepriseInput): Promise<void> {
  await db.enqueuePerime(`Périmés — ${input.clientName}`, input);
}

export function newLocalRef(): string {
  return `PERIM-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── Étiquettes du BC de reprise ──────────────────────────────────────────────
// « Geste co périmé » + « Validé DC ». Recherchées par libellé et non par id :
// les ids de crm.tag diffèrent d'une base à l'autre, et un id codé en dur
// étiquetterait silencieusement la mauvaise chose.
export const REPRISE_TAG = "Reprise périmé";

const TAG_PATTERNS: { label: string; match: RegExp; create?: boolean }[] = [
  // « Geste Co Périmés » : posée sur chaque commande de périmés, créée si absente (21/12/2026).
  { label: "Geste Co Périmés", match: /geste\s*co.*p[ée]rim/i, create: true },
  // « Validé DC » n'est PLUS posé d'office (demande du 11/12/2026) : le DC le
  // met dans Odoo quand le BC est complet.
  // « Reprise périmés » n'est PLUS posée (21/12/2026) : le rapport des périmés
  // retrouve les BC par leur référence client PERIM- (lib/perimesReport).
];

let _perimeTagCache: { ids: number[]; missing: string[] } | undefined;

export async function getPerimeTagIds(
  session: odoo.OdooSession,
): Promise<{ ids: number[]; missing: string[] }> {
  if (_perimeTagCache) return _perimeTagCache;
  try {
    // On ratisse large côté Odoo puis on filtre en JS : les libellés réels
    // peuvent varier en casse, accents ou espaces.
    const tags = await odoo.searchRead(session, "crm.tag", [], ["id", "name"], 0);
    const ids: number[] = [];
    const missing: string[] = [];
    for (const p of TAG_PATTERNS) {
      const hit = tags.find((t: any) => p.match.test(String(t.name || "").trim()));
      if (hit) { ids.push(hit.id); continue; }
      if (p.create) {
        try { ids.push(await odoo.create(session, "crm.tag", { name: p.label })); continue; }
        catch (e) { if (odoo.isNetworkError(e)) throw e; }   // droits insuffisants : signalé ci-dessous
      }
      missing.push(p.label);
    }
    _perimeTagCache = { ids, missing };
    return _perimeTagCache;
  } catch {
    // On ne fige PAS le cache sur un échec réseau : sinon plus aucun BC ne
    // serait étiqueté du reste de la session, même une fois le réseau revenu.
    return { ids: [], missing: TAG_PATTERNS.map(p => p.label) };
  }
}
