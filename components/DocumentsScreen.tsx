"use client";
// « Documents » : documents utiles des délégués, ouverts depuis l'accueil.
// Supports de Cycle (un par cycle de 3 mois) en tête, le plus récent mis en
// avant, puis les autres documents. Données : lib/documents (module Odoo
// wala_flow_documents, mis à jour par la personne en charge).
import { useCallback, useEffect, useMemo, useState } from "react";
import HomeButton from "@/components/HomeButton";
import { ListSkeleton } from "@/components/motion";
import * as odoo from "@/lib/odoo";
import { trackFresh } from "@/lib/offlinePreload";
import { loadDocuments, markDocumentsSeen, documentsSeenAt, DocumentsUnavailable, type FlowDocument } from "@/lib/documents";

const C = {
  bg: "#f4f6f9", white: "#fff", text: "#0f172a", textSec: "#334155", muted: "#94a3b8", mutedDark: "#64748b", border: "#e2e8f0",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa", indigo: "#4f46e5", indigoSoft: "#eef2ff",
  amber: "#b45309", amberSoft: "#fef3c7", red: "#b91c1c", redSoft: "#fee2e2",
  shadow: "0 1px 3px rgba(15,23,42,0.06), 0 1px 2px rgba(15,23,42,0.04)",
  grad: "linear-gradient(135deg, #2dd4bf 0%, #4f46e5 100%)",
};
const P = {
  back: "M15 18l-6-6 6-6",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4M21 4v5h-5",
  doc: "M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8zM14 3v5h5",
  book: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5",
  eye: "M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  download: "M12 3v12M7 10l5 5 5-5M5 21h14",
};
function Ic({ d, size = 16, color = "currentColor", w = 2.1 }: { d: string; size?: number; color?: string; w?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={w} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d={d} /></svg>;
}

const toDate = (s?: string | null) => s ? new Date(`${s.replace(" ", "T")}Z`) : null;
const dShort = (s?: string | null) => { const d = toDate(s); return d ? d.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" }) : "—"; };
const fmtSize = (n: number) => !n ? "" : n >= 1e6 ? `${(n / 1e6).toLocaleString("fr-FR", { maximumFractionDigits: 1 })} Mo` : `${Math.max(1, Math.round(n / 1e3))} Ko`;
const ext = (f: string) => (f.match(/\.([a-z0-9]+)$/i)?.[1] || "").toUpperCase();
const CYCLE_MONTHS: Record<string, string> = { "1": "janvier – mars", "2": "avril – juin", "3": "juillet – septembre", "4": "octobre – décembre" };
const isNew = (d: FlowDocument, seen: string | null) => !!d.updatedOn && (!seen || d.updatedOn > seen) && Date.now() - (toDate(d.updatedOn)?.getTime() || 0) < 30 * 86400000;

export default function DocumentsScreen({ session, onClose }: { session: odoo.OdooSession; onClose: () => void }) {
  const [docs, setDocs] = useState<FlowDocument[] | null>(null);
  const [error, setError] = useState("");
  // Pastilles « Nouveau » : comparées à la visite PRÉCÉDENTE (lue une fois à l'ouverture).
  const [seenBefore] = useState(() => documentsSeenAt());

  const reload = useCallback(async () => {
    try {
      const d = await trackFresh("Documents", loadDocuments(session));
      setDocs(d); setError("");
      const last = d.map(x => x.updatedOn || "").sort().pop() || null;
      markDocumentsSeen(last);
    } catch (e: any) {
      setError(e instanceof DocumentsUnavailable ? "Les documents ne sont pas encore disponibles (module Odoo « Documents Flow » à installer)."
        : odoo.isNetworkError(e) ? "Documents : pas encore téléchargé pour le hors-ligne (pastille réseau › Télécharger)." : `Documents indisponibles : ${String(e?.message || e).slice(0, 200)}`);
    }
  }, [session]);
  useEffect(() => { void reload(); }, [reload]);

  const { current, olderCycles, others } = useMemo(() => {
    const cycles = (docs || []).filter(d => d.type === "cycle");
    return { current: cycles[0] || null, olderCycles: cycles.slice(1), others: (docs || []).filter(d => d.type === "other") };
  }, [docs]);

  const open = (d: FlowDocument) => window.open(d.url, "_blank");
  const download = (d: FlowDocument) => window.open(`${d.url}?download=1`, "_blank");

  const badgeNew = (d: FlowDocument) => isNew(d, seenBefore) && (
    <span style={{ fontSize: 10.5, fontWeight: 800, letterSpacing: ".04em", textTransform: "uppercase", color: C.amber, background: C.amberSoft, borderRadius: 999, padding: "3px 8px" }}>Nouveau</span>
  );
  const meta = (d: FlowDocument) => [d.updatedOn ? `Mis à jour le ${dShort(d.updatedOn)}` : "", [ext(d.fileName), fmtSize(d.size)].filter(Boolean).join(" · ")].filter(Boolean).join(" — ");

  const row = (d: FlowDocument) => (
    <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 14, padding: "14px 16px", background: C.white, borderRadius: 16, border: `1px solid ${C.border}`, boxShadow: C.shadow }}>
      <div style={{ width: 42, height: 42, borderRadius: 12, background: d.type === "cycle" ? C.tealSoft : C.indigoSoft, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <Ic d={d.type === "cycle" ? P.book : P.doc} size={20} color={d.type === "cycle" ? C.teal : C.indigo} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 15, fontWeight: 800, color: C.text }}>{d.name}</span>{badgeNew(d)}
        </div>
        {d.description && <div style={{ fontSize: 12.5, color: C.textSec, marginTop: 2 }}>{d.description}</div>}
        <div style={{ fontSize: 12, color: C.muted, marginTop: 3 }}>{meta(d)}</div>
      </div>
      <button onClick={() => download(d)} className="press" aria-label="Télécharger" title="Télécharger"
        style={{ width: 40, height: 40, borderRadius: 11, border: `1px solid ${C.border}`, background: C.white, color: C.textSec, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <Ic d={P.download} size={17} />
      </button>
      <button onClick={() => open(d)} className="press"
        style={{ height: 40, padding: "0 16px", borderRadius: 11, border: "none", background: C.teal, color: "#fff", cursor: "pointer", fontFamily: "inherit", fontSize: 13.5, fontWeight: 800, display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
        <Ic d={P.eye} size={16} color="#fff" /> Ouvrir
      </button>
    </div>
  );

  const section = (title: string, list: FlowDocument[]) => !!list.length && (
    <div style={{ marginTop: 26 }}>
      <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: ".08em", textTransform: "uppercase", color: C.mutedDark, marginBottom: 10 }}>{title}</div>
      <div className="stagger" style={{ display: "flex", flexDirection: "column", gap: 10 }}>{list.map(row)}</div>
    </div>
  );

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
          <div style={{ fontSize: 28, fontWeight: 800, lineHeight: 1.15 }}>Documents</div>
          <div style={{ fontSize: 13, opacity: .85, marginTop: 4 }}>Supports de Cycle et documents utiles, toujours à jour.</div>
        </div>
      </div>

      <div style={{ maxWidth: 980, margin: "-14px auto 0", padding: "0 24px 48px" }}>
        {error && <div style={{ padding: 30, textAlign: "center", color: C.mutedDark, background: C.white, borderRadius: 18, border: `1px solid ${C.border}` }}>{error}</div>}
        {!error && !docs && <ListSkeleton count={3} height={80} />}

        {!error && docs && current && (
          // Support de Cycle en cours : mis en avant.
          <div style={{ background: C.white, borderRadius: 20, border: `1px solid ${C.border}`, boxShadow: "0 10px 30px rgba(15,23,42,.10)", padding: 20, display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" }}>
            <div style={{ width: 64, height: 64, borderRadius: 18, background: C.teal, color: "#fff", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", flexShrink: 0, boxShadow: "0 8px 20px rgba(13,148,136,.3)" }}>
              <div style={{ fontSize: 22, fontWeight: 800, lineHeight: 1 }}>{current.cycle ? `C${current.cycle}` : <Ic d={P.book} size={26} color="#fff" />}</div>
              {current.year && <div style={{ fontSize: 11, fontWeight: 700, opacity: .9, marginTop: 2 }}>{current.year}</div>}
            </div>
            <div style={{ flex: 1, minWidth: 200 }}>
              <div style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: ".08em", textTransform: "uppercase", color: C.teal }}>
                Support de Cycle{current.cycle && CYCLE_MONTHS[current.cycle] ? ` · ${CYCLE_MONTHS[current.cycle]}` : ""}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                <span style={{ fontSize: 20, fontWeight: 800, color: C.text }}>{current.name}</span>{badgeNew(current)}
              </div>
              {current.description && <div style={{ fontSize: 13, color: C.textSec, marginTop: 3 }}>{current.description}</div>}
              <div style={{ fontSize: 12.5, color: C.muted, marginTop: 4 }}>{meta(current)}</div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => download(current)} className="press"
                style={{ height: 46, padding: "0 16px", borderRadius: 13, border: `1.5px solid ${C.border}`, background: C.white, color: C.textSec, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <Ic d={P.download} size={17} /> Télécharger
              </button>
              <button onClick={() => open(current)} className="press"
                style={{ height: 46, padding: "0 20px", borderRadius: 13, border: "none", background: C.teal, color: "#fff", cursor: "pointer", fontFamily: "inherit", fontSize: 14.5, fontWeight: 800, display: "flex", alignItems: "center", gap: 7, boxShadow: "0 8px 20px rgba(13,148,136,.25)" }}>
                <Ic d={P.eye} size={17} color="#fff" /> Ouvrir
              </button>
            </div>
          </div>
        )}
        {!error && docs && section("Cycles précédents", olderCycles)}
        {!error && docs && section("Autres documents", others)}
        {!error && docs && !docs.length && (
          <div style={{ textAlign: "center", padding: "44px 20px", background: C.white, borderRadius: 18, border: `1px dashed ${C.border}` }}>
            <div style={{ width: 56, height: 56, margin: "0 auto 12px", borderRadius: 16, background: C.tealSoft, display: "flex", alignItems: "center", justifyContent: "center" }}><Ic d={P.book} size={26} color={C.teal} /></div>
            <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>Aucun document pour l'instant</div>
            <div style={{ fontSize: 13, color: C.muted, marginTop: 4 }}>Tu recevras un e-mail dès qu'un Support de Cycle sera mis en ligne.</div>
          </div>
        )}
      </div>
    </div>
  );
}
