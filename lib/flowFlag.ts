// lib/flowFlag.ts
// Case Studio « Flow » (sale.order.x_studio_flow) : cochée sur chaque devis créé
// depuis l'app (commandes ET BC de reprise des périmés), si elle existe dans
// cette base — badge « Flow » sur le devis (module OCR).
import * as odoo from "@/lib/odoo";

export const FLOW_FIELD = "x_studio_flow";
let _flowField: Promise<boolean> | null = null;
export function hasFlowField(session: odoo.OdooSession): Promise<boolean> {
  if (!_flowField) _flowField = odoo.callMethod(session, "sale.order", "fields_get", [[FLOW_FIELD]], { attributes: ["type"] })
    .then((f: any) => !!f?.[FLOW_FIELD])
    .catch(e => { _flowField = null; if (odoo.isNetworkError(e)) throw e; return false; });
  return _flowField;
}
