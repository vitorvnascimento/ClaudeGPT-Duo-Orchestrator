// Generates the README illustrations in docs/assets/ (plain SVG, system fonts, no scripts).
// Run: node scripts/readme-art.mjs
import { mkdirSync, writeFileSync } from "node:fs";

const OUT = new URL("../docs/assets/", import.meta.url);
mkdirSync(OUT, { recursive: true });

const C = { bg: "#142338", grid: "#1A2C46", line: "#2F4566", text: "#EAF0F8", muted: "#9AABC4",
  claude: "#F2B544", codex: "#3CCBD6", gemini: "#A99BFF", ok: "#5FD39A" };
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const svg = (w, h, body, title) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>.s{font-family:${FONT}}.m{font-family:${MONO}}</style>
${body}
</svg>
`;
const text = (x, y, s, { size = 16, fill = C.text, weight = 400, cls = "s", anchor = "start" } = {}) =>
  `<text x="${x}" y="${y}" class="${cls}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(s)}</text>`;
const lines = (x, y, arr, opts = {}, gap = 22) => arr.map((s, i) => text(x, y + i * gap, s, opts)).join("\n");
const panel = (w, h) => `<defs><pattern id="g" width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32 0H0V32" fill="none" stroke="${C.grid}" stroke-width="1"/></pattern></defs>
<rect width="${w}" height="${h}" rx="20" fill="${C.bg}"/><rect width="${w}" height="${h}" rx="20" fill="url(#g)"/>`;
const check = (cx, cy, r = 11) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.ok}"/><path d="M${cx - r * 0.45} ${cy}l${r * 0.32} ${r * 0.34} ${r * 0.6}-${r * 0.68}" fill="none" stroke="${C.bg}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;

// Hero: brain -> duo gate -> executors, every result returns through the gate and gets checked.
function hero() {
  const W = 1280, H = 420, gx = 930;
  const ex = [["Codex", C.codex, 118], ["Claude", C.claude, 210], ["Gemini", C.gemini, 302]];
  const node = (x, y, w, label, sub, color) => `<rect x="${x}" y="${y - 30}" width="${w}" height="60" rx="14" fill="${C.bg}" stroke="${color}" stroke-width="2"/>
<circle cx="${x + 24}" cy="${y}" r="7" fill="${color}"/>${text(x + 42, y + (sub ? -3 : 6), label, { size: 19, weight: 600 })}${sub ? text(x + 42, y + 17, sub, { size: 13, fill: C.muted, cls: "m" }) : ""}`;
  const wires = ex.map(([, color, y]) => `<path d="M842 210 C${gx - 40} 210 ${gx - 40} ${y} ${gx} ${y} L1010 ${y}" fill="none" stroke="${color}" stroke-width="2.5" stroke-dasharray="7 6" opacity="0.9"/>${check(gx, y)}`).join("\n");
  return svg(W, H, `${panel(W, H)}
${text(64, 112, "duo-orchestrator", { size: 18, fill: C.muted, cls: "m" })}
${text(60, 182, "Duo Orchestrator", { size: 66, weight: 700 })}
${text(64, 222, "ClaudeGPT · by Fusic", { size: 22, fill: C.muted })}
<rect x="64" y="270" width="470" height="52" rx="12" fill="#0F1C2E" stroke="${C.line}"/>
${text(86, 303, "$ duo delegate --request task.json", { size: 18, fill: C.codex, cls: "m" })}
${text(64, 366, "Claude Code  +  Codex  +  Gemini", { size: 17, fill: C.muted })}
${node(640, 210, 200, "Claude Code", "or Codex", C.claude)}
<rect x="${gx - 6}" y="70" width="12" height="280" rx="6" fill="${C.line}"/>
${text(gx, 56, "duo", { size: 16, fill: C.ok, cls: "m", anchor: "middle", weight: 700 })}
${wires}
${ex.map(([n, c, y]) => node(1010, y, 210, n, "", c)).join("\n")}`, "Duo Orchestrator: Claude Code, Codex and Gemini through one verifying bridge");
}

const L = {
  en: {
    flow: ["How a task moves",
      [["You ask", ["Talk to Claude Code or Codex", "as usual. They are the brain."]],
       ["Best model", ["duo recommend picks the model", "from your project's history."]],
       ["Contained work", ["The executor works within", "sandbox and permission limits."]],
       ["Checked result", ["duo checks files and scope,", "plus tests if requested."]]]],
    safe: ["Layers every delegation passes through",
      [["Your login", ["Subscription only.", "No API keys."]],
       ["Scope", ["No .env, keys", "or .git."]],
       ["No shell", ["Fixed arguments,", "timeouts."]],
       ["Write limits", ["Sandbox or permission", "rules; worktree", "on request."]],
       ["Verification", ["Real diff; your", "tests when the", "request lists them."]],
       ["Clean logs", ["Secrets redacted,", "kept on disk."]]]],
  },
  pt: {
    flow: ["Como uma tarefa anda",
      [["Você pede", ["Fale com o Claude Code ou o", "Codex como sempre (o cérebro)."]],
       ["Melhor modelo", ["O duo recommend escolhe pelo", "histórico do seu projeto."]],
       ["Trabalho contido", ["O executor trabalha dentro de", "limites de sandbox e permissão."]],
       ["Resultado conferido", ["O duo confere arquivos, escopo", "e testes, se pedidos."]]]],
    safe: ["Camadas por onde toda delegação passa",
      [["Seu login", ["Só assinatura.", "Sem chave de API."]],
       ["Escopo", ["Sem .env, chaves", "nem .git."]],
       ["Sem shell", ["Argumentos fixos,", "tempo limite."]],
       ["Limite de escrita", ["Sandbox ou regras", "de permissão;", "worktree se pedir."]],
       ["Verificação", ["Diff real; seus", "testes quando o", "pedido inclui."]],
       ["Logs limpos", ["Segredos ocultos,", "tudo local."]]]],
  },
  es: {
    flow: ["Cómo avanza una tarea",
      [["Tú pides", ["Habla con Claude Code o Codex", "como siempre (el cerebro)."]],
       ["Mejor modelo", ["duo recommend elige según el", "historial de tu proyecto."]],
       ["Trabajo contenido", ["El ejecutor trabaja dentro de", "límites de sandbox y permisos."]],
       ["Resultado revisado", ["duo revisa archivos, alcance", "y pruebas, si se piden."]]]],
    safe: ["Capas por las que pasa cada delegación",
      [["Tu sesión", ["Solo suscripción.", "Sin claves de API."]],
       ["Alcance", ["Sin .env, claves", "ni .git."]],
       ["Sin shell", ["Argumentos fijos,", "tiempo límite."]],
       ["Límite de escritura", ["Sandbox o reglas", "de permiso;", "worktree si lo pides."]],
       ["Verificación", ["Diff real; tus", "pruebas si el", "pedido las incluye."]],
       ["Registros limpios", ["Secretos ocultos,", "todo local."]]]],
  },
};
const STEP_COLORS = [C.claude, C.codex, C.gemini, C.ok];

