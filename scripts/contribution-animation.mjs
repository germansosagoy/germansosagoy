#!/usr/bin/env node
// Genera un SVG animado del gráfico de contribuciones de GitHub con un
// personaje que salta de semana en semana. La animación es SMIL puro
// (<animate>/<animateTransform>), así funciona dentro de un README de GitHub,
// donde no se ejecuta JavaScript.
//
// Uso:
//   GITHUB_TOKEN=... node scripts/contribution-animation.mjs --user <login> [--out dist]
//   node scripts/contribution-animation.mjs --mock            # datos de prueba, sin red
//
// Genera <out>/contribution-animation-dark.svg y <out>/contribution-animation-light.svg

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

// ---------- Configuración ----------

const CELL = 10; // tamaño de cada día
const GAP = 4; // separación entre días
const STEP = CELL + GAP;
const PAD_X = 8;
const LABEL_BASELINE = 14; // contador de contribuciones, arriba a la izquierda
const LABEL_SIZE = 14;
const LABEL_FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const GRID_TOP = 46; // deja lugar para el contador y para que el personaje salte sin taparlo
const PAD_BOTTOM = 8;

const AIR = 0.65; // fracción de cada segmento que el personaje está en el aire
const JUMP = 10; // altura del salto por encima de la celda más alta (px)
const DIP = 2; // cuánto se hunde la celda al aterrizar (px)
const DIP_DOWN = 0.06; // momento del hundimiento (fracción de segmento tras aterrizar)
const DIP_UP = 0.3; // momento en que vuelve a su lugar
const FLASH_IN = 0.04; // cuánto tarda la celda en iluminarse
const FLASH_OUT = 1.4; // cuánto tarda en volver a su color
const PAUSE_SEGMENTS = 2; // pausa al final antes de repetir

const EASE_OUT = "0.2 0.6 0.5 1"; // subida: frena al llegar arriba
const EASE_IN = "0.5 0 0.8 0.4"; // caída: acelera al bajar
const LINEAR = "0 0 1 1";

const LEVELS = ["NONE", "FIRST_QUARTILE", "SECOND_QUARTILE", "THIRD_QUARTILE", "FOURTH_QUARTILE"];

const THEMES = {
  dark: {
    levels: ["#161b22", "#0e4429", "#006d32", "#26a641", "#39d353"],
    flash: "#ffd33d",
    mate: {
      s: "#c9d1d9", // bombilla
      v: "#b1bac4", // virola (borde de metal)
      y: "#7fb236", // yerba
      b: "#c27a3a", // calabaza
      d: "#8a4b1c", // base
      w: "#ffffff", // ojos
      k: "#24140a", // pupilas y boca
      c: "#f08c7f", // cachetes
    },
    text: "#f0f6fc",
    textMuted: "#9198a1",
  },
  light: {
    levels: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
    flash: "#f2b705",
    mate: {
      s: "#8c959f",
      v: "#afb8c1",
      y: "#6a9a2a",
      b: "#b0692c",
      d: "#7a4012",
      w: "#ffffff",
      k: "#2b1a0e",
      c: "#e8796b",
    },
    text: "#1f2328",
    textMuted: "#59636e",
  },
};

// Personaje: un mate con carita (pixel art). La base queda en y = 0 y está centrado en x = 0.
// Las letras son claves de THEMES[*].mate; "." es transparente.
const SPRITE = [
  "........s..",
  ".......s...",
  "......s....",
  "..yyysyyy..",
  ".vvvvvvvvv.",
  ".bbbbbbbbb.",
  "bbwkbbbwkbb",
  "bbbbbbbbbbb",
  "bcbkbbbkbcb",
  "bbbbkkkbbbb",
  ".bbbbbbbbb.",
  "..ddddddd..",
];
const PIXEL = 1.4;

// ---------- Datos ----------

