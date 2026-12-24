"use client";
// Contrôle de cohérence avant validation (bouton « Check » du panier) :
//   • gratuités : valeur catalogue et part du total (≤ 3 %), quota du mois,
//     Coffre DC cumulé et reste (module Odoo « Suivi des budgets gratuités ») ;
//   • ruptures et franco de port.
// Informatif : rien n'est bloqué. S'ouvre d'office à la validation du devis :
// on confirme la création depuis ici (ou on revient au panier).
import { useEffect, useState } from "react";
import * as odoo from "@/lib/odoo";
import { FRANCO_HT, SHIPPING_FEE_HT } from "@/lib/franco";
import { useExit } from "@/components/motion";
import { giftSummary, loadGiftBudget, type GiftLine, type GiftBudget, type GiftBudgetState } from "@/lib/giftBudget";

const GIFT_TOTAL_LIMIT = 3;   // % du total de la commande (valeur catalogue des gratuités)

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
  // Règle du 24/12/2026 : valeur catalogue des gratuités ≤ 3 % du total de la
  // commande → vert ; au-delà → rouge + « ATTENTION ».
  const totalPct = netTotal > 0 ? (g.value / netTotal) * 100 : null;
  const overLimit = g.count > 0 && (totalPct == null ? g.value > 0 : totalPct > GIFT_TOTAL_LIMIT + 1e-9);
  const b = typeof budget === "object" && "budget" in budget && budget.budget ? budget as GiftBudget : null;
  const monthQuota = b ? b.month_quota ?? ((b.quota || 0) / (b.month || 12)) : 0;
  const used = b ? (b.consumed || 0) + (b.amount || 0) : 0;
  const left = b ? (b.quota || 0) - used : 0;
  const budgetLabel = b && /grands?\s*comptes?/i.test(String(b.budget)) ? "Grands Comptes cumulé" : "Coffre DC cumulé";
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

        {/* Gratuités (24/12/2026) : valeur catalogue (% du total, vert ≤ 3 %, rouge au-delà),
            Quota du mois, Coffre DC cumulé, Reste — rien d'autre. */}
        <Row tone={overLimit ? "red" : "green"} title="Gratuités">
          {g.count === 0 ? "Aucune gratuité." : <>
            <strong>{g.count} article{g.count > 1 ? "s" : ""} offert{g.count > 1 ? "s" : ""} :</strong>
            <ul style={ulStyle}>
              <li>Valeur catalogue : <strong>{eur(g.value)}</strong>
                {totalPct != null && <> ; <strong style={{ color: overLimit ? C.red : C.green }}>{pctText(totalPct)}</strong> du total de la commande</>}</li>
              {b && monthQuota > 0 && <li>Quota {b.month_label} : <strong>{eur(g.cost)}</strong> / {eur(monthQuota)}</li>}
              {b && <li>{budgetLabel} : <strong>{eur(used)}</strong> / {eur(b.quota || 0)} à fin {b.month_label}, dont {eur(b.amount || 0)} pour cette commande</li>}
              {b && <li>{left >= 0 ? <>Reste : <strong>{eur(left)}</strong></> : <>Reste : <strong style={{ color: C.red }}>dépassé de {eur(-left)}</strong></>}</li>}
            </ul>
            {overLimit && <div style={{ marginTop: 6, fontWeight: 800, color: C.red }}>⚠ ATTENTION : les gratuités dépassent 3 % du total commande</div>}
          </>}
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
