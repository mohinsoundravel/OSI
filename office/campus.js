/* The campus ground plan and where people can walk on it. No three.js here, so node can test it.
   A new building needs only an entry in `buildings` (team/teams.json). With `doors` it joins the town's
   streets; without, it gets a door facing the office and a path from the office. An unknown `kind` gets
   full walls. Furnish it in campus-build.js (FURNISH). */
export const DOOR = 2;
export const PATH = 2;
const CELL = 0.4;
/* The office's east door, between the security room and the dashboard pod. */
const OFFICE_DOOR = { side: 'e', at: 1.6 };
const WALL = 0.2;
const NORMALS = { n: [0, 0, -1], s: [0, 0, 1], w: [-1, 0, 0], e: [1, 0, 0] };
/* Kinds walled at waist height, so their rooms can be seen into. */
const LOW = ['cafe', 'library', 'homes'];
/* The town's streets: a main street between the office and HQ, and an avenue down each side of HQ.
   A building beyond the avenues needs a street of its own here. */
const STREETS = [
  { id: 'main-street', points: [[-11.5, 16.5], [11.5, 16.5]] },
  { id: 'avenue-west', points: [[-11.5, 16.5], [-11.5, 47]] },
  { id: 'avenue-east', points: [[11.5, 16.5], [11.5, 47]] }
];

export const rectOf = (b) => ({ x0: b.at[0] - b.size[0] / 2, x1: b.at[0] + b.size[0] / 2, z0: b.at[1] - b.size[1] / 2, z1: b.at[1] + b.size[1] / 2 });
/* The point of a door, in the middle of its wall. */
const doorPoint = (r, { side, at }) => (side === 'e' ? [r.x1, at] : side === 'w' ? [r.x0, at] : side === 'n' ? [at, r.z0] : [at, r.z1]);

/* Buildings to the south are reached from a door in the office's south wall, the rest from its east door. */
const OFFICE_SOUTH_DOOR = { side: 's', at: 0 };

/* The door faces the office, and the path goes round it, not through. */
function route(office, b, r, others) {
  const out = office.x1 + 1.6;
  const z = Math.min(r.z1 - 2, Math.max(r.z0 + 2, b.at[1] + 1.6));
  const east = doorPoint(office, OFFICE_DOOR);
  if (r.x0 >= office.x1 + 1) {
    const door = { side: 'w', at: z };
    const mid = (office.x1 + r.x0) / 2;
    const direct = [east, [mid, east[1]], [mid, z], doorPoint(r, door)];
    /* Another building in the way: go round south of everything and come up beside the door. */
    const blocked = others.some((o) => direct.some((q, k) => k && Math.max(direct[k - 1][0], q[0]) > o.x0 - 1 && Math.min(direct[k - 1][0], q[0]) < o.x1 + 1
      && Math.max(direct[k - 1][1], q[1]) > o.z0 - 1 && Math.min(direct[k - 1][1], q[1]) < o.z1 + 1));
    if (!blocked) return { from: OFFICE_DOOR, door, points: direct };
    const lane = Math.max(office.z1, ...others.map((o) => o.z1)) + 2;
    return { from: OFFICE_DOOR, door, points: [east, [out, east[1]], [out, lane], [r.x0 - 2, lane], [r.x0 - 2, z], doorPoint(r, door)] };
  }
  if (r.x1 <= office.x0 - 1) {
    const door = { side: 'e', at: z };
    const lane = office.z1 + 2;
    const mid = (office.x0 + r.x1) / 2;
    return { from: OFFICE_DOOR, door, points: [east, [out, east[1]], [out, lane], [mid, lane], [mid, z], doorPoint(r, door)] };
  }
  if (r.z0 > office.z1) {
    const door = { side: 'n', at: b.at[0] };
    const start = doorPoint(office, OFFICE_SOUTH_DOOR);
    const mid = (office.z1 + r.z0) / 2;
    return { from: OFFICE_SOUTH_DOOR, door, points: [start, [start[0], mid], [b.at[0], mid], doorPoint(r, door)] };
  }
  const door = { side: 's', at: b.at[0] };
  const lane = Math.max(office.z0 - 2, (office.z0 + r.z1) / 2);
  return { from: OFFICE_DOOR, door, points: [east, [out, east[1]], [out, lane], [b.at[0], lane], doorPoint(r, door)] };
}

