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

// Tri par code article (référence), numérique ; sans code en dernier.
const byCode = (a: any, b: any) => {
  const x = String(a?.default_code || "").trim(), y = String(b?.default_code || "").trim();
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  return x.localeCompare(y, "fr", { numeric: true });
};

// Écart reprise / échange : 2 € au plus, sinon pas de BC (21/12/2026).
const MAX_GAP = 2;

export default function PerimeScreen({ session, client, priceItems, freeTypes, onToast, onDone, onOpenReport }: {
  session: odoo.OdooSession;
  client: any;
  priceItems: any[];
  freeTypes: sync.FreeType[];
  onToast: (m: string, t?: "success" | "error" | "info") => void;
  onDone: () => void;
  onOpenReport: () => void;   // écran Périmés tous clients (+ export Excel)
}) {
  void onDone; void onOpenReport;   // rapport tous clients : bouton « Périmés » de l'accueil
  // Trois onglets d'une même page (24/12/2026).
  const [tab, setTab] = useState<"new" | "pending" | "history">("new");
  // iPad paysage : reprise à gauche, échange à droite (24/12/2026). En dessous
  // de 900 px, les deux colonnes passent l'une sous l'autre.
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const on = () => setWide(window.innerWidth >= 900);
    on(); window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);

  // Reprise : recherche dans les articles livrés au client (nom ou code), sans lot.
  const [rq, setRq] = useState("");
  const [delivered, setDelivered] = useState<perimes.DeliveredProduct[] | null>(null);
  const [deliveredNote, setDeliveredNote] = useState("");
  const retryAt = useRef(0);
  // Échange : recherche dans le catalogue.
  const [q, setQ] = useState("");
  const [results, setResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const [returns, setReturns] = useState<perimes.PerimeLine[]>([]);
  const [exchanges, setExchanges] = useState<perimes.ExchangeLine[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<{ orderName: string; pickingName: string | null; stockError: string; kind?: "order" | "refund" | "later" | "completed" | "saved"; refundError?: string; refundPosted?: boolean; refundNotified?: string } | null>(null);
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
  // Reprises « échanger plus tard » gardées sur cet appareil (pas dans Odoo).
  const [saved, setSaved] = useState<perimes.SavedReprise[]>([]);
  const [fromSaved, setFromSaved] = useState<string | null>(null);
  const loadSaved = () => { perimes.listSavedReprises(session, client.id).then(setSaved).catch(() => setSaved([])); };
  useEffect(() => { loadSaved(); setFromSaved(null); }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps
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
  // Historique : page à part, lignes de tous les BC chargées à l'ouverture.
  const [historyLines, setHistoryLines] = useState<Record<number, any[]> | null>(null);
  const [openOrder, setOpenOrder] = useState<number | null>(null);
  // Toutes les fiches res.partner du même client (société, adresses, doublons de
  // même code). Résolu une fois à l'ouverture, réutilisé par chaque recherche.
  const [family, setFamily] = useState<number[] | null>(null);
  useEffect(() => {
    perimes.resolveClientFamily(session, client)
      .then(setFamily).catch(() => setFamily([client.id]));
  }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Articles livrés au client (total de toutes les livraisons, moins le déjà
  // repris) : chargés une fois, filtrés ensuite sur l'appareil. Hors ligne :
  // dernière liste gardée pour ce client.
  const loadDelivered = async (fam: number[]) => {
    try {
      const all = await perimes.loadDeliveredProducts(session, client.id, fam);
      setDelivered(await saleOnly(session, all.filter(h => !perimes.isGermanFreebie(h.product)), h => h.product));
      setDeliveredNote("");
    } catch (e: any) {
      const cached = await perimes.cachedDeliveredProducts(client.id);
      if (cached) {
        setDelivered(await saleOnly(session, cached.filter(h => !perimes.isGermanFreebie(h.product)), h => h.product));
        setDeliveredNote(odoo.isNetworkError(e) ? "Hors ligne — articles issus du dernier chargement de cette fiche." : "");
      } else {
        setDelivered([]);
        setDeliveredNote(odoo.isNetworkError(e)
          ? "Hors ligne — articles livrés pas encore chargés pour ce client. Ouvre cette page une fois connecté."
          : `Lecture des livraisons refusée par Odoo : ${e?.message || "erreur inconnue"}`);
      }
    }
  };
  useEffect(() => { if (family) void loadDelivered(family); }, [family]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Où est passé mon BC ? » — reprises déjà créées pour ce client.
  const loadRecent = () => {
    perimes.recentReprises(session, client.id).then(setRecent).catch(() => setRecent([]));
  };
  useEffect(() => { loadRecent(); setHistoryLines(null); }, [client.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === "history") void openHistory(); }, [tab, recent]); // eslint-disable-line react-hooks/exhaustive-deps

  const openHistory = async () => {
    if (historyLines || !recent.length) return;
    try {
      const rows = await odoo.searchRead(session, "sale.order.line",
        [["order_id", "in", recent.map(o => o.id)], ["display_type", "=", false]],
        ["order_id", "name", "product_id", "product_uom_qty", "price_unit", "price_subtotal"], 0, "id");
      const by: Record<number, any[]> = {};
      for (const r of rows) (by[r.order_id[0]] ||= []).push(r);
      setHistoryLines(by);
    } catch { setHistoryLines(null); }   // réessayé à la prochaine ouverture de l'onglet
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
  const decotePct = Math.round((1 - bareme.taux) * 100);
  const decotePctExact = Math.round((1 - bareme.taux) * 10000) / 100;
  const sansReprise = bareme.taux === 0 && !completing;
  // Barème connu après coup (réseau lu dans Odoo) : on recalcule les lignes déjà saisies.
  useEffect(() => {
    setReturns(prev => prev.map(r => ({ ...r, unitPrice: perimes.reprisePrice(r.basePrice, bareme, r.source), decotePct: decotePctExact })));
  }, [bareme.taux, bareme.rsf]); // eslint-disable-line react-hooks/exhaustive-deps

  // Type de gratuité « périmés » retrouvé par son libellé — jamais codé en dur.
  const perimeType = freeTypes.find(t => /p[ée]rim/i.test(t.label))?.value;
  const repName = session.name || "Commercial";
  const locationLabel = perimes.rebutLocationName(repName);

  // Prix au TARIF ACTUEL DU CLIENT (prix catalogue − remise du client).
  const clientPriceOf = (p: any) => Math.round(
    applyPricelist(p.lst_price || 0, p.id, p.product_tmpl_id?.[0] || 0, priceItems as any, 1) * 100) / 100;

  // Reprenable : on retire aussi ce qui attend déjà dans une reprise gardée sur l'iPad.
  const savedQty = new Map<number, number>();
  for (const r of saved) if (r.id !== fromSaved) for (const l of r.returns) savedQty.set(l.product.id, (savedQty.get(l.product.id) || 0) + l.qty);
  const deliveredHits = (delivered ? perimes.filterDelivered(delivered, rq) : []).map(h => {
    const w = savedQty.get(h.product.id) || 0;
    return w ? { ...h, returned: h.returned + w, deliveredQty: Math.max(0, h.deliveredQty - w) } : h;
  });

  // Reprise : prix client actuel × (1 − décote), plafonné au reprenable.
  const addDelivered = (h: perimes.DeliveredProduct) => {
    if (h.deliveredQty <= 0) return;
    const base = clientPriceOf(h.product);
    setReturns(prev => prev.some(l => l.product.id === h.product.id)
      ? prev.map(l => l.product.id === h.product.id ? { ...l, qty: Math.min(h.deliveredQty, l.qty + 1) } : l)
      : [{ product: h.product, qty: 1, basePrice: base, unitPrice: perimes.reprisePrice(base, bareme, "client"),
          source: "client" as const, lot: "", deliveredQty: h.deliveredQty, decotePct: decotePctExact }, ...prev]);
    setRq("");
  };

  // Échange : recherche lancée 300 ms après la dernière lettre ; une réponse
  // d'une saisie plus ancienne est ignorée. Articles actifs, vendables, Type de
  // produit « Produit vente » ; code d'abord (si chiffres), puis nom.
  const seqRef = useRef(0);
  const typeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typeSearch = (text: string) => {
    setQ(text);
    if (typeTimer.current) clearTimeout(typeTimer.current);
    if (text.trim().length < 2) { seqRef.current++; setResults([]); setSearching(false); return; }
    typeTimer.current = setTimeout(() => { void search(text); }, 300);
  };
  const search = async (text: string) => {
    const my = ++seqRef.current;
    const stale = () => my !== seqRef.current;
    const t = text.trim();
    if (t.length < 2) { setResults([]); return; }
    setSearching(true);
    const hasDigit = /\d/.test(t);
    const venteType = (p: any) => p.x_type_de_produit_id === undefined || foldTxt(typeLabel(p)) === "produitvente";
    const clean = (rows: any[]) => rows.filter((p: any) => !perimes.isGermanFreebie(p) && p.active !== false && p.sale_ok !== false && venteType(p)).sort(byCode);
    const merge = (byCodeRows: any[], byNameRows: any[]) => {
      const seen = new Set(byCodeRows.map(p => p.id));
      return [...byCodeRows, ...byNameRows.filter(p => !seen.has(p.id))].slice(0, 60);
    };
    try {
      const typeF = (await optionalProductFields(session).catch(() => [] as string[])).includes("x_type_de_produit_id") ? ["x_type_de_produit_id"] : [];
      const read = (cond: any[]): Promise<any[]> => odoo.searchRead(session, "product.product",
        ["&", "&", "&", ["active", "=", true], ["sale_ok", "=", true], typeF.length ? ["x_type_de_produit_id.name", "ilike", "produit vente"] : ["id", "!=", 0], cond],
        ["id", "name", "default_code", "lst_price", "product_tmpl_id", "active", "sale_ok", ...typeF], 60, "default_code");
      const [rc, rn] = await Promise.all([hasDigit ? read(["default_code", "ilike", t]) : Promise.resolve([]), read(["name", "ilike", t])]);
      if (!stale()) setResults(merge(clean(rc), clean(rn)));
    } catch {
      try {
        const all = (await sync.searchCachedProducts(t, 120)) as any[];
        const code = hasDigit ? all.filter(p => String(p.default_code || "").toLowerCase().includes(t.toLowerCase())) : [];
        if (!stale()) setResults(merge(clean(code), clean(all)));
      } catch { if (!stale()) setResults([]); }
    }
    if (!stale()) setSearching(false);
  };

  const addExchange = (p: any, qty = 1, price?: number) => {
    const unit = price ?? clientPriceOf(p);
    setExchanges(prev => prev.some(l => l.product.id === p.id)
      ? prev.map(l => l.product.id === p.id ? { ...l, qty: l.qty + qty } : l)
      : [{ product: p, qty, unitPrice: unit }, ...prev]);
    setQ(""); setResults([]);
  };

  const returnsTotal = completing ? completing.value : perimes.returnsValue(returns);
  const exchangesTotal = perimes.exchangesValue(exchanges);
  // BC toujours à 0 € : l'écart devient une remise supplémentaire sur les lignes
  // du côté le plus élevé (perimes.balancedLines).
  const adjustment = completing
    ? Math.round((completing.value - exchanges.reduce((s, l) => s + Math.round(l.qty * Math.round(l.unitPrice * 100) / 100 * 100) / 100, 0)) * 100) / 100
    : perimes.balanceAdjustment(returns, exchanges);
  const gap = Math.round(Math.abs(returnsTotal - exchangesTotal) * 100) / 100;
  const gapOk = gap <= MAX_GAP + 0.005;
  const gapTooBig = exchanges.length > 0 && !gapOk;

  // Reliquat de reprise : produits de vente en stock dont le prix client tient
  // dans le reliquat, le plus proche en premier. Un tap l'ajoute à l'échange.
  const [fillers, setFillers] = useState<any[]>([]);
  const [fillerPool, setFillerPool] = useState<{ p: any; price: number }[]>([]);
  const remaining = adjustment > 0 ? adjustment : 0;
  useEffect(() => {
    if (remaining < 1) { setFillers([]); setFillerPool([]); return; }
    let cancelled = false;
    const t = setTimeout(async () => {
      let rows: any[] = [];
      try {
        const typeF = (await optionalProductFields(session).catch(() => [] as string[])).includes("x_type_de_produit_id");
        rows = await odoo.searchRead(session, "product.product",
          [["sale_ok", "=", true], ["active", "=", true], ["virtual_available", ">", 0], ["default_code", "=like", "1%"],
           ["lst_price", ">", 0], ["lst_price", "<=", remaining * 1.6], ...(typeF ? [["x_type_de_produit_id.name", "ilike", "produit vente"]] : [])],
          ["id", "name", "default_code", "barcode", "lst_price", "product_tmpl_id", "virtual_available", ...(typeF ? ["x_type_de_produit_id"] : [])], 400, "lst_price desc");
      } catch {
        try { rows = (await sync.getCachedProducts()).filter((p: any) => /^1/.test(String(p.default_code || "")) && (p.lst_price || 0) > 0 && (p.virtual_available || 0) > 0); }
        catch { rows = []; }
      }
      const priced = rows.map(p => ({ p, price: clientPriceOf(p) }))
        .filter(x => x.price > 0 && x.price <= remaining + 0.005 && !exchanges.some(e => e.product.id === x.p.id)
          && (x.p.x_type_de_produit_id === undefined || foldTxt(typeLabel(x.p)) === "produitvente"))
        .sort((a, b) => b.price - a.price);
      if (!cancelled) { setFillerPool(priced); setFillers(priced.slice(0, 8)); }
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [remaining, session]); // eslint-disable-line react-hooks/exhaustive-deps

  // « Proposition IA » : combinaison d'articles (2 au plus de chaque) dont le
  // total s'approche le plus du reliquat SANS le dépasser.
  const proposeAI = () => {
    const pick = bestFill(fillerPool, remaining);
    if (!pick.length) { onToast("Aucune combinaison d'articles ne tient dans le reliquat", "info"); return; }
    for (const { p, price, qty } of pick) addExchange(p, qty, price);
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
      setExchanges([]); setCompleting(null);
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
    // « Plus tard » : pas de confirmation, l'échange déjà saisi est gardé avec la reprise.
    if (how === "refund" && exchanges.length
      && !window.confirm(`Les ${exchanges.length} produit(s) d'échange saisis ne seront pas repris (avoir à la place de l'échange). Continuer ?`)) return;
    if (how === "later") {
      const id = fromSaved || `R${Date.now().toString(36)}`;
      try {
        await perimes.saveReprise(session, { id, clientId: client.id, clientName: client.name, createdAt: new Date().toISOString(), returns, exchanges, value: returnsTotal });
        setReturns([]); setExchanges([]); setFromSaved(null); loadSaved();
        setLastResult({ orderName: "", pickingName: null, stockError: "", kind: "saved" });
        onToast(`Reprise de ${fmt(returnsTotal)} enregistrée sur cet iPad — échange à faire plus tard`, "success");
      } catch { onToast("Enregistrement impossible sur cet appareil", "error"); }
      return;
    }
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
        kind: how === "refund" ? "refund" : "order", refundError: res.refundError, refundPosted: res.refundPosted, refundNotified: res.refundNotified });
      setLastInput(input);
      setReturns([]); setExchanges([]);
      if (fromSaved) { await perimes.deleteSavedReprise(session, fromSaved).catch(() => {}); setFromSaved(null); loadSaved(); }
      const doc = how === "refund" ? `Avoir ${res.orderName} ${res.refundPosted ? "(validé)" : res.refundNotified ? "(brouillon, envoyé à Sissi pour validation)" : "(brouillon)"}` : `BC ${res.orderName}`;
      onToast(res.pickingName ? `${doc} + transfert ${res.pickingName}` : `${doc} — transfert rebut en échec`,
        res.pickingName && !res.refundError ? "success" : "info");
      if (how !== "refund") await joinTo(res.orderId);
      loadRecent(); loadPending();
      if (family) void loadDelivered(family);   // reprenables à jour
    } catch (e: any) {
      // Erreur RÉSEAU → mise en file ; erreur MÉTIER → saisie gardée à l'écran.
      if (odoo.isNetworkError(e)) {
        try {
          await perimes.queueReprise(input);
          setReturns([]); setExchanges([]);
          if (fromSaved) { await perimes.deleteSavedReprise(session, fromSaved).catch(() => {}); setFromSaved(null); loadSaved(); }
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

  const btn = (extra: any = {}) => ({ height: 36, padding: "0 12px", borderRadius: 10, border: `1.5px solid ${C.tealMid}`, background: C.white, color: C.tealDark, fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" as const, ...extra });
  const label = { fontSize: 10.5, fontWeight: 800, color: C.muted, textTransform: "uppercase" as const, letterSpacing: "0.06em", margin: "2px 2px 0" };
  const input = { width: "100%", boxSizing: "border-box" as const, padding: "11px 14px", border: `1.5px solid ${C.border}`, borderRadius: 12, fontSize: 15, fontFamily: "inherit", background: C.white, color: C.text, outline: "none" };
  const card = { background: C.white, border: `1px solid ${C.border}`, borderRadius: 16, padding: 14, display: "flex", flexDirection: "column" as const, gap: 10, minHeight: 0, ...(wide ? { overflowY: "auto" as const } : {}) };
  const qtyBtn = (color: string, bg: string) => ({ width: 32, height: 32, borderRadius: 8, background: bg, border: "none", cursor: "pointer", fontSize: 16, fontWeight: 800, color, fontFamily: "inherit" });

  // Onglet « Historique » : reprises déjà faites pour ce client.
  const historyView = (
    <div style={{ flex: 1, minHeight: 0, overflowY: "auto" as const, padding: "4px 20px 20px" }}>
      <div style={{ maxWidth: 760 }}>
        {recent.length === 0 && <div style={{ fontSize: 13, color: C.muted, padding: "10px 2px" }}>Aucune reprise de périmés pour ce client.</div>}
        {historyLines && (
          <div style={{ fontSize: 13, fontWeight: 700, color: C.textSec, marginBottom: 10 }}>
            Repris au total : <span style={{ color: C.orange }}>{fmt(recent.reduce((s, o) => s + repriseValue(historyLines[o.id] || []), 0))}</span>
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column" as const, gap: 4, marginTop: 6 }}>
          {!historyLines && recent.length > 0 && <div style={{ fontSize: 12, color: C.muted, padding: "6px 2px" }}>Chargement…</div>}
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

  // Onglet « Échanges en attente » : reprises gardées sur l'iPad + anciennes reprises Odoo « Échange à faire ».
  const pendingView = (
    <div style={{ flex: 1, minHeight: 0, overflowY: "auto" as const, padding: "4px 20px 20px" }}>
      <div style={{ maxWidth: 760 }}>
        {/* Échanges en attente (« échanger plus tard ») */}
        {pending.length + saved.length === 0 ? (
          <div style={{ fontSize: 13, color: C.muted, padding: "10px 2px" }}>Aucun échange en attente pour ce client.</div>
        ) : (
          <div style={{ background: C.white, border: `1px solid ${C.border}`, borderRadius: 12, padding: "8px 14px", display: "flex", flexDirection: "column" as const, gap: 2 }}>
            {saved.map(r => (
              <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 12.5, color: C.textSec }}>
                <span style={{ fontWeight: 800, color: C.orange }}>{new Date(r.createdAt).toLocaleDateString("fr-FR")}</span>
                <span style={{ color: C.muted, fontSize: 11 }}>{r.returns.reduce((s, l) => s + l.qty, 0)} unité(s) · {r.returns.length} article(s) · sur cet iPad</span>
                <span style={{ fontWeight: 700 }}>· reprise {fmt(r.value)}</span>
                {fromSaved === r.id && <span style={{ fontSize: 11, fontWeight: 700, color: C.tealDark }}>· en cours</span>}
                <button onClick={() => { setFromSaved(r.id); setReturns(r.returns); setExchanges(r.exchanges || []); setTab("new"); setRq(""); setQ(""); setResults([]); setLastResult(null); }}
                  style={{ marginLeft: "auto", height: 32, padding: "0 12px", borderRadius: 9, border: "none", background: C.orange, color: "#fff", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                  Faire l&apos;échange
                </button>
                <button title="Supprimer cette reprise en attente" onClick={async () => {
                  if (!window.confirm(`Supprimer la reprise en attente du ${new Date(r.createdAt).toLocaleDateString("fr-FR")} (${fmt(r.value)}) ? Elle n'existe que sur cet iPad.`)) return;
                  await perimes.deleteSavedReprise(session, r.id).catch(() => {});
                  if (fromSaved === r.id) { setFromSaved(null); setReturns([]); }
                  loadSaved();
                }} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15 }}>✕</button>
              </div>
            ))}
            {pending.map(o => (
              <div key={o.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 12.5, color: C.textSec }}>
                <OdooLink session={session} id={o.id} label={o.name} />
                <span style={{ color: C.muted, fontSize: 11 }}>{String(o.date_order || "").slice(0, 10)}</span>
                <span style={{ fontWeight: 700 }}>· reprise {fmt(-(o.amount_total || 0))}</span>
                <button onClick={() => { setCompleting({ id: o.id, name: o.name, value: -(o.amount_total || 0) }); setTab("new"); setReturns([]); setExchanges([]); setQ(""); setResults([]); setRq(""); }}
                  style={{ marginLeft: "auto", height: 32, padding: "0 12px", borderRadius: 9, border: "none", background: C.orange, color: "#fff", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                  Faire l&apos;échange
                </button>
                <button title="Retirer de la liste (le BC reste dans Odoo)" onClick={async () => {
                  if (!window.confirm(`Retirer ${o.name} de la liste des échanges en attente ? Le BC reste tel quel dans Odoo (seule l'étiquette « Échange à faire » est enlevée).`)) return;
                  try { await perimes.dismissPendingExchange(session, o.id); setPending(p => p.filter(x => x.id !== o.id)); onToast(`${o.name} retiré des échanges en attente`, "success"); }
                  catch (e: any) { onToast(odoo.isNetworkError(e) ? "Hors ligne : réessaie une fois connecté" : `Refus Odoo : ${e?.message || "erreur"}`, "error"); }
                }} style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15 }}>✕</button>
              </div>
            ))}
          </div>
        )}

      </div>
    </div>
  );

  const canBC = !submitting && returns.length > 0 && !sansReprise && exchanges.length > 0 && gapOk;
  const canComplete = !submitting && exchanges.length > 0 && gapOk;

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" as const, background: C.bg, ...(wide ? { overflow: "hidden" } : { overflowY: "auto" as const }) }}>
      {/* En-tête */}
      <div style={{ padding: "14px 20px 8px", display: "flex", alignItems: "flex-start", gap: 10, flexWrap: "wrap" as const }}>
        <div style={{ flex: 1, minWidth: 260 }}>
          <div style={{ fontSize: 24, fontWeight: 800, color: C.text, lineHeight: 1.15 }}>Reprise périmés</div>
          <div style={{ fontSize: 12.5, color: C.muted, marginTop: 2 }}>
            {statut && <>{resolved.source === "reseau" ? "Réseau" : "Statut"} : <strong style={{ color: C.textSec }}>{statut}</strong> — reprise {Math.round(bareme.taux * 100)} % · </>}
            Rebut : <strong style={{ color: C.textSec }}>{locationLabel}</strong>
          </div>
        </div>
      </div>

      {/* Onglets */}
      <div style={{ display: "flex", gap: 4, margin: "0 20px 12px", borderBottom: `1px solid ${C.border}`, flexShrink: 0, overflowX: "auto" as const, overflowY: "hidden" as const }}>
        {([["new", "Nouvelle reprise périmés", 0, ""], ["pending", "Échanges en attente", pending.length + saved.length, C.orange], ["history", "Historique", recent.length, C.textSec]] as const).map(([id, lbl, n, col]) => {
          const on = tab === id;
          return (
            <button key={id} onClick={() => setTab(id)}
              style={{ padding: "9px 16px", marginBottom: -1, background: "none", border: "none", borderBottom: `3px solid ${on ? C.teal : "transparent"}`, cursor: "pointer", fontFamily: "inherit", fontSize: 14, fontWeight: on ? 800 : 700, color: on ? C.tealDark : C.muted, whiteSpace: "nowrap" as const, display: "flex", alignItems: "center", gap: 6 }}>
              {lbl}
              {n > 0 && <span style={{ background: id === "pending" ? C.orangeSoft : C.bg, color: col, borderRadius: 999, padding: "1px 8px", fontSize: 12, fontWeight: 800 }}>{n}</span>}
            </button>
          );
        })}
      </div>

      {tab === "pending" && pendingView}
      {tab === "history" && historyView}
      {tab === "new" && <>

      <div style={{ padding: "0 20px", display: "flex", flexDirection: "column" as const, gap: 8 }}>
        {/* Taux à 0 : soit Partenaire, soit un statut absent du barème. */}
        {sansReprise && (
          <div style={{ background: C.redSoft, border: `1px solid ${C.red}44`, borderRadius: 12, padding: "10px 13px", fontSize: 12.5, color: C.red, lineHeight: 1.5 }}>
            {statut
              ? <>Le statut <strong>{statut}</strong> ne donne pas droit à la reprise de périmés.</>
              : <>Ni Adhérent réseau ni Statut client au barème dans Odoo — impossible de déterminer le taux de reprise.</>}
          </div>
        )}

        {/* Résultat de la dernière création — reste affiché, contrairement au toast. */}
        {lastResult && (
          <div style={{ background: C.greenSoft, border: `1px solid ${C.green}55`, borderRadius: 12, padding: "10px 14px" }}>
            <div style={{ fontSize: 13, fontWeight: 800, color: C.green, marginBottom: 3 }}>
              {lastResult.kind === "saved" ? "Reprise enregistrée — échange à faire plus tard"
                : lastResult.kind === "refund" ? (lastResult.refundPosted ? `Avoir ${lastResult.orderName} créé et validé` : `Avoir ${lastResult.orderName} créé en brouillon`)
                : lastResult.kind === "completed" ? `Échange ajouté au BC ${lastResult.orderName}`
                : `BC ${lastResult.orderName} créé`}
            </div>
            <div style={{ fontSize: 11.5, color: C.textSec, lineHeight: 1.55 }}>
              {lastResult.kind === "refund"
                ? (lastResult.refundPosted
                  ? <>Avoir client <strong>validé</strong> sur {client.name} (moins de {perimes.REFUND_AUTO_LIMIT} € HT) — Facturation → Avoirs, référence <strong>{lastResult.orderName}</strong>.</>
                  : <>Avoir client <strong>en brouillon</strong> sur {client.name} ({perimes.REFUND_AUTO_LIMIT} € HT ou plus){lastResult.refundNotified ? <> — <strong>e-mail envoyé à {lastResult.refundNotified}</strong> pour validation</> : null}. Référence <strong>{lastResult.orderName}</strong> (Facturation → Avoirs).</>)
                : lastResult.kind === "later"
                ? <>Reprise enregistrée, <strong>échange à faire</strong> : retrouve-la dans l&apos;onglet « Échanges en attente ».</>
                : lastResult.kind === "completed" ? null
                : lastResult.kind === "saved" ? <>Gardée <strong>sur cet iPad</strong>, rien n&apos;est créé dans Odoo pour l&apos;instant. Retrouve-la dans l&apos;onglet « Échanges en attente » : le BC et le transfert de rebut seront créés au moment de l&apos;échange (ou de l&apos;avoir).</>
                : <>C&apos;est un <strong>devis</strong> sur {client.name}. Dans Odoo : Ventes → Devis, ou cherche la référence <strong>{lastResult.orderName}</strong>.</>}
            </div>
            {lastResult.refundError && <div style={{ fontSize: 11.5, color: C.orange, marginTop: 4 }}>Avoir : {lastResult.refundError}</div>}
            {lastResult.kind === "completed" || lastResult.kind === "saved" ? null : lastResult.pickingName ? (
              <div style={{ fontSize: 11.5, color: C.textSec, marginTop: 4 }}>
                Transfert de rebut <strong>{lastResult.pickingName}</strong> → {locationLabel}
                {!lastResult.stockError ? " — validé"
                  : /lot|s[ée]rie/i.test(lastResult.stockError) ? " — à valider dans Odoo (sans n° de lot), rien à faire de ton côté"
                  : <span style={{ color: C.orange }}> — à terminer dans Odoo : {lastResult.stockError}</span>}
              </div>
            ) : (
              <>
                <div style={{ fontSize: 11.5, color: C.red, marginTop: 4 }}>Transfert de rebut NON créé. Erreur Odoo : {lastResult.stockError || "non renseignée"}</div>
                {lastInput && (
                  <button onClick={retryTransfer} disabled={retrying}
                    style={{ marginTop: 6, height: 34, padding: "0 14px", borderRadius: 10, border: "none", background: C.red, color: "#fff", fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                    {retrying ? "Relance…" : "Relancer le transfert"}
                  </button>
                )}
              </>
            )}
            <button onClick={() => setLastResult(null)}
              style={{ marginTop: 6, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", fontSize: 11, fontWeight: 700, color: C.muted }}>
              Masquer
            </button>
          </div>
        )}

        <div style={{ display: "flex", alignItems: "baseline", gap: 10, padding: "2px 0 4px" }}>
          {completing ? (
            <span style={{ fontSize: 18, fontWeight: 800, color: C.orange }}>Échange de la reprise {completing.name} <span style={{ fontSize: 12.5, fontWeight: 600, color: C.muted }}>— {fmt(completing.value)} à échanger</span></span>
          ) : fromSaved ? (
            <span style={{ fontSize: 16, fontWeight: 800, color: C.orange }}>Reprise en attente — échange</span>
          ) : (
            <span style={{ fontSize: 12.5, color: C.muted }}>Les produits repris à gauche, l&apos;échange à droite.</span>
          )}
          {completing && (
            <button onClick={() => { setCompleting(null); setExchanges([]); }}
              style={{ marginLeft: "auto", background: "none", border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: 700, color: C.muted }}>
              ✕ Fermer
            </button>
          )}
        </div>
      </div>

      {/* Deux colonnes : reprise | échange */}
      <div style={{ flex: wide ? 1 : "none", minHeight: 0, display: "grid", gridTemplateColumns: wide ? "minmax(0,1fr) minmax(0,1fr)" : "minmax(0,1fr)", gap: 14, padding: "0 20px 12px" }}>
        {/* 1 · Périmés repris */}
        <div style={card}>
          <div style={{ fontSize: 15, fontWeight: 800, color: C.text }}>1 · Périmés repris</div>
          {completing ? (
            <div style={{ fontSize: 12.5, color: C.textSec, lineHeight: 1.5 }}>
              Reprise déjà enregistrée dans <OdooLink session={session} id={completing.id} label={completing.name} /> : <strong style={{ color: C.red }}>{fmt(completing.value)}</strong> à échanger. Ajoute les produits d&apos;échange à droite.
            </div>
          ) : <>
            <input value={rq} onChange={e => {
              setRq(e.target.value);
              // Chargement raté à l'ouverture (réseau) : on retente à la saisie, 5 s mini entre deux essais.
              if (family && deliveredNote && !delivered?.length && Date.now() - retryAt.current > 5000) { retryAt.current = Date.now(); void loadDelivered(family); }
            }} placeholder="Nom ou code de l'article…" style={input} />
            {deliveredNote && <div style={{ fontSize: 12, color: C.orange, lineHeight: 1.45 }}>{deliveredNote}</div>}
            {rq.trim().length >= 2 && (
              delivered === null ? <div style={{ fontSize: 12, color: C.muted }}>Chargement des articles livrés…</div>
              : deliveredHits.length === 0 ? <div style={{ fontSize: 12, color: C.muted }}>Aucun article livré à ce client ne correspond à « {rq.trim()} ».</div>
              : <>
                <div style={label}>Articles livrés à ce client</div>
                <div style={{ display: "flex", flexDirection: "column" as const, gap: 6, ...(wide ? {} : { maxHeight: 260, overflowY: "auto" as const }) }}>
                  {deliveredHits.map(h => {
                    const ok = h.deliveredQty > 0;
                    return (
                      <button key={h.product.id} onClick={() => addDelivered(h)} disabled={!ok}
                        style={{ display: "block", padding: "9px 12px", background: ok ? C.greenSoft : C.bg, border: `1px solid ${ok ? C.green + "44" : C.border}`, borderRadius: 10, cursor: ok ? "pointer" : "default", fontFamily: "inherit", textAlign: "left" as const }}>
                        <div style={{ fontSize: 13, fontWeight: 700, color: ok ? C.text : C.muted }}>
                          {h.product.default_code && <span style={{ fontFamily: "monospace", color: C.muted, fontWeight: 600, marginRight: 6 }}>{h.product.default_code}</span>}
                          {h.product.name}
                        </div>
                        <div style={{ fontSize: 11, color: C.muted }}>
                          livré {h.delivered} · déjà repris {h.returned} · <strong style={{ color: ok ? C.green : C.red }}>{ok ? `${h.deliveredQty} reprenable${h.deliveredQty > 1 ? "s" : ""}` : "déjà tout repris"}</strong>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
            <div style={label}>Repris</div>
            {returns.length === 0 ? (
              <div style={{ fontSize: 12.5, color: C.muted, padding: "10px 2px" }}>Aucun produit périmé saisi — cherche l&apos;article par son nom ou son code.</div>
            ) : returns.map((l, i) => {
              const max = l.deliveredQty;
              return (
                <div key={l.product.id} style={{ display: "flex", alignItems: "center", gap: 10, background: C.orangeSoft, border: `1px solid ${C.orange}33`, borderRadius: 12, padding: "9px 12px" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{l.product.default_code ? `${l.product.default_code} · ` : ""}{l.product.name}</div>
                    <div style={{ fontSize: 11.5, color: C.muted }}>
                      <strong style={{ color: C.green }}>{fmt(l.unitPrice)}</strong> l&apos;unité
                      {typeof max === "number" && <> · <strong style={{ color: C.red }}>max {max}</strong></>}
                    </div>
                  </div>
                  <button onClick={() => setReturns(p => p.map((x, j) => j === i ? { ...x, qty: Math.max(1, x.qty - 1) } : x))} style={qtyBtn(C.red, C.redSoft)}>−</button>
                  <span style={{ minWidth: 24, textAlign: "center" as const, fontSize: 14, fontWeight: 800, color: C.text }}>{l.qty}</span>
                  <button onClick={() => setReturns(p => p.map((x, j) => j === i && !(typeof max === "number" && x.qty >= max) ? { ...x, qty: x.qty + 1 } : x))} style={qtyBtn(C.tealDark, C.tealSoft)}>+</button>
                  <span style={{ minWidth: 72, textAlign: "right" as const, fontSize: 15, fontWeight: 800, color: C.orange, whiteSpace: "nowrap" as const }}>{fmt(perimes.returnLineValue(l))}</span>
                  <button onClick={() => setReturns(p => p.filter((_, j) => j !== i))} title="Retirer"
                    style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15, lineHeight: 1 }}>✕</button>
                </div>
              );
            })}
          </>}

          {/* Commandes à joindre au BC de reprise (pas pour un avoir) */}
          {joinable.length > 0 && (
            <div style={{ marginTop: "auto", borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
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
        </div>

        {/* 2 · Échange */}
        <div style={card}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ flex: 1, fontSize: 15, fontWeight: 800, color: C.text }}>2 · Échange</span>
            {remaining >= 1 && fillerPool.length > 0 && (
              <button onClick={proposeAI} title="Ajoute d'un coup les articles dont le total s'approche le plus du reliquat"
                style={{ height: 32, padding: "0 14px", borderRadius: 10, border: "none", background: C.teal, color: "#fff", fontSize: 12.5, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" }}>
                ✨ Proposition IA
              </button>
            )}
          </div>
          <input value={q} onChange={e => typeSearch(e.target.value)} placeholder="Produit d'échange…" style={input} />
          {searching && <div style={{ fontSize: 12, color: C.muted }}>Recherche…</div>}
          {!searching && q.trim().length >= 2 && results.length === 0 && (
            <div style={{ fontSize: 12, color: C.muted }}>Aucun produit ne correspond à « {q.trim()} ».</div>
          )}
          {results.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column" as const, gap: 5, maxHeight: 240, overflowY: "auto" as const }}>
              {results.map(p => (
                <button key={p.id} onClick={() => addExchange(p)}
                  style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", background: C.white, border: `1px solid ${C.border}`, borderRadius: 10, cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{p.name}</div>
                    <div style={{ fontSize: 10.5, color: C.muted, fontFamily: "monospace" }}>{p.default_code}</div>
                  </div>
                  <span style={{ fontSize: 13, fontWeight: 700, color: C.tealDark }}>{fmt(clientPriceOf(p))}</span>
                </button>
              ))}
            </div>
          )}

          {/* Reliquat : produits qui tiennent dans le montant restant */}
          {remaining >= 1 && fillers.length > 0 && (
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 800, color: C.text, marginBottom: 6 }}>Il reste {fmt(remaining)} de reprise — à compléter avec :</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const }}>
                {fillers.map(({ p, price }) => (
                  <button key={p.id} onClick={() => addExchange(p, 1, price)} title={`${p.default_code || ""} ${p.name}`}
                    style={{ display: "flex", alignItems: "center", gap: 8, maxWidth: "100%", height: 34, padding: "0 12px", borderRadius: 999, border: `1.5px solid ${C.border}`, background: C.white, cursor: "pointer", fontFamily: "inherit" }}>
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, maxWidth: 220 }}>{p.name}</span>
                    <span style={{ fontSize: 12.5, fontWeight: 800, color: C.teal, flexShrink: 0 }}>{fmt(price)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {exchanges.length > 0 && <div style={label}>Échange</div>}
          {exchanges.length === 0 ? (
            <div style={{ flex: wide ? 1 : "none", minHeight: 80, border: `1.5px dashed ${C.border}`, borderRadius: 10, display: "flex", alignItems: "center", justifyContent: "center", color: C.muted, fontSize: 12.5, textAlign: "center" as const, padding: 12 }}>
              Aucun produit d&apos;échange — touche une suggestion ou cherche un produit
            </div>
          ) : exchanges.map((l, i) => (
            <div key={l.product.id} style={{ display: "flex", alignItems: "center", gap: 10, background: C.greenSoft, border: `1px solid ${C.green}33`, borderRadius: 12, padding: "9px 12px" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{l.product.default_code ? `${l.product.default_code} · ` : ""}{l.product.name}</div>
                <div style={{ fontSize: 11.5, color: C.muted }}><strong style={{ color: C.green }}>{fmt(l.unitPrice)}</strong> l&apos;unité</div>
              </div>
              <button onClick={() => setExchanges(p => p.map((x, j) => j === i ? { ...x, qty: Math.max(1, x.qty - 1) } : x))} style={qtyBtn(C.red, C.redSoft)}>−</button>
              <span style={{ minWidth: 24, textAlign: "center" as const, fontSize: 14, fontWeight: 800, color: C.text }}>{l.qty}</span>
              <button onClick={() => setExchanges(p => p.map((x, j) => j === i ? { ...x, qty: x.qty + 1 } : x))} style={qtyBtn(C.tealDark, C.tealSoft)}>+</button>
              <span style={{ minWidth: 72, textAlign: "right" as const, fontSize: 15, fontWeight: 800, color: C.tealDark, whiteSpace: "nowrap" as const }}>{fmt(l.qty * l.unitPrice)}</span>
              <button onClick={() => setExchanges(p => p.filter((_, j) => j !== i))} title="Retirer"
                style={{ background: "none", border: "none", cursor: "pointer", color: C.muted, fontSize: 15, lineHeight: 1 }}>✕</button>
            </div>
          ))}
          {adjustment < -0.005 && exchanges.length > 0 && (
            <div style={{ fontSize: 11.5, color: C.orange }}>L&apos;échange dépasse la reprise de {fmt(-adjustment)} — offert, rien n&apos;est facturé en plus.</div>
          )}
          {!perimeType && exchanges.length > 0 && (
            <div style={{ fontSize: 10.5, color: C.muted }}>Type de gratuité « périmés » absent d&apos;Odoo — lignes d&apos;échange créées sans type</div>
          )}
        </div>
      </div>

      {/* Barre de solde, toujours visible */}
      <div style={{ flexShrink: 0, margin: "0 20px 14px", background: "#111827", borderRadius: 16, padding: "12px 16px", display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" as const, ...(wide ? {} : { position: "sticky" as const, bottom: 14 }) }}>
        <div>
          <div style={{ fontSize: 11.5, color: "#9aa4ae" }}>Reprise (décote de {decotePct} % appliquée)</div>
          <div style={{ fontSize: 18, fontWeight: 800, color: "#ff5a5a" }}>{fmt(returnsTotal)}</div>
        </div>
        <div>
          <div style={{ fontSize: 11.5, color: "#9aa4ae" }}>Échange</div>
          <div style={{ fontSize: 18, fontWeight: 800, color: "#fff" }}>{fmt(exchangesTotal)}</div>
        </div>
        <div>
          <div style={{ fontSize: 11.5, color: "#9aa4ae" }}>Écart (devis bloqué si écart &gt; 2 €)</div>
          <div style={{ fontSize: 18, fontWeight: 800, color: gapOk ? "#4ade80" : "#f87171" }}>{fmt(gap)}</div>
        </div>
        <span style={{ flex: 1 }} />
        {completing ? (
          <button onClick={completeExchange} disabled={!canComplete}
            style={{ padding: "11px 16px", borderRadius: 10, border: "none", fontSize: 13.5, fontWeight: 800, fontFamily: "inherit",
              background: canComplete ? C.teal : "rgba(255,255,255,0.12)", color: canComplete ? "#fff" : "rgba(255,255,255,0.4)", cursor: canComplete ? "pointer" : "default" }}>
            {submitting ? "Enregistrement…" : `Ajouter l'échange au BC ${completing.name}`}
          </button>
        ) : <>
          <button onClick={() => validate("later")} disabled={submitting || returns.length === 0 || sansReprise}
            style={{ padding: "11px 16px", borderRadius: 10, border: "1px solid #3b4556", background: "transparent", color: returns.length && !sansReprise ? "#e5e9ee" : "rgba(255,255,255,0.35)", fontSize: 13, fontWeight: 700, fontFamily: "inherit", cursor: returns.length && !sansReprise ? "pointer" : "default" }}>
            Enregistrer, échanger plus tard
          </button>
          <button onClick={() => validate("refund")} disabled={submitting || returns.length === 0 || sansReprise}
            style={{ padding: "11px 16px", borderRadius: 10, border: "1px solid #e08a3c", background: "transparent", color: returns.length && !sansReprise ? "#f5b06f" : "rgba(245,176,111,0.4)", fontSize: 13, fontWeight: 700, fontFamily: "inherit", cursor: returns.length && !sansReprise ? "pointer" : "default" }}>
            Avoir ({fmt(returnsTotal)})
          </button>
          <button onClick={() => validate("exchange")} disabled={!canBC}
            title={sansReprise ? "Reprise non autorisée pour ce statut" : !returns.length ? "Saisis un produit périmé" : !exchanges.length ? "Ajoute les produits d'échange" : !gapOk ? `Écart ${fmt(gap)} — 2 € maximum` : ""}
            style={{ padding: "11px 16px", borderRadius: 10, border: "none", fontSize: 13.5, fontWeight: 800, fontFamily: "inherit",
              background: canBC ? C.teal : "rgba(63,143,132,0.35)", color: canBC ? "#fff" : "rgba(255,255,255,0.5)", cursor: canBC ? "pointer" : "default" }}>
            {submitting ? "Création…" : "Créer le BC d'échange"}
          </button>
        </>}
      </div>
      </>}
    </div>
  );
}
