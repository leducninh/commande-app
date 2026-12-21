// lib/rdvPrep.ts
// Préparation de RDV (demande des DC) : pour un client, en un coup d'œil
//   • CA à date N / N-1 (champs Odoo, comme la fiche client) ;
//   • offres du cycle (campagnes MEA actives) : faites / en devis / à faire,
//     avec l'offre prévue et la note ;
//   • pour les offres à faire : quantités proposées par produit, d'après les
//     achats N-1 du client et les paliers (variantes) des modèles de devis ;
//   • plus grosses baisses par produit (quantités à date N vs N-1).
import * as odoo from "@/lib/odoo";
import { resolveClientFamily, loadAdherentReseau } from "@/lib/perimes";
import { caDateFields } from "@/lib/salesStats";
import { loadCampaigns, clientPlans, planKey, TEMPLATE_START_FIELD, FAMILLE_FIELD, hasFamilleField, meaTargets, clientKind, nameFits, type MeaCampaign, type Plan, type TrackingModel } from "@/lib/meaTracking";
import { templateLineMeta } from "@/lib/orderOffers";
import { optionalProductFields, saleStep, ppcOf } from "@/lib/productFields";

export interface PrepProduct {
  product: any;
  code: string; name: string; ean: string;
  price: number;          // PU HT catalogue
  meaPct: number;         // remise de la MEA sur ce produit (ligne du modèle ou « 20% remise » dans le nom)
  ppc: number;            // prix public conseillé TTC (0 si inconnu)
  templateQty: number;    // quantité du modèle (variante conseillée)
  n1: number;             // achats N-1 (année civile précédente)
  base4: number;          // base de calcul : achats des 24 derniers mois ÷ 6 (moyenne sur 4 mois)
  n: number;              // achats depuis le 1er janvier
  proposal: number;       // proposition commerciale
}
export interface PrepVariant { id: number; name: string; total: number }
export interface PrepCampaign {
  campaign: MeaCampaign;
  status: "pris" | "devis" | "todo";
  orders: string[]; variantsTaken: string[];
  plan: Plan | null;
  variants: PrepVariant[];
  chosen: PrepVariant | null;      // variante conseillée
  reason: string;                  // pourquoi cette proposition
  products: PrepProduct[];
  free: PrepFree[];                // unités gratuites (produits de vente offerts) de la variante
  extras: PrepExtra[];             // PLV, présentoirs, testeurs… de la variante (offerts ou payants)
  kit: { code: string; name: string }[];
  options: Record<number, PrepOption>;   // proposition pour chaque variante (choix du BDC)
}
export interface PrepFree { product: any; code: string; name: string; ean: string; qty: number }
// PLV, présentoirs, testeurs, éléments de kit : articles du modèle de devis qui
// ne sont pas des produits de vente (référence hors 1…). free = offert (remise 100 %).
export interface PrepExtra { product: any; code: string; name: string; ean: string; qty: number; price: number; free: boolean }
export interface PrepOption { chosen: PrepVariant; reason: string; products: PrepProduct[]; free: PrepFree[]; extras: PrepExtra[] }
export interface ProductTrend { product: any; code: string; name: string; n1: number; n: number; diff: number; amountN1: number; amountN: number }
export interface RdvPrep {
  ca: { n: number | null; n1: number | null };
  discount: number;                // remise client (%) lue dans le nom du tarif
  pricelist: string | null;
  campaigns: PrepCampaign[];
  drops: ProductTrend[];
  rises: ProductTrend[];   // plus grosses hausses (top positif)
  tracking: TrackingModel | null;
  family: number[];
}

const fold = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const m2oId = (v: any): number | null => (Array.isArray(v) ? Number(v[0]) : null);
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const monthsAgo = (n: number) => { const d = new Date(); d.setMonth(d.getMonth() - n); return d; };

// « MEA Noël 2026 - Premium » → « Premium » ; sans « - », le nom entier.
export const variantLabel = (name: string) => { const i = name.lastIndexOf(" - "); return i >= 0 ? name.slice(i + 3) || name : name; };

// Remise client lue dans le nom du tarif : « Tarif 2026 17% (EUR) » → 17.
export function pricelistDiscount(name: string | null | undefined): number {
  const m = /(\d+(?:[.,]\d+)?)\s*%/.exec(String(name || ""));
  return m ? Number(m[1].replace(",", ".")) : 0;
}