/* Straight out of a door to the nearest street in front of it, or null when there is none. */
function stub(r, door) {
  const p = doorPoint(r, door);
  const [axis, along] = door.side === 'n' || door.side === 's' ? [1, 0] : [0, 1];
  const sign = door.side === 'n' || door.side === 'w' ? -1 : 1;
  const ahead = STREETS.map(({ points: [a, b] }) => (a[axis] === b[axis] && p[along] >= Math.min(a[along], b[along]) && p[along] <= Math.max(a[along], b[along]) ? a[axis] : null))
    .filter((v) => v !== null && (v - p[axis]) * sign > 0).sort((a, b) => (a - b) * sign);
  if (!ahead.length) return null;
  const end = [...p];
  end[axis] = ahead[0];
  return [p, end];
}

/* A wall just outside the floor, in one piece or two either side of a door. */
function wallsOf(r, doors) {
  return ['n', 's', 'w', 'e'].map((side) => {
    const across = side === 'n' || side === 's';
    const [from, to] = across ? [r.x0 - WALL, r.x1 + WALL] : [r.z0, r.z1];
    const line = { n: r.z0 - WALL / 2, s: r.z1 + WALL / 2, w: r.x0 - WALL / 2, e: r.x1 + WALL / 2 }[side];
    const piece = (a, b) => (across ? { x: (a + b) / 2, z: line, w: b - a, d: WALL } : { x: line, z: (a + b) / 2, w: WALL, d: b - a });
    const door = doors.find((d) => d.side === side);
    const segments = door ? [piece(from, door.at - DOOR / 2), piece(door.at + DOOR / 2, to)] : [piece(from, to)];
    return { side, normal: NORMALS[side], segments, door: door ? piece(door.at - DOOR / 2, door.at + DOOR / 2) : null };
  });
}

export function planCampus(buildings) {
  const office = rectOf(buildings.office);
  const links = Object.entries(buildings).filter(([id]) => id !== 'office').map(([id, b]) => {
    const r = rectOf(b);
    const stubs = b.doors?.map((d) => stub(r, d));
    if (stubs?.every(Boolean)) return { id, doors: b.doors, paths: stubs };
    const others = Object.entries(buildings).filter(([o]) => o !== id && o !== 'office').map(([, o]) => rectOf(o));
    const { from, door, points } = route(office, b, r, others);
    return { id, from, doors: [door], paths: [points] };
  });
  /* The office has its own doors and one where each path starts: alone, it keeps its whole walls. */
  const officeDoors = [...(buildings.office.doors || []), ...links.flatMap((l) => (l.from ? [l.from] : []))]
    .filter((d, i, all) => all.findIndex((o) => o.side === d.side && o.at === d.at) === i);
  const paths = links.flatMap(({ id, paths: ps }) => ps.map((points) => ({ id, points })));
  if (links.some((l) => !l.from)) {
    paths.push(...STREETS, ...(buildings.office.doors || []).map((d) => stub(office, d)).filter(Boolean).map((points) => ({ id: 'office', points })));
  }
  const sites = Object.entries(buildings).map(([id, b]) => {
    const rect = rectOf(b);
    const kind = b.kind || (id === 'office' || id === 'hq' ? id : 'plain');
    const open = !!b.open;
    const doors = (id === 'office' ? officeDoors : links.find((l) => l.id === id).doors).map((d) => ({ side: d.side, at: d.at, point: doorPoint(rect, d) }));
    const walled = open ? [] : wallsOf(rect, doors);
    const low = LOW.includes(kind);
    return { id, kind, label: b.label, at: b.at, size: b.size, rect, open, doors, door: doors[0], spots: b.spots || {}, walls: low ? [] : walled, lowWalls: low ? walled : [] };
  });
  const xs = [...sites.flatMap((s) => [s.rect.x0, s.rect.x1]), ...paths.flatMap((p) => p.points.map((q) => q[0]))];
  const zs = [...sites.flatMap((s) => [s.rect.z0, s.rect.z1]), ...paths.flatMap((p) => p.points.map((q) => q[1]))];
  return { sites, paths, bounds: { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) } };
}

