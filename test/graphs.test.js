'use strict';

// Tests for the built-in graph helpers that replace mini-graph-card. History
// comes from HA's `history/stream` with minimal_response: { s: state, lu: epoch
// seconds }. These cover the data handling (merge, purge, time-weighted
// buckets, gaps) and the drawing maths (bounds, no overshoot, threshold
// colours), which is where a graph can quietly show the wrong thing.

const test   = require('node:test');
const assert = require('node:assert/strict');

const {
  graphEntityIds, mergeHistory, bucketSeries, valueAt, graphSeries, seriesXs, seriesRange, valueToY,
  monotonePath, graphPaths, gradientStops, tileStatus,
} = require('../air-quality-card.js');

const st = (s, lu) => ({ s: String(s), lu });
const numbersIn = d => (d.match(/-?\d+(\.\d+)?/g) || []).map(Number);

// ── graphEntityIds ────────────────────────────────────────────────────────────

test('graphEntityIds: tiles plus temperature and humidity, sorted and unique', () => {
  const cfg = {
    pm25_entity: 'sensor.pm25', co2_entity: 'sensor.co2',
    temperature_entity: 'sensor.temp', humidity_entity: 'sensor.hum',
    tile_order: ['co2', 'pm25'],
  };
  assert.deepEqual(graphEntityIds(cfg), ['sensor.co2', 'sensor.hum', 'sensor.pm25', 'sensor.temp']);
});

test('graphEntityIds: includes custom tiles, skips empty and duplicate entities', () => {
  const cfg = {
    pm25_entity: 'sensor.shared', custom_1_entity: 'sensor.shared',
    temperature_entity: '', tile_order: ['pm25', 'custom_1'],
  };
  assert.deepEqual(graphEntityIds(cfg), ['sensor.shared']);
});

test('graphEntityIds: AQI entity alone is not graphed', () => {
  assert.deepEqual(graphEntityIds({ aqi_entity: 'sensor.aqi' }), []);
});

// ── mergeHistory ──────────────────────────────────────────────────────────────

test('mergeHistory: first message becomes the history', () => {
  const msg = { states: { 'sensor.a': [st(1, 100), st(2, 200)] } };
  assert.deepEqual(mergeHistory({}, msg, 0), msg.states);
});

test('mergeHistory: later messages append new states', () => {
  const h = { 'sensor.a': [st(1, 100)] };
  const out = mergeHistory(h, { states: { 'sensor.a': [st(2, 200)] } }, 0);
  assert.deepEqual(out['sensor.a'], [st(1, 100), st(2, 200)]);
});

test('mergeHistory: empty message leaves history unchanged', () => {
  const h = { 'sensor.a': [st(1, 100)] };
  assert.equal(mergeHistory(h, { states: {} }, 0), h);
});

test('mergeHistory: out-of-order states are sorted', () => {
  const h = { 'sensor.a': [st(1, 100), st(3, 300)] };
  const out = mergeHistory(h, { states: { 'sensor.a': [st(2, 200)] } }, 0);
  assert.deepEqual(out['sensor.a'].map(s => s.lu), [100, 200, 300]);
});

test('mergeHistory: purges old states but keeps the value current at the cutoff', () => {
  const h = { 'sensor.a': [st(1, 100), st(5, 200), st(9, 400)] };
  const out = mergeHistory(h, { states: { 'sensor.a': [st(7, 500)] } }, 300);
  // 5 was the value at time 300, so it moves to the cutoff; 1 is dropped
  assert.deepEqual(out['sensor.a'], [st(5, 300), st(9, 400), st(7, 500)]);
});

test('mergeHistory: does not mutate its inputs', () => {
  const h = { 'sensor.a': [st(1, 100), st(9, 400)] };
  const before = JSON.stringify(h);
  mergeHistory(h, { states: { 'sensor.a': [st(7, 500)] } }, 300);
  assert.equal(JSON.stringify(h), before);
});

test('mergeHistory: a new entity in a later message is added', () => {
  const out = mergeHistory({ 'sensor.a': [st(1, 100)] }, { states: { 'sensor.b': [st(4, 150)] } }, 0);
  assert.deepEqual(Object.keys(out).sort(), ['sensor.a', 'sensor.b']);
});

// ── bucketSeries ──────────────────────────────────────────────────────────────

test('bucketSeries: a constant value fills every bucket', () => {
  assert.deepEqual(bucketSeries([st(10, 0)], 0, 400, 4), [10, 10, 10, 10]);
});

test('bucketSeries: values are weighted by how long they lasted', () => {
  // bucket 0 is 0–100: value 10 for 25s, then 20 for 75s → 17.5
  const out = bucketSeries([st(10, 0), st(20, 25)], 0, 200, 2);
  assert.equal(out[0], 17.5);
  assert.equal(out[1], 20);
});

test('bucketSeries: a state from before the window counts from the window start', () => {
  assert.deepEqual(bucketSeries([st(8, -5000)], 0, 200, 2), [8, 8]);
});

