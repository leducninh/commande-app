"use client";
// Tableau de bord « Mes MEA » (écran indépendant, ouvert depuis l'accueil) :
// pour chaque MEA active, les clients du commercial qui ont pris / ont un devis /
// sont à proposer, leur prochain RDV (ou « Planifier ») et la prévision du
// commercial (offre envisagée + note) — pour préparer ses RDV.
import LogoutButton from "@/components/LogoutButton";
import HomeButton from "@/components/HomeButton";
import { useCallback, useEffect, useMemo, useState } from "react";
import { TubeLoader } from "@/components/motion";
import * as odoo from "@/lib/odoo";
import { linkedPartnerId } from "@/lib/calendar";
import { loadBatchBdc, pricelistDiscount } from "@/lib/rdvPrep";
import { buildBdc, downloadBlob, loadBdcImages } from "@/lib/bdcExcel";
import { loadMeaData, savePlan, planKey, saveLocalPlan, meaTargets, type MeaData, type Plan } from "@/lib/meaTracking";
import AppointmentModal from "@/components/AppointmentModal";
import { getMineOnly, setMineOnly } from "@/lib/clients";

const C = {
  bg: "#f8fafc", white: "#fff", text: "#0f172a", textSec: "#334155", muted: "#94a3b8", border: "#e2e8f0",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa", green: "#16a34a", greenSoft: "#f0fdf4",
  orange: "#ea580c", orangeSoft: "#fff7ed", red: "#dc2626",
};
const fmtEUR = (n: number) => new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(n);
const toOdoo = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
type Status = "todo" | "devis" | "pris" | "ne";
// Compteurs (non cliquables) : « Ont pris » réunit commandes confirmées et devis en cours.
type Tab = "todo" | "pris" | "ne";
const TAB_LABEL: Record<Tab, string> = { todo: "À proposer", pris: "Ont pris", ne: "N/A" };
// Sous-groupes de la liste, dans cet ordre.
const STATUS_ORDER: Status[] = ["todo", "pris", "ne", "devis"];
const STATUS_LABEL: Record<Status, string> = { todo: "À proposer", pris: "Ont pris", ne: "N/A", devis: "En devis" };
const STAT: Record<Status, { label: string; color: string; soft: string }> = {
  todo: { label: "À proposer", color: "#334155", soft: "#eef2f6" },
  devis: { label: "Devis en cours", color: "#ea580c", soft: "#fff7ed" },
  pris: { label: "Ont pris", color: "#16a34a", soft: "#f0fdf4" },
  ne: { label: "N/A", color: "#94a3b8", soft: "#f1f5f9" },
};

// Clients « indirects » : étiquette contenant « indirect » sur la fiche client,
// ou sur au moins une de leurs commandes (ex. « CA indirect », « CA Indirect Mlle Bio »).
async function loadIndirect(session: odoo.OdooSession, ids: number[]): Promise<Set<number>> {
  const out = new Set<number>();
  if (!ids.length) return out;
  const byTag: any[] = await odoo.searchRead(session, "res.partner", [["id", "in", ids], ["category_id.name", "ilike", "indirect"]], ["id"], 0).catch(() => []);
  byTag.forEach(p => out.add(p.id));
  const orders: any[] = await odoo.searchRead(session, "sale.order",
    [["partner_id.commercial_partner_id", "in", ids], ["tag_ids.name", "ilike", "indirect"], ["state", "!=", "cancel"]], ["partner_id"], 0).catch(() => []);
  const pids = Array.from(new Set(orders.map(o => o.partner_id?.[0]).filter(Boolean))) as number[];
  if (pids.length) {
    const parts: any[] = await odoo.searchRead(session, "res.partner", [["id", "in", pids]], ["commercial_partner_id"], 0).catch(() => []);
    parts.forEach(p => out.add(p.commercial_partner_id?.[0] || p.id));
  }
  return out;
}