/* ---------- what stands in the town: spots to use and things to walk round ---------- */

const EAST = Math.PI / 2;
const WEST = -Math.PI / 2;
const SOUTH = 0;
const NORTH = Math.PI;
/* A spot and the walkable point `back` behind it (negative: in front), from where it is stepped into. */
const spot = (x, z, rot, back = 0) => [x, z, rot, x - Math.sin(rot) * back, z - Math.cos(rot) * back];
const range = (n, fn) => Array.from({ length: n }, (_, k) => fn(k));
/* Chairs in pairs either side of each table, facing it. */
const around = (tables) => tables.flatMap(([x, z]) => [spot(x - 0.9, z, EAST, 0.75), spot(x + 0.9, z, WEST, 0.75)]);

const CAFE_TABLES = [[-2.2, -2.2], [-2.2, 2.2], [1.2, -2.2], [1.2, 2.2]];
const LIBRARY_TABLES = [[-0.5, -2.6], [-0.5, 0], [-0.5, 2.6]];
/* Two rows of six beds; the spot is at the foot of one, facing the aisle, and its sleeper lies with
   their head away from it. */
const BEDS = [[-3.5, SOUTH], [3.5, NORTH]].flatMap(([z, rot]) => range(6, (k) => [-3.75 + 1.5 * k, z, rot]));
const BENCHES = [[-2.5, -3.5, SOUTH], [1.5, -3.5, SOUTH], [-0.5, 3.5, NORTH]];

/* By building kind, measured from the building's centre. `solids` are [type, x, z, width, depth]. */
const LAYOUT = {
  cafe: {
    spots: { seat: { at: around(CAFE_TABLES), act: 'sit', label: 'having tea' } },
    solids: [...CAFE_TABLES.map(([x, z]) => ['table', x, z, 0.9, 0.9]), ['counter', -4.5, 0, 0.5, 1.6]]
  },
  library: {
    spots: { chair: { at: around(LIBRARY_TABLES), act: 'sit', label: 'reading in the library' } },
    solids: [...LIBRARY_TABLES.map(([x, z]) => ['desk', x, z, 0.9, 1.1]), ['shelves', 4.6, 0, 0.6, 6.4]]
  },
  homes: {
    spots: { bed: { at: BEDS.map(([x, z, rot]) => spot(x, z, rot, -0.8)), act: 'sleep', label: 'asleep' } },
    solids: BEDS.map(([x, z, rot]) => ['bed', x, z - Math.cos(rot) * 0.85, 1, 1.5])
  },
  park: {
    spots: {
      bench: { at: BENCHES.flatMap(([x, z, rot]) => [-0.5, 0.5].map((dx) => spot(x + dx, z, rot, -1))), act: 'sit', label: 'on a park bench' },
      stroll: { at: [[-3, 0], [0, -1], [0, 1], [3, 0]].map(([x, z]) => spot(x, z, SOUTH)), act: 'idle', label: 'walking in the park' }
    },
    solids: [...BENCHES.map(([x, z, rot]) => ['bench', x, z - Math.cos(rot) * 0.3, 1.8, 0.4]),
      ...[[-4.2, -4.2], [4.2, -4.2], [-4.2, 4.2], [4.2, 4.2], [-4.2, -1.8], [4.2, 2.4]].map(([x, z]) => ['tree', x, z, 0.5, 0.5]),
      ['flowers', -2.3, 1.8, 1, 0.8], ['flowers', 2.3, 1.6, 1, 0.8], ['lamp', 3.9, -2, 0.3, 0.3]]
  },
  square: {
    spots: {
      sign: { at: [spot(0, -4, SOUTH, -0.9)], act: 'interact', label: 'at the town sign' },
      stand: { at: range(6, (k) => spot(-3.75 + 1.5 * k, -1.8, NORTH)), act: 'idle', label: 'reading the town sign' }
    },
    solids: [['sign', 0, -4, 4.4, 0.4], ...[[-7.6, -3.8], [7.6, -3.8], [-7.6, 4], [7.6, 4]].map(([x, z]) => ['flowers', x, z, 1.4, 1.4])]
  }
};