async function fetchWeeks(user, token) {
  const query = `query($login: String!) {
    user(login: $login) {
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks { contributionDays { weekday contributionCount contributionLevel } }
        }
      }
    }
  }`;
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "contribution-animation",
    },
    body: JSON.stringify({ query, variables: { login: user } }),
  });
  if (!res.ok) throw new Error(`La API de GitHub respondió ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join("; "));
  const cal = json.data?.user?.contributionsCollection?.contributionCalendar;
  if (!cal) throw new Error(`No se encontró el usuario "${user}"`);
  return {
    total: cal.totalContributions,
    weeks: cal.weeks.map((w) =>
      w.contributionDays.map((d) => ({
        weekday: d.weekday,
        count: d.contributionCount,
        level: Math.max(0, LEVELS.indexOf(d.contributionLevel)),
      })),
    ),
  };
}

function mockWeeks() {
  // Generador pseudoaleatorio con semilla fija para que el resultado sea estable.
  let seed = 42;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const weeks = [];
  let total = 0;
  for (let w = 0; w < 53; w++) {
    const days = [];
    const lastDay = w === 52 ? 2 : 6; // la última semana suele estar incompleta
    for (let d = 0; d <= lastDay; d++) {
      const r = rand();
      const count = r < 0.55 ? 0 : Math.floor((r - 0.55) * 30);
      const level = count === 0 ? 0 : Math.min(4, 1 + Math.floor(count / 4));
      total += count;
      days.push({ weekday: d, count, level });
    }
    weeks.push(days);
  }
  return { total, weeks };
}

// Día donde aterriza el personaje: el de más contribuciones de la semana.
// En empate gana el de más abajo; si la semana está vacía, el último día.
function pickDay(days) {
  let best = days[days.length - 1];
  for (const d of days) if (d.count > 0 && d.count >= best.count) best = d;
  return best;
}

// ---------- Helpers SVG ----------

const num = (n) => String(+n.toFixed(2));
const time = (t) => String(+t.toFixed(5));

// Ordena keyframes, los limita a [0, 1], quita duplicados y agrega los extremos.
function normalize(frames) {
  const out = [];
  for (const k of frames) {
    const t = Math.min(1, Math.max(0, k.t));
    const prev = out.at(-1);
    if (prev && Math.abs(prev.t - t) < 1e-9 && prev.v === k.v) continue;
    out.push({ ...k, t: prev ? Math.max(prev.t, t) : t });
  }
  if (out[0].t !== 0) out.unshift({ t: 0, v: out[0].v });
  if (out.at(-1).t !== 1) out.push({ t: 1, v: out.at(-1).v });
  return out;
}

function anim({ tag = "animateTransform", attr = "transform", type, frames, dur, spline = false }) {
  const f = normalize(frames);
  const parts = [
    `attributeName="${attr}"`,
    type && `type="${type}"`,
    `dur="${dur}"`,
    `repeatCount="indefinite"`,
    `keyTimes="${f.map((k) => time(k.t)).join(";")}"`,
    `values="${f.map((k) => k.v).join(";")}"`,
  ];
  if (spline) {
    parts.push(`calcMode="spline"`, `keySplines="${f.slice(1).map((k) => k.s ?? LINEAR).join(";")}"`);
  }
  return `<${tag} ${parts.filter(Boolean).join(" ")}/>`;
}

function sprite(theme) {
  const colors = theme.mate;
  const w = SPRITE[0].length * PIXEL;
  const h = SPRITE.length * PIXEL;
  let out = "";
  SPRITE.forEach((row, r) => {
    [...row].forEach((ch, c) => {
      if (!colors[ch]) return;
      out += `<rect x="${num(c * PIXEL - w / 2)}" y="${num(r * PIXEL - h)}" width="${PIXEL}" height="${PIXEL}" fill="${colors[ch]}"/>`;
    });
  });
  return out;
}

// ---------- Construcción ----------

function buildSvg({ weeks, total }, theme, hopSeconds) {
  const n = weeks.length;
  const width = PAD_X * 2 + n * STEP - GAP;
  const gridTop = GRID_TOP;
  const gridBottom = gridTop + 7 * STEP - GAP;
  const height = gridBottom + PAD_BOTTOM;
  const cellX = (w) => PAD_X + w * STEP;
  const cellY = (weekday) => gridTop + weekday * STEP;

  // Un segmento por salto: entrada + una semana cada uno + salida + pausa.
  const segments = n + 1 + PAUSE_SEGMENTS;
  const seg = 1 / segments;
  const dur = `${num(segments * hopSeconds)}s`;

  const targets = weeks.map((days, w) => {
    const day = pickDay(days);
    return { w, day, x: cellX(w) + CELL / 2, y: cellY(day.weekday) };
  });
  const points = [{ x: -12, y: gridBottom }, ...targets, { x: width + 12, y: gridBottom }];

  const xFrames = [];
  const yFrames = [];
  const scaleFrames = [];
  const landedAt = new Map(); // semana -> instante de aterrizaje

  for (let k = 1; k < points.length; k++) {
    const from = points[k - 1];
    const to = points[k];
    const t0 = (k - 1) * seg; // despegue
    const tApex = t0 + (AIR * seg) / 2;
    const tLand = t0 + AIR * seg;
    const t1 = k * seg; // fin del segmento
    const apex = Math.min(from.y, to.y) - JUMP;

    xFrames.push(
      { t: t0, v: `${num(from.x)} 0` },
      { t: tLand, v: `${num(to.x)} 0` },
      { t: t1, v: `${num(to.x)} 0` },
    );
    yFrames.push(
      { t: t0, v: `0 ${num(from.y)}` },
      { t: tApex, v: `0 ${num(apex)}`, s: EASE_OUT },
      { t: tLand, v: `0 ${num(to.y)}`, s: EASE_IN },
      { t: tLand + DIP_DOWN * seg, v: `0 ${num(to.y + DIP)}` },
      { t: tLand + DIP_UP * seg, v: `0 ${num(to.y)}` },
      { t: t1, v: `0 ${num(to.y)}` },
    );
    scaleFrames.push(
      { t: t0, v: "1 1" },
      { t: t0 + 0.12 * seg, v: "0.9 1.12" }, // se estira al despegar
      { t: tApex, v: "1 1" },
      { t: tLand, v: "1 1" },
      { t: tLand + DIP_DOWN * seg, v: "1.2 0.8" }, // se aplasta al aterrizar
      { t: tLand + DIP_UP * seg, v: "1 1" },
      { t: t1, v: "1 1" },
    );
    if (to.w !== undefined) landedAt.set(to.w, tLand);
  }

  let cells = "";
  weeks.forEach((days, w) => {
    for (const d of days) {
      const fill = theme.levels[d.level];
      const attrs = `x="${cellX(w)}" y="${cellY(d.weekday)}" width="${CELL}" height="${CELL}" rx="2" fill="${fill}"`;
      if (targets[w].day !== d) {
        cells += `<rect ${attrs}/>`;
        continue;
      }
      const tl = landedAt.get(w);
      cells +=
        `<rect ${attrs}>` +
        anim({
          tag: "animate",
          attr: "fill",
          dur,
          frames: [
            { t: tl, v: fill },
            { t: tl + FLASH_IN * seg, v: theme.flash },
            { t: tl + FLASH_OUT * seg, v: fill },
          ],
        }) +
        anim({
          type: "translate",
          dur,
          frames: [
            { t: tl, v: "0 0" },
            { t: tl + DIP_DOWN * seg, v: `0 ${DIP}` },
            { t: tl + DIP_UP * seg, v: "0 0" },
          ],
        }) +
        `</rect>`;
    }
  });

  const totalText = total.toLocaleString("en-US");
  const label = `Contribution graph (${totalText} contributions in the last year) with a mate hopping across it`;
  const counter =
    `<text x="${PAD_X}" y="${LABEL_BASELINE}" font-family="${LABEL_FONT}" font-size="${LABEL_SIZE}" fill="${theme.textMuted}">` +
    `<tspan font-weight="600" fill="${theme.text}">${totalText}</tspan> contributions in the last year</text>`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}">` +
    `<title>${label}</title>` +
    counter +
    `<g>${cells}</g>` +
    `<g>${anim({ type: "translate", dur, frames: xFrames })}` +
    `<g>${anim({ type: "translate", dur, frames: yFrames, spline: true })}` +
    `<g shape-rendering="crispEdges">${anim({ type: "scale", dur, frames: scaleFrames })}${sprite(theme)}</g>` +
    `</g></g></svg>\n`
  );
}

// ---------- CLI ----------

async function main() {
  const { values: args } = parseArgs({
    options: {
      user: { type: "string" },
      out: { type: "string", default: "dist" },
      mock: { type: "boolean", default: false },
      "hop-seconds": { type: "string", default: "0.45" },
    },
  });

  const hopSeconds = Number(args["hop-seconds"]);
  if (!(hopSeconds > 0)) throw new Error("--hop-seconds tiene que ser un número mayor que 0");

  let data;
  if (args.mock) {
    data = mockWeeks();
  } else {
    if (!args.user) throw new Error("Falta --user <login> (o usá --mock para datos de prueba)");
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (!token) throw new Error("Falta la variable de entorno GITHUB_TOKEN");
    data = await fetchWeeks(args.user, token);
  }

  await mkdir(args.out, { recursive: true });
  for (const [name, theme] of Object.entries(THEMES)) {
    const file = join(args.out, `contribution-animation-${name}.svg`);
    await writeFile(file, buildSvg(data, theme, hopSeconds));
    console.log(`✔ ${file}`);
  }
}

main().catch((err) => {
  console.error(`✖ ${err.message}`);
  process.exit(1);
});
