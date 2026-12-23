"use client";
import { useState, useEffect, useRef } from "react";
import { useExit } from "@/components/motion";
import * as odoo from "@/lib/odoo";
import * as sync from "@/lib/sync";
import SafeHtml from "@/components/SafeHtml";

const C = {
  bg: "#f8fafc", white: "#fff", text: "#0f172a", textSec: "#334155",
  muted: "#94a3b8", border: "#e2e8f0",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa",
  red: "#dc2626", redSoft: "#fef2f2",
  shadowXl: "0 20px 25px rgba(0,0,0,0.10), 0 8px 10px rgba(0,0,0,0.04)",
};

// Notes DC : champ HTML de la fiche client (x_studio_notes_dc_), et non plus le
// chatter. Chaque note est ajoutée EN TÊTE avec sa date et son auteur ; les
// notes précédentes, saisies dans l'app ou dans Odoo, sont conservées.
const escapeHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Mise en forme de la note (retours DC du 14/12/2026) : **gras** et ==surligné==,
// posés par les boutons sous la zone de saisie, convertis en HTML à l'enregistrement.
export function noteToHtml(t: string): string {
  return escapeHtml(t)
    .replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/==([\s\S]+?)==/g, '<mark style="background-color:#fef08a">$1</mark>')
    .replace(/\n/g, "<br/>");
}

interface Props {
  session: odoo.OdooSession;
  client: any;
  onClose: () => void;
  onToast: (msg: string, type?: "success" | "error" | "info") => void;
  autoRecord?: boolean;   // ouvert par le bouton REC : la dictée démarre tout de suite
}

