// lib/bdcExcel.ts — généré DANS LE NAVIGATEUR (exceljs chargé à la demande).
// Bon de commande MEA au format des BDC de séminaire (« BDC MEA Sérum tarifs
// 2026 ») : code et libellé client, remise client, une ligne par produit mis en
// avant (code, désignation, EAN, PU sans remise, PU avec remises MEA et client,
// PPC TTC, achats N-1, proposition
// commerciale, 2 dates de livraison, total remisé), puis les unités gratuites
// (produits de vente offerts), puis les PLV / présentoirs / testeurs du modèle
// (offerts ou payants). Pas de séparateurs. Les totaux restent des formules : le DC peut modifier les quantités.
// Plusieurs clients → un onglet par client dans le même fichier.
import type { PrepCampaign } from "@/lib/rdvPrep";
import { asset } from "@/lib/appTarget";

const TEAL = "FF0F766E", TEAL_SOFT = "FFF0FDFA", BORDER = "FFCBD5E1", MUTED = "FF64748B";
const EUR = '#,##0.00 "€"';
const thin = { style: "thin" as const, color: { argb: BORDER } };
const box = { top: thin, left: thin, bottom: thin, right: thin };

export interface BdcClient { code: string; name: string; discount: number; campaign: PrepCampaign }

const sheetName = (s: string, used: Set<string>) => {
  let n = s.replace(/[\\/*?:[\]]/g, " ").slice(0, 28).trim() || "Client";
  let i = 2; const base = n;
  while (used.has(n)) n = `${base.slice(0, 25)} ${i++}`;
  used.add(n); return n;
};

// Photos produits (image_256 d'Odoo, base64) et logo, comme sur les BDC d'origine.
export interface BdcImages { products: Map<number, { b64: string; w: number; h: number }>; logo?: string }

const imgExt = (b64: string): "png" | "jpeg" | "gif" | null =>
  b64.startsWith("iVBOR") ? "png" : b64.startsWith("/9j/") ? "jpeg" : b64.startsWith("R0lG") ? "gif" : null;

export async function loadBdcImages(session: import("@/lib/odoo").OdooSession, productIds: number[]): Promise<BdcImages> {
  const odoo = await import("@/lib/odoo");
  const products = new Map<number, { b64: string; w: number; h: number }>();
  // Dimensions réelles de l'image : la photo garde ses proportions dans la case.
  const size = (b64: string, ext: string) => new Promise<{ w: number; h: number }>(res => {
    const im = new Image();
    im.onload = () => res({ w: im.naturalWidth || 1, h: im.naturalHeight || 1 });
    im.onerror = () => res({ w: 1, h: 1 });
    im.src = `data:image/${ext};base64,${b64}`;
  });
  if (productIds.length) {
    try {
      const rows: any[] = await odoo.searchRead(session, "product.product", [["id", "in", productIds]], ["id", "image_256"], 0);
      for (const r of rows) {
        const b64 = r.image_256 ? String(r.image_256) : ""; const ext = imgExt(b64);
        if (ext) products.set(r.id, { b64, ...(await size(b64, ext)) });
      }
    } catch { /* sans photos */ }
  }
  let logo: string | undefined;
  try {
    const res = await fetch(asset("/logo-bdc.png"));   // logo officiel, repris des BDC de séminaire
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    logo = btoa(bin);
  } catch { /* sans logo */ }
  return { products, logo };
}