// Regroupements : Adhérent réseau / Catégorie statistique (many2one sur la fiche
// client). Champ absent de la base : ignoré (regroupement « Non renseigné »).
export const GROUP_FIELDS = { reseau: "x_adherent_reseau_id", categorie: "x_categorie_statistique_id" } as const;
type GroupBy = "none" | keyof typeof GROUP_FIELDS;
async function loadGroups(session: odoo.OdooSession, ids: number[]): Promise<Record<keyof typeof GROUP_FIELDS, Map<number, string>>> {
  const out = { reseau: new Map<number, string>(), categorie: new Map<number, string>() };
  if (!ids.length) return out;
  const meta: any = await odoo.callMethod(session, "res.partner", "fields_get", [Object.values(GROUP_FIELDS)], { attributes: ["type"] }).catch(() => ({}));
  const fields = (Object.keys(GROUP_FIELDS) as (keyof typeof GROUP_FIELDS)[]).filter(k => meta?.[GROUP_FIELDS[k]]);
  if (!fields.length) return out;
  const rows: any[] = await odoo.searchRead(session, "res.partner", [["id", "in", ids]], ["id", ...fields.map(k => GROUP_FIELDS[k])], 0).catch(() => []);
  for (const r of rows) for (const k of fields) { const v = r[GROUP_FIELDS[k]]; if (Array.isArray(v) && v[1]) out[k].set(r.id, String(v[1])); }
  return out;
}
const NO_GROUP = "Non renseigné";

// Prochain RDV (non annulé) de chaque client, sur les 6 mois à venir.
async function loadNextVisits(session: odoo.OdooSession): Promise<Map<number, Date>> {
  const now = new Date(), to = new Date(); to.setMonth(to.getMonth() + 6);
  const domain = [["user_id", "=", session.uid], ["start", ">=", toOdoo(now)], ["start", "<=", toOdoo(to)]];
  const rows = await odoo.searchRead(session, "calendar.event", domain, ["start", "res_model", "res_id", "x_studio_annul"], 0, "start asc")
    .catch(() => [] as any[]);
  const out = new Map<number, Date>();
  for (const e of rows) {
    const pid = linkedPartnerId(e);
    if (!pid || e.x_studio_annul || out.has(pid)) continue;
    out.set(pid, new Date(String(e.start).replace(" ", "T") + "Z"));
  }
  return out;
}

