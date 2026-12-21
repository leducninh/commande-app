"use client";
// « Contrats & signatures » : envoi de contrats Odoo Signature au client
// (e-mail ou signature sur place) et suivi. Ouvert depuis l'accueil (tous mes
// contrats) ou depuis la fiche client (contrats de ce client). Données : lib/sign.
import { useCallback, useEffect, useMemo, useState } from "react";
import HomeButton from "@/components/HomeButton";
import { ListSkeleton, Sk } from "@/components/motion";
import * as odoo from "@/lib/odoo";
import { trackFresh } from "@/lib/offlinePreload";
import { runOrQueue } from "@/lib/offlineTasks";
import { scopeDomain } from "@/lib/clients";
import {
  loadRequests, loadTemplates, loadClientStatus, suggestTemplate, loadContacts, createContact, updateContactEmail, createRequest,
  onsiteUrl, onsiteAvailable, resend, cancelRequest, signedPdfUrl, originPdfUrl, OnsiteUnavailable,
  type SignRequest, type SignTemplate, type SignContact, type SignState,
} from "@/lib/sign";

const C = {
  bg: "#f4f6f9", white: "#fff", text: "#0f172a", textSec: "#334155", muted: "#94a3b8", mutedDark: "#64748b", border: "#e2e8f0", line: "#f1f5f9",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa", indigo: "#4f46e5", indigoSoft: "#eef2ff",
  amber: "#b45309", amberSoft: "#fef3c7", green: "#15803d", greenSoft: "#dcfce7", red: "#b91c1c", redSoft: "#fee2e2",
  grey: "#64748b", greySoft: "#f1f5f9",
  shadow: "0 1px 3px rgba(15,23,42,0.06), 0 1px 2px rgba(15,23,42,0.04)", shadowLg: "0 24px 60px rgba(15,23,42,0.22)",
  grad: "linear-gradient(135deg, #2dd4bf 0%, #4f46e5 100%)",
};
const STATE: Record<SignState, { label: string; color: string; bg: string }> = {
  sent: { label: "Envoyé", color: C.amber, bg: C.amberSoft },
  shared: { label: "Partagé", color: C.indigo, bg: C.indigoSoft },
  signed: { label: "Signé", color: C.green, bg: C.greenSoft },
  canceled: { label: "Annulé", color: C.grey, bg: C.greySoft },
  expired: { label: "Expiré", color: C.red, bg: C.redSoft },
};
const P = {
  doc: "M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5",
  pen: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  mail: "M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM3 7l9 6 9-6",
  tablet: "M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2",
  check: "M20 6 9 17l-5-5",
  x: "M18 6 6 18M6 6l12 12",
  plus: "M12 5v14M5 12h14",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3",
  bell: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0",
  download: "M12 3v12M7 10l5 5 5-5M5 21h14",
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  back: "M15 18l-6-6 6-6",
  user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
  store: "M3 9l1.5-5h15L21 9M4 9v11h16V9M3 9h18M9 20v-6h6v6",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5",
};
function Ic({ d, size = 16, color = "currentColor", w = 2.1 }: { d: string; size?: number; color?: string; w?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={w} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d={d} /></svg>;
}

// Dates Odoo en UTC « AAAA-MM-JJ HH:MM:SS » (ou date seule).
const toDate = (s?: string | null) => s ? new Date(s.length <= 10 ? `${s}T12:00:00` : `${s.replace(" ", "T")}Z`) : null;
const dShort = (s?: string | null) => { const d = toDate(s); return d ? d.toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" }) : "—"; };
const ago = (s?: string | null) => {
  const d = toDate(s); if (!d) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  return days <= 0 ? "aujourd'hui" : days === 1 ? "hier" : days < 31 ? `il y a ${days} j` : `le ${dShort(s)}`;
};
const initials = (n: string) => n.replace(/^(m\.|mme|mr|monsieur|madame)\s+/i, "").split(/[\s,.-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "?";
const HUES = ["#0d9488", "#4f46e5", "#db2777", "#ea580c", "#0284c7", "#7c3aed", "#16a34a"];
const hue = (n: string) => HUES[Array.from(n).reduce((a, c) => a + c.charCodeAt(0), 0) % HUES.length];
// « Accord de distribution WALA France - Compagnon 2026 » → titre court + sur-titre.
const splitName = (n: string) => { const i = n.lastIndexOf(" - "); return i > 0 ? { head: n.slice(0, i), tail: n.slice(i + 3) } : { head: "", tail: n }; };
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
const errMsg = (e: any) => odoo.isNetworkError(e) ? "Hors ligne : action impossible." : String(e?.message || e).replace(/^.*?:\s*/, "").slice(0, 220);

type Filter = "todo" | "signed" | "closed" | "all";

export default function SignatureScreen({ session, client, startNew = false, onClose, onToast }: {
  session: odoo.OdooSession; client?: any; startNew?: boolean; onClose: () => void; onToast?: (msg: string) => void;
}) {
  const [reqs, setReqs] = useState<SignRequest[] | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("todo");
  const [q, setQ] = useState("");
  const [wizard, setWizard] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [confirmCancel, setConfirmCancel] = useState<SignRequest | null>(null);
  const [onsiteOk, setOnsiteOk] = useState(false);   // module wala_signature_flow installé
  const toast = (m: string) => onToast?.(m);

  const reload = useCallback(async () => {
    try { setReqs(await (client?.id ? loadRequests(session, client.id) : trackFresh("Signatures", loadRequests(session)))); setError(""); }
    catch (e: any) { setError(odoo.isNetworkError(e) ? "Contrats : pas encore téléchargé pour le hors-ligne (pastille réseau › Télécharger)." : `Contrats indisponibles : ${errMsg(e)}`); }
  }, [session, client?.id]);
  useEffect(() => { void reload(); }, [reload]);
  // Depuis la fiche client : assistant ouvert d'emblée si le client n'a encore aucun contrat.
  const [autoOpened, setAutoOpened] = useState(false);
  useEffect(() => {
    if (startNew && !autoOpened && reqs) { setAutoOpened(true); if (!reqs.length) setWizard(true); }
  }, [startNew, autoOpened, reqs]);
  // Fiche client : au premier chargement, « Signés » s'il y en a au moins un, sinon « Envoyés ».
  const [filterSet, setFilterSet] = useState(false);
  useEffect(() => {
    if (!client || filterSet || !reqs) return;
    setFilterSet(true);
    if (reqs.some(r => r.state === "signed")) setFilter("signed");
  }, [client, filterSet, reqs]);
  useEffect(() => { onsiteAvailable(session).then(setOnsiteOk).catch(() => setOnsiteOk(false)); }, [session]);
  // Retour d'une signature sur place (onglet Odoo) : on rafraîchit (au plus toutes les 10 s).
  useEffect(() => {
    let last = Date.now();
    const f = () => { if (document.visibilityState === "visible" && Date.now() - last > 10000) { last = Date.now(); void reload(); } };
    window.addEventListener("focus", f); document.addEventListener("visibilitychange", f);
    return () => { window.removeEventListener("focus", f); document.removeEventListener("visibilitychange", f); };
  }, [reload]);

  const counts = useMemo(() => {
    const r = reqs || [];
    return { todo: r.filter(x => x.state === "sent" || x.state === "shared").length, signed: r.filter(x => x.state === "signed").length,
      closed: r.filter(x => x.state === "canceled" || x.state === "expired").length, all: r.length };
  }, [reqs]);
  const avgDays = useMemo(() => {
    const done = (reqs || []).filter(r => r.state === "signed" && r.completedAt);
    if (!done.length) return null;
    const tot = done.reduce((s, r) => s + Math.max(0, (toDate(r.completedAt)!.getTime() - toDate(r.createdAt)!.getTime()) / 86400000), 0);
    return Math.round(tot / done.length);
  }, [reqs]);
  const shown = useMemo(() => {
    const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    const nq = norm(q.trim());
    return (reqs || []).filter(r =>
      (filter === "all" || (filter === "todo" ? r.state === "sent" || r.state === "shared" : filter === "signed" ? r.state === "signed" : r.state === "canceled" || r.state === "expired"))
      && (!nq || norm(`${r.reference} ${r.client?.name || ""} ${r.signer?.name || ""} ${r.signer?.email || ""}`).includes(nq)));
  }, [reqs, filter, q]);

  const doOnsite = async (r: SignRequest) => {
    const w = window.open("", "_blank");   // ouvert tout de suite : sinon bloqué comme popup
    setBusy(r.id);
    try { const url = await onsiteUrl(session, r.id); if (w) w.location.href = url; else window.location.href = url; }
    catch (e: any) {
      w?.close();
      toast(e instanceof OnsiteUnavailable ? "Signature sur place : installer le module wala_signature_flow dans Odoo." : `Impossible d'ouvrir la signature : ${errMsg(e)}`);
    } finally { setBusy(null); }
  };
  const doResend = async (r: SignRequest) => {
    setBusy(r.id);
    try {
      const q = await runOrQueue(session, "sign.resend", `Relance signature — ${r.reference}`, [r.id]);
      toast(q.queued ? "Hors ligne : relance enregistrée, envoi au retour du réseau" : `Relance envoyée à ${r.signer?.email || r.signer?.name || "le signataire"}`);
      if (!q.queued) await reload();
    }
    catch (e) { toast(`Relance impossible : ${errMsg(e)}`); } finally { setBusy(null); }
  };
  const doCancel = async (r: SignRequest) => {
    setConfirmCancel(null); setBusy(r.id);
    try {
      const q = await runOrQueue(session, "sign.cancel", `Annulation signature — ${r.reference}`, [r.id]);
      toast(q.queued ? "Hors ligne : annulation enregistrée, envoi au retour du réseau" : "Demande annulée");
      if (!q.queued) await reload();
    }
    catch (e) { toast(`Annulation impossible : ${errMsg(e)}`); } finally { setBusy(null); }
  };

  const tile = (id: Filter, label: string, value: number, color: string, soft: string, sub?: string) => {
    const on = filter === id;
    return (
      <button key={id} onClick={() => setFilter(id)} className="press"
        style={{ flex: "1 1 150px", minWidth: 0, textAlign: "left", padding: "14px 16px", borderRadius: 16, cursor: "pointer", fontFamily: "inherit",
          background: on ? color : C.white, border: `1.5px solid ${on ? color : C.border}`, boxShadow: on ? `0 10px 24px ${color}40` : C.shadow, transition: "all .18s" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ width: 8, height: 8, borderRadius: 99, background: on ? "#fff" : color, boxShadow: on ? "none" : `0 0 0 4px ${soft}` }} />
          <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".05em", textTransform: "uppercase", color: on ? "rgba(255,255,255,.9)" : C.mutedDark }}>{label}</span>
        </div>
        <div style={{ fontSize: 26, fontWeight: 800, color: on ? "#fff" : C.text, marginTop: 6, lineHeight: 1 }}>{reqs ? value : "…"}</div>
        {sub && <div style={{ fontSize: 11.5, color: on ? "rgba(255,255,255,.8)" : C.muted, marginTop: 4 }}>{sub}</div>}
      </button>
    );
  };

  const btn = (label: string, d: string, onClick: () => void, tone: "ghost" | "primary" | "danger" = "ghost", disabled = false) => (
    <button key={label} onClick={onClick} disabled={disabled} className="press"
      style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 34, padding: "0 12px", borderRadius: 10, cursor: disabled ? "wait" : "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 700,
        opacity: disabled ? 0.6 : 1, whiteSpace: "nowrap",
        ...(tone === "primary" ? { background: C.grad, color: "#fff", border: "none", boxShadow: "0 6px 16px rgba(79,70,229,.25)" }
          : tone === "danger" ? { background: C.white, color: C.red, border: `1px solid ${C.border}` }
          : { background: C.white, color: C.textSec, border: `1px solid ${C.border}` }) }}>
      <Ic d={d} size={14} /> {label}
    </button>
  );

  const card = (r: SignRequest) => {
    const st = STATE[r.state] || STATE.sent;
    const { head, tail } = splitName(r.templateName || r.reference);
    const steps = [{ label: "Créé", on: true }, { label: r.state === "sent" && !r.signer?.mailSent ? "Sur place" : "Envoyé", on: true }, { label: "Signé", on: r.state === "signed" }];
    const open = r.state === "sent" || r.state === "shared";
    return (
      <div key={r.id} className="fade-in" style={{ background: C.white, borderRadius: 18, border: `1px solid ${C.border}`, boxShadow: C.shadow, overflow: "hidden" }}>
        <div style={{ display: "flex", gap: 14, padding: "16px 18px 12px" }}>
          <div style={{ width: 44, height: 52, borderRadius: 10, flexShrink: 0, position: "relative", background: r.state === "signed" ? C.greenSoft : C.indigoSoft, display: "flex", alignItems: "center", justifyContent: "center" }}>
            <Ic d={P.doc} size={22} color={r.state === "signed" ? C.green : C.indigo} />
            {r.state === "signed" && <span style={{ position: "absolute", right: -5, bottom: -5, width: 20, height: 20, borderRadius: 99, background: C.green, border: "2px solid #fff", display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={P.check} size={11} color="#fff" w={3} /></span>}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                {head && <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase", letterSpacing: ".04em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{head}</div>}
                <div style={{ fontSize: 15.5, fontWeight: 800, color: C.text, lineHeight: 1.25 }}>{tail}</div>
              </div>
              <span style={{ fontSize: 11.5, fontWeight: 800, color: st.color, background: st.bg, borderRadius: 999, padding: "4px 10px", whiteSpace: "nowrap" }}>{st.label}</span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginTop: 8, fontSize: 12.5, color: C.textSec }}>
              {!client && r.client && <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 700 }}><Ic d={P.store} size={13} color={C.mutedDark} />{r.client.name}</span>}
              {r.signer && <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}><Ic d={P.user} size={13} color={C.mutedDark} />{r.signer.name.replace(/^.*?,\s*/, "")}{r.signer.email && <span style={{ color: C.muted }}>· {r.signer.email}</span>}</span>}
              {client && !r.mine && r.author && <span style={{ color: C.muted }}>par {r.author}</span>}
            </div>
          </div>
        </div>
        {/* Progression */}
        <div style={{ display: "flex", alignItems: "center", gap: 0, padding: "0 18px 12px 76px" }}>
          {steps.map((s, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", flex: i < steps.length - 1 ? 1 : "0 0 auto" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span style={{ width: 10, height: 10, borderRadius: 99, background: s.on ? (r.state === "canceled" || r.state === "expired" ? C.muted : C.teal) : "#fff", border: `2px solid ${s.on ? (r.state === "canceled" || r.state === "expired" ? C.muted : C.teal) : C.border}` }} />
                <span style={{ fontSize: 11, fontWeight: 700, color: s.on ? C.textSec : C.muted }}>{s.label}</span>
              </div>
              {i < steps.length - 1 && <div style={{ flex: 1, height: 2, margin: "0 8px", borderRadius: 2, background: steps[i + 1].on ? C.teal : C.line }} />}
            </div>
          ))}
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "10px 18px", background: "#fafbfc", borderTop: `1px solid ${C.line}` }}>
          <span style={{ flex: 1, minWidth: 140, fontSize: 11.5, color: C.mutedDark }}>
            {r.state === "signed" ? <>Signé le <strong>{dShort(r.completedAt || r.signer?.signedAt)}</strong></> : <>Créé {ago(r.createdAt)}{r.validity && open ? <> · expire le {dShort(r.validity)}</> : null}</>}
          </span>
          {r.state === "signed" && btn("PDF signé", P.download, () => window.open(signedPdfUrl(session, r), "_blank"), "primary")}
          {open && btn("Voir", P.eye, () => window.open(originPdfUrl(session, r), "_blank"))}
          {open && r.mine && onsiteOk && btn("Signer sur place", P.tablet, () => void doOnsite(r), "primary", busy === r.id)}
          {open && r.mine && r.signer?.email && btn("Relancer", P.bell, () => void doResend(r), "ghost", busy === r.id)}
          {open && r.mine && btn("Annuler", P.x, () => setConfirmCancel(r), "danger", busy === r.id)}
        </div>
      </div>
    );
  };

  return (
    <div className="ov-full" style={{ position: "fixed", inset: 0, zIndex: 250, background: C.bg, overflowY: "auto", fontFamily: "'DM Sans', sans-serif" }}>
      {/* Bandeau */}
      <div style={{ background: C.grad, color: "#fff" }}>
        <div style={{ maxWidth: 980, margin: "0 auto", padding: "18px 24px 26px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 18 }}>
            <button onClick={onClose} className="press" aria-label="Retour"
              style={{ height: 38, padding: "0 12px", borderRadius: 10, background: "rgba(255,255,255,.16)", border: "1px solid rgba(255,255,255,.28)", color: "#fff", cursor: "pointer", display: "flex", alignItems: "center", gap: 4, fontFamily: "inherit", fontSize: 13, fontWeight: 700 }}>
              <Ic d={P.back} size={16} color="#fff" /> Retour
            </button>
            <HomeButton size={38} />
            <div style={{ flex: 1 }} />
            <button onClick={() => void reload()} className="press" aria-label="Actualiser" title="Actualiser"
              style={{ width: 38, height: 38, borderRadius: 10, background: "rgba(255,255,255,.16)", border: "1px solid rgba(255,255,255,.28)", color: "#fff", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
              <Ic d={P.refresh} size={16} color="#fff" />
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "flex-end", gap: 16, flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".08em", textTransform: "uppercase", opacity: .85 }}>{client ? client.name : "Mes contrats"}</div>
              <div style={{ fontSize: 28, fontWeight: 800, lineHeight: 1.15, marginTop: 2 }}>Contrats & signatures</div>
              <div style={{ fontSize: 13, opacity: .85, marginTop: 4 }}>Envoie un contrat par e-mail ou fais-le signer sur place, puis suis-le jusqu'à la signature.</div>
            </div>
            <button onClick={() => setWizard(true)} className="press"
              style={{ display: "inline-flex", alignItems: "center", gap: 8, height: 46, padding: "0 20px", borderRadius: 14, background: "#fff", color: C.indigo, border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 14.5, fontWeight: 800, boxShadow: "0 10px 26px rgba(15,23,42,.22)" }}>
              <Ic d={P.pen} size={17} color={C.indigo} /> Nouveau contrat
            </button>
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 980, margin: "-14px auto 0", padding: "0 24px 48px" }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginBottom: 16 }}>
          {tile("todo", "Envoyés", counts.todo, "#d97706", C.amberSoft, "en attente du client")}
          {tile("signed", "Signés", counts.signed, C.green, C.greenSoft, avgDays != null ? `signés en ${avgDays} j en moyenne` : "contrats finalisés")}
          {tile("closed", "Annulés / expirés", counts.closed, C.grey, C.greySoft)}
          {tile("all", "Tous", counts.all, C.indigo, C.indigoSoft)}
        </div>

        <div style={{ position: "relative", marginBottom: 14 }}>
          <span style={{ position: "absolute", left: 14, top: "50%", transform: "translateY(-50%)", color: C.muted, display: "flex" }}><Ic d={P.search} size={16} /></span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={client ? "Rechercher un contrat ou un signataire…" : "Rechercher un client, un contrat, un signataire…"}
            style={{ width: "100%", boxSizing: "border-box", height: 46, padding: "0 40px", borderRadius: 14, border: `1.5px solid ${q ? C.teal : C.border}`, background: C.white, fontSize: 14, fontFamily: "inherit", color: C.text, outline: "none", boxShadow: C.shadow }} />
          {q && <button onClick={() => setQ("")} aria-label="Effacer" style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: C.muted, cursor: "pointer", display: "flex" }}><Ic d={P.x} size={16} /></button>}
        </div>

        {error && <div style={{ padding: 30, textAlign: "center", color: C.mutedDark }}>{error}</div>}
        {!error && !reqs && <ListSkeleton count={4} height={150} />}
        {!error && reqs && (
          <div className="stagger" key={filter} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {shown.map(card)}
            {!shown.length && (
              <div style={{ textAlign: "center", padding: "44px 20px", background: C.white, borderRadius: 18, border: `1px dashed ${C.border}` }}>
                <div style={{ width: 56, height: 56, margin: "0 auto 12px", borderRadius: 16, background: C.indigoSoft, display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={P.doc} size={26} color={C.indigo} /></div>
                <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>{q ? "Aucun contrat trouvé" : filter === "todo" ? "Aucun contrat en attente" : filter === "signed" ? "Aucun contrat signé" : "Aucun contrat"}</div>
                <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>{q ? "Essaie un autre nom." : "Clique sur « Nouveau contrat » pour en envoyer un."}</div>
              </div>
            )}
          </div>
        )}
      </div>

      {confirmCancel && (
        <div onClick={() => setConfirmCancel(null)} style={{ position: "fixed", inset: 0, zIndex: 270, background: "rgba(15,23,42,.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 400, background: C.white, borderRadius: 20, padding: 22, boxShadow: C.shadowLg, animation: "mPopIn .2s" }}>
            <div style={{ fontSize: 17, fontWeight: 800, color: C.text }}>Annuler cette demande ?</div>
            <div style={{ fontSize: 13.5, color: C.textSec, marginTop: 8, lineHeight: 1.5 }}>
              « {splitName(confirmCancel.templateName).tail} » pour {confirmCancel.client?.name || confirmCancel.signer?.name}. Le lien de signature envoyé ne fonctionnera plus.
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
              {btn("Garder", P.back, () => setConfirmCancel(null))}
              <button onClick={() => void doCancel(confirmCancel)} className="press" style={{ height: 34, padding: "0 14px", borderRadius: 10, background: C.red, color: "#fff", border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 800 }}>Annuler la demande</button>
            </div>
          </div>
        </div>
      )}

      {wizard && (
        <NewContract session={session} client={client} onClose={() => setWizard(false)}
          onDone={(msg) => { setWizard(false); toast(msg); setFilter("todo"); void reload(); }} />
      )}
    </div>
  );
}

// ───────────────────────── Assistant « Nouveau contrat » ─────────────────────────
function NewContract({ session, client: fixedClient, onClose, onDone }: {
  session: odoo.OdooSession; client?: any; onClose: () => void; onDone: (msg: string) => void;
}) {
  const [client, setClient] = useState<{ id: number; name: string } | null>(fixedClient ? { id: fixedClient.id, name: fixedClient.name } : null);
  const [step, setStep] = useState(fixedClient ? 1 : 0);
  const [templates, setTemplates] = useState<SignTemplate[] | null>(null);
  const [tpl, setTpl] = useState<SignTemplate | null>(null);
  const [status, setStatus] = useState<string | null>(null);   // Statut client (x_statut_client_id)
  const [contacts, setContacts] = useState<SignContact[] | null>(null);
  const [signer, setSigner] = useState<SignContact | null>(null);
  const [onsiteOk, setOnsiteOk] = useState<boolean | null>(null);
  const [mode, setMode] = useState<"email" | "onsite">("email");
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    loadTemplates(session).then(setTemplates).catch(e => setErr(`Modèles indisponibles : ${errMsg(e)}`));
    onsiteAvailable(session).then(setOnsiteOk).catch(() => setOnsiteOk(false));
  }, [session]);
  useEffect(() => {
    if (!client) return;
    setContacts(null); setSigner(null);
    loadContacts(session, client.id).then(setContacts).catch(e => setErr(`Contacts indisponibles : ${errMsg(e)}`));
    setStatus(null);
    loadClientStatus(session, client.id).then(setStatus);
  }, [session, client]);
  // Contrat conseillé d'après le statut du client : présélectionné tant que rien n'est choisi.
  const suggested = useMemo(() => templates && status ? suggestTemplate(templates, status) : null, [templates, status]);
  useEffect(() => { if (suggested) setTpl(t => t || suggested); }, [suggested]);

  const steps = ["Client", "Contrat", "Signataire", "Envoi"];
  const canNext = step === 0 ? !!client : step === 1 ? !!tpl : step === 2 ? !!signer && (mode === "onsite" || emailOk(signer.email)) : true;

  const submit = async () => {
    if (!client || !tpl || !signer) return;
    if (mode === "email" && !emailOk(signer.email)) { setErr("Ce signataire n'a pas d'e-mail valide."); return; }
    setSending(true); setErr("");
    // Hors ligne : l'envoi par e-mail est mis en file ; la signature sur place
    // a besoin d'Odoo (page de signature) et demande une connexion.
    if (mode === "email" && typeof navigator !== "undefined" && !navigator.onLine) {
      try {
        await runOrQueue(session, "sign.create", `Contrat — ${client.name} (${signer.name})`, [tpl, signer, client.name]);
        onDone(`Hors ligne : contrat pour ${signer.email} enregistré, envoyé au retour du réseau`);
      } catch (e) { setErr(`Envoi impossible : ${errMsg(e)}`); }
      finally { setSending(false); }
      return;
    }
    if (mode === "onsite" && typeof navigator !== "undefined" && !navigator.onLine) {
      setErr("Signature sur place : connexion requise (la page de signature est servie par Odoo). Choisis l'envoi par e-mail pour l'envoyer au retour du réseau.");
      setSending(false); return;
    }
    const w = mode === "onsite" ? window.open("", "_blank") : null;
    try {
      if (mode === "email") {
        const q = await runOrQueue(session, "sign.create", `Contrat — ${client.name} (${signer.name})`, [tpl, signer, client.name]);
        onDone(q.queued ? `Hors ligne : contrat pour ${signer.email} enregistré, envoyé au retour du réseau` : `Contrat envoyé à ${signer.email}`);
        return;
      }
      const id = await createRequest(session, tpl, signer, client.name, mode);
      if (mode === "onsite") {
        try {
          const url = await onsiteUrl(session, id);
          if (w) w.location.href = url; else window.location.href = url;
          onDone(`Contrat ouvert pour signature sur place — ${signer.name}`);
        } catch (e) {
          w?.close();
          onDone(e instanceof OnsiteUnavailable ? "Demande créée, mais la signature sur place demande le module wala_signature_flow dans Odoo." : `Demande créée, mais ouverture impossible : ${errMsg(e)}`);
        }
      } else onDone(`Contrat envoyé à ${signer.email}`);
    } catch (e) { w?.close(); setErr(`Envoi impossible : ${errMsg(e)}`); }
    finally { setSending(false); }
  };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 260, background: "rgba(15,23,42,.5)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: 680, maxHeight: "92vh", display: "flex", flexDirection: "column", background: C.white, borderRadius: 24, boxShadow: C.shadowLg, overflow: "hidden", animation: "mPopIn .22s" }}>
        {/* En-tête + étapes */}
        <div style={{ padding: "18px 22px 14px", borderBottom: `1px solid ${C.line}` }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ width: 40, height: 40, borderRadius: 12, background: C.grad, display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={P.pen} size={19} color="#fff" /></div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 18, fontWeight: 800, color: C.text }}>Nouveau contrat</div>
              <div style={{ fontSize: 12.5, color: C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{[client?.name, tpl && splitName(tpl.name).tail, signer?.name].filter(Boolean).join(" · ") || "Choisis le client"}</div>
            </div>
            <button onClick={onClose} aria-label="Fermer" style={{ width: 36, height: 36, borderRadius: 10, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", color: C.mutedDark, display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={P.x} size={16} /></button>
          </div>
          <div style={{ display: "flex", gap: 6, marginTop: 16 }}>
            {steps.map((s, i) => (i === 0 && fixedClient) ? null : (
              <button key={s} onClick={() => i < step && setStep(i)} disabled={i >= step}
                style={{ flex: 1, background: "none", border: "none", padding: 0, cursor: i < step ? "pointer" : "default", textAlign: "left", fontFamily: "inherit" }}>
                <div style={{ height: 4, borderRadius: 4, background: i <= step ? C.grad : C.line, transition: "all .25s" }} />
                <div style={{ fontSize: 11.5, fontWeight: 800, marginTop: 6, color: i === step ? C.text : i < step ? C.teal : C.muted }}>{i < step ? "✓ " : ""}{s}</div>
              </button>
            ))}
          </div>
        </div>

        <div key={step} className="fade-in" style={{ flex: 1, overflowY: "auto", padding: "18px 22px" }}>
          {step === 0 && <ClientPicker session={session} onPick={c => { setClient(c); setStep(1); }} />}
          {step === 1 && <TemplatePicker templates={templates} value={tpl} status={status} suggested={suggested} onPick={t => { setTpl(t); setStep(2); }} />}
          {step === 2 && client && <SignerPicker session={session} clientId={client.id} contacts={contacts} value={signer}
            onContacts={setContacts} onPick={setSigner} onError={setErr} />}
          {step === 3 && tpl && signer && (
            <div>
              <div style={{ fontSize: 13, fontWeight: 800, color: C.textSec, marginBottom: 10 }}>Comment le client va-t-il signer ?</div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: 12 }}>
                {([
                  { id: "email", d: P.mail, title: "Envoyer par e-mail", sub: signer.email ? `Lien de signature envoyé à ${signer.email}` : "Pas d'e-mail pour ce contact", off: !emailOk(signer.email) },
                  { id: "onsite", d: P.tablet, title: "Signer maintenant, sur place", sub: onsiteOk === false ? "Nécessite le module wala_signature_flow dans Odoo" : "Le client signe sur cette tablette, sans e-mail", off: onsiteOk === false },
                ] as const).map(o => {
                  const on = mode === o.id && !o.off;
                  return (
                    <button key={o.id} disabled={o.off} onClick={() => setMode(o.id)} className="press"
                      style={{ textAlign: "left", padding: 16, borderRadius: 16, cursor: o.off ? "not-allowed" : "pointer", fontFamily: "inherit", opacity: o.off ? .5 : 1,
                        background: on ? C.indigoSoft : C.white, border: `2px solid ${on ? C.indigo : C.border}`, transition: "all .15s" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <div style={{ width: 40, height: 40, borderRadius: 12, background: on ? C.indigo : C.line, display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={o.d} size={19} color={on ? "#fff" : C.mutedDark} /></div>
                        <span style={{ width: 20, height: 20, borderRadius: 99, border: `2px solid ${on ? C.indigo : C.border}`, background: on ? C.indigo : "#fff", display: "flex", alignItems: "center", justifyContent: "center" }}>{on && <Ic d={P.check} size={11} color="#fff" w={3} />}</span>
                      </div>
                      <div style={{ fontSize: 14.5, fontWeight: 800, color: C.text, marginTop: 12 }}>{o.title}</div>
                      <div style={{ fontSize: 12.5, color: C.mutedDark, marginTop: 3, lineHeight: 1.4 }}>{o.sub}</div>
                    </button>
                  );
                })}
              </div>
              <div style={{ marginTop: 16, padding: 14, borderRadius: 14, background: "#fafbfc", border: `1px solid ${C.line}`, fontSize: 13, color: C.textSec, lineHeight: 1.7 }}>
                <div><span style={{ color: C.muted }}>Client :</span> <strong>{client?.name}</strong></div>
                <div><span style={{ color: C.muted }}>Contrat :</span> <strong>{tpl.name}</strong></div>
                <div><span style={{ color: C.muted }}>Signataire :</span> <strong>{signer.name}</strong>{signer.email && <span style={{ color: C.muted }}> · {signer.email}</span>}</div>
                <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>Tu reçois une copie du contrat signé. Le client remplit ses informations dans le contrat avant de signer.</div>
              </div>
            </div>
          )}
          {err && <div style={{ marginTop: 12, padding: "10px 12px", borderRadius: 12, background: C.redSoft, color: C.red, fontSize: 12.5, fontWeight: 600 }}>{err}</div>}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 22px", borderTop: `1px solid ${C.line}`, background: "#fafbfc" }}>
          {step > (fixedClient ? 1 : 0) && (
            <button onClick={() => { setErr(""); setStep(step - 1); }} className="press" style={{ height: 44, padding: "0 16px", borderRadius: 12, background: C.white, border: `1px solid ${C.border}`, color: C.textSec, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 700 }}>Retour</button>
          )}
          <div style={{ flex: 1 }} />
          {step < 3 ? (
            <button onClick={() => { setErr(""); if (step === 2 && mode === "email" && signer && !emailOk(signer.email)) setMode("onsite"); setStep(step + 1); }} disabled={!canNext && !(step === 2 && signer)} className="press"
              style={{ height: 44, padding: "0 22px", borderRadius: 12, background: (canNext || (step === 2 && signer)) ? C.grad : C.line, color: (canNext || (step === 2 && signer)) ? "#fff" : C.muted, border: "none", cursor: (canNext || (step === 2 && signer)) ? "pointer" : "not-allowed", fontFamily: "inherit", fontSize: 14, fontWeight: 800 }}>
              Continuer
            </button>
          ) : (
            <button onClick={() => void submit()} disabled={sending || (mode === "email" ? !emailOk(signer?.email || "") : onsiteOk === false)} className="press"
              style={{ display: "inline-flex", alignItems: "center", gap: 8, height: 46, padding: "0 22px", borderRadius: 12, background: C.grad, color: "#fff", border: "none", cursor: sending ? "wait" : "pointer", fontFamily: "inherit", fontSize: 14.5, fontWeight: 800, boxShadow: "0 8px 20px rgba(79,70,229,.28)", opacity: sending ? .7 : 1 }}>
              <Ic d={mode === "email" ? P.mail : P.tablet} size={17} color="#fff" />
              {sending ? "Un instant…" : mode === "email" ? "Envoyer le contrat" : "Ouvrir pour signer"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function ClientPicker({ session, onPick }: { session: odoo.OdooSession; onPick: (c: { id: number; name: string }) => void }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<any[] | null>([]);
  useEffect(() => {
    const t = q.trim(); if (t.length < 2) { setRows([]); return; }
    setRows(null);
    const h = setTimeout(() => {
      // Seulement les clients du secteur du commercial (même filtre que « Mes clients » de l'accueil).
      odoo.searchRead(session, "res.partner", [["is_company", "=", true], ...scopeDomain(session.uid, "clients"), "|", "|", ["name", "ilike", t], ["ref", "ilike", t], ["city", "ilike", t]],
        ["name", "ref", "city", "user_id"], 20, "name").then(setRows).catch(() => setRows([]));
    }, 250);
    return () => clearTimeout(h);
  }, [q, session]);
  return (
    <div>
      <div style={{ position: "relative" }}>
        <span style={{ position: "absolute", left: 14, top: "50%", transform: "translateY(-50%)", color: C.muted, display: "flex" }}><Ic d={P.search} size={16} /></span>
        <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Mes clients : nom, code client ou ville…"
          style={{ width: "100%", boxSizing: "border-box", height: 48, padding: "0 14px 0 40px", borderRadius: 14, border: `1.5px solid ${C.border}`, fontSize: 15, fontFamily: "inherit", outline: "none" }} />
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 12 }}>
        {rows === null && <ListSkeleton count={3} height={56} />}
        {rows?.map(r => (
          <button key={r.id} onClick={() => onPick({ id: r.id, name: r.name })} className="press"
            style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", borderRadius: 14, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
            <span style={{ width: 38, height: 38, borderRadius: 11, background: C.tealSoft, color: C.tealDark, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>{r.name.charAt(0)}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: "block", fontSize: 14, fontWeight: 800, color: C.text }}>{r.name}</span>
              <span style={{ fontSize: 12, color: C.muted }}>{[r.ref, r.city].filter(Boolean).join(" · ")}</span>
            </span>
          </button>
        ))}
        {rows && !rows.length && q.trim().length >= 2 && <div style={{ textAlign: "center", color: C.muted, padding: 20, fontSize: 13 }}>Aucun client trouvé</div>}
      </div>
    </div>
  );
}

function TemplatePicker({ templates, value, status, suggested, onPick }: { templates: SignTemplate[] | null; value: SignTemplate | null; status: string | null; suggested: SignTemplate | null; onPick: (t: SignTemplate) => void }) {
  const [q, setQ] = useState("");
  if (!templates) return <div style={{ display: "grid", gap: 10 }}>{[0, 1, 2, 3].map(i => <Sk key={i} h={64} r={14} />)}</div>;
  const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const list = templates.filter(t => !q || norm(t.name).includes(norm(q)));
  // Regroupés par début de nom (« Accord de distribution WALA France »…).
  const groups = new Map<string, SignTemplate[]>();
  list.forEach(t => { const h = splitName(t.name).head || "Autres contrats"; groups.set(h, [...(groups.get(h) || []), t]); });
  return (
    <div>
      {templates.length > 6 && (
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Rechercher un modèle…"
          style={{ width: "100%", boxSizing: "border-box", height: 42, padding: "0 14px", borderRadius: 12, border: `1.5px solid ${C.border}`, fontSize: 14, fontFamily: "inherit", outline: "none", marginBottom: 14 }} />
      )}
      {status && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", borderRadius: 12, marginBottom: 14, fontSize: 13, lineHeight: 1.4,
          background: suggested ? C.tealSoft : "#fafbfc", border: `1px solid ${suggested ? "#99f6e4" : C.line}`, color: C.textSec }}>
          <span style={{ width: 28, height: 28, borderRadius: 8, background: suggested ? C.teal : C.line, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <Ic d={suggested ? P.check : P.doc} size={14} color={suggested ? "#fff" : C.mutedDark} w={suggested ? 3 : 2} />
          </span>
          <span>Statut client : <strong style={{ color: C.text }}>{status}</strong>
            {suggested ? <> — contrat conseillé : <strong style={{ color: C.tealDark }}>{splitName(suggested.name).tail}</strong></> : <> — aucun contrat ne correspond, choisis-le ci-dessous.</>}
          </span>
        </div>
      )}
      {!templates.length && <div style={{ textAlign: "center", color: C.muted, padding: 24 }}>Aucun modèle de contrat dans Odoo Signature.</div>}
      {Array.from(groups.entries()).map(([h, ts]) => (
        <div key={h} style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 11, fontWeight: 800, color: C.muted, textTransform: "uppercase", letterSpacing: ".06em", marginBottom: 8 }}>{h}</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10 }}>
            {ts.map(t => {
              const on = value?.id === t.id;
              const nm = splitName(t.name).tail;
              return (
                <button key={t.id} onClick={() => onPick(t)} className="press"
                  style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 12px", borderRadius: 14, cursor: "pointer", fontFamily: "inherit", textAlign: "left",
                    background: on ? C.indigoSoft : C.white, border: `2px solid ${on ? C.indigo : C.border}` }}>
                  <span style={{ width: 34, height: 40, borderRadius: 8, background: on ? C.indigo : C.indigoSoft, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}><Ic d={P.doc} size={17} color={on ? "#fff" : C.indigo} /></span>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 13.5, fontWeight: 800, color: C.text, lineHeight: 1.25 }}>{nm}</span>
                    {suggested?.id === t.id && <span style={{ display: "inline-block", marginTop: 4, padding: "1px 7px", borderRadius: 99, background: C.tealSoft, color: C.tealDark, fontSize: 10.5, fontWeight: 800 }}>Conseillé · {status}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function SignerPicker({ session, clientId, contacts, value, onContacts, onPick, onError }: {
  session: odoo.OdooSession; clientId: number; contacts: SignContact[] | null; value: SignContact | null;
  onContacts: (c: SignContact[]) => void; onPick: (c: SignContact) => void; onError: (m: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", fn: "", email: "" });
  const [saving, setSaving] = useState(false);
  const [editEmail, setEditEmail] = useState<number | null>(null);
  const [emailDraft, setEmailDraft] = useState("");

  const add = async () => {
    if (!form.name.trim() || !emailOk(form.email)) return;
    setSaving(true);
    try {
      // Hors ligne : contact provisoire (id négatif), créé dans Odoo avec l'envoi du contrat.
      let id: number; let pending: any = undefined;
      try { id = await createContact(session, clientId, form); }
      catch (e) { if (!odoo.isNetworkError(e)) throw e; id = -Date.now(); pending = { clientId, form: { ...form } }; }
      const c: SignContact = { ...(pending ? { _new: pending } : {}), id, name: form.name.trim(), email: form.email.trim(), fn: form.fn.trim(), phone: "", isCompany: false, signedBefore: 0 };
      onContacts([c, ...(contacts || [])]); onPick(c); setAdding(false); setForm({ name: "", fn: "", email: "" });
    } catch (e) { onError(`Contact non créé : ${errMsg(e)}`); } finally { setSaving(false); }
  };
  const saveEmail = async (c: SignContact) => {
    if (!emailOk(emailDraft)) return;
    try {
      const pend = (c as any)._new;
      if (pend) pend.form.email = emailDraft.trim();
      else await runOrQueue(session, "sign.updateEmail", `E-mail du signataire — ${c.name}`, [c.id, emailDraft.trim()]);
      const n = { ...c, email: emailDraft.trim() };
      onContacts((contacts || []).map(x => x.id === c.id ? n : x)); onPick(n); setEditEmail(null);
    } catch (e) { onError(`E-mail non enregistré : ${errMsg(e)}`); }
  };
  const inp: React.CSSProperties = { width: "100%", boxSizing: "border-box", height: 42, padding: "0 12px", borderRadius: 11, border: `1.5px solid ${C.border}`, fontSize: 14, fontFamily: "inherit", outline: "none", background: "#fff" };

  if (!contacts) return <div style={{ display: "grid", gap: 10 }}>{[0, 1, 2].map(i => <Sk key={i} h={64} r={14} />)}</div>;
  return (
    <div>
      <div style={{ fontSize: 13, fontWeight: 800, color: C.textSec, marginBottom: 10 }}>Qui signe pour le client ?</div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 10 }}>
        {contacts.map(c => {
          const on = value?.id === c.id;
          const col = c.isCompany ? C.tealDark : hue(c.name);
          return (
            <div key={c.id} onClick={() => onPick(c)} role="button" tabIndex={0} className="press"
              style={{ display: "flex", gap: 12, padding: 12, borderRadius: 16, cursor: "pointer", background: on ? C.indigoSoft : C.white, border: `2px solid ${on ? C.indigo : C.border}`, transition: "all .15s" }}>
              <span style={{ width: 42, height: 42, borderRadius: c.isCompany ? 12 : 99, background: col, color: "#fff", fontSize: 14, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                {c.isCompany ? <Ic d={P.store} size={19} color="#fff" /> : initials(c.name)}
              </span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 14, fontWeight: 800, color: C.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.name}</span>
                  {on && <Ic d={P.check} size={14} color={C.indigo} w={3} />}
                </div>
                <div style={{ fontSize: 12, color: C.mutedDark }}>{c.isCompany ? "Le magasin" : c.fn || "Contact"}</div>
                {editEmail === c.id ? (
                  <div onClick={e => e.stopPropagation()} style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <input autoFocus value={emailDraft} onChange={e => setEmailDraft(e.target.value)} placeholder="e-mail" type="email" style={{ ...inp, height: 32, fontSize: 12.5 }}
                      onKeyDown={e => { if (e.key === "Enter") void saveEmail(c); }} />
                    <button onClick={() => void saveEmail(c)} disabled={!emailOk(emailDraft)} style={{ height: 32, padding: "0 10px", borderRadius: 9, border: "none", background: emailOk(emailDraft) ? C.indigo : C.line, color: emailOk(emailDraft) ? "#fff" : C.muted, fontWeight: 800, fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>OK</button>
                  </div>
                ) : c.email ? (
                  <div style={{ fontSize: 12, color: C.textSec, marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.email}</div>
                ) : (
                  <button onClick={e => { e.stopPropagation(); setEditEmail(c.id); setEmailDraft(""); }}
                    style={{ marginTop: 4, padding: 0, background: "none", border: "none", color: C.amber, fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>+ Ajouter un e-mail</button>
                )}
                {c.signedBefore > 0 && <span style={{ display: "inline-block", marginTop: 6, fontSize: 10.5, fontWeight: 800, color: C.green, background: C.greenSoft, borderRadius: 6, padding: "2px 7px" }}>A déjà signé {c.signedBefore > 1 ? `${c.signedBefore} contrats` : "un contrat"}</span>}
              </div>
            </div>
          );
        })}
        {!adding ? (
          <button onClick={() => setAdding(true)} className="press"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, minHeight: 70, padding: 12, borderRadius: 16, border: `2px dashed ${C.border}`, background: "#fafbfc", color: C.indigo, cursor: "pointer", fontFamily: "inherit", fontSize: 13.5, fontWeight: 800 }}>
            <Ic d={P.plus} size={17} color={C.indigo} /> Nouveau contact
          </button>
        ) : (
          <div style={{ gridColumn: "1 / -1", padding: 14, borderRadius: 16, border: `2px solid ${C.indigo}`, background: C.indigoSoft }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: C.indigo, marginBottom: 10 }}>Nouveau contact du client</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 8 }}>
              <input autoFocus style={inp} placeholder="Prénom Nom *" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
              <input style={inp} placeholder="Fonction (ex. Gérante)" value={form.fn} onChange={e => setForm({ ...form, fn: e.target.value })} />
              <input style={inp} placeholder="E-mail *" type="email" value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10 }}>
              <button onClick={() => setAdding(false)} style={{ height: 36, padding: "0 14px", borderRadius: 10, border: `1px solid ${C.border}`, background: "#fff", color: C.textSec, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>Annuler</button>
              <button onClick={() => void add()} disabled={saving || !form.name.trim() || !emailOk(form.email)}
                style={{ height: 36, padding: "0 16px", borderRadius: 10, border: "none", background: form.name.trim() && emailOk(form.email) ? C.indigo : C.line, color: form.name.trim() && emailOk(form.email) ? "#fff" : C.muted, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>
                {saving ? "…" : "Ajouter et choisir"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