/* A bed in its spot's frame: across, up, and ahead towards the aisle; campus-build.js draws it from
   these. The headboard's face is behind the spot, the foot end just ahead of it. */
export const BED = { width: 1, top: 0.51, foot: 0.245, headboard: -1.58, pillow: { top: 0.62, from: -1.52, to: -1.0 } };

/* How a figure lies on its back in a bed: tipped back by `rotation` about its feet, which sit at
   (`y`, `z`) in the spot's frame. `body` and `head` are the figure's bounds standing, measured from its
   meshes: [x0, y0, z0, x1, y1, z1], facing +z. Its back lies on the mattress and the back of its head
   on the pillow, which raises the head by `tilt`; the crown stops short of the headboard. */
export function lyingPose(body, head, bed = BED) {
  const mid = (head[1] + head[4]) / 2;
  /* Back of the head on the pillow, back of the heels on the mattress: A sin t + B cos t = C. */
  const A = mid - body[1];
  const B = head[2] - body[2];
  const C = bed.pillow.top - bed.top;
  const t = Math.min(0.5, Math.max(0, Math.asin(Math.min(1, C / Math.hypot(A, B))) - Math.atan2(B, A)));
  const [s, c] = [Math.sin(t), Math.cos(t)];
  const y = bed.top - body[1] * s - body[2] * c;
  const z = bed.headboard + 0.03 + head[4] * c - head[2] * s;
  /* A point of the standing figure, (height, depth), once lying: [up, ahead]. */
  const at = (py, pz) => [y + py * s + pz * c, z - py * c + pz * s];
  return {
    tilt: t, rotation: t - Math.PI / 2, y, z,
    crown: at(head[4], head[2])[1], feet: at(body[1], body[5])[1],
    /* The middle of the head, [up, ahead], and the highest point of the body below it. */
    head: at(mid, (head[2] + head[5]) / 2), top: at(body[4], body[5])[0]
  };
}

/* Trees and street lamps, wherever they stand clear of every building and street. */
const TREES = [[-21, 13], [-17, 15], [-13.5, 12.5], [21, 13], [17, 15], [13.5, 12.5], [-7.5, 13.3], [7.5, 13.3], [-6, 39], [-2.5, 39], [2.5, 39], [6, 39],
  [14.5, 42.5], [18.5, 43.5], [21.5, 41.5], [15.5, 48], [20.5, 50], [13.8, 51]];
const LAMPS = [[-4, 15.1], [4, 15.1], ...[-10.05, 10.05].flatMap((x) => [19.5, 28, 36.5, 44].map((z) => [x, z])), [-13.5, 40.5], [13.5, 40.5]];

/* Spots are places to be: { id, building, type, x, z, rot, act, label, approach, taken }. Walk to
   `approach`, then step onto x,z facing (sin rot, cos rot). The data gives how many of each type. */
