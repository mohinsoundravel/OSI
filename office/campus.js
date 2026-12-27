/* The campus ground plan and where people can walk on it. No three.js here, so node can test it.
   A new building needs only an entry in `buildings` (team/teams.json): it gets walls, a door facing the
   office and a path from the office. Furnish it in campus-build.js (FURNISH). */
export const DOOR = 2;
export const PATH = 2;
const CELL = 0.4;
/* The office's east door, between the security room and the dashboard pod. */
const OFFICE_DOOR = { side: 'e', at: 1.6 };
const WALL = 0.2;
const NORMALS = { n: [0, 0, -1], s: [0, 0, 1], w: [-1, 0, 0], e: [1, 0, 0] };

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
  const routes = Object.entries(buildings).filter(([id]) => id !== 'office').map(([id, b]) => ({
    id, ...route(office, b, rectOf(b), Object.entries(buildings).filter(([o]) => o !== id && o !== 'office').map(([, o]) => rectOf(o)))
  }));
  const paths = routes.map(({ id, points }) => ({ id, points }));
  const sites = Object.entries(buildings).map(([id, b]) => {
    const rect = rectOf(b);
    /* The office has a door only where a path starts: alone, it keeps its whole walls. */
    const doors = id === 'office' ? [...new Set(routes.map((r) => r.from))] : [routes.find((r) => r.id === id).door];
    return { id, label: b.label, at: b.at, size: b.size, rect, door: doors[0] && { ...doors[0], point: doorPoint(rect, doors[0]) }, walls: wallsOf(rect, doors) };
  });
  const xs = [...sites.flatMap((s) => [s.rect.x0, s.rect.x1]), ...paths.flatMap((p) => p.points.map((q) => q[0]))];
  const zs = [...sites.flatMap((s) => [s.rect.z0, s.rect.z1]), ...paths.flatMap((p) => p.points.map((q) => q[1]))];
  return { sites, paths, bounds: { x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs) } };
}

/* Everything is blocked except building floors (one cell in from the walls), the paths and the doorways. */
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
  const inDoorway = (x, z) => sites.some((s) => s.walls.some((wl) => wl.door && Math.abs(x - wl.door.x) <= (wl.door.w > wl.door.d ? reach : 0.8) && Math.abs(z - wl.door.z) <= (wl.door.w > wl.door.d ? 0.8 : reach)));
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const [x, z] = centreOf(i, j);
    const floor = sites.some((s) => within(x, z, s.rect, -0.4));
    if (floor || inDoorway(x, z) || (onPath(x, z) && !sites.some((s) => within(x, z, s.rect, 0.4)))) blocked[j * w + i] = 0;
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