// ── Quantités achetées = LIVRÉES ───────────────────────────────────────────────
// Mouvements de stock TERMINÉS vers le client, moins les retours client, sans
// les gratuités (ligne de vente remisée à 100 % ou avec un type de gratuité).
// Les coffrets en nomenclature « kit » sont comptés dans leurs produits (Odoo
// crée un mouvement par composant). Date = date du mouvement (livraison).
// Montant : prix net de la ligne de vente ; pour un composant de kit, prix
// catalogue du composant avec la remise de la ligne.
export interface DeliveredRow { pid: number; archived: boolean; label: string; qty: number; amount: number; partner: number | null; picking: number | null; date: string }
let _qtyField: string | null = null;
export async function deliveredMoves(session: odoo.OdooSession, partnerDomain: any[], from: string, to: string, productIds?: number[]): Promise<DeliveredRow[]> {
  if (!_qtyField) {
    const f: Record<string, any> = await odoo.callMethod(session, "stock.move", "fields_get", [], { attributes: ["type"] }).catch(() => ({}));
    _qtyField = f.quantity_done ? "quantity_done" : f.quantity ? "quantity" : "product_uom_qty";
  }
  const qf = _qtyField;
  // Client = destinataire de la livraison OU client de la commande d'origine :
  // une commande indirecte (au nom de la pharmacie) est livrée au grossiste,
  // ses mouvements ne portent pas la pharmacie comme destinataire.
  const who = partnerDomain.length === 1 && Array.isArray(partnerDomain[0])
    ? ["|", partnerDomain[0], [`sale_line_id.order_id.${String(partnerDomain[0][0]).replace(/^picking_id\./, "")}`, partnerDomain[0][1], partnerDomain[0][2]]]
    : partnerDomain;
  const base: any[] = [["state", "=", "done"], ["date", ">=", `${from} 00:00:00`], ["date", "<=", `${to} 23:59:59`], ["product_id", "!=", false], ...who];
  if (productIds) base.push(["product_id", "in", productIds]);
  const fields = ["product_id", qf, "sale_line_id", "picking_id", "date"];
  const [out, back] = await Promise.all([
    odoo.searchRead(session, "stock.move", [...base, ["location_dest_id.usage", "=", "customer"], ["location_id.usage", "!=", "customer"]], fields, 0),
    odoo.searchRead(session, "stock.move", [...base, ["location_id.usage", "=", "customer"], ["location_dest_id.usage", "!=", "customer"]], fields, 0),
  ]);
  const moves = [...out.map((m: any) => ({ m, sign: 1 })), ...back.map((m: any) => ({ m, sign: -1 }))];
  if (!moves.length) return [];

  // Lignes de vente d'origine : gratuités et prix.
  const lineIds = Array.from(new Set(moves.map(x => m2oId(x.m.sale_line_id)).filter(Boolean))) as number[];
  let lines: any[] = [];
  if (lineIds.length) {
    lines = await odoo.searchRead(session, "sale.order.line", [["id", "in", lineIds]], ["id", "product_id", "price_unit", "discount", "order_partner_id", "type_gratuit"], 0)
      .catch(() => odoo.searchRead(session, "sale.order.line", [["id", "in", lineIds]], ["id", "product_id", "price_unit", "discount", "order_partner_id"], 0));
  }
  const lineMap = new Map<number, any>(lines.map(l => [l.id, l]));
  const isGift = (l: any) => !!l && ((Number(l.discount) || 0) >= 99.99 || !!l.type_gratuit);

  // Prix catalogue (composants de kit) et client de chaque livraison.
  const pids = Array.from(new Set(moves.map(x => m2oId(x.m.product_id)).filter(Boolean))) as number[];
  const pickIds = Array.from(new Set(moves.map(x => m2oId(x.m.picking_id)).filter(Boolean))) as number[];
  const [prods, picks] = await Promise.all([
    odoo.searchRead(session, "product.product", [["id", "in", pids], ["active", "in", [true, false]]], ["id", "lst_price", "active"], 0).catch(() => []),
    pickIds.length ? odoo.searchRead(session, "stock.picking", [["id", "in", pickIds]], ["id", "partner_id"], 0).catch(() => []) : Promise.resolve([]),
  ]);
  const lst = new Map<number, number>(prods.map((p: any) => [p.id, Number(p.lst_price) || 0]));
  const archived = new Set<number>(prods.filter((p: any) => p.active === false).map((p: any) => p.id));
  const pickPartner = new Map<number, number | null>(picks.map((p: any) => [p.id, m2oId(p.partner_id)]));

  const rows: DeliveredRow[] = [];
  for (const { m, sign } of moves) {
    const pid = m2oId(m.product_id); if (!pid) continue;
    const line = lineMap.get(m2oId(m.sale_line_id) || 0);
    if (isGift(line)) continue;
    const qty = (Number(m[qf]) || 0) * sign;
    const disc = (Number(line?.discount) || 0) / 100;
    const unit = line && m2oId(line.product_id) === pid ? Number(line.price_unit) || 0 : lst.get(pid) || 0;
    const pk = m2oId(m.picking_id);
    rows.push({ pid, archived: archived.has(pid), label: String(m.product_id[1] || ""), qty, amount: qty * unit * (1 - disc), partner: m2oId(line?.order_partner_id) ?? (pk ? pickPartner.get(pk) ?? null : null), picking: pk, date: String(m.date || "").slice(0, 10) });
  }
  return rows;
}

// Quantités achetées (livrées) par produit sur une période.
async function qtyByProduct(session: odoo.OdooSession, family: number[], from: string, to: string, productIds?: number[]) {
  const rows = await deliveredMoves(session, [["picking_id.partner_id", "child_of", family]], from, to, productIds);
  const out = new Map<number, { qty: number; amount: number; label: string }>();
  for (const r of rows) {
    const cur = out.get(r.pid) || { qty: 0, amount: 0, label: r.label };
    cur.qty += r.qty; cur.amount += r.amount;
    out.set(r.pid, cur);
  }
  return out;
}