function flow([title, steps]) {
  const W = 1280, H = 250, w = 270, gap = 26, x0 = 52;
  const body = steps.map(([name, desc], i) => {
    const x = x0 + i * (w + gap), c = STEP_COLORS[i];
    const arrow = i < steps.length - 1 ? `<path d="M${x + w + 4} 140h${gap - 10}" stroke="${C.muted}" stroke-width="2"/><path d="M${x + w + gap - 8} 134l7 6-7 6" fill="none" stroke="${C.muted}" stroke-width="2"/>` : "";
    return `<rect x="${x}" y="70" width="${w}" height="140" rx="14" fill="#0F1C2E" stroke="${c}" stroke-width="2"/>
<circle cx="${x + 30}" cy="104" r="15" fill="${c}"/>${text(x + 30, 110, String(i + 1), { size: 16, weight: 700, fill: C.bg, anchor: "middle" })}
${text(x + 56, 111, name, { size: 19, weight: 600 })}
${lines(x + 20, 156, desc, { size: 15, fill: C.muted })}${arrow}`;
  }).join("\n");
  return svg(W, H, `${panel(W, H)}\n${text(52, 46, title, { size: 20, weight: 600 })}\n${body}`, title);
}

function safety([title, layers]) {
  const W = 1280, H = 300, step = 192;
  const gates = layers.map(([name, desc], i) => {
    const x = W / 2 - ((layers.length - 1) * step) / 2 + i * step;
    return `<rect x="${x - 5}" y="78" width="10" height="84" rx="5" fill="${C.ok}" opacity="0.85"/>${check(x, 120, 12)}
${text(x, 200, name, { size: 17, weight: 600, anchor: "middle" })}
${lines(x, 226, desc, { size: 14, fill: C.muted, anchor: "middle" }, 20)}`;
  }).join("\n");
  return svg(W, H, `${panel(W, H)}\n${text(52, 46, title, { size: 20, weight: 600 })}
<path d="M40 120H1240" stroke="${C.codex}" stroke-width="3" stroke-dasharray="10 8"/>
${gates}`, title);
}

// Language buttons: a small drawn flag (emoji flags do not render on Windows) and the language name.
const FLAGS = {
  en: `${Array.from({ length: 13 }, (_, i) => `<rect y="${(i * 18) / 13}" width="28" height="${18 / 13}" fill="${i % 2 ? "#FFFFFF" : "#B22234"}"/>`).join("")}<rect width="12" height="${(18 / 13) * 7}" fill="#3C3B6E"/>${[[2.5, 2], [6, 2], [9.5, 2], [4.2, 4.8], [7.8, 4.8], [2.5, 7.6], [6, 7.6], [9.5, 7.6]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="0.75" fill="#FFF"/>`).join("")}`,
  pt: `<rect width="28" height="18" fill="#009C3B"/><path d="M14 2L26 9 14 16 2 9Z" fill="#FFDF00"/><circle cx="14" cy="9" r="4.6" fill="#002776"/><path d="M9.6 8.2C12.5 7.4 16 7.8 18.5 9.6" stroke="#FFF" stroke-width="0.9" fill="none"/>`,
  es: `<rect width="28" height="18" fill="#AA151B"/><rect y="4.5" width="28" height="9" fill="#F1BF00"/>`,
};
const NAMES = { en: "English", pt: "Português", es: "Español" };
function button(lang) {
  const W = 172, H = 44;
  return svg(W, H, `<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="21" fill="${C.bg}" stroke="${C.line}" stroke-width="2"/>
<clipPath id="f"><rect width="28" height="18" rx="3"/></clipPath>
<g transform="translate(16 13)"><g clip-path="url(#f)">${FLAGS[lang]}</g></g>
<rect x="16" y="13" width="28" height="18" rx="3" fill="none" stroke="#FFFFFF" stroke-opacity="0.25"/>
${text(56, 28, NAMES[lang], { size: 16, weight: 600 })}`, NAMES[lang]);
}

const write = (name, s) => writeFileSync(new URL(name, OUT), s);
write("hero.svg", hero());
for (const lang of ["en", "pt", "es"]) {
  write(`flow-${lang}.svg`, flow(L[lang].flow));
  write(`safety-${lang}.svg`, safety(L[lang].safe));
  write(`lang-${lang}.svg`, button(lang));
}
console.log("ok");
