"use client";
// Contrôle de cohérence avant validation (bouton « Check » du panier) :
//   • montant comparé aux commandes des 12 derniers mois du client ;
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
  const [hist, setHist] = useState<{ avg: number; count: number; last?: { name: string; amount: number; date: string } } | null>(null);
  const [histError, setHistError] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const since = new Date(); since.setFullYear(since.getFullYear() - 1);
        const rows = await odoo.searchRead(session, "sale.order",
          [["partner_id", "child_of", client.id], ["state", "in", ["sale", "done"]], ["date_order", ">=", since.toISOString().slice(0, 10)], ["amount_untaxed", ">", 0]],
          ["name", "amount_untaxed", "date_order"], 200, "date_order desc");
        const avg = rows.length ? rows.reduce((s: number, r: any) => s + (r.amount_untaxed || 0), 0) / rows.length : 0;
        setHist({ avg, count: rows.length, last: rows[0] ? { name: rows[0].name, amount: rows[0].amount_untaxed, date: String(rows[0].date_order).slice(0, 10) } : undefined });
      } catch { setHistError(true); }
    })();
  }, [session, client.id]);

  const ratio = hist && hist.avg > 0 ? netTotal / hist.avg : null;
  const amountTone = ratio == null ? "muted" : ratio < 0.5 || ratio > 2 ? "orange" : "green";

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
  const budgetLine = () => {
    if (budget === "loading") return <span style={{ color: C.muted }}>Budget de gratuités : chargement…</span>;
    if (budget === "missing") return <span style={{ color: C.muted }}>Quota de gratuités : à définir.</span>;
    if (budget === "offline") return <span style={{ color: C.muted }}>Budget de gratuités indisponible hors ligne pour ce client.</span>;
    if ("error" in budget) return <span style={{ color: C.muted }}>Budget de gratuités indisponible : {budget.error}</span>;
    const b = budget as GiftBudget;
    if (!b.budget) return <span style={{ color: C.muted }}>Aucun budget de gratuités ne suit ce client.</span>;
    const used = (b.consumed || 0) + (b.amount || 0), left = (b.quota || 0) - used;
    return <>
      Budget {b.budget}{b.is_test ? " (test)" : ""} : <strong>{eur(used)}</strong> sur {eur(b.quota || 0)} à fin {b.month_label}
      {g.count > 0 && <>, dont {eur(b.amount || 0)} pour cette commande</>}
      {left >= 0 ? <> · reste <strong>{eur(left)}</strong></> : <> · <strong style={{ color: C.red }}>dépassé de {eur(-left)}</strong></>}
      {b.over && b.warning && <><br /><strong style={{ color: C.red }}>{b.warning}.</strong></>}
      {!!b.missing_cost?.length && <><br /><span style={{ color: C.muted }}>Sans prix d&apos;achat dans Odoo, donc compté à 0 € : {b.missing_cost.join(", ")}.</span></>}
      {b.savedAt && <><br /><span style={{ color: C.muted }}>Hors ligne : budget du {new Date(b.savedAt).toLocaleDateString("fr-FR")}, estimation.</span></>}
    </>;
  };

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

        <Row tone={amountTone} title="Montant">
          Cette commande : <strong>{eur(netTotal)} HT</strong><br />
          {histError ? "Historique indisponible (hors ligne ?)"
            : !hist ? "Chargement de l'historique…"
            : hist.count === 0 ? "Aucune commande confirmée sur les 12 derniers mois."
            : <>Moyenne sur 12 mois : <strong>{eur(hist.avg)} HT</strong> ({hist.count} commande{hist.count > 1 ? "s" : ""})
                {ratio != null && <> · {ratio >= 1 ? "+" : "−"}{Math.abs(Math.round((ratio - 1) * 100))} %</>}
                {hist.last && <><br />Dernière : {hist.last.name} · {eur(hist.last.amount)} · {hist.last.date.split("-").reverse().join("/")}</>}
                {amountTone === "orange" && <><br /><strong style={{ color: C.orange }}>Écart important avec l'habitude du client.</strong></>}</>}
        </Row>

        {/* Gratuités : rouge au lieu d'orange (22/12/2026) */}
        <Row tone={giftTone(g.count, pct, budget) === "orange" ? "red" : giftTone(g.count, pct, budget)} title="Gratuités">
          {g.count === 0 ? "Aucune gratuité." : <>
            {g.count} article{g.count > 1 ? "s" : ""} offert{g.count > 1 ? "s" : ""} · valeur catalogue {eur(g.value)}
            {/* % du quota du mois : orange au-delà de 2 %, vert jusqu'à 2 % */}
            <br /><span style={{ color: pct == null ? undefined : pct > GIFT_PCT_LIMIT ? C.red : C.green, fontWeight: pct == null ? undefined : 700 }}>
              Prix d&apos;achat <strong>{eur(g.cost)}</strong>
              {pct != null && typeof budget === "object" && "budget" in budget && <> · <strong>{pctText(pct)}</strong> du quota de {budget.month_label} ({eur(monthQuota)})</>}
            </span>
            {g.noCost > 0 && <span style={{ color: C.muted }}> ({g.noCost} sans prix d&apos;achat dans Odoo, compté{g.noCost > 1 ? "s" : ""} 0 €)</span>}
            {g.offersCount > 0 && <><br />Gratuités des offres = <strong>{eur(g.offersValue)}</strong></>}
            {g.plvCount > 0 && <><br />PLV offerte{g.plvCount > 1 ? "s" : ""} : {g.plvCount} · coût <strong>{eur(g.plvCost)}</strong>
              {g.plvNoCost > 0 && <span style={{ color: C.muted }}> ({g.plvNoCost} sans prix d&apos;achat dans Odoo)</span>}</>}
          </>}
          <br />{budgetLine()}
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