function splitCode(label: string) {
  const m = /^\s*\[([^\]]+)\]\s*([\s\S]*)$/.exec(label);
  return m ? { code: m[1], name: m[2] } : { code: "", name: label };
}
const snap = (p: any, q: number) => { const s = saleStep(p); return q <= 0 ? 0 : Math.max(meaMin(p), Math.round(q / s) * s); };
// Proposition MEA : quantité minimum = min_qty de la fiche article (1 sans
// minimum), puis de 1 en 1 — retours DC du 14 et 16/12/2026.
export const meaMin = (p: any) => saleStep(p);

// ── Modèles de devis d'une campagne → produits mis en avant, kit, variantes ──
export interface TemplateCtx { tLines: any[]; tlm: { discount?: string; freeType?: string }; pMap: Map<number, any>; templates: any[]; minQty?: Map<number, number> }   // minQty : modèle → quantité minimum de sa « Remise et Fidélité »
export interface CampaignBase { campaign: MeaCampaign; variants: PrepVariant[]; tpls: any[]; prodLines: any[]; kit: { code: string; name: string }[]; linesOf: (tpl: any) => any[]; isKit: (l: any) => boolean; pMap: Map<number, any>; discountField?: string }

// Modèles de devis d'une campagne : ceux qui contiennent un de ses articles 7…
// (lib/meaTracking) ; à défaut, rapprochement par le nom.
export const templatesOf = (templates: any[], c: MeaCampaign) =>
  c.templateIds ? templates.filter(t => c.templateIds!.includes(t.id))
  : fold(c.key) ? templates.filter(t => fold(String(t.name || "")).startsWith(fold(c.key)) && !/implantation/i.test(String(t.name))) : [];

// Palier et remise écrits dans le nom du modèle : « Standard (24 unités // 20% remise) ».
// « (24 unités …) », « (48 coffrets + 8 offerts) », « (6 us min.) », « (à partir de 6 unités) » ;
// pas « inférieure à 24 us » (plafond, pas palier).
export const nameUnits = (n: string) => {
  const m = /(inf[ée]rieure?s?\s+[àa]\s+)?(\d+)\s*(?:unit[ée]s?|us\b|coffrets?)/i.exec(n);
  return m && !m[1] ? Number(m[2]) || 0 : 0;
};
export const namePct = (n: string) => Number(((/(\d+(?:[.,]\d+)?)\s*%\s*(?:de\s+)?remise/i.exec(n) || [])[1] || "0").replace(",", ".")) || 0;

// Produit de VENTE (référence en 1…) : seul repris sur le BDC. Les séparateurs
// (« ----- Éléments de PLV … ----- », S01/S02), testeurs, PLV et kits ne le sont pas.
export const isSaleProduct = (p: any) => /^1/.test(String(p?.default_code || "").trim()) && !/^\s*[-–—]{3,}/.test(String(p?.name || ""));

// Variantes d'une MEA = ses modèles de devis ACTIFS ; s'il n'y en a aucun, ses
// modèles archivés (sinon les archivés ne servent qu'à dater la MEA). Un même nom n'est gardé qu'une
// fois (le plus récent).
export function variantTemplates(templates: any[], c: MeaCampaign): any[] {
  // Aucun modèle actif (MEA terminée, déjà faite par le client…) : on prend les
  // modèles ARCHIVÉS de la MEA (21/12/2026) — avant : « Aucun modèle de devis ».
  const all = templatesOf(templates, c);
  const active = all.filter(t => t.active !== false);
  const pool = (active.length ? active : all).sort((a, b) => b.id - a.id);
  const seen = new Set<string>();
  return pool.filter(t => { const k = fold(String(t.name || "")); if (seen.has(k)) return false; seen.add(k); return true; });
}

export function campaignBase(ctx: TemplateCtx, c: MeaCampaign): CampaignBase {
  const tpls = variantTemplates(ctx.templates, c);
  const linesOf = (tpl: any) => ctx.tLines.filter(l => (tpl.sale_order_template_line_ids || []).includes(l.id) && l.product_id && !l.display_type);
  const isKit = (l: any) => (ctx.tlm.discount ? Number(l[ctx.tlm.discount]) || 0 : 0) >= 99.99 || !!(ctx.tlm.freeType && l[ctx.tlm.freeType]);
  const isSaleLine = (l: any) => isSaleProduct(ctx.pMap.get(m2oId(l.product_id)!));
  const variants: PrepVariant[] = tpls.map(tpl => ({
    id: tpl.id, name: String(tpl.name),
    // Palier = quantité minimum de la « Remise et Fidélité » du modèle ; à défaut,
    // la quantité écrite dans le nom du modèle ; sinon le total de ses produits de vente.
    total: ctx.minQty?.get(tpl.id) || nameUnits(String(tpl.name || "")) || linesOf(tpl).filter(l => !isKit(l) && isSaleLine(l)).reduce((s, l) => s + (Number(l.product_uom_qty) || 0), 0),
  })).sort((a, b) => a.total - b.total);
  const seen = new Set<number>(); const kitSeen = new Set<number>();
  const prodLines: any[] = []; const kit: { code: string; name: string }[] = [];
  for (const tpl of tpls) for (const l of linesOf(tpl)) {
    const pid = m2oId(l.product_id)!; const p = ctx.pMap.get(pid); if (!p) continue;
    if (isKit(l)) { if (!kitSeen.has(pid) && !isSaleProduct(p) && !/^\s*[-–—]{3,}/.test(String(p.name || ""))) { kitSeen.add(pid); kit.push({ code: String(p.default_code || ""), name: String(p.name) }); } continue; }
    if (!isSaleProduct(p)) continue;
    if (!seen.has(pid)) { seen.add(pid); prodLines.push(p); }
  }
  return { campaign: c, variants, tpls, prodLines, kit, linesOf, isKit, pMap: ctx.pMap, discountField: ctx.tlm.discount };
}

