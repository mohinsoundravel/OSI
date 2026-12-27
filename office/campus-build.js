/* Draws what is outside the office: paving, and each other building's floor, porch and furniture.
   HQ's area, with campus.js. index.html keeps the office interior and passes its helpers in. */
import { DOOR, PATH } from './campus.js';

const OUT = { n: [0, -1], s: [0, 1], w: [-1, 0], e: [1, 0] };
const OPPOSITE = { n: 's', s: 'n', w: 'e', e: 'w' };

/* What goes inside each building beyond the office, by building id. A building with no entry still
   gets its floor, walls, door, path and team pods. Positions are from its centre, half sizes hw, hd. */
const FURNISH = {
  hq({ site, put, solid, poi, hang, jobs }, { THREE, box, canvasTex, gltf, plan }) {
    const [cx, cz] = site.at;
    const [hw, hd] = site.size.map((n) => n / 2);
    /* The campus plan, drawn from the same data the campus is built from, on the wall facing the door. */
    const map = canvasTex(512, 256, (ctx, c) => {
      const { x0, x1, z0, z1 } = plan.bounds;
      const k = Math.min((c.width - 40) / (x1 - x0), (c.height - 70) / (z1 - z0));
      const px = (x) => (c.width - (x1 - x0) * k) / 2 + (x - x0) * k;
      const pz = (z) => 56 + (z - z0) * k;
      ctx.fillStyle = '#14406b'; ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#e8eef5'; ctx.font = '600 28px Outfit, sans-serif'; ctx.fillText('Campus plan', 20, 36);
      ctx.strokeStyle = '#e8eef5'; ctx.lineWidth = 3;
      for (const p of plan.paths) { ctx.beginPath(); p.points.forEach(([x, z], i) => ctx[i ? 'lineTo' : 'moveTo'](px(x), pz(z))); ctx.stroke(); }
      ctx.font = '18px Inter, sans-serif';
      for (const s of plan.sites) { ctx.strokeRect(px(s.rect.x0), pz(s.rect.z0), s.size[0] * k, s.size[1] * k); ctx.fillText(s.label, px(s.rect.x0) + 6, pz(s.rect.z0) + 20); }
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

/* A porch over each building's door, in its team's colour. */
function entrance(site, color, box) {
  const [x, z] = site.door.point;
  const out = OUT[site.door.side];
  const at = (away, along) => [x + out[0] * away + out[1] * along, z + out[1] * away + out[0] * along];
  const [rx, rz] = at(0.7, 0);
  const [w, d] = out[0] ? [1.2, DOOR + 0.8] : [DOOR + 0.8, 1.2];
  box(w, 0.12, d, color, rx, 2.72, rz);
  for (const side of [-1, 1]) { const [px, pz] = at(1.2, side * (DOOR / 2 + 0.25)); box(0.12, 2.7, 0.12, '#8d7a62', px, 1.35, pz); }
}

export async function buildCampus(ctx) {
  const { THREE, scene, box, prop, block, floorTex, plan, teams, pois, walls } = ctx;
  const jobs = [];
  for (const { points } of plan.paths) {
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]];
      const slab = box(Math.abs(b[0] - a[0]) + PATH, 0.02, Math.abs(b[1] - a[1]) + PATH, '#cfc6b4', (a[0] + b[0]) / 2, -0.02, (a[1] + b[1]) / 2);
      slab.castShadow = false;
    }
  }
  for (const site of plan.sites) {
    if (site.id === 'office') continue;
    const [cx, cz] = site.at;
    const tex = floorTex.clone();
    tex.repeat.set(site.size[0] / 4, site.size[1] / 4);
    const slab = new THREE.Mesh(new THREE.PlaneGeometry(...site.size), new THREE.MeshStandardMaterial({ map: tex, color: '#dfe7e2', roughness: 0.75 }));
    slab.rotation.x = -Math.PI / 2;
    slab.position.set(cx, 0, cz);
    slab.receiveShadow = true;
    scene.add(slab);
    entrance(site, Object.values(teams).find((t) => t.building === site.id)?.color || '#8d7a62', box);
    FURNISH[site.id]?.({
      site, jobs,
      put: (name, x, z, rot, scale, y) => jobs.push(prop(name, cx + x, cz + z, rot, scale, y)),
      solid: (x, z, w, d) => block(cx + x, cz + z, w, d),
      poi: (id, x, z, rot, act, label) => pois.push({ id, x: cx + x, z: cz + z, rot, act, label }),
      /* Something on a wall folds away with it. */
      hang: (side, object) => { scene.add(object); walls[site.id][side].extra.push(object); }
    }, ctx);
  }
  await Promise.all(jobs);
}
