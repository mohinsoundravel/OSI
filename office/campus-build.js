/* Draws what is outside the office: paving, each other building, and the town's open ground.
   HQ's area, with campus.js. index.html keeps the office interior and passes its helpers in.
   Draw calls are the budget: every static town box is one of two instanced meshes (flat ground and
   furniture, or the tall things that cast shadows), and anything repeated is instanced too. */
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { DOOR, PATH, BED, campusSpots, campusSolids } from './campus.js';

const OUT = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] };
const OPPOSITE = { n: 's', s: 'n', w: 'e', e: 'w' };

const WALL_H = 1.1;
const FACADE_H = 2.5;
/* Town kinds: floor, porch and roof trim, and the back wall's colour. */
const LOOK = {
  cafe: { floor: '#c99a75', trim: '#c4603a', face: '#f3e0c2' },
  library: { floor: '#93a7a0', trim: '#44689c', face: '#dfe6ee' },
  homes: { floor: '#d3b58e', trim: '#7d5b8c', face: '#efd9cc' },
  square: { floor: '#d8cfba' },
  park: { floor: '#7faa68' }
};
const COVERS = ['#c4603a', '#44689c', '#3aa17e', '#d9a400', '#7d5b8c', '#d64045'];

/* Furniture under a spot, by spot type. `part` places a box in the sitter's own frame: across, up,
   and ahead of them. Seat tops are 0.51, where the sit pose expects one. */
const chair = (part) => {
  part(0.55, 0.09, 0.55, '#a9774f', 0, 0.465, 0);
  part(0.55, 0.55, 0.08, '#8d5f3c', 0, 0.76, -0.41);
  part(0.14, 0.42, 0.14, '#5e4330', 0, 0.21, 0);
};
const SEAT = {
  seat: chair,
  chair,
  /* Sized from campus.js BED, the bed lyingPose lays a sleeper in. */
  bed: (part, n) => {
    const { pillow } = BED;
    part(BED.width, 0.28, BED.foot - BED.headboard + 0.025, '#8d6b4f', 0, 0.22, (BED.foot + BED.headboard - 0.025) / 2);
    part(BED.width - 0.06, 0.15, 1.8, '#f1ede4', 0, BED.top - 0.075, -0.68);
    part(BED.width - 0.02, 0.04, 0.78, COVERS[n % COVERS.length], 0, BED.top - 0.01, -0.67);
    part(0.7, pillow.top - 0.5, pillow.to - pillow.from, '#ffffff', 0, (pillow.top + 0.5) / 2, (pillow.from + pillow.to) / 2);
    part(BED.width, 0.85, 0.08, '#6f5038', 0, 0.43, BED.headboard - 0.04);
  },
  bench: (part, n) => {
    /* Two seats make one bench: draw it from the first. */
    if (n % 2) return;
    part(1.9, 0.09, 0.55, '#a9774f', 0.5, 0.465, 0);
    part(1.9, 0.45, 0.08, '#a9774f', 0.5, 0.74, -0.42);
    for (const x of [-0.3, 1.3]) part(0.1, 0.42, 0.45, '#3c4653', x, 0.21, -0.05);
  }
};

/* What goes inside each building beyond the office, by building kind. A kind with no entry still
   gets its floor, walls, door, path and team pods. Positions are from its centre, half sizes hw, hd. */
