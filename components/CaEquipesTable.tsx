"use client";
// Tableau « CA Equipes Terrain » (tableau de bord) : reprise de la feuille REPORTING
// du tableau de bord Odoo du même nom — calcul dans lib/caEquipes.
import { Fragment, useEffect, useState } from "react";
import * as odoo from "@/lib/odoo";
import { loadCaEquipes, type CaEquipes, type CaRow } from "@/lib/caEquipes";
import { Sk } from "@/components/motion";

const C = {
  text: "#0f172a", textSec: "#334155", muted: "#64748b", border: "#e2e8f0",
  head: "#5b9bd5", headSoft: "#dbe8f5", band: "#cfe0f1", green: "#7cb36b", orange: "#f5c08f",
};
const eur = (n: number) => `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 0 }).format(Math.round(n)).replace(/ | /g, " ")}€`;
const pct = (a: number, b: number) => b ? `${Math.round((a / b) * 100)}%` : "—";

export default function CaEquipesTable({ session }: { session: odoo.OdooSession }) {
  const [data, setData] = useState<CaEquipes | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    loadCaEquipes(session).then(d => { if (alive) setData(d); })
      .catch(e => { if (alive) setError(odoo.isNetworkError(e) ? "Hors ligne : tableau indisponible." : String(e?.message || e)); });
    return () => { alive = false; };
  }, [session]);

  if (error) return <div style={{ padding: 16, color: C.muted, fontSize: 13 }}>{error}</div>;
  if (!data) return <Sk h={420} r={12} />;

  const d = data;
  const dateStr = d.today.toLocaleDateString("fr-FR", { timeZone: "UTC" });
  const cellN: React.CSSProperties = { padding: "5px 8px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" };
  const gap = <td style={{ width: 14, background: "#fff" }} />;
  const Row = ({ r, kind }: { r: CaRow; kind: "total" | "team" | "row" }) => {
    const bold = kind !== "row";
    const bg = kind === "total" ? C.band : kind === "team" ? C.headSoft : "#fff";
    const style: React.CSSProperties = { ...cellN, background: bg, fontWeight: bold ? 800 : 500, color: C.text, fontSize: 12.5 };
    const ahead = r.monthBudget ? r.month / r.monthBudget > d.timePct : false;
    return (
      <tr>
        <td style={{ ...style, textAlign: "left", minWidth: 150 }}>{kind === "total" || kind === "team" ? r.name.toUpperCase() : r.name}</td>
        {gap}
        <td style={style}>{eur(r.todayOrders)}</td><td style={style}>{eur(r.todayShipped)}</td>
        {gap}
        <td style={style}>{eur(r.month)}</td><td style={style}>{eur(r.monthBudget)}</td><td style={style}>{eur(r.monthBudget - r.month)}</td><td style={style}>{pct(r.month, r.monthBudget)}</td>
        <td title={ahead ? "en avance" : "en retard"} style={{ width: 16, padding: 0, background: r.monthBudget ? (ahead ? C.green : C.orange) : bg }} />
        <td style={style}>{r.pending ? eur(r.pending) : ""}</td>
        {gap}
        <td style={style}>{eur(r.ytd)}</td><td style={style}>{eur(r.ytdBudget)}</td><td style={style}>{eur(r.ytdBudget - r.ytd)}</td><td style={style}>{pct(r.ytd, r.ytdBudget)}</td>
      </tr>
    );
  };
  const th: React.CSSProperties = { padding: "4px 8px", fontSize: 11.5, fontWeight: 600, color: C.textSec, textAlign: "center", whiteSpace: "nowrap", background: C.headSoft };
  const sub: React.CSSProperties = { ...th, fontSize: 10, fontStyle: "italic", fontWeight: 400, color: C.muted };
  const band: React.CSSProperties = { padding: "7px 8px", fontSize: 13.5, fontWeight: 800, color: C.text, textAlign: "center", background: C.head };
  const info: React.CSSProperties = { padding: "6px 10px", fontSize: 12.5, color: C.text, background: C.headSoft, whiteSpace: "nowrap" };
  const spacer = (n: number) => <tr><td colSpan={n} style={{ height: 10 }} /></tr>;
  const COLS = 17;

  return (
    <div style={{ overflowX: "auto" }}>
      <table style={{ borderCollapse: "separate", borderSpacing: 0, width: "100%", minWidth: 980, fontFamily: "inherit" }}>
        <tbody>
          <tr>
            <td />{gap}
            <td colSpan={2} style={info}>Date du jour : <b>{dateStr}</b></td>{gap}
            <td colSpan={6} style={info}>Mois en cours : <b>{d.monthLabel}</b><span style={{ float: "right", fontSize: 11, fontStyle: "italic" }}>temps passé : {Math.round(d.timePct * 100)}%</span></td>{gap}
            <td colSpan={4} style={info}>CA arrêté à fin : <b>{d.ytdLabel}</b></td>
          </tr>
          {spacer(COLS)}
          <tr>
            <td />{gap}
            <td colSpan={2} style={band}>AUJOURD'HUI</td>{gap}
            <td colSpan={6} style={band}>MOIS EN COURS</td>{gap}
            <td colSpan={4} style={band}>CUMUL YTD</td>
          </tr>
          <tr>
            <td />{gap}
            <td style={th}>cdes saisies</td><td style={th}>cdes expédiées</td>{gap}
            <td style={th}>RÉALISÉ</td><td style={th}>BUDGET</td><td style={th}>ÉCART (€)</td><td style={th}>R/O</td><td style={th} /><td style={th}>Cde en cours</td>{gap}
            <td style={th}>RÉALISÉ</td><td style={th}>BUDGET</td><td style={th}>ÉCART (€)</td><td style={th}>R/O</td>
          </tr>
          <tr>
            <td />{gap}
            <td style={sub}>aujourd'hui</td><td style={sub}>aujourd'hui</td>{gap}
            <td style={sub}>CA Direct</td><td style={sub}>CA Direct</td><td style={sub}>(reste à faire)</td><td style={sub} /><td style={sub} /><td style={sub}>(expé ce mois)</td>{gap}
            <td style={sub}>CA Direct &amp; Indirect</td><td style={sub}>CA Direct &amp; Indirect</td><td style={sub}>(reste à faire)</td><td style={sub} />
          </tr>
          {spacer(COLS)}
          <Row r={d.total} kind="total" />
          {d.groups.map(g => (
            <Fragment key={g.name}>
              {spacer(COLS)}
              <Row r={g.total} kind="team" />
              {!g.single && g.rows.map(r => <Row key={r.name} r={r} kind="row" />)}
            </Fragment>
          ))}
        </tbody>
      </table>
      {d.warnings.length > 0 && <div style={{ marginTop: 8, fontSize: 11.5, color: "#ea580c" }}>{d.warnings.join(" · ")}</div>}
      <div style={{ marginTop: 8, fontSize: 11, color: C.muted }}>Source : tableau de bord Odoo « CA Equipes Terrain » (budgets et définitions), montants recalculés en direct. Couleur : vert = R/O au-dessus du temps passé (en avance), orange = en retard.</div>
    </div>
  );
}