export async function buildBdc(clients: BdcClient[], images?: BdcImages): Promise<Blob> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = "Flow";
  const used = new Set<string>();
  const year = new Date().getFullYear();

  for (const cl of clients) {
    const c = cl.campaign;
    const ws = wb.addWorksheet(sheetName(cl.name, used), { views: [{ showGridLines: false }], pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    ws.columns = [
      { width: 20 }, { width: 12 }, { width: 44 }, { width: 16 }, { width: 11 }, { width: 16 }, { width: 10 },
      { width: 12 }, { width: 14 }, { width: 16 }, { width: 16 }, { width: 16 },
    ];
    // Lignes d'en-tête de hauteur fixe (sinon Excel les agrandit), titre sur D→L.
    ws.getRow(1).height = 14; ws.getRow(2).height = 30;
    [3, 4, 5].forEach(n => { ws.getRow(n).height = 18; });
    ws.getRow(6).height = 8;
    ws.mergeCells("D2:L2");
    if (images?.logo) {
      const id = wb.addImage({ base64: images.logo, extension: "png" });
      ws.addImage(id, { tl: { col: 0.1, row: 0.3 }, ext: { width: 128, height: 70 } });
    }
    const t = ws.getCell("D2");
    t.value = `Bon de Commande ${c.campaign.key}`;
    t.font = { bold: true, size: 16, color: { argb: TEAL } };
    t.alignment = { horizontal: "right", vertical: "middle", shrinkToFit: true };
    ws.getCell("L3").value = `Tarifs ${year}`;
    ws.getCell("L3").alignment = { horizontal: "right" };
    ws.getCell("L3").font = { color: { argb: MUTED } };

    const label = (cell: string, text: string, value: any) => {
      ws.getCell(cell).value = text; ws.getCell(cell).font = { bold: true };
      const v = ws.getCell(cell.replace(/^[A-Z]/, "E")); v.value = value;
    };
    label("D3", "Code client :", cl.code || "");
    label("D4", "Libellé client :", cl.name);
    ws.getCell("D5").value = "Remise client (%)"; ws.getCell("D5").font = { bold: true };
    // Remise client sans arrondi (17,5 % reste 17,5 %), alignée à gauche.
    const decs = Math.min(6, (String(cl.discount).split(".")[1] || "").length);
    ws.getCell("E5").value = cl.discount / 100; ws.getCell("E5").numFmt = decs ? `0.${"0".repeat(decs)}%` : "0%";
    ws.getCell("E5").alignment = { horizontal: "left" };
    ws.getCell("E5").fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL_SOFT } };
    // (Mention grise « Offre : … » en G5 retirée — retours DC du 14/12/2026.)

    const head = ws.getRow(7);
    const pcts = Array.from(new Set(c.products.map(p => p.meaPct || 0)));
    // Colonne F : PU avec remise MEA (de l'offre) et remise du client (son tarif, cellule E5).
    const meaLabel = pcts.length === 1 && pcts[0] > 0 ? `remise MEA ${pcts[0]}%` : pcts.some(x => x > 0) ? "remise MEA" : "";
    const clientLabel = cl.discount > 0 ? `remise ${cl.discount.toLocaleString("fr-FR", { maximumFractionDigits: 6 })}%` : "";
    const netLabel = meaLabel || clientLabel ? `PU avec ${[meaLabel, clientLabel].filter(Boolean).join(" et ")}` : "PU HT €";
    head.values = ["", "Code article", "Désignation", "Code EAN", "PU sans remise HT €", netLabel, "PPC TTC €", `N-1\n(${year - 1})`, "Proposition commerciale",
      "Date de livraison 1\n…… / …… / ……", "Date de livraison 2\n…… / …… / ……", "Total Remisé HT €"];
    head.height = 36;
    head.eachCell((cell, col) => {
      if (col === 1) return;
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL } };
      cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = box;
    });

    let r = 8;
    const first = r;
    for (const p of c.products) {
      const row = ws.getRow(r);
      const meaPrice = Math.round(p.price * (1 - (p.meaPct || 0) / 100) * 100) / 100;
      row.values = ["", Number(p.code) || p.code, p.name, p.ean ? (Number(p.ean) || p.ean) : "", p.price, null, p.ppc || null, p.n1 || 0, p.proposal || 0, p.proposal || null, null];
      // PU net = PU sans remise × (1 − remise MEA) × (1 − remise client E5) : formule, suit E et E5 si le DC les modifie.
      ws.getCell(`F${r}`).value = { formula: `ROUND(ROUND(E${r}*(1-${(p.meaPct || 0) / 100}),2)*(1-$E$5),2)`, result: Math.round(meaPrice * (1 - cl.discount / 100) * 100) / 100 } as any;
      ws.getCell(`L${r}`).value = { formula: `(F${r}*J${r})+(F${r}*K${r})` } as any;
      for (const col of ["B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"]) {
        const cell = ws.getCell(`${col}${r}`);
        cell.border = box;
        cell.alignment = { vertical: "middle", horizontal: col === "C" ? "left" : "center", wrapText: col === "C" };
      }
      ["E", "F", "G", "L"].forEach(col => { ws.getCell(`${col}${r}`).numFmt = EUR; });
      ws.getCell(`F${r}`).font = { bold: true };
      ws.getCell(`D${r}`).numFmt = "0";
      ws.getCell(`I${r}`).font = { bold: true, color: { argb: TEAL } };
      // Photo du produit dans la colonne A (ligne haute, comme sur les BDC d'origine).
      const img = images?.products.get(p.product.id);
      const ext = img ? imgExt(img.b64) : null;
      if (img && ext) {
        row.height = 82;
        const box = 100, k = Math.min(box / img.w, box / img.h);
        const w = Math.round(img.w * k), h = Math.round(img.h * k);
        const id = wb.addImage({ base64: img.b64, extension: ext });
        // Centrée dans la colonne A (≈ 145 px de large).
        ws.addImage(id, { tl: { col: Math.max(0, (145 - w) / 2) / 145, row: r - 1 + 0.06 }, ext: { width: w, height: h } });
      } else row.height = 30;
      ws.getCell(`J${r}`).fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL_SOFT } };
      ws.getCell(`K${r}`).fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL_SOFT } };
      r++;
    }
    const last = Math.max(first, r - 1);
    const tot = ws.getRow(r);
    ws.getCell(`D${r}`).value = "TOTAL";
    for (const col of ["H", "I", "J", "K", "L"]) ws.getCell(`${col}${r}`).value = { formula: `SUM(${col}${first}:${col}${last})` } as any;
    tot.eachCell(cell => { cell.font = { bold: true }; cell.border = box; });
    ws.getCell(`L${r}`).numFmt = EUR;
    r += 2;

    // Unités gratuites de l'offre (produits de vente offerts), s'il y en a.
    if (c.free.length) {
      ws.getCell(`C${r}`).value = "Unités gratuites";
      ws.getCell(`C${r}`).font = { bold: true, color: { argb: TEAL } };
      ws.getCell(`I${r}`).value = "Quantité"; ws.getCell(`I${r}`).font = { bold: true, color: { argb: MUTED }, size: 9 };
      ws.getCell(`I${r}`).alignment = { horizontal: "center" };
      r++;
      for (const f of c.free) {
        ws.getCell(`B${r}`).value = Number(f.code) || f.code;
        ws.getCell(`C${r}`).value = f.name;
        ws.getCell(`D${r}`).value = f.ean ? (Number(f.ean) || f.ean) : ""; ws.getCell(`D${r}`).numFmt = "0";
        ws.getCell(`I${r}`).value = f.qty;
        for (const col of ["B", "C", "D", "I"]) {
          ws.getCell(`${col}${r}`).border = box;
          ws.getCell(`${col}${r}`).alignment = { vertical: "middle", horizontal: col === "C" ? "left" : "center" };
        }
        ws.getCell(`I${r}`).font = { bold: true, color: { argb: TEAL } };
        r++;
      }
      r++;
    }
    // PLV, présentoirs, testeurs… du modèle de devis (retours DC du 21/12/2026) :
    // offerts (« Offert ») ou payants (PU HT × quantité, ajouté au total).
    const extraTotals: string[] = [];
    const extras = c.extras;
    if (extras?.length) {
      ws.getCell(`C${r}`).value = "PLV, présentoirs, testeurs";
      ws.getCell(`C${r}`).font = { bold: true, color: { argb: TEAL } };
      for (const [col, t] of [["E", "PU HT €"], ["I", "Quantité"], ["L", "Total HT €"]] as const) {
        ws.getCell(`${col}${r}`).value = t; ws.getCell(`${col}${r}`).font = { bold: true, color: { argb: MUTED }, size: 9 };
        ws.getCell(`${col}${r}`).alignment = { horizontal: "center" };
      }
      r++;
      for (const e of extras) {
        ws.getCell(`B${r}`).value = Number(e.code) || e.code;
        ws.getCell(`C${r}`).value = e.name;
        ws.getCell(`D${r}`).value = e.ean ? (Number(e.ean) || e.ean) : ""; ws.getCell(`D${r}`).numFmt = "0";
        ws.getCell(`I${r}`).value = e.qty;
        if (e.free) { ws.getCell(`E${r}`).value = "Offert"; ws.getCell(`L${r}`).value = 0; }
        else { ws.getCell(`E${r}`).value = e.price; ws.getCell(`L${r}`).value = { formula: `E${r}*I${r}` } as any; extraTotals.push(`L${r}`); }
        for (const col of ["B", "C", "D", "E", "I", "L"]) {
          ws.getCell(`${col}${r}`).border = box;
          ws.getCell(`${col}${r}`).alignment = { vertical: "middle", horizontal: col === "C" ? "left" : "center", wrapText: col === "C" };
        }
        if (!e.free) ws.getCell(`E${r}`).numFmt = EUR;
        else ws.getCell(`E${r}`).font = { bold: true, color: { argb: "FF16A34A" } };
        ws.getCell(`L${r}`).numFmt = EUR;
        ws.getCell(`I${r}`).font = { bold: true, color: { argb: TEAL } };
        r++;
      }
      r++;
    }
    ws.mergeCells(`H${r}:K${r}`);
    ws.getCell(`H${r}`).value = `TOTAL REMISÉ ${c.campaign.key.toUpperCase()} HT €`;
    ws.getCell(`H${r}`).alignment = { horizontal: "right" };
    ws.getCell(`H${r}`).font = { bold: true };
    ws.getCell(`L${r}`).value = { formula: [`L${last + 1}`, ...extraTotals].join("+") } as any;
    ws.getCell(`L${r}`).numFmt = EUR;
    ws.getCell(`L${r}`).font = { bold: true, color: { argb: TEAL } };
    ws.getCell(`L${r}`).border = box;
  }

  const buf = await wb.xlsx.writeBuffer();
  return new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
