"use client";
import { useState, useEffect, useRef } from "react";
import * as odoo from "@/lib/odoo";
import { optionalProductFields } from "@/lib/productFields";
import { runOrQueue } from "@/lib/offlineTasks";
import * as sync from "@/lib/sync";
import * as perimes from "@/lib/perimes";
import { loadJoinableOrders, linkJoinedOrders, type JoinableOrder } from "@/lib/joinOrders";
import { applyPricelist } from "@/lib/pricing";

const C = {
  bg: "#f8fafc", white: "#fff", text: "#0f172a", textSec: "#334155",
  muted: "#94a3b8", border: "#e2e8f0",
  teal: "#0d9488", tealDark: "#0f766e", tealSoft: "#f0fdfa", tealMid: "#ccfbf1",
  orange: "#ea580c", orangeSoft: "#fff7ed",
  green: "#16a34a", greenSoft: "#f0fdf4",
  red: "#dc2626", redSoft: "#fef2f2",
  shadow: "0 1px 3px rgba(0,0,0,0.08), 0 1px 2px rgba(0,0,0,0.05)",
  shadowMd: "0 4px 6px rgba(0,0,0,0.07), 0 2px 4px rgba(0,0,0,0.05)",
};

const fmt = (n: number) =>
  new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(n);

// Prix catalogue barré quand le prix affiché est plus bas (remise client, ex. −17 %).
// Prix barré + remise. Avec `pct` (remise de la ligne de commande d'origine),
// on affiche cette remise telle quelle ; sinon on la déduit de l'écart.
function Struck({ list, price, pct }: { list: number; price: number; pct?: number }) {
  if (!list || list - price < 0.01) return null;
  const p = pct != null && pct > 0 ? pct : (1 - price / list) * 100;
  const txt = Number.isInteger(Math.round(p * 10) / 10) ? String(Math.round(p)) : (Math.round(p * 10) / 10).toFixed(1).replace(".", ",");
  return (
    <span style={{ fontSize: 10.5, color: C.muted, fontWeight: 600, marginLeft: 5 }}>
      <span style={{ textDecoration: "line-through" }}>{fmt(list)}</span>{" "}−{txt} %
    </span>
  );
}

// Lien vers une commande Odoo (ouvre Odoo à côté de l'app). stopPropagation :
// le lien vit parfois dans une ligne elle-même cliquable.
function OdooLink({ session, id, label }: { session: odoo.OdooSession; id?: number; label: string }) {
  if (!label) return null;
  if (!id) return <span>{label}</span>;
  return (
    <a href={perimes.odooRecordUrl(session, "sale.order", id)} target="_blank" rel="noopener noreferrer"
      onClick={e => e.stopPropagation()}
      style={{ color: C.teal, fontWeight: 700, textDecoration: "underline" }}>
      {label} ↗
    </a>
  );
}

type Mode = "return" | "exchange";

// Les deux listes (lots livrés, articles) ne montrent que les PRODUITS DE VENTE :
// référence en 1… ET Type de produit Odoo = « Produit vente » (21/12/2026).
// Type lu sur la fiche article quand il manque (lots) ; hors ligne, catalogue en cache.
const foldTxt = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
const typeLabel = (p: any) => Array.isArray(p?.x_type_de_produit_id) ? String(p.x_type_de_produit_id[1] || "") : "";
async function saleOnly<T>(session: odoo.OdooSession, items: T[], productOf: (x: T) => any): Promise<T[]> {
  const coded = items.filter(x => /^1/.test(String(productOf(x)?.default_code || "").trim()) || productOf(x)?.default_code == null);
  const need = Array.from(new Set(coded.map(x => productOf(x)).filter(p => p?.id && (p.x_type_de_produit_id === undefined || p.default_code == null)).map(p => p.id)));
  const info = new Map<number, any>();
  if (need.length) {
    try {
      const extra = await optionalProductFields(session);
      if (extra.includes("x_type_de_produit_id")) {
        const rows: any[] = await odoo.callMethod(session, "product.product", "search_read", [], {
          domain: [["id", "in", need]], fields: ["id", "default_code", "x_type_de_produit_id"], context: { active_test: false } });
        rows.forEach(r => info.set(r.id, r));
      }
    } catch {
      try { (await sync.getCachedProducts()).forEach((r: any) => { if (need.includes(r.id)) info.set(r.id, r); }); } catch {}
    }
  }
  return coded.filter(x => {
    const p = { ...productOf(x), ...(info.get(productOf(x)?.id) || {}) };
    if (!/^1/.test(String(p.default_code || "").trim())) return false;
    // Type inconnu (champ absent de la base) : la référence en 1… suffit.
    return p.x_type_de_produit_id === undefined || foldTxt(typeLabel(p)) === "produitvente";
  });
}

// Combinaison d'articles (2 au plus de chacun, dans la limite du stock) dont le
// total est le plus proche du budget sans le dépasser ; à égalité, le moins
// d'articles. Sac à dos 0/1 sur les montants (au centime ; pas plus grand
// au-delà de 300 € pour rester rapide), décisions gardées par article.
export function bestFill(pool: { p: any; price: number }[], budget: number, maxEach = 2): { p: any; price: number; qty: number }[] {
  const cents = Math.floor(budget * 100 + 1e-6);
  if (cents <= 0 || !pool.length) return [];
  const unit = Math.max(1, Math.ceil(cents / 30000));
  const cap = Math.floor(cents / unit);
  const items: number[] = [];   // index dans pool, répété jusqu'à maxEach fois
  pool.forEach((x, i) => {
    const stock = x.p?.virtual_available == null ? maxEach : Math.floor(Number(x.p.virtual_available) || 0);
    const n = Math.min(maxEach, stock, Math.floor(budget / x.price + 1e-9));
    for (let k = 0; k < n; k++) items.push(i);
  });
  if (!items.length) return [];
  // Poids arrondi au pas SUPÉRIEUR : la somme réelle ne dépasse jamais le budget.
  const wOf = (idx: number) => Math.ceil(Math.round(pool[idx].price * 100) / unit);
  const INF = 1 << 29;
  const count = new Int32Array(cap + 1).fill(INF); count[0] = 0;
  const words = Math.ceil((cap + 1) / 32);
  const take = new Uint32Array(items.length * words);
  items.forEach((idx, it) => {
    const w = wOf(idx), base = it * words;
    for (let c = cap; c >= w; c--) {
      if (count[c - w] + 1 < count[c]) { count[c] = count[c - w] + 1; take[base + (c >>> 5)] |= 1 << (c & 31); }
    }
  });
  let c = cap; while (c > 0 && count[c] >= INF) c--;
  const out = new Map<number, number>();
  for (let it = items.length - 1; it >= 0 && c > 0; it--) {
    if (take[it * words + (c >>> 5)] & (1 << (c & 31))) {
      const idx = items[it];
      out.set(idx, (out.get(idx) || 0) + 1);
      c -= wOf(idx);
    }
  }
  return Array.from(out.entries()).map(([idx, qty]) => ({ ...pool[idx], qty }));
}

// Lots livrés : trouvés par le lot d'abord, puis par le code, puis par le nom.
const MATCH_RANK: Record<string, number> = { lot: 0, code: 1, name: 2 };
// Tri par code article (référence), numérique ; sans code en dernier.
const byCode = (a: any, b: any) => {
  const x = String(a?.default_code || "").trim(), y = String(b?.default_code || "").trim();
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  return x.localeCompare(y, "fr", { numeric: true });
};

