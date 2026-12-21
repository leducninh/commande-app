"use client";
// Agenda compact de l'écran d'accueil (« Choisir un client ») : semaine ou mois,
// en verre façon iOS. Toucher un jour (ou un RDV, ou « Ouvrir le planning »)
// ouvre le planning complet sur ce jour-là.
import { useEffect, useMemo, useState } from "react";
import * as odoo from "@/lib/odoo";
import { trackFresh } from "@/lib/offlinePreload";
import { GLASS, GLASS_PILL } from "@/components/glass";
import { eventOnDay, ALLDAY_FIELDS, linkedPartnerId, ODOO_COLORS } from "@/lib/calendar";

const C = {
  text: "#0f172a", textSec: "#334155", muted: "#64748b", faint: "#94a3b8",
  teal: "#0d9488", tealDark: "#0f766e",
};
const DAYS = ["L", "M", "M", "J", "V", "S", "D"];

const startOfWeek = (d: Date) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const fromOdoo = (s: string) => new Date(String(s).replace(" ", "T") + "Z");
const toOdoo = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const hhmm = (d: Date) => d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

export default function AgendaGlass({ session, onOpenPlanning, onOpenClient, onOrder }: {
  session: odoo.OdooSession;
  onOpenPlanning: (day: Date) => void;
  onOpenClient?: (partnerId: number) => void;   // tap sur un RDV lié à un client → sa fiche
  onOrder?: (partnerId: number) => void;        // bouton « Commander » → catalogue du client
}) {
  // Semaine en cours chargée (pour aujourd'hui) ; plus de navigation.
  const view = "week" as "week" | "month";
  const offset = 0;
  const [selected] = useState(() => new Date());
  // Étiquettes Odoo des RDV (nom + couleur de la palette Odoo), comme le Calendrier.
  const [tags, setTags] = useState<Map<number, { name: string; color: string | undefined }>>(new Map());
  useEffect(() => {
    odoo.searchRead(session, "calendar.event.type", [], ["id", "color", "name"], 500)
      .then((rows: any[]) => setTags(new Map(rows.map(r => [r.id, { name: String(r.name || ""), color: ODOO_COLORS[Number(r.color) || 0] }]))))
      .catch(() => {});
  }, [session]);
  const [events, setEvents] = useState<any[]>([]);
  const [state, setState] = useState<"loading" | "ok" | "offline">("loading");
  const [reloadKey, setReloadKey] = useState(0);
  // Synchro Outlook à l'ouverture, puis rechargement si Outlook a changé.
  useEffect(() => { odoo.syncOutlookNow(session).then(changed => { if (changed) setReloadKey(k => k + 1); }); }, [session]);
  const today = new Date();



  // Jours affichés : 7 (semaine) ou la grille complète du mois.
  const { days, monthRef } = useMemo(() => {
    if (view === "week") {
      const m = startOfWeek(new Date());
      m.setDate(m.getDate() + offset * 7);
      return { days: Array.from({ length: 7 }, (_, i) => { const d = new Date(m); d.setDate(m.getDate() + i); return d; }), monthRef: m };
    }
    const first = new Date(today.getFullYear(), today.getMonth() + offset, 1);
    const end = new Date(first.getFullYear(), first.getMonth() + 1, 0);
    const out: Date[] = [];
    for (let d = startOfWeek(first); out.length < 42 && (d <= end || out.length % 7 !== 0); d.setDate(d.getDate() + 1)) out.push(new Date(d));
    return { days: out, monthRef: first };
  }, [view, offset]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setState("loading");
      const end = new Date(days[days.length - 1]); end.setDate(end.getDate() + 1);
      try {
        const domain = [["user_id", "=", session.uid], ["start", "<", toOdoo(end)], ["stop", ">=", toOdoo(days[0])], ["active", "in", [true, false]]];
        const BASE = ["id", "name", "start", "stop", "categ_ids", ...ALLDAY_FIELDS, "location", "x_studio_annul", "active"];
        // res_model / res_id = client lié au RDV (cf. AppointmentModal) ; repli
        // sans ces champs s'ils n'existent pas sur l'instance.
        let rows: any[];
        try {
          rows = await trackFresh("Calendrier", odoo.searchRead(session, "calendar.event", domain, [...BASE, "res_model", "res_id"], 600, "start asc"));
        } catch (e) {
          if (odoo.isNetworkError(e)) throw e;
          rows = await odoo.searchRead(session, "calendar.event", domain, BASE, 600, "start asc");
        }
        // RDV lié à un client : « Visite de <client> à <ville> ».
        const ids = Array.from(new Set(rows.filter(r => linkedPartnerId(r)).map(r => linkedPartnerId(r)!)));
        if (ids.length) {
          try {
            const partners = await odoo.searchRead(session, "res.partner", [["id", "in", ids]], ["id", "name", "city", "street", "zip"], ids.length);
            const byId = new Map(partners.map((p: any) => [p.id, p]));
            rows = rows.map(r => {
              const p: any = linkedPartnerId(r) && byId.get(linkedPartnerId(r)!);
              return p ? { ...r, _p: p, label: `Visite de ${p.name}${p.city ? ` à ${p.city}` : r.location ? ` à ${r.location}` : ""}` } : r;
            });
          } catch {}
        }
        if (!cancelled) { setEvents(rows); setState("ok"); }
      } catch {
        if (!cancelled) { setEvents([]); setState("offline"); }
      }
    })();
    return () => { cancelled = true; };
  }, [session, days, reloadKey]);

  const cancelled = (e: any) => Boolean(e.x_studio_annul) || e.active === false;
  const dayEvents = events.filter(e => eventOnDay(e, selected));
  // Prochain RDV du jour (en cours ou à venir, non annulé) : mis en avant.
  const nextId = sameDay(selected, today)
    ? dayEvents.find(e => !cancelled(e) && !e.allday && fromOdoo(e.stop || e.start).getTime() >= Date.now() - (e.stop ? 0 : 3600_000))?.id
    : undefined;


  return (
    <div style={{ ...GLASS, padding: 18, display: "flex", flexDirection: "column" as const, minHeight: 0 }}>
      {/* Bloc réduit à « Aujourd'hui » + lien vers le Calendrier (21/12/2026) :
           plus de grille semaine / mois sur l'accueil. */}
      {/* RDV du jour sélectionné */}
      <div style={{ flex: 1, minHeight: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 800, color: C.muted, marginBottom: 8, textTransform: "uppercase" as const, letterSpacing: "0.04em" }}>
          {sameDay(selected, today) ? "Aujourd'hui" : selected.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" })}
        </div>
        {state === "offline" && <div style={{ fontSize: 13, color: C.muted }}>Calendrier : pas encore téléchargé pour le hors-ligne (pastille réseau › Télécharger).</div>}
        {state !== "offline" && dayEvents.length === 0 && (
          <div style={{ fontSize: 13, color: C.faint }}>{state === "loading" ? "…" : "Rien de prévu."}</div>
        )}
        <div className="stagger" style={{ display: "flex", flexDirection: "column" as const, gap: 5, maxHeight: 340, overflowY: "auto" as const }}>
          {dayEvents.map(e => {
            const p = e._p;
            const off = cancelled(e);
            const isNext = e.id === nextId;
            const addr = p ? [p.street, p.zip, p.city].filter(Boolean).join(" ") : "";
            return (
              <div key={e.id}
                style={{ display: "flex", alignItems: "center", gap: 8, padding: isNext ? "5px 10px" : "3px 10px", borderRadius: 14,
                  background: isNext ? "rgba(255,255,255,0.95)" : "rgba(255,255,255,0.7)", opacity: off ? 0.55 : 1,
                  boxShadow: isNext ? "0 6px 18px rgba(13,148,136,0.18), inset 0 0 0 1.5px rgba(13,148,136,0.45)" : "none" }}>
                <button onClick={() => p && onOpenClient ? onOpenClient(p.id) : onOpenPlanning(selected)}
                  style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 10, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const, minHeight: 34 }}>
                  <span style={{ width: 4, alignSelf: "stretch", borderRadius: 2, background: off ? C.faint : C.teal, flexShrink: 0 }} />
                  <span style={{ width: 48, flexShrink: 0 }}>
                    <span style={{ display: "block", fontSize: isNext ? 14 : 13, fontWeight: 800, color: C.tealDark }}>{e.allday ? "Journée" : hhmm(fromOdoo(e.start))}</span>
                    {isNext && <span style={{ display: "block", fontSize: 9.5, fontWeight: 800, color: C.teal, textTransform: "uppercase" as const, letterSpacing: "0.04em" }}>Prochain</span>}
                  </span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: isNext ? 14.5 : 13.5, fontWeight: 700, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, textDecoration: off ? "line-through" : "none" }}>
                      {p ? p.name : (e.allday && e.location) || e.name}
                    </span>
                    {(() => {
                      const et = ((e.categ_ids || []) as number[]).map(id => tags.get(id)).filter(Boolean) as { name: string; color?: string }[];
                      return (
                        <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, overflow: "hidden", whiteSpace: "nowrap" as const }}>
                          <span style={{ fontSize: 11.5, color: C.muted, flexShrink: 0 }}>
                            {p ? (et.length ? p.city || "" : [p.city, e.name].filter(Boolean).join(" · ")) : e.location || ""}
                          </span>
                          {/* Étiquettes du RDV, couleur Odoo, en petit */}
                          {et.map(t => (
                            <span key={t.name} title={t.name} style={{ flexShrink: 1, minWidth: 24, overflow: "hidden", textOverflow: "ellipsis", fontSize: 9.5, fontWeight: 700, lineHeight: "15px", padding: "0 6px", borderRadius: 999,
                              background: t.color ? `${t.color}2e` : "rgba(15,23,42,0.06)", color: t.color ? `color-mix(in srgb, ${t.color} 70%, #000)` : C.muted }}>{t.name}</span>
                          ))}
                        </span>
                      );
                    })()}
                  </span>
                </button>
                {p && !off && addr && (
                  <a href={`https://maps.apple.com/?daddr=${encodeURIComponent(addr)}`} target="_blank" rel="noopener noreferrer" title="Itinéraire" aria-label={`Itinéraire vers ${p.name}`}
                    style={{ ...GLASS_PILL, width: 32, height: 32, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", color: C.textSec, background: "rgba(255,255,255,0.85)" }}>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round"><path d="M3 11l18-8-8 18-2-8-8-2z"/></svg>
                  </a>
                )}
                {p && !off && onOrder && (
                  <button onClick={() => onOrder(p.id)}
                    style={{ height: 32, padding: "0 14px", flexShrink: 0, borderRadius: 999, border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 800,
                      background: isNext ? C.teal : "rgba(13,148,136,0.12)", color: isNext ? "#fff" : C.tealDark, boxShadow: isNext ? "0 6px 14px rgba(13,148,136,0.3)" : "none" }}>
                    Commander
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <button onClick={() => onOpenPlanning(selected)}
        style={{ marginTop: 12, alignSelf: "flex-start", background: "none", border: "none", padding: "6px 0", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700, color: C.teal }}>
        Ouvrir le calendrier ↗
      </button>
    </div>
  );
}
