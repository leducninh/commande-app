"use client";
// Contrôle de cohérence avant validation (bouton « Check » du panier) :
//   • gratuités : valeur et part de la commande, coût des PLV, gratuités des offres,
//     budget cumulé du client (module Odoo « Suivi des budgets gratuités ») ;
//   • ruptures et franco de port.
// Informatif : rien n'est bloqué. S'ouvre d'office à la validation du devis :
// on confirme la création depuis ici (ou on revient au panier).
import { useEffect, useState } from "react";
import * as odoo from "@/lib/odoo";
import { FRANCO_HT, SHIPPING_FEE_HT } from "@/lib/franco";
import { useExit } from "@/components/motion";
import { giftSummary, giftTone, quotaPct, loadGiftBudget, GIFT_PCT_LIMIT, type GiftLine, type GiftBudget, type GiftBudgetState } from "@/lib/giftBudget";

const C = {
  white: "#fff", bg: "#f8fafc", text: "#0f172a", textSec: "#334155", muted: "#94a3b8", border: "#e2e8f0",
  green: "#16a34a", greenSoft: "#f0fdf4", orange: "#ea580c", orangeSoft: "#fff7ed", red: "#dc2626", redSoft: "#fef2f2",
  teal: "#0d9488",
};
const eur = (n: number) => n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });

interface Props {
  session: odoo.OdooSession;
  client: any;
  netTotal: number;                         // HT, après remises, hors frais de port
  gifts: GiftLine[];                        // articles offerts de la commande
  editOrderId?: number;                     // commande existante modifiée : pas comptée deux fois
  ruptures: { name: string; code?: string; qty: number; stock: number }[];
  shippingFee: boolean;
  onClose: () => void;
  onConfirm?: () => void;                   // ouvert à la validation : bouton de création
  confirmLabel?: string;
}

