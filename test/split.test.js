// Geometry tests: every split part must be a closed, consistently oriented solid.
// Run with: npm test

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Load the browser scripts into one global scope, the same way index.html does. (Not a
// separate vm context: global lookups such as Math are many times slower in there.)
for (const f of ['vendor/earcut.js', 'stl.js', 'split.js', 'sample.js', 'exporters.js'])
  vm.runInThisContext(fs.readFileSync(path.join(__dirname, '../src', f), 'utf8'), { filename: f });
const { Split, STL, Sample, Exporters } = vm.runInThisContext('({ Split, STL, Sample, Exporters })');

function sphere(r, rings = 24, segs = 32) {
  const out = [];
  const P = (i, j) => {
    const th = Math.PI * i / rings, ph = 2 * Math.PI * j / segs;
    return [r * Math.sin(th) * Math.cos(ph), r * Math.sin(th) * Math.sin(ph), r * Math.cos(th)];
  };
  for (let i = 0; i < rings; i++) for (let j = 0; j < segs; j++) {
    const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    if (i > 0) out.push(...a, ...b, ...d);
    if (i < rings - 1) out.push(...b, ...c, ...d);
  }
  return new Float32Array(out);
}

function torus(R, r, n = 48, m = 24) {
  const out = [];
  const P = (i, j) => {
    const u = 2 * Math.PI * i / n, v = 2 * Math.PI * j / m;
    return [(R + r * Math.cos(v)) * Math.cos(u), (R + r * Math.cos(v)) * Math.sin(u), r * Math.sin(v)];
  };
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) {
    const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
    out.push(...a, ...b, ...c, ...a, ...c, ...d);
  }
  return new Float32Array(out);
}

const box = (w, d, h) => Sample.extrude([[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]], [], h);

const defaults = { type: 'peg', pattern: 'corners', grid: 2, diameter: 5, depth: 4, clearance: 0.2, margin: 1.5, studSide: 'neg' };

function run(positions, opts) {
  const mesh = Split.prepare(positions);
  const o = { ...defaults, ...opts };
  const a = Split.AXES[o.axis];
  if (o.offset === undefined) o.offset = mesh.bounds.min[a] + mesh.bounds.size[a] * (o.t ?? 0.5);
  return { mesh, res: Split.split(mesh, o) };
}

// touching: allow edges where two closed bodies meet.
function assertSolid(soup, label, { touching = false } = {}) {
  const m = Split.prepare(soup);
  assert.equal(m.edges.open, 0, `${label}: open edges`);
  assert.equal(m.edges.bad, 0, `${label}: non-manifold / flipped edges`);
  if (!touching) assert.equal(m.edges.touching, 0, `${label}: edges shared by more than two faces`);
  assert.ok(Split.volume(soup) > 0, `${label}: volume should be positive`);
}

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

test('input meshes are watertight', () => {
  for (const [name, m] of [['sphere', sphere(20)], ['torus', torus(30, 8)], ['box', box(40, 30, 50)], ['demo', Sample.demoBlock()]]) {
    const mesh = Split.prepare(m);
    assert.ok(mesh.edges.watertight, name);
    assert.ok(mesh.volume > 0, name);
  }
});

test('plain cut: parts are closed and volumes add up', () => {
  for (const [name, m] of [['sphere', sphere(20)], ['torus', torus(30, 8)], ['box', box(40, 30, 50)], ['demo', Sample.demoBlock()]]) {
    for (const axis of ['x', 'y', 'z']) for (const t of [0.3, 0.5, 0.77]) {
      const { mesh, res } = run(m, { axis, t, type: 'none' });
      assertSolid(res.pos, `${name} ${axis}@${t} pos`);
      assertSolid(res.neg, `${name} ${axis}@${t} neg`);
      near(Split.volume(res.pos) + Split.volume(res.neg), mesh.volume, mesh.volume * 1e-4, `${name} ${axis}@${t} volume`);
      assert.equal(res.section.open, 0);
    }
  }
});