const FURNISH = {
  cafe({ site, solids, slab, post, tables }) {
    const [cx, cz] = site.at;
    for (const s of solids) {
      if (s.type === 'table') {
        tables.push([s.x, 0, s.z, 0]);
        for (const x of [-0.16, 0.16]) slab(0.1, 0.12, 0.1, '#ffffff', s.x + x, 0.84, s.z);
      } else if (s.type === 'counter') {
        post(s.w, 0.95, s.d, '#8d5f3c', s.x, 0.475, s.z);
        slab(s.w + 0.12, 0.08, s.d + 0.12, '#e8dccb', s.x, 0.99, s.z);
        for (const z of [-0.5, 0, 0.5]) slab(0.24, z ? 0.22 : 0.36, 0.24, z ? '#d9d4cc' : '#8a939d', s.x, z ? 1.14 : 1.21, s.z + z);
      }
    }
    slab(1.8, 0.02, 2.6, '#a8503a', cx + 3.6, 0.01, cz);
  },
  library({ site, solids, slab, shelves }) {
    const [cx, cz] = site.at;
    slab(4.6, 0.02, 7.6, '#6f8a82', cx - 0.5, 0.006, cz);
    let n = 0;
    for (const s of solids) {
      if (s.type === 'desk') {
        slab(s.w, 0.08, s.d, '#b98a5e', s.x, 0.78, s.z);
        for (const z of [-0.45, 0.45]) slab(s.w - 0.15, 0.74, 0.08, '#8d6b4f', s.x, 0.37, s.z + z);
        for (const [x, z] of [[-0.2, -0.2], [0.2, 0.15]]) slab(0.3, 0.07, 0.22, COVERS[n++ % COVERS.length], s.x + x, 0.855, s.z + z);
      } else if (s.type === 'shelves') {
        for (let k = 0; k < 6; k++) {
          const z = s.z - s.d / 2 + (k + 0.5) * (s.d / 6);
          shelves.push([s.x + 0.1, 0, z, -Math.PI / 2]);
          for (let b = 0; b < 4; b++) slab(0.26, 0.28 + (b % 2) * 0.08, 0.16, COVERS[n++ % COVERS.length], s.x + 0.05, 2 + (b % 2) * 0.04, z - 0.3 + b * 0.19);
        }
      }
    }
  },
  homes({ site, slab }) {
    const [cx, cz] = site.at;
    const [hw] = site.size.map((v) => v / 2);
    slab(2 * hw - 1.2, 0.02, 2.2, '#a4627a', cx, 0.006, cz);
  },
  park({ site, slab, post, names }) {
    const [cx, cz] = site.at;
    const [hw, hd] = site.size.map((v) => v / 2);
    /* Gravel from the gate, and round the middle. */
    slab(hw + 3, 0.02, 1.2, '#d6c9a8', cx + (hw - 3) / 2, 0.006, cz);
    slab(1.2, 0.02, 2 * hd - 4.6, '#d6c9a8', cx, 0.008, cz);
    for (const x of [-1.2, 1.2]) post(0.12, 1.5, 0.12, '#6f5038', cx + x, 0.75, cz - hd + 0.15);
    post(2.8, 0.66, 0.1, '#6f5038', cx, 1.6, cz - hd + 0.15);
    names.push({ label: site.label, x: cx, y: 1.6, z: cz - hd + 0.21 });
  },
  square({ site, slab }) {
    const [cx, cz] = site.at;
    for (let x = -6; x <= 6; x += 3) slab(0.12, 0.02, site.size[1] - 1, '#c3b79c', cx + x, 0.006, cz);
    slab(site.size[0] - 1, 0.02, 3.4, '#c8b08c', cx, 0.008, cz - 1.4);
  },
  hq({ site, put, solid, poi, hang, jobs }, { THREE, box, canvasTex, gltf, plan }) {
    const [cx, cz] = site.at;
    const [hw, hd] = site.size.map((n) => n / 2);
    /* The campus plan, drawn from the same data the campus is built from, on the wall facing the door. */
    const map = canvasTex(1024, 512, (ctx, c) => {
      const { x0, x1, z0, z1 } = plan.bounds;
      /* The board is wide and the town is long, so it is drawn as the overview shows it: north to the left. */
      const k = Math.min((c.width - 40) / (z1 - z0), (c.height - 110) / (x1 - x0));
      const px = (z) => (c.width - (z1 - z0) * k) / 2 + (z - z0) * k;
      const py = (x) => 90 + (x1 - x) * k;
      ctx.fillStyle = '#14406b'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#e8eef5'; ctx.font = '600 52px Outfit, sans-serif'; ctx.fillText('Campus plan', 36, 66);
      ctx.strokeStyle = '#e8eef5'; ctx.lineWidth = 5;
      for (const p of plan.paths) { ctx.beginPath(); p.points.forEach(([x, z], i) => ctx[i ? 'lineTo' : 'moveTo'](px(z), py(x))); ctx.stroke(); }
      ctx.font = '26px Inter, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const s of plan.sites) {
        ctx.fillStyle = '#1d5288'; ctx.fillRect(px(s.rect.z0), py(s.rect.x1), s.size[1] * k, s.size[0] * k);
        ctx.strokeRect(px(s.rect.z0), py(s.rect.x1), s.size[1] * k, s.size[0] * k);
        const words = s.label.split(' ');
        ctx.fillStyle = '#e8eef5';
        words.forEach((word, i) => ctx.fillText(word, px(s.at[1]), py(s.at[0]) + (i - (words.length - 1) / 2) * 30, s.size[1] * k - 8));
      }
    }).texture;
    const wall = OPPOSITE[site.door.side];
    const [dx, dz] = OUT[wall];
    const board = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 1.8), new THREE.MeshBasicMaterial({ map, toneMapped: false }));
    board.position.set(cx + dx * (hw - 0.02), 1.9, cz + dz * (hd - 0.02));
    board.rotation.y = Math.atan2(-dx, -dz);
    hang(wall, board);
    poi('hq-board', dx * (hw - 1), dz * (hd - 1), Math.atan2(dx, dz), 'interact', 'studying the campus plan');
    for (const z of [2.2, 3.2]) put('bookcaseOpen', hw - 0.4, z - hd, -Math.PI / 2);
    solid(hw - 0.4, 2.7 - hd, 0.6, 1.9);
    /* A model of the campus on a table. */
    const [tx, tz] = [hw - 2.6, hd - 2.8];
    put('tableRound', tx, tz, 0, 2.0);
    solid(tx, tz, 1.3, 1.3);
    jobs.push(gltf('tableRound').then((g) => {
      const top = new THREE.Box3().setFromObject(g.scene).getSize(new THREE.Vector3()).y * 2;
      box(0.42, 0.14, 0.3, '#e8b86d', cx + tx - 0.18, top + 0.07, cz + tz);
      box(0.22, 0.14, 0.2, '#3aa17e', cx + tx + 0.26, top + 0.07, cz + tz);
    }));
    poi('hq-model', tx - 1.2, tz, Math.PI / 2, 'interact', 'looking at the campus model');
    const sx = 2 - hw + 0.6;
    put('rugRound', sx, hd - 2.2, 0, 2.6, 0.005);
    put('loungeSofa', sx, hd - 0.7, Math.PI);
    solid(sx, hd - 0.7, 2.2, 0.95);
    poi('hq-sofa-a', sx - 0.5, hd - 0.85, Math.PI, 'sit', 'resting at HQ');
    poi('hq-sofa-b', sx + 0.5, hd - 0.85, Math.PI, 'sit', 'resting at HQ');
    for (const [x, z] of [[0.6 - hw, 0.6 - hd], [hw - 0.6, 0.6 - hd], [hw - 0.6, hd - 0.6]]) { put('pottedPlant', x, z, x, 2.4); solid(x, z, 0.5, 0.5); }
  }
};

