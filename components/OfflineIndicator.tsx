"use client";
// Pastille « Hors ligne · données du … » visible sur TOUTES les pages (écrans
// plein écran et fenêtres compris) : position fixe en bas au centre, au-dessus
// de tout, sans bloquer les touches. Apparaît dès que le navigateur est hors
// ligne ou qu'un appel à Odoo échoue faute de réseau ; disparaît au premier
// appel réussi (lib/odoo signale l'état via « odoo:net »).
import { useEffect, useState } from "react";
import { oldestServed } from "@/lib/rpcCache";

const fmt = (ts: number) => new Date(ts).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

export default function OfflineIndicator() {
  const [navOff, setNavOff] = useState(false);
  const [rpcOff, setRpcOff] = useState(false);
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    const upd = () => { const off = typeof navigator !== "undefined" && !navigator.onLine; setNavOff(off); if (!off) setAt(oldestServed()); };
    const net = (e: Event) => { const ok = !!(e as CustomEvent).detail?.ok; setRpcOff(!ok); if (ok) setAt(null); };
    const served = (e: Event) => { setAt((e as CustomEvent).detail ?? oldestServed()); setRpcOff(true); };
    upd();
    window.addEventListener("online", upd); window.addEventListener("offline", upd);
    window.addEventListener("odoo:net", net); window.addEventListener("odoo:cache-served", served);
    return () => {
      window.removeEventListener("online", upd); window.removeEventListener("offline", upd);
      window.removeEventListener("odoo:net", net); window.removeEventListener("odoo:cache-served", served);
    };
  }, []);
  if (!navOff && !rpcOff) return null;
  return (
    <div aria-live="polite" style={{ position: "fixed", left: "50%", bottom: "calc(env(safe-area-inset-bottom) + 10px)", transform: "translateX(-50%)", zIndex: 2147482000, pointerEvents: "none",
      display: "inline-flex", alignItems: "center", gap: 7, height: 32, padding: "0 14px", borderRadius: 10, whiteSpace: "nowrap",
      background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontFamily: "'DM Sans', sans-serif", fontSize: 12.5, fontWeight: 700,
      boxShadow: "0 6px 18px rgba(15,23,42,0.12)" }}>
      <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#dc2626" }} />
      {at ? `Hors ligne · données du ${fmt(at)}` : "Hors ligne"}
    </div>
  );
}