test('section topology: torus has a hole on Z and two islands on X', () => {
  assert.equal(run(torus(30, 8), { axis: 'z', type: 'none' }).res.section.islands, 1);
  assert.equal(run(torus(30, 8), { axis: 'z', type: 'none' }).res.section.loops, 2);
  assert.equal(run(torus(30, 8), { axis: 'x', type: 'none' }).res.section.islands, 2);
});

test('cut exactly through vertices is handled', () => {
  // The sphere has a ring of vertices exactly on z = 0 and a meridian on x = 0.
  for (const axis of ['z', 'x']) {
    const { res } = run(sphere(20), { axis, offset: 0 });
    assertSolid(res.pos, `sphere ${axis} pos`); assertSolid(res.neg, `sphere ${axis} neg`);
    assert.equal(res.connectors.length, 4);
  }
  // Cutting right at the top cap of a box must not produce a broken part.
  const { res } = run(box(40, 30, 50), { axis: 'z', offset: 50 - 1e-5, type: 'none' });
  assertSolid(res.neg, 'box neg');
});

test('peg, snap and dowel connectors keep parts watertight', () => {
  for (const type of ['peg', 'snap', 'dowel']) for (const axis of ['x', 'y', 'z']) for (const studSide of ['neg', 'pos']) {
    const { res } = run(box(60, 50, 70), { axis, type, studSide });
    assert.equal(res.connectors.length, 4, `${type} ${axis}: 4 connectors`);
    assertSolid(res.pos, `${type} ${axis} ${studSide} pos`);
    assertSolid(res.neg, `${type} ${axis} ${studSide} neg`);
    if (type === 'dowel') {
      assert.ok(res.pins);
      assertSolid(res.pins, 'pins');
      near(Split.volume(res.pins), 4 * Math.PI * 2.5 ** 2 * 8, 4 * Math.PI * 2.5 ** 2 * 8 * 0.05, 'pin volume');
    }
  }
});

test('peg volumes: stud adds and socket removes material', () => {
  const plain = run(box(60, 50, 70), { axis: 'z', type: 'none' }).res;
  const peg = run(box(60, 50, 70), { axis: 'z', type: 'peg', studSide: 'neg' }).res;
  const stud = Split.volume(peg.neg) - Split.volume(plain.neg);
  const socket = Split.volume(plain.pos) - Split.volume(peg.pos);
  assert.ok(stud > 4 * 0.9 * Math.PI * 2.5 ** 2 * 4 * 0.9, `stud volume ${stud}`);
  assert.ok(socket > stud, 'socket is bigger than the stud');
});

test('connectors stay inside material and clear of holes', () => {
  const { mesh, res } = run(Sample.demoBlock(), { axis: 'z', pattern: 'grid', grid: 3 });
  assert.ok(res.connectors.length >= 4, `placed ${res.connectors.length}`);
  for (const c of res.connectors) {
    // Every connector must have solid material for the full socket depth above it.
    const d = Split.materialDepth(mesh, 'z', res.s, c.u, c.v, 1);
    assert.ok(d >= 4.4, `connector ${c.id} depth ${d}`);
    // ...and must not sit in the round hole (centre -12,0 r=13) or the slot.
    assert.ok(Math.hypot(c.u + 12, c.v) > 13 + 2.7, `connector ${c.id} clear of round hole`);
  }
  assertSolid(res.pos, 'pos'); assertSolid(res.neg, 'neg');
});

test('connectors land in the real section, not the bounding box', () => {
  // A sphere's bounding-box corners are all outside the circular section.
  const { res } = run(sphere(25), { axis: 'z' });
  assert.equal(res.connectors.length, 4);
  for (const c of res.connectors) assert.ok(Math.hypot(c.u, c.v) < 25 - 2.7, 'inside circle');
  assertSolid(res.pos, 'pos'); assertSolid(res.neg, 'neg');
});

