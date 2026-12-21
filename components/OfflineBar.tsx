// components/OfflineBar.tsx
// État réseau + hors-ligne, version « pastille » : un petit bouton d'état qui
// vit DANS la top bar (plus de bandeau permanent qui mange l'écran).
//  - Pastille : point de couleur + libellé court + compteur file si besoin.
//  - Tap → panneau consolidé : réseau, données locales (téléchargement catalogue,
//    progression, dernière synchro), file d'envoi détaillée (statut + erreur Odoo
//    exacte + tout réessayer + suppression).
//  - La synchro auto au retour réseau est inchangée.
//
// Volontairement non-invasif : ce composant ne touche pas la logique existante
// d'OrderScreen, il s'appuie sur lib/network.ts, lib/sync.ts et lib/localdb.ts.

"use client";
import { useEffect, useState, useCallback, useRef } from "react";
import * as odoo from "@/lib/odoo";
import { useNetwork } from "@/lib/network";
import * as sync from "@/lib/sync";
import { getQueuedOrders, deleteQueuedOrder, QueuedOrder } from "@/lib/localdb";
import { SHOW_PRODUCT_IMAGES } from "@/lib/features";
import { oldestServed, resetServed } from "@/lib/rpcCache";
import { preloadOffline, OFFLINE_ITEMS, autoPreload, getItemTimes, setItemTime, currentItem, clearOfflineData, getItemErrors, getAutoLog, isAutoPreloading } from "@/lib/offlinePreload";

