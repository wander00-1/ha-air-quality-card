'use strict';

// ── Pure helpers (module scope so the unit tests can require them) ─────────────

// Only entity-id config keys point at hass.states; other string values (name,
// tile labels, units, device_id) would compare states[undefined] and never
// signal a change — filtering by key keeps the intent explicit and avoids
// future collisions if a non-entity string ever equalled a real entity id.
function watchedEntityIds(config) {
  return Object.entries(config)
    .filter(([k, v]) => k.endsWith('_entity') && typeof v === 'string' && v)
    .map(([, v]) => v);
}

// HA hands us a fresh state object whenever an entity changes, so a reference
// compare is enough. A missing previous hass (first paint) always counts as
// changed.
function hassStatesChanged(ids, newHass, oldHass) {
  return !oldHass || ids.some(id => newHass.states[id] !== oldHass.states[id]);
}

// Which optional sections are visible. The gauge defaults to on (only an
// explicit `show_gauge: false` hides it). The top row holds the gauge and the
// climate block, so it drops out entirely when neither is present rather than
// leaving an empty gap above the tiles. The AQI scale controls only affect the
// gauge, so the editor hides them along with it.
function layoutFlags(config) {
  const c = config || {};
  const showGauge   = c.show_gauge !== false;
  const hasClimate  = !!(c.temperature_entity || c.humidity_entity);
  return {
    showGauge,
    hasClimate,
    showTop:        showGauge || hasClimate,
    showAqiScale:   showGauge && !!c.aqi_entity,
  };
}

// ── Built-in graphs (replace mini-graph-card) ────────────────────────────────
// History arrives from HA's `history/stream` websocket subscription, the same
// one HA's own sensor card uses. With minimal_response each state is
// { s: state, lu: last_updated (epoch seconds), lc?: last_changed }.

const GRAPH_HOURS   = 24;
const GRAPH_BUCKETS = 24;   // one averaged point per hour, smoothed into a curve
const GRAPH_PAD     = 3;    // keep the line off the top and bottom edges
const SERIES_XS     = seriesXs(GRAPH_BUCKETS);

// Every entity that gets a graph: each tile's entity plus temperature/humidity.
// Sorted so the subscription key only changes when the set of entities does.
function graphEntityIds(config) {
  const c = config || {};
  const ids = sortedTiles(c).map(t => c[t.cfgKey]);
  ids.push(c.temperature_entity, c.humidity_entity);
  return [...new Set(ids.filter(id => typeof id === 'string' && id))].sort();
}

// Merge one stream message into the combined history, mirroring HA frontend's
// HistoryStream.processMessage: the first message is the 24h backfill, later
// ones carry new states. States older than the cutoff are dropped, but the last
// expired one is kept and moved to the cutoff so the line starts at the window
// edge with the value that was current then. Never mutates its inputs.
function mergeHistory(combined, message, purgeBefore) {
  const incoming = message?.states || {};
  if (!combined || !Object.keys(combined).length) return { ...incoming };
  if (!Object.keys(incoming).length) return combined;
  const out = {};
  for (const id of new Set([...Object.keys(combined), ...Object.keys(incoming)])) {
    let states = [...(combined[id] || []), ...(incoming[id] || [])];
    if (combined[id]?.length && incoming[id]?.length && incoming[id][0].lu < combined[id][combined[id].length - 1].lu) {
      states.sort((a, b) => a.lu - b.lu);
    }
    if (purgeBefore != null && combined[id]) {
      const kept = states.filter(s => s.lu >= purgeBefore);
      const expired = states.filter(s => s.lu < purgeBefore);
      if (expired.length && !(kept.length && kept[0].lu === purgeBefore)) {
        kept.unshift({ s: expired[expired.length - 1].s, lu: purgeBefore });
      }
      states = kept;
    }
    out[id] = states;
  }
  return out;
}

// Average a step-function history into n buckets between start and end (epoch
// seconds). Each state holds until the next one, so values are weighted by how
// long they lasted. Non-numeric states (unavailable, unknown) leave gaps; a
// bucket with no numeric time at all is null.
function bucketSeries(states, start, end, n) {
  const width = (end - start) / n;
  const sum = new Array(n).fill(0), cover = new Array(n).fill(0);
  if (!(width > 0) || !Array.isArray(states)) return new Array(n).fill(null);
  for (let i = 0; i < states.length; i++) {
    const v = parseFloat(states[i].s);
    if (!Number.isFinite(v)) continue;
    let t0 = Math.max(states[i].lu, start);
    const t1 = Math.min(i + 1 < states.length ? states[i + 1].lu : end, end);
    let b = Math.floor((t0 - start) / width);
    while (t0 < t1 && b < n) {
      const seg = Math.min(t1, start + (b + 1) * width) - t0;
      if (seg > 0) { sum[b] += v * seg; cover[b] += seg; t0 += seg; }
      b++;
    }
  }
  return sum.map((s, b) => (cover[b] > 0 ? s / cover[b] : null));
}

// The numeric value in effect at time t (the last state at or before t), or
// null if there is none or it isn't a number (unavailable, unknown).
function valueAt(states, t) {
  let v = null;
  for (const st of states || []) {
    if (st.lu > t) break;
    const n = parseFloat(st.s);
    v = Number.isFinite(n) ? n : null;
  }
  return v;
}

// What a graph draws: the value 24 hours ago at the left edge, each hourly
// average at the middle of its hour, and the latest value at "now". Without
// the end point the right edge would show the last hour's average, which can
// be a different colour from the tile's current reading. Pairs with
// seriesXs(n) for the x positions.
function graphSeries(states, start, end, n) {
  return [valueAt(states, start), ...bucketSeries(states, start, end, n), valueAt(states, end)];
}

// x positions (0 to 1) for graphSeries: edges at 0 and 1, buckets at their middle.
function seriesXs(n) {
  return [0, ...Array.from({ length: n }, (_, i) => (i + 0.5) / n), 1];
}

// Min/max of the non-null values. A flat line has no range, so it's widened:
// a flat zero sits on the bottom edge (it reads as "nothing", which is true),
// any other flat value sits mid-height.
function seriesRange(values) {
  const nums = values.filter(v => v !== null && Number.isFinite(v));
  if (!nums.length) return null;
  let lo = Math.min(...nums), hi = Math.max(...nums);
  if (hi - lo < 1e-9) {
    if (Math.abs(lo) < 1e-9) return { lo: 0, hi: 1 };
    const d = Math.abs(lo) * 0.1; lo -= d; hi += d;
  }
  return { lo, hi };
}

function valueToY(v, lo, hi, height, pad = GRAPH_PAD) {
  return height - pad - ((v - lo) / (hi - lo)) * (height - 2 * pad);
}

const r2 = v => Math.round(v * 100) / 100;

