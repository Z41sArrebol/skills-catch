import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = path.join(root, "node_modules", "@neaticons", "react", "dist", "rounded-stroke", "icons");

const wanted = [
  "compass", "globe", "search", "code", "edit", "file-text", "table", "chart-bar", "palette",
  "image", "link", "shield", "book-open", "star", "arrow-up-right", "arrow-right", "close",
  "copy", "check", "refresh", "sliders", "clock", "user", "terminal", "layers",
  "filter", "download", "external-link", "message-circle", "thumbs-up", "bookmark",
  "lightning", "package", "folder", "git-branch", "chevron-right", "sparkles", "alert-triangle",
  "grid", "list", "brain", "wrench", "lock", "eye", "menu"
  , "verified", "alert-circle", "flag", "files", "check-circle", "share", "bug", "info-circle", "chevron-down", "tag", "inbox", "activity", "archive", "send", "trash", "arrow-left"
];

const escapeXml = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function renderNode([tag, props]) {
  const attrs = Object.entries(props || {})
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}="${escapeXml(v)}"`)
    .join(" ");
  return `<${tag} ${attrs}/>`;
}

function renderSpec(name, spec) {
  const maskDefs = (spec.m || [])
    .map((nodes, i) => `<mask id="${name}-m${i}" maskUnits="userSpaceOnUse" x="-2" y="-2" width="28" height="28"><rect x="-2" y="-2" width="28" height="28" fill="#fff"/>${nodes.map(renderNode).join("")}</mask>`)
    .join("");
  const body = spec.l
    .map(([nodes, mi]) => (mi < 0 ? `<g>${nodes.map(renderNode).join("")}</g>` : `<g mask="url(#${name}-m${mi})">${nodes.map(renderNode).join("")}</g>`))
    .join("");
  return { body: (maskDefs ? `<defs>${maskDefs}</defs>` : "") + body, hasMask: (spec.m || []).length > 0 };
}

const result = {};
for (const name of wanted) {
  const file = path.join(iconsDir, `${name}.js`);
  if (!fs.existsSync(file)) continue;
  const src = fs.readFileSync(file, "utf8");
  const match = src.match(/createIcon\([^,]+,\s*(\{.*\})\)\s*$/m);
  if (!match) continue;
  const spec = JSON.parse(match[1]);
  result[name] = renderSpec(name, spec);
}

const out = `window.NEAT_ICONS = ${JSON.stringify(result)};\n` +
`window.neatIcon = function(name, size) {\n` +
`  var item = window.NEAT_ICONS[name] || window.NEAT_ICONS["compass"];\n` +
`  var s = size || 18;\n` +
`  return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="display:inline-block;vertical-align:middle;flex:none">' + item.body + '</svg>';\n` +
`};\n`;

fs.writeFileSync(path.join(root, "public", "icons-data.js"), out);
console.log(`Synced ${Object.keys(result).length} icons from @neaticons/react`);