export function campusSpots(plan) {
  return plan.sites.flatMap((site) => Object.entries(LAYOUT[site.kind]?.spots || {}).flatMap(([type, { at, act, label }]) =>
    at.slice(0, site.spots[type] || 0).map(([x, z, rot, ax, az], n) => ({
      id: `${site.id}-${type}-${n}`, building: site.id, type, x: site.at[0] + x, z: site.at[1] + z, rot, act, label,
      approach: { x: site.at[0] + ax, z: site.at[1] + az }, taken: null
    }))));
}

/* Footprints of furniture, trees and lamps: what the page draws and blocks. */
export function campusSolids(plan) {
  const inside = plan.sites.flatMap((site) => (LAYOUT[site.kind]?.solids || []).map(([type, x, z, w, d]) => ({ building: site.id, type, x: site.at[0] + x, z: site.at[1] + z, w, d })));
  /* Only a town with streets is planted. */
  if (!plan.paths.some((p) => p.id === 'main-street')) return inside;
  const boxes = [...plan.sites.map((s) => s.rect), ...plan.paths.map(({ points: [a, b] }) => (
    { x0: Math.min(a[0], b[0]) - PATH / 2, x1: Math.max(a[0], b[0]) + PATH / 2, z0: Math.min(a[1], b[1]) - PATH / 2, z1: Math.max(a[1], b[1]) + PATH / 2 }))];
  const clear = ([x, z], by) => !boxes.some((r) => x > r.x0 - by && x < r.x1 + by && z > r.z0 - by && z < r.z1 + by);
  const planted = (type, list, size, by) => list.filter((p) => clear(p, by)).map(([x, z]) => ({ building: null, type, x, z, w: size, d: size }));
  return [...inside, ...planted('tree', TREES, 0.5, 0.8), ...planted('lamp', LAMPS, 0.3, 0.3)];
}