/* A porch over each door: the roof and two posts, clear of the doorway. */
function entrance(site, color, add) {
  const height = site.lowWalls.length ? 2.1 : 2.7;
  for (const { side, point: [x, z] } of site.doors) {
    const out = OUT[side];
    const at = (away, along) => [x + out[0] * away + out[1] * along, z + out[1] * away + out[0] * along];
    const [rx, rz] = at(0.7, 0);
    const [w, d] = out[0] ? [1.2, DOOR + 0.8] : [DOOR + 0.8, 1.2];
    add(w, 0.12, d, color, rx, height + 0.02, rz);
    for (const s of [-1, 1]) { const [px, pz] = at(1.2, s * (DOOR / 2 + 0.25)); add(0.12, height, 0.12, '#8d7a62', px, height / 2, pz); }
  }
}

export async function buildCampus(ctx) {
  const { THREE, scene, box, prop, block, floorTex, gltf, canvasTex, plan, teams, pois, walls } = ctx;
  const jobs = [];
  const dummy = new THREE.Object3D();
  const paint = new THREE.Color();
  const BOX = new THREE.BoxGeometry(1, 1, 1);

  /* One instanced mesh from a list of [x, y, z, w, h, d, colour]. */
  function instances(list, geometry, material, { cast = false, receive = true } = {}) {
    if (!list.length) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, list.length);
    list.forEach(([x, y, z, w, h, d, color], i) => {
      dummy.position.set(x, y, z);
      dummy.scale.set(w, h, d);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      if (color) mesh.setColorAt(i, paint.set(color));
    });
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    scene.add(mesh);
    return mesh;
  }
  /* Flat things only take shadows; tall ones cast them too. */
  const flat = [];
  const tall = [];
  const add = (list) => (w, h, d, color, x, y, z) => list.push([x, y, z, w, h, d, color]);
  const slab = add(flat);
  const post = add(tall);

  /* A Kenney model repeated: one instanced mesh per mesh in the file, centred as prop() centres it. */
  async function repeat(name, places, size) {
    if (!places.length) return;
    const g = await gltf(name);
    g.scene.updateMatrixWorld(true);
    const bb = new THREE.Box3().setFromObject(g.scene);
    const span = bb.getSize(new THREE.Vector3());
    const scale = new THREE.Matrix4().makeScale(...size(span));
    const centre = new THREE.Matrix4().makeTranslation(-(bb.min.x + bb.max.x) / 2, -bb.min.y, -(bb.min.z + bb.max.z) / 2);
    g.scene.traverse((o) => {
      if (!o.isMesh) return;
      const mesh = new THREE.InstancedMesh(o.geometry, o.material, places.length);
      places.forEach(([x, y, z, rot], i) => {
        dummy.position.set(x, y, z);
        dummy.rotation.set(0, rot, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix.clone().multiply(scale).multiply(centre).multiply(o.matrixWorld));
      });
      dummy.rotation.set(0, 0, 0);
      mesh.castShadow = mesh.receiveShadow = true;
      scene.add(mesh);
    });
  }

  for (const { points } of plan.paths) {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      slab(Math.abs(b[0] - a[0]) + PATH, 0.02, Math.abs(b[1] - a[1]) + PATH, '#cfc6b4', (a[0] + b[0]) / 2, -0.02, (a[1] + b[1]) / 2);
    }
  }

  const solids = campusSolids(plan);
  const spots = campusSpots(plan);
  const faces = [];
  const panes = [];
  const sills = [];
  /* Which home each window is in (null: not a home), by its place in its list. */
  const paneHomes = [];
  const sillHomes = [];
  const names = [];
  const tables = [];
  const shelves = [];
  for (const site of plan.sites) {
    if (site.id === 'office') continue;
    const [cx, cz] = site.at;
    const [w, d] = site.size;
    const look = LOOK[site.kind];
    if (look) slab(w, 0.02, d, look.floor, cx, -0.008, cz);
    else {
      const tex = floorTex.clone();
      tex.repeat.set(w / 4, d / 4);
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ map: tex, color: '#dfe7e2', roughness: 0.75 }));
      floor.rotation.x = -Math.PI / 2;
      floor.position.set(cx, 0, cz);
      floor.receiveShadow = true;
      scene.add(floor);
    }
    if (!site.open) entrance(site, look?.trim || Object.values(teams).find((t) => t.building === site.id)?.color || '#8d7a62', post);
    /* A tall back wall with windows, unless a door is in it. */
    const backed = site.lowWalls.length > 0 && !site.doors.some((door) => door.side === 'n');
    for (const wall of site.lowWalls) {
      for (const s of wall.segments) {
        slab(s.w, WALL_H, s.d, '#eef0f2', s.x, WALL_H / 2, s.z);
        slab(s.w + 0.04, 0.08, s.d + 0.04, look.trim, s.x, WALL_H + 0.04, s.z);
        /* Small windows right through the low walls, so a lit town shows from any side. */
        const across = s.w > s.d;
        const count = backed && wall.side === 'n' ? 0 : Math.floor((across ? s.w : s.d) / 2.4);
        for (let k = 0; k < count; k++) {
          const at = ((k + 0.5) / count - 0.5) * (across ? s.w : s.d);
          sillHomes.push(site.kind === 'homes' ? site.id : null);
          sills.push([s.x + (across ? at : 0), 0.65, s.z + (across ? 0 : at), across ? 0.7 : s.w + 0.04, 0.45, across ? s.d + 0.04 : 0.7, '#ffffff']);
        }
      }
    }
    if (backed) {
      const z = site.rect.z0 - 0.1;
      faces.push([cx, FACADE_H / 2, z, w, FACADE_H, 0.16, look.face], [cx, FACADE_H + 0.1, z, w + 0.4, 0.2, 0.5, look.trim]);
      for (const x of [-0.36, -0.14, 0.14, 0.36]) {
        paneHomes.push(site.kind === 'homes' ? site.id : null);
        panes.push([cx + x * w, 1.35, z, 1, 0.8, 0.22, '#ffffff']);
      }
      names.push({ label: site.label, x: cx, y: 2.13, z: z + 0.13 });
    }
    FURNISH[site.kind]?.({
      site, jobs, slab, post, tables, shelves, names,
      solids: solids.filter((s) => s.building === site.id),
      put: (name, x, z, rot, scale, y) => jobs.push(prop(name, cx + x, cz + z, rot, scale, y)),
      solid: (x, z, sw, sd) => block(cx + x, cz + z, sw, sd),
      poi: (id, x, z, rot, act, label) => pois.push({ id, x: cx + x, z: cz + z, rot, act, label }),
      /* Something on a wall folds away with it. */
      hang: (side, object) => { scene.add(object); walls[site.id][side].extra.push(object); }
    }, ctx);
  }

  for (const s of spots) {
    const [fx, fz] = [Math.round(Math.sin(s.rot)), Math.round(Math.cos(s.rot))];
    SEAT[s.type]?.((w, h, d, color, across, y, ahead) => {
      /* Facing along x swaps width and depth. */
      slab(fx ? d : w, h, fx ? w : d, color, s.x + fz * across + fx * ahead, y, s.z - fx * across + fz * ahead);
    }, Number(s.id.slice(s.id.lastIndexOf('-') + 1)));
  }

  const trunks = [];
  const crowns = [];
  const poles = [];
  const heads = [];
  for (const s of solids) {
    block(s.x, s.z, s.w, s.d);
    if (s.type === 'tree') {
      /* A size that varies with the place, the same on every load. */
      const k = 0.85 + (Math.abs(Math.round(s.x * 7 + s.z * 3)) % 4) * 0.1;
      trunks.push([s.x, 0.6 * k, s.z, 0.14 * k, 1.2 * k, 0.14 * k]);
      crowns.push([s.x, 1.75 * k, s.z, 0.78 * k, 0.95 * k, 0.78 * k, k > 1 ? '#4f8a58' : '#63a05c']);
    } else if (s.type === 'lamp') {
      poles.push([s.x, 1.25, s.z, 0.09, 2.5, 0.09]);
      heads.push([s.x, 2.58, s.z, 0.3, 0.22, 0.3]);
    } else if (s.type === 'flowers') {
      slab(s.w, 0.28, s.d, '#8d7a62', s.x, 0.14, s.z);
      slab(s.w - 0.16, 0.14, s.d - 0.16, '#4f8a58', s.x, 0.34, s.z);
      for (let n = 0; n < 6; n++) slab(0.14, 0.12, 0.14, COVERS[n], s.x + ((n % 3) - 1) * s.w * 0.27, 0.46, s.z + (n < 3 ? -1 : 1) * s.d * 0.2);
    }
  }

  const standard = (options) => new THREE.MeshStandardMaterial({ roughness: 0.8, ...options });
  instances(flat, BOX, standard());
  instances(tall, BOX, standard(), { cast: true });
  instances(trunks, new THREE.CylinderGeometry(0.7, 1, 1, 6), standard({ color: '#7a5a3c' }), { cast: true });
  instances(crowns, new THREE.IcosahedronGeometry(1, 1), standard({ flatShading: true }), { cast: true });
  instances(poles, BOX, standard({ color: '#3c4653' }), { cast: true });
  /* Unlit materials, so windows and lamps glow at night at the price of no new light. */
  const lampGlow = new THREE.MeshBasicMaterial({ toneMapped: false });
  const paneGlow = new THREE.MeshBasicMaterial({ toneMapped: false });
  instances(heads, BOX, lampGlow, { receive: false });
  const sillMesh = instances(sills, BOX, paneGlow, { receive: false });
  /* Back walls stand on the north side, so they fold with the office's north wall. */
  const paneMesh = instances(panes, BOX, paneGlow, { receive: false });
  const backs = [instances(faces, BOX, standard(), { cast: true }), paneMesh];

  /* Every building's name, on one texture and one mesh. */
  if (names.length) {
    const sheet = canvasTex(512, 96 * names.length, (c) => {
      names.forEach(({ label }, i) => {
        c.fillStyle = '#10223a'; c.fillRect(0, i * 96, 512, 96);
        c.fillStyle = '#ffffff'; c.font = '600 58px Outfit, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.fillText(label, 256, i * 96 + 50, 490);
      });
    }).texture;
    const plates = names.map(({ x, y, z }, i) => {
      const g = new THREE.PlaneGeometry(2.6, 0.5);
      const uv = g.attributes.uv;
      for (let k = 0; k < uv.count; k++) uv.setY(k, 1 - (i + 1 - uv.getY(k)) / names.length);
      return g.translate(x, y, z);
    });
    const board = new THREE.Mesh(mergeGeometries(plates), new THREE.MeshBasicMaterial({ map: sheet, toneMapped: false }));
    scene.add(board);
    backs.push(board);
  }
  walls.office.n.extra.push(...backs.filter(Boolean));

  /* The sign in the square. What it says is the caller's: only real board values belong on it. */
  let lines = ['no data'];
  const signSpot = spots.find((s) => s.type === 'sign');
  let sign = null;
  if (signSpot) {
    sign = canvasTex(1024, 512, (c) => {
      c.fillStyle = '#14406b'; c.fillRect(0, 0, 1024, 512);
      c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillStyle = '#ffd97a'; c.font = '600 92px Outfit, sans-serif'; c.fillText('Town square', 512, 82, 980);
      c.fillStyle = '#eef4fb'; c.font = '600 56px Inter, sans-serif';
      lines.slice(0, 5).forEach((line, i) => c.fillText(String(line), 512, 185 + i * 72, 980));
    });
    const board = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 2.1), new THREE.MeshBasicMaterial({ map: sign.texture, toneMapped: false }));
    board.position.set(signSpot.x, 1.95, signSpot.z + 0.09);
    board.name = 'town-sign';
    scene.add(board);
    box(4.4, 2.3, 0.14, '#0d2a47', signSpot.x, 1.95, signSpot.z).receiveShadow = false;
    for (const x of [-1.8, 1.8]) box(0.18, 0.9, 0.18, '#3c4653', signSpot.x + x, 0.45, signSpot.z);
  }

  jobs.push(repeat('tableRound', tables, (span) => [0.95 / span.x, 0.78 / span.y, 0.95 / span.z]));
  jobs.push(repeat('bookcaseOpen', shelves, () => [2.2, 2.2, 2.2]));
  await Promise.all(jobs);

  /* At night a home's windows are lit only while somebody is in. One mesh, coloured per window. */
  let dark = false;
  let occupied = new Set();
  function paintWindows() {
    for (const [mesh, homes] of [[sillMesh, sillHomes], [paneMesh, paneHomes]]) {
      if (!mesh) continue;
      homes.forEach((home, i) => mesh.setColorAt(i, paint.set(!dark ? '#8fb7d6' : home && !occupied.has(home) ? '#2b3a55' : '#ffcf70')));
      mesh.instanceColor.needsUpdate = true;
    }
  }
  const town = {
    /* For framing the sign on a narrow screen. */
    board: signSpot && { x: signSpot.x, y: 1.95, z: signSpot.z, width: 4.4 },
    setNight(night) {
      lampGlow.color.set(night ? '#ffe3a3' : '#e6e2d6');
      dark = night;
      paintWindows();
    },
    setOccupied(buildings) {
      occupied = buildings;
      paintWindows();
    },
    setSign(next) {
      lines = next;
      sign?.redraw();
    }
  };
  town.setNight(false);
  return town;
}