test('each island gets its own connectors', () => {
  const { res } = run(torus(30, 8), { axis: 'x', pattern: 'center' });
  assert.equal(res.connectors.length, 2);
  assert.notEqual(res.connectors[0].island, res.connectors[1].island);
});

test('thin sections are skipped rather than broken through', () => {
  // Cut 2 mm from the top: no room for a 4.4 mm socket + floor.
  const { res } = run(box(60, 50, 70), { axis: 'z', offset: 68, studSide: 'neg' });
  assert.equal(res.connectors.length, 0);
  assert.equal(res.skipped, 4);
  assertSolid(res.pos, 'pos'); assertSolid(res.neg, 'neg');
});

test('STL round trip (binary and ASCII)', () => {
  const soup = box(10, 20, 30);
  const back = STL.parse(STL.encodeBinary(soup));
  assert.deepEqual(Array.from(back), Array.from(soup));
  let ascii = 'solid t\n';
  for (let i = 0; i < soup.length; i += 9) {
    ascii += 'facet normal 0 0 0\nouter loop\n';
    for (let k = 0; k < 9; k += 3) ascii += `vertex ${soup[i + k]} ${soup[i + k + 1]} ${soup[i + k + 2]}\n`;
    ascii += 'endloop\nendfacet\n';
  }
  ascii += 'endsolid t\n';
  const parsed = STL.parse(new TextEncoder().encode(ascii).buffer);
  assert.equal(parsed.length, soup.length);
  // Binary file whose header starts with "solid" must still parse as binary.
  const buf = STL.encodeBinary(soup, 'solid but binary');
  assert.equal(STL.parse(buf).length, soup.length);
  assert.throws(() => STL.parse(new TextEncoder().encode('hello').buffer));
});

test('print orientation puts the cut face on the bed', () => {
  const { res } = run(box(60, 50, 70), { axis: 'x', type: 'dowel' });
  for (const side of ['pos', 'neg']) {
    const M = Split.printRotation('x', side, res.kinds[side]);
    const placed = Split.placeOnBed(res[side], M);
    assertSolid(placed, `${side} on bed`);
    // The cut face (60 wide in x → part is 30 long) becomes the bed: height 30.
    let maxZ = -Infinity, minZ = Infinity;
    for (let i = 2; i < placed.length; i += 3) { maxZ = Math.max(maxZ, placed[i]); minZ = Math.min(minZ, placed[i]); }
    near(minZ, 0, 1e-4, 'sits on bed'); near(maxZ, 30, 1e-3, 'height');
    // Only the dowel-hole ceilings overhang (four small bridged discs).
    near(Split.overhangs(res[side], M).area, 4 * Math.PI * 2.7 ** 2, 5, 'hole ceilings only');
  }
  // Stud part goes cut face up: studs stick out of the top.
  const peg = run(box(60, 50, 70), { axis: 'z', type: 'peg', studSide: 'neg' }).res;
  const placed = Split.placeOnBed(peg.neg, Split.printRotation('z', 'neg', 'stud'));
  let maxZ = -Infinity;
  for (let i = 2; i < placed.length; i += 3) maxZ = Math.max(maxZ, placed[i]);
  near(maxZ, 35 + 4, 1e-3, 'studs on top');
});

test('overhangs: a sphere has its lower cap flagged, a box has none', () => {
  const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  assert.ok(Split.overhangs(sphere(20), I).area > 100);
  assert.equal(Split.overhangs(box(10, 10, 10), I).area, 0);
});

// ---------- awkward but common input ----------

const moved = (soup, x, y, z) => soup.map((v, i) => v + [x, y, z][i % 3]);
const join = (...soups) => Float32Array.from(soups.flatMap(s => Array.from(s)));

function insideOut(soup) {
  const out = soup.slice();
  for (let i = 0; i < soup.length; i += 9) for (let k = 0; k < 3; k++) { out[i + 3 + k] = soup[i + 6 + k]; out[i + 6 + k] = soup[i + 3 + k]; }
  return out;
}

