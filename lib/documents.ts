// lib/documents.ts
// Écran « Documents » : documents utiles des délégués (Supports de Cycle…),
// déposés dans Odoo par la personne en charge (module wala_flow_documents,
// menu « Documents Flow »). Ouverture par le lien direct du module
// /wala/document/<id>/<jeton> (pas de connexion Odoo nécessaire).
import * as odoo from "@/lib/odoo";

export interface FlowDocument {
  id: number; name: string; type: "cycle" | "other";
  year: number | null; cycle: string | null;       // cycle "1"…"4" (C1 = janvier-mars)
  description: string; fileName: string; size: number;
  updatedOn: string | null; url: string;
}

export class DocumentsUnavailable extends Error {}

const FIELDS = ["name", "doc_type", "year", "cycle", "description", "file_name", "file_size", "file_updated_on", "access_token"];
const odooBase = (s: odoo.OdooSession) => s.config.url.replace(/\/+$/, "");

export async function loadDocuments(session: odoo.OdooSession): Promise<FlowDocument[]> {
  let rows: any[];
  try {
    rows = await odoo.searchRead(session, "wala.flow.document", [], FIELDS, 0, "doc_type, year desc, cycle desc, sequence, id desc");
  } catch (e: any) {
    if (odoo.isNetworkError(e)) throw e;
    if (/wala\.flow\.document|does not exist|n'existe pas|not found/i.test(String(e?.message || e))) throw new DocumentsUnavailable();
    throw e;
  }
  return rows.map((r: any) => ({
    id: r.id, name: r.name || "", type: r.doc_type === "other" ? "other" : "cycle",
    year: r.year || null, cycle: r.cycle || null, description: r.description || "",
    fileName: r.file_name || "", size: r.file_size || 0, updatedOn: r.file_updated_on || null,
    url: `${odooBase(session)}/wala/document/${r.id}/${r.access_token}`,
  }));
}

// Date du dernier fichier déposé (pastille « nouveau » du bouton de l'accueil).
export async function lastDocumentUpdate(session: odoo.OdooSession): Promise<string | null> {
  const [r] = await odoo.searchRead(session, "wala.flow.document", [["file_updated_on", "!=", false]], ["file_updated_on"], 1, "file_updated_on desc");
  return r?.file_updated_on || null;
}

// Dernière ouverture de l'écran Documents (par appareil).
const SEEN_KEY = "flow_documents_seen";
export function documentsSeenAt(): string | null { try { return localStorage.getItem(SEEN_KEY); } catch { return null; } }
export function markDocumentsSeen(at: string | null) { try { if (at) localStorage.setItem(SEEN_KEY, at); } catch { /* */ } }
