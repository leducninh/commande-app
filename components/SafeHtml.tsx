"use client";
// Affichage d'un champ HTML venu d'Odoo (notes DC) SANS dangerouslySetInnerHTML :
// le HTML est relu et reconstruit en éléments React, en ne gardant qu'une liste
// blanche de balises (gras, italique, souligné, surligné, listes, paragraphes).
// Aucun attribut n'est repris, sauf la couleur de fond / de texte d'un <span>
// ou <font> (surlignage), et seulement si c'est une couleur simple.
import React from "react";

const KEEP: Record<string, string> = {
  b: "strong", strong: "strong", i: "em", em: "em", u: "u", mark: "mark",
  p: "p", div: "div", br: "br", ul: "ul", ol: "ol", li: "li", span: "span", font: "span",
  h1: "strong", h2: "strong", h3: "strong", h4: "strong",
};
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|[a-z]+)$/i;

function styleOf(el: Element): React.CSSProperties | undefined {
  const st = (el as HTMLElement).style;
  const out: React.CSSProperties = {};
  const bg = st?.backgroundColor?.trim();
  const fg = (st?.color || el.getAttribute("color") || "").trim();
  if (bg && COLOR.test(bg)) out.backgroundColor = bg;
  if (fg && COLOR.test(fg)) out.color = fg;
  if (st?.fontWeight && /^(bold|[6-9]00)$/.test(st.fontWeight)) out.fontWeight = 700;
  return Object.keys(out).length ? out : undefined;
}

function toReact(node: Node, key: string): React.ReactNode {
  if (node.nodeType === 3) return node.textContent;
  if (node.nodeType !== 1) return null;
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === "script" || tag === "style") return null;
  const kids = Array.from(el.childNodes).map((c, i) => toReact(c, `${key}.${i}`));
  const to = KEEP[tag];
  if (!to) return <React.Fragment key={key}>{kids}</React.Fragment>;
  if (to === "br") return <br key={key} />;
  const style = styleOf(el);
  const base: React.CSSProperties | undefined = to === "p" ? { margin: "0 0 4px" } : to === "mark" ? { background: "#fef08a", padding: "0 2px" } : undefined;
  return React.createElement(to, { key, style: base || style ? { ...base, ...style } : undefined }, ...kids);
}

export default function SafeHtml({ html, style }: { html: string; style?: React.CSSProperties }) {
  if (typeof window === "undefined" || !html) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  return <div style={style}>{Array.from(doc.body.childNodes).map((n, i) => toReact(n, String(i)))}</div>;
}