// A tapered cylinder, standing on z = 0.
function frustum(r0, r1, h, n = 96) {
  const out = [], P = (r, i, z) => [r * Math.cos(2 * Math.PI * i / n), r * Math.sin(2 * Math.PI * i / n), z];
  for (let i = 0; i < n; i++) {
    const a = P(r0, i, 0), b = P(r0, (i + 1) % n, 0), c = P(r1, (i + 1) % n, h), d = P(r1, i, h);
    out.push(...a, ...b, ...c, ...a, ...c, ...d, 0, 0, 0, ...b, ...a, 0, 0, h, ...d, ...c);
  }
  return new Float32Array(out);
}

test('an inside-out model is turned round and splits into solids', () => {
  for (const type of ['none', 'peg', 'dowel']) {
    const { mesh, res } = run(insideOut(box(60, 50, 70)), { axis: 'z', type });
    assert.ok(mesh.flipped); assert.ok(mesh.volume > 0);
    assertSolid(res.pos, `${type} pos`); assertSolid(res.neg, `${type} neg`);
  }
  assert.equal(Split.prepare(box(10, 10, 10)).flipped, false);
});

test('a cavity is a hole, a body inside another body is not', () => {
  const outer = box(80, 70, 70), inner = moved(box(30, 30, 50), 0, 0, 10);
  const hollow = run(join(outer, insideOut(inner)), { axis: 'z' }).res;
  assert.deepEqual([hollow.section.islands, hollow.section.loops], [1, 2]);
  const nested = run(join(outer, inner), { axis: 'z' }).res;
  assert.deepEqual([nested.section.islands, nested.section.loops], [2, 2]);
  // A cavity inside the nested body belongs to that body.
  const deep = run(join(outer, inner, insideOut(moved(box(10, 10, 30), 0, 0, 20))), { axis: 'z' }).res;
  assert.deepEqual([deep.section.islands, deep.section.loops], [2, 3]);
  for (const [name, r] of Object.entries({ hollow, nested, deep })) {
    assertSolid(r.pos, `${name} pos`); assertSolid(r.neg, `${name} neg`);
    assert.equal(r.connectors.length, 4, name);
    assert.equal(r.skipped, 0, name);
    for (const c of r.connectors) assert.ok(Math.max(Math.abs(c.u), Math.abs(c.v)) > 15 + 2.7, `${name}: clear of the inner body`);
  }
});

test('overlapping bodies: no socket where the other body would fill it', () => {
  const { res } = run(join(box(60, 60, 70), moved(box(60, 60, 70), 40, 5, 3)), { axis: 'z' });
  assertSolid(res.pos, 'pos'); assertSolid(res.neg, 'neg');
  assert.ok(res.connectors.length >= 4);
  // The bodies overlap for 10 < u < 30, -25 < v < 30.
  for (const c of res.connectors) assert.ok(c.u < 10 - 2.7 || c.u > 30 + 2.7 || c.v < -25 - 2.7 || c.v > 30 + 2.7, `${c.u}, ${c.v}`);
});

test('a spot exactly at the edge margin is used', () => {
  // A 10 mm wall with clear = 5 leaves exactly one line for connectors.
  const { res } = run(join(box(60, 50, 70), insideOut(moved(box(40, 30, 50), 0, 0, 10))), { axis: 'z', diameter: 6, margin: 1.8 });
  assert.equal(res.connectors.length, 4);
  assert.equal(res.skipped, 0);
});

test('sloping walls keep their thickness around the socket', () => {
  for (const diameter of [6, 12, 20]) for (const margin of [1, 2]) for (const r1 of [5, 10, 20, 30]) {
    const { res } = run(frustum(50, r1, 60), { axis: 'z', offset: 20, diameter, depth: 10, margin });
    const top = 20 + res.profiles.socketDepth;
    for (const c of res.connectors) {
      const wall = 50 + (r1 - 50) * top / 60 - Math.hypot(c.u, c.v) - res.profiles.R;
      assert.ok(wall > 0.5, `⌀${diameter}, margin ${margin}, r1 ${r1}: wall ${wall}`);
    }
  }
});