export default function ClientNoteModal({ session, client, onClose: onCloseProp, onToast, autoRecord }: Props) {
  const [closing, onClose] = useExit(onCloseProp);   // fermeture animée
  const [text, setText] = useState("");
  // Fenêtre agrandie (bouton en haut à droite) ; le choix est retenu sur l'appareil.
  const [big, setBig] = useState(() => { try { return localStorage.getItem("flow_note_big") === "1"; } catch { return false; } });
  // Taille libre : on tire un des 4 coins (souris ou doigt). La fenêtre reste centrée,
  // elle grandit donc des deux côtés. Retenue sur l'appareil ; le bouton Agrandir/Réduire l'annule.
  const [size, setSize] = useState<{ w: number; h: number } | null>(() => {
    try { const v = JSON.parse(localStorage.getItem("flow_note_size") || "null"); return v && v.w > 0 && v.h > 0 ? v : null; } catch { return null; }
  });
  const boxRef = useRef<HTMLDivElement | null>(null);
  const resizedRef = useRef(false);   // relâcher le coin hors de la fenêtre ne doit pas la fermer
  const toggleBig = () => {
    const next = size ? false : !big;   // après un redimensionnement manuel : retour à la taille normale
    setSize(null); setBig(next);
    try { localStorage.removeItem("flow_note_size"); localStorage.setItem("flow_note_big", next ? "1" : "0"); } catch { /* */ }
  };
  const startResize = (sx: 1 | -1, sy: 1 | -1) => (e: React.PointerEvent) => {
    const box = boxRef.current; if (!box) return;
    e.preventDefault(); e.stopPropagation();
    const r = box.getBoundingClientRect(), x0 = e.clientX, y0 = e.clientY;
    let last = { w: r.width, h: r.height };
    const move = (ev: PointerEvent) => {
      const w = Math.round(Math.min(window.innerWidth - 16, Math.max(340, r.width + sx * 2 * (ev.clientX - x0))));
      const h = Math.round(Math.min(window.innerHeight - 16, Math.max(320, r.height + sy * 2 * (ev.clientY - y0))));
      last = { w, h }; setSize(last);
    };
    resizedRef.current = true;
    const up = () => {
      setTimeout(() => { resizedRef.current = false; }, 0);
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up);
      try { localStorage.setItem("flow_note_size", JSON.stringify(last)); } catch { /* */ }
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", up);
  };
  // Fenêtre agrandie ou redimensionnée : historique (3/4) et saisie (1/4) se partagent la hauteur,
  // la barre G / Surligner reste toujours visible.
  const tall = big || !!size;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [pastNotes, setPastNotes] = useState("");   // contenu actuel des Notes DC (HTML)
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  // Encadre la sélection (ou insère un modèle à compléter) avec la marque de mise en forme.
  const wrap = (mark: string) => {
    const el = areaRef.current; if (!el) return;
    const a = el.selectionStart ?? text.length, b = el.selectionEnd ?? text.length;
    const sel = text.slice(a, b) || "texte";
    const next = text.slice(0, a) + mark + sel + mark + text.slice(b);
    setText(next);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + mark.length, a + mark.length + sel.length); });
  };
  const [loadingHistory, setLoadingHistory] = useState(true);

  const [recording, setRecording] = useState(false);
  const [speechSupported, setSpeechSupported] = useState(true);
  const recognitionRef = useRef<any>(null);
  const baseTextRef = useRef(""); // texte déjà présent avant le début de la dictée en cours

  useEffect(() => {
    (async () => {
      try {
        const rows = await odoo.searchRead(session, "res.partner", [["id", "=", client.id]], [sync.CLIENT_NOTES_FIELD], 1);
        setPastNotes(String(rows[0]?.[sync.CLIENT_NOTES_FIELD] || "").trim());
      } catch {}
      setLoadingHistory(false);
    })();
  }, [session, client.id]);

  // Dictée vocale :
  //  • app iPad (Capacitor) → plugin natif SpeechRecognition (la Web Speech API
  //    n'existe pas dans la WebView iOS) ;
  //  • navigateur → Web Speech API (Safari, Chrome, Edge).
  // Sans l'un ni l'autre : saisie au clavier (le micro du clavier iPad marche aussi).
  const nativeRef = useRef<any>(null);
  const applyDictation = (spoken: string) => {
    const sep = baseTextRef.current && !baseTextRef.current.endsWith(" ") ? " " : "";
    setText(baseTextRef.current + sep + spoken);
  };
  const startDictation = async () => {
    baseTextRef.current = textRef.current;
    const nat = nativeRef.current;
    try {
      if (nat) {
        const perm = await nat.requestPermissions();
        if (perm?.speechRecognition && perm.speechRecognition !== "granted") { setError("Micro refusé — autorise-le dans Réglages › Commande"); return; }
        setRecording(true);
        await nat.start({ language: "fr-FR", partialResults: true, maxResults: 1, popup: false });
      } else if (recognitionRef.current) {
        recognitionRef.current.start();
        setRecording(true);
      }
    } catch { setRecording(false); }
  };
  const stopDictation = () => {
    try { if (nativeRef.current) void nativeRef.current.stop(); else recognitionRef.current?.stop(); } catch {}
    setRecording(false);
  };
  const textRef = useRef("");
  textRef.current = text;

  useEffect(() => {
    const cap = (window as any).Capacitor;
    const nat = cap?.isNativePlatform?.() ? cap.Plugins?.SpeechRecognition : null;
    const handles: any[] = [];
    let rec: any = null;
    if (nat) {
      nativeRef.current = nat;
      Promise.resolve(nat.addListener("partialResults", (d: any) => { if (d?.matches?.[0]) applyDictation(String(d.matches[0])); })).then(h => handles.push(h)).catch(() => {});
      Promise.resolve(nat.addListener("listeningState", (d: any) => { if (d?.status === "stopped") setRecording(false); })).then(h => handles.push(h)).catch(() => {});
    } else {
      const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SpeechRecognition) { setSpeechSupported(false); return; }
      rec = new SpeechRecognition();
      rec.lang = "fr-FR";
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (e: any) => {
        let spoken = "";
        for (let i = 0; i < e.results.length; i++) spoken += e.results[i][0].transcript;
        applyDictation(spoken);
      };
      rec.onerror = () => setRecording(false);
      rec.onend = () => setRecording(false);
      recognitionRef.current = rec;
    }
    // Bouton REC de la fiche client : enregistrement direct, sans tap supplémentaire.
    if (autoRecord) void startDictation();
    return () => {
      try { if (nat) void nat.stop(); else rec?.stop(); } catch {}
      handles.forEach(h => { try { h?.remove?.(); } catch {} });
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleRecording = () => { if (recording) stopDictation(); else void startDictation(); };

  const handleSave = async () => {
    setError("");
    if (!text.trim()) { setError("Note vide"); return; }
    setSaving(true);
    try {
      if (recording) stopDictation();
      // Ajoutée en tête des Notes DC, avec la DATE seule, en gras et surlignée
      // en jaune (sans nom ni heure — 21/12/2026).
      const now = new Date();
      const stamp = now.toLocaleDateString("fr-FR");
      const html = `<p><strong><mark style="background-color:#fef08a">${stamp}</mark></strong><br/>`
        + `${noteToHtml(text.trim())}</p>`;
      try {
        await sync.prependHtmlField(session, "res.partner", client.id, sync.CLIENT_NOTES_FIELD, html);
        onToast("Note ajoutée aux Notes DC de la fiche client", "success");
        // Fenêtre gardée ouverte : notes relues dans Odoo (regroupement du jour compris).
        odoo.searchRead(session, "res.partner", [["id", "=", client.id]], [sync.CLIENT_NOTES_FIELD], 1)
          .then(rows => setPastNotes(String(rows[0]?.[sync.CLIENT_NOTES_FIELD] || "").trim()))
          .catch(() => setPastNotes(p => sync.mergeDatedNote(p, html)));
      } catch (e: any) {
        if (!odoo.isNetworkError(e)) throw e;   // champ absent, droits… : on l'affiche
        // Hors ligne → mise en file, ajoutée au retour du réseau.
        await sync.queueClientNote(client.id, client.name || "client", html);
        setPastNotes(p => sync.mergeDatedNote(p, html));
        onToast("Note enregistrée hors ligne — sera envoyée au retour du réseau", "info");
      }
      // On reste sur la fenêtre, prête pour une autre note (21/12/2026).
      setText(""); baseTextRef.current = "";
    } catch (e: any) {
      setError(e.message || "Erreur lors de l'enregistrement");
    }
    setSaving(false);
  };

  return (
    <div className={closing ? "ov closing" : "ov"} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 200, display: "flex", alignItems: "center", justifyContent: "center", padding: size ? 8 : 20 }} onClick={() => { if (!resizedRef.current) onClose(); }}>
      <div ref={boxRef} onClick={e => e.stopPropagation()}
        style={{ position: "relative" as const, flexShrink: 0, ...(size
          ? { width: size.w, height: size.h, maxWidth: "calc(100vw - 16px)", maxHeight: "calc(100vh - 16px)" }
          : { width: "100%", maxWidth: big ? 980 : 460, maxHeight: big ? "94vh" : "85vh", height: big ? "94vh" : undefined, transition: "max-width .2s ease" }), display: "flex", flexDirection: "column" as const, background: C.white, borderRadius: 20, boxShadow: C.shadowXl, fontFamily: "'DM Sans', sans-serif", overflow: "hidden" }}>

        <div style={{ padding: "22px 24px 16px", flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
            <div style={{ width: 40, height: 40, borderRadius: 12, background: "#f0fdfa", border: "1.5px solid #ccfbf1", display: "flex", alignItems: "center", justifyContent: "center" }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0d9488" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>
              </svg>
            </div>
            <div>
              <div style={{ fontSize: 16, fontWeight: 800, color: C.text }}>Note client</div>
              <div style={{ fontSize: 12, color: C.muted }}>{client?.name}</div>
            </div>
            <span style={{ flex: 1 }} />
            <button type="button" onClick={toggleBig} title={size ? "Revenir à la taille normale" : big ? "Réduire la fenêtre" : "Agrandir la fenêtre"} aria-label={size ? "Revenir à la taille normale" : big ? "Réduire la fenêtre" : "Agrandir la fenêtre"}
              style={{ width: 34, height: 34, borderRadius: 10, border: `1px solid ${C.border}`, background: C.white, color: C.textSec, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {big || size
                  ? <><path d="M4 14h6v6" /><path d="M20 10h-6V4" /><path d="M14 10l7-7" /><path d="M3 21l7-7" /></>
                  : <><path d="M15 3h6v6" /><path d="M9 21H3v-6" /><path d="M21 3l-7 7" /><path d="M3 21l7-7" /></>}
              </svg>
            </button>
          </div>
        </div>

        <div style={{ flex: 1, padding: "0 24px", ...(tall ? { display: "flex", flexDirection: "column" as const, minHeight: 0, overflow: "hidden", paddingBottom: 6 } : { overflowY: "auto" as const }) }}>
          {/* Historique des notes précédentes */}
          {loadingHistory ? (
            <div style={{ fontSize: 12, color: C.muted, padding: "8px 0" }}>Chargement de l'historique…</div>
          ) : pastNotes ? (
            <div style={{ marginBottom: tall ? 12 : 16, ...(tall ? { flex: "3 1 0", minHeight: 80, display: "flex", flexDirection: "column" as const } : {}) }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 8, flexShrink: 0 }}>Notes DC</div>
              <div style={{ background: C.bg, borderRadius: 10, padding: "10px 12px", ...(tall ? { flex: 1, minHeight: 0 } : { maxHeight: 110 }), overflowY: "auto" as const, fontSize: big ? 13.5 : 12.5, color: C.textSec, lineHeight: 1.5 }}>
                <SafeHtml html={pastNotes} />
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 16, flexShrink: 0 }}>Aucune note précédente pour ce client.</div>
          )}

          {error && (
            <div style={{ background: C.redSoft, color: C.red, borderRadius: 10, padding: "10px 14px", fontSize: 13, marginBottom: 14 }}>{error}</div>
          )}

          <div style={{ position: "relative" as const, ...(tall ? { flex: "1 1 0", minHeight: 90, display: "flex" } : {}) }}>
            <textarea
              ref={areaRef}
              value={text}
              onChange={e => setText(e.target.value)}
              placeholder="Compte rendu de visite, informations utiles sur ce client…"
              rows={3}
              style={{ width: "100%", boxSizing: "border-box" as const, padding: "12px 14px", paddingRight: speechSupported ? 48 : 14, border: `1.5px solid ${recording ? C.teal : C.border}`, borderRadius: 12, fontSize: 14, fontFamily: "inherit", color: C.text, outline: "none", ...(tall ? { height: "100%", resize: "none" as const } : { resize: "vertical" as const }) }}
            />
            {speechSupported && (
              <button type="button" onClick={toggleRecording} title={recording ? "Arrêter la dictée" : "Dicter à la voix"} className={recording ? "rec-pulse" : undefined}
                style={{ position: "absolute" as const, top: 10, right: 10, width: 32, height: 32, borderRadius: "50%", background: recording ? C.red : C.teal, border: "none", color: "#fff", fontSize: 15, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: recording ? "0 0 0 4px rgba(220,38,38,0.15)" : "none", transition: "box-shadow 0.2s" }}>
                {recording ? "⏹" : "🎙️"}
              </button>
            )}
          </div>
          {/* Mise en forme : sélectionner le texte puis Gras / Surligner */}
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, flexShrink: 0 }}>
            <button type="button" onClick={() => wrap("**")} title="Gras : sélectionne le texte puis appuie"
              style={{ height: 30, padding: "0 12px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 900, color: C.text }}>G</button>
            <button type="button" onClick={() => wrap("==")} title="Surligner : sélectionne le texte puis appuie"
              style={{ height: 30, padding: "0 10px", borderRadius: 8, border: `1px solid ${C.border}`, background: C.white, cursor: "pointer", fontFamily: "inherit", fontSize: 12.5, fontWeight: 700, color: C.text }}>
              <span style={{ background: "#fef08a", padding: "0 4px", borderRadius: 3 }}>Surligner</span>
            </button>
            <span style={{ fontSize: 11, color: C.muted }}>Sélectionne un passage puis choisis la mise en forme.</span>
          </div>
          {/(\*\*|==)/.test(text) && (
            <div style={{ marginTop: 8, background: C.bg, borderRadius: 10, padding: "8px 12px", flexShrink: 0, ...(tall ? { maxHeight: 110, overflowY: "auto" as const } : {}), fontSize: 12.5, color: C.textSec, lineHeight: 1.5 }}>
              <div style={{ fontSize: 10.5, fontWeight: 700, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 4 }}>Aperçu</div>
              <SafeHtml html={noteToHtml(text)} />
            </div>
          )}
          {recording && <div className="reveal" style={{ fontSize: 12, color: C.red, fontWeight: 700, marginTop: 6 }}>● REC — parle normalement, relis puis « Enregistrer »</div>}
          {!speechSupported && <div style={{ fontSize: 11, color: C.muted, marginTop: 6 }}>Dictée non disponible sur ce navigateur (utilise Safari, Chrome ou l'app iPad) — saisie au clavier.</div>}
        </div>

        <div style={{ padding: "16px 24px 22px", display: "flex", gap: 10, flexShrink: 0 }}>
          <button type="button" onClick={onClose} style={{ flex: 1, padding: "12px", background: C.bg, color: C.textSec, border: `1px solid ${C.border}`, borderRadius: 12, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            Fermer
          </button>
          <button type="button" onClick={handleSave} disabled={saving} style={{ flex: 1, padding: "12px", background: saving ? C.muted : C.teal, color: "#fff", border: "none", borderRadius: 12, fontSize: 14, fontWeight: 700, cursor: saving ? "default" : "pointer", fontFamily: "inherit" }}>
            {saving ? "Enregistrement…" : "Enregistrer"}
          </button>
        </div>
        {/* Poignées de redimensionnement aux 4 coins */}
        {([[-1, -1, "nwse-resize"], [1, -1, "nesw-resize"], [-1, 1, "nesw-resize"], [1, 1, "nwse-resize"]] as const).map(([sx, sy, cursor]) => (
          <div key={`${sx}${sy}`} onPointerDown={startResize(sx, sy)} title="Tirer pour changer la taille"
            style={{ position: "absolute" as const, width: 22, height: 22, [sx < 0 ? "left" : "right"]: 0, [sy < 0 ? "top" : "bottom"]: 0, cursor, touchAction: "none", zIndex: 2 }}>
            <div style={{ position: "absolute" as const, width: 9, height: 9, [sx < 0 ? "left" : "right"]: 6, [sy < 0 ? "top" : "bottom"]: 6,
              [sx < 0 ? "borderLeft" : "borderRight"]: `2px solid ${C.border}`, [sy < 0 ? "borderTop" : "borderBottom"]: `2px solid ${C.border}`,
              [sy < 0 ? (sx < 0 ? "borderTopLeftRadius" : "borderTopRightRadius") : (sx < 0 ? "borderBottomLeftRadius" : "borderBottomRightRadius")]: 4 }} />
          </div>
        ))}
      </div>
    </div>
  );
}