// Proposition pour UNE variante (modèle de devis) : ses produits de vente,
// quantités réparties selon le mix d'achats N-1 du client, et ses unités
// gratuites (produits de vente remisés à 100 %).
// ref : quantités servant au calcul (achats des 24 derniers mois, ÷ 6 = 4 mois).
function proposeFor(base: CampaignBase, chosen: PrepVariant, n1Map: Map<number, { qty: number }>, nMap: Map<number, { qty: number }>, y: number, auto: boolean, ref?: Map<number, { qty: number }>): PrepOption {
  const { tpls, linesOf, isKit, pMap } = base;
  const tpl = tpls.find(tp => tp.id === chosen.id);
  const lines = tpl ? linesOf(tpl) : [];
  const qtyBy = new Map<number, number>(); const order: number[] = [];
  const pctBy = new Map<number, number>();
  const tplPct = namePct(String(tpl?.name || ""));
  const freeBy = new Map<number, number>(); const freeOrder: number[] = [];
  const extraBy = new Map<number, { qty: number; free: boolean }>(); const extraOrder: number[] = [];
  for (const l of lines) {
    const pid = m2oId(l.product_id)!; const p = pMap.get(pid);
    if (!p) continue;
    // PLV, présentoirs, testeurs… (hors produits de vente et séparateurs).
    if (!isSaleProduct(p)) {
      if (/^\s*[-–—]{3,}/.test(String(p.name || ""))) continue;
      // Article 7… = l'offre elle-même (1re ligne du modèle de devis) : pas une PLV.
      if (/^7/.test(String(p.default_code || "").trim())) continue;
      const cur = extraBy.get(pid) || { qty: 0, free: isKit(l) };
      if (!extraBy.has(pid)) extraOrder.push(pid);
      extraBy.set(pid, { qty: cur.qty + (Number(l.product_uom_qty) || 0), free: cur.free && isKit(l) });
      continue;
    }
    const qn = Number(l.product_uom_qty) || 0;
    if (isKit(l)) { if (!freeBy.has(pid)) freeOrder.push(pid); freeBy.set(pid, (freeBy.get(pid) || 0) + qn); }
    else {
      if (!qtyBy.has(pid)) order.push(pid); qtyBy.set(pid, (qtyBy.get(pid) || 0) + qn);
      const d = base.discountField ? Number(l[base.discountField]) || 0 : 0;
      pctBy.set(pid, d > 0 && d < 99.99 ? d : tplPct);
    }
  }
  const products: PrepProduct[] = order.map(pid => {
    const p = pMap.get(pid);
    const { code, name } = splitCode(String(p.name || ""));
    return {
      product: p, code: String(p.default_code || code), name: name.replace(/\u200b/g, ""), ean: String(p.barcode || ""),
      price: Number(p.lst_price) || 0, meaPct: pctBy.get(pid) || 0, ppc: ppcOf(p), templateQty: qtyBy.get(pid) || 0,
      n1: n1Map.get(pid)?.qty || 0, n: nMap.get(pid)?.qty || 0, proposal: 0,
      base4: ref ? Math.round(((ref.get(pid)?.qty || 0) / 6) * 10) / 10 : n1Map.get(pid)?.qty || 0,
    };
  });
  const free: PrepFree[] = freeOrder.map(pid => {
    const p = pMap.get(pid); const { code, name } = splitCode(String(p.name || ""));
    return { product: p, code: String(p.default_code || code), name: name.replace(/\u200b/g, ""), ean: String(p.barcode || ""), qty: freeBy.get(pid) || 0 };
  }).filter(f => f.qty > 0);
  const extras: PrepExtra[] = extraOrder.map(pid => {
    const p = pMap.get(pid); const { code, name } = splitCode(String(p.name || ""));
    const e = extraBy.get(pid)!;
    return { product: p, code: String(p.default_code || code), name: name.replace(/\u200b/g, ""), ean: String(p.barcode || ""), qty: e.qty, price: Number(p.lst_price) || 0, free: e.free };
  }).filter(e => e.qty > 0);
  // Base de calcul : moyenne sur 4 mois (24 derniers mois ÷ 6) — retours DC du 21/12/2026.
  const basis = ref ? "sa moyenne sur 4 mois (achats des 24 derniers mois ÷ 6)" : `ses achats ${y - 1}`;
  const n1Total = products.reduce((s, x) => s + x.base4, 0);
  // Nom de la variante = ce qui suit le dernier « - » (sans « - » : nom entier ;
  // avant, la recherche ratée coupait les 2 premières lettres : « fre découverte… »).
  const vName = variantLabel(chosen.name);
  const single = base.variants.length <= 1;   // offre sans paliers : on ne parle pas de « variante »
  let reason: string;
  if (n1Total > 0 && chosen.total > 0) {
    products.forEach(x => { x.proposal = snap(x.product, (chosen.total * x.base4) / n1Total); });
    let diff = chosen.total - products.reduce((s, x) => s + x.proposal, 0);
    const byN1 = [...products].sort((a, b) => b.base4 - a.base4);
    for (let i = 0; diff > 0 && i < 200; i++) { const x = byN1[i % byN1.length]; const st = saleStep(x.product); x.proposal += st; diff -= st; }
    reason = `${single ? "Offre" : auto ? "Variante conseillée" : "Variante"} « ${vName} » (${chosen.total} u.)${auto && !single ? ` : ${ref ? "en moyenne, le client achète" : "le client a acheté"} ${Math.round(n1Total)} u. de ces produits ${ref ? "sur 4 mois (24 derniers mois ÷ 6)" : `en ${y - 1} (année complète)`} — c'est le plus grand palier atteint` : ""}. Quantités réparties selon ${basis}.`;
  } else if (chosen.total > 0 && products.some(x => x.templateQty > 0)) {
    products.forEach(x => { x.proposal = x.templateQty; });
    reason = `${single ? "Offre" : "Variante"} « ${vName} » (${chosen.total} u.) : pas d'achat de ces produits ${ref ? "sur les 24 derniers mois" : `en ${y - 1}`}, quantités du modèle.`;
  } else if (chosen.total > 0 && products.length) {
    // Pas d'achat N-1 et modèle sans quantités : palier réparti à parts égales.
    products.forEach(x => { x.proposal = Math.floor(chosen.total / products.length / saleStep(x.product)) * saleStep(x.product); });
    let diff = chosen.total - products.reduce((s, x) => s + x.proposal, 0);
    for (let i = 0; diff > 0 && i < 200; i++) { const x = products[i % products.length]; const st = saleStep(x.product); x.proposal += st; diff -= st; }
    reason = `${single ? "Offre" : "Variante"} « ${vName} » (${chosen.total} u.) : pas d'achat de ces produits ${ref ? "sur les 24 derniers mois" : `en ${y - 1}`}, palier réparti à parts égales.`;
  } else {
    products.forEach(x => { x.proposal = x.templateQty || snap(x.product, x.base4); });
    reason = single ? `Quantités libres (pas de palier dans l'offre) : proposition d'après ${basis}.` : `Variante « ${vName} » : quantités libres, d'après ${basis}.`;
  }
  products.forEach(x => { if (x.proposal > 0 && x.proposal < meaMin(x.product)) x.proposal = meaMin(x.product); });
  return { chosen, reason, products, free, extras };
}