test('a detailed outline with no room for connectors is quick', () => {
  const tube = Sample.extrude(Sample.circle(0, 0, 100, 2000), [Sample.circle(0, 0, 95, 2000)], 60);
  const t0 = Date.now();
  const { res } = run(tube, { axis: 'z', pattern: 'grid', grid: 6 });
  assert.equal(res.connectors.length, 0);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`); // used to take most of a minute
});

test('upper-case ASCII STL', () => {
  const s = 'SOLID A\nFACET NORMAL 0 0 1\nOUTER LOOP\nVERTEX 0 0 0\nVERTEX 1 0 0\nVERTEX 0 1 0\nENDLOOP\nENDFACET\nENDSOLID A\n';
  assert.deepEqual(Array.from(STL.parse(new TextEncoder().encode(s).buffer)), [0, 0, 0, 1, 0, 0, 0, 1, 0]);
});

test('print size follows the print orientation', () => {
  const { res } = run(box(60, 50, 70), { axis: 'x', type: 'none' });
  const size = Split.printSize(res.pos, Split.printRotation('x', 'pos', null));
  [70, 50, 30].forEach((v, i) => near(size[i], v, 1e-2, 'size'));
});

test('OpenSCAD export quotes awkward file names', () => {
  const { mesh, res } = run(box(60, 50, 70), { axis: 'z' });
  const scad = Exporters.scad({ name: 'a "b" \\ c\nd.stl', result: res, opts: defaults, bounds: mesh.bounds });
  assert.ok(scad.includes('model = "a \\"b\\" \\\\ c d.stl";'), scad.slice(0, 300));
  assert.ok(scad.startsWith('// SplitForge — parametric split of a "b" \\ c d.stl\n'));
});

test('a handle poking through the wall of a hollow body', () => {
  // The handle covers part of the cavity outline, whichever vertex that outline starts at.
  const cup = join(box(80, 70, 70), insideOut(moved(box(50, 40, 50), 0, 0, 10)));
  for (const [x, y] of [[25, 20], [-25, 20], [25, -20], [-25, -20], [25, 0], [0, 20]]) {
    const { res } = run(join(cup, moved(box(30, 12, 40), x, y, 15)), { axis: 'z', type: 'none' });
    assert.deepEqual([res.section.islands, res.section.loops], [2, 3], `handle at ${x}, ${y}`);
    assertSolid(res.pos, `handle ${x},${y} pos`); assertSolid(res.neg, `handle ${x},${y} neg`);
    near(res.section.area, 80 * 70 - 50 * 40 + 30 * 12, 1, 'area');
  }
});

test('a body partly inside a bigger one still gets connectors', () => {
  for (const [x, y] of [[60, 0], [-60, 0], [0, 60], [0, -60]]) {
    const { res } = run(join(box(80, 80, 70), moved(box(50, 50, 60), x, y, 5)), { axis: 'z', pattern: 'center' });
    assert.equal(new Set(res.connectors.map(c => c.island)).size, 2, `${x}, ${y}`);
  }
});

// Cuts on every axis; both parts must be closed, and the volumes must add up to `volume`.
function assertSplits(soup, volume, label) {
  for (const axis of ['x', 'y', 'z']) for (const t of [0.35, 0.5]) for (const type of ['none', 'peg']) {
    const { mesh, res } = run(soup, { axis, t, type });
    near(mesh.volume, volume, volume * 1e-4, `${label}: volume`);
    const name = `${label} ${axis}@${t} ${type}`;
    assertSolid(res.pos, `${name} pos`, { touching: true }); assertSolid(res.neg, `${name} neg`, { touching: true });
    assert.equal(res.section.open, 0, name);
    if (type === 'none') near(Split.volume(res.pos) + Split.volume(res.neg), volume, volume * 1e-3, `${name}: volume`);
  }
}

test('bodies touching at edges and faces', () => {
  const a = box(40, 40, 60);
  assertSplits(join(a, moved(a, 40, 40, 0)), 2 * 96000, 'edge');
  assertSplits(join(a, moved(a, 40, 0, 0)), 2 * 96000, 'face');
  assertSplits(join(a, moved(a, 0, 0, 60)), 2 * 96000, 'stacked');
  const checker = [[0, 0], [2, 0], [1, 1], [0, 2], [2, 2]].map(([i, j]) => moved(a, i * 40, j * 40, 0));
  assertSplits(join(...checker), 5 * 96000, 'checkerboard');
  assert.ok(Split.prepare(join(...checker)).edges.watertight);
});

test('inside-out bodies beside normal ones', () => {
  const a = box(60, 60, 60), hole = moved(box(20, 20, 30), 0, 0, 10);
  const solid = 216000, cavity = 12000;
  assertSplits(join(a, insideOut(moved(a, 80, 0, 0))), 2 * solid, 'side by side');
  assertSplits(join(a, insideOut(moved(a, 60, 0, 0))), 2 * solid, 'touching');
  assertSplits(join(insideOut(a), moved(a, 0, 60, 0), insideOut(moved(a, 60, 0, 0))), 3 * solid, 'three touching');
  assertSplits(join(a, insideOut(moved(a, 0, 0, 60))), 2 * solid, 'stacked');
  assertSplits(join(a, insideOut(moved(box(30, 30, 50), 40, 3, 2))), solid + 45000, 'overlapping');
  // Cavities stay cavities: one in a normal body, one in an inside-out body.
  assertSplits(join(a, insideOut(hole), insideOut(join(moved(a, 80, 0, 0), insideOut(moved(hole, 80, 0, 0))))), 2 * (solid - cavity), 'cavities');
  assert.equal(Split.prepare(join(a, insideOut(hole))).flipped, false);
  // An open shell elsewhere in the file doesn't stop the others from being put right.
  const m = Split.prepare(join(insideOut(a), moved(a, 80, 0, 0).slice(9)));
  assert.ok(m.flipped); assert.equal(m.edges.open, 3);
});

test('rows of aligned holes: no cracks in the cut faces', () => {
  const square = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s]];
  for (const n of [2, 3, 7]) {
    const L = n * 12 + 6, holes = [];
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) holes.push(square(i * 12 + 6, j * 12 + 6, 6));
    const grille = Sample.extrude(square(0, 0, L), holes, 40);
    assertSolid(grille, `grille ${n}`);
    for (const axis of ['x', 'y', 'z']) for (const type of ['none', 'peg', 'dowel']) {
      const { mesh, res } = run(grille, { axis, t: 0.45, type, pattern: 'grid', grid: 3, diameter: 3, margin: 0.5 });
      assertSolid(res.pos, `grille ${n} ${axis} ${type} pos`); assertSolid(res.neg, `grille ${n} ${axis} ${type} neg`);
      if (type === 'none') near(Split.volume(res.pos) + Split.volume(res.neg), mesh.volume, mesh.volume * 1e-3, 'volume');
    }
  }
});

test('touching normal and inside-out bodies with the triangles shuffled', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const cube = box(20, 20, 20);
  for (let round = 0; round < 25; round++) {
    const bodies = [];
    for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) for (let z = 0; z < 2; z++) {
      if (bodies.length && random() < 0.45) continue;
      const b = moved(cube, x * 20, y * 20, z * 20);
      bodies.push(random() < 0.4 ? insideOut(b) : b);
    }
    const soup = join(...bodies), tris = [];
    for (let i = 0; i < soup.length; i += 9) tris.push(soup.slice(i, i + 9));
    for (let i = tris.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [tris[i], tris[j]] = [tris[j], tris[i]]; }
    assertSplits(join(...tris), bodies.length * 8000, `round ${round}`);
  }
});