test('bucketSeries: unavailable periods become gaps (null), not zero', () => {
  const out = bucketSeries([st(10, 0), st('unavailable', 100), st(30, 300)], 0, 400, 4);
  assert.deepEqual(out, [10, null, null, 30]);
});

test('bucketSeries: unavailable time is excluded from a partly covered bucket', () => {
  // bucket 0: value 10 for 50s, unavailable for 50s → mean is 10, not 5
  assert.deepEqual(bucketSeries([st(10, 0), st('unknown', 50)], 0, 100, 1), [10]);
});

test('bucketSeries: no history gives all nulls', () => {
  assert.deepEqual(bucketSeries([], 0, 100, 3), [null, null, null]);
  assert.deepEqual(bucketSeries(undefined, 0, 100, 2), [null, null]);
});

test('bucketSeries: a state exactly on a bucket boundary starts that bucket', () => {
  assert.deepEqual(bucketSeries([st(1, 0), st(2, 100)], 0, 200, 2), [1, 2]);
});

// ── valueAt / graphSeries / seriesXs ──────────────────────────────────────────

test('valueAt: the last state at or before the time', () => {
  const h = [st(5, 0), st(9, 100)];
  assert.equal(valueAt(h, 50), 5);
  assert.equal(valueAt(h, 100), 9);
  assert.equal(valueAt(h, -1), null);
  assert.equal(valueAt([st(5, 0), st('unavailable', 10)], 20), null);
});

test('graphSeries: ends on the latest value, not the last hour average', () => {
  // above 150 for most of the last bucket, then down to 135: the average is
  // over 150 (amber) but the end of the line must be 135, like the tile
  const h = [st(160, 0), st(135, 380)];
  const out = graphSeries(h, 0, 400, 4);
  assert.ok(out[4] > 150, `last bucket ${out[4]}`);
  assert.equal(out.at(-1), 135);
  assert.equal(out[0], 160);
  assert.equal(out.length, 6);
});

test('seriesXs: edges at 0 and 1, buckets at their middle', () => {
  assert.deepEqual(seriesXs(4), [0, 0.125, 0.375, 0.625, 0.875, 1]);
});

test('graphPaths: uses the given x positions', () => {
  const { line } = graphPaths([1, 2, 3], 100, 40, undefined, 3, [0, 0.9, 1]);
  const xs = numbersIn(line).filter((_, i) => i % 2 === 0);
  assert.ok(xs.includes(90), `${xs}`);
});

// ── seriesRange / valueToY ────────────────────────────────────────────────────

test('seriesRange: min and max ignore gaps', () => {
  assert.deepEqual(seriesRange([3, null, 9, 5]), { lo: 3, hi: 9 });
});

test('seriesRange: a flat non-zero line is widened so it sits mid-height', () => {
  const r = seriesRange([5, 5, 5]);
  assert.ok(r.hi > r.lo);
  assert.equal(valueToY(5, r.lo, r.hi, 40, 0), 20);
});

test('seriesRange: a flat zero line sits on the bottom edge, not mid-height', () => {
  const r = seriesRange([0, 0, 0]);
  assert.equal(valueToY(0, r.lo, r.hi, 40, 3), 37);   // bottom, inside the padding
});

test('graphPaths: a flat zero has a fill no taller than the bottom padding', () => {
  const { area } = graphPaths([0, 0, 0, 0], 100, 40);
  const ys = numbersIn(area).filter((_, i) => i % 2 === 1);
  assert.ok(Math.min(...ys) >= 37, `fill reaches y=${Math.min(...ys)}`);
});

test('graphPaths: a flat negative value still sits mid-height', () => {
  const r = seriesRange([-4, -4]);
  assert.equal(Math.round(valueToY(-4, r.lo, r.hi, 40, 0) * 1e6) / 1e6, 20);
});

test('seriesRange: all gaps gives null', () => {
  assert.equal(seriesRange([null, null]), null);
});

test('valueToY: min maps to the bottom, max to the top, inside the padding', () => {
  assert.equal(valueToY(0, 0, 10, 40, 3), 37);
  assert.equal(valueToY(10, 0, 10, 40, 3), 3);
});

// ── monotonePath / graphPaths ─────────────────────────────────────────────────

test('monotonePath: control points never overshoot the data range', () => {
  const pts = [0, 10, 0, 10, 10, 2, 9].map((y, i) => ({ x: i * 10, y }));
  const ys = numbersIn(monotonePath(pts)).filter((_, i) => i % 2 === 1);
  assert.ok(Math.min(...ys) >= 0 && Math.max(...ys) <= 10, `y values out of range: ${ys}`);
});

test('monotonePath: a single point draws a short visible line', () => {
  assert.match(monotonePath([{ x: 50, y: 20 }]), /^M49\.5,20H50\.5$/);
});