// Smooth path through points using monotone cubic interpolation
// (Fritsch–Carlson), so the curve never overshoots the data: no dips below
// zero or bumps above a peak that never happened.
function monotonePath(pts) {
  if (pts.length === 1) return `M${r2(pts[0].x - 0.5)},${r2(pts[0].y)}H${r2(pts[0].x + 0.5)}`;
  const n = pts.length, m = [], t = new Array(n);
  for (let k = 0; k < n - 1; k++) m.push((pts[k + 1].y - pts[k].y) / (pts[k + 1].x - pts[k].x));
  t[0] = m[0]; t[n - 1] = m[n - 2];
  for (let k = 1; k < n - 1; k++) t[k] = m[k - 1] * m[k] <= 0 ? 0 : (m[k - 1] + m[k]) / 2;
  for (let k = 0; k < n - 1; k++) {
    if (m[k] === 0) { t[k] = 0; t[k + 1] = 0; continue; }
    const a = t[k] / m[k], b = t[k + 1] / m[k], s = a * a + b * b;
    if (s > 9) { const tau = 3 / Math.sqrt(s); t[k] = tau * a * m[k]; t[k + 1] = tau * b * m[k]; }
  }
  let d = `M${r2(pts[0].x)},${r2(pts[0].y)}`;
  for (let k = 0; k < n - 1; k++) {
    const dx = (pts[k + 1].x - pts[k].x) / 3;
    d += `C${r2(pts[k].x + dx)},${r2(pts[k].y + t[k] * dx)},${r2(pts[k + 1].x - dx)},${r2(pts[k + 1].y - t[k + 1] * dx)},${r2(pts[k + 1].x)},${r2(pts[k + 1].y)}`;
  }
  return d;
}

// Line and filled-area paths for a series in a width × height box. Each run of
// non-null values becomes its own sub-path, so offline periods show as gaps.
// xs (optional) gives each value's x position from 0 to 1; without it the
// values are spread evenly.
function graphPaths(values, width, height, range = seriesRange(values), pad = GRAPH_PAD, xs = null) {
  if (!range) return { line: '', area: '' };
  const n = values.length, runs = [];
  let run = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) { if (run.length) runs.push(run); run = []; return; }
    run.push({ x: xs ? xs[i] * width : n > 1 ? (i / (n - 1)) * width : width / 2, y: valueToY(v, range.lo, range.hi, height, pad) });
  });
  if (run.length) runs.push(run);
  const lines = runs.map(monotonePath);
  const areas = runs.map((pts, i) => {
    const x0 = r2(pts.length > 1 ? pts[0].x : pts[0].x - 0.5);
    const x1 = r2(pts.length > 1 ? pts[pts.length - 1].x : pts[0].x + 0.5);
    return `${lines[i]}L${x1},${height}L${x0},${height}Z`;
  });
  return { line: lines.join(''), area: areas.join('') };
}

// Colour stops for a tile graph. The colour bands use the same edges as the
// tile's status label: Good up to t1, Moderate up to t2, Poor up to t3, Bad
// above (the gradient pads the last colour past t3). Each band is a solid
// colour with a hard edge, so the line is never a different colour from the
// label it is showing. Returned in value terms (`from`/`to`); offsets 0-1 run
// along that span. Always 7 stops, so the SVG template stays a fixed shape.
// With any threshold missing the line is a single colour.
function gradientStops(t1, t2, t3, colors) {
  const solid = (from, to) => ({ from, to, stops: Array.from({ length: 7 }, (_, i) => ({ offset: r2(i / 6), color: colors[0] })) });
  if ([t1, t2, t3].some(t => t === null || t === undefined || t === '' || !Number.isFinite(+t))) return solid(0, 1);
  const edges = [Math.min(0, +t1), +t1, +t2, +t3];
  const from = edges[0], to = Math.max(...edges);
  if (to - from < 1e-9) return solid(from, from + 1);
  let prev = 0;
  const at = v => (prev = Math.max(prev, r2((v - from) / (to - from))));   // offsets must not go backwards
  const stops = [
    { offset: at(edges[0]), color: colors[0] },
    { offset: at(edges[1]), color: colors[0] }, { offset: prev, color: colors[1] },
    { offset: at(edges[2]), color: colors[1] }, { offset: prev, color: colors[2] },
    { offset: at(edges[3]), color: colors[2] }, { offset: prev, color: colors[3] },
  ];
  return { from, to, stops };
}

// Browser bootstrap. Guarded so the file can be require()'d under Node for unit
// testing without a DOM — in Node there is no window/customElements, so we skip
// straight past registration and only the module-level exports are accessible.
if (typeof window !== 'undefined') {
  // Synchronous — Lovelace scans window.customCards at page load.
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: 'air-quality-card',
    name: 'Air Quality Card',
    description: 'Composite air quality score with pollutant tiles and trend graphs',
    preview: true,
    documentationURL: 'https://github.com/wander00-1/ha-air-quality-card',
  });
}

// ── Data ─────────────────────────────────────────────────────────────────────

const THRESHOLDS = {
  pm1:    [10,  25,   50],
  pm25:   [12,  35,   55],
  pm4:    [12,  35,   55],
  pm10:   [50,  100,  150],
  voc:    [150, 250,  400],
  co2:    [800, 1000, 1500],
  no2:    [40,  100,  200],
  nh3:    [200, 1000, 1500],
  ch4:    [1000,5000, 25000],
  h2:     [500, 2000, 10000],
  ethanol:[100, 500,  1000],
  rh:     [60,  70,   80],
  so2:    [35,  75,   185],
  o3:     [54,  70,   85],
  co:     [4.4, 9.4,  12.4],
};

const SCORE_BANDS = [
  { max: 25,  label: 'Good',     key: 'good' },
  { max: 50,  label: 'Moderate', key: 'moderate' },
  { max: 75,  label: 'Poor',     key: 'poor' },
  { max: 100, label: 'Bad',      key: 'bad' },
];

const AQI_BANDS = [
  { max: 50,  label: 'Good',     key: 'good' },
  { max: 100, label: 'Moderate', key: 'moderate' },
  { max: 200, label: 'Poor',     key: 'poor' },
  { max: 500, label: 'Bad',      key: 'bad' },
];

const STATUS_LABELS = ['Good', 'Moderate', 'High', 'Very High'];
const STATUS_KEYS = ['good', 'moderate', 'poor', 'bad'];

// The original hex values read fine on HA's dark theme but wash out against a
// light card background (e.g. amber/orange on white). Rather than one fixed
// palette, pick a set tuned per color-scheme, keyed off hass.themes.darkMode.
const PALETTES = {
  dark:  { good: '#4caf50', moderate: '#f9a825', poor: '#ef6c00', bad: '#c62828', temperature: '#ffb300', humidity: '#42a5f5' },
  light: { good: '#2e7d32', moderate: '#f57f17', poor: '#d84315', bad: '#b71c1c', temperature: '#ef6c00', humidity: '#1565c0' },
};
function palette(dark) { return dark ? PALETTES.dark : PALETTES.light; }

// ── Helpers ───────────────────────────────────────────────────────────────────

function scoreInfo(score, bands) {
  return bands.find(b => score <= b.max) ?? bands[bands.length - 1];
}

function computeScore(pm25, voc, co2) {
  let total = 0;
  if (pm25 !== null) total += Math.min(40, (pm25 / 35) * 40);
  if (voc  !== null) total += Math.min(25, (voc  / 300) * 25);
  if (co2  !== null) total += Math.min(35, Math.max(0, (co2 - 400) / 1600) * 35);
  return Math.round(Math.min(100, total));
}