// Variante conseillée : la plus grande atteinte par les achats N-1 du client
// sur ses produits (sinon la plus petite). Une proposition par variante.
export function propose(base: CampaignBase, n1Map: Map<number, { qty: number }>, nMap: Map<number, { qty: number }>, y: number, ref?: Map<number, { qty: number }>) {
  // Palier atteint : comparé à la moyenne sur 4 mois (24 derniers mois ÷ 6).
  const qtyOf = (pid: number) => ref ? (ref.get(pid)?.qty || 0) / 6 : n1Map.get(pid)?.qty || 0;
  const n1Of = (v: PrepVariant) => {
    const tpl = base.tpls.find(tp => tp.id === v.id); if (!tpl) return 0;
    const pids = new Set(base.linesOf(tpl).filter(l => !base.isKit(l) && isSaleProduct(base.pMap.get(m2oId(l.product_id)!))).map(l => m2oId(l.product_id)!));
    return Array.from(pids).reduce((s, pid) => s + qtyOf(pid), 0);
  };
  const withTotal = base.variants.filter(v => v.total > 0);
  const reach = withTotal.filter(v => v.total <= n1Of(v));
  const chosen = reach.length ? reach[reach.length - 1] : withTotal[0] || base.variants[0] || null;
  const options: Record<number, PrepOption> = {};
  for (const v of base.variants) options[v.id] = proposeFor(base, v, n1Map, nMap, y, chosen?.id === v.id, ref);
  const opt = chosen ? options[chosen.id] : null;
  return {
    chosen, options,
    reason: opt ? opt.reason : "Aucun modèle de devis pour cette offre.",
    products: opt ? opt.products : [], free: opt ? opt.free : [], extras: opt ? opt.extras : [],
  };
}