export default function PerimeScreen({ session, client, priceItems, freeTypes, onToast, onDone, onOpenReport }: {
  session: odoo.OdooSession;
  client: any;
  priceItems: any[];
  freeTypes: sync.FreeType[];
  onToast: (m: string, t?: "success" | "error" | "info") => void;
  onDone: () => void;
  onOpenReport: () => void;   // écran Périmés tous clients (+ export Excel)
}) {
  const [mode, setMode] = useState<Mode>("return");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const [returns, setReturns] = useState<perimes.PerimeLine[]>([]);
  const [exchanges, setExchanges] = useState<perimes.ExchangeLine[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [lotLoading, setLotLoading] = useState<number | null>(null);
  const [lotHits, setLotHits] = useState<perimes.LotHit[]>([]);
  // Liste des articles : archivés masqués par défaut (case « Articles archivés »).
  const [showArchived, setShowArchived] = useState(false);
  // "" = rien à dire. Sinon message explicite : lot inconnu, jamais livré ici,
  // ou refus Odoo. Ne JAMAIS avaler l'erreur en silence — sans ça, impossible de
  // distinguer « pas de résultat » de « la requête a planté ».
  const [lotNote, setLotNote] = useState("");
  const [lastResult, setLastResult] = useState<{ orderName: string; pickingName: string | null; stockError: string; kind?: "order" | "refund" | "later" | "completed"; refundError?: string; refundPosted?: boolean; refundNotified?: string } | null>(null);
  // Saisie de la dernière reprise : permet de relancer le seul transfert de rebut
  // s'il a échoué (submitReprise est idempotent, le BC n'est pas recréé).
  const [lastInput, setLastInput] = useState<perimes.RepriseInput | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryTransfer = async () => {
    if (!lastInput) return;
    setRetrying(true);
    try {
      const res = await perimes.submitReprise(session, lastInput);
      setLastResult({ orderName: res.orderName, pickingName: res.pickingName, stockError: res.stockError });
      onToast(res.pickingName ? `Transfert ${res.pickingName} créé` : "Transfert toujours en échec", res.pickingName ? "success" : "error");
    } catch (e: any) {
      onToast(`Relance impossible : ${e?.message || "erreur"}`, "error");
    }
    setRetrying(false);
  };
  const [recent, setRecent] = useState<any[]>([]);
  // Reprises enregistrées « échange plus tard » : en attente d'échange.
  const [pending, setPending] = useState<any[]>([]);
  const loadPending = () => { perimes.pendingExchanges(session, client.id).then(setPending).catch(() => setPending([])); };
  useEffect(() => { loadPending(); }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Commandes à joindre au BC de reprise (même filtre que la saisie de commande :
  // confirmées pas encore livrées, ou devis « Validé DC ») — retours DC du 14/12/2026.
  const [joinable, setJoinable] = useState<JoinableOrder[]>([]);
  const [joinIds, setJoinIds] = useState<number[]>([]);
  const [showJoin, setShowJoin] = useState(false);
  useEffect(() => {
    let alive = true; setJoinable([]); setJoinIds([]);
    loadJoinableOrders(session, client).then(r => { if (alive) setJoinable(r); }).catch(() => {});
    return () => { alive = false; };
  }, [session, client.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // Après création (ou complément) du BC de reprise : lien des deux côtés + notes.
  const joinTo = async (orderId: number) => {
    const joined = joinable.filter(o => joinIds.includes(o.id));
    if (!joined.length) return;
    const { mainName, problems, hasField } = await linkJoinedOrders(session, orderId, joined, client.name, true);
    if (problems.length) onToast(`Commandes jointes : ${problems.join(" ; ")}`, "error");
    else onToast(`${joined.length} commande${joined.length > 1 ? "s" : ""} jointe${joined.length > 1 ? "s" : ""} à ${mainName} : ${joined.map(o => o.name).join(", ")}${hasField ? "" : " (note interne ; champ « Commandes jointes » absent)"}`, "success");
    setJoinIds([]); setShowJoin(false);
  };
  // BC dont on complète l'échange (valeur reprise = −total du BC).
  const [completing, setCompleting] = useState<{ id: number; name: string; value: number } | null>(null);
  // Historique déroulant : fermé par défaut, lignes de tous les BC chargées à l'ouverture.
  const [showHistory, setShowHistory] = useState(false);
  const [historyLines, setHistoryLines] = useState<Record<number, any[]> | null>(null);
  const [openOrder, setOpenOrder] = useState<number | null>(null);
  // Toutes les fiches res.partner du même client (société, adresses, doublons de
  // même code). Résolu une fois à l'ouverture, réutilisé par chaque recherche.
  const [family, setFamily] = useState<number[]>([client.id]);
  useEffect(() => {
    perimes.resolveClientFamily(session, client)
      .then(setFamily).catch(() => setFamily([client.id]));
  }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Préchargement des lots de ce client pour la recherche hors ligne. Best
  // effort : hors ligne, on garde simplement ce qui avait été mis en cache.
  useEffect(() => {
    if (!family.length) return;
    perimes.cacheClientLots(session, client.id, family).catch(() => {});
  }, [client.id, family]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Où est passé mon BC ? » — on liste les reprises déjà créées pour ce client
  // en cherchant la référence PERIM- portée par le bon de commande.
  const loadRecent = () => {
    perimes.recentReprises(session, client.id).then(setRecent).catch(() => setRecent([]));
  };
  useEffect(() => { loadRecent(); setHistoryLines(null); }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Historique des périmés » : bouton à gauche de « Tous les clients », qui
  // ouvre une page à part (retour par « ← Retour ») — 21/12/2026.
  const toggleHistory = async () => {
    const next = !showHistory;
    setShowHistory(next);
    if (!next || historyLines || !recent.length) return;
    try {
      const rows = await odoo.searchRead(session, "sale.order.line",
        [["order_id", "in", recent.map(o => o.id)], ["display_type", "=", false]],
        ["order_id", "name", "product_id", "product_uom_qty", "price_unit", "price_subtotal"], 0, "id");
      const by: Record<number, any[]> = {};
      for (const r of rows) (by[r.order_id[0]] ||= []).push(r);
      setHistoryLines(by);
    } catch { setHistoryLines({}); }
  };
  // Valeur reprise d'un BC = lignes négatives, hors ligne d'ajustement du solde.
  const repriseValue = (lines: any[]) => -lines
    .filter(l => (l.price_subtotal || 0) < 0 && !/^Ajustement reprise/i.test(l.name || ""))
    .reduce((s, l) => s + (l.price_subtotal || 0), 0);

  // Barème : Adhérent réseau (GC Bio : Marcel & Fils, SoBio…) s'il est au barème,
  // sinon Statut client.
  const [reseau, setReseau] = useState("");
  useEffect(() => {
    let cancelled = false;
    perimes.loadAdherentReseau(session, client).then(r => { if (!cancelled) setReseau(r); }).catch(() => {});
    return () => { cancelled = true; };
  }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const resolved = perimes.resolveBareme(client, reseau);
  const bareme = resolved.bareme;
  const statut = resolved.label;
  const sansReprise = bareme.taux === 0 && !completing;
  // Barème connu après coup (réseau lu dans Odoo) : on recalcule les lignes déjà saisies.
  useEffect(() => {
    setReturns(prev => prev.map(r => ({ ...r, unitPrice: perimes.reprisePrice(r.basePrice, bareme, r.source === "facture" ? "facture" : "catalogue") })));
  }, [bareme.taux, bareme.rsf]); // eslint-disable-line react-hooks/exhaustive-deps

  // Type de gratuité « périmés » retrouvé par son libellé — jamais codé en dur,
  // la valeur technique diffère d'une instance à l'autre.
  const perimeType = freeTypes.find(t => /p[ée]rim/i.test(t.label))?.value;

  // Reprise : la liste d'articles (2e liste) est masquée pour l'instant
  // (21/12/2026) — on ne reprend que depuis les lots livrés au client.
  const HIDE_RETURN_LIST = true;
  const shownResults = mode === "return" ? (HIDE_RETURN_LIST ? [] : !showArchived ? results.filter(p => p.active !== false) : results) : results;
  const repName = session.name || "Commercial";
  const locationLabel = perimes.rebutLocationName(repName);

  // Saisie : recherche lancée 300 ms après la dernière lettre ; une réponse
  // d'une saisie plus ancienne est ignorée (sinon elle pouvait écraser la bonne).
  const seqRef = useRef(0);
  const typeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typeSearch = (text: string) => {
    setQ(text);
    if (typeTimer.current) clearTimeout(typeTimer.current);
    if (text.trim().length < 2) { seqRef.current++; setResults([]); setLotHits([]); setLotNote(""); setSearching(false); return; }
    typeTimer.current = setTimeout(() => { void search(text); }, 300);
  };
  const search = async (text: string) => {
    setQ(text);
    const my = ++seqRef.current;
    const stale = () => my !== seqRef.current;
    if (text.trim().length < 2) { setResults([]); setLotHits([]); setLotNote(""); return; }
    setSearching(true);
    // En mode reprise, on cherche en parallèle par n° de lot livré à ce client :
    // le commercial lit le lot sur le pot, pas la référence produit.
    if (mode === "return") {
      setLotNote("");
      perimes.searchDeliveredLots(session, family, text.trim())
        .then(async raw => {
          const hits = await saleOnly(session, raw.filter(h => !perimes.isGermanFreebie(h.product)), h => h.product);
          if (stale()) return;
          setLotHits(hits);
          if (hits.length) return;
          // Aucun lot livré à ce client : ce lot existe-t-il seulement ?
          try {
            // Dire OÙ le lot est parti est bien plus utile que « pas trouvé ».
            const d = await perimes.diagnoseLot(session, text.trim(), client.name, family);
            if (d.sameName.length) {
              const labels = d.sameName.map(x => x.ref ? `${x.name} (${x.ref})` : x.name);
              setLotNote(`Ce lot a bien été livré à ${labels.join(" · ")} — mais c'est une AUTRE fiche que celle sélectionnée. Ouvre-la pour reprendre le produit.`);
            } else if (d.pendingStates.length) {
              setLotNote(`Ce lot figure sur une livraison de ce client encore NON validée (état : ${d.pendingStates.join(", ")}). Il ne pourra être repris qu'une fois la livraison passée à « Fait ».`);
            } else if (d.totalDeliveries > 0) {
              setLotNote(`Ce lot existe et a été livré ${d.totalDeliveries} fois, mais aucune livraison validée ne concerne ${client.name}.`);
            } else {
              const exists = await perimes.lotExistsAnywhere(session, text.trim());
              setLotNote(exists
                ? "Ce lot existe dans Odoo mais n'apparaît sur aucune livraison validée."
                : "Aucun article trouvé dans les BL de ce client");
            }
          } catch { setLotNote("Aucun lot livré à ce client ne correspond."); }
        })
        .catch(async e => {
          if (stale()) return;
          if (!odoo.isNetworkError(e)) {
            setLotHits([]);
            setLotNote(`Recherche par lot refusée par Odoo : ${e?.message || "erreur inconnue"}`);
            return;
          }
          // Hors ligne : lots préchargés pour ce client.
          try {
            const cached = await saleOnly(session, (await perimes.searchCachedLots(client.id, text.trim()))
              .filter(h => !perimes.isGermanFreebie(h.product)), h => h.product);
            setLotHits(cached);
            setLotNote(cached.length
              ? "Hors ligne — lots issus du dernier préchargement de cette fiche."
              : "Hors ligne — aucun lot en cache pour ce client. Ouvre sa fiche une fois connecté pour les précharger.");
          } catch {
            setLotHits([]);
            setLotNote("Recherche par lot indisponible hors ligne.");
          }
        });
    } else { setLotHits([]); setLotNote(""); }
    // Articles : d'abord par CODE (si la saisie contient des chiffres), puis par
    // NOM — chaque groupe trié par code, sans doublon (21/12/2026).
    // Reprise : produits arrêtés (archivés / plus en vente) compris — un périmé
    // peut être un article qui n'est plus au catalogue. Échange : vente seulement.
    const t = text.trim();
    if (mode === "return" && HIDE_RETURN_LIST) { if (!stale()) { setResults([]); setSearching(false); } return; }
    const hasDigit = /\d/.test(t);
    // Échange : articles actifs, vendables, Type de produit = « Produit vente »
    // (quelle que soit la référence) — 21/12/2026. Reprise : produits de vente en 1….
    const venteType = (p: any) => p.x_type_de_produit_id === undefined || foldTxt(typeLabel(p)) === "produitvente";
    const clean = async (rows: any[]) => mode === "exchange"
      ? rows.filter((p: any) => !perimes.isGermanFreebie(p) && p.active !== false && p.sale_ok !== false && venteType(p)).sort(byCode)
      : (await saleOnly(session, rows.filter((p: any) => !perimes.isGermanFreebie(p)), (p: any) => p)).sort(byCode);
    const merge = (byCodeRows: any[], byNameRows: any[]) => {
      const seen = new Set(byCodeRows.map(p => p.id));
      return [...byCodeRows, ...byNameRows.filter(p => !seen.has(p.id))].slice(0, 60);
    };
    try {
      const typeF = (await optionalProductFields(session).catch(() => [] as string[])).includes("x_type_de_produit_id") ? ["x_type_de_produit_id"] : [];
      const read = (cond: any[]): Promise<any[]> => mode === "return"
        ? odoo.callMethod(session, "product.product", "search_read", [], {
            domain: ["&", ["default_code", "=like", "1%"], cond],
            fields: ["id", "name", "default_code", "lst_price", "product_tmpl_id", "active", ...typeF], limit: 120, order: "default_code",
            context: { active_test: false } })
        : odoo.searchRead(session, "product.product",
            ["&", "&", "&", ["active", "=", true], ["sale_ok", "=", true], typeF.length ? ["x_type_de_produit_id.name", "ilike", "produit vente"] : ["id", "!=", 0], cond],
            ["id", "name", "default_code", "lst_price", "product_tmpl_id", "active", "sale_ok", ...typeF], 60, "default_code");
      const [rc, rn] = await Promise.all([hasDigit ? read(["default_code", "ilike", t]) : Promise.resolve([]), read(["name", "ilike", t])]);
      const res = merge(await clean(rc), await clean(rn));
      if (!stale()) setResults(res);
    } catch {
      try {
        const all = (await sync.searchCachedProducts(t, 120)) as any[];
        const code = hasDigit ? all.filter(p => String(p.default_code || "").toLowerCase().includes(t.toLowerCase())) : [];
        const res = merge(await clean(code), await clean(all));
        if (!stale()) setResults(res);
      } catch { if (!stale()) setResults([]); }
    }
    if (stale()) return;
    setSearching(false);
  };

  // Le lot saisi déclenche la recherche du prix réellement payé par le client.
  // Tant qu'aucun lot n'est renseigné, on affiche le prix catalogue en le
  // signalant comme estimé — jamais présenté comme un prix facturé.
  const lookupLot = async (index: number) => {
    const line = returns[index];
    if (!line || !line.lot) return;
    setLotLoading(line.product.id);
    try {
      const hit = await perimes.findPaidPriceByLot(session, family, line.product.id, line.lot);
      setReturns(prev => prev.map((x, j) => {
        if (j !== index) return x;
        if (!hit) return { ...x, source: "catalogue" as const, unitPrice: perimes.reprisePrice(x.basePrice, bareme, "catalogue") };
        return {
          ...x,
          basePrice: hit.netUnit,
          unitPrice: perimes.reprisePrice(hit.netUnit, bareme, "facture"),
          source: "facture" as const,
          invoiceDate: hit.date,
          orderName: hit.orderName,
          orderId: hit.orderId,
          lotId: hit.lotId,
          paidGross: hit.gross,
          paidDiscount: hit.discount,
          suspicious: perimes.isPaidPriceSuspicious(hit.netUnit, x.product.lst_price || 0),
        };
      }));
      if (!hit) onToast("Ce lot n'a pas été livré à ce client — prix catalogue appliqué", "info");
    } catch {
      onToast("Recherche du prix indisponible (hors ligne) — prix catalogue conservé", "info");
    }
    setLotLoading(null);
  };

  // Ajout depuis un résultat lot : produit, lot et prix payé déjà connus.
  const addFromLot = (h: perimes.LotHit) => {
    const known = h.netUnit != null;
    const base = known ? h.netUnit! : (h.product.lst_price || 0);
    setReturns(prev => [{
      product: h.product, qty: 1, lot: h.lot, lotId: h.lotId,
      deliveredQty: h.deliveredQty,
      basePrice: base,
      unitPrice: perimes.reprisePrice(base, bareme, known ? "facture" : "catalogue"),
      source: known ? "facture" as const : "catalogue" as const,
      invoiceDate: known ? h.date : undefined,
      orderName: known ? h.orderName : undefined,
      orderId: known ? h.orderId : undefined,
      paidGross: known ? h.paidGross : undefined,
      paidDiscount: known ? h.paidDiscount : undefined,
      suspicious: known && perimes.isPaidPriceSuspicious(base, h.product.lst_price || 0),
    }, ...prev]);
    setQ(""); setResults([]); setLotHits([]); setLotNote("");
  };

  const addProduct = (p: any, as: Mode = mode) => {
    const price = p.lst_price || 0;
    if (as === "return") {
      setReturns(prev => prev.some(l => l.product.id === p.id)
        ? prev.map(l => l.product.id === p.id ? { ...l, qty: l.qty + 1 } : l)
        : [{ product: p, qty: 1, basePrice: price,
            unitPrice: perimes.reprisePrice(price, bareme, "catalogue"), source: "catalogue" as const, lot: "" }, ...prev]);
    } else {
      // Prix au TARIF DU CLIENT, pas au catalogue : c'est celui qu'Odoo
      // facturera. Sans ça, le budget affiché diverge du BC réel (ex. tarif
      // Ambassadeur −17 % : 13,24 € annoncés, 10,99 € facturés).
      const clientPrice = Math.round(
        applyPricelist(price, p.id, p.product_tmpl_id?.[0] || 0, priceItems as any, 1) * 100) / 100;
      setExchanges(prev => prev.some(l => l.product.id === p.id)
        ? prev.map(l => l.product.id === p.id ? { ...l, qty: l.qty + 1 } : l)
        : [{ product: p, qty: 1, unitPrice: clientPrice }, ...prev]);
    }
    setQ(""); setResults([]); setLotHits([]); setLotNote("");
  };

  const returnsTotal = completing ? completing.value : perimes.returnsValue(returns);
  const exchangesTotal = perimes.exchangesValue(exchanges);
  // BC toujours à 0 € : l'écart devient une remise supplémentaire sur les lignes
  // du côté le plus élevé (perimes.balancedLines). > 0 : remise sur la reprise ;
  // < 0 : remise sur l'échange. Les prix des articles restent les vrais prix.
  const adjustment = completing
    ? Math.round((completing.value - exchanges.reduce((s, l) => s + Math.round(l.qty * Math.round(l.unitPrice * 100) / 100 * 100) / 100, 0)) * 100) / 100
    : perimes.balanceAdjustment(returns, exchanges);

  // Reliquat de reprise (reprise > échange) : produits de vente en stock dont le
  // prix client tient dans le reliquat, le plus proche en premier (ex. il reste
  // 6 € → stick lèvres à 5,66 €). Un tap l'ajoute à l'échange.
  const [fillers, setFillers] = useState<any[]>([]);
  // Tous les candidats (pas seulement les 8 affichés) : base de la « Proposition IA ».
  const [fillerPool, setFillerPool] = useState<{ p: any; price: number }[]>([]);
  const remaining = adjustment > 0 ? adjustment : 0;
  // Écart reprise / échange : 2 € au plus, sinon pas de BC (21/12/2026).
  const MAX_GAP = 2;
  const gap = Math.round(Math.abs(adjustment) * 100) / 100;
  const gapTooBig = exchanges.length > 0 && gap > MAX_GAP + 0.005;
  useEffect(() => {
    if (remaining < 1) { setFillers([]); setFillerPool([]); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      let rows: any[] = [];
      try {
        // Mêmes règles que la recherche de l'onglet Échange : actif, vendable,
        // Type de produit « Produit vente » ; en stock, référence en 1….
        const typeF = (await optionalProductFields(session).catch(() => [] as string[])).includes("x_type_de_produit_id");
        rows = await odoo.searchRead(session, "product.product",
          [["sale_ok", "=", true], ["active", "=", true], ["virtual_available", ">", 0], ["default_code", "=like", "1%"],
           ["lst_price", ">", 0], ["lst_price", "<=", remaining * 1.6], ...(typeF ? [["x_type_de_produit_id.name", "ilike", "produit vente"]] : [])],
          ["id", "name", "default_code", "barcode", "lst_price", "product_tmpl_id", "virtual_available", ...(typeF ? ["x_type_de_produit_id"] : [])], 400, "lst_price desc");
      } catch {
        try { rows = (await sync.getCachedProducts()).filter((p: any) => /^1/.test(String(p.default_code || "")) && (p.lst_price || 0) > 0 && (p.virtual_available || 0) > 0); }
        catch { rows = []; }
      }
      const priced = rows.map(p => ({ p, price: Math.round(applyPricelist(p.lst_price || 0, p.id, p.product_tmpl_id?.[0] || 0, priceItems as any, 1) * 100) / 100 }))
        .filter(x => x.price > 0 && x.price <= remaining + 0.005 && !exchanges.some(e => e.product.id === x.p.id)
          && (x.p.x_type_de_produit_id === undefined || foldTxt(typeLabel(x.p)) === "produitvente"))
        .sort((a, b) => b.price - a.price);
      if (!cancelled) { setFillerPool(priced); setFillers(priced.slice(0, 8)); }
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [remaining, session]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Proposition IA » : ajoute d'un coup la combinaison d'articles (2 au plus de
  // chaque) dont le total s'approche le plus du reliquat SANS le dépasser — à
  // égalité, le moins d'articles possible. Sac à dos sur les centimes.
  const proposeAI = () => {
    const pick = bestFill(fillerPool, remaining);
    if (!pick.length) { onToast("Aucune combinaison d'articles ne tient dans le reliquat", "info"); return; }
    setMode("exchange");
    setExchanges(prev => {
      let next = [...prev];
      for (const { p, price, qty } of pick) {
        next = next.some(l => l.product.id === p.id)
          ? next.map(l => l.product.id === p.id ? { ...l, qty: l.qty + qty } : l)
          : [{ product: p, qty, unitPrice: price }, ...next];
      }
      return next;
    });
    const used = pick.reduce((s, x) => s + x.price * x.qty, 0);
    onToast(`Proposition IA : ${pick.reduce((s, x) => s + x.qty, 0)} article(s) ajouté(s) — reste ${fmt(Math.max(0, Math.round((remaining - used) * 100) / 100))}`, "success");
  };

  // Complète l'échange d'une reprise enregistrée plus tôt (« échanger plus tard »).
  const completeExchange = async () => {
    if (!completing || !exchanges.length) return;
    if (gapTooBig) { onToast(`Écart de ${fmt(gap)} entre reprise et échange : 2 € maximum — ajuste l'échange`, "error"); return; }
    setSubmitting(true);
    try {
      const r = await runOrQueue(session, "perime.completeExchange", `Échange périmés — ${completing.name}`, [completing.id, exchanges, perimeType]);
      setLastResult({ orderName: completing.name, pickingName: null, stockError: "", kind: "completed" });
      onToast(r.queued ? `Hors ligne : échange du BC ${completing.name} enregistré, envoi au retour du réseau` : `Échange ajouté au BC ${completing.name}`, r.queued ? "info" : "success");
      if (!r.queued) await joinTo(completing.id);
      setExchanges([]); setCompleting(null); setMode("return");
      loadPending(); loadRecent();
    } catch (e: any) {
      onToast(odoo.isNetworkError(e) ? "Hors ligne : échange impossible pour l'instant" : `Refus Odoo : ${e?.message || "erreur inconnue"}`, "error");
    }
    setSubmitting(false);
  };

  const validate = async (how: "exchange" | "later" | "refund" = "exchange") => {
    if (sansReprise) { onToast("Statut sans droit à reprise", "error"); return; }
    if (!returns.length) { onToast("Aucun produit périmé saisi", "error"); return; }
    if (how === "exchange" && (!exchanges.length || gapTooBig)) {
      onToast(`Écart de ${fmt(gap)} entre reprise et échange : 2 € maximum — ajuste l'échange (ou « Échanger plus tard » / « Avoir »)`, "error"); return;
    }
    if (how !== "exchange" && exchanges.length
      && !window.confirm(`Les ${exchanges.length} produit(s) d'échange saisis ne seront pas repris ${how === "refund" ? "(avoir à la place de l'échange)" : "(échange à faire plus tard)"}. Continuer ?`)) return;
    if (how === "refund" && !window.confirm(`Créer un avoir de ${fmt(returnsTotal)} HT pour ${client.name} ?\n\n${returnsTotal < perimes.REFUND_AUTO_LIMIT
      ? `Moins de ${perimes.REFUND_AUTO_LIMIT} € : il sera validé automatiquement dans Odoo.`
      : `${perimes.REFUND_AUTO_LIMIT} € ou plus : il restera en brouillon et un e-mail de demande de validation sera envoyé à Sissi.`}`)) return;
    setSubmitting(true);
    const localRef = perimes.newLocalRef();
    // Hors du try : le bloc catch doit pouvoir mettre CETTE saisie en file.
    const input: perimes.RepriseInput = {
      clientId: client.id, clientName: client.name, clientRef: client.ref,
      pricelistId: client.property_product_pricelist?.[0] || false,
      repName, localRef, returns, exchanges: how === "exchange" ? exchanges : [], freeType: perimeType,
      mode: how,
    };
    try {
      const service = await perimes.findRepriseService(session);
      if (!service) {
        onToast("Article de service « Reprise périmés » introuvable — Odoo créera un second mouvement de stock à la confirmation du BC", "info");
      }

      // Chemin UNIQUE, partagé avec le rejeu de la file hors ligne.
      const res = await perimes.submitReprise(session, input);

      setLastResult({ orderName: res.orderName, pickingName: res.pickingName, stockError: res.stockError,
        kind: how === "refund" ? "refund" : how === "later" ? "later" : "order", refundError: res.refundError, refundPosted: res.refundPosted, refundNotified: res.refundNotified });
      setLastInput(input);
      setReturns([]); setExchanges([]);
      const doc = how === "refund" ? `Avoir ${res.orderName} ${res.refundPosted ? "(validé)" : res.refundNotified ? "(brouillon, envoyé à Sissi pour validation)" : "(brouillon)"}` : `BC ${res.orderName}`;
      onToast(res.pickingName ? `${doc} + transfert ${res.pickingName}` : `${doc} — transfert rebut en échec`,
        res.pickingName && !res.refundError ? "success" : "info");
      // Avoir : pas de BC, rien à joindre.
      if (how !== "refund") await joinTo(res.orderId);
      loadRecent(); loadPending();
    } catch (e: any) {
      // Erreur RÉSEAU → mise en file, rejouée au retour du réseau.
      // Erreur MÉTIER → surtout PAS de mise en file : Odoo a refusé, la rejouer
      // échouerait en boucle. La saisie reste à l'écran pour être corrigée.
      if (odoo.isNetworkError(e)) {
        try {
          await perimes.queueReprise(input);
          setReturns([]); setExchanges([]);
          setLastResult({ orderName: "en attente d'envoi", pickingName: null,
            stockError: "Hors ligne — la reprise partira automatiquement au retour du réseau." });
          onToast(joinIds.length ? "Hors ligne — reprise enregistrée (envoi auto), mais commandes NON jointes : à joindre dans Odoo" : "Hors ligne — reprise enregistrée, envoi automatique au retour du réseau", "info");
        } catch {
          onToast("Hors ligne et mise en file impossible — ne quitte pas cet écran", "error");
        }
      } else {
        onToast(`Refus Odoo : ${e?.message || "erreur inconnue"}`, "error");
      }
    }
    setSubmitting(false);
  };

  const lines = mode === "return" ? returns : exchanges;

  // Page « Historique des périmés » de ce client.
  if (showHistory) return (
    <div style={{ flex: 1, overflowY: "auto" as const, padding: "24px 20px" }}>
      <div style={{ maxWidth: 640, margin: "0 auto" }}>
        <div style={{ fontSize: 13, color: C.muted, marginBottom: 4 }}>{client.name}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
          <button onClick={() => setShowHistory(false)}
            style={{ height: 36, padding: "0 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: C.white, color: C.textSec, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
            ← Retour
          </button>
          <div style={{ flex: 1, fontSize: 22, fontWeight: 800, color: C.text }}>Historique des périmés ({recent.length})</div>
        </div>
        {historyLines && (
          <div style={{ fontSize: 13, fontWeight: 700, color: C.textSec, marginBottom: 10 }}>
            Repris au total : <span style={{ color: C.orange }}>{fmt(recent.reduce((s, o) => s + repriseValue(historyLines[o.id] || []), 0))}</span>
          </div>
        )}
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 4, marginTop: 6 }}>
                {!historyLines && <div style={{ fontSize: 12, color: C.muted, padding: "6px 2px" }}>Chargement…</div>}
                {recent.map(o => {
                  const ls = historyLines?.[o.id] || [];
                  const open = openOrder === o.id;
                  return (
                    <div key={o.id} style={{ background: C.white, border: `1px solid ${C.border}`, borderRadius: 9 }}>
                      <button onClick={() => setOpenOrder(open ? null : o.id)}
                        style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", minHeight: 40, padding: "8px 11px", background: "none", border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, textAlign: "left" as const }}>
                        <OdooLink session={session} id={o.id} label={o.name} />
                        <span style={{ color: C.muted, fontSize: 11 }}>{String(o.date_order || "").slice(0, 10)}</span>
                        <span style={{ color: C.muted, fontSize: 11 }}>· {o.state === "draft" ? "Devis" : o.state === "sale" ? "Confirmé" : o.state}</span>
                        <span style={{ marginLeft: "auto", fontWeight: 700, color: C.orange }}>
                          {historyLines ? `repris ${fmt(repriseValue(ls))}` : fmt(o.amount_total || 0)}
                        </span>
                        <span style={{ color: C.muted }}>{open ? "▴" : "▾"}</span>
                      </button>
                      {open && (
                        <div style={{ padding: "0 11px 9px", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                          {ls.length === 0 && <div style={{ fontSize: 11, color: C.muted }}>{historyLines ? "Aucune ligne." : "Chargement…"}</div>}
                          {ls.map(l => (
                            <div key={l.id} style={{ display: "flex", gap: 8, fontSize: 11, color: C.textSec }}>
                              <span style={{ flex: 1, minWidth: 0 }}>{l.name}</span>
                              <span style={{ color: C.muted }}>× {Math.abs(l.product_uom_qty)}</span>
                              <span style={{ fontWeight: 700, color: (l.price_subtotal || 0) < 0 ? C.orange : C.tealDark, minWidth: 70, textAlign: "right" as const }}>{fmt(l.price_subtotal || 0)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
      </div>
    </div>
  );

  return (
    <div style={{ flex: 1, overflowY: "auto" as const, padding: "24px 20px" }}>
      <div style={{ maxWidth: 640, margin: "0 auto" }}>

        <div style={{ fontSize: 13, color: C.muted, marginBottom: 4 }}>{client.name}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 2 }}>
          <div style={{ flex: 1, fontSize: 22, fontWeight: 800, color: C.text }}>Retour périmés</div>
          {recent.length > 0 && (
            <button onClick={toggleHistory} title="Reprises déjà faites pour ce client"
              style={{ height: 36, padding: "0 12px", borderRadius: 10, border: `1.5px solid ${C.tealMid}`, background: C.white, color: C.tealDark, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
              Historique des périmés ({recent.length})
            </button>
          )}
          <button onClick={onOpenReport} title="Toutes les reprises, tous clients — export Excel"
            style={{ height: 36, padding: "0 12px", borderRadius: 10, border: `1.5px solid ${C.tealMid}`, background: C.white, color: C.tealDark, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
            Tous les clients ↗
          </button>
        </div>
        <div style={{ fontSize: 12, color: C.muted, marginBottom: 12 }}>
          Rebut : <strong style={{ color: C.textSec }}>{locationLabel}</strong>
          {statut && <> · {resolved.source === "reseau" ? "Réseau" : "Statut"} : <strong style={{ color: C.textSec }}>{statut}</strong> — reprise {Math.round(bareme.taux * 100)} %</>}
        </div>

        {/* Taux à 0 : soit Partenaire, soit un statut absent du barème. Dans les
            deux cas il faut le dire, pas afficher un budget de 0,00 €. */}
        {sansReprise && (
          <div style={{ background: C.redSoft, border: `1px solid ${C.red}44`, borderRadius: 12, padding: "11px 13px", marginBottom: 14, fontSize: 12.5, color: C.red, lineHeight: 1.5 }}>
            {statut
              ? <>Le statut <strong>{statut}</strong> ne donne pas droit à la reprise de périmés.</>
              : <>Ni Adhérent réseau ni Statut client au barème dans Odoo — impossible de déterminer le taux de reprise.</>}
          </div>
        )}

        {/* Reprises enregistrées sans échange : à compléter */}
        {pending.length > 0 && !completing && (
          <div style={{ background: C.orangeSoft, border: `1px solid ${C.orange}44`, borderRadius: 12, padding: "10px 12px", marginBottom: 14 }}>
            <div style={{ fontSize: 12.5, fontWeight: 800, color: C.orange, marginBottom: 6 }}>Échanges à faire ({pending.length})</div>
            {pending.map(o => (
              <div key={o.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 12.5, color: C.textSec }}>
                <OdooLink session={session} id={o.id} label={o.name} />
                <span style={{ color: C.muted, fontSize: 11 }}>{String(o.date_order || "").slice(0, 10)}</span>
                <span style={{ fontWeight: 700 }}>· reprise {fmt(-(o.amount_total || 0))}</span>
                <button onClick={() => { setCompleting({ id: o.id, name: o.name, value: -(o.amount_total || 0) }); setMode("exchange"); setReturns([]); setExchanges([]); setQ(""); setResults([]); setLotHits([]); setLotNote(""); }}
                  style={{ marginLeft: "auto", height: 32, padding: "0 12px", borderRadius: 9, border: "none", background: C.orange, color: "#fff", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                  Faire l&apos;échange
                </button>
              </div>
            ))}
          </div>
        )}
        {completing && (
          <div style={{ background: C.tealSoft, border: `1px solid ${C.teal}44`, borderRadius: 12, padding: "10px 12px", marginBottom: 14, display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ flex: 1, fontSize: 12.5, color: C.textSec, lineHeight: 1.45 }}>
              Échange de la reprise <strong>{completing.name}</strong> — {fmt(completing.value)} à échanger. Ajoute les produits ci-dessous.
            </div>
          </div>
        )}

        {/* Bascule reprise / échange */}
        <div style={{ display: "flex", gap: 6, marginBottom: 14, background: C.bg, borderRadius: 12, padding: 4 }}>
          {(([["return", `Périmés repris (${returns.length})`], ["exchange", `Échange (${exchanges.length})`]] as [Mode, string][]).filter(([id]) => !completing || id === "exchange")).map(([id, label]) => (
            <button key={id} onClick={() => { setMode(id); setQ(""); setResults([]); setLotHits([]); setLotNote(""); }}
              style={{ flex: 1, padding: "9px 0", borderRadius: 9, border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
                background: mode === id ? C.white : "transparent", color: mode === id ? C.tealDark : C.muted, boxShadow: mode === id ? C.shadow : "none" }}>
              {label}
            </button>
          ))}
        </div>

        {/* Recherche produit : lot, puis code (si chiffres), puis nom */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
          <span style={{ fontSize: 12.5, fontWeight: 700, color: C.textSec, whiteSpace: "nowrap" as const }}>Recherche par lot/code/nom :</span>
          <input value={q} onChange={e => typeSearch(e.target.value)}
            placeholder={mode === "return" ? "N° de lot, nom ou référence produit…" : "Produit d'échange…"}
            style={{ flex: 1, minWidth: 0, boxSizing: "border-box" as const, padding: "12px 14px", border: `1.5px solid ${C.border}`, borderRadius: 12, fontSize: 15, fontFamily: "inherit", background: C.white, color: C.text, outline: "none" }} />
        </div>

        {searching && <div style={{ fontSize: 12, color: C.muted, padding: "4px 2px" }}>Recherche…</div>}

        {/* Résultat de la dernière création — reste affiché, contrairement au toast. */}
        {lastResult && (
          <div style={{ background: C.greenSoft, border: `1px solid ${C.green}55`, borderRadius: 12, padding: "12px 14px", marginBottom: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: C.green, marginBottom: 4 }}>
              {lastResult.kind === "refund" ? (lastResult.refundPosted ? `Avoir ${lastResult.orderName} créé et validé` : `Avoir ${lastResult.orderName} créé en brouillon`)
                : lastResult.kind === "completed" ? `Échange ajouté au BC ${lastResult.orderName}`
                : `BC ${lastResult.orderName} créé`}
            </div>
            <div style={{ fontSize: 11.5, color: C.textSec, lineHeight: 1.55 }}>
              {lastResult.kind === "refund"
                ? (lastResult.refundPosted
                  ? <>Avoir client <strong>validé</strong> sur {client.name} (moins de {perimes.REFUND_AUTO_LIMIT} € HT) — Facturation → Avoirs, référence <strong>{lastResult.orderName}</strong>.</>
                  : <>Avoir client <strong>en brouillon</strong> sur {client.name} ({perimes.REFUND_AUTO_LIMIT} € HT ou plus){lastResult.refundNotified ? <> — <strong>e-mail envoyé à {lastResult.refundNotified}</strong> pour validation</> : null}. Référence <strong>{lastResult.orderName}</strong> (Facturation → Avoirs).</>)
                : lastResult.kind === "later"
                ? <>Reprise enregistrée, <strong>échange à faire</strong> : retrouve-la en haut de cet écran (« Échanges à faire ») pour ajouter les produits d&apos;échange.</>
                : <>C&apos;est un <strong>devis</strong> sur {client.name}. Dans Odoo : Ventes → Devis, ou cherche la référence <strong>{lastResult.orderName}</strong>.</>}
            </div>
            {lastResult.refundError && (
              <div style={{ fontSize: 11.5, color: C.orange, marginTop: 4, lineHeight: 1.5 }}>
                Avoir : {lastResult.refundError}
              </div>
            )}
            {lastResult.kind === "completed" ? null : lastResult.pickingName ? (
              <>
                <div style={{ fontSize: 11.5, color: C.textSec, marginTop: 5 }}>
                  Transfert de rebut <strong>{lastResult.pickingName}</strong> → {locationLabel}
                  {!lastResult.stockError && " — validé"}
                </div>
                {lastResult.stockError && (/lot|s[ée]rie/i.test(lastResult.stockError)
                  // N° de lot facultatif : le transfert attend simplement sa validation dans Odoo.
                  ? <div style={{ fontSize: 11.5, color: C.muted, marginTop: 4, lineHeight: 1.5 }}>
                      Transfert à valider dans Odoo (n° de lot non renseigné) — rien à faire de ton côté.
                    </div>
                  : <div style={{ fontSize: 11.5, color: C.orange, marginTop: 4, lineHeight: 1.5 }}>
                      À terminer dans Odoo : {lastResult.stockError}
                    </div>)}
              </>
            ) : (
              <>
                <div style={{ fontSize: 11.5, color: C.red, marginTop: 5, lineHeight: 1.5 }}>
                  Transfert de rebut NON créé. Erreur Odoo : {lastResult.stockError || "non renseignée"}
                </div>
                {lastInput && (
                  <button onClick={retryTransfer} disabled={retrying}
                    style={{ marginTop: 8, height: 36, padding: "0 14px", borderRadius: 10, border: "none", background: C.red, color: "#fff", fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                    {retrying ? "Relance…" : "Relancer le transfert"}
                  </button>
                )}
              </>
            )}
            <button onClick={() => setLastResult(null)}
              style={{ marginTop: 8, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", fontSize: 11, fontWeight: 700, color: C.muted }}>
              Masquer
            </button>
          </div>
        )}

        {lotNote && (
          <div style={{ background: C.orangeSoft, border: `1px solid ${C.orange}44`, borderRadius: 10, padding: "9px 12px", marginBottom: 10, fontSize: 12, color: C.orange, lineHeight: 1.45 }}>
            {lotNote}
          </div>
        )}

        {!searching && q.trim().length >= 2 && shownResults.length === 0 && lotHits.length === 0 && !lotNote && (
          <div style={{ fontSize: 12, color: C.muted, padding: "6px 2px", marginBottom: 8 }}>
            Aucun produit ne correspond à « {q.trim()} ».
          </div>
        )}

        {lotHits.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 10, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.06em", marginBottom: 5 }}>
              Lots livrés à ce client
            </div>
            <div style={{ display: "flex", flexDirection: "column" as const, gap: 5, maxHeight: 200, overflowY: "auto" as const }}>
              {[...lotHits].sort((a, b) => MATCH_RANK[a.match || "lot"] - MATCH_RANK[b.match || "lot"] || byCode(a.product, b.product) || a.lot.localeCompare(b.lot)).map(h => (
                <button key={`${h.product.id}-${h.lot}`} onClick={() => addFromLot(h)}
                  style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: C.greenSoft, border: `1px solid ${C.green}44`, borderRadius: 10, cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>
                      {h.product.default_code && <span style={{ fontFamily: "monospace", color: C.muted, fontWeight: 600, marginRight: 6 }}>{h.product.default_code}</span>}
                      {h.product.name}
                    </div>
                    <div style={{ fontSize: 10.5, color: C.muted }}>
                      Lot <strong style={{ color: C.textSec }}>{h.lot}</strong> · livré le {h.date}
                      {h.orderName && <> · <OdooLink session={session} id={h.orderId} label={h.orderName} /></>}
                      {" · "}
                      <strong style={{ color: h.deliveredQty > 0 ? C.green : C.red }}>
                        {h.deliveredQty > 0 ? `${h.deliveredQty} reprenable${h.deliveredQty > 1 ? "s" : ""}` : "déjà tout repris"}
                      </strong>
                    </div>
                  </div>
                  <div style={{ textAlign: "right" as const, flexShrink: 0 }}>
                    {h.netUnit != null ? (
                      <>
                        <div style={{ fontSize: 13, fontWeight: 800, color: C.green }}>{fmt(h.netUnit)}</div>
                        <div style={{ fontSize: 9.5, color: C.muted }}>payé<Struck list={h.paidGross ?? (h.product.lst_price || 0)} price={h.netUnit} pct={h.paidGross != null ? h.paidDiscount : undefined} /></div>
                      </>
                    ) : (
                      <div style={{ fontSize: 10.5, color: C.orange, fontWeight: 700 }}>prix inconnu</div>
                    )}
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Filtre « Articles archivés » (non coché par défaut) — reprise seulement :
             l'échange ne propose que des articles en vente. */}
        {(mode === "return" && results.length > 0 && !HIDE_RETURN_LIST) || shownResults.length > 0 ? (
          <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 2px 8px" }}>
            {mode === "return" && results.length > 0 && !HIDE_RETURN_LIST && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 600, color: C.textSec, cursor: "pointer" }}>
                <input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} style={{ width: 16, height: 16, accentColor: C.teal, cursor: "pointer" }} />
                Chercher dans les articles archivés également
              </label>
            )}
            <span style={{ flex: 1 }} />
            <span style={{ fontSize: 12, fontWeight: 700, color: C.muted, whiteSpace: "nowrap" as const }}>{shownResults.length} article(s)</span>
          </div>
        ) : null}
        {shownResults.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 5, marginBottom: 14, maxHeight: 220, overflowY: "auto" as const }}>
            {shownResults.map(p => (
              <button key={p.id} onClick={() => addProduct(p)}
                style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", background: C.white, border: `1px solid ${C.border}`, borderRadius: 10, cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{p.name}</div>
                  <div style={{ fontSize: 10.5, color: C.muted, fontFamily: "monospace" }}>{p.default_code}</div>
                </div>
                <span style={{ fontSize: 13, fontWeight: 700, color: C.tealDark }}>{fmt(p.lst_price || 0)}</span>
              </button>
            ))}
          </div>
        )}

        {/* Lignes saisies */}
        {lines.length === 0 ? (
          <div style={{ textAlign: "center" as const, color: C.muted, padding: "28px 12px", fontSize: 13 }}>
            {mode === "return" ? "Aucun produit périmé saisi" : "Aucun produit d'échange"}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 8, marginBottom: 16 }}>
            {lines.map((l, i) => (
              <div key={l.product.id} style={{ background: mode === "return" ? C.orangeSoft : C.greenSoft, border: `1px solid ${mode === "return" ? C.orange : C.green}33`, borderRadius: 12, padding: "10px 12px" }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginBottom: 8 }}>
                  <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: C.text }}>
                    {l.product.name}
                    {l.product.default_code && <div style={{ fontSize: 10.5, fontFamily: "monospace", color: C.muted, fontWeight: 600 }}>Réf. {l.product.default_code}</div>}
                    {mode === "exchange" && (
                      <div style={{ fontSize: 10.5, fontWeight: 600, color: C.muted }}>
                        Prix client {fmt(l.unitPrice)}<Struck list={l.product.lst_price || 0} price={l.unitPrice} />
                      </div>
                    )}
                  </div>
                  <button onClick={() => mode === "return"
                    ? setReturns(p => p.filter((_, j) => j !== i))
                    : setExchanges(p => p.filter((_, j) => j !== i))}
                    style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15, lineHeight: 1 }}>✕</button>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" as const }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                    <button onClick={() => mode === "return"
                      ? setReturns(p => p.map((x, j) => j === i ? { ...x, qty: Math.max(1, x.qty - 1) } : x))
                      : setExchanges(p => p.map((x, j) => j === i ? { ...x, qty: Math.max(1, x.qty - 1) } : x))}
                      style={{ width: 34, height: 34, borderRadius: 8, background: C.white, border: `1px solid ${C.border}`, cursor: "pointer", fontSize: 16, fontWeight: 700, color: C.red }}>−</button>
                    <span style={{ minWidth: 30, textAlign: "center" as const, fontSize: 14, fontWeight: 800, color: C.text }}>{l.qty}</span>
                    <button onClick={() => mode === "return"
                      ? setReturns(p => p.map((x, j) => {
                          if (j !== i) return x;
                          // Plafonné à ce qui a réellement été livré et pas encore repris.
                          const max = x.deliveredQty;
                          if (typeof max === "number" && max > 0 && x.qty >= max) return x;
                          return { ...x, qty: x.qty + 1 };
                        }))
                      : setExchanges(p => p.map((x, j) => j === i ? { ...x, qty: x.qty + 1 } : x))}
                      style={{ width: 34, height: 34, borderRadius: 8, background: C.white, border: `1px solid ${C.border}`, cursor: "pointer", fontSize: 16, fontWeight: 700, color: C.teal }}>+</button>
                    {/* Maximum reprenable sur ce lot (livré − déjà repris) */}
                    {mode === "return" && typeof (l as perimes.PerimeLine).deliveredQty === "number" && (() => {
                      const m = (l as perimes.PerimeLine).deliveredQty!;
                      return <span style={{ marginLeft: 4, fontSize: 12, fontWeight: 800, color: C.red, whiteSpace: "nowrap" as const }}>(max {m} reprenable{m > 1 ? "s" : ""})</span>;
                    })()}
                  </div>

                  <input type="number" step="0.01" value={l.unitPrice}
                    onChange={e => {
                      const v = Number(e.target.value) || 0;
                      mode === "return"
                        ? setReturns(p => p.map((x, j) => j === i ? { ...x, unitPrice: v } : x))
                        : setExchanges(p => p.map((x, j) => j === i ? { ...x, unitPrice: v } : x));
                    }}
                    title="Prix unitaire"
                    style={{ width: 90, padding: "8px 10px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 13, fontFamily: "inherit", color: C.text, outline: "none" }} />

                  {mode === "return" && (
                    <input value={(l as perimes.PerimeLine).lot || ""}
                      onChange={e => setReturns(p => p.map((x, j) => j === i ? { ...x, lot: e.target.value, lotId: undefined } : x))}
                      onBlur={() => lookupLot(i)}
                      placeholder="N° de lot"
                      style={{ flex: 1, minWidth: 90, padding: "8px 10px", borderRadius: 8, border: `1px solid ${C.border}`, fontSize: 13, fontFamily: "inherit", color: C.text, outline: "none" }} />
                  )}

                  <span style={{ marginLeft: "auto", fontSize: 14, fontWeight: 800, color: mode === "return" ? C.orange : C.green }}>
                    {mode === "return" ? "−" : ""}{fmt(l.qty * l.unitPrice)}
                  </span>
                </div>

                {/* Provenance du prix : un prix estimé ne doit pas passer pour un prix facturé. */}
                {mode === "return" && (() => {
                  const r = l as perimes.PerimeLine;
                  if (lotLoading === r.product.id) {
                    return <div style={{ fontSize: 10.5, color: C.muted, marginTop: 6 }}>Recherche du prix payé…</div>;
                  }
                  const facture = r.source === "facture";
                  return (
                    <div style={{ fontSize: 10.5, marginTop: 6, color: facture ? C.green : C.orange, display: "flex", gap: 6, flexWrap: "wrap" as const }}>
                      <span style={{ fontWeight: 700 }}>
                        {!facture ? `Prix catalogue ${fmt(r.basePrice)} — estimé`
                          : r.basePrice === 0 ? "Produit offert à l'origine — reprise 0 €"
                          : `Prix payé ${fmt(r.basePrice)}`}
                        {facture && r.basePrice > 0 && <Struck list={r.paidGross ?? (r.product.lst_price || 0)} price={r.basePrice} pct={r.paidGross != null ? r.paidDiscount : undefined} />}
                      </span>
                      {facture && r.invoiceDate && <span style={{ color: C.muted }}>livré le {r.invoiceDate}</span>}
                      {facture && r.orderName && <span style={{ color: C.muted }}>· commande <OdooLink session={session} id={r.orderId} label={r.orderName} /></span>}
                      <span style={{ color: C.muted }}>· reprise {Math.round(bareme.taux * 100)} %{!facture && bareme.rsf > 0 ? ` (RSF ${(bareme.rsf * 100).toFixed(2).replace(/\.?0+$/, "")} %)` : ""}</span>
                      {!facture && <span style={{ color: C.muted }}>· saisis le n° de lot pour le prix réel</span>}
                    </div>
                  );
                })()}

                {mode === "return" && (() => {
                  const r = l as perimes.PerimeLine;
                  if (typeof r.deliveredQty !== "number") return null;
                  if (r.qty <= r.deliveredQty) return null;
                  return (
                    <div style={{ fontSize: 11, marginTop: 6, padding: "7px 9px", background: C.redSoft, border: `1px solid ${C.red}44`, borderRadius: 8, color: C.red, lineHeight: 1.45 }}>
                      Quantité supérieure au livré : {r.qty} demandés pour {r.deliveredQty} reprenable{r.deliveredQty > 1 ? "s" : ""} sur ce lot.
                    </div>
                  );
                })()}

                {/* Prix retrouvé anormalement élevé face au catalogue : ligne de
                    vente mal rattachée, ou prix au carton. On alerte au lieu de
                    laisser passer une reprise de 187 € sur un testeur. */}
                {mode === "return" && (l as perimes.PerimeLine).suspicious && (
                  <div style={{ fontSize: 11, marginTop: 6, padding: "7px 9px", background: C.redSoft, border: `1px solid ${C.red}44`, borderRadius: 8, color: C.red, lineHeight: 1.45 }}>
                    Prix douteux : {fmt((l as perimes.PerimeLine).basePrice)} retrouvé alors que le catalogue est à {fmt(l.product.lst_price || 0)}.
                    {(l as perimes.PerimeLine).orderName ? ` Vérifie ${(l as perimes.PerimeLine).orderName} dans Odoo` : " Vérifie la commande d'origine"} — corrige le prix à la main si besoin.
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Reliquat : produits qui tiennent dans le montant restant */}
        {mode === "exchange" && remaining >= 1 && fillers.length > 0 && (
          <div style={{ marginBottom: 12, padding: "10px 12px", borderRadius: 14, background: C.white, border: `1px solid ${C.border}` }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
              <span style={{ flex: 1, fontSize: 12.5, fontWeight: 800, color: C.text }}>Il reste {fmt(remaining)} de reprise — à compléter avec :</span>
              <button onClick={proposeAI} title="Ajoute d'un coup les articles dont le total s'approche le plus du reliquat"
                style={{ flexShrink: 0, height: 32, padding: "0 14px", borderRadius: 999, border: "none", background: C.teal, color: "#fff", fontSize: 12.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>
                ✨ Proposition IA
              </button>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const }}>
              {fillers.map(({ p, price }) => (
                <button key={p.id} onClick={() => { setMode("exchange"); addProduct(p, "exchange"); }} title={`${p.default_code || ""} ${p.name}`}
                  style={{ display: "flex", alignItems: "center", gap: 8, maxWidth: "100%", height: 34, padding: "0 12px", borderRadius: 999, border: `1.5px solid ${C.border}`, background: C.white, cursor: "pointer", fontFamily: "inherit" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, maxWidth: 220 }}>{p.name}</span>
                  <span style={{ fontSize: 12.5, fontWeight: 800, color: C.teal, flexShrink: 0 }}>{fmt(price)}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Commandes à joindre au BC de reprise (pas pour un avoir) */}
        {joinable.length > 0 && (
          <div style={{ background: C.white, border: `1px solid ${joinIds.length ? C.tealMid : C.border}`, borderRadius: 14, padding: "10px 14px", marginBottom: 12 }}>
            <button onClick={() => setShowJoin(v => !v)}
              style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const }}>
              <span style={{ flex: 1, fontSize: 13, fontWeight: 800, color: joinIds.length ? C.tealDark : C.text }}>
                Commandes à joindre ({joinable.length}){joinIds.length ? ` · ${joinIds.length} jointe${joinIds.length > 1 ? "s" : ""}` : ""}
              </span>
              <span style={{ color: C.muted, fontSize: 15, transform: showJoin ? "rotate(90deg)" : "none", transition: "transform 0.2s" }}>›</span>
            </button>
            {showJoin && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 11.5, color: C.muted, marginBottom: 8 }}>Confirmées pas encore livrées, ou devis « Validé DC ». Coche celles à joindre au BC de reprise (pas pour un avoir).</div>
                <div style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
                  {joinable.map(o => {
                    const on = joinIds.includes(o.id);
                    return (
                      <label key={o.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 10, border: `1px solid ${on ? C.tealMid : C.border}`, background: on ? C.tealSoft : C.bg, cursor: "pointer" }}>
                        <input type="checkbox" checked={on} onChange={() => setJoinIds(ids => on ? ids.filter(x => x !== o.id) : [...ids, o.id])}
                          style={{ width: 20, height: 20, accentColor: C.teal, flexShrink: 0 }} />
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <a href={perimes.odooRecordUrl(session, "sale.order", o.id)} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()}
                            style={{ display: "block", fontSize: 12.5, fontWeight: 800, color: C.teal }}>{o.name}</a>
                          <span style={{ display: "block", fontSize: 11, color: C.muted }}>
                            {String(o.date_order || "").slice(0, 10).split("-").reverse().join("/")}
                            {o.state === "sale" ? " · confirmée" : " · devis Validé DC"}
                            {Array.isArray(o.user_id) ? ` · ${o.user_id[1]}` : ""}
                          </span>
                          {(o._type || o.client_order_ref) && (
                            <span style={{ display: "block", fontSize: 11, fontWeight: 700, color: C.textSec }}>
                              {[o._type, o.client_order_ref && `Réf. ${o.client_order_ref}`].filter(Boolean).join(" · ")}
                            </span>
                          )}
                          {o._note && <span title={o._note} style={{ display: "block", fontSize: 11, fontStyle: "italic", color: C.orange, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{o._note}</span>}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 800, color: C.tealDark, flexShrink: 0 }}>{fmt(o.amount_total || 0)}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Récap + validation : onglet Échange seulement. Onglet « Périmés repris » :
             la valeur reprise (décote appliquée), sans les boutons (21/12/2026). */}
        {mode === "return" ? (
          <div style={{ background: "#0f172a", borderRadius: 16, padding: "14px 16px" }}>
            <Row label="Valeur des périmés repris (décote appliquée)" value={`−${fmt(returnsTotal)}`} color="#fb923c" />
          </div>
        ) : (
        <div style={{ background: "#0f172a", borderRadius: 16, padding: "14px 16px" }}>
          <Row label="Valeur des périmés repris (décote appliquée)" value={`−${fmt(returnsTotal)}`} color="#fb923c" />
          <Row label="Produits d'échange" value={fmt(exchangesTotal)} color="#5eead4" />
          {adjustment !== 0 && (
            <Row label={adjustment > 0 ? "Remise sur la reprise (solde à 0)" : "Remise sur l'échange (solde à 0)"}
              value={`${adjustment > 0 ? "+" : "−"}${fmt(Math.abs(adjustment))}`} color="rgba(255,255,255,0.7)" />
          )}
          <div style={{ borderTop: "1px solid rgba(255,255,255,0.12)", marginTop: 8, paddingTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: "#fff" }}>Solde du BC</span>
            <span style={{ fontSize: 19, fontWeight: 800, color: "#5eead4" }}>{fmt(0)}</span>
          </div>
          {/* Le BC est toujours à 0 : on signale ce que l'ajustement absorbe. */}
          {adjustment < -0.005 && (
            <div style={{ fontSize: 11, color: "#fdba74", marginTop: 6, lineHeight: 1.45 }}>
              L&apos;échange dépasse la reprise de {fmt(-adjustment)} — offert, rien n&apos;est facturé en plus.
            </div>
          )}

          {completing ? (
            <button onClick={completeExchange} disabled={submitting || exchanges.length === 0 || gapTooBig}
              style={{ width: "100%", marginTop: 12, padding: "13px 0", borderRadius: 999, border: "none", fontSize: 14, fontWeight: 800, fontFamily: "inherit",
                background: exchanges.length === 0 || gapTooBig ? "rgba(255,255,255,0.12)" : "#2dd4bf", color: exchanges.length === 0 || gapTooBig ? "rgba(255,255,255,0.4)" : "#0f172a",
                cursor: exchanges.length === 0 || gapTooBig ? "default" : "pointer" }}>
              {submitting ? "Enregistrement…" : exchanges.length === 0 ? "Ajoute les produits d'échange" : gapTooBig ? `Écart ${fmt(gap)} — 2 € maximum` : `Ajouter l'échange au BC ${completing.name} →`}
            </button>
          ) : <>
          <button onClick={() => validate("exchange")} disabled={submitting || returns.length === 0 || sansReprise || exchanges.length === 0 || gapTooBig}
            style={{ width: "100%", marginTop: 12, padding: "13px 0", borderRadius: 999, border: "none", fontSize: 14, fontWeight: 800, fontFamily: "inherit",
              background: (returns.length === 0 || sansReprise || exchanges.length === 0 || gapTooBig) ? "rgba(255,255,255,0.12)" : "#2dd4bf",
              color: (returns.length === 0 || sansReprise || exchanges.length === 0 || gapTooBig) ? "rgba(255,255,255,0.4)" : "#0f172a",
              cursor: (returns.length === 0 || sansReprise || exchanges.length === 0 || gapTooBig) ? "default" : "pointer" }}>
            {submitting ? "Création…"
              : sansReprise ? "Reprise non autorisée pour ce statut"
              : returns.length === 0 ? "Saisis un produit périmé"
              : exchanges.length === 0 ? "Ajoute les produits d'échange"
              : gapTooBig ? `Écart ${fmt(gap)} entre reprise et échange — 2 € maximum`
              : "Créer le BC de retour →"}
          </button>
          {/* Sans échange tout de suite : reprise enregistrée (échange plus tard) ou avoir en brouillon. */}
          {returns.length > 0 && !sansReprise && (
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button onClick={() => validate("later")} disabled={submitting}
                style={{ flex: 1, padding: "10px 0", borderRadius: 999, border: "1px solid rgba(255,255,255,0.25)", background: "transparent", color: "#fff", fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", cursor: "pointer" }}>
                Enregistrer, échanger plus tard
              </button>
              <button onClick={() => validate("refund")} disabled={submitting}
                style={{ flex: 1, padding: "10px 0", borderRadius: 999, border: "1px solid rgba(251,146,60,0.6)", background: "transparent", color: "#fdba74", fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", cursor: "pointer" }}>
                Avoir ({fmt(returnsTotal)})
              </button>
            </div>
          )}
          </>}
          {!perimeType && exchanges.length > 0 && (
            <div style={{ fontSize: 10, color: "rgba(255,255,255,0.45)", textAlign: "center" as const, marginTop: 7 }}>
              Type de gratuité « périmés » absent d&apos;Odoo — lignes d&apos;échange créées sans type
            </div>
          )}
        </div>
        )}
      </div>
    </div>
  );
}

function Row({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
      <span style={{ fontSize: 12, color: "rgba(255,255,255,0.55)" }}>{label}</span>
      <span style={{ fontSize: 13, fontWeight: 700, color }}>{value}</span>
    </div>
  );
}