function fmtDate(ts?: number): string {
  if (!ts) return "jamais";
  const d = new Date(ts);
  return d.toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
function fmtPrice(n: number) {
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(n);
}

// Statuts de la file : libellé + couleurs du badge.
const STATUS_UI: Record<string, { label: string; color: string; bg: string }> = {
  pending: { label: "En attente", color: "#92400e", bg: "#fef3c7" },
  syncing: { label: "Envoi…",     color: "#1d4ed8", bg: "#dbeafe" },
  synced:  { label: "Envoyée ✓",  color: "#166534", bg: "#dcfce7" },
  error:   { label: "Échec",      color: "#991b1b", bg: "#fee2e2" },
};

export default function OfflineBar({
  session,
  onToast,
  floating,
}: {
  session: odoo.OdooSession;
  onToast?: (msg: string, type?: "success" | "error" | "info") => void;
  // floating : pastille à position FIXE, au même endroit sur toutes les pages
  // (en bas à gauche, au-dessus des écrans plein écran) — app/page.tsx.
  floating?: boolean;
}) {
  const { online, checking, recheck, odooUp, odooError, sessionExpired } = useNetwork(30000, { odooUrl: session.config.url, sessionId: session.sessionId });
  // Internet OK mais base Odoo hors service (serveur arrêté, base test HS…).
  const odooDown = online && odooUp === false;
  // Session Odoo expirée = hors ligne de fait : ni synchro ni préchargement possibles.
  const usable = online && !sessionExpired;
  const [queue, setQueue] = useState<QueuedOrder[]>([]);
  const [lastSync, setLastSync] = useState<number | undefined>(undefined);
  const [preloading, setPreloading] = useState(false);
  const [progress, setProgress] = useState<sync.SyncProgress | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [preloadError, setPreloadError] = useState<string>("");
  const [showPanel, setShowPanel] = useState(false);
  // Hors ligne : date des données affichées (la plus ancienne copie locale
  // servie depuis la coupure, cf. lib/rpcCache). Remise à zéro au retour réseau.
  const [cachedAt, setCachedAt] = useState<number | null>(oldestServed());
  useEffect(() => {
    const on = (e: Event) => setCachedAt((e as CustomEvent).detail ?? oldestServed());
    window.addEventListener("odoo:cache-served", on);
    return () => window.removeEventListener("odoo:cache-served", on);
  }, []);
  useEffect(() => { if (usable && !odooDown) { resetServed(); setCachedAt(null); } }, [usable, odooDown]);

  // File non-envoyée = pending + error + syncing (envoi interrompu, sera rejoué).
  const pending = queue.filter(o => o.status !== "synced").length;
  const errCount = queue.filter(o => o.status === "error").length;

  const refreshStatus = useCallback(async () => {
    try { setQueue(await getQueuedOrders()); } catch {}
    try { setLastSync(await sync.getLastSync()); } catch {}
  }, []);

  useEffect(() => {
    refreshStatus();
    // Rafraîchit régulièrement pour refléter une commande mise en file depuis
    // l'écran de commande, sans câblage inter-composant.
    const t = setInterval(refreshStatus, 5000);
    return () => clearInterval(t);
  }, [refreshStatus]);

  // Numéros de commande manquants (commandes envoyées avant cette version ou
  // lecture du numéro en échec) : complétés à l'ouverture du panneau, en ligne.
  useEffect(() => {
    if (!showPanel || !usable || odooDown) return;
    if (!queue.some(o => o.status === "synced" && o.odooId && !o.odooName)) return;
    sync.backfillOrderNames(session).then(ch => { if (ch) refreshStatus(); }).catch(() => {});
  }, [showPanel, usable, odooDown]); // eslint-disable-line react-hooks/exhaustive-deps

  // Synchro automatique dès qu'on repasse en ligne s'il y a des commandes en attente.
  useEffect(() => {
    if (usable && !odooDown && pending > 0 && !syncing) {
      void doSync();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usable, odooDown]);

  // Téléchargement automatique en tâche de fond (en ligne) : chaque élément au
  // plus une fois par jour (lib/offlinePreload.autoPreload). Premier passage 20 s
  // après l'ouverture, puis vérifié toutes les 30 min (changement de jour).
  useEffect(() => {
    if (!usable || odooDown) return;
    const run = () => { if (!preloadingRef.current) autoPreload(session).then(() => refreshStatus()).catch(() => {}); };
    const t = setTimeout(run, 5000);
    const iv = setInterval(run, 30 * 60 * 1000);
    return () => { clearTimeout(t); clearInterval(iv); };
  }, [usable, odooDown]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Télécharger » : d'abord la liste des éléments à cocher (tout coché par
  // défaut, sauf l'historique des clients, long) — 21/12/2026.
  const [picking, setPicking] = useState(false);
  const [itemTimes, setItemTimes] = useState<Record<string, number>>({});
  const preloadingRef = useRef(false);
  // Mise à jour en direct de la liste : dates et élément en cours.
  const [busyItem, setBusyItem] = useState<string | null>(currentItem());
  const [itemErrs, setItemErrs] = useState<Record<string, string>>({});
  const [autoLog, setAutoLogState] = useState(getAutoLog());
  useEffect(() => {
    const on = (e: Event) => {
      setBusyItem((e as CustomEvent).detail ?? null);
      const fresh = getItemTimes();
      setItemTimes(t => ({ ...t, ...fresh }));
      setItemErrs(getItemErrors()); setAutoLogState(getAutoLog());
    };
    window.addEventListener("offline:item", on);
    return () => window.removeEventListener("offline:item", on);
  }, []);
  useEffect(() => { preloadingRef.current = preloading; }, [preloading]);
  const [picks, setPicks] = useState<Set<string>>(() => new Set(OFFLINE_ITEMS.filter(i => i.on).map(i => i.id)));
  const openPick = () => {
    setPicks(new Set(OFFLINE_ITEMS.filter(i => i.on).map(i => i.id)));
    // Dates d'avant le suivi par élément : catalogue = « Dernière mise à jour »
    // (synchro du catalogue), pages = dernier préchargement des pages.
    const t = getItemTimes();
    if (!t.catalogue && lastSync) t.catalogue = lastSync;
    let legacy = 0; try { legacy = Number(localStorage.getItem("flow_pages_preload_at")) || 0; } catch {}
    if (legacy) OFFLINE_ITEMS.forEach(i => { if (i.id !== "catalogue" && i.id !== "Historique de mes clients" && !t[i.id]) t[i.id] = legacy; });
    setItemTimes(t); setItemErrs(getItemErrors()); setAutoLogState(getAutoLog()); setPicking(true);
    // Ouverture de la liste en ligne : le téléchargement automatique part aussitôt
    // s'il reste des éléments à faire aujourd'hui.
    if (usable && !odooDown && !preloadingRef.current && !isAutoPreloading()) autoPreload(session).then(() => refreshStatus()).catch(() => {});
  };

  const doPreload = async () => {
    if (!usable) { onToast?.(online ? "Session Odoo expirée — reconnecte-toi d'abord" : "Connexion requise pour préparer le hors-ligne", "error"); return; }
    if (!picks.size) { onToast?.("Coche au moins un élément à télécharger", "info"); return; }
    setPicking(false);
    setPreloadError("");
    setPreloading(true);
    setProgress({ step: "Démarrage", done: 0, total: 5 });
    try {
      const withCatalog = picks.has("catalogue");
      if (withCatalog) window.dispatchEvent(new CustomEvent("offline:item", { detail: "catalogue" }));
      const res = withCatalog ? await sync.preloadCatalog(session, setProgress) : null;
      if (res) setItemTime("catalogue");
      // Puis les pages cochées (tableau de bord, MEA, calendrier…) : copiées
      // dans le cache des lectures.
      const only = Array.from(picks).filter(id => id !== "catalogue");
      const pages = only.length ? await preloadOffline(session, setProgress, { only }) : { errors: [] as string[] };
      if (pages.errors.length) onToast?.(`Hors-ligne : ${pages.errors.length} écran(s) non préchargé(s) — ${pages.errors[0]}`, "error");
      if (!res) { onToast?.(`Hors-ligne prêt : ${only.length} élément(s) téléchargé(s)`, "success"); await refreshStatus(); return; }
      // Rend visible un éventuel échec du chargement MEA (au lieu de l'ignorer).
      if (res.meaError) onToast?.("MEA non chargées : " + res.meaError, "error");
      if (SHOW_PRODUCT_IMAGES) {
        onToast?.(`Catalogue prêt : ${res.products} produits, ${res.clients} clients, ${res.mea} offres, ${res.loyalty} remises. Téléchargement des images…`, "success");
        // Puis les images produit (le plus lourd) — reprend là où c'était si interrompu.
        const img = await sync.preloadImages(session, setProgress);
        onToast?.(`Hors-ligne prêt : ${res.products} produits, ${res.clients} clients, ${res.mea} offres, ${img.downloaded} images`, "success");
      } else {
        // Photos désactivées (lib/features.ts) : plus de téléchargement d'images.
        onToast?.(`Hors-ligne prêt : ${res.products} produits, ${res.clients} clients, ${res.mea} offres, ${res.loyalty} remises`, "success");
      }
      await refreshStatus();
    } catch (e: any) {
      const msg = e?.message || String(e);
      onToast?.("Échec du préchargement : " + msg, "error");
      setPreloadError(msg);   // affiché de façon persistante dans le panneau
    } finally {
      setPreloading(false);
      setProgress(null);
    }
  };

  const doSync = async () => {
    if (!usable) { onToast?.(online ? "Session Odoo expirée — reconnecte-toi d'abord" : "Hors ligne — synchro impossible", "error"); return; }
    setSyncing(true);
    try {
      const res = await sync.flushQueue(session);
      if (res.synced > 0) onToast?.(`${res.synced} commande(s) synchronisée(s)`, "success");
      // Affiche la VRAIE cause du premier échec (avant : juste « en échec », aveugle).
      if (res.failed > 0) onToast?.(`${res.failed} en échec — ${res.errors[0] || "erreur inconnue"}`, "error");
      await refreshStatus();
    } catch (e: any) {
      onToast?.("Erreur de synchro : " + (e?.message || e), "error");
    } finally {
      setSyncing(false);
    }
  };

  const removeItem = async (o: QueuedOrder) => {
    if (o.id == null) return;
    if (o.status !== "synced") {
      const ok = window.confirm(`Supprimer « ${o.label} » ?\n\nElle ne sera JAMAIS envoyée à Odoo. À refaire à la main si besoin.`);
      if (!ok) return;
    }
    await deleteQueuedOrder(o.id);
    await refreshStatus();
  };

  // ── Pastille : couleur + libellé selon l'état ────────────────────────────
  const pct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const pill = preloading
    ? { bg: "#f0fdfa", border: "#99f6e4", color: "#0f766e", dot: "#0d9488", label: progress && progress.total > 10 ? `Images ${pct}%` : (progress?.step || "Préparation…") }
    : !online || sessionExpired
      ? { bg: "#fef2f2", border: "#fecaca", color: "#991b1b", dot: "#dc2626", label: cachedAt ? `Hors ligne · données du ${fmtDate(cachedAt)}` : "Hors ligne" }
      : odooDown
        ? { bg: "#fff7ed", border: "#fed7aa", color: "#9a3412", dot: "#ea580c", label: "Odoo injoignable" }
      : syncing
        ? { bg: "#eff6ff", border: "#bfdbfe", color: "#1d4ed8", dot: "#2563eb", label: "Synchro…" }
        : checking
          ? { bg: "#f8fafc", border: "#e2e8f0", color: "#64748b", dot: "#94a3b8", label: "Vérification…" }
          : { bg: "#f0fdf4", border: "#bbf7d0", color: "#166534", dot: "#16a34a", label: "En ligne" };

  return (
    <>
      <div style={floating ? { position: "fixed", left: "calc(env(safe-area-inset-left) + 12px)", bottom: "calc(env(safe-area-inset-bottom) + 12px)", zIndex: 2147481000, boxShadow: "0 6px 18px rgba(15,23,42,0.14)", borderRadius: 10, background: "#fff" } : { display: "contents" }}>
      <button
        onClick={() => setShowPanel(true)}
        title="Réseau, données locales et file d'envoi"
        style={{
          display: "inline-flex", alignItems: "center", gap: 7, height: 36,
          padding: "0 12px", borderRadius: 10, cursor: "pointer",
          background: pill.bg, border: `1px solid ${pill.border}`,
          fontFamily: "'DM Sans', sans-serif", fontSize: 12.5, fontWeight: 700,
          color: pill.color, flexShrink: 0,
        }}>
        {/* Re-montés quand l'état change : la pastille « saute », le libellé fond */}
        <span key={pill.dot} className="badge-in" style={{ width: 8, height: 8, borderRadius: "50%", background: pill.dot, flexShrink: 0 }} />
        <span key={pill.label} className="fade-in">{pill.label}</span>
        {pending > 0 && (
          <span key={pending} className="qty-pop" style={{
            background: errCount > 0 ? "#fee2e2" : "#fef3c7",
            color: errCount > 0 ? "#991b1b" : "#92400e",
            border: `1px solid ${errCount > 0 ? "#fecaca" : "#fde68a"}`,
            borderRadius: 999, padding: "1px 8px", fontSize: 11.5, fontWeight: 800,
          }}>
            {pending}
          </span>
        )}
      </button>
      </div>

      {/* ── Panneau consolidé : réseau + données locales + file d'envoi ── */}
      {showPanel && (
        <div className="ov"
          onClick={() => setShowPanel(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: floating ? 2147481500 : 300, display: "flex", alignItems: floating ? "flex-end" : "flex-start", justifyContent: floating ? "flex-start" : "flex-end", fontFamily: "'DM Sans', sans-serif" }}>
          <div
            onClick={e => e.stopPropagation()}
            style={{ width: 440, maxWidth: "94vw", maxHeight: "84vh", ...(floating
              ? { marginBottom: "calc(env(safe-area-inset-bottom) + 60px)", marginLeft: 12 }
              : { marginTop: "calc(env(safe-area-inset-top) + 52px)", marginRight: 14 }), background: "#fff", borderRadius: 16, boxShadow: "0 20px 25px rgba(0,0,0,0.10), 0 8px 10px rgba(0,0,0,0.04)", display: "flex", flexDirection: "column", overflow: "hidden" }}>

            {/* En-tête : état réseau */}
            <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ width: 9, height: 9, borderRadius: "50%", background: pill.dot, flexShrink: 0 }} />
              <div style={{ fontSize: 14, fontWeight: 800, color: "#0f172a", flex: 1 }}>
                {checking ? "Vérification…" : !online || sessionExpired ? "Hors ligne" : odooDown ? "Odoo injoignable" : "En ligne"}
                {(!online || sessionExpired || odooDown) && (
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "#64748b", marginTop: 2 }}>
                    Toutes les pages restent utilisables avec les données téléchargées{cachedAt ? ` (affichées : ${fmtDate(cachedAt)})` : ""}. Ce que tu enregistres part au retour du réseau. Seul « Charger la commande » demande une connexion.
                  </div>
                )}
                {online && sessionExpired && (
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "#991b1b", marginTop: 2 }}>
                    Internet fonctionne, mais ta session Odoo a expiré : rien ne part vers Odoo. Déconnecte-toi puis reconnecte-toi. Les commandes en file partiront ensuite.
                  </div>
                )}
                {odooDown && (
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: "#9a3412", marginTop: 2 }}>
                    Internet fonctionne, mais la base {session.config.db} ne répond pas{odooError ? ` (${odooError})` : ""}. Les commandes restent en file et partiront à son retour.
                  </div>
                )}
              </div>
              {(!online || odooDown || sessionExpired) && (
                <button onClick={recheck} style={btnStyle(false, "#4b5563")}>Revérifier</button>
              )}
              <button onClick={() => setShowPanel(false)}
                style={{ background: "none", border: "none", cursor: "pointer", color: "#94a3b8", fontSize: 18, lineHeight: 1, padding: 4 }}>✕</button>
            </div>

            {/* Données locales : préchargement du catalogue pour le hors-ligne */}
            <div style={{ padding: "12px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "#334155" }}>Données locales (mode hors ligne)</div>
                  <div style={{ fontSize: 11.5, color: "#94a3b8", marginTop: 2 }}>
                    {progress ? `${progress.step} — ${progress.done}/${progress.total}` : `Dernière mise à jour : ${fmtDate(lastSync)}`}
                  </div>
                </div>
                <button onClick={() => picking ? setPicking(false) : openPick()} disabled={preloading || !usable} style={btnStyle(preloading || !usable)}>
                  {preloading ? "Téléchargement…" : picking ? "Fermer" : "Télécharger"}
                </button>
              </div>
              {/* Éléments à télécharger : tout coché sauf l'historique des clients */}
              {picking && !preloading && (
                <div style={{ marginTop: 10, padding: "8px 10px", background: "#fff", border: "1px solid #e2e8f0", borderRadius: 10 }}>
                  {/* En-tête : « Tout cocher » (case) · colonne « Dernière mise à jour » */}
                  <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 0 6px", marginBottom: 2, borderBottom: "1px solid #e2e8f0" }}>
                    <label style={{ flex: 1, display: "flex", alignItems: "center", gap: 8, fontSize: 12, fontWeight: 700, color: "#0f766e", cursor: "pointer" }}>
                      <input type="checkbox" checked={picks.size === OFFLINE_ITEMS.length} style={{ width: 16, height: 16, accentColor: "#0d9488" }}
                        onChange={e => setPicks(e.target.checked ? new Set(OFFLINE_ITEMS.map(i => i.id)) : new Set())} />
                      Tout cocher
                    </label>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "#64748b", whiteSpace: "nowrap" }}>Dernière mise à jour</span>
                  </div>
                  <div style={{ maxHeight: 220, overflowY: "auto" }}>
                    {OFFLINE_ITEMS.map(i => (
                      <label key={i.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 12.5, color: "#334155", cursor: "pointer" }}>
                        <input type="checkbox" checked={picks.has(i.id)} style={{ width: 16, height: 16, accentColor: "#0d9488" }}
                          onChange={e => setPicks(p => { const n = new Set(p); e.target.checked ? n.add(i.id) : n.delete(i.id); return n; })} />
                        <span style={{ flex: 1, minWidth: 0 }}>
                          {i.label}
                          {itemErrs[i.id] && busyItem !== i.id && <span style={{ display: "block", fontSize: 10.5, color: "#dc2626", lineHeight: 1.3 }}>{itemErrs[i.id]}</span>}
                        </span>
                        {/* Dernier téléchargement de cet élément */}
                        <span title={itemErrs[i.id] || ""} style={{ fontSize: 11, color: busyItem === i.id ? "#0d9488" : itemErrs[i.id] ? "#dc2626" : itemTimes[i.id] ? "#64748b" : "#cbd5e1", fontWeight: busyItem === i.id || itemErrs[i.id] ? 700 : 400, whiteSpace: "nowrap" }}>
                          {busyItem === i.id ? "en cours…" : itemErrs[i.id] ? `erreur${itemTimes[i.id] ? ` (${fmtDate(itemTimes[i.id])})` : ""}` : itemTimes[i.id] ? fmtDate(itemTimes[i.id]) : "jamais"}
                        </span>
                      </label>
                    ))}
                  </div>
                  {/* Journal du téléchargement automatique */}
                  <div style={{ fontSize: 11, color: "#64748b", marginTop: 8 }}>
                    Automatique : {busyItem || isAutoPreloading() ? `en cours${busyItem ? ` (${OFFLINE_ITEMS.find(x => x.id === busyItem)?.label || busyItem})` : ""}…`
                      : autoLog.endedAt ? `dernier passage terminé le ${fmtDate(autoLog.endedAt)}`
                      : autoLog.startedAt ? `démarré le ${fmtDate(autoLog.startedAt)}, pas terminé`
                      : "pas encore lancé sur cet appareil"}
                    {Object.keys(itemErrs).length > 0 && <span style={{ color: "#dc2626" }}> · {Object.keys(itemErrs).length} erreur(s)</span>}
                  </div>
                  <button onClick={doPreload} disabled={!picks.size}
                    style={{ ...btnStyle(!picks.size), width: "100%", marginTop: 8 }}>
                    Lancer le téléchargement ({picks.size})
                  </button>
                </div>
              )}
              {preloading && progress && progress.total > 0 && (
                <div style={{ marginTop: 8, height: 6, background: "#e2e8f0", borderRadius: 999, overflow: "hidden" }}>
                  <div style={{ width: `${pct}%`, height: "100%", background: "#0d9488", borderRadius: 999, transition: "width 0.4s cubic-bezier(0.22,1,0.36,1)" }} />
                </div>
              )}
              {/* Réinitialisation du mode hors ligne (la file d'envoi est gardée) */}
              {!preloading && (
                <button onClick={async () => {
                  if (!window.confirm("Effacer tous les téléchargements ?\n\nLe catalogue, les clients, les tarifs et les données de toutes les pages seront supprimés de cet appareil. Sans réseau, l'app n'aura plus rien jusqu'au prochain téléchargement.\n\nLa file d'envoi (commandes, notes, RDV pas encore envoyés) est conservée.")) return;
                  await clearOfflineData();
                  setItemTimes({}); setLastSync(undefined);
                  onToast?.("Téléchargements effacés — mode hors ligne réinitialisé", "success");
                  await refreshStatus();
                }}
                  style={{ marginTop: 10, width: "100%", height: 34, background: "#fef2f2", border: "1.5px solid #fecaca", borderRadius: 8, cursor: "pointer", fontSize: 12.5, fontWeight: 700, color: "#dc2626", fontFamily: "inherit" }}>
                  Effacer tous les téléchargements
                </button>
              )}
              {preloadError && (
                <div style={{ marginTop: 8, padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, fontSize: 11.5, color: "#991b1b", lineHeight: 1.45, wordBreak: "break-word" }}>
                  Échec du préchargement : {preloadError}
                </div>
              )}
            </div>

            {/* File d'envoi */}
            <div style={{ padding: "12px 18px 8px", display: "flex", alignItems: "center", gap: 10 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: "#334155", flex: 1 }}>
                File d'envoi ({queue.length})
              </div>
              {pending > 0 && (
                <button onClick={doSync} disabled={syncing || !usable} style={btnStyle(syncing || !usable, "#0f766e")}>
                  {syncing ? "Synchro…" : "Tout réessayer"}
                </button>
              )}
            </div>

            <div style={{ flex: 1, overflowY: "auto" }}>
              {queue.length === 0 ? (
                <div style={{ padding: "8px 18px 24px", color: "#94a3b8", fontSize: 12.5 }}>
                  Rien en attente — tout est dans Odoo.
                </div>
              ) : [...queue].reverse().map(o => {
                const st = STATUS_UI[o.status] || STATUS_UI.pending;
                return (
                  <div key={o.id} style={{ padding: "10px 18px", borderTop: "1px solid #f1f5f9" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.label}</div>
                        <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>
                          {fmtDate(o.createdAt)}
                          {typeof o.total === "number" && o.total > 0 && ` · ${fmtPrice(o.total)}`}
                          {(o.attempts || 0) > 1 && ` · ${o.attempts} tentatives`}
                          {o.odooName ? ` · ${o.odooName}` : o.odooId ? ` · Odoo #${o.odooId}` : ""}
                        </div>
                      </div>
                      <span style={{ fontSize: 11, fontWeight: 700, color: st.color, background: st.bg, borderRadius: 8, padding: "3px 9px", flexShrink: 0 }}>{st.label}</span>
                      <button onClick={() => removeItem(o)} title={o.status === "synced" ? "Effacer de la liste" : "Supprimer (ne sera pas envoyée)"}
                        style={{ background: "transparent", border: "1px solid #e2e8f0", borderRadius: 8, padding: "4px 8px", cursor: "pointer", color: "#94a3b8", fontSize: 12, flexShrink: 0, fontFamily: "inherit" }}>
                        ✕
                      </button>
                    </div>
                    {/* La cause exacte du refus Odoo — c'est ÇA qu'il faut lire pour corriger */}
                    {o.status === "error" && o.lastError && (
                      <div style={{ marginTop: 8, padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, fontSize: 11.5, color: "#991b1b", lineHeight: 1.45, wordBreak: "break-word", maxHeight: 110, overflowY: "auto" }}>
                        {o.lastError}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function btnStyle(disabled: boolean, bg = "#0f766e"): React.CSSProperties {
  return {
    background: disabled ? "#d1d5db" : bg,
    color: "#fff", border: "none", borderRadius: 8,
    padding: "6px 12px", fontWeight: 700, fontSize: 12,
    cursor: disabled ? "default" : "pointer",
    fontFamily: "'DM Sans', sans-serif", flexShrink: 0,
  };
}