// Campagnes de l'année `y` : un modèle de devis lié (archivés compris) a sa
// « Date début » (x_studio_date_debut_1) dans l'année. Sans modèle daté : l'année
// écrite dans le nom (« MEA Noël 2026 »).
export async function currentYearCampaigns(session: odoo.OdooSession, campaigns: MeaCampaign[], y: number): Promise<MeaCampaign[]> {
  const inName = (c: MeaCampaign) => new RegExp(`\\b${y}\\b`).test(c.key);
  // Ancien calcul (pas de modèles liés connus) : dates lues via le nom des modèles.
  let tpls: any[] = [];
  if (campaigns.some(c => !c.templateIds)) {
    try {
      tpls = await odoo.searchRead(session, "sale.order.template", [["active", "in", [true, false]]],
        ["id", "name", TEMPLATE_START_FIELD], 0);
    } catch (e) { if (odoo.isNetworkError(e)) throw e; }
  }
  return campaigns.filter(c => {
    const starts = c.templateIds ? c.templateStarts || []
      : templatesOf(tpls, c).map(t => t[TEMPLATE_START_FIELD]).filter(Boolean).map(String);
    return starts.length ? starts.some(d => d.slice(0, 4) === String(y)) : inName(c);
  });
}

// Contexte des modèles (lignes, articles) pour une liste de campagnes.
export async function loadTemplateCtx(session: odoo.OdooSession, campaigns: MeaCampaign[]): Promise<TemplateCtx> {
  const tlm = await templateLineMeta(session);
  const templates: any[] = await odoo.searchRead(session, "sale.order.template", [["active", "in", [true, false]]], ["id", "name", "active", "sale_order_template_line_ids"], 0).catch(() => []);
  const used = campaigns.flatMap(c => variantTemplates(templates, c));
  const lineIds = used.flatMap(t => t.sale_order_template_line_ids || []);
  const tLines: any[] = lineIds.length ? await odoo.searchRead(session, "sale.order.template.line", [["id", "in", lineIds]],
    ["id", "product_id", "product_uom_qty", "display_type", "sequence", ...(tlm.discount ? [tlm.discount] : []), ...(tlm.freeType ? [tlm.freeType] : [])], 0, "sequence, id") : [];
  const productIds = Array.from(new Set(tLines.map(l => m2oId(l.product_id)).filter(Boolean))) as number[];
  const products: any[] = productIds.length ? await odoo.searchRead(session, "product.product", [["id", "in", productIds]],
    ["id", "name", "default_code", "barcode", "lst_price", "product_tmpl_id", ...await optionalProductFields(session)], 0) : [];
  const pMap = new Map<number, any>(products.map(p => [p.id, p]));
  const minQty = await templateMinQty(session, used, tLines, pMap);
  return { tLines, tlm, templates, pMap, minQty };
}

// « Remise et Fidélité » (loyalty.program) de chaque modèle de devis : la promo
// dont le nom commence par le code de l'article 7… du modèle (« 7131492 MEA Laits
// … - Standard (…) »), archivées comprises. Plusieurs promos pour un même code
// (« Essentiel - Exclusif retail », « … MARCEL & FILS », « … SO BIO ») : celle dont
// le nom correspond à celui du modèle. Renvoie modèle → plus petite « quantité
// minimum » (minimum_qty) de ses règles.
async function templateMinQty(session: odoo.OdooSession, tpls: any[], tLines: any[], pMap: Map<number, any>): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const lineById = new Map<number, any>(tLines.map(l => [l.id, l]));
  const codesOf = new Map<number, string[]>();
  for (const t of tpls) {
    const codes = (t.sale_order_template_line_ids || []).map((id: number) => lineById.get(id)).filter((l: any) => l?.product_id)
      .map((l: any) => String(pMap.get(m2oId(l.product_id)!)?.default_code || "").trim()).filter((c: string) => /^7\d{6}$/.test(c));
    if (codes.length) codesOf.set(t.id, Array.from(new Set(codes)));
  }
  const allCodes = Array.from(new Set(Array.from(codesOf.values()).flat()));
  if (!allCodes.length) return out;
  try {
    const dom: any[] = [["active", "in", [true, false]], ...Array(allCodes.length - 1).fill("|"), ...allCodes.map(c => ["name", "=like", `${c}%`])];
    const progs: any[] = await odoo.searchRead(session, "loyalty.program", dom, ["id", "name", "active", "rule_ids"], 0);
    const ruleIds = progs.flatMap(p => p.rule_ids || []);
    const rules: any[] = ruleIds.length ? await odoo.searchRead(session, "loyalty.rule", [["id", "in", ruleIds]], ["id", "minimum_qty"], 0) : [];
    const ruleQty = new Map<number, number>(rules.map(r => [r.id, Number(r.minimum_qty) || 0]));
    const fold = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const bare = (n: string) => fold(String(n || "").replace(/^\s*\[?7\d{6}\]?\s*/, ""));
    for (const t of tpls) {
      const codes = codesOf.get(t.id); if (!codes) continue;
      const cands = progs.filter(p => codes.some(c => String(p.name || "").trim().replace(/^\[/, "").startsWith(c)));
      if (!cands.length) continue;
      const tn = fold(String(t.name || ""));
      const score = (p: any) => (bare(p.name) === tn ? 4 : tn.startsWith(bare(p.name)) || bare(p.name).startsWith(tn) ? 2 : 0) + (p.active ? 1 : 0);
      const prog = [...cands].sort((a, b) => score(b) - score(a) || b.id - a.id)[0];
      const qs = (prog.rule_ids || []).map((id: number) => ruleQty.get(id) || 0).filter((q: number) => q > 0);
      if (qs.length) out.set(t.id, Math.min(...qs));
    }
  } catch (e) { if (odoo.isNetworkError(e)) throw e; }
  return out;
}