/* Everything is blocked except building floors (one cell in from the walls), open ground, the paths and the doorways. */
export function createNav(plan) {
  const { bounds, sites, paths } = plan;
  /* Cells stay aligned with the office's corner, whatever else is on the campus. */
  const x0 = -14 - Math.ceil((-14 - bounds.x0 + 2) / CELL) * CELL;
  const z0 = -10 - Math.ceil((-10 - bounds.z0 + 2) / CELL) * CELL;
  const w = Math.ceil((bounds.x1 + 2 - x0) / CELL);
  const h = Math.ceil((bounds.z1 + 2 - z0) / CELL);
  const N = w * h;
  const blocked = new Uint8Array(N).fill(1);
  const inside = (i, j) => i >= 0 && j >= 0 && i < w && j < h;
  const cellOf = (x, z) => [Math.floor((x - x0) / CELL), Math.floor((z - z0) / CELL)];
  const centreOf = (i, j) => [x0 + (i + 0.5) * CELL, z0 + (j + 0.5) * CELL];
  const within = (x, z, r, grow) => x > r.x0 - grow && x < r.x1 + grow && z > r.z0 - grow && z < r.z1 + grow;
  const reach = PATH / 2 - 0.2;
  const onPath = (x, z) => paths.some(({ points }) => points.some((b, k) => k && within(x, z, {
    x0: Math.min(points[k - 1][0], b[0]), x1: Math.max(points[k - 1][0], b[0]), z0: Math.min(points[k - 1][1], b[1]), z1: Math.max(points[k - 1][1], b[1])
  }, reach)));
  const inDoorway = (x, z) => sites.some((s) => s.doors.some(({ side, point: [px, pz] }) => (side === 'n' || side === 's'
    ? Math.abs(x - px) <= reach && Math.abs(z - pz - NORMALS[side][2] * (WALL / 2)) <= 0.8
    : Math.abs(z - pz) <= reach && Math.abs(x - px - NORMALS[side][0] * (WALL / 2)) <= 0.8)));
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const [x, z] = centreOf(i, j);
    /* Open ground is floor to its edge: an inset would ring it off from its own path. */
    const floor = sites.some((s) => within(x, z, s.rect, s.open ? 0 : -0.4));
    if (floor || inDoorway(x, z) || (onPath(x, z) && !sites.some((s) => !s.open && within(x, z, s.rect, 0.4)))) blocked[j * w + i] = 0;
  }
  const set = (i, j, v) => { if (inside(i, j)) blocked[j * w + i] = v; };
  function block(cx, cz, bw, bd, pad = 0.15) {
    const [i0, j0] = cellOf(cx - bw / 2 - pad, cz - bd / 2 - pad);
    const [i1, j1] = cellOf(cx + bw / 2 + pad, cz + bd / 2 + pad);
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) set(i, j, 1);
  }
  const free = (i, j) => inside(i, j) && !blocked[j * w + i];
  const walkable = (x, z) => free(...cellOf(x, z));
  function lineFree(a, b) {
    const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (CELL / 2));
    for (let s = 1; s < steps; s++) if (!walkable(a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps)) return false;
    return true;
  }
  function nearestFree(i, j) {
    for (let r = 0; r < 8; r++) for (let di = -r; di <= r; di++) for (let dj = -r; dj <= r; dj++) if (free(i + di, j + dj)) return [i + di, j + dj];
    return [i, j];
  }
  /* A* over the cells, with a binary heap: a walk across the campus visits thousands of them. */
  function search(from, to) {
    const [si, sj] = nearestFree(...cellOf(...from));
    const [ti, tj] = nearestFree(...cellOf(...to));
    const g = new Float32Array(N).fill(Infinity);
    const came = new Int32Array(N).fill(-1);
    const open = [];
    const push = (f, k) => {
      let n = open.push([f, k]) - 1;
      for (let p = (n - 1) >> 1; n && open[p][0] > f; n = p, p = (n - 1) >> 1) open[n] = open[p];
      open[n] = [f, k];
    };
    const pop = () => {
      const top = open[0];
      const last = open.pop();
      if (open.length) {
        let n = 0;
        for (let c = 1; c < open.length; n = c, c = 2 * c + 1) {
          if (c + 1 < open.length && open[c + 1][0] < open[c][0]) c++;
          if (open[c][0] >= last[0]) break;
          open[n] = open[c];
        }
        open[n] = last;
      }
      return top[1];
    };
    const est = (i, j) => { const dx = Math.abs(i - ti); const dz = Math.abs(j - tj); return dx + dz + (Math.SQRT2 - 2) * Math.min(dx, dz); };
    g[sj * w + si] = 0;
    push(0, sj * w + si);
    while (open.length) {
      const at = pop();
      const i = at % w;
      const j = Math.floor(at / w);
      if (i === ti && j === tj) return { came, end: at };
      for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
        if (!di && !dj) continue;
        const ni = i + di;
        const nj = j + dj;
        if (!free(ni, nj) || (di && dj && (!free(i + di, j) || !free(i, j + dj)))) continue;
        const cost = g[at] + (di && dj ? Math.SQRT2 : 1);
        const k = nj * w + ni;
        if (cost < g[k]) {
          g[k] = cost;
          came[k] = at;
          push(cost + est(ni, nj), k);
        }
      }
    }
    return null;
  }
  const reachable = (from, to) => !!search(from, to);
  function findPath(from, to) {
    const found = search(from, to);
    if (!found) return [to];
    const cells = [];
    for (let k = found.end; k !== -1; k = found.came[k]) cells.push(centreOf(k % w, Math.floor(k / w)));
    cells.reverse();
    /* String-pull: keep only the corners that line of sight needs. */
    const pts = [from];
    let anchor = from;
    for (let k = 1; k < cells.length; k++) {
      if (!lineFree(anchor, cells[k])) {
        anchor = cells[k - 1];
        pts.push(anchor);
      }
    }
    pts.push(to);
    return pts.slice(1);
  }
  return { block, set, cellOf, walkable, reachable, findPath, nearestFree };
}