function tileStatus(key, value, cfg) {
  const def = THRESHOLDS[key];
  const t1 = cfg?.[`${key}_t1`] ?? def?.[0] ?? null;
  const t2 = cfg?.[`${key}_t2`] ?? def?.[1] ?? null;
  const t3 = cfg?.[`${key}_t3`] ?? def?.[2] ?? null;
  if (t1 === null || t2 === null || t3 === null) return { idx: 0, pct: 0 };
  if (value <= t1) return { idx: 0, pct: (value / t1) * 25 };
  if (value <= t2) return { idx: 1, pct: 25 + ((value - t1) / (t2 - t1)) * 25 };
  if (value <= t3) return { idx: 2, pct: 50 + ((value - t2) / (t3 - t2)) * 25 };
  return { idx: 3, pct: 100 };
}

const CHEMICAL_NAMES = {
  pm1:     'Particulate 1.0µm',
  pm25:    'Particulate 2.5µm',
  pm4:     'Particulate 4.0µm',
  pm10:    'Particulate 10µm',
  voc:     'Organics',
  co2:     'Carbon Dioxide',
  no2:     'Nitrogen Dioxide',
  nh3:     'Ammonia',
  ch4:     'Methane',
  h2:      'Hydrogen',
  ethanol: 'Ethanol',
  rh:      'Relative Humidity',
  so2:     'Sulphur Dioxide',
  o3:      'Ozone',
  co:      'Carbon Monoxide',
};

function sortedTiles(config) {
  const configured = TILE_DEFS.filter(t => config[t.cfgKey]);
  const order = config.tile_order || [];
  const inOrder = order.map(k => {
    const def = configured.find(t => t.key === k);
    if (def) return def;
    if (k.startsWith('custom_') && config[`${k}_entity`])
      return { key: k, cfgKey: `${k}_entity`, label: config[`${k}_name`] || 'Custom', unit: config[`${k}_unit`] || '' };
    return null;
  }).filter(Boolean);
  const rest = configured.filter(t => !order.includes(t.key));
  return [...inOrder, ...rest];
}

const TILE_DEFS = [
  { key: 'pm1',     cfgKey: 'pm1_entity',     label: 'PM1.0',  unit: 'µg/m³' },
  { key: 'pm25',    cfgKey: 'pm25_entity',    label: 'PM2.5',  unit: 'µg/m³' },
  { key: 'pm4',     cfgKey: 'pm4_entity',     label: 'PM4.0',  unit: 'µg/m³' },
  { key: 'pm10',    cfgKey: 'pm10_entity',    label: 'PM10',   unit: 'µg/m³' },
  { key: 'voc',     cfgKey: 'voc_entity',     label: 'VOC',    unit: 'idx'   },
  { key: 'co2',     cfgKey: 'co2_entity',     label: 'CO₂',    unit: 'ppm'   },
  { key: 'no2',     cfgKey: 'no2_entity',     label: 'NO₂',    unit: 'µg/m³' },
  { key: 'nh3',     cfgKey: 'nh3_entity',     label: 'NH₃',    unit: 'µg/m³' },
  { key: 'ch4',     cfgKey: 'ch4_entity',     label: 'CH₄',    unit: 'ppm'   },
  { key: 'h2',      cfgKey: 'h2_entity',      label: 'H₂',     unit: 'ppm'   },
  { key: 'ethanol', cfgKey: 'ethanol_entity', label: 'C₂H₅OH', unit: 'ppm'   },
  { key: 'rh',      cfgKey: 'rh_entity',      label: 'RH',     unit: '%'     },
  { key: 'so2',     cfgKey: 'so2_entity',     label: 'SO₂',    unit: 'ppb'   },
  { key: 'o3',      cfgKey: 'o3_entity',      label: 'O₃',     unit: 'ppb'   },
  { key: 'co',      cfgKey: 'co_entity',      label: 'CO',     unit: 'ppm'   },
];

