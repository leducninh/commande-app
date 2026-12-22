// lib/giftBudget.ts
// Gratuités du « Check de la commande » (demande de Sissi du 21/12/2026) :
//   • valeur, PLV et gratuités des offres de la commande en cours ;
//   • budget gratuités du client, lu dans le module Odoo « Suivi des budgets
//     gratuités » (wala_budget_gratuite) via la méthode gratuity.budget.flow_status
//     du module de liaison wala_flow_gratuite.
import * as odoo from "@/lib/odoo";

export interface GiftLine {
  productId: number; qty: number;
  list: number;            // prix catalogue HT
  cost?: number;           // prix d'achat HT (undefined : non lu)
  price: number;           // prix HT avant remise de 100 %
  plv: boolean; offer: boolean;
}

export const GIFT_PCT_LIMIT = 2;   // % du quota de gratuités du mois

const r2 = (n: number) => Math.round(n * 100) / 100;
const units = (ls: GiftLine[]) => ls.reduce((s, l) => s + l.qty, 0);
// Une PLV n'a souvent pas de prix catalogue : elle compte alors à son prix d'achat.
const valueOf = (l: GiftLine) => l.qty * (l.list || l.cost || 0);

// Prix d'achat des gratuités : un article sans prix d'achat compte 0 € (signalé).
export function giftSummary(lines: GiftLine[]) {
  const value = r2(lines.reduce((s, l) => s + valueOf(l), 0));
  const cost = r2(lines.reduce((s, l) => s + l.qty * (l.cost || 0), 0));
  const plv = lines.filter(l => l.plv), offers = lines.filter(l => l.offer);
  return {
    count: units(lines), value, cost, noCost: units(lines.filter(l => !l.cost)),
    plvCount: units(plv), plvCost: r2(plv.reduce((s, l) => s + l.qty * (l.cost || 0), 0)),
    plvNoCost: units(plv.filter(l => !l.cost)),
    offersCount: units(offers), offersValue: r2(offers.reduce((s, l) => s + valueOf(l), 0)),
  };
}

export interface GiftBudget {
  budget: string | false;
  is_test?: boolean; valuation?: "cost" | "list";
  year?: number; month?: number; month_label?: string;
  quota?: number; consumed?: number;   // cumul depuis janvier, hors commande en cours
  month_quota?: number;                // quota du mois en cours
  amount?: number;                     // commande en cours
  missing_cost?: string[]; over?: boolean; warning?: string;
  savedAt?: number;                    // hors ligne : date de la copie utilisée
}
export type GiftBudgetState = GiftBudget | "loading" | "missing" | "offline" | { error: string };

// Part de la commande dans le QUOTA DU MOIS (22/12/2026) : gratuités de la
// commande (valorisées comme le budget Odoo, prix d'achat par défaut) ÷ quota du
// mois. null : pas de budget connu ou quota du mois à 0.
export function quotaPct(b: GiftBudgetState, localCost: number): number | null {
  if (typeof b !== "object" || !("budget" in b) || !b.budget) return null;
  const monthQuota = b.month_quota ?? ((b.quota || 0) / (b.month || 12));
  return monthQuota > 0 ? ((b.amount ?? localCost) / monthQuota) * 100 : null;
}

// Couleur de l'encart : vert jusqu'à 2 % du quota du mois ; orange au-dessus de
// 2 % ET budget cumulé dépassé ; neutre au-dessus de 2 % dans le budget, ou sans
// budget connu (pas de quota → pas de pourcentage).
export function giftTone(count: number, pct: number | null, b: GiftBudgetState): "green" | "orange" | "muted" {
  if (!count) return "green";
  const over = typeof b === "object" && "budget" in b && !!b.budget && !!b.over;
  if (pct == null) return over ? "orange" : "muted";
  if (pct <= GIFT_PCT_LIMIT) return "green";
  return over ? "orange" : "muted";
}

const key = (session: odoo.OdooSession, partnerId: number) => `flow_gift_budget_${session.config?.db || ""}_${partnerId}`;

// Copie locale du mois en cours, montant de la commande recalculé sur l'appareil.
export function fromCache(c: GiftBudget, lines: GiftLine[], now = new Date()): GiftBudget | null {
  if (c.budget && (c.year !== now.getFullYear() || c.month !== now.getMonth() + 1)) return null;
  const amount = r2(lines.reduce((s, l) => s + l.qty * (c.valuation === "list" ? l.price || l.list : l.cost || 0), 0));
  return { ...c, amount, missing_cost: [], over: !!c.budget && amount > 0 && r2((c.consumed || 0) + amount) > r2(c.quota || 0) };
}

export async function loadGiftBudget(session: odoo.OdooSession, partnerId: number, lines: GiftLine[], orderId?: number): Promise<GiftBudgetState> {
  try {
    const b: GiftBudget = await odoo.callMethod(session, "gratuity.budget", "flow_status",
      [partnerId, lines.map(l => ({ product_id: l.productId, qty: l.qty, price: l.price })), orderId || false]);
    try { localStorage.setItem(key(session, partnerId), JSON.stringify({ ...b, savedAt: Date.now() })); } catch {}
    return b;
  } catch (e: any) {
    if (odoo.isNetworkError(e)) {
      try {
        const c = JSON.parse(localStorage.getItem(key(session, partnerId)) || "null");
        return (c && fromCache(c, lines)) || "offline";
      } catch { return "offline"; }
    }
    const msg = String(e?.message || e);
    // Modèle ou méthode absents : modules pas encore installés sur cette base.
    if (/flow_status|gratuity\.budget/.test(msg)) return "missing";
    return { error: msg.slice(0, 160) };
  }
}
