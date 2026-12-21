// lib/calendar.ts
// RDV d'une journée donnée. Un déplacement (RDV « journée entière » d'Odoo,
// allday) couvre chaque jour de start_date à stop_date ; les autres RDV ne
// comptent que le jour de leur début.
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function eventOnDay(e: any, d: Date): boolean {
  const day = ymd(d);
  if (e?.allday && e.start_date) return e.start_date <= day && day <= (e.stop_date || e.start_date);
  return ymd(new Date(String(e.start).replace(" ", "T") + "Z")) === day;
}

export const ALLDAY_FIELDS = ["allday", "start_date", "stop_date"];

// Palette Odoo (o_color_1 … o_color_11) des étiquettes de RDV (calendar.event.type.color).
export const ODOO_COLORS: Record<number, string> = {
  1: "#F06050", 2: "#F4A460", 3: "#F7CD1F", 4: "#6CC1ED", 5: "#814968", 6: "#EB7E7F",
  7: "#2C8397", 8: "#475577", 9: "#D6145F", 10: "#30C381", 11: "#9365B8",
};

// Client lié au RDV (« document lié » d'Odoo, posé par AppointmentModal).
// res_model peut revenir vide quand Odoo ne garde que res_model_id : un res_id
// seul vient alors forcément de l'app, qui ne lie que des fiches client.
export function linkedPartnerId(e: any): number | null {
  const id = Number(e?.res_id) || 0;
  return id > 0 && (!e?.res_model || e.res_model === "res.partner") ? id : null;
}