// ── BDC en lot (fin de séminaire) : une campagne, plusieurs clients ──────────
// Une seule requête d'historique pour tous les clients (regroupée par société).
export async function loadBatchBdc(session: odoo.OdooSession, campaign: MeaCampaign, clients: any[]) {
  const y = new Date().getFullYear();
  const ctx = await loadTemplateCtx(session, [campaign]);
  const base = campaignBase(ctx, campaign);
  const pids = base.prodLines.map(p => p.id);
  const ids = clients.map(c => c.id);
  const byClient = new Map<number, { n1: Map<number, { qty: number }>; n: Map<number, { qty: number }>; r24: Map<number, { qty: number }> }>();
  const from24 = ymd(monthsAgo(24));
  if (pids.length && ids.length) {
    // Livraisons (moins retours, sans gratuités) sur les 24 derniers mois (et
    // depuis le 1er janvier N-1 pour la colonne N-1), par société.
    const from = from24 < `${y - 1}-01-01` ? from24 : `${y - 1}-01-01`;
    const rows = await deliveredMoves(session, [["picking_id.partner_id.commercial_partner_id", "in", ids]], from, ymd(new Date()), pids);
    const partnerIds = Array.from(new Set(rows.map(r => r.partner).filter(Boolean))) as number[];
    const partners: any[] = partnerIds.length ? await odoo.searchRead(session, "res.partner", [["id", "in", partnerIds]], ["id", "commercial_partner_id"], 0) : [];
    const company = new Map<number, number>(partners.map(p => [p.id, m2oId(p.commercial_partner_id) || p.id]));
    for (const r of rows) {
      const cid = r.partner ? company.get(r.partner) || r.partner : null; if (!cid) continue;
      const year = Number(r.date.slice(0, 4));
      const b = byClient.get(cid) || { n1: new Map(), n: new Map(), r24: new Map() };
      byClient.set(cid, b);
      if (r.date.slice(0, 10) >= from24) b.r24.set(r.pid, { qty: (b.r24.get(r.pid)?.qty || 0) + r.qty });
      const m = year === y ? b.n : year === y - 1 ? b.n1 : null; if (!m) continue;
      m.set(r.pid, { qty: (m.get(r.pid)?.qty || 0) + r.qty });
    }
  }
  return clients.map(c => {
    const h = byClient.get(c.id) || { n1: new Map(), n: new Map(), r24: new Map() };
    const { chosen, reason, products, free, extras, options } = propose(base, h.n1, h.n, y, h.r24);
    const pc: PrepCampaign = { campaign, status: "todo", orders: [], variantsTaken: [], plan: null, variants: base.variants, chosen, reason, products, free, extras, options, kit: base.kit };
    return { client: c, campaign: pc };
  });
}