test('graphPaths: line spans the full width', () => {
  const { line } = graphPaths([1, 2, 3, 4], 100, 40);
  const xs = numbersIn(line).filter((_, i) => i % 2 === 0);
  assert.equal(Math.min(...xs), 0);
  assert.equal(Math.max(...xs), 100);
});

test('graphPaths: every y stays inside the box', () => {
  const { line, area } = graphPaths([0, 50, 3, 80, 80, 1, 60], 100, 40);
  for (const d of [line, area]) {
    const ys = numbersIn(d.replace(/[HL]\d+(\.\d+)?,/g, m => m)).filter((_, i) => i % 2 === 1);
    assert.ok(ys.every(y => y >= 0 && y <= 40), `out of box: ${d}`);
  }
});

test('graphPaths: a gap splits the line into separate sub-paths', () => {
  const { line, area } = graphPaths([1, 2, null, 3, 4], 100, 40);
  assert.equal((line.match(/M/g) || []).length, 2);
  assert.equal((area.match(/Z/g) || []).length, 2);
});

test('graphPaths: the area closes down to the bottom edge', () => {
  const { area } = graphPaths([1, 2, 3], 100, 40);
  assert.match(area, /L100,40L0,40Z$/);
});

test('graphPaths: no data gives empty paths', () => {
  assert.deepEqual(graphPaths([null, null], 100, 40), { line: '', area: '' });
});

test('graphPaths: output contains no NaN', () => {
  for (const values of [[5], [0, 0, 0], [null, 7, null], [-3, -3, 4]]) {
    const { line, area } = graphPaths(values, 100, 40);
    assert.doesNotMatch(line + area, /NaN|Infinity/);
  }
});

// ── gradientStops ─────────────────────────────────────────────────────────────

const COLORS = ['good', 'moderate', 'poor', 'bad'];

// The colour at a value, the way SVG reads the stops: the last stop at or
// below the offset wins on a hard edge, and past the end the last colour pads.
function colourAt(g, v) {
  const off = (v - g.from) / (g.to - g.from);
  let c = g.stops[0].color;
  for (const s of g.stops) if (s.offset <= off + 1e-9) c = s.color;
  return c;
}

test('gradientStops: solid bands with hard edges at t1, t2 and t3', () => {
  const g = gradientStops(12, 35, 55, COLORS);
  assert.equal(g.from, 0);
  assert.equal(g.to, 55);
  assert.deepEqual(g.stops.map(s => s.color), ['good', 'good', 'moderate', 'moderate', 'poor', 'poor', 'bad']);
  assert.deepEqual(g.stops.map(s => s.offset), [0, 0.22, 0.22, 0.64, 0.64, 1, 1]);
});

test('gradientStops: graph colour matches the tile status label at every value', () => {
  // VOC defaults: 142 is Good on the tile, so the graph must be green there too
  const cases = [[12, 35, 55], [150, 250, 400], [800, 1000, 1500]];
  for (const [t1, t2, t3] of cases) {
    const g = gradientStops(t1, t2, t3, COLORS);
    const cfg = { voc_t1: t1, voc_t2: t2, voc_t3: t3 };
    for (let i = 0; i <= 40; i++) {
      const v = Math.round((t3 * 1.3 * i) / 40);
      // tileStatus puts a value exactly on a threshold in the lower band; the
      // graph switches colour at the edge, so compare just inside each band
      if ([t1, t2, t3].includes(v)) continue;
      assert.equal(colourAt(g, v), COLORS[tileStatus('voc', v, cfg).idx], `value ${v} with ${t1}/${t2}/${t3}`);
    }
  }
});

test('gradientStops: always 7 stops so the SVG template keeps its shape', () => {
  for (const args of [[12, 35, 55], [5, null, 20], [0, 0, 0], [-10, 0, 10]]) {
    assert.equal(gradientStops(...args, COLORS).stops.length, 7, `${args}`);
  }
});

test('gradientStops: offsets never go backwards for misordered thresholds', () => {
  const offsets = gradientStops(50, 20, 80, COLORS).stops.map(s => s.offset);
  for (let i = 1; i < offsets.length; i++) assert.ok(offsets[i] >= offsets[i - 1], `${offsets}`);
});

test('gradientStops: negative thresholds start the span below zero', () => {
  const g = gradientStops(-10, 0, 10, COLORS);
  assert.equal(g.from, -10);
  assert.deepEqual(g.stops.map(s => s.offset), [0, 0, 0, 0.5, 0.5, 1, 1]);
});

test('gradientStops: a missing threshold gives a single colour', () => {
  const g = gradientStops(5, null, 20, COLORS);
  assert.ok(g.stops.every(s => s.color === 'good'));
});

test('gradientStops: YAML string thresholds work like numbers', () => {
  assert.deepEqual(
    gradientStops('12', '35', '55', COLORS).stops.map(s => s.offset),
    gradientStops(12, 35, 55, COLORS).stops.map(s => s.offset),
  );
});