export default function MeaDashboard({ session, onClose, onOpenClient, onToast }: {
  session: odoo.OdooSession;
  onClose: () => void;
  onOpenClient: (c: any) => void;
  onToast: (msg: string, type?: "success" | "error" | "info") => void;
}) {
  const [raw, setData] = useState<MeaData | null>(null);
  // Clients directs / indirects : étiquette « CA indirect » (fiche client ou
  // commandes). Le filtre s'applique à tout l'écran (cartes, % et liste).
  const [kind, setKind] = useState<"all" | "direct" | "indirect">("all");
  const [indirect, setIndirect] = useState<Set<number> | null>(null);
  useEffect(() => {
    if (!raw || indirect) return;
    let alive = true;
    loadIndirect(session, raw.clients.map(c => c.id)).then(s => { if (alive) setIndirect(s); }).catch(() => { if (alive) setIndirect(new Set()); });
    return () => { alive = false; };
  }, [raw, indirect, session]);
  const dataK = useMemo(() => !raw || kind === "all" || !indirect ? raw
    : { ...raw, clients: raw.clients.filter(c => indirect.has(c.id) === (kind === "indirect")) }, [raw, kind, indirect]);
  // Regroupement (Adhérent réseau / Catégorie statistique) : la liste montre une
  // ligne par groupe (comptes par statut) ; toucher un groupe le déplie et
  // affiche ses clients.
  const [groupBy, setGroupBy] = useState<GroupBy>("none");
  const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());   // groupes dépliés
  const [groups, setGroups] = useState<Record<keyof typeof GROUP_FIELDS, Map<number, string>> | null>(null);
  useEffect(() => {
    if (!raw || groups) return;
    let alive = true;
    loadGroups(session, raw.clients.map(c => c.id)).then(g => { if (alive) setGroups(g); }).catch(() => {});
    return () => { alive = false; };
  }, [raw, groups, session]);
  const groupOf = useCallback((id: number) => groupBy === "none" ? "" : groups?.[groupBy].get(id) || NO_GROUP, [groupBy, groups]);
  const data = dataK;
  const [pop, setPop] = useState<"menu" | "filters" | null>(null);   // menu ⋯ / Filtres ouvert
  const [selected, setSelected] = useState<number | null>(null);      // client du panneau latéral
  // Un tap ailleurs referme le menu ouvert.
  useEffect(() => {
    if (!pop) return;
    const close = () => setPop(null);
    const t = setTimeout(() => document.addEventListener("click", close), 0);
    return () => { clearTimeout(t); document.removeEventListener("click", close); };
  }, [pop]);
  const [visits, setVisits] = useState<Map<number, Date>>(new Map());
  const [error, setError] = useState("");
  const [key, setKey] = useState("");
  const [q, setQ] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [rdvFor, setRdvFor] = useState<any>(null);
  const [mine, setMine] = useState(getMineOnly);
  const [showAll, setShowAll] = useState(false);
  const [bdcBusy, setBdcBusy] = useState(false);
  const [sortBy, setSortBy] = useState<"ca_desc" | "ca_asc" | "name">("ca_desc");   // tri des clients   // MEA actives seulement (par défaut) / toutes   // Mes clients / Tous (même choix que la recherche)

  const reloadVisits = useCallback(() => { loadNextVisits(session).then(setVisits); }, [session]);
  useEffect(() => {
    setData(null); setError(""); setIndirect(null); setGroups(null);
    loadMeaData(session, mine)
      .then(d => {
        setData(d); setKey(k => d.campaigns.some(c => c.key === k && (showAll || c.active)) ? k : (d.campaigns.find(c => showAll || c.active) || d.campaigns[0])?.key || "");
      })
      .catch(e => setError(odoo.isNetworkError(e) ? "Indisponible hors ligne." : (e?.message || "Lecture impossible")));
    reloadVisits();
  }, [session, reloadVisits, mine]);

  const taken = data?.taken.get(key) || new Map();
  // Non éligible : coché par le DC (client qui ne peut pas recevoir cette MEA) —
  // sorti du calcul de placement, sauf s'il l'a quand même prise.
  const isIneligible = (k: string, id: number) => !!data?.plans.get(planKey(k, id))?.ineligible;
  const status = (id: number): Status => taken.get(id)?.state === "pris" ? "pris" : taken.has(id) ? "devis" : isIneligible(key, id) ? "ne" : "todo";
  const counts: Record<Status, number> = { todo: 0, devis: 0, pris: 0, ne: 0 };
  // MEA « Exclusif Institut / Revendeur » : seuls les clients de ce type (et ceux
  // qui l'ont déjà prise) sont listés.
  const camp = data?.campaigns.find(c => c.key === key);
  const inScope = (c: any) => !camp || taken.has(c.id) || meaTargets(camp, c);
  data?.clients.filter(inScope).forEach(c => counts[status(c.id)]++);
  // Comptes par groupe (avant le filtre de groupe) pour la MEA choisie.
  const groupRows = useMemo(() => {
    if (!dataK || groupBy === "none") return [];
    const m = new Map<string, Record<Status, number> & { total: number }>();
    dataK.clients.filter(inScope).forEach(c => {
      const g = groupOf(c.id);
      const r = m.get(g) || { todo: 0, devis: 0, pris: 0, ne: 0, total: 0 };
      r[status(c.id)]++; r.total++; m.set(g, r);
    });
    return Array.from(m.entries()).sort((a, b) => (a[0] === NO_GROUP ? 1 : 0) - (b[0] === NO_GROUP ? 1 : 0) || b[1].total - a[1].total || a[0].localeCompare(b[0], "fr"));
  }, [dataK, groupBy, groupOf, key, taken]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    if (!data) return [];
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return data.clients
      .filter(inScope)
      .filter(c => words.every(w => `${c.name} ${c.city || ""} ${c.ref || ""}`.toLowerCase().includes(w)))
      .sort((a, b) => sortBy === "name" ? String(a.name).localeCompare(String(b.name), "fr")
        : sortBy === "ca_asc" ? (Number(a.x_ca_n_1) || 0) - (Number(b.x_ca_n_1) || 0)
        : (Number(b.x_ca_n_1) || 0) - (Number(a.x_ca_n_1) || 0));
  }, [data, taken, q, sortBy]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (clientId: number, patch: Partial<Plan>) => {
    if (!data) return;
    const k = planKey(key, clientId);
    const cur = data.plans.get(k) || { offerId: null, note: "" };
    const next = { ...cur, ...patch };
    if (next.offerId === cur.offerId && next.note === cur.note && !!next.ineligible === !!cur.ineligible) return;
    if (!data.tracking) {
      saveLocalPlan(k, next);
      setData(d => d && { ...d, plans: new Map(d.plans).set(k, next) });
      return;
    }
    setSaving(k); setErr("");
    try {
      const id = await savePlan(session, data.tracking, key, clientId, next);
      setData(d => d && { ...d, plans: new Map(d.plans).set(k, { ...next, id }) });
    } catch (e: any) {
      setErr(odoo.isNetworkError(e) ? "Hors ligne : prévision non enregistrée" : `Enregistrement refusé : ${e?.message || e}`);
    }
    setSaving(null);
  };

  // MEA proposables à un client : celles qu'il n'a pas prises (avec l'offre prévue si elle est notée).
  const meaLabel = (k: string, clientId: number) => {
    const plan = data?.plans.get(planKey(k, clientId));
    const v = plan?.offerId && data?.campaigns.find(c => c.key === k)?.offers.find(o => o.id === plan.offerId)?.variant;
    return v ? `${k} (${v})` : k;
  };
  const meaOptionsFor = (clientId: number) =>
    (data?.campaigns || []).filter(c => c.active && data?.taken.get(c.key)?.get(clientId)?.state !== "pris"
      && meaTargets(c, data?.clients.find(x => x.id === clientId))).map(c => meaLabel(c.key, clientId));

  // BDC de séminaire pour les clients affichés : achats N-1 et proposition par client.
  const exportBdcs = async () => {
    if (!camp || !rows.length) return;
    if (rows.length > 150 && !window.confirm(`Générer ${rows.length} BDC (un onglet par client) ? Cela peut prendre un moment.`)) return;
    setBdcBusy(true);
    try {
      const list = await loadBatchBdc(session, camp, rows);
      if (!list.some(x => x.campaign.products.length)) { onToast("Pas de BDC pour cette offre (aucun produit de vente dans ses modèles)", "info"); setBdcBusy(false); return; }
      const images = await loadBdcImages(session, Array.from(new Set(list.flatMap(x => x.campaign.products.map(p => p.product.id)))));
      const blob = await buildBdc(list.map(x => ({
        code: String(x.client.ref || ""), name: String(x.client.name || ""),
        discount: pricelistDiscount(Array.isArray(x.client.property_product_pricelist) ? x.client.property_product_pricelist[1] : ""),
        campaign: x.campaign,
      })), images);
      downloadBlob(blob, `BDC ${camp.key} - ${rows.length} clients.xlsx`.replace(/[\\/:*?"<>|]/g, " "));
      onToast(`${rows.length} BDC générés`, "success");
    } catch (e: any) { onToast(odoo.isNetworkError(e) ? "Hors ligne : génération impossible" : `Génération impossible : ${e?.message || e}`, "error"); }
    setBdcBusy(false);
  };
  const total = data?.clients.length || 0;
  // Onglets : « Ont pris » regroupe les commandes confirmées et les devis en cours.
  const tabCount: Record<Tab, number> = { todo: counts.todo, pris: counts.pris + counts.devis, ne: counts.ne };
  const eligible = counts.todo + counts.devis + counts.pris;
  const pctTook = eligible ? Math.round((counts.pris / eligible) * 100) : 0;
  const nFilters = (kind !== "all" ? 1 : 0) + (sortBy !== "ca_desc" ? 1 : 0);
  const sel = selected ? data?.clients.find(c => c.id === selected) : null;

  const pill = (on: boolean) => ({
    height: 34, padding: "0 14px", borderRadius: 999, border: `1.5px solid ${on ? C.teal : C.border}`, background: on ? C.tealSoft : C.white,
    color: on ? C.tealDark : C.textSec, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" as const,
  });
  const choice = (on: boolean) => ({ ...pill(on), height: 30, fontSize: 12.5 });

  // Ligne client épurée : nom / ville · CA, prochain RDV, état ; toucher → panneau.
  const renderRow = (c: any, i: number, indent = 16) => {
    const t = taken.get(c.id);
    const plan = data!.plans.get(planKey(key, c.id));
    const next = visits.get(c.id);
    const planned = plan?.offerId ? camp?.offers.find(o => o.id === plan.offerId)?.variant : "";
    return (
      <div key={c.id} role="button" tabIndex={0} onClick={() => setSelected(c.id)} onKeyDown={e => { if (e.key === "Enter") setSelected(c.id); }}
        style={{ display: "flex", alignItems: "center", gap: 14, padding: `12px 16px 12px ${indent}px`, borderTop: i || indent > 16 ? `1px solid ${C.border}` : "none", cursor: "pointer",
          background: selected === c.id ? C.tealSoft : "transparent" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{c.name}</div>
          <div style={{ fontSize: 12, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
            {[c.city, c.x_ca_n_1 ? `N-1 ${fmtEUR(Number(c.x_ca_n_1))}` : ""].filter(Boolean).join(" · ")}
          </div>
        </div>
        {t ? (
          <span style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontSize: 12, fontWeight: 700, padding: "3px 9px", borderRadius: 999,
            color: t.state === "pris" ? C.green : C.orange, background: t.state === "pris" ? C.greenSoft : C.orangeSoft }}>
            {t.state === "devis" ? "Devis · " : ""}{t.offers.join(", ")}
          </span>
        ) : status(c.id) === "ne" ? (
          <span style={{ fontSize: 12, fontWeight: 700, padding: "3px 9px", borderRadius: 999, color: STAT.ne.color, background: STAT.ne.soft }}>N/A</span>
        ) : planned ? (
          <span style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontSize: 12, fontWeight: 700, padding: "3px 9px", borderRadius: 999, color: C.tealDark, background: C.tealSoft }}>{planned}</span>
        ) : null}
        {plan?.note ? <span title={plan.note} style={{ fontSize: 13, color: C.muted }}>✎</span> : null}
        <span style={{ width: 92, textAlign: "right" as const, fontSize: 12.5, fontWeight: 700, color: next ? C.tealDark : C.border, whiteSpace: "nowrap" as const }}>
          {next ? next.toLocaleDateString("fr-FR", { weekday: "short", day: "numeric", month: "short" }) : "pas de RDV"}
        </span>
        <span style={{ color: C.muted, fontSize: 16 }}>›</span>
      </div>
    );
  };

  // Niveau « statut » dépliable : À proposer / Ont pris / N/A / En devis, puis
  // les clients au clic. Sous un groupe (réseau, catégorie) ou directement.
  const toggle = (k: string) => setOpenGroups(s => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; });
  const renderStatuses = (list: any[], prefix: string, indent: number) => {
    const blocks = STATUS_ORDER.map(st => ({ st, cs: list.filter(c => status(c.id) === st) })).filter(b => b.cs.length);
    if (!blocks.length) return <div style={{ padding: `10px 16px 12px ${indent}px`, fontSize: 12, color: C.muted, borderTop: prefix ? `1px solid ${C.border}` : "none" }}>Aucun client.</div>;
    return blocks.map(({ st, cs }, bi) => {
      const k = `${prefix}|${st}`;
      const open = openGroups.has(k);
      return (
        <div key={k} style={{ borderTop: bi || prefix ? `1px solid ${C.border}` : "none" }}>
          <div onClick={() => toggle(k)} style={{ display: "flex", alignItems: "center", gap: 10, padding: `11px 16px 11px ${indent}px`, cursor: "pointer", background: open ? STAT[st].soft : C.white }}>
            <span style={{ width: 12, fontSize: 10, color: C.muted, transform: open ? "rotate(90deg)" : "none", transition: "transform .15s" }}>▶</span>
            <span style={{ flex: 1, fontSize: 13.5, fontWeight: 800, color: STAT[st].color }}>{STATUS_LABEL[st]}</span>
            <span style={{ fontSize: 13.5, fontWeight: 800, color: STAT[st].color }}>{cs.length}</span>
          </div>
          {open && cs.map((c, i) => renderRow(c, i, indent + 24))}
        </div>
      );
    });
  };

  return (
    <div className="ov-full" style={{ position: "fixed", inset: 0, zIndex: 300, background: C.bg, display: "flex", flexDirection: "column" as const, fontFamily: "'DM Sans', sans-serif" }}>
      {/* En-tête */}
      <div style={{ background: C.white, borderBottom: `1px solid ${C.border}` }}>
        <div style={{ maxWidth: 900, margin: "0 auto", padding: "16px 24px 14px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <HomeButton />
            <button onClick={onClose} aria-label="Retour"
              style={{ width: 36, height: 36, borderRadius: 10, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", color: C.textSec, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <div style={{ flex: 1, fontSize: 22, fontWeight: 800, color: C.text }}>Mes MEA</div>
            {/* ⋯ : réglages rares */}
            <div style={{ position: "relative" as const }}>
              <button onClick={e => { e.stopPropagation(); setPop(pop === "menu" ? null : "menu"); }} aria-label="Plus d'options"
                style={{ width: 38, height: 38, borderRadius: 10, border: `1px solid ${C.border}`, background: pop === "menu" ? C.bg : C.white, cursor: "pointer", fontSize: 18, fontWeight: 800, color: C.textSec, lineHeight: 1 }}>⋯</button>
              {pop === "menu" && (
                <div onClick={e => e.stopPropagation()} className="reveal"
                  style={{ position: "absolute" as const, right: 0, top: "100%", marginTop: 6, zIndex: 30, width: 280, background: C.white, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 12px 30px rgba(15,23,42,0.18)", padding: 6 }}>
                  {[
                    { label: mine ? "Voir tous les clients" : "Voir seulement mes clients", act: () => setMine(m => { setMineOnly(!m); return !m; }) },
                    { label: showAll ? "Masquer les MEA terminées" : "Afficher aussi les MEA terminées", act: () => { const v = !showAll; setShowAll(v); if (!v && data && !data.campaigns.find(c => c.key === key)?.active) setKey(data.campaigns.find(c => c.active)?.key || ""); } },
                    ...(camp && rows.length ? [{ label: bdcBusy ? "Génération des BDC…" : `BDC Excel des ${rows.length} clients affichés`, act: exportBdcs }] : []),
                  ].map(it => (
                    <button key={it.label} onClick={() => { setPop(null); it.act(); }} disabled={bdcBusy}
                      style={{ display: "block", width: "100%", textAlign: "left" as const, padding: "9px 10px", borderRadius: 8, border: "none", background: "none", fontSize: 13, fontWeight: 600, color: C.text, cursor: "pointer", fontFamily: "inherit" }}>
                      {it.label}
                    </button>
                  ))}
                  {data && !data.tracking && (
                    <div style={{ margin: "4px 4px 2px", padding: "8px 10px", borderRadius: 8, background: C.orangeSoft, color: C.orange, fontSize: 11.5, fontWeight: 600, lineHeight: 1.4 }}>
                      Offres prévues et notes gardées sur cet appareil seulement (modèle Odoo « Suivi MEA » absent).
                    </div>
                  )}
                </div>
              )}
            </div>
            <LogoutButton size={38} />
          </div>

          {data && data.campaigns.length > 0 && (
            <>
              {/* MEA choisie + avancement */}
              <div style={{ display: "flex", alignItems: "center", gap: 18, marginTop: 16, flexWrap: "wrap" as const }}>
                <select value={key} onChange={e => { setKey(e.target.value); setSelected(null); }}
                  style={{ flex: "1 1 280px", minWidth: 0, height: 44, padding: "0 12px", borderRadius: 12, border: `1.5px solid ${C.teal}`, background: C.white, fontSize: 16, fontWeight: 800, color: C.text, fontFamily: "inherit", cursor: "pointer" }}>
                  {data.campaigns.filter(c => (showAll || c.active || c.key === key) && c.key).map(c => (
                    <option key={c.key} value={c.key}>{c.key}{c.active ? "" : " (terminée)"}</option>
                  ))}
                </select>
                {camp && (
                  <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontSize: 13, color: C.textSec }}><b style={{ fontSize: 15, color: C.text }}>{counts.pris}</b> client{counts.pris > 1 ? "s" : ""} sur {eligible} ont pris</span>
                      <span style={{ fontSize: 18, fontWeight: 800, color: C.tealDark }}>{pctTook} %</span>
                    </div>
                    <div style={{ height: 6, borderRadius: 3, background: "rgba(15,23,42,0.07)", marginTop: 6, overflow: "hidden" }}>
                      <div style={{ width: `${pctTook}%`, height: "100%", background: C.teal }} />
                    </div>
                  </div>
                )}
              </div>

              {/* Compteurs (affichage seul) + regroupement + recherche + filtres */}
              {camp && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 14, flexWrap: "wrap" as const }}>
                  {(["todo", "pris", "ne"] as const).map(f => (
                    <span key={f} style={{ ...pill(false), display: "inline-flex", alignItems: "center", cursor: "default" }}>
                      {TAB_LABEL[f]} <b style={{ marginLeft: 4 }}>{tabCount[f]}</b>
                    </span>
                  ))}
                  {/* Regroupement : toujours visible */}
                  <select value={groupBy} onChange={e => { setGroupBy(e.target.value as GroupBy); setOpenGroups(new Set()); }} title="Regrouper les clients"
                    style={{ ...pill(groupBy !== "none"), padding: "0 10px" }}>
                    <option value="none">Sans regroupement</option>
                    <option value="reseau">Par adhérent réseau</option>
                    <option value="categorie">Par catégorie statistique</option>
                  </select>
                  <div style={{ flex: 1 }} />
                  <input value={q} onChange={e => setQ(e.target.value)} placeholder="Chercher un client…"
                    style={{ width: 200, height: 34, padding: "0 12px", borderRadius: 999, border: `1.5px solid ${C.border}`, fontSize: 13, fontFamily: "inherit", outline: "none" }} />
                  <div style={{ position: "relative" as const }}>
                    <button onClick={e => { e.stopPropagation(); setPop(pop === "filters" ? null : "filters"); }} style={pill(nFilters > 0 || pop === "filters")}>
                      Filtres{nFilters ? ` (${nFilters})` : ""}
                    </button>
                    {pop === "filters" && (
                      <div onClick={e => e.stopPropagation()} className="reveal"
                        style={{ position: "absolute" as const, right: 0, top: "100%", marginTop: 6, zIndex: 30, width: 320, background: C.white, border: `1px solid ${C.border}`, borderRadius: 12, boxShadow: "0 12px 30px rgba(15,23,42,0.18)", padding: 14, display: "flex", flexDirection: "column" as const, gap: 12 }}>
                        {([
                          ["Clients", kind, setKind, [["all", "Tous"], ["direct", "Directs"], ["indirect", `Indirects${indirect ? ` (${indirect.size})` : ""}`]]],
                          ["Trier par", sortBy, setSortBy, [["ca_desc", "CA N-1 ↓"], ["ca_asc", "CA N-1 ↑"], ["name", "Nom"]]],
                        ] as [string, string, (v: any) => void, [string, string][]][]).map(([label, val, set, opts]) => (
                          <div key={label}>
                            <div style={{ fontSize: 11, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 6 }}>{label}</div>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const }}>
                              {opts.map(([v, l]) => <button key={v} onClick={() => set(v)} style={choice(val === v)}>{l}</button>)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
          {err && <div style={{ marginTop: 8, fontSize: 12, color: C.red, fontWeight: 600 }}>{err}</div>}
        </div>
      </div>

      {/* Liste des clients */}
      <div style={{ flex: 1, overflowY: "auto" as const }}>
        <div style={{ maxWidth: 900, margin: "0 auto", padding: "14px 24px 30px" }}>
          {error && <div style={{ textAlign: "center" as const, color: C.muted, fontSize: 13, padding: 30 }}>{error}</div>}
          {!error && !data && <TubeLoader label="Chargement du suivi MEA…" />}
          {data && !data.campaigns.length && <div style={{ textAlign: "center" as const, color: C.muted, fontSize: 13, padding: 30 }}>Aucune MEA active.</div>}
          {data && camp && (
            <div style={{ background: C.white, borderRadius: 14, border: `1px solid ${C.border}`, overflow: "hidden" }}>
              {(groupBy === "none" ? rows.length === 0 : groupRows.length === 0) && <div style={{ textAlign: "center" as const, color: C.muted, fontSize: 13, padding: 30 }}>
                {total === 0 && mine ? "Aucun client n'a ton nom comme Vendeur dans Odoo — menu ⋯ › « Voir tous les clients »." : "Aucun client."}
              </div>}
              {groupBy === "none" ? (rows.length ? renderStatuses(rows, "", 16) : null) : groupRows.map(([g, r], gi) => {
                const open = openGroups.has(g);
                const list = rows.filter(c => groupOf(c.id) === g);
                const elig = r.total - r.ne;
                return (
                  <div key={g} style={{ borderTop: gi ? `1px solid ${C.border}` : "none" }}>
                    <div onClick={() => toggle(g)}
                      style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", cursor: "pointer", background: open ? C.tealSoft : C.white }}>
                      <span style={{ width: 12, fontSize: 10, color: C.muted, transform: open ? "rotate(90deg)" : "none", transition: "transform .15s" }}>▶</span>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 800, color: g === NO_GROUP ? C.muted : C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{g}</span>
                      <span style={{ fontSize: 12.5, color: C.textSec, whiteSpace: "nowrap" as const }}>
                        <b style={{ color: STAT.todo.color }}>{r.todo}</b> à proposer · <b style={{ color: C.green }}>{r.pris + r.devis}</b> ont pris
                      </span>
                      <span style={{ width: 44, textAlign: "right" as const, fontSize: 13, fontWeight: 800, color: C.tealDark }}>{elig ? Math.round((r.pris / elig) * 100) : 0} %</span>
                    </div>
                    {open && renderStatuses(list, g, 40)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Panneau client : offre prévue, note, RDV, N/A */}
      {sel && camp && (() => {
        const t = taken.get(sel.id);
        const k = planKey(key, sel.id);
        const plan = data!.plans.get(k);
        const next = visits.get(sel.id);
        return (
          <div onClick={() => setSelected(null)} style={{ position: "fixed", inset: 0, zIndex: 320, background: "rgba(15,23,42,0.25)", display: "flex", justifyContent: "flex-end" }}>
            <div onClick={e => e.stopPropagation()} className="reveal"
              style={{ width: 400, maxWidth: "100vw", height: "100%", background: C.white, boxShadow: "-12px 0 30px rgba(15,23,42,0.15)", padding: 22, boxSizing: "border-box" as const, display: "flex", flexDirection: "column" as const, gap: 18, overflowY: "auto" as const }}>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 18, fontWeight: 800, color: C.text }}>{sel.name}</div>
                  <div style={{ fontSize: 12.5, color: C.muted }}>{[sel.city, sel.x_ca_n_1 ? `N-1 ${fmtEUR(Number(sel.x_ca_n_1))}` : ""].filter(Boolean).join(" · ")}</div>
                </div>
                <button onClick={() => setSelected(null)} aria-label="Fermer"
                  style={{ width: 32, height: 32, borderRadius: 8, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontSize: 16, color: C.textSec }}>×</button>
              </div>
              <div style={{ fontSize: 12, fontWeight: 800, color: C.tealDark }}>{camp.key}</div>

              {t ? (
                <div style={{ padding: "10px 12px", borderRadius: 10, background: t.state === "pris" ? C.greenSoft : C.orangeSoft, color: t.state === "pris" ? C.green : C.orange, fontSize: 13, fontWeight: 700 }}>
                  {t.state === "pris" ? "A pris" : "Devis en cours"} : {t.offers.join(", ")}
                  <div style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>{t.orders.join(", ")}</div>
                </div>
              ) : (
                <label style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
                  <span style={{ fontSize: 11, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em" }}>Offre à proposer</span>
                  <select value={plan?.offerId || ""} disabled={saving === k}
                    onChange={e => save(sel.id, { offerId: e.target.value ? Number(e.target.value) : null })}
                    style={{ height: 40, padding: "0 10px", borderRadius: 10, border: `1.5px solid ${plan?.offerId ? C.teal : C.border}`, background: C.white, fontSize: 14, fontFamily: "inherit", color: C.text }}>
                    <option value="">— Pas encore choisie</option>
                    {camp.offers.map(o => <option key={o.id} value={o.id}>{o.variant}</option>)}
                  </select>
                </label>
              )}

              <label style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em" }}>Note</span>
                <textarea key={`${k}-${plan?.note || ""}`} defaultValue={plan?.note || ""} placeholder="Ajouter une note…" rows={4}
                  onBlur={e => save(sel.id, { note: e.target.value.trim() })}
                  style={{ padding: "10px 12px", borderRadius: 10, border: `1.5px solid ${C.border}`, fontSize: 14, fontFamily: "inherit", outline: "none", resize: "vertical" as const, color: C.text }} />
              </label>

              <div style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
                <span style={{ fontSize: 11, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em" }}>Prochain RDV</span>
                {next ? <span style={{ fontSize: 14, fontWeight: 700, color: C.tealDark }}>{next.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}</span>
                  : <button onClick={() => { setRdvFor(sel); setSelected(null); }} style={{ alignSelf: "flex-start", height: 38, padding: "0 16px", borderRadius: 10, border: "none", background: C.teal, color: "#fff", fontSize: 13.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>+ Planifier un RDV</button>}
              </div>

              {!t && (
                <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13.5, color: C.textSec, cursor: "pointer" }}>
                  <input type="checkbox" checked={!!plan?.ineligible} disabled={saving === k}
                    onChange={e => save(sel.id, { ineligible: e.target.checked })}
                    style={{ width: 18, height: 18, accentColor: C.textSec, cursor: "pointer" }} />
                  Ne pas proposer cette MEA à ce client (N/A)
                </label>
              )}

              <div style={{ flex: 1 }} />
              <button onClick={() => onOpenClient(sel)}
                style={{ height: 40, borderRadius: 10, border: `1.5px solid ${C.border}`, background: C.white, color: C.textSec, fontSize: 13.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                Ouvrir la fiche client
              </button>
            </div>
          </div>
        );
      })()}

      {rdvFor && (
        <AppointmentModal session={session} client={rdvFor}
          meaOptions={meaOptionsFor(rdvFor.id)} meaChecked={[meaLabel(key, rdvFor.id)]}
          onClose={() => { setRdvFor(null); reloadVisits(); }}
          onToast={onToast} />
      )}
    </div>
  );
}