export async function loadRdvPrep(session: odoo.OdooSession, client: any): Promise<RdvPrep> {
  const now = new Date(), y = now.getFullYear();
  const todayN = ymd(now);

  // Lectures indépendantes EN PARALLÈLE (avant : l'une après l'autre, ~20 allers-
  // retours avec Odoo) : famille du client, CA à date + tarif, campagnes, suivi MEA.
  const [family, { caF, cRow }, { campaigns, offersField, offerCampaign, offerRows }, { tracking, plans }, reseau] = await Promise.all([
    resolveClientFamily(session, client).catch(() => [client.id]),
    (async () => {
      const [caF, famille] = await Promise.all([caDateFields(session), hasFamilleField(session)]);
      const [cRow] = await odoo.searchRead(session, "res.partner", [["id", "=", client.id]],
        ["property_product_pricelist", ...(caF.n ? [caF.n] : []), ...(caF.n1 ? [caF.n1] : []), ...(famille ? [FAMILLE_FIELD] : [])], 1);
      return { caF, cRow };
    })(),
    loadCampaigns(session),
    clientPlans(session, client.id),
    loadAdherentReseau(session, client),
  ]);
  // Offres « Marcel & Fils » (nom de la MEA, de la variante ou du modèle) :
  // réservées aux adhérents du réseau Marcel & Fils (retours DC du 14/12/2026).
  const isMF = (name: string) => /marcel/i.test(name || "");
  const mfOk = isMF(reseau);
  const pricelist = Array.isArray(cRow?.property_product_pricelist) ? String(cRow.property_product_pricelist[1]) : null;

  // ── Campagnes + statut pour ce client ──
  const valid = campaigns.filter(c => fold(c.key));
  const offerIds = valid.flatMap(c => c.offers.map(o => o.id));
  const taken = new Map<string, { state: "pris" | "devis"; orders: string[]; variants: string[] }>();
  if (offerIds.length) {
    const orders: any[] = await odoo.searchRead(session, "sale.order",
      [["partner_id", "child_of", family], [offersField, "in", offerIds], ["state", "in", ["draft", "sent", "sale", "done"]]],
      ["name", "state", offersField], 0, "date_order desc");
    const offerName = new Map<number, string>(offerRows.map((r: any) => [r.id, String(r.display_name || "")]));
    for (const o of orders) for (const oid of (o[offersField] || []) as number[]) {
      const key = offerCampaign.get(oid); if (!key) continue;
      const t = taken.get(key) || { state: "devis" as const, orders: [], variants: [] };
      if (o.state === "sale" || o.state === "done") t.state = "pris";
      if (!t.orders.includes(o.name)) t.orders.push(o.name);
      const v = variantLabel(offerName.get(oid) || "");
      if (!t.variants.includes(v)) t.variants.push(v);
      taken.set(key, t);
    }
  }
  // Offres du cycle : MEA actives + toute MEA déjà faite / en devis par le
  // client, même terminée (ex. « ON PACK 2026 » passée par l'AZUR).
  // MEA « Exclusif Institut / Revendeur » : seulement pour ce type de client
  // (champ Famille), sauf si le client l'a déjà prise.
  const mfOnly = (c: MeaCampaign) => isMF(c.key) || (c.offers.length > 0 && c.offers.every(o => isMF(o.variant)));
  const active0 = valid.filter(c => taken.has(c.key) || (c.active && meaTargets(c, cRow) && (mfOk || !mfOnly(c))));
  // Offres de l'ANNÉE EN COURS seulement : un modèle de devis de la campagne
  // (archivé compris) a sa « Date début » (x_studio_date_debut_1) dans l'année.
  const active = await currentYearCampaigns(session, active0, y);

  // ── Modèles de devis des campagnes (produits mis en avant + kit) ──
  const { tLines, tlm, templates, pMap, minQty } = await loadTemplateCtx(session, active);
  const productIds = Array.from(pMap.keys());

  // ── Achats du client sur ces produits : N-1 (année complète) et N (à date) ──
  const [n1Map, nMap, r24Map] = productIds.length ? await Promise.all([
    qtyByProduct(session, family, `${y - 1}-01-01`, `${y - 1}-12-31`, productIds),
    qtyByProduct(session, family, `${y}-01-01`, todayN, productIds),
    // Base de calcul des propositions : 24 derniers mois (÷ 6 = moyenne sur 4 mois).
    qtyByProduct(session, family, ymd(monthsAgo(24)), todayN, productIds),
  ]) : [new Map(), new Map(), new Map()];

  // Variantes réservées à l'autre type de client (« Essentiel RETAIL » pour un
  // institut…) : ni proposées ni dans « Offre prévue ». Si plus rien ne reste,
  // on garde tout (MEA déjà prise par le client, par exemple).
  const kind = clientKind(cRow);
  const dropped = new Set<number>();
  for (const c of active) {
    const tpls = variantTemplates(templates, c);
    const unfit = tpls.filter(tp => !nameFits(String(tp.name || ""), kind) || (!mfOk && isMF(String(tp.name || ""))));
    if (unfit.length < tpls.length) unfit.forEach(tp => dropped.add(tp.id));
  }
  const ctx: TemplateCtx = { tLines, tlm, pMap, minQty, templates: templates.filter(tp => !dropped.has(tp.id)) };
  const prepCampaigns: PrepCampaign[] = active.map(c0 => {
    const fit = c0.offers.filter(o => nameFits(o.variant, kind) && (mfOk || !isMF(o.variant)));
    const c = fit.length ? { ...c0, offers: fit } : c0;
    const t = taken.get(c.key);
    const base = campaignBase(ctx, c);
    const prop = propose(base, n1Map, nMap, y, r24Map);
    // Client Marcel & Fils : le palier « Marcel & Fils », s'il existe, est TOUJOURS
    // proposé (prioritaire sur le palier calculé d'après les achats) — 16/12/2026.
    const mfVariant = mfOk ? base.variants.find(v => isMF(v.name)) : undefined;
    if (mfVariant && prop.options[mfVariant.id]) {
      const o = prop.options[mfVariant.id];
      Object.assign(prop, { chosen: mfVariant, reason: `Palier Marcel & Fils (prioritaire pour ce réseau). ${o.reason}`, products: o.products, free: o.free, extras: o.extras });
    }
    const { chosen, reason, products: prods, free, extras, options } = prop;
    return {
      campaign: c, status: t?.state || "todo", orders: t?.orders || [], variantsTaken: t?.variants || [],
      plan: plans.get(planKey(c.key, client.id)) || null,
      variants: base.variants, chosen, reason, products: prods, free, extras, options, kit: base.kit,
    };
  });

  // « Plus grosses baisses / hausses » par produit : bloc retiré de l'écran, plus
  // calculé (c'était la lecture la plus lourde : tous les mouvements du client sur
  // deux ans).
  const drops: ProductTrend[] = [], rises: ProductTrend[] = [];

  return {
    ca: { n: caF.n ? Number(cRow?.[caF.n]) || 0 : null, n1: caF.n1 ? Number(cRow?.[caF.n1]) || 0 : null },
    discount: pricelistDiscount(pricelist), pricelist,
    campaigns: prepCampaigns.sort((a, b) => ({ todo: 0, devis: 1, pris: 2 }[a.status] - { todo: 0, devis: 1, pris: 2 }[b.status])),
    drops, rises, tracking, family,
  };
}
