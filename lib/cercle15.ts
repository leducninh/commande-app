// lib/cercle15.ts
// Clients « Cercle 15 » : case Studio res.partner.x_studio_cercle_15.
// Lue à part (liste des ids, une requête) plutôt qu'ajoutée aux champs client :
// sur une base où le champ n'existe pas, la recherche de clients planterait.
// Liste gardée sur l'appareil pour l'affichage hors ligne.
import { useEffect, useState } from "react";
import * as odoo from "@/lib/odoo";

const FIELD = "x_studio_cercle_15";
const LS = "flow_cercle15_ids";
let _ids: Promise<Set<number>> | null = null;

function cached(): Set<number> {
  try { return new Set(JSON.parse(localStorage.getItem(LS) || "[]")); } catch { return new Set(); }
}

export function loadCercle15(session: odoo.OdooSession): Promise<Set<number>> {
  if (!_ids) _ids = odoo.callMethod(session, "res.partner", "search", [[[FIELD, "=", true]]], { context: { active_test: false } })
    .then((ids: number[]) => {
      try { localStorage.setItem(LS, JSON.stringify(ids)); } catch {}
      return new Set(ids);
    })
    .catch(() => { _ids = null; return cached(); });
  return _ids;
}

// Le client (ou sa maison mère) est-il Cercle 15 ?
export function isCercle15(client: any, ids: Set<number>): boolean {
  if (!client || !ids.size) return false;
  const parent = Array.isArray(client.parent_id) ? client.parent_id[0] : null;
  return ids.has(client.id) || (!!parent && ids.has(parent));
}

export function useCercle15(session: odoo.OdooSession): Set<number> {
  const [ids, setIds] = useState<Set<number>>(() => (typeof window === "undefined" ? new Set() : cached()));
  useEffect(() => { let c = false; loadCercle15(session).then(s => { if (!c) setIds(s); }); return () => { c = true; }; }, [session]);
  return ids;
}