(async () => {

if (typeof customElements === 'undefined') return; // Node/test environment — nothing to register.

await customElements.whenDefined('home-assistant-main');

// Strategy 1: import('lit') works when HA has an importmap for it (some builds do).
// Strategy 2: walk the prototype chain and find LitElement by its stable _$litElement$
//   marker, then create a synthetic html that produces TemplateResult objects Lit
//   already knows how to process (_$litType$ is explicitly unminified in Lit's build).
let LitElement, html;
try {
  ({ LitElement, html } = await import('lit'));
} catch (_) {
  let proto = customElements.get('home-assistant-main');
  while (proto && !Object.prototype.hasOwnProperty.call(proto, '_$litElement$')) {
    proto = Object.getPrototypeOf(proto);
  }
  LitElement = proto;
  html = (strings, ...values) => ({ _$litType$: 1, strings, values });
}

if (!LitElement || !html) {
  console.error('[air-quality-card] Could not load LitElement from HA — minimum HA 2023.9 required.');
  return;
}

// Styles are injected via createRenderRoot() on each class so we never need
// the css tagged-template function (its CSSResult class is inaccessible from
// outside HA's module closure on most builds).

const CARD_CSS = `
  :host { display: block; }
  ha-card {
    /* Same fallback chain as HA's own ha-card. Most themes (including HA's
       default) only set --card-background-color, so a bare
       var(--ha-card-background) left the card transparent (#15). */
    background: var(--ha-card-background, var(--card-background-color, #fff));
    color: var(--primary-text-color);
    border-radius: var(--ha-card-border-radius, 12px);
    padding: 16px;
    box-sizing: border-box;
    font-family: var(--primary-font-family, sans-serif);
    overflow: hidden;
  }
  .top { display: flex; align-items: center; gap: 20px; margin-bottom: 14px; }
  .gauge-wrap { display: flex; flex-direction: column; align-items: center; flex-shrink: 0; }
  .score-label { margin-top: 4px; font-size: 13px; font-weight: 700; letter-spacing: 0.5px; }
  .right { flex: 1; min-width: 0; }
  .graph-slot { width: 100%; height: 80px; margin-top: 6px; }
  .graph { display: block; width: 100%; height: 100%; overflow: visible; }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(72px, 100px));
    gap: 8px;
    justify-content: center;
  }
  .tile {
    background: var(--secondary-background-color, rgba(0,0,0,0.04));
    border-radius: 10px;
    text-align: center;
    min-width: 0;
    cursor: pointer;
    position: relative;
  }
  .tile > * { pointer-events: none; }
  .tile-front {
    padding: 8px 6px 6px;
    min-height: 96px;
    display: flex;
    flex-direction: column;
    justify-content: center;
    transition: opacity 0.15s ease;
  }
  .tile.flipped .tile-front { opacity: 0; }
  .tile-back {
    position: absolute;
    inset: 0;
    border-radius: 10px;
    background: var(--secondary-background-color, rgba(0,0,0,0.04));
    overflow: hidden;
    display: flex;
    flex-direction: column;
    padding-top: 4px;
    opacity: 0;
    transition: opacity 0.15s ease;
  }
  .tile.flipped .tile-back { opacity: 1; }
  .tile-back .tile-lbl { padding: 0 6px 2px; flex-shrink: 0; }
  .graph-wrap { flex: 1; min-height: 0; overflow: hidden; display: flex; align-items: center; justify-content: center; padding: 0 2px; }
  .graph-wrap .graph { height: 40px; }
  .graph-empty { color: var(--secondary-text-color, #aaa); font-size: 1.1em; }
  .tile-time-axis {
    display: flex;
    justify-content: space-between;
    padding: 0 6px 4px;
    font-size: 9px;
    color: var(--secondary-text-color, #aaa);
    flex-shrink: 0;
  }
  .tile-lbl { font-size: 11px; color: var(--secondary-text-color, #aaa); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tile-val { font-size: 15px; font-weight: 700; margin: 3px 0 1px; line-height: 1; }
  .tile-unit { font-size: 9px; color: var(--secondary-text-color, #aaa); }
  .tile-status { font-size: 9px; margin-bottom: 5px; line-height: 1.2; }
  .bar-bg { background: var(--divider-color, rgba(0,0,0,0.12)); border-radius: 3px; height: 3px; overflow: hidden; }
  .bar { height: 100%; border-radius: 3px; transition: width 0.4s ease, background 0.4s ease; }
  .na { color: var(--secondary-text-color, #aaa); }
  .card-name { font-size: 13px; font-weight: 600; color: var(--secondary-text-color, #aaa); letter-spacing: 0.3px; margin-bottom: 10px; }
  .climate-vals { display: flex; gap: 32px; margin-bottom: 2px; justify-content: center; }
  .climate-val { display: flex; flex-direction: column; align-items: center; }
  .climate-val-label { font-size: 11px; color: var(--secondary-text-color, #aaa); }
  .climate-val-num { font-size: 20px; font-weight: 700; line-height: 1.1; }
`;

const EDITOR_CSS = `
  :host { display: block; }
  ha-form { display: block; }
  .section-header { font-size: 14px; font-weight: 500; color: var(--secondary-text-color); padding: 16px 16px 0; border-top: 1px solid var(--divider-color, rgba(0,0,0,0.12)); margin-top: 8px; }
  .section-header:first-child { border-top: none; margin-top: 0; padding-top: 8px; }
  .tiles-section { padding: 8px 16px 12px; }
  .editor-note { font-size: 12px; color: var(--secondary-text-color, #aaa); padding: 6px 16px 8px; line-height: 1.4; }
  .tile-row { border-radius: 8px; margin-bottom: 6px; background: var(--secondary-background-color, rgba(0,0,0,0.04)); overflow: hidden; }
  .tile-row.drag-over { outline: 2px dashed var(--primary-color, #03a9f4); outline-offset: -2px; }
  .tile-row.dragging  { opacity: 0.3; }
  .tile-row-header { display: flex; align-items: center; gap: 6px; padding: 8px 8px 4px; }
  .tile-grip { color: var(--secondary-text-color); font-size: 16px; cursor: grab; user-select: none; flex-shrink: 0; }
  .tile-name { flex: 1; font-size: 13px; font-weight: 600; }
  .tile-row-btns { display: flex; gap: 2px; }
  .tile-btn { background: none; border: none; color: var(--secondary-text-color); cursor: pointer; font-size: 11px; padding: 3px 5px; border-radius: 3px; line-height: 1; }
  .tile-btn:hover:not([disabled]) { color: var(--primary-text-color); background: var(--divider-color, rgba(0,0,0,0.12)); }
  .tile-btn[disabled] { opacity: 0.3; cursor: default; }
  .tile-btn.active { color: var(--primary-color, #03a9f4); }
  .tile-btn.remove { color: var(--error-color, #c62828); }
  .tile-btn.settings { font-size: 15px; padding: 2px 5px; }
  .tile-settings { border-top: 1px solid var(--divider-color, rgba(0,0,0,0.12)); padding: 4px 0; }
  .add-tile-row { margin-top: 8px; }
  .add-tile-select { width: 100%; padding: 8px; border-radius: 6px; background: var(--secondary-background-color, rgba(0,0,0,0.04)); color: var(--primary-text-color); border: 1px solid var(--divider-color, rgba(0,0,0,0.12)); font-size: 13px; cursor: pointer; }
  .add-tile-select:hover { border-color: var(--primary-color, #03a9f4); }
`;

// ── AirQualityCard ────────────────────────────────────────────────────────────

let cardInstanceCount = 0;

class AirQualityCard extends LitElement {
  static properties = {
    _hass:           { attribute: false },
    _config:         { attribute: false },
    _dark:           { state: true },
    _showHistory:    { state: true },
    _series:         { state: true },
    _historyLoaded:  { state: true },
  };

  constructor() {
    super();
    this._uid = ++cardInstanceCount;   // gradient ids must be unique per card
    this._showHistory = false;
    this._historyInitialized = false;
    this._history = {};
    this._series = {};
    this._historyLoaded = false;
    this._histKey = null;
    this._histToken = 0;
    this._histUnsub = null;
  }

  static getConfigElement() {
    return document.createElement('air-quality-card-editor');
  }

  static getStubConfig() {
    return { show_name: true, tile_order: ['pm1', 'pm25', 'pm4', 'pm10', 'voc', 'co2'] };
  }

  createRenderRoot() {
    const root = super.createRenderRoot();
    const s = document.createElement('style');
    s.textContent = CARD_CSS;
    root.appendChild(s);
    return root;
  }

  setConfig(config) {
    if (!config) return;
    this._config = config;
    this._showHistory = false;
    this._historyInitialized = false;
    this._ensureHistory();
  }

  set hass(hass) {
    if (!this._config) return;
    const ids = watchedEntityIds(this._config);
    this._dark = !!hass.themes?.darkMode;
    if (hassStatesChanged(ids, hass, this._hass)) this._hass = hass;
    this._conn = hass.connection;
    // After an HA restart the websocket reconnects while HA is still starting,
    // so the first history load can be empty. Reload once HA is fully running.
    const coreState = hass.config?.state;
    if (coreState === 'RUNNING' && this._coreState && this._coreState !== 'RUNNING') this._histKey = null;
    if (coreState) this._coreState = coreState;
    this._ensureHistory();
  }

  getCardSize() { return 4; }

  connectedCallback() {
    super.connectedCallback();
    this._ensureHistory();
    // Slide the 24h window forward even when no sensor changes state.
    this._tick = setInterval(() => this._recomputeSeries(), 5 * 60 * 1000);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    clearInterval(this._tick);
    this._unsubHistory();
    this._histRetries = 0;
    this._histKey = null;
    if (this._readyConn) { this._readyConn.removeEventListener('ready', this._onReady); this._readyConn = null; }
  }

  updated() {
    if (!this._historyInitialized && this._config?.tile_default === 'history') {
      this._historyInitialized = true;
      this._showHistory = true;
    }
  }

  // Keep one history/stream subscription for all graphed entities. Resubscribe
  // only when that set changes, so editing other options in the card editor
  // doesn't refetch 24h of history on every keystroke.
  _ensureHistory() {
    if (!this.isConnected || !this._conn || !this._config) return;
    if (this._readyConn !== this._conn) {
      if (this._readyConn) this._readyConn.removeEventListener('ready', this._onReady);
      // After a websocket reconnect, start a fresh subscription anchored to now
      // (as HA's frontend does) instead of replaying the old start time.
      this._onReady = this._onReady || (() => { this._histKey = null; this._ensureHistory(); });
      this._conn.addEventListener('ready', this._onReady);
      this._readyConn = this._conn;
    }
    const ids = graphEntityIds(this._config);
    const key = ids.join(',');
    if (key === this._histKey) return;
    this._unsubHistory();
    this._histKey = key;
    const token = ++this._histToken;
    this._history = {};
    if (!ids.length) { this._historyLoaded = true; this._recomputeSeries(); return; }
    this._historyLoaded = false;
    const windowStart = () => Date.now() / 1000 - GRAPH_HOURS * 3600;
    this._conn.subscribeMessage(
      (msg) => {
        if (token !== this._histToken) return;
        this._histRetries = 0;
        this._history = mergeHistory(this._history, msg, windowStart());
        this._historyLoaded = true;
        this._recomputeSeries();
      },
      {
        type: 'history/stream',
        entity_ids: ids,
        start_time: new Date(windowStart() * 1000).toISOString(),
        minimal_response: true,
        significant_changes_only: true,
        no_attributes: true,
      },
      { resubscribe: false },
    ).then((unsub) => {
      if (token !== this._histToken) { unsub().catch(() => {}); return; }
      this._histUnsub = unsub;
    }).catch((err) => {
      if (token !== this._histToken) return;
      console.warn('[air-quality-card] Could not load history for graphs, will retry', err);
      this._historyLoaded = true;
      this._recomputeSeries();
      // Usually HA is still starting (history not loaded yet). Try again with
      // a growing delay: 5s, 10s, 20s, 40s, then every 60s.
      const delay = Math.min(60, 5 * 2 ** (this._histRetries || 0)) * 1000;
      this._histRetries = (this._histRetries || 0) + 1;
      this._histRetry = setTimeout(() => {
        if (token !== this._histToken) return;
        this._histKey = null;
        this._ensureHistory();
      }, delay);
    });
  }

  _unsubHistory() {
    this._histToken++;
    clearTimeout(this._histRetry);
    const unsub = this._histUnsub;
    this._histUnsub = null;
    if (unsub) unsub().catch(() => {});
  }

  _recomputeSeries() {
    const end = Date.now() / 1000, start = end - GRAPH_HOURS * 3600;
    const series = {};
    for (const [id, states] of Object.entries(this._history || {})) {
      series[id] = graphSeries(states, start, end, GRAPH_BUCKETS);
    }
    this._series = series;
  }

  // The graph series with its "now" point set to the value the card is showing,
  // so the end of the line always matches the reading above it.
  _liveSeries(entityId) {
    const values = entityId && this._series?.[entityId];
    if (!values) return null;
    return [...values.slice(0, -1), this._stateVal(entityId)];
  }

  _stateVal(entityId) {
    if (!entityId || !this._hass) return null;
    const s = this._hass.states[entityId];
    if (!s || s.state === 'unavailable' || s.state === 'unknown') return null;
    const v = parseFloat(s.state);
    return isNaN(v) ? null : v;
  }

  _deviceName() {
    const cfg = this._config;
    if (cfg.name) return cfg.name;
    if (!this._hass) return '';
    const entityKeys = Object.keys(cfg).filter(k => k.endsWith('_entity'));
    let deviceId = cfg.device_id || '';
    if (!deviceId && this._hass.entities) {
      for (const key of entityKeys) {
        const eid = cfg[key];
        if (eid && this._hass.entities[eid]?.device_id) { deviceId = this._hass.entities[eid].device_id; break; }
      }
    }
    if (deviceId && this._hass.devices?.[deviceId]) {
      const dev = this._hass.devices[deviceId];
      return dev.name_by_user || dev.name || '';
    }
    return '';
  }

  // One flat template per graph: nesting html`` inside <svg> would create the
  // children in the HTML namespace and they wouldn't render (see _renderGauge).
  _renderTileGraph(t) {
    if (!this._historyLoaded) return '';
    const cfg = this._config;
    const values = this._liveSeries(cfg[t.cfgKey]);
    const range = values && seriesRange(values);
    if (!range) return html`<span class="graph-empty">—</span>`;
    const W = 100, H = 40;
    const { line, area } = graphPaths(values, W, H, range, GRAPH_PAD, SERIES_XS);
    const def = THRESHOLDS[t.key];
    const p = palette(this._dark);
    const g = gradientStops(
      cfg[`${t.key}_t1`] ?? def?.[0] ?? null,
      cfg[`${t.key}_t2`] ?? def?.[1] ?? null,
      cfg[`${t.key}_t3`] ?? def?.[2] ?? null,
      STATUS_KEYS.map(k => p[k]),
    );
    const id = `aqc-${this._uid}-${t.key}`;
    const y1 = r2(valueToY(g.from, range.lo, range.hi, H)), y2 = r2(valueToY(g.to, range.lo, range.hi, H));
    const [s0, s1, s2, s3, s4, s5, s6] = g.stops;
    return html`<svg class="graph" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"><defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${y1}" y2="${y2}"><stop offset="${s0.offset}" stop-color="${s0.color}"/><stop offset="${s1.offset}" stop-color="${s1.color}"/><stop offset="${s2.offset}" stop-color="${s2.color}"/><stop offset="${s3.offset}" stop-color="${s3.color}"/><stop offset="${s4.offset}" stop-color="${s4.color}"/><stop offset="${s5.offset}" stop-color="${s5.color}"/><stop offset="${s6.offset}" stop-color="${s6.color}"/></linearGradient><linearGradient id="${id}-fade" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset="1" stop-color="#fff" stop-opacity="0.6"/></linearGradient><mask id="${id}-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="40"><rect x="0" y="0" width="100" height="40" fill="url(#${id}-fade)"/></mask></defs><path d="${area}" fill="url(#${id})" fill-opacity="0.25" mask="url(#${id}-mask)" stroke="none"/><path d="${line}" fill="none" stroke="url(#${id})" stroke-width="1" stroke-opacity="0.7" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }

  // Temperature and humidity share one scale, as they did with mini-graph-card,
  // so the two lines stay apart instead of drawing over each other.
  _renderClimateGraph() {
    if (!this._historyLoaded) return '';
    const cfg = this._config;
    const p = palette(this._dark);
    const W = 100, H = 80;
    const tv = this._liveSeries(cfg.temperature_entity) || [];
    const hv = this._liveSeries(cfg.humidity_entity) || [];
    const range = seriesRange([...tv, ...hv]);
    const temp = tv.length ? graphPaths(tv, W, H, range, GRAPH_PAD, SERIES_XS) : { line: '', area: '' };
    const hum  = hv.length ? graphPaths(hv, W, H, range, GRAPH_PAD, SERIES_XS) : { line: '', area: '' };
    if (!temp.line && !hum.line) return '';
    return html`<svg class="graph" viewBox="0 0 100 80" preserveAspectRatio="none" aria-hidden="true"><path d="${hum.area}" fill="${p.humidity}" fill-opacity="0.2" stroke="none"/><path d="${temp.area}" fill="${p.temperature}" fill-opacity="0.2" stroke="none"/><path d="${hum.line}" fill="none" stroke="${p.humidity}" stroke-width="1.5" stroke-opacity="0.85" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/><path d="${temp.line}" fill="none" stroke="${p.temperature}" stroke-width="1.5" stroke-opacity="0.85" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }

  _renderGauge(score, color, maxScore = 100) {
    const r = 48, cx = 60, cy = 60, C = 2 * Math.PI * r;
    const unavail = score === null;
    // Native AQI runs 0–500, computed score 0–100 — scale the ring to whichever
    // range is active so the fill matches the band, not just a fixed 100 ceiling.
    const filled = unavail ? 0 : Math.min((score / maxScore) * C, C);
    // Keep this as a flat template — nesting html`<circle>` inside SVG creates it
    // in HTML namespace (not SVG), making it invisible.
    return html`
      <svg viewBox="0 0 120 120" width="120" height="120" aria-hidden="true">
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--divider-color, rgba(0,0,0,0.12))" stroke-width="10"/>
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="none"
          stroke="${color}" stroke-width="10"
          stroke-dasharray="${filled.toFixed(2)} ${C.toFixed(2)}"
          stroke-linecap="round" transform="rotate(-90 ${cx} ${cy})"
          opacity="${unavail ? 0 : 1}"/>
        <text x="${cx}" y="${cy - 5}" text-anchor="middle"
          fill="${unavail ? 'var(--secondary-text-color,#aaa)' : 'currentColor'}"
          font-size="${unavail ? 20 : 28}" font-weight="700">${unavail ? '—' : score}</text>
        <text x="${cx}" y="${cy + 14}" text-anchor="middle"
          fill="var(--secondary-text-color,#aaa)" font-size="11">AQI</text>
      </svg>
    `;
  }

  _timeAxis() {
    const now = new Date();
    const past = new Date(now.getTime() - 24 * 3600 * 1000);
    const fmt = d => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    return html`<div class="tile-time-axis"><span>${fmt(past)}</span><span>now</span></div>`;
  }

  _renderTile(t) {
    const cfg = this._config;
    const p = palette(this._dark);
    const val = this._stateVal(cfg[t.cfgKey]);
    const label = cfg[`${t.key}_name`] || (cfg.use_chemical_names ? (CHEMICAL_NAMES[t.key] || t.label) : t.label);
    let valContent, statusText, statusColor, barWidth, barBg;
    if (val === null) {
      valContent = html`<span class="na">—</span>`;
      statusText = 'Unavailable'; statusColor = 'var(--secondary-text-color, #aaa)';
      barWidth = '0%'; barBg = 'var(--divider-color, rgba(0,0,0,0.12))';
    } else {
      const { idx, pct } = tileStatus(t.key, val, cfg);
      statusText = STATUS_LABELS[idx]; statusColor = p[STATUS_KEYS[idx]];
      barWidth = `${Math.min(100, pct).toFixed(1)}%`; barBg = statusColor;
      const unit = t.unit || this._hass?.states[this._config[t.cfgKey]]?.attributes?.unit_of_measurement || '';
      valContent = html`${val.toFixed(1)}<span class="tile-unit"> ${unit}</span>`;
    }
    return html`
      <div class="tile${this._showHistory ? ' flipped' : ''}" data-key="${t.key}"
           @click=${(e) => { e.stopPropagation(); this._showHistory = !this._showHistory; }}>
        <div class="tile-front">
          <div class="tile-lbl">${label}</div>
          <div class="tile-val${val === null ? ' na' : ''}">${valContent}</div>
          <div class="tile-status" style="color:${statusColor}">${statusText}</div>
          <div class="bar-bg"><div class="bar" style="width:${barWidth};background:${barBg}"></div></div>
        </div>
        <div class="tile-back">
          <div class="tile-lbl">${label}</div>
          <div class="graph-wrap">${this._renderTileGraph(t)}</div>
          ${this._timeAxis()}
        </div>
      </div>
    `;
  }

  render() {
    if (!this._config) return html``;
    const cfg = this._config;
    const p = palette(this._dark);
    const nativeAqi = this._stateVal(cfg.aqi_entity);
    const pm25Val   = this._stateVal(cfg.pm25_entity);
    const vocVal    = this._stateVal(cfg.voc_entity);
    const co2Val    = this._stateVal(cfg.co2_entity);
    const hasScore  = nativeAqi !== null || pm25Val !== null;
    let score = null, scoreLabel = 'Unavailable', scoreColor = 'var(--secondary-text-color, #aaa)', maxScore = 100;
    if (hasScore) {
      const useNative = nativeAqi !== null;
      const aqiDefaults = cfg.aqi_use_defaults !== false;
      const aqiMax  = aqiDefaults ? 500 : (cfg.aqi_max || 500);
      const aqiBands = aqiDefaults ? AQI_BANDS : [
        { max: cfg.aqi_t1 ?? 50,  label: 'Good',     key: 'good' },
        { max: cfg.aqi_t2 ?? 100, label: 'Moderate', key: 'moderate' },
        { max: cfg.aqi_t3 ?? 200, label: 'Poor',     key: 'poor' },
        { max: Infinity,           label: 'Bad',      key: 'bad' },
      ];
      score = useNative ? Math.round(Math.min(aqiMax, Math.max(0, nativeAqi))) : computeScore(pm25Val, vocVal, co2Val);
      maxScore = useNative ? aqiMax : 100;
      const band = scoreInfo(score, useNative ? aqiBands : SCORE_BANDS);
      scoreLabel = band.label; scoreColor = p[band.key];
    }
    const name     = this._deviceName();
    const showName = cfg.show_name !== false && !!name;
    const tempV    = this._stateVal(cfg.temperature_entity);
    const humV     = this._stateVal(cfg.humidity_entity);
    const tempUnit = this._hass?.states[cfg.temperature_entity]?.attributes?.unit_of_measurement || '°C';
    const hasGraph = !!(cfg.temperature_entity || cfg.humidity_entity);
    const tiles    = sortedTiles(cfg);
    const { showGauge, showTop } = layoutFlags(cfg);
    return html`
      <ha-card>
        ${showName ? html`<div class="card-name">${name}</div>` : ''}
        ${showTop ? html`<div class="top">
          ${showGauge ? html`<div class="gauge-wrap">
            ${this._renderGauge(score, scoreColor, maxScore)}
            <div class="score-label" style="color:${scoreColor}">${scoreLabel}</div>
          </div>` : ''}
          <div class="right">
            ${(cfg.temperature_entity || cfg.humidity_entity) ? html`
              <div class="climate-vals">
                ${cfg.temperature_entity ? html`
                  <div class="climate-val">
                    <span class="climate-val-label" style="color:${p.temperature}">Temperature</span>
                    <span class="climate-val-num">${tempV !== null ? `${tempV.toFixed(1)} ${tempUnit}` : '—'}</span>
                  </div>` : ''}
                ${cfg.humidity_entity ? html`
                  <div class="climate-val">
                    <span class="climate-val-label" style="color:${p.humidity}">Humidity</span>
                    <span class="climate-val-num">${humV !== null ? `${humV.toFixed(1)} %` : '—'}</span>
                  </div>` : ''}
              </div>` : ''}
            ${hasGraph ? html`<div class="graph-slot">${this._renderClimateGraph()}</div>` : ''}
          </div>
        </div>` : ''}
        <div class="tiles" style="${cfg.columns ? `grid-template-columns:repeat(${cfg.columns},1fr)` : ''}">
          ${tiles.map(t => this._renderTile(t))}
        </div>
      </ha-card>
    `;
  }
}

// ── AirQualityCardEditor ──────────────────────────────────────────────────────

const DISPLAY_SCHEMA = [
  { name: 'show_name',          label: 'Show device name',                                                        selector: { boolean: {} } },
  { name: 'name',               label: 'Name override (leave blank to use device name)',                           selector: { text: {} } },
  { name: 'use_chemical_names', label: 'Show full chemical names on tiles (e.g. Carbon Dioxide instead of CO₂)', selector: { boolean: {} } },
  { name: 'tile_default',       label: 'Default tile view',                                                       selector: { select: { options: [
    { value: 'current', label: 'Current values (tap to see 24h history)' },
    { value: 'history', label: '24-hour history (tap to see current values)' },
  ] } } },
  { name: 'columns',            label: 'Tile columns (leave blank for auto)',                                      selector: { number: { min: 1, max: 10, step: 1, mode: 'box' } } },
];

const GAUGE_TOGGLE_SCHEMA = [
  { name: 'show_gauge', label: 'Show AQI gauge', selector: { boolean: {} } },
];

const AQI_TOGGLE_SCHEMA = [
  { name: 'aqi_use_defaults', label: 'Use default AQI scale (US EPA 0–500) — uncheck to set a custom scale', selector: { boolean: {} } },
];

const AQI_SCALE_SCHEMA = [
  { name: 'aqi_max', label: 'Gauge maximum',  selector: { number: { min: 1, max: 10000, step: 1, mode: 'box' } } },
  { name: 'aqi_t1',  label: 'Good up to',     selector: { number: { min: 1, max: 10000, step: 1, mode: 'box' } } },
  { name: 'aqi_t2',  label: 'Moderate up to', selector: { number: { min: 1, max: 10000, step: 1, mode: 'box' } } },
  { name: 'aqi_t3',  label: 'Poor up to',     selector: { number: { min: 1, max: 10000, step: 1, mode: 'box' } } },
];

const AQI_ENTITY_SCHEMA = [
  { name: 'aqi_entity', label: 'AQI Entity (uses sensor value directly; falls back to computed)', selector: { entity: { domain: 'sensor' } } },
];

const CLIMATE_ENTITY_SCHEMA = [
  { name: 'temperature_entity', label: 'Temperature Entity (climate display + graph)', selector: { entity: { domain: 'sensor', device_class: 'temperature' } } },
  { name: 'humidity_entity',    label: 'Humidity Entity (climate display + graph)',    selector: { entity: { domain: 'sensor', device_class: 'humidity' } } },
];

class AirQualityCardEditor extends LitElement {
  static properties = {
    _hass:         { attribute: false },
    _config:       { attribute: false },
    _expandedTile: { state: true },
    _dragSrc:      { state: true },
    _dragOver:     { state: true },
  };

  createRenderRoot() {
    const root = super.createRenderRoot();
    const s = document.createElement('style');
    s.textContent = EDITOR_CSS;
    root.appendChild(s);
    return root;
  }

  setConfig(config) { this._config = { ...config }; }

  set hass(hass) { this._hass = hass; }

  _fireConfigChanged(config) {
    this.dispatchEvent(new CustomEvent('config-changed', { detail: { config }, bubbles: true, composed: true }));
  }

  _updateConfig(updates) {
    const next = { ...this._config };
    for (const [k, v] of Object.entries(updates)) {
      if (v === undefined || (k.endsWith('_entity') && v === '')) delete next[k];
      else next[k] = v;
    }
    this._config = next;
    this._fireConfigChanged(next);
  }

  _displayFormData() {
    const c = this._config;
    return {
      show_name:          c.show_name          ?? true,
      use_chemical_names: c.use_chemical_names ?? false,
      tile_default:       c.tile_default       ?? 'current',
      name:               c.name               ?? '',
      columns:            c.columns            ?? null,
    };
  }

  _aqiScaleFormData() {
    const c = this._config;
    return { aqi_max: c.aqi_max ?? null, aqi_t1: c.aqi_t1 ?? null, aqi_t2: c.aqi_t2 ?? null, aqi_t3: c.aqi_t3 ?? null };
  }

  _aqiEntityFormData() {
    return { aqi_entity: this._config.aqi_entity ?? '' };
  }

  _climateEntityFormData() {
    const c = this._config;
    return { temperature_entity: c.temperature_entity ?? '', humidity_entity: c.humidity_entity ?? '' };
  }

  _tileFormData(t) {
    const c = this._config;
    if (t.key.startsWith('custom_')) {
      return {
        [`${t.key}_name`]: c[`${t.key}_name`] ?? '',
        [`${t.key}_unit`]: c[`${t.key}_unit`] ?? '',
        [`${t.key}_t1`]:   c[`${t.key}_t1`]   ?? null,
        [`${t.key}_t2`]:   c[`${t.key}_t2`]   ?? null,
        [`${t.key}_t3`]:   c[`${t.key}_t3`]   ?? null,
      };
    }
    const def = THRESHOLDS[t.key] || [0, 0, 0];
    return {
      [`${t.key}_name`]: c[`${t.key}_name`] ?? '',
      [`${t.key}_t1`]:   c[`${t.key}_t1`]   ?? def[0],
      [`${t.key}_t2`]:   c[`${t.key}_t2`]   ?? def[1],
      [`${t.key}_t3`]:   c[`${t.key}_t3`]   ?? def[2],
    };
  }

  _editorTiles() {
    const c = this._config;
    const order = c.tile_order || [];
    const inOrder = order.map(k => {
      const def = TILE_DEFS.find(t => t.key === k);
      if (def) return def;
      if (k.startsWith('custom_'))
        return { key: k, cfgKey: `${k}_entity`, label: c[`${k}_name`] || 'Custom tile', unit: c[`${k}_unit`] || '' };
      return null;
    }).filter(Boolean);
    const extras = TILE_DEFS.filter(t => c[t.cfgKey] && !order.includes(t.key));
    return [...inOrder, ...extras];
  }

  _moveTile(key, dir) {
    const order = this._editorTiles().map(t => t.key);
    const idx = order.indexOf(key), next = idx + dir;
    if (next < 0 || next >= order.length) return;
    [order[idx], order[next]] = [order[next], order[idx]];
    this._updateConfig({ tile_order: order });
  }

  _removeTile(t) {
    const next = { ...this._config };
    const newOrder = (next.tile_order || []).filter(k => k !== t.key);
    if (newOrder.length) next.tile_order = newOrder; else delete next.tile_order;
    delete next[t.cfgKey]; delete next[`${t.key}_name`];
    delete next[`${t.key}_t1`]; delete next[`${t.key}_t2`]; delete next[`${t.key}_t3`];
    if (t.key.startsWith('custom_')) delete next[`${t.key}_unit`];
    if (this._expandedTile === t.key) this._expandedTile = null;
    this._config = next; this._fireConfigChanged(next);
  }

  _addTile(e) {
    const key = e.target.value; e.target.value = '';
    if (!key) return;
    const current = this._editorTiles().map(t => t.key);
    if (key === '__custom__') {
      const nums = current.filter(k => k.startsWith('custom_')).map(k => parseInt(k.split('_')[1])).filter(n => !isNaN(n));
      const newKey = `custom_${nums.length ? Math.max(...nums) + 1 : 1}`;
      this._expandedTile = newKey;
      this._updateConfig({ tile_order: [...current, newKey] });
      return;
    }
    if (current.includes(key)) return;
    this._updateConfig({ tile_order: [...current, key] });
  }

  _onDrop(targetKey) {
    if (!this._dragSrc || this._dragSrc === targetKey) return;
    const order = this._editorTiles().map(t => t.key);
    const from = order.indexOf(this._dragSrc), to = order.indexOf(targetKey);
    if (from === -1 || to === -1) return;
    order.splice(from, 1); order.splice(to, 0, this._dragSrc);
    this._dragSrc = null; this._dragOver = null;
    this._updateConfig({ tile_order: order });
  }

  _renderTileRow(t, tiles) {
    const cfg = this._config;
    const isExpanded = this._expandedTile === t.key;
    const isDragging = this._dragSrc === t.key;
    const isDragOver = this._dragOver === t.key;
    const idx = tiles.indexOf(t), total = tiles.length;

    const isCustom = t.key.startsWith('custom_');
    const entitySchema = [
      { name: 'entity', label: isCustom ? 'Entity' : `${t.label} entity (${t.unit})`, selector: { entity: { domain: 'sensor' } } },
    ];
    const unit = isCustom ? (this._config[`${t.key}_unit`] || '') : t.unit;
    const settingsSchema = isCustom ? [
      { name: `${t.key}_name`, label: 'Tile label',                         selector: { text: {} } },
      { name: `${t.key}_unit`, label: 'Unit (e.g. ppm, µg/m³)',             selector: { text: {} } },
      { name: `${t.key}_t1`,   label: `Good ≤${unit ? ` (${unit})` : ''}`,      selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
      { name: `${t.key}_t2`,   label: `Moderate ≤${unit ? ` (${unit})` : ''}`,  selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
      { name: `${t.key}_t3`,   label: `High ≤${unit ? ` (${unit})` : ''}`,      selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
    ] : [
      { name: `${t.key}_name`, label: `Label override (default: ${t.label})`, selector: { text: {} } },
      { name: `${t.key}_t1`,   label: `Good ≤ (${unit})`,                     selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
      { name: `${t.key}_t2`,   label: `Moderate ≤ (${unit})`,                 selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
      { name: `${t.key}_t3`,   label: `High ≤ (${unit})`,                     selector: { number: { min: 0, step: 0.1, mode: 'box' } } },
    ];

    return html`
      <div class="tile-row ${isDragging ? 'dragging' : ''} ${isDragOver ? 'drag-over' : ''}"
        @dragover=${(e) => e.preventDefault()}
        @dragenter=${(e) => { e.preventDefault(); if (this._dragSrc && this._dragSrc !== t.key) this._dragOver = t.key; }}
        @dragleave=${() => { if (this._dragOver === t.key) this._dragOver = null; }}
        @drop=${(e) => { e.preventDefault(); this._onDrop(t.key); }}>
        <div class="tile-row-header">
          <span class="tile-grip" draggable="true"
            @dragstart=${(e) => { this._dragSrc = t.key; e.dataTransfer.effectAllowed = 'move'; }}
            @dragend=${() => { this._dragSrc = null; this._dragOver = null; }}>⠿</span>
          <span class="tile-name">${cfg[`${t.key}_name`] || CHEMICAL_NAMES[t.key] || t.label}</span>
          <div class="tile-row-btns">
            <button class="tile-btn" ?disabled=${idx === 0}
              @click=${() => this._moveTile(t.key, -1)} title="Move up">▲</button>
            <button class="tile-btn" ?disabled=${idx === total - 1}
              @click=${() => this._moveTile(t.key, 1)} title="Move down">▼</button>
            <button class="tile-btn settings ${isExpanded ? 'active' : ''}"
              @click=${() => { this._expandedTile = isExpanded ? null : t.key; }}
              title="Threshold &amp; label settings">⚙</button>
            <button class="tile-btn remove"
              @click=${() => this._removeTile(t)} title="Remove tile">✕</button>
          </div>
        </div>
        <ha-form
          .schema=${entitySchema}
          .data=${{ entity: cfg[t.cfgKey] || '' }}
          .hass=${this._hass}
          .computeLabel=${(s) => s.label}
          @value-changed=${(e) => this._updateConfig({ [t.cfgKey]: e.detail.value.entity || '' })}
        ></ha-form>
        ${isExpanded ? html`
          <div class="tile-settings">
            <ha-form
              .schema=${settingsSchema}
              .data=${this._tileFormData(t)}
              .hass=${this._hass}
              .computeLabel=${(s) => s.label}
              @value-changed=${(e) => this._updateConfig(e.detail.value)}
            ></ha-form>
          </div>` : ''}
      </div>
    `;
  }

  render() {
    if (!this._config) return html``;
    const tiles = this._editorTiles();
    const usedKeys = tiles.map(t => t.key);
    const unconfigured = TILE_DEFS.filter(t => !usedKeys.includes(t.key));
    return html`
      <div class="section-header">Display</div>
      <ha-form
        .schema=${DISPLAY_SCHEMA}
        .data=${this._displayFormData()}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>
      <div class="section-header">Entities</div>
      <ha-form
        .schema=${AQI_ENTITY_SCHEMA}
        .data=${this._aqiEntityFormData()}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>
      <ha-form
        .schema=${GAUGE_TOGGLE_SCHEMA}
        .data=${{ show_gauge: this._config?.show_gauge ?? true }}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>
      ${layoutFlags(this._config).showAqiScale ? html`
      <ha-form
        .schema=${AQI_TOGGLE_SCHEMA}
        .data=${{ aqi_use_defaults: this._config?.aqi_use_defaults ?? true }}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>
      ${this._config?.aqi_use_defaults === false ? html`
      <div class="editor-note">Note: if the AQI value exceeds the gauge maximum, the number displayed on the gauge will be capped at the maximum rather than showing the real sensor value. Set the maximum higher than your expected peak AQI to avoid this.</div>
      <ha-form
        .schema=${AQI_SCALE_SCHEMA}
        .data=${this._aqiScaleFormData()}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>` : ''}` : ''}
      <ha-form
        .schema=${CLIMATE_ENTITY_SCHEMA}
        .data=${this._climateEntityFormData()}
        .hass=${this._hass}
        .computeLabel=${(s) => s.label}
        @value-changed=${(e) => this._updateConfig(e.detail.value)}
      ></ha-form>
      <div class="section-header">Pollutant Tiles</div>
      <div class="tiles-section">
        ${tiles.map(t => this._renderTileRow(t, tiles))}
        ${unconfigured.length ? html`
          <div class="add-tile-row">
            <select class="add-tile-select" @change=${(e) => this._addTile(e)}>
              <option value="">＋ Add tile</option>
              ${unconfigured.map(t => html`<option value="${t.key}">${CHEMICAL_NAMES[t.key]} (${t.label}, ${t.unit})</option>`)}
              <option value="__custom__">Custom tile…</option>
            </select>
          </div>` : ''}
      </div>
    `;
  }
}

// ── Registration ──────────────────────────────────────────────────────────────

customElements.define('air-quality-card', AirQualityCard);
customElements.define('air-quality-card-editor', AirQualityCardEditor);

})(); // end async IIFE

// Expose module-level exports to the Node test runner. `module` is undefined in
// the browser ES-module context, so this is a no-op there.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { watchedEntityIds, hassStatesChanged, layoutFlags,
    graphEntityIds, mergeHistory, bucketSeries, valueAt, graphSeries, seriesXs, seriesRange, valueToY, monotonePath, graphPaths, gradientStops,
    GRAPH_HOURS, GRAPH_BUCKETS, GRAPH_PAD, scoreInfo, computeScore, tileStatus, sortedTiles, THRESHOLDS, SCORE_BANDS, AQI_BANDS, TILE_DEFS, CHEMICAL_NAMES, palette };
}