export default function OrderCheck({ session, client, netTotal, gifts, editOrderId, ruptures, shippingFee, onClose: onCloseProp, onConfirm, confirmLabel }: Props) {
  const [closing, onClose] = useExit(onCloseProp);   // fermeture animée
  // Gratuités : contenu figé à l'ouverture (le panier ne bouge pas derrière la fenêtre).
  const g = giftSummary(gifts);
  const [budget, setBudget] = useState<GiftBudgetState>("loading");
  useEffect(() => {
    let alive = true;
    loadGiftBudget(session, client.id, gifts, editOrderId).then(b => { if (alive) setBudget(b); });
    return () => { alive = false; };
  }, [session, client.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const pctText = (n: number) => `${n.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} %`;
  // Part de la commande dans le quota du mois (vert ≤ 2 %, cf. giftTone).
  const pct = quotaPct(budget, g.cost);
  const monthQuota = typeof budget === "object" && "budget" in budget && budget.budget
    ? budget.month_quota ?? ((budget.quota || 0) / (budget.month || 12)) : 0;
  // Lignes « Coffre DC » et « Reste » (liste à puces, 23/12/2026).
  const budgetItems = () => {
    const muted = (t: React.ReactNode) => [<li key="m" style={{ color: C.muted }}>{t}</li>];
    if (budget === "loading") return muted("Budget de gratuités : chargement…");
    if (budget === "missing") return muted("Quota de gratuités : à définir.");
    if (budget === "offline") return muted("Budget de gratuités indisponible hors ligne pour ce client.");
    if ("error" in budget) return muted(<>Budget de gratuités indisponible : {budget.error}</>);
    const b = budget as GiftBudget;
    if (!b.budget) return muted("Aucun budget de gratuités ne suit ce client.");
    const used = (b.consumed || 0) + (b.amount || 0), left = (b.quota || 0) - used;
    // Nom affiché : « Coffre DC » (le nom complet du budget reste dans Odoo), sauf budget Grands Comptes.
    const label = /grands?\s*comptes?/i.test(b.budget) ? "Grands Comptes" : "Coffre DC";
    return [
      <li key="b">{label} : <strong>{eur(used)}</strong> / {eur(b.quota || 0)} à fin {b.month_label}{g.count > 0 && <>, dont {eur(b.amount || 0)} pour cette commande</>}</li>,
      <li key="r">{left >= 0 ? <>Reste : <strong>{eur(left)}</strong></> : <strong style={{ color: C.red }}>Dépassé de {eur(-left)}</strong>}</li>,
      ...(b.over && b.warning ? [<li key="w"><strong style={{ color: C.red }}>{b.warning}.</strong></li>] : []),
      ...(b.missing_cost?.length ? [<li key="c" style={{ color: C.muted }}>Sans prix d&apos;achat dans Odoo, donc compté à 0 € : {b.missing_cost.join(", ")}.</li>] : []),
      ...(b.savedAt ? [<li key="o" style={{ color: C.muted }}>Hors ligne : budget du {new Date(b.savedAt).toLocaleDateString("fr-FR")}, estimation.</li>] : []),
    ];
  };
  const ulStyle = { margin: "4px 0 0", paddingLeft: 18 } as const;

  const Row = ({ tone, title, children }: { tone: "green" | "orange" | "red" | "muted"; title: string; children: React.ReactNode }) => {
    const col = tone === "green" ? C.green : tone === "orange" ? C.orange : tone === "red" ? C.red : C.muted;
    const bg = tone === "green" ? C.greenSoft : tone === "orange" ? C.orangeSoft : tone === "red" ? C.redSoft : C.bg;
    return (
      <div style={{ background: bg, borderRadius: 12, padding: "11px 13px", marginBottom: 10, borderLeft: `4px solid ${col}` }}>
        <div style={{ fontSize: 12, fontWeight: 800, color: col, marginBottom: 4 }}>{title}</div>
        <div style={{ fontSize: 12.5, color: C.textSec, lineHeight: 1.5 }}>{children}</div>
      </div>
    );
  };

  return (
    <div onClick={onClose} className={closing ? "ov closing" : "ov"} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 250, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 440, maxHeight: "85vh", overflowY: "auto", background: C.white, borderRadius: 18, padding: "20px 20px 16px", boxShadow: "0 20px 25px rgba(0,0,0,0.12)", fontFamily: "'DM Sans', sans-serif" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: C.text }}>Check de la commande</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 16, color: C.muted, cursor: "pointer" }}>✕</button>
        </div>

        {/* Gratuités : rouge au lieu d'orange (22/12/2026) */}
        <Row tone={giftTone(g.count, pct, budget) === "orange" ? "red" : giftTone(g.count, pct, budget)} title="Gratuités">
          {/* Présentation en liste (demande du 23/12/2026) :
              N articles offerts : valeur catalogue (% du total) · Quota · Coffre DC · Reste */}
          {g.count === 0 ? "Aucune gratuité." : <strong>{g.count} article{g.count > 1 ? "s" : ""} offert{g.count > 1 ? "s" : ""} :</strong>}
          <ul style={ulStyle}>
            {g.count > 0 && <>
              <li>Valeur catalogue : <strong>{eur(g.value)}</strong>{netTotal > 0 && <> ; {pctText((g.value / netTotal) * 100)} du total de la commande</>}</li>
              {/* Quota du mois : prix d'achat des gratuités / quota du mois — vert jusqu'à 2 %, rouge au-delà */}
              <li style={{ color: pct == null ? undefined : pct > GIFT_PCT_LIMIT ? C.red : C.green, fontWeight: pct == null ? undefined : 700 }}>
                {monthQuota > 0 && pct != null
                  ? <>Quota : <strong>{eur(g.cost)}</strong> / {eur(monthQuota)} ({pctText(pct)} du quota de {typeof budget === "object" && "month_label" in budget ? budget.month_label : "ce mois"})</>
                  : <>Prix d&apos;achat : <strong>{eur(g.cost)}</strong></>}
                {g.noCost > 0 && <span style={{ color: C.muted, fontWeight: 400 }}> ({g.noCost} sans prix d&apos;achat dans Odoo, compté{g.noCost > 1 ? "s" : ""} 0 €)</span>}
              </li>
            </>}
            {budgetItems()}
            {g.offersCount > 0 && <li>Gratuités des offres = <strong>{eur(g.offersValue)}</strong></li>}
            {g.plvCount > 0 && <li>PLV offerte{g.plvCount > 1 ? "s" : ""} : {g.plvCount} · coût <strong>{eur(g.plvCost)}</strong>
              {g.plvNoCost > 0 && <span style={{ color: C.muted }}> ({g.plvNoCost} sans prix d&apos;achat dans Odoo)</span>}</li>}
          </ul>
        </Row>

        <Row tone={ruptures.length ? "red" : "green"} title="Ruptures">
          {ruptures.length === 0 ? "Tout est en stock." : <>
            {ruptures.map((r, i) => <div key={i}>• {r.code ? `${r.code} — ` : ""}{r.name} : {r.qty} demandé{r.qty > 1 ? "s" : ""}, {r.stock} livré{r.stock > 1 ? "s" : ""}</div>)}
            <div style={{ marginTop: 4 }}>Quantité totale saisie sur le devis ; la rupture est signalée dans la note interne.</div>
          </>}
        </Row>

        <Row tone={shippingFee ? "orange" : "green"} title="Franco de port">
          {shippingFee
            ? <>Sous le franco de {eur(FRANCO_HT)} HT : frais de livraison de <strong>{eur(SHIPPING_FEE_HT)} HT</strong> ajoutés. Il manque {eur(FRANCO_HT - netTotal)}.</>
            : netTotal > 0 ? <>Franco atteint ({eur(FRANCO_HT)} HT).</> : "Panier vide."}
        </Row>

        {onConfirm && (
          <div style={{ display: "flex", gap: 10, marginTop: 6 }}>
            <button onClick={onClose}
              style={{ flex: 1, padding: "13px 0", borderRadius: 999, border: `1.5px solid ${C.border}`, background: C.white, color: C.textSec, fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
              Modifier
            </button>
            <button onClick={onConfirm} autoFocus
              style={{ flex: 2, padding: "13px 0", borderRadius: 999, border: "none", background: "#2dd4bf", color: C.text, fontSize: 14, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>
              {confirmLabel || "Créer le devis"} →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
