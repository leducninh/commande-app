"use client";
// Tableau « CA Equipes Terrain » (tableau de bord) : reprise de la feuille REPORTING
// du tableau de bord Odoo du même nom — calcul dans lib/caEquipes.
import { Fragment, useEffect, useState } from "react";
import * as odoo from "@/lib/odoo";
import { trackFresh } from "@/lib/offlinePreload";
import { loadCaEquipes, type CaEquipes, type CaRow } from "@/lib/caEquipes";
import { Sk } from "@/components/motion";

const C = {
  text: "#0f172a", textSec: "#334155", muted: "#94a3b8", mutedDark: "#64748b", border: "#e2e8f0", line: "#f1f5f9",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa", team: "#f8fafc", total: "#0f766e",
  green: "#15803d", greenSoft: "#dcfce7", orange: "#c2410c", orangeSoft: "#ffedd5",
};
const nf = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 });
const eur = (n: number) => `${nf.format(Math.round(n)).replace(/ | /g, " ")} €`;
const ratio = (a: number, b: number) => (b ? a / b : null);

type Kind = "total" | "team" | "row";

export default function CaEquipesTable({ session }: { session: odoo.OdooSession }) {
  const [data, setData] = useState<CaEquipes | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    trackFresh("CA équipes", loadCaEquipes(session)).then(d => { if (alive) setData(d); })
      .catch(e => { if (alive) setError(odoo.isNetworkError(e) ? "Pas encore téléchargé pour le hors-ligne (pastille réseau › Télécharger)." : String(e?.message || e)); });
    return () => { alive = false; };
  }, [session]);

  if (error) return <div style={{ padding: 16, color: C.mutedDark, fontSize: 13 }}>{error}</div>;
  if (!data) return <Sk h={460} r={12} />;

  const d = data;
  const dateStr = d.today.toLocaleDateString("fr-FR", { timeZone: "UTC", day: "numeric", month: "long", year: "numeric" });
  const cap = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();
  const timePct = Math.round(d.timePct * 100);

  // ── Cellules ──
  const num = (kind: Kind, extra: React.CSSProperties = {}): React.CSSProperties => ({
    padding: kind === "row" ? "8px 8px" : "10px 8px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums",
    fontSize: kind === "row" ? 12.5 : 13, fontWeight: kind === "row" ? 500 : 800,
    color: kind === "total" ? "#fff" : C.text, ...extra,
  });
  const groupStart: React.CSSProperties = { borderLeft: `1px solid ${C.border}` };
  const money = (n: number, kind: Kind, extra: React.CSSProperties = {}) => (
    <td style={num(kind, extra)}>{n ? eur(n) : <span style={{ color: kind === "total" ? "rgba(255,255,255,.55)" : C.muted }}>—</span>}</td>
  );
  // Écart = budget − réalisé : négatif = objectif dépassé (vert).
  const gap = (budget: number, done: number, kind: Kind, extra: React.CSSProperties = {}) => {
    const v = budget - done;
    if (!budget) return <td style={num(kind, extra)}><span style={{ color: kind === "total" ? "rgba(255,255,255,.55)" : C.muted }}>—</span></td>;
    const over = v < 0;
    const color = kind === "total" ? "#fff" : over ? C.green : C.textSec;
    return <td style={num(kind, { color, ...extra })}>{over ? `+${eur(-v)}` : eur(v)}</td>;
  };
  // R/O : pastille verte si au-dessus du temps passé (en avance), orange sinon ; YTD : neutre.
  const ro = (r: number | null, kind: Kind, colored: boolean) => {
    if (r == null) return <td style={num(kind)}><span style={{ color: C.muted }}>—</span></td>;
    const p = Math.round(r * 100);
    const ahead = r > d.timePct;
    const bg = !colored ? (kind === "total" ? "rgba(255,255,255,.16)" : C.line) : ahead ? C.greenSoft : C.orangeSoft;
    const fg = !colored ? (kind === "total" ? "#fff" : C.textSec) : ahead ? C.green : C.orange;
    return (
      <td style={num(kind, { padding: "5px 8px" })}>
        <span title={colored ? (ahead ? "En avance sur le temps passé" : "En retard sur le temps passé") : undefined}
          style={{ display: "inline-block", minWidth: 44, padding: "3px 7px", borderRadius: 999, background: bg, color: fg, fontSize: 12, fontWeight: 800, textAlign: "center" }}>
          {p}%
        </span>
      </td>
    );
  };

  const Row = ({ r, kind, last }: { r: CaRow; kind: Kind; last?: boolean }) => {
    const bg = kind === "total" ? C.total : kind === "team" ? C.team : "#fff";
    const border = kind === "row" && !last ? `1px solid ${C.line}` : kind === "team" ? `1px solid ${C.border}` : "none";
    return (
      <tr style={{ background: bg, borderBottom: border }}>
        <td style={{
          position: "sticky", left: 0, zIndex: 1, background: bg, padding: kind === "row" ? "8px 10px 8px 22px" : "10px 10px",
          textAlign: "left", whiteSpace: "nowrap", minWidth: 150,
          fontSize: kind === "row" ? 13 : 12, fontWeight: kind === "row" ? 600 : 800, letterSpacing: kind === "row" ? 0 : 0.5,
          textTransform: kind === "row" ? "none" : "uppercase", color: kind === "total" ? "#fff" : kind === "team" ? C.tealDark : C.text,
          borderRight: `1px solid ${kind === "total" ? "rgba(255,255,255,.15)" : C.border}`,
        }}>{r.name}</td>
        {money(r.todayOrders, kind)}
        {money(r.todayShipped, kind)}
        {money(r.month, kind, groupStart)}
        {money(r.monthBudget, kind)}
        {gap(r.monthBudget, r.month, kind)}
        {ro(ratio(r.month, r.monthBudget), kind, true)}
        {money(r.pending, kind)}
        {money(r.ytd, kind, groupStart)}
        {money(r.ytdBudget, kind)}
        {gap(r.ytdBudget, r.ytd, kind)}
        {ro(ratio(r.ytd, r.ytdBudget), kind, false)}
      </tr>
    );
  };

  // ── En-têtes ──
  const band = (label: string, span: number, first = false): React.ReactNode => (
    <th colSpan={span} style={{ padding: "10px 12px 6px", textAlign: "center", fontSize: 11, fontWeight: 800, letterSpacing: 1, color: C.tealDark, textTransform: "uppercase", borderBottom: `2px solid ${C.teal}`, ...(first ? {} : groupStart) }}>{label}</th>
  );
  const th = (label: string, sub?: string, extra: React.CSSProperties = {}): React.ReactNode => (
    <th style={{ padding: "8px 8px", textAlign: "right", verticalAlign: "bottom", whiteSpace: "nowrap", borderBottom: `1px solid ${C.border}`, ...extra }}>
      <div style={{ fontSize: 11.5, fontWeight: 700, color: C.textSec }}>{label}</div>
      {sub && <div style={{ fontSize: 10.5, fontWeight: 500, color: C.muted, marginTop: 1 }}>{sub}</div>}
    </th>
  );
  const chip = (label: string, value: React.ReactNode, extra?: React.ReactNode) => (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", borderRadius: 12, background: C.team, border: `1px solid ${C.border}` }}>
      <div>
        <div style={{ fontSize: 10.5, fontWeight: 700, color: C.muted, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</div>
        <div style={{ fontSize: 13.5, fontWeight: 800, color: C.text }}>{value}</div>
      </div>
      {extra}
    </div>
  );

  return (
    <div>
      {/* Période */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
        {chip("Date du jour", dateStr)}
        {chip("Mois en cours", cap(d.monthLabel), (
          <div title="Jours ouvrés écoulés / jours ouvrés du mois" style={{ minWidth: 120 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, color: C.mutedDark, fontWeight: 700, marginBottom: 4 }}>
              <span>Temps passé</span><span>{timePct}%</span>
            </div>
            <div style={{ height: 6, borderRadius: 999, background: C.border, overflow: "hidden" }}>
              <div style={{ width: `${Math.min(100, timePct)}%`, height: "100%", background: C.teal, borderRadius: 999 }} />
            </div>
          </div>
        ))}
        {chip("Cumul arrêté à fin", d.ytdLabel === "—" ? "—" : cap(d.ytdLabel))}
      </div>

      <div style={{ overflowX: "auto", border: `1px solid ${C.border}`, borderRadius: 14 }}>
        <table style={{ borderCollapse: "collapse", width: "100%", minWidth: 960, fontFamily: "inherit" }}>
          <thead>
            <tr>
              <th rowSpan={2} style={{ position: "sticky", left: 0, zIndex: 2, background: "#fff", padding: "10px 12px", textAlign: "left", verticalAlign: "bottom", fontSize: 11.5, fontWeight: 700, color: C.textSec, borderBottom: `1px solid ${C.border}`, borderRight: `1px solid ${C.border}` }}>Équipe / vendeur</th>
              {band("Aujourd'hui", 2, true)}
              {band("Mois en cours · CA direct", 5)}
              {band("Cumul YTD · CA direct & indirect", 4)}
            </tr>
            <tr>
              {th("Cdes saisies")}
              {th("Cdes expédiées")}
              {th("Réalisé", undefined, groupStart)}
              {th("Budget")}
              {th("Écart", "reste à faire")}
              {th("R/O")}
              {th("Cdes en cours", "expé ce mois")}
              {th("Réalisé", undefined, groupStart)}
              {th("Budget")}
              {th("Écart", "reste à faire")}
              {th("R/O")}
            </tr>
          </thead>
          <tbody>
            <Row r={d.total} kind="total" />
            {d.groups.map(g => (
              <Fragment key={g.name}>
                <Row r={g.total} kind="team" />
                {!g.single && g.rows.map((r, i) => <Row key={r.name} r={r} kind="row" last={i === g.rows.length - 1} />)}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {d.warnings.length > 0 && <div style={{ marginTop: 8, fontSize: 11.5, color: C.orange }}>{d.warnings.join(" · ")}</div>}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 14, marginTop: 10, fontSize: 11, color: C.mutedDark }}>
        <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 10, height: 10, borderRadius: 999, background: C.greenSoft, border: `1px solid ${C.green}` }} />R/O au-dessus du temps passé (en avance)</span>
        <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 10, height: 10, borderRadius: 999, background: C.orangeSoft, border: `1px solid ${C.orange}` }} />en retard</span>
        <span style={{ color: C.green, fontWeight: 700 }}>+ … €</span><span style={{ marginLeft: -10 }}>= objectif dépassé</span>
        <span style={{ marginLeft: "auto" }}>Source : tableau de bord Odoo « CA Equipes Terrain »</span>
      </div>
    </div>
  );
}
