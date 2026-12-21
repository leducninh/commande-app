// lib/flowContext.ts
// Session + toasts accessibles partout (fourni par app/page.tsx) : sert à la
// pastille réseau affichée à gauche du bouton Déconnexion de chaque écran.
import { createContext } from "react";
import type * as odoo from "@/lib/odoo";

export interface FlowCtx {
  session: odoo.OdooSession;
  toast: (msg: string, type?: "success" | "error" | "info") => void;
}
export const FlowContext = createContext<FlowCtx | null>(null);
