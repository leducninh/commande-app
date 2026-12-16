// lib/freeType.ts
// Type de gratuité automatique, avec les MÊMES règles que le module Odoo
// « Automatisation des Gratuités » (automatisation_gratuites 19.0.1.4.0,
// models/sale_order_line.py) — demande du 16/12/2026.
//
// Flow envoie le type de gratuité sur la ligne : pour Odoo c'est un choix « manuel »,
// que le module ne recalcule pas. Flow calcule donc lui-même le même type, pour
// que le commercial le voie dans le panier (et puisse le changer).
//
// Règles (la première qui correspond l'emporte) :
//   1. Type de produit Frais de port                → geste_co_hors_quota
//   2. Compte gratuité Pertes et détériorés / WALA Logistique → pertes_deteriores / wala_logistique
//   3. Type de produit Sac(s) / PLV                 → sacs / plv
//   4. Compte gratuité Maison Dr.Hauschka           → la_maison_dr_hauschka
//   5. Type de commande Réclamation                 → reclamation
//   6. Compte gratuité eShop / Formation / Interne / Grands Comptes /
//      Matériel Animatrice / Matériel DC            → eshop / formation / wala_interne /
//                                                     grands_comptes / kit_animation / coffre_dc
//   7. Article CHARIOT-ESHOP → eshop ; Type de produit Meuble(s) / Kit animation → meuble / kit_animation
//   8. Sinon                                        → coffre_dc
import * as odoo from "@/lib/odoo";

const PRODUITS_ABSOLUS: Record<string, string> = { "frais de port": "geste_co_hors_quota" };
const COMPTES_ABSOLUS: Record<string, string> = { "pertes et deteriores": "pertes_deteriores", "wala logistique": "wala_logistique" };
const PRODUITS_PRIORITAIRES: Record<string, string> = { "sac": "sacs", "sacs": "sacs", "plv": "plv" };
const COMPTES_PRIORITAIRES: Record<string, string> = { "maison dr.hauschka": "la_maison_dr_hauschka" };
const TYPES_COMMANDE: Record<string, string> = { "reclamation": "reclamation" };
const COMPTES_SECONDAIRES: Record<string, string> = {
  "eshop": "eshop", "formation": "formation", "interne": "wala_interne",
  "grands comptes": "grands_comptes", "materiel animatrice": "kit_animation", "materiel dc": "coffre_dc",
};
const PRODUITS_SECONDAIRES: Record<string, string> = { "meuble": "meuble", "meubles": "meuble", "kit animation": "kit_animation" };
const ARTICLE_ESHOP = "CHARIOT-ESHOP";
export const TYPE_PAR_DEFAUT = "coffre_dc";

// Libellé normalisé comme le module : minuscules, sans accents, « - » → espace.
export function normLabel(v: any): string {
  if (!v) return "";
  return String(v).normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\x00-\x7f]/g, "")
    .toLowerCase().replace(/-/g, " ").split(/\s+/).filter(Boolean).join(" ");
}

// Compte gratuité du client : clé de la sélection et son libellé, normalisés (le
// module compare la valeur stockée ; on accepte aussi le libellé, plus sûr).
export type GiftAccount = string[];
const F_COMPTE = "x_studio_type_de_compte_gratuite";

export async function loadGiftAccount(session: odoo.OdooSession, client: any): Promise<GiftAccount> {
  if (!client?.id) return [];
  const key = `flow_gift_account_${client.id}`;
  try {
    const ids = [client.id, ...(Array.isArray(client.parent_id) && client.parent_id[0] ? [client.parent_id[0]] : [])];
    const [rows, sel] = await Promise.all([
      odoo.searchRead(session, "res.partner", [["id", "in", ids]], [F_COMPTE], 0),
      odoo.fieldSelection(session, "res.partner", F_COMPTE).catch(() => [] as { value: string; label: string }[]),
    ]);
    const val = (id: number) => rows.find((r: any) => r.id === id)?.[F_COMPTE] || "";
    const v = String(val(client.id) || (ids[1] ? val(ids[1]) : "") || "");
    const label = sel.find(s => s.value === v)?.label || "";
    const out = v ? Array.from(new Set([normLabel(v), normLabel(v.replace(/_/g, " ")), normLabel(label)].filter(Boolean))) : [];
    try { localStorage.setItem(key, JSON.stringify(out)); } catch {}
    return out;
  } catch (e) {
    if (odoo.isNetworkError(e)) { try { return JSON.parse(localStorage.getItem(key) || "[]"); } catch {} }
    return [];
  }
}

const productType = (p: any) => normLabel(Array.isArray(p?.x_type_de_produit_id) ? p.x_type_de_produit_id[1] : "");
const inMap = (map: Record<string, string>, keys: string[]) => { for (const k of keys) if (map[k]) return map[k]; return null; };

// Type de gratuité d'une ligne offerte, ou TYPE_PAR_DEFAUT.
// `orderTypeLabel` : libellé du Type de commande choisi dans le panier.
export function autoFreeType(product: any, account: GiftAccount, orderTypeLabel?: string): string {
  const tp = productType(product);
  const tc = normLabel(orderTypeLabel || "");
  const code = String(product?.default_code || "").trim().toUpperCase();
  return PRODUITS_ABSOLUS[tp]
    || inMap(COMPTES_ABSOLUS, account)
    || PRODUITS_PRIORITAIRES[tp]
    || inMap(COMPTES_PRIORITAIRES, account)
    || TYPES_COMMANDE[tc]
    || inMap(COMPTES_SECONDAIRES, account)
    || (code === ARTICLE_ESHOP ? "eshop" : null)
    || PRODUITS_SECONDAIRES[tp]
    || TYPE_PAR_DEFAUT;
}
