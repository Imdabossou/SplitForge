// Split — welds an STL triangle soup, cuts it with an axis-aligned plane, caps both cut
// faces and adds connector geometry. Pure functions with no DOM access, so it also runs
// under the Node tests.
//
// Naming: the "pos" part is the side of the cut where the axis coordinate is greater
// than the cut value (top for Z), the "neg" part is the other side.

const Split = (() => {

  const AXES = { x: 0, y: 1, z: 2 };
  // In-plane axes (u, v) for each cut axis, chosen so that u × v points along +axis.
  const PLANE = { x: [1, 2], y: [2, 0], z: [0, 1] };
  const SEGMENTS = 32;
  const FLOOR = 0.8;             // material that must remain beyond a socket (mm)
  const SOCKET_GAP = 0.4;        // extra socket depth so pegs bottom out cleanly (mm)
  const SNAP_INTERFERENCE = 0.25; // how far a snap bead overlaps the socket mouth (mm)

  // ---------- small helpers ----------

  class Soup {
    constructor() { this.a = new Float32Array(9 * 256); this.n = 0; }
    reserve(k) {
      if (this.n + k <= this.a.length) return;
      const b = new Float32Array(Math.max(this.a.length * 2, this.n + k));
      b.set(this.a.subarray(0, this.n));
      this.a = b;
    }
    p(p) { this.reserve(3); this.a[this.n++] = p[0]; this.a[this.n++] = p[1]; this.a[this.n++] = p[2]; }
    tri(a, b, c) { this.p(a); this.p(b); this.p(c); }
    data() { return this.a.slice(0, this.n); }
  }

  function pointInPoly(xy, x, y) {
    let inside = false;
    for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) {
      const yi = xy[i + 1], yj = xy[j + 1];
      if ((yi > y) !== (yj > y) && x < (xy[j] - xy[i]) * (y - yi) / (yj - yi) + xy[i]) inside = !inside;
    }
    return inside;
  }

  function onOutline(xy, x, y, tol) {
    for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) {
      const dx = xy[i] - xy[j], dy = xy[i + 1] - xy[j + 1], l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - xy[j]) * dx + (y - xy[j + 1]) * dy) / l2)) : 0;
      if (Math.hypot(xy[j] + t * dx - x, xy[j + 1] + t * dy - y) <= tol) return true;
    }
    return false;
  }

  function inBox(b, x, y) { return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]; }

  // ---------- mesh preparation ----------

  // Welds coincident vertices (0.1 µm grid), drops degenerate triangles and reports
  // whether the result is a closed, consistently oriented surface. Bodies that are inside
  // out are turned the right way round.
  function prepare(positions) {
    const { verts: v, ids } = weld(positions);
    const t = new Uint32Array(ids.length);
    let n = 0;
    for (let k = 0; k < ids.length; k += 3) {
      const a = ids[k], b = ids[k + 1], c = ids[k + 2];
      if (a !== b && b !== c && a !== c) { t[n++] = a; t[n++] = b; t[n++] = c; }
    }
    if (!n) throw new Error('Model has no usable triangles');
    const tris = t.slice(0, n);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 3) for (let k = 0; k < 3; k++) {
      if (v[i + k] < min[k]) min[k] = v[i + k];
      if (v[i + k] > max[k]) max[k] = v[i + k];
    }
    const size = [0, 1, 2].map(k => max[k] - min[k]);
    const center = [0, 1, 2].map(k => (max[k] + min[k]) / 2);
    const mesh = { verts: v, tris, vertCount: v.length / 3, triCount: n / 3, bounds: { min, max, size, center } };
    const tangled = orient(mesh);
    if (!tangled.at.length) return mesh;
    // Touching bodies the file order couldn't separate: some may be inside out. Use the
    // orientation found by ray casting if it gives a closed model with at least as much
    // material (less would mean it mistook overlapping bodies for hollow ones). If faces
    // were turned already, the shells were found with the wrong angles: find them again.
    const facing = faceOutwards(mesh, tangled) || (mesh.flipped && tris.slice());
    if (facing) {
      const other = { ...mesh, tris: facing };
      orient(other);
      if (other.edges.watertight && other.volume >= mesh.volume * (1 - 1e-6)) return Object.assign(other, { flipped: true });
    }
    return mesh;
  }

  // Finds the shells of a mesh and orients them. Returns where bodies had to
  // be told apart by angle.
  function orient(mesh) {
    const { edges, shell, closed, tangled } = analyse(mesh.tris, mesh.verts);
    Object.assign(mesh, { edges, shell });
    mesh.flipped = orientShells(mesh, closed);
    mesh.volume = volumeIndexed(mesh.verts, mesh.tris);
    return tangled;
  }

  // Turns the faces around tangled edges away from the solid side, whatever the file says.
  // Works per patch: faces joined by ordinary edges, which already agree with each other.
  // The side of an exposed face is found by counting crossings along the axis it looks
  // along most. A patch that lies entirely against another body faces the opposite way
  // to what it lies against. Returns new triangles, or null if nothing had to turn.
  function faceOutwards(mesh, { at, patch }) {
    const { verts, tris, vertCount, triCount } = mesh;
    const parent = new Uint32Array(vertCount).map((_, i) => i);
    const root = i => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]];
      return i;
    };
    for (let i = 0; i < tris.length; i += 3) for (let e = 1; e < 3; e++) parent[root(tris[i])] = root(tris[i + e]);
    const groups = new Set(at.map(root)), group = t => root(tris[t * 3]);
    const votes = new Map(); // patch → votes for keeping its winding
    const against = new Map(); // patch → [is it wound like the face it lies on?, that face's patch]
    for (let t = 0; t < triCount; t++) {
      const g = group(t);
      if (!groups.has(g)) continue;
      const [A, B, C] = [0, 1, 2].map(k => tris[t * 3 + k] * 3), n = normalOf(verts, tris, t);
      const a = [0, 1, 2].reduce((m, k) => Math.abs(n[k]) > Math.abs(n[m]) ? k : m, 0);
      const axis = 'xyz'[a], [ui, vi] = PLANE[axis], grid = rayGrid(mesh, axis);
      let keep = 0, touches = 0, other = -1;
      for (const w of [[0.211, 0.327, 0.462], [0.443, 0.219, 0.338], [0.317, 0.471, 0.212]]) {
        const [u, v, h] = [ui, vi, a].map(k => w[0] * verts[A + k] + w[1] * verts[B + k] + w[2] * verts[C + k]);
        const c = grid.cell(v, grid.v0, grid.dv) * grid.G + grid.cell(u, grid.u0, grid.du);
        let crossings = 0, touching = -1;
        for (let q = grid.start[c]; q < grid.start[c + 1]; q++) {
          const o = grid.items[q] / 3;
          if (o === t || group(o) !== g) continue;
          const d = heightAt(verts, tris, o * 3, ui, vi, a, u, v) - h;
          if (Math.abs(d) < 1e-4) touching = o; else if (d > 0) crossings++;
        }
        if (touching >= 0) { touches++; other = touching; }
        keep += (n[a] > 0) === (crossings % 2 === 0) ? 1 : -1;
      }
      const p = patch[t];
      if (touches < 2) votes.set(p, (votes.get(p) || 0) + keep);
      else if (!against.has(p)) against.set(p, [normalOf(verts, tris, other)[a] > 0 === n[a] > 0, patch[other]]);
    }
    const turned = new Map([...votes].map(([p, v]) => [p, v < 0]));
    for (const [p, [alike, o]] of against)
      if (!turned.has(p)) turned.set(p, turned.has(o) ? alike !== turned.get(o) : false);
    if (![...turned.values()].includes(true)) return null;
    const out = tris.slice();
    for (let t = 0; t < triCount; t++)
      if (turned.get(patch[t])) { out[t * 3 + 1] = tris[t * 3 + 2]; out[t * 3 + 2] = tris[t * 3 + 1]; }
    return out;
  }

  function normalOf(verts, tris, t) {
    const [A, B, C] = [0, 1, 2].map(k => tris[t * 3 + k] * 3);
    const [ax, ay, az] = [0, 1, 2].map(k => verts[B + k] - verts[A + k]), [bx, by, bz] = [0, 1, 2].map(k => verts[C + k] - verts[A + k]);
    return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
  }

  // Turns inside-out bodies the right way round and returns whether there were any. An
  // inward-facing shell inside another body is a cavity and stays as it is, unless the
  // body around it is inside out too.
  function orientShells(mesh, closed) {
    const { verts, tris, shell } = mesh, count = closed.length;
    const vol = new Float64Array(count), size = new Uint32Array(count);
    for (let t = 0; t < shell.length; t++) {
      vol[shell[t]] += tetra(verts, tris[t * 3] * 3, tris[t * 3 + 1] * 3, tris[t * 3 + 2] * 3) / 6;
      size[shell[t]]++;
    }
    const inward = vol.map((x, i) => closed[i] && x < 0 ? 1 : 0);
    if (!inward.includes(1)) return false;
    const around = count > 1 ? outermostShells(mesh, vol, size) : [0];
    let flipped = false;
    for (let t = 0; t < shell.length; t++) {
      if (!inward[around[shell[t]]]) continue;
      const b = tris[t * 3 + 1]; tris[t * 3 + 1] = tris[t * 3 + 2]; tris[t * 3 + 2] = b;
      flipped = true;
    }
    return flipped;
  }

  // For each shell, the biggest shell that contains it, or itself. Counts crossings along
  // +Z from points spread over the shell; nearly all of them must be inside.
  function outermostShells(mesh, vol, size) {
    const { verts, tris, shell } = mesh, g = rayGrid(mesh, 'z'), count = size.length;
    const members = Array.from(size, () => []), seen = new Uint32Array(count);
    for (let t = 0; t < shell.length; t++) {
      const s = shell[t], step = Math.ceil(size[s] / 24);
      if (seen[s]++ % step === 0) members[s].push(t);
    }
    return members.map((picked, s) => {
      const hits = new Map();
      for (const t of picked) {
        // An uneven mix of the corners keeps the ray off the edges of tidy models.
        const p = [0, 1, 2].map(k => 0.211 * verts[tris[t * 3] * 3 + k] + 0.327 * verts[tris[t * 3 + 1] * 3 + k] + 0.462 * verts[tris[t * 3 + 2] * 3 + k]);
        const odd = new Set(), c = g.cell(p[1], g.v0, g.dv) * g.G + g.cell(p[0], g.u0, g.du);
        for (let q = g.start[c]; q < g.start[c + 1]; q++) {
          const o = shell[g.items[q] / 3];
          if (o === s) continue;
          const h = heightAt(verts, tris, g.items[q], 0, 1, 2, p[0], p[1]);
          if (h > p[2] && !odd.delete(o)) odd.add(o);
        }
        for (const o of odd) hits.set(o, (hits.get(o) || 0) + 1);
      }
      let best = s;
      for (const [o, n] of hits)
        if (n >= picked.length * 0.95 && Math.abs(vol[o]) > Math.abs(vol[best])) best = o;
      return best;
    });
  }

  // Open-addressing hash tables on typed arrays: several times faster than Map on
  // million-triangle models, and without Map's limit of about 16.7 million entries.
  function tableSize(n) { return 2 ** Math.ceil(Math.log2(Math.max(16, n * 1.5))); }

  function mix(h) {
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return h ^ (h >>> 16);
  }

  function weld(positions) {
    const q = 1e4, n = positions.length / 3, size = tableSize(n), mask = size - 1;
    const table = new Uint32Array(size); // vertex id + 1, 0 = free
    const ids = new Uint32Array(n), verts = new Float64Array(n * 3), grid = new Float64Array(n * 3);
    let count = 0;
    for (let k = 0; k < n; k++) {
      const x = positions[k * 3], y = positions[k * 3 + 1], z = positions[k * 3 + 2];
      const gx = Math.round(x * q), gy = Math.round(y * q), gz = Math.round(z * q);
      let h = mix(mix(mix(gx | 0) + gy | 0) + gz | 0) & mask;
      for (;;) {
        const id = table[h];
        if (!id) {
          verts[count * 3] = x; verts[count * 3 + 1] = y; verts[count * 3 + 2] = z;
          grid[count * 3] = gx; grid[count * 3 + 1] = gy; grid[count * 3 + 2] = gz;
          ids[k] = count;
          table[h] = ++count;
          break;
        }
        const g = (id - 1) * 3;
        if (grid[g] === gx && grid[g + 1] === gy && grid[g + 2] === gz) { ids[k] = id - 1; break; }
        h = (h + 1) & mask;
      }
    }
    return { verts: verts.slice(0, count * 3), ids };
  }

  // Edge check plus the separate shells of a mesh.
  // open: edges used by one triangle; bad: edges used unequally in the two directions
  // (inconsistent winding or stray faces); touching: edges where closed bodies meet, used
  // more than once but equally in both directions.
  // shell: shell number per triangle; bodies that only touch are separate shells.
  // closed: per shell, whether it is closed. tangled: a vertex of each edge that
  // needed angles, and the patches of faces joined by ordinary edges.
  function analyse(tris, verts) {
    const size = tableSize(tris.length), mask = size - 1, T = tris.length / 3;
    const lo = new Uint32Array(size), hi = new Uint32Array(size);
    const fwd = new Uint32Array(size), rev = new Uint32Array(size);
    const first = new Uint32Array(size), last = new Uint32Array(size);
    const find = (l, m) => {
      let h = mix(mix(l) + m | 0) & mask;
      while (fwd[h] + rev[h] && (lo[h] !== l || hi[h] !== m)) h = (h + 1) & mask;
      return h;
    };
    for (let i = 0; i < tris.length; i += 3) for (let e = 0; e < 3; e++) {
      const a = tris[i + e], b = tris[i + (e + 1) % 3], l = Math.min(a, b), m = Math.max(a, b);
      const h = find(l, m);
      if (fwd[h] + rev[h] === 0) { lo[h] = l; hi[h] = m; first[h] = i / 3; }
      last[h] = i / 3;
      if (a < b) fwd[h]++; else rev[h]++;
    }
    const parent = new Uint32Array(T).map((_, t) => t);
    const join = (s, t) => { parent[root(s)] = root(t); };
    const root = t => {
      while (parent[t] !== t) t = parent[t] = parent[parent[t]];
      return t;
    };
    let open = 0, bad = 0, touching = 0;
    const tangled = { at: [], patch: null };
    for (let h = 0; h < size; h++) {
      const f = fwd[h], r = rev[h];
      if (f + r === 2) join(first[h], last[h]);
      if (f + r === 1) open++; else if (f !== r) bad++; else if (f > 1) touching++;
    }
    if (touching) {
      // Files list bodies one after another, so a body ends wherever all edges so far are
      // closed. Only bodies mixed within such a run have to be told apart by angle.
      const run = bodyRuns(tris, verts, size, find), meets = new Map();
      for (let i = 0; i < tris.length; i += 3) for (let e = 0; e < 3; e++) {
        const a = tris[i + e], b = tris[i + (e + 1) % 3], h = find(Math.min(a, b), Math.max(a, b));
        if (fwd[h] < 2 || fwd[h] !== rev[h]) continue;
        const key = run[i / 3] * size + h;
        if (!meets.has(key)) meets.set(key, { h, fwd: [], rev: [] });
        meets.get(key)[a < b ? 'fwd' : 'rev'].push({ t: i / 3, c: tris[i + (e + 2) % 3] });
      }
      tangled.patch = parent.map((_, t) => root(t));
      for (const m of meets.values()) {
        if (m.fwd.length > 1) tangled.at.push(lo[m.h]);
        for (const [r, f] of m.fwd.length > 1 ? pairFaces(verts, lo[m.h], hi[m.h], m) : [[m.rev[0].t, m.fwd[0].t]]) join(r, f);
      }
    }
    const number = new Map(), shell = new Uint32Array(T);
    for (let t = 0; t < T; t++) {
      const r = root(t);
      if (!number.has(r)) number.set(r, number.size);
      shell[t] = number.get(r);
    }
    const closed = new Uint8Array(number.size).fill(1);
    if (open + bad) for (let h = 0; h < size; h++)
      if (fwd[h] !== rev[h]) closed[shell[first[h]]] = closed[shell[last[h]]] = 0;
    return { edges: { open, bad, touching, watertight: open === 0 && bad === 0 }, shell, closed, tangled };
  }

  // Numbers the runs of triangles that are closed by themselves. A run without volume is
  // just the two sides of a shared wall, which means the triangles aren't in body order;
  // then everything counts as one run.
  function bodyRuns(tris, verts, size, find) {
    const run = new Uint32Array(tris.length / 3), balance = new Int32Array(size);
    let unbalanced = 0, n = 0, vol = 0, total = 0;
    for (let i = 0; i < tris.length; i += 3) {
      for (let e = 0; e < 3; e++) {
        const a = tris[i + e], b = tris[i + (e + 1) % 3], h = find(Math.min(a, b), Math.max(a, b));
        const was = balance[h];
        balance[h] += a < b ? 1 : -1;
        unbalanced += (balance[h] !== 0) - (was !== 0);
      }
      run[i / 3] = n;
      const v = tetra(verts, tris[i] * 3, tris[i + 1] * 3, tris[i + 2] * 3);
      vol += v; total += Math.abs(v);
      if (unbalanced) continue;
      if (Math.abs(vol) <= total * 1e-9) return run.fill(0);
      n++; vol = 0; total = 0;
    }
    return run;
  }

  // Pairs up the faces of the bodies meeting at edge a-b. Going anticlockwise round the
  // edge, solid material starts at a 'rev' face and ends at the next 'fwd' face.
  function pairFaces(verts, a, b, { fwd, rev }) {
    const P = i => [verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]];
    const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
    const o = P(a), along = P(b).map((x, k) => x - o[k]), len = Math.hypot(...along), d = along.map(x => x / len);
    const k = d.map(Math.abs).indexOf(Math.min(...d.map(Math.abs)));
    const x = cross(d, [0, 1, 2].map(i => i === k ? 1 : 0)), y = cross(d, x);
    const angle = ({ c }) => { const w = P(c).map((v, i) => v - o[i]); return Math.atan2(dot(w, y), dot(w, x)); };
    const fa = fwd.map(angle), ra = rev.map(angle), pairs = [];
    rev.forEach((r, i) => {
      fwd.forEach((f, j) => {
        const turn = Math.round((((fa[j] - ra[i]) / (2 * Math.PI)) % 1 + 1) % 1 * 1e5) % 1e5 || 1e5; // no turn = full turn
        pairs.push({ i, j, turn });
      });
    });
    pairs.sort((p, q) => p.turn - q.turn);
    const usedR = new Set(), usedF = new Set(), out = [];
    for (const { i, j } of pairs) {
      if (usedR.has(i) || usedF.has(j)) continue;
      usedR.add(i); usedF.add(j);
      out.push([rev[i].t, fwd[j].t]);
    }
    return out;
  }

  function tetra(v, a, b, c) {
    return v[a] * (v[b + 1] * v[c + 2] - v[b + 2] * v[c + 1])
         - v[a + 1] * (v[b] * v[c + 2] - v[b + 2] * v[c])
         + v[a + 2] * (v[b] * v[c + 1] - v[b + 1] * v[c]);
  }

  function volumeIndexed(v, t) {
    let vol = 0;
    for (let i = 0; i < t.length; i += 3) vol += tetra(v, t[i] * 3, t[i + 1] * 3, t[i + 2] * 3);
    return vol / 6;
  }

  function volume(soup) {
    let vol = 0;
    for (let i = 0; i < soup.length; i += 9) {
      const [ax, ay, az, bx, by, bz, cx, cy, cz] = soup.subarray(i, i + 9);
      vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    return vol / 6;
  }

  // ---------- ray casting along the cut axis (for socket depth checks) ----------

  function rayGrid(mesh, axis) {
    mesh._grids = mesh._grids || {};
    if (mesh._grids[axis]) return mesh._grids[axis];
    const [ui, vi] = PLANE[axis], { verts, tris, bounds } = mesh;
    const G = Math.max(8, Math.min(256, Math.round(Math.sqrt(mesh.triCount / 4))));
    const u0 = bounds.min[ui], v0 = bounds.min[vi];
    const du = (bounds.size[ui] || 1) / G, dv = (bounds.size[vi] || 1) / G;
    const cell = (x, o, d) => {
      const i = ((x - o) / d) | 0;
      return i < 0 ? 0 : i >= G ? G - 1 : i;
    };
    // Two passes into one packed index array (cell k owns items[start[k]..start[k+1]]).
    const T = mesh.triCount, box = new Int32Array(T * 4), start = new Uint32Array(G * G + 1);
    for (let t = 0; t < T; t++) {
      const A = tris[t * 3] * 3, B = tris[t * 3 + 1] * 3, C = tris[t * 3 + 2] * 3;
      const ua = verts[A + ui], ub = verts[B + ui], uc = verts[C + ui];
      const va = verts[A + vi], vb = verts[B + vi], vc = verts[C + vi];
      const i0 = cell(Math.min(ua, ub, uc), u0, du), i1 = cell(Math.max(ua, ub, uc), u0, du);
      const j0 = cell(Math.min(va, vb, vc), v0, dv), j1 = cell(Math.max(va, vb, vc), v0, dv);
      box[t * 4] = i0; box[t * 4 + 1] = i1; box[t * 4 + 2] = j0; box[t * 4 + 3] = j1;
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) start[j * G + i + 1]++;
    }
    for (let k = 0; k < G * G; k++) start[k + 1] += start[k];
    const items = new Uint32Array(start[G * G]), fill = start.slice(0, G * G);
    for (let t = 0; t < T; t++)
      for (let j = box[t * 4 + 2]; j <= box[t * 4 + 3]; j++)
        for (let i = box[t * 4]; i <= box[t * 4 + 1]; i++) items[fill[j * G + i]++] = t * 3;
    return (mesh._grids[axis] = { G, u0, v0, du, dv, start, items, cell });
  }

  // Height along axis a where the line through (u, v) meets triangle t, or NaN.
  function heightAt(verts, tris, t, ui, vi, a, u, v) {
    const A = tris[t] * 3, B = tris[t + 1] * 3, C = tris[t + 2] * 3;
    const au = verts[A + ui], av = verts[A + vi], bu = verts[B + ui], bv = verts[B + vi], cu = verts[C + ui], cv = verts[C + vi];
    const det = (bv - cv) * (au - cu) + (cu - bu) * (av - cv);
    if (Math.abs(det) < 1e-12) return NaN;
    const l1 = ((bv - cv) * (u - cu) + (cu - bu) * (v - cv)) / det;
    const l2 = ((cv - av) * (u - cu) + (au - cu) * (v - cv)) / det;
    const l3 = 1 - l1 - l2;
    if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) return NaN;
    return l1 * verts[A + a] + l2 * verts[B + a] + l3 * verts[C + a];
  }

  // Distance from the cut plane to the first surface in direction dir (+1/-1) at (u, v).
  function materialDepth(mesh, axis, s, u, v, dir) {
    const g = rayGrid(mesh, axis), a = AXES[axis], [ui, vi] = PLANE[axis], { verts, tris } = mesh;
    const k = g.cell(v, g.v0, g.dv) * g.G + g.cell(u, g.u0, g.du);
    let best = Infinity;
    for (let q = g.start[k]; q < g.start[k + 1]; q++) {
      const d = (heightAt(verts, tris, g.items[q], ui, vi, a, u, v) - s) * dir;
      if (d > 0 && d < best) best = d;
    }
    return best;
  }

  // ---------- cutting ----------

  // Moves the cut slightly if any vertex sits on it, so every triangle is strictly on
  // one side or crosses the plane. Keeps the cut topology simple and watertight.
  function nudge(verts, a, s) {
    const eps = 1e-4;
    for (let tries = 0; tries < 50; tries++) {
      let hit = false;
      for (let i = a; i < verts.length; i += 3) if (Math.abs(verts[i] - s) < eps) { hit = true; break; }
      if (!hit) return s;
      s += 3 * eps;
    }
    return s;
  }

  function cutMesh(mesh, a, s) {
    const { verts, tris, shell, vertCount } = mesh;
    const pos = new Soup(), neg = new Soup();
    const pts = [], memo = new Map(), segs = [];
    const V = i => [verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]];
    // Intersection points are memoised per edge and always computed in the same
    // vertex order, so neighbouring triangles share bit-identical points.
    const xpt = (i, j) => {
      const lo = Math.min(i, j), hi = Math.max(i, j), key = lo * vertCount + hi;
      let id = memo.get(key);
      if (id === undefined) {
        const da = verts[lo * 3 + a] - s, db = verts[hi * 3 + a] - s, t = da / (da - db);
        const p = [0, 1, 2].map(k => verts[lo * 3 + k] + (verts[hi * 3 + k] - verts[lo * 3 + k]) * t);
        p[a] = s;
        id = pts.length;
        pts.push(p);
        memo.set(key, id);
      }
      return id;
    };
    for (let t = 0; t < tris.length; t += 3) {
      const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
      const s0 = verts[i0 * 3 + a] > s, s1 = verts[i1 * 3 + a] > s, s2 = verts[i2 * 3 + a] > s;
      if (s0 && s1 && s2) { pos.tri(V(i0), V(i1), V(i2)); continue; }
      if (!s0 && !s1 && !s2) { neg.tri(V(i0), V(i1), V(i2)); continue; }
      // Rotate (keeping winding) so A is the vertex alone on its side.
      let A, B, C, loneUp;
      if (s0 === s1) { A = i2; B = i0; C = i1; loneUp = s2; }
      else if (s0 === s2) { A = i1; B = i2; C = i0; loneUp = s1; }
      else { A = i0; B = i1; C = i2; loneUp = s0; }
      const P = xpt(A, B), Q = xpt(A, C);
      const lone = loneUp ? pos : neg, pair = loneUp ? neg : pos;
      lone.tri(V(A), pts[P], pts[Q]);
      pair.tri(pts[P], V(B), V(C));
      pair.tri(pts[P], V(C), pts[Q]);
      segs.push(loneUp ? [Q, P, shell[t / 3]] : [P, Q, shell[t / 3]]);
    }
    return { pos, neg, pts, segs };
  }

  // Chains cut segments into closed loops, one shell at a time so that bodies touching at
  // an edge don't get mixed up. Small gaps from non-manifold input are bridged; chains
  // that can't be closed are counted and dropped.
  function buildLoops(segs, pts, ui, vi, tol) {
    const shells = new Map();
    for (const [f, t, sh] of segs) {
      if (f === t) continue;
      let next = shells.get(sh);
      if (!next) shells.set(sh, (next = new Map()));
      let l = next.get(f);
      if (!l) next.set(f, (l = []));
      l.push(t);
    }
    const loops = [], chains = [];
    for (const next of shells.values()) for (const start of next.keys()) {
      while (next.get(start).length) {
        // Walk on, taking out a loop each time the path comes back to a point on it.
        const path = [start], at = new Map([[start, 0]]);
        for (;;) {
          const l = next.get(path[path.length - 1]);
          if (!l || !l.length) break;
          const id = l.pop(), k = at.get(id);
          if (k === undefined) { at.set(id, path.length); path.push(id); continue; }
          const loop = path.splice(k + 1);
          for (const p of loop) at.delete(p);
          loops.push([id, ...loop]);
        }
        if (path.length > 1) chains.push(path);
      }
    }
    const d2 = (p, q) => (p[ui] - q[ui]) ** 2 + (p[vi] - q[vi]) ** 2, tol2 = tol * tol;
    for (let merged = true; merged && chains.length;) {
      merged = false;
      for (let i = 0; i < chains.length && !merged; i++) {
        const c = chains[i], end = pts[c[c.length - 1]];
        if (c.length > 2 && d2(end, pts[c[0]]) < tol2) { loops.push(c); chains.splice(i, 1); merged = true; break; }
        for (let j = 0; j < chains.length; j++) {
          if (j !== i && d2(end, pts[chains[j][0]]) < tol2) {
            chains[i] = c.concat(chains[j]);
            chains.splice(j, 1);
            merged = true;
            break;
          }
        }
      }
    }
    const out = [];
    for (const ids of loops) {
      if (ids.length < 3) continue;
      const xy = new Float64Array(ids.length * 2);
      const box = [Infinity, Infinity, -Infinity, -Infinity];
      ids.forEach((id, k) => {
        const x = pts[id][ui], y = pts[id][vi];
        xy[k * 2] = x; xy[k * 2 + 1] = y;
        box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
      });
      let area = 0;
      for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) area += xy[j] * xy[i + 1] - xy[i] * xy[j + 1];
      if (Math.abs(area / 2) < 1e-9) continue;
      out.push({ ids, xy, box, area: Math.abs(area / 2), sign: Math.sign(area) });
    }
    return { loops: out, open: chains.length };
  }

  // Whether loop L lies inside loop M. Bodies in one STL may overlap, so one vertex is not
  // enough: vertices all round L must be inside, apart from any that touch M's outline.
  function loopInside(L, M) {
    const n = L.xy.length / 2, count = Math.min(n, 24);
    let inside = 0;
    for (let k = 0; k < count; k++) {
      const i = Math.floor(k * n / count) * 2, x = L.xy[i], y = L.xy[i + 1];
      if (inBox(M.box, x, y) && pointInPoly(M.xy, x, y)) inside++;
      else if (!onOutline(M.xy, x, y, 1e-3)) return false;
    }
    return inside > 0;
  }

  // Groups loops into islands (an outer boundary plus its holes). A loop inside another
  // is a hole if it runs the opposite way round, and a separate body if it runs the same
  // way (overlapping bodies in one STL), which gets its own cap.
  function buildIslands(loops) {
    const islands = [], islandOf = new Map();
    const order = loops.map((_, i) => i).sort((i, j) => loops[j].area - loops[i].area);
    const isHoleOf = new Map(); // hole loop → outer loop it belongs to
    order.forEach((i, rank) => {
      const L = loops[i];
      // Walk the enclosing loops from the outside in; `open` holds the bodies we are in.
      const open = [];
      for (let k = 0; k < rank; k++) {
        const j = order[k];
        if (!loopInside(L, loops[j])) continue;
        if (isHoleOf.has(j)) { const at = open.lastIndexOf(isHoleOf.get(j)); if (at >= 0) open.splice(at, 1); }
        else open.push(j);
      }
      const parent = open[open.length - 1];
      if (parent !== undefined && L.sign !== loops[parent].sign) {
        isHoleOf.set(i, parent);
        const isl = islands[islandOf.get(parent)];
        isl.holes.push(L);
        isl.area -= L.area;
      } else {
        islandOf.set(i, islands.length);
        islands.push({ outer: L, holes: [], area: L.area, nested: parent !== undefined });
      }
    });
    for (const isl of islands) {
      // Area centroid, used for the "center" pattern.
      let cx = 0, cy = 0, A = 0;
      for (const [L, sign] of [[isl.outer, 1], ...isl.holes.map(h => [h, -1])]) {
        const xy = L.xy;
        let a = 0, mx = 0, my = 0;
        for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) {
          const c = xy[j] * xy[i + 1] - xy[i] * xy[j + 1];
          a += c; mx += (xy[j] + xy[i]) * c; my += (xy[j + 1] + xy[i + 1]) * c;
        }
        // Signed area and moments flip together with winding; normalise to the loop's role.
        const k = sign * Math.sign(a);
        A += k * a / 2; cx += k * mx / 6; cy += k * my / 6;
      }
      isl.centroid = A > 1e-9 ? [cx / A, cy / A] : [(isl.outer.box[0] + isl.outer.box[2]) / 2, (isl.outer.box[1] + isl.outer.box[3]) / 2];
    }
    return islands;
  }

  // ---------- connector placement ----------

  function patternPoints(pattern, grid, box, centroid) {
    let [x0, y0, x1, y1] = box;
    if (x1 < x0) x0 = x1 = (x0 + x1) / 2;
    if (y1 < y0) y0 = y1 = (y0 + y1) / 2;
    const xm = (x0 + x1) / 2, ym = (y0 + y1) / 2;
    switch (pattern) {
      case 'center': return [centroid];
      case 'mid': return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [xm, y0], [x1, ym], [xm, y1], [x0, ym]];
      case 'grid': {
        const out = [];
        for (let i = 0; i < grid; i++) for (let j = 0; j < grid; j++)
          out.push([grid > 1 ? x0 + (x1 - x0) * i / (grid - 1) : xm, grid > 1 ? y0 + (y1 - y0) * j / (grid - 1) : ym]);
        return out;
      }
      default: return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    }
  }

  // Row-bucketed index of every outline edge, so the placement search only looks at edges
  // near the point instead of the whole section.
  function sectionIndex(islands, clear) {
    const E = [], owner = [];
    let lo = Infinity, hi = -Infinity;
    islands.forEach((isl, ii) => {
      for (const { xy, box } of [isl.outer, ...isl.holes]) {
        lo = Math.min(lo, box[1]); hi = Math.max(hi, box[3]);
        for (let i = 0, j = xy.length - 2; i < xy.length; j = i, i += 2) { E.push(xy[j], xy[j + 1], xy[i], xy[i + 1]); owner.push(ii); }
      }
    });
    const N = Math.max(1, Math.min(512, owner.length)), dv = (hi - lo) / N || 1;
    const row = y => Math.max(0, Math.min(N - 1, Math.floor((y - lo) / dv)));
    const rows = Array.from({ length: N }, () => []);
    for (let e = 0; e < owner.length; e++) {
      const y0 = Math.min(E[e * 4 + 1], E[e * 4 + 3]) - clear, y1 = Math.max(E[e * 4 + 1], E[e * 4 + 3]) + clear;
      for (let r = row(y0); r <= row(y1); r++) rows[r].push(e);
    }
    const c2 = Math.max(0, clear - 1e-6) ** 2; // tolerance for spots exactly at the limit
    const odd = new Uint8Array(islands.length);
    // True if (x, y) is in the material of island ii and of no other island, and at least
    // `clear` away from every outline.
    return (ii, x, y) => {
      if (y < lo || y > hi) return false;
      const near = rows[row(y)];
      odd.fill(0);
      let inside = 0;
      for (const e of near) {
        const ax = E[e * 4], ay = E[e * 4 + 1], bx = E[e * 4 + 2], by = E[e * 4 + 3];
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        if ((ax + t * dx - x) ** 2 + (ay + t * dy - y) ** 2 < c2) return false;
        if ((ay > y) !== (by > y) && x < dx * (y - ay) / dy + ax) inside += (odd[owner[e]] ^= 1) ? 1 : -1;
      }
      return inside === 1 && odd[ii] === 1;
    };
  }

  // Places connectors per island, nudging each pattern point to the nearest spot that
  // is inside material, clear of every edge and deep enough for its socket.
  function placeConnectors(islands, o, depthOk) {
    const clear = o.reach + o.margin, minSpacing = 2 * o.reach + o.margin;
    const placed = [], index = sectionIndex(islands, clear);
    let skipped = 0;
    islands.forEach((isl, ii) => {
      if (isl.nested) return; // already solid inside another body, which gets the connectors
      const b = isl.outer.box;
      const ok = (x, y) => inBox(b, x, y) &&
        placed.every(p => Math.hypot(p.u - x, p.v - y) >= minSpacing - 1e-6) &&
        index(ii, x, y) && depthOk(x, y);
      const cands = [];
      for (const c of patternPoints(o.pattern, o.grid, [b[0] + clear, b[1] + clear, b[2] - clear, b[3] - clear], isl.centroid))
        if (cands.every(q => Math.hypot(q[0] - c[0], q[1] - c[1]) >= minSpacing * 0.5)) cands.push(c);
      const step = Math.max(o.reach * 0.5, 0.5);
      // Far enough to sweep the whole island. Once such a sweep finds nothing the island
      // is full, so later points only get a short local search.
      let maxR = Math.hypot(b[2] - b[0], b[3] - b[1]);
      for (const [cx, cy] of cands) {
        let found = ok(cx, cy) ? [cx, cy] : null;
        for (let r = step; !found && r <= maxR; r += step) {
          const n = Math.max(8, Math.ceil(2 * Math.PI * r / step));
          let best = null, bestD = Infinity;
          for (let k = 0; k < n; k++) {
            const x = cx + r * Math.cos(2 * Math.PI * k / n), y = cy + r * Math.sin(2 * Math.PI * k / n);
            // Prefer moving toward the island centre so corners pull inward evenly.
            const d = Math.hypot(x - isl.centroid[0], y - isl.centroid[1]);
            if (d < bestD && ok(x, y)) { best = [x, y]; bestD = d; }
          }
          found = best;
        }
        if (found) placed.push({ u: found[0], v: found[1], island: ii });
        else { skipped++; maxR = Math.min(maxR, 4 * o.reach); }
      }
    });
    return { placed, skipped };
  }

  // ---------- connector geometry ----------

  function ringPoint(f, u, v, r, k, h) {
    const t = 2 * Math.PI * k / SEGMENTS, p = [0, 0, 0];
    p[f.ui] = u + r * Math.cos(t);
    p[f.vi] = v + r * Math.sin(t);
    p[f.a] = f.s + h;
    return p;
  }

  function ring(f, u, v, r, h) {
    return Array.from({ length: SEGMENTS }, (_, k) => ringPoint(f, u, v, r, k, h));
  }

  // Revolves a profile of [radius, distance] pairs around the connector axis, starting
  // at the cut plane and travelling in direction dir. A radius of 0 is an apex.
  function revolve(out, f, u, v, profile, dir, outward) {
    const rings = profile.map(([r, h]) => r > 0 ? ring(f, u, v, r, dir * h) : ringPoint(f, u, v, 0, 0, dir * h));
    const flip = (dir < 0) !== outward;
    const emit = (a, b, c) => flip ? out.tri(a, c, b) : out.tri(a, b, c);
    for (let k = 0; k + 1 < rings.length; k++) {
      const A = rings[k], B = rings[k + 1], aRing = Array.isArray(A[0]), bRing = Array.isArray(B[0]);
      for (let j = 0; j < SEGMENTS; j++) {
        const n = (j + 1) % SEGMENTS;
        if (aRing && bRing) { emit(A[j], B[j], B[n]); emit(A[j], B[n], A[n]); }
        else if (aRing) emit(A[j], B, A[n]);
        else if (bRing) emit(A, B[j], B[n]);
      }
    }
  }

  function profiles(o) {
    const r = o.diameter / 2, R = r + o.clearance, d = o.depth, D = d + SOCKET_GAP;
    const c = Math.min(0.4, 0.3 * r, 0.2 * d);
    if (o.type === 'snap') {
      const b = o.clearance + SNAP_INTERFERENCE;
      return {
        r, R, reach: R + b, socketDepth: D,
        stud: [[r, 0], [r, 0.45 * d], [r + b, 0.6 * d], [r, 0.75 * d], [r, d - c], [r - c, d], [0, d]],
        socket: [[R, 0], [R, 0.45 * d], [R + b, 0.6 * d], [R, 0.75 * d], [R, D], [0, D]],
      };
    }
    return {
      r, R, reach: R, socketDepth: D,
      stud: [[r, 0], [r, d - c], [r - c, d], [0, d]],
      socket: [[R, 0], [R, D], [0, D]],
    };
  }

  // Loose dowel pins for the 'dowel' type, laid out on the bed in a row.
  function buildPins(count, r, len) {
    const out = new Soup(), c = Math.min(0.4, 0.3 * r), gap = 2 * r + 3, cols = Math.ceil(Math.sqrt(count));
    const f = { a: 2, ui: 0, vi: 1, s: 0 };
    for (let i = 0; i < count; i++) {
      const x = (i % cols) * gap, y = Math.floor(i / cols) * gap;
      revolve(out, f, x, y, [[0, 0], [r - c, 0], [r, c], [r, len - c], [r - c, len], [0, len]], 1, true);
    }
    return out.data();
  }

  // ---------- caps ----------

  // Earcut, plus a repair. Earcut leaves out points that lie on a straight line between
  // others (rows of aligned holes are full of them), which would leave cracks between the
  // cap and the walls. Those points are put back by splitting the triangles beside them.
  function triangulate(coords, holes) {
    const t = earcut(coords, holes), n = coords.length / 2;
    const uses = new Map(), key = (i, j) => i < j ? i * n + j : j * n + i;
    for (let k = 0; k < t.length; k++) {
      const e = key(t[k], t[k % 3 === 2 ? k - 2 : k + 1]);
      uses.set(e, (uses.get(e) || 0) + 1);
    }
    const starts = [0, ...(holes || []), n], outline = new Set();
    for (let l = 0; l + 1 < starts.length; l++)
      for (let i = starts[l]; i < starts[l + 1]; i++) outline.add(key(i, i + 1 < starts[l + 1] ? i + 1 : starts[l]));
    // Every edge should be shared by two triangles, or by one triangle and the outline.
    const loose = [], ends = new Set();
    const note = e => { ends.add(Math.floor(e / n)); ends.add(e % n); };
    for (const [e, c] of uses) if (c + (outline.has(e) ? 1 : 0) !== 2) { loose.push(e); note(e); }
    for (const e of outline) if (!uses.has(e)) note(e);
    if (!loose.length) return t;
    const X = i => coords[i * 2], Y = i => coords[i * 2 + 1], on = new Map();
    for (const e of loose) {
      const a = Math.floor(e / n), b = e % n, dx = X(b) - X(a), dy = Y(b) - Y(a), len = Math.hypot(dx, dy);
      if (!len) continue;
      const found = [];
      for (const p of ends) {
        if (p === a || p === b) continue;
        const px = X(p) - X(a), py = Y(p) - Y(a), along = (px * dx + py * dy) / len;
        if (along > 1e-7 && along < len - 1e-7 && Math.abs(px * dy - py * dx) / len < 1e-7) found.push([along, p]);
      }
      if (found.length) on.set(e, found.sort((p, q) => p[0] - q[0]).map(p => p[1]));
    }
    const side = (a, b) => {
      const l = on.get(key(a, b)) || [];
      return a < b ? l : l.slice().reverse();
    };
    const out = [], todo = [];
    for (let k = 0; k < t.length; k += 3) {
      const [a, b, c] = [t[k], t[k + 1], t[k + 2]];
      todo.push([a, b, c, side(a, b), side(b, c), side(c, a)]);
      while (todo.length) {
        const [p, q, r, pq, qr, rp] = todo.pop();
        if (pq.length) todo.push([pq[0], q, r, pq.slice(1), qr, []], [p, pq[0], r, [], [], rp]);
        else if (qr.length || rp.length) todo.push([q, r, p, qr, rp, pq]);
        else out.push(p, q, r);
      }
    }
    return out;
  }

  // Triangulates each island (with its holes and connector openings) and orients the
  // triangles so the cap faces away from its part.
  function cap(out, islands, pts, circles, f, normalSign) {
    islands.forEach((isl, ii) => {
      const coords = [], ref = [], holes = [];
      const addIds = ids => ids.forEach(id => { coords.push(pts[id][f.ui], pts[id][f.vi]); ref.push(pts[id]); });
      addIds(isl.outer.ids);
      for (const h of isl.holes) { holes.push(ref.length); addIds(h.ids); }
      for (const c of circles.filter(c => c.island === ii)) {
        holes.push(ref.length);
        for (const p of c.ring) { coords.push(p[f.ui], p[f.vi]); ref.push(p); }
      }
      // earcut winds all its triangles the same way, so orient the whole island from the
      // total area; per-triangle signs are noise on the slivers collinear points produce.
      const t = triangulate(coords, holes);
      let total = 0;
      for (let k = 0; k < t.length; k += 3) {
        const [A, B, C] = [t[k], t[k + 1], t[k + 2]];
        total += (coords[B * 2] - coords[A * 2]) * (coords[C * 2 + 1] - coords[A * 2 + 1]) -
                 (coords[C * 2] - coords[A * 2]) * (coords[B * 2 + 1] - coords[A * 2 + 1]);
      }
      const keep = total * normalSign >= 0;
      for (let k = 0; k < t.length; k += 3) {
        if (keep) out.tri(ref[t[k]], ref[t[k + 1]], ref[t[k + 2]]);
        else out.tri(ref[t[k]], ref[t[k + 2]], ref[t[k + 1]]);
      }
    });
  }

  // ---------- main entry ----------

  // o: { axis, offset (absolute cut coordinate), type: 'peg'|'snap'|'dowel'|'none',
  //      pattern: 'center'|'corners'|'mid'|'grid', grid, diameter, depth, clearance,
  //      margin, studSide: 'pos'|'neg' }
  function split(mesh, o) {
    const a = AXES[o.axis], [ui, vi] = PLANE[o.axis];
    const s = nudge(mesh.verts, a, o.offset);
    const f = { a, ui, vi, s };
    const { pos, neg, pts, segs } = cutMesh(mesh, a, s);
    const diag = Math.hypot(...mesh.bounds.size);
    const { loops, open } = buildLoops(segs, pts, ui, vi, Math.max(1e-3, diag * 1e-5));
    const islands = buildIslands(loops);

    const P = profiles(o);
    const kinds = o.type === 'none' ? { pos: null, neg: null }
      : o.type === 'dowel' ? { pos: 'socket', neg: 'socket' }
      : o.studSide === 'pos' ? { pos: 'stud', neg: 'socket' } : { pos: 'socket', neg: 'stud' };
    const into = { pos: 1, neg: -1 };

    let placed = [], skipped = 0;
    if (o.type !== 'none' && islands.length) {
      const need = P.socketDepth + FLOOR;
      const sides = ['pos', 'neg'].filter(k => kinds[k] === 'socket');
      // Probe the axis, halfway out, and a ring just outside the socket, so sloping walls
      // keep some thickness around it.
      const wall = 0.9 * Math.min(o.margin, FLOOR);
      const probes = [[0, 0]];
      for (const [r, n] of [[P.reach / 2, 8], [P.reach + wall, 16]])
        for (let k = 0; k < n; k++) probes.push([r * Math.cos(2 * Math.PI * k / n), r * Math.sin(2 * Math.PI * k / n)]);
      const depthOk = (u, v) => probes.every(([du, dv]) =>
        sides.every(side => materialDepth(mesh, o.axis, s, u + du, v + dv, into[side]) >= need));
      ({ placed, skipped } = placeConnectors(islands, { pattern: o.pattern, grid: o.grid, reach: P.reach, margin: o.margin }, depthOk));
    }

    const holes = { pos: [], neg: [] };
    for (const side of ['pos', 'neg']) {
      const kind = kinds[side], out = side === 'pos' ? pos : neg;
      if (!kind) continue;
      for (const c of placed) {
        if (kind === 'stud') revolve(out, f, c.u, c.v, P.stud, -into[side], true);
        else revolve(out, f, c.u, c.v, P.socket, into[side], false);
        holes[side].push({ island: c.island, ring: ring(f, c.u, c.v, kind === 'stud' ? P.r : P.R, 0) });
      }
    }
    // The pos part's cap faces -axis; in (u, v) that means clockwise triangles.
    cap(pos, islands, pts, holes.pos, f, -1);
    cap(neg, islands, pts, holes.neg, f, 1);

    const connectors = placed.map((c, i) => {
      const p = [0, 0, 0];
      p[a] = s; p[ui] = c.u; p[vi] = c.v;
      return { id: i + 1, x: p[0], y: p[1], z: p[2], u: c.u, v: c.v, island: c.island };
    });
    const posData = pos.data(), negData = neg.data();
    return {
      s, axis: o.axis, kinds, profiles: P, connectors, skipped,
      pos: posData, neg: negData,
      pins: o.type === 'dowel' && placed.length ? buildPins(placed.length, P.r, 2 * o.depth) : null,
      section: {
        islands: islands.length,
        area: islands.reduce((t, i) => t + i.area, 0),
        loops: loops.length,
        open,
        outlines: islands.map(i => [i.outer.xy, ...i.holes.map(h => h.xy)]),
      },
    };
  }

  // ---------- print orientation & overhangs ----------

  // 3x3 row-major rotation taking unit axis vector n onto unit axis vector t.
  function rotationBetween(n, t) {
    const dot = n[0] * t[0] + n[1] * t[1] + n[2] * t[2];
    if (dot > 0.5) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    if (dot < -0.5) {
      const k = Math.abs(n[0]) < 0.5 ? [1, 0, 0] : [0, 1, 0];
      return [0, 1, 2].flatMap(i => [0, 1, 2].map(j => 2 * k[i] * k[j] - (i === j ? 1 : 0)));
    }
    const k = [n[1] * t[2] - n[2] * t[1], n[2] * t[0] - n[0] * t[2], n[0] * t[1] - n[1] * t[0]];
    return [
      k[0] * k[0], k[0] * k[1] - k[2], k[0] * k[2] + k[1],
      k[1] * k[0] + k[2], k[1] * k[1], k[1] * k[2] - k[0],
      k[2] * k[0] - k[1], k[2] * k[1] + k[0], k[2] * k[2],
    ];
  }

  // Parts print best with the cut face on the bed, except a part carrying studs,
  // which goes cut face up so the studs print vertically.
  function printRotation(axis, side, kind) {
    const n = [0, 0, 0];
    n[AXES[axis]] = side === 'pos' ? -1 : 1;
    return rotationBetween(n, [0, 0, kind === 'stud' ? 1 : -1]);
  }

  // Rotates a soup and moves it so it sits on z = 0, centred on the origin.
  function placeOnBed(soup, M) {
    const out = new Float32Array(soup.length);
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < soup.length; i += 3) {
      const x = soup[i], y = soup[i + 1], z = soup[i + 2];
      for (let k = 0; k < 3; k++) {
        const w = M[k * 3] * x + M[k * 3 + 1] * y + M[k * 3 + 2] * z;
        out[i + k] = w;
        if (w < min[k]) min[k] = w;
        if (w > max[k]) max[k] = w;
      }
    }
    const shift = [-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -min[2]];
    for (let i = 0; i < out.length; i++) out[i] += shift[i % 3];
    return out;
  }

  // Size of a soup along each axis after rotating it for printing.
  function printSize(soup, M) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < soup.length; i += 3) for (let k = 0; k < 3; k++) {
      const w = M[k * 3] * soup[i] + M[k * 3 + 1] * soup[i + 1] + M[k * 3 + 2] * soup[i + 2];
      if (w < min[k]) min[k] = w;
      if (w > max[k]) max[k] = w;
    }
    return max.map((v, k) => soup.length ? v - min[k] : 0);
  }

  // Faces steeper than `angle` from vertical that face downward in the given
  // orientation, ignoring faces resting on the bed. Returns the area and the matching
  // triangles in the soup's own coordinates for highlighting.
  function overhangs(soup, M, angle = 45) {
    const lim = -Math.sin(angle * Math.PI / 180);
    let minZ = Infinity;
    for (let i = 0; i < soup.length; i += 3) minZ = Math.min(minZ, M[6] * soup[i] + M[7] * soup[i + 1] + M[8] * soup[i + 2]);
    const hl = new Soup();
    let area = 0;
    for (let i = 0; i < soup.length; i += 9) {
      const ax = soup[i + 3] - soup[i], ay = soup[i + 4] - soup[i + 1], az = soup[i + 5] - soup[i + 2];
      const bx = soup[i + 6] - soup[i], by = soup[i + 7] - soup[i + 1], bz = soup[i + 8] - soup[i + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const l = Math.hypot(nx, ny, nz);
      if (!l) continue;
      if ((M[6] * nx + M[7] * ny + M[8] * nz) / l >= lim) continue;
      let onBed = true;
      for (let k = 0; k < 9; k += 3)
        if (M[6] * soup[i + k] + M[7] * soup[i + k + 1] + M[8] * soup[i + k + 2] > minZ + 0.05) onBed = false;
      if (onBed) continue;
      area += l / 2;
      hl.tri(soup.subarray(i, i + 3), soup.subarray(i + 3, i + 6), soup.subarray(i + 6, i + 9));
    }
    return { area, tris: hl.data() };
  }

  return {
    AXES, PLANE, prepare, split, triangulate, volume, printRotation, placeOnBed, printSize, overhangs,
    materialDepth, constants: { SEGMENTS, FLOOR, SOCKET_GAP, SNAP_INTERFERENCE },
  };
})();

if (typeof module !== 'undefined') module.exports = Split;
