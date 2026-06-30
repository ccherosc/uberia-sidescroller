/* =====================================================================
   game.js — the runtime engine: input, player, camera, parallax,
   terrain rendering, pit-respawn, and the new-level-on-finish loop.
   Each level: pick a random biome -> lazy-load it -> generate a proven
   solvable level -> play. Reach the finish portal to descend a level.
   ===================================================================== */
'use strict';
(function (UB) {

  const T = UB.TILE, P = UB.PHYS;
  // VIEW_W/VIEW_H = the world render buffer (in game pixels). Made responsive:
  // a bigger window shows MORE of the stage (wider view), then the buffer is
  // scaled up to fill the screen. Kept crisp via integer-ish pixel scaling.
  let VIEW_W = UB.VIEW_W, VIEW_H = UB.VIEW_H;

  const canvas = document.getElementById('game');
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;

  const clampN = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  // touch-primary devices (phones/tablets): use the whole screen (no keyboard hint)
  const isCoarse = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);
  function resizeView() {
    const controlsH = isCoarse ? 6 : 52;                   // room for the controls line
    const aw = (window.innerWidth || 960);
    const ah = (window.innerHeight || 540) - controlsH;
    // buffer width: ~1.9 screen px per game px; tile-aligned; clamped so huge
    // monitors don't show an absurd amount (and tiny screens stay playable).
    VIEW_W = clampN(Math.round(aw / 1.9 / T) * T, 24 * T, 38 * T);
    // height tracks the window; short levels are bottom-anchored with sky above
    // (see the camera clamp), so a taller view never shows empty space below.
    VIEW_H = clampN(Math.round(ah / 1.9 / T) * T, 13 * T, 20 * T);
    canvas.width = VIEW_W; canvas.height = VIEW_H;
    const scale = Math.min(aw / VIEW_W, ah / VIEW_H);      // fill the window
    canvas.style.width = Math.round(VIEW_W * scale) + 'px';
    canvas.style.height = Math.round(VIEW_H * scale) + 'px';
    ctx.imageSmoothingEnabled = false;                     // reset (canvas resize clears it)
    UB.VIEW_W = VIEW_W; UB.VIEW_H = VIEW_H;
  }
  resizeView();
  addEventListener('resize', resizeView);
  addEventListener('orientationchange', () => setTimeout(resizeView, 100));

  // ---- input --------------------------------------------------------
  const keys = {};
  const JUMP = ['Space', 'KeyW', 'ArrowUp'];
  addEventListener('keydown', (e) => {
    keys[e.code] = true;
    if (JUMP.includes(e.code) || e.code.startsWith('Arrow')) e.preventDefault();
    if (G.state === 'menu') {
      const n = G.characters ? Object.keys(G.characters).length : 4;
      if (e.code === 'ArrowLeft' || e.code === 'KeyA') G.menuSel = (G.menuSel + n - 1) % n;
      else if (e.code === 'ArrowRight' || e.code === 'KeyD') G.menuSel = (G.menuSel + 1) % n;
      else if (e.code === 'Enter' || e.code === 'Space' || e.code === 'KeyW') startGame();
      return;
    }
    if (e.code === 'KeyR') G.respawn();
  });
  addEventListener('keyup', (e) => { keys[e.code] = false; });

  // ---- touch controls (on-screen buttons, drawn into the canvas) ----
  const touch = { dir: 0, jump: false };
  let touchMode = location.search.indexOf('touch=1') >= 0;   // ?touch=1 forces controls
  const inputDir = () => ((keys.ArrowRight || keys.KeyD ? 1 : 0) - (keys.ArrowLeft || keys.KeyA ? 1 : 0)) || touch.dir;
  const inputJump = () => JUMP.some((k) => keys[k]) || touch.jump;

  // Button geometry in buffer (game) pixels — bottom corners, finger-sized.
  function touchButtons() {
    const m = 14, r = 26;
    return {
      left: { x: m + r, y: VIEW_H - m - r, r },
      right: { x: m + r * 2 + 14 + r, y: VIEW_H - m - r, r },
      jump: { x: VIEW_W - m - 32, y: VIEW_H - m - 32, r: 32 },
    };
  }
  const hit = (bx, by, b) => (bx - b.x) ** 2 + (by - b.y) ** 2 <= b.r ** 2;

  function onTouch(e) {
    touchMode = true;
    if (G.state === 'menu') return;                 // let the click handler pick a character
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const B = touchButtons();
    let dir = 0, jump = false;
    for (const t of e.touches) {
      const bx = (t.clientX - rect.left) / rect.width * VIEW_W;
      const by = (t.clientY - rect.top) / rect.height * VIEW_H;
      if (hit(bx, by, B.left)) dir = -1;
      else if (hit(bx, by, B.right)) dir = 1;
      else if (bx > VIEW_W / 2) jump = true;        // whole right side jumps (forgiving)
    }
    touch.dir = dir; touch.jump = jump;
  }
  for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel'])
    canvas.addEventListener(ev, onTouch, { passive: false });

  // ---- game state ---------------------------------------------------
  const G = {
    depth: 1,
    seed: UB.freshSeed(),
    biome: null,        // loaded biome assets
    level: null,        // generated level
    terrainCanvas: null,
    body: null,
    camera: { x: 0, y: 0 },
    deaths: 0,
    banner: 0,
    loading: true,
    genMs: 0,
    frame: 0,
    char: null,                       // loaded character sprite sheets
    facing: 1,
    anim: { state: 'idle', frame: 0, clock: 0 },
    jumpsLeft: 2, wasJump: false, doubleJumpTimer: 0,
    items: null,                      // loaded fruit/gem sprites
    collectibles: [],                 // current level's pickups
    poofs: [],                        // active "collected" animations
    score: 0, fruitsGot: 0, fruitsTotal: 0, gemsGot: 0,
    enemyTypes: null,                 // map of loaded enemy sprite sets
    enemies: [],                      // current level's enemies
    kills: 0, invuln: 0,
    traps: null,                      // trampoline/spikes sprites
    trampolines: [],                  // current level's trampolines
    decor: [],                        // non-colliding decorative props
    distPx: 0, prevX: 0,              // session distance traveled (feet counter)
    bestFeet: 0,
    state: 'menu',                    // 'menu' | 'playing'
    characters: null, charName: 'Ninja Frog', menuSel: 0,
    effects: null,                    // spawn/despawn bursts
    dying: null, appearing: null, flash: 0, shake: 0,
    clouds: null, cloudField: null,   // drifting sky clouds (light-sky biomes)
  };
  UB.game = G;

  const FEET_PER_PX = 0.25;           // ~4px ≈ 1 foot (character ≈ 6ft tall)
  try { G.bestFeet = parseInt(localStorage.getItem('uberia_best_feet') || '0', 10) || 0; } catch (e) {}
  const feet = () => Math.floor(G.distPx * FEET_PER_PX);

  // character animation timing (game runs ~60fps; advance sprite ~15fps)
  const ANIM_FPS = { idle: 10, run: 18, jump: 1, fall: 1, doubleJump: 24 };
  function updateAnim() {
    const b = G.body;
    if (Math.abs(b.vx) > 0.15) G.facing = b.vx > 0 ? 1 : -1;
    let state;
    if (G.doubleJumpTimer > 0) { state = 'doubleJump'; G.doubleJumpTimer--; }
    else if (!b.onGround) state = b.vy < 0 ? 'jump' : 'fall';
    else state = Math.abs(b.vx) > 0.2 ? 'run' : 'idle';
    const a = G.anim;
    if (state !== a.state) { a.state = state; a.frame = 0; a.clock = 0; }
    const frames = G.char ? G.char.anims[state].frames : 1;
    a.clock += (ANIM_FPS[state] || 12) / 60;
    if (a.clock >= 1) { a.clock -= 1; a.frame = (a.frame + 1) % frames; }
  }

  // optional URL overrides for testing/repro: ?biome=Desert&depth=5&seed=123456
  const params = new URLSearchParams(location.search);
  const biomeOverride = params.get('biome');
  if (params.get('depth')) G.depth = Math.max(1, parseInt(params.get('depth'), 10) || 1);
  if (params.get('seed')) G.seed = (parseInt(params.get('seed'), 10) || 0) >>> 0;

  G.prevBiomeName = null;

  // Pick the biome for a level, never repeating the previous one back-to-back.
  function biomeForDepth(depth, seed, prev) {
    if (biomeOverride && UB.BIOMES[biomeOverride]) return biomeOverride;
    const rng = UB.makeRNG((seed ^ (depth * 2654435761)) >>> 0);
    let name = rng.pick(UB.BIOME_NAMES);
    let guard = 0;
    while (name === prev && UB.BIOME_NAMES.length > 1 && guard++ < 32) {
      name = rng.pick(UB.BIOME_NAMES);
    }
    return name;
  }

  // Persist seeds whose level could not be generated solvable (fell back to a
  // flat level) so they can be reproduced later via ?seed=...&depth=...
  const FAIL_KEY = 'uberia_failed_seeds';
  function recordFailingSeed(seed, biome, depth) {
    const entry = { seed, biome, depth, when: new Date().toISOString() };
    console.error('[Uberia] level generation fell back (seed failed):', entry,
      `— reproduce with ?seed=${seed}&depth=${depth}`);
    try {
      const list = JSON.parse(localStorage.getItem(FAIL_KEY) || '[]');
      if (!list.some((e) => e.seed === seed && e.depth === depth)) {
        list.push(entry);
        localStorage.setItem(FAIL_KEY, JSON.stringify(list));
      }
    } catch (e) { /* localStorage may be unavailable */ }
  }
  // Console helper: UB.game.failedSeeds()
  G.failedSeeds = function () {
    try { return JSON.parse(localStorage.getItem(FAIL_KEY) || '[]'); } catch (e) { return []; }
  };

  // Decide whether a level is a taller "hybrid" (vertical-scrolling) one.
  // Opt-in: ~40% of levels past depth 1, or forced with ?vert=1 / disabled ?vert=0.
  const vertParam = params.get('vert');
  function isVerticalLevel(depth, seed) {
    if (vertParam === '1') return true;
    if (vertParam === '0') return false;
    if (depth < 2) return false;
    return UB.makeRNG((seed ^ (depth * 40503)) >>> 0)() < 0.4;
  }

  G.startLevel = async function () {
    G.loading = true;
    const name = biomeForDepth(G.depth, G.seed, G.prevBiomeName);
    G.biome = await UB.loadBiome(name);
    const levelSeed = (G.seed + G.depth * 7919) >>> 0;
    G.levelSeed = levelSeed;
    G.vertical = isVerticalLevel(G.depth, levelSeed);
    const t0 = performance.now();
    G.level = UB.generateLevel(levelSeed, G.depth, name, { vertical: G.vertical });
    G.genMs = performance.now() - t0;
    if (G.level.fallback) recordFailingSeed(levelSeed, name, G.depth);
    G.prevBiomeName = name;
    G.terrainCanvas = buildTerrainCanvas(G.level, G.biome);
    spawnDecor();
    spawnCollectibles();
    spawnEnemies();
    spawnTraps();
    G.respawn();
    G.banner = 150;
    G.loading = false;
  };

  G.respawn = function () {
    if (!G.level) return;
    const s = G.level.startCell;
    G.body = {
      x: s.c * T + (T - P.PW) / 2,
      y: s.r * T + (T - P.PH),
      vx: 0, vy: 0, onGround: true,
    };
    const levelH = G.level.grid.rows * T;
    G.camera.x = 0;
    G.camera.y = levelH <= VIEW_H ? (levelH - VIEW_H)
      : clampN(G.body.y + P.PH / 2 - VIEW_H / 2, 0, levelH - VIEW_H);
    G.prevX = G.body.x;                 // don't count the respawn teleport as travel
    G.invuln = 45;                      // brief grace period after (re)spawn
    G.jumpsLeft = 2; G.wasJump = true; G.doubleJumpTimer = 0;
    G.appearing = { t: 0 };             // play the spawn-in burst
  };

  G.nextLevel = function () {
    G.depth += 1;
    G.startLevel();
  };

  // ---- death: hitstop -> flash + shake + despawn burst -> respawn ---
  const DEATH_FRAMES = 30;
  function die() {
    if (G.dying) return;
    G.deaths++;
    // capture the death spot in screen space (clamped so the burst stays visible)
    const sx = Math.max(28, Math.min(VIEW_W - 28, G.body.x + P.PW / 2 - G.camera.x));
    const sy = Math.max(28, Math.min(VIEW_H - 28, G.body.y + P.PH / 2 - G.camera.y));
    G.dying = { t: 0, sx, sy };
    G.flash = 7; G.shake = 9;
  }
  function updateDying() {
    G.dying.t++;
    if (G.dying.t >= DEATH_FRAMES) { G.dying = null; G.respawn(); }
  }

  // ---- pre-render the static terrain layer once per level -----------
  function buildTerrainCanvas(level, biome) {
    const g = level.grid;
    const cv = document.createElement('canvas');
    cv.width = g.cols * T; cv.height = g.rows * T;
    const c = cv.getContext('2d');
    c.imageSmoothingEnabled = false;
    const sheet = biome.terrain;
    for (let row = 0; row < g.rows; row++) {
      for (let col = 0; col < g.cols; col++) {
        if (g.cells[row * g.cols + col] !== 1) continue;
        const tc = UB.autotile(g, col, row);
        if (sheet.width) c.drawImage(sheet, tc[0] * T, tc[1] * T, T, T, col * T, row * T, T, T);
        else { c.fillStyle = '#666'; c.fillRect(col * T, row * T, T, T); }
      }
    }
    return cv;
  }

  // ---- decorative props (non-colliding, purely visual) -------------
  // Placed on the tops of substantial surfaces (ground / thick plateaus, not
  // thin floating ledges), bottom-anchored. Never touches the grid or solver.
  function spawnDecor() {
    G.decor = [];
    const props = (G.biome.props || []).filter((p) => p.width);
    if (!props.length) return;
    const g = G.level.grid;
    const rng = UB.makeRNG((G.levelSeed ^ 0x2545f491) >>> 0);
    const sc = G.level.startCell.c, fc = G.level.finishCell.c;
    let lastC = -99;
    for (let c = 1; c < g.cols - 1; c++) {
      if (Math.abs(c - sc) < 3 || Math.abs(c - fc) < 3) continue;
      if (c - lastC < rng.int(3, 6) || !rng.chance(0.42)) continue;
      // topmost thick surface in this column (skip thin 1-tall ledges)
      let r = -1;
      for (let row = 0; row < g.rows - 2; row++) {
        if (g.cells[row * g.cols + c] === 0 && UB.solidAt(g, c, row + 1) && UB.solidAt(g, c, row + 2)) { r = row; break; }
      }
      if (r < 0 || UB.isDeadly(g, c, r)) continue;
      lastC = c;
      const img = rng.pick(props);
      G.decor.push({ img, cx: c * T + T / 2, baseY: (r + 1) * T });
    }
  }

  function drawDecor() {
    const cam = G.camera;
    for (const d of G.decor) {
      const dx = Math.round(d.cx - d.img.width / 2 - cam.x);
      const dy = Math.round(d.baseY - d.img.height - cam.y);
      if (dx < -d.img.width || dx > VIEW_W) continue;
      ctx.drawImage(d.img, dx, dy);
    }
  }

  // ---- collectibles -------------------------------------------------
  // Spawn fruits/gems on REACHABLE stand cells (so every pickup is obtainable),
  // spaced out to avoid clutter. ~1 in 5 is a gem (worth more).
  function spawnCollectibles() {
    G.collectibles = []; G.poofs = [];
    G.fruitsGot = 0; G.gemsGot = 0; G.fruitsTotal = 0;
    const g = G.level.grid;
    const rng = UB.makeRNG((G.levelSeed ^ 0x9e3779b9) >>> 0);
    const reach = [...UB.reachableFrom(g, G.level.startCell)]
      .map((k) => { const [c, r] = k.split(',').map(Number); return { c, r }; })
      .filter((p) => p.c > 5 && p.c < g.cols - 5)
      .sort((a, b) => a.c - b.c || a.r - b.r);
    let lastC = -99, i = 0;
    for (const cell of reach) {
      if (cell.c - lastC < rng.int(5, 8)) continue;   // spacing (anti-clutter)
      lastC = cell.c;
      const isGem = (i % 5 === 4);
      i++;
      const cx = (cell.c + 0.5) * T, cy = cell.r * T + 6;
      if (isGem) {
        G.collectibles.push({ type: 'gem', x: cx, y: cy, phase: rng.int(0, 60), got: false });
      } else {
        const fruit = rng.pick(UB.FRUIT_NAMES);
        G.collectibles.push({ type: 'fruit', fruit, x: cx, y: cy, got: false });
        G.fruitsTotal++;
      }
    }
  }

  const PICK_R = 11;   // pickup radius (px) around the player centre
  function updateCollectibles() {
    const px = G.body.x + P.PW / 2, py = G.body.y + P.PH / 2;
    for (const it of G.collectibles) {
      if (it.got) continue;
      if (Math.abs(px - it.x) < PICK_R && Math.abs(py - it.y) < PICK_R) {
        it.got = true;
        if (it.type === 'gem') { G.gemsGot++; G.score += 5; }
        else { G.fruitsGot++; G.score += 1; }
        G.poofs.push({ x: it.x, y: it.y, frame: 0, clock: 0 });
      }
    }
    // advance "collected" poofs (6 frames, then remove)
    for (const pf of G.poofs) {
      pf.clock += 18 / 60;
      if (pf.clock >= 1) { pf.clock -= 1; pf.frame++; }
    }
    G.poofs = G.poofs.filter((pf) => pf.frame < 6);
  }

  function drawCollectibles() {
    if (!G.items) return;
    const cam = G.camera, FF = 32;
    const fruitFrame = Math.floor(G.frame / 3) % 17;   // shared spin (simplest)
    for (const it of G.collectibles) {
      if (it.got) continue;
      const sx = Math.round(it.x - cam.x), sy = Math.round(it.y - cam.y);
      if (sx < -32 || sx > VIEW_W + 32) continue;       // cull offscreen
      if (it.type === 'fruit') {
        const f = G.items.fruits[it.fruit];
        ctx.drawImage(f.img, fruitFrame * FF, 0, FF, FF, sx - 16, sy - 16, FF, FF);
      } else {
        const bob = Math.round(Math.sin((G.frame + it.phase) * 0.1) * 2);
        const gi = G.items.gem.img;
        ctx.drawImage(gi, sx - gi.width / 2, sy - gi.height / 2 + bob);
      }
    }
    // collected poofs
    for (const pf of G.poofs) {
      const sx = Math.round(pf.x - cam.x), sy = Math.round(pf.y - cam.y);
      ctx.drawImage(G.items.collected.img, pf.frame * FF, 0, FF, FF, sx - 16, sy - 16, FF, FF);
    }
  }

  // ---- enemies (multiple types: patrol a platform, stomp to defeat) -
  function spawnEnemies() {
    G.enemies = [];
    if (!G.enemyTypes) return;
    const g = G.level.grid;
    const rng = UB.makeRNG((G.levelSeed ^ 0x1b873593) >>> 0);
    const count = Math.min(1 + Math.floor(G.depth / 2), 7);   // fewer, less crowded
    const solid = (c, r) => UB.solidAt(g, c, r);
    const reach = [...UB.reachableFrom(g, G.level.startCell)]
      .map((k) => { const [c, r] = k.split(',').map(Number); return { c, r }; })
      .filter((p) => p.c > 9 && p.c < g.cols - 9 &&
        solid(p.c - 1, p.r + 1) && solid(p.c, p.r + 1) && solid(p.c + 1, p.r + 1) &&
        !solid(p.c - 1, p.r) && !solid(p.c + 1, p.r) && !UB.isDeadly(g, p.c, p.r))
      .sort((a, b) => a.c - b.c);
    let lastC = -99;
    for (const cell of reach) {
      if (G.enemies.length >= count) break;
      if (cell.c - lastC < 13) continue;                       // wider spacing
      lastC = cell.c;
      const type = rng.pick(UB.ENEMY_NAMES);
      const def = G.enemyTypes[type].def;
      G.enemies.push({
        type, x: cell.c * T + (T - def.w) / 2, y: (cell.r + 1) * T - def.h,
        w: def.w, h: def.h, dir: rng.chance(0.5) ? 1 : -1,
        state: 'run', frame: 0, clock: 0, alive: true,
      });
    }
  }

  function updateEnemies() {
    const g = G.level.grid;
    for (const e of G.enemies) {
      if (!e.alive) continue;
      const et = G.enemyTypes[e.type], def = et.def;
      if (e.state === 'hit') {                        // dying: play hit, then vanish
        e.clock += 16 / 60;
        if (e.clock >= 1) { e.clock -= 1; e.frame++; }
        if (e.frame >= et.anims.hit.frames) e.alive = false;
        continue;
      }
      // patrol: turn at walls and platform edges
      const nx = e.x + e.dir * def.speed;
      const footRow = Math.floor((e.y + e.h + 1) / T);
      const aheadCol = Math.floor((e.dir > 0 ? nx + e.w : nx) / T);
      const midRow = Math.floor((e.y + e.h / 2) / T);
      if (UB.solidAt(g, aheadCol, midRow) || !UB.solidAt(g, aheadCol, footRow)) e.dir *= -1;
      else e.x = nx;
      e.clock += 14 / 60;
      if (e.clock >= 1) { e.clock -= 1; e.frame = (e.frame + 1) % et.anims.run.frames; }

      const b = G.body;
      if (b.x < e.x + e.w && b.x + P.PW > e.x && b.y < e.y + e.h && b.y + P.PH > e.y) {
        const fromAbove = b.vy > 0 && (b.y + P.PH) - e.y < 12;
        if (fromAbove) { e.state = 'hit'; e.frame = 0; e.clock = 0; b.vy = -3.6; G.jumpsLeft = 2; G.kills++; G.score += 10; }
        else if (G.invuln <= 0) { die(); return; }
      }
    }
    G.enemies = G.enemies.filter((e) => e.alive);
  }

  function drawEnemies() {
    if (!G.enemyTypes) return;
    const cam = G.camera;
    for (const e of G.enemies) {
      const et = G.enemyTypes[e.type], fw = et.def.fw, fh = et.def.fh;
      const anim = e.state === 'hit' ? et.anims.hit : et.anims.run;
      const fi = Math.min(e.frame, anim.frames - 1);
      const dx = Math.round(e.x + e.w / 2 - fw / 2 - cam.x);
      const dy = Math.round(e.y + e.h - fh - cam.y);
      if (dx < -fw || dx > VIEW_W + fw) continue;
      // flip when the movement direction differs from the art's default facing
      const flip = (e.dir === 1) !== et.def.facesRight;
      if (!flip) {
        ctx.drawImage(anim.img, fi * fw, 0, fw, fh, dx, dy, fw, fh);
      } else {
        ctx.save(); ctx.translate(dx + fw, dy); ctx.scale(-1, 1);
        ctx.drawImage(anim.img, fi * fw, 0, fw, fh, 0, 0, fw, fh); ctx.restore();
      }
    }
  }

  // ---- traps: trampolines (bounce) + spikes (deadly) ----------------
  function spawnTraps() {
    G.trampolines = [];
    const g = G.level.grid;
    const rng = UB.makeRNG((G.levelSeed ^ 0x51ed270b) >>> 0);
    const reach = [...UB.reachableFrom(g, G.level.startCell)]
      .map((k) => { const [c, r] = k.split(',').map(Number); return { c, r }; })
      .filter((p) => p.c > 8 && p.c < g.cols - 8 && UB.solidAt(g, p.c, p.r + 1) && !UB.isDeadly(g, p.c, p.r))
      .sort((a, b) => a.c - b.c);
    const count = rng.int(1, 3);
    let lastC = -99;
    for (const cell of reach) {
      if (G.trampolines.length >= count) break;
      if (cell.c - lastC < 12 || !rng.chance(0.5)) continue;
      lastC = cell.c;
      G.trampolines.push({ cx: (cell.c + 0.5) * T, top: (cell.r + 1) * T - 28, state: 'idle', frame: 0, clock: 0 });
    }
  }

  function updateTraps() {
    const b = G.body;
    for (const tr of G.trampolines) {
      if (tr.state === 'jump') {
        tr.clock += 20 / 60;
        if (tr.clock >= 1) { tr.clock -= 1; tr.frame++; if (tr.frame >= 8) { tr.state = 'idle'; tr.frame = 0; } }
      }
      const feet = b.y + P.PH;
      if (Math.abs((b.x + P.PW / 2) - tr.cx) < 12 && b.vy > 1.2 && feet > tr.top && feet < tr.top + 16) {
        b.vy = -7.6; b.onGround = false; G.jumpsLeft = 2;    // big bounce + refresh double jump
        tr.state = 'jump'; tr.frame = 0; tr.clock = 0;
      }
    }
    // spikes / deadly cells -> death
    const g = G.level.grid;
    if (g.hasDeadly && G.invuln <= 0) {
      const l = Math.floor(b.x / T), r = Math.floor((b.x + P.PW - 1) / T);
      const t = Math.floor(b.y / T), bo = Math.floor((b.y + P.PH - 1) / T);
      for (let row = t; row <= bo; row++)
        for (let col = l; col <= r; col++)
          if (UB.isDeadly(g, col, row)) { die(); return; }
    }
  }

  function drawTraps() {
    if (!G.traps) return;
    const cam = G.camera;
    const sp = G.traps.spikes.img;
    for (const h of (G.level.hazards || [])) {
      if (h.type !== 'spikes') continue;
      const sx = Math.round(h.c * T - cam.x), sy = Math.round(h.r * T - cam.y);
      if (sx > -16 && sx < VIEW_W + 16) ctx.drawImage(sp, sx, sy);
    }
    const td = G.traps.trampoline;
    for (const tr of G.trampolines) {
      const sx = Math.round(tr.cx - td.fw / 2 - cam.x), sy = Math.round(tr.top - cam.y);
      if (sx < -32 || sx > VIEW_W + 32) continue;
      if (tr.state === 'jump') ctx.drawImage(td.jump.img, tr.frame * td.fw, 0, td.fw, td.fh, sx, sy, td.fw, td.fh);
      else ctx.drawImage(td.idle, sx, sy);
    }
  }

  // ---- update -------------------------------------------------------
  function update() {
    if (G.loading || !G.body) return;
    if (G.dying) { updateDying(); return; }     // hitstop during the death anim
    const g = G.level.grid;

    // double jump: handled here (not in stepBody) so the solver still models a
    // single jump and never builds a level that REQUIRES the double jump.
    if (G.body.onGround) G.jumpsLeft = 2;
    const jHeld = inputJump();
    const jumpPressed = jHeld && !G.wasJump;
    G.wasJump = jHeld;
    if (jumpPressed && G.jumpsLeft > 0) {
      const wasAir = !G.body.onGround;
      G.body.vy = P.JUMP_VEL;
      G.body.onGround = false;
      G.jumpsLeft--;
      if (wasAir) G.doubleJumpTimer = 14;     // play the spin animation
    }
    UB.stepBody(g, G.body, inputDir(), false);  // jump applied above

    // fell into a pit -> death
    if (G.body.y > g.rows * T + 8) { die(); return; }

    // reached the finish?
    const fc = G.level.finishCell;
    const pcx = (G.body.x + P.PW / 2) / T, pcy = (G.body.y + P.PH / 2) / T;
    if (Math.abs(pcx - (fc.c + 0.5)) < 0.9 && Math.abs(pcy - (fc.r + 0.5)) < 1.2) {
      G.nextLevel();
      return;
    }

    // camera (smooth follow, clamped)
    const levelW = g.cols * T, levelH = g.rows * T;
    const tx = G.body.x + P.PW / 2 - VIEW_W / 2;
    G.camera.x += (tx - G.camera.x) * 0.14;
    G.camera.x = Math.max(0, Math.min(G.camera.x, levelW - VIEW_W));
    if (levelH <= VIEW_H) {
      G.camera.y = levelH - VIEW_H;          // whole level fits: bottom-anchor, sky above
    } else {
      const ty = G.body.y + P.PH / 2 - VIEW_H / 2;
      G.camera.y += (ty - G.camera.y) * 0.14;
      G.camera.y = Math.max(0, Math.min(G.camera.y, levelH - VIEW_H));
    }

    updateCollectibles();
    updateEnemies();
    if (G.dying) return;                         // an enemy just killed us
    updateTraps();
    if (G.dying) return;                         // a spike just killed us
    updateAnim();

    // session distance traveled -> "feet" counter
    G.distPx += Math.abs(G.body.x - G.prevX);
    G.prevX = G.body.x;
    if (feet() > G.bestFeet) {
      G.bestFeet = feet();
      try { localStorage.setItem('uberia_best_feet', String(G.bestFeet)); } catch (e) {}
    }
    if (G.invuln > 0) G.invuln--;
    if (G.banner > 0) G.banner--;
    G.frame++;
  }

  // ---- render -------------------------------------------------------
  function drawBackground() {
    const def = G.biome.def, cam = G.camera;
    const grad = ctx.createLinearGradient(0, 0, 0, VIEW_H);
    grad.addColorStop(0, def.sky[0]);
    grad.addColorStop(1, def.sky[1]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    drawClouds();
    drawParallax(G.biome.bg1, 0.25, 0);
    drawParallax(G.biome.bg2, 0.5, 0);
  }

  // Drifting clouds in the upper sky — screen-space so they fill the (now larger)
  // sky regardless of how the level is anchored. Only in light-sky biomes.
  function drawClouds() {
    if (!G.clouds || !G.biome.def.clouds) return;
    if (!G.cloudField) {
      const r = UB.makeRNG(0x5eed1234);
      G.cloudField = [];
      for (let k = 0; k < 7; k++)
        G.cloudField.push({ fx: r(), fy: 0.04 + r() * 0.4, i: (r() * G.clouds.length) | 0, spd: 0.05 + r() * 0.12 });
    }
    const span = VIEW_W + 140;
    for (const cl of G.cloudField) {
      const img = G.clouds[cl.i];
      if (!img || !img.width) continue;
      let x = cl.fx * VIEW_W + G.frame * cl.spd - G.camera.x * 0.08;
      x = ((x % span) + span) % span - 120;
      ctx.drawImage(img, Math.round(x), Math.round(cl.fy * VIEW_H));
    }
  }
  function drawParallax(img, factor, yoff) {
    if (!img || !img.width) return;
    // Anchor the layer near the world's ground horizon so tall levels show sky
    // up top and hills near the bottom; identical to before for flat levels.
    const levelH = G.level.grid.rows * T;
    const y = Math.round((levelH - VIEW_H - G.camera.y) * factor + (VIEW_H - img.height - yoff));
    let x = -((G.camera.x * factor) % img.width);
    if (x > 0) x -= img.width;
    for (; x < VIEW_W; x += img.width) ctx.drawImage(img, Math.round(x), y);
  }

  function drawTerrain() {
    const cam = G.camera;
    // clamp the source rect so a negative camera.y (sky shown above a short level)
    // doesn't read outside the terrain canvas — the gap is filled by the sky.
    const sx = Math.max(0, Math.round(cam.x)), sy = Math.max(0, Math.round(cam.y));
    const dx = Math.round(sx - cam.x), dy = Math.round(sy - cam.y);
    const sw = Math.min(VIEW_W - dx, G.terrainCanvas.width - sx);
    const sh = Math.min(VIEW_H - dy, G.terrainCanvas.height - sy);
    if (sw > 0 && sh > 0) ctx.drawImage(G.terrainCanvas, sx, sy, sw, sh, dx, dy, sw, sh);
  }

  function drawMarker(cell, kind) {
    const x = Math.round(cell.c * T - G.camera.x);
    const y = Math.round(cell.r * T - G.camera.y);
    if (kind === 'start') {
      ctx.fillStyle = '#2c2c2c'; ctx.fillRect(x + 7, y - 14, 2, 30);      // pole
      ctx.fillStyle = '#37d957'; ctx.fillRect(x + 9, y - 14, 9, 6);        // flag
    } else {
      // glowing finish portal
      const pulse = 0.5 + 0.5 * Math.sin(G.frame * 0.12);
      ctx.fillStyle = `rgba(120,230,255,${0.35 + 0.4 * pulse})`;
      ctx.fillRect(x + 1, y - 18, 14, 32);
      ctx.fillStyle = '#eaffff'; ctx.fillRect(x + 5, y - 18, 4, 32);
      ctx.strokeStyle = '#bff'; ctx.strokeRect(x + 1.5, y - 17.5, 13, 31);
    }
  }

  function drawPlayer() {
    if (G.dying) return;                             // hidden — the despawn burst plays instead
    if (G.invuln > 0 && (G.frame % 8) < 4) return;   // flash during grace period
    const bx = G.body.x - G.camera.x, by = G.body.y - G.camera.y;
    if (!G.char) {                       // fallback: placeholder square
      const x = Math.round(bx), y = Math.round(by);
      ctx.fillStyle = '#e8443a'; ctx.fillRect(x, y, P.PW, P.PH);
      return;
    }
    const fw = G.char.fw, fh = G.char.fh;
    const a = G.char.anims[G.anim.state] || G.char.anims.idle;
    const fi = Math.min(G.anim.frame, a.frames - 1);
    // sprite drawn feet-aligned to the hitbox bottom, centered on the hitbox.
    const dx = Math.round(bx + P.PW / 2 - fw / 2);
    const dy = Math.round(by + P.PH - fh);
    if (G.facing === 1) {
      ctx.drawImage(a.img, fi * fw, 0, fw, fh, dx, dy, fw, fh);
    } else {
      ctx.save();
      ctx.translate(dx + fw, dy);
      ctx.scale(-1, 1);
      ctx.drawImage(a.img, fi * fw, 0, fw, fh, 0, 0, fw, fh);
      ctx.restore();
    }
  }

  function drawHUD() {
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, 0, VIEW_W, 14);
    ctx.fillStyle = '#fff'; ctx.font = '8px monospace'; ctx.textBaseline = 'middle';
    ctx.fillText(`DEPTH ${G.depth}   ${G.biome.name}${G.vertical ? '  ↑VERTICAL' : ''}`, 4, 7);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffe27a';
    ctx.fillText(`fruit ${G.fruitsGot}/${G.fruitsTotal}   gem ${G.gemsGot}`, VIEW_W / 2, 7);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'right';
    ctx.fillText(`deaths ${G.deaths}   gen ${G.genMs.toFixed(1)}ms`, VIEW_W - 4, 7);

    // seed of the current level, bottom-right (debug). Red if it fell back.
    const seedHex = (G.levelSeed >>> 0).toString(16).toUpperCase().padStart(8, '0');
    const seedTxt = `seed ${seedHex}`;
    ctx.font = '8px monospace';
    const tw = ctx.measureText(seedTxt).width;
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(VIEW_W - tw - 7, VIEW_H - 12, tw + 7, 12);
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = G.level && G.level.fallback ? '#ff6a6a' : 'rgba(255,255,255,0.85)';
    ctx.fillText(seedTxt, VIEW_W - 4, VIEW_H - 3);

    // session "feet traveled" counter, bottom-left
    ctx.textAlign = 'left';
    const feetTxt = `${feet().toLocaleString()} ft   best ${G.bestFeet.toLocaleString()}`;
    const fwid = ctx.measureText(feetTxt).width;
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(0, VIEW_H - 12, fwid + 8, 12);
    ctx.fillStyle = '#8ef0a0';
    ctx.fillText(feetTxt, 4, VIEW_H - 3);
    ctx.textBaseline = 'middle';

    if (G.banner > 0) {
      const a = Math.min(1, G.banner / 40);
      ctx.fillStyle = `rgba(0,0,0,${0.5 * a})`;
      ctx.fillRect(0, VIEW_H / 2 - 16, VIEW_W, 32);
      ctx.fillStyle = `rgba(255,255,255,${a})`;
      ctx.font = '12px monospace'; ctx.textAlign = 'center';
      ctx.fillText(`DEPTH ${G.depth} — ${G.biome.name}`, VIEW_W / 2, VIEW_H / 2);
      ctx.textAlign = 'left';
    }
  }

  // spawn-in / despawn bursts (96x96, 7 frames)
  function drawDeathFx() {
    if (!G.effects) return;
    const FW = G.effects.fw;
    if (G.dying) {
      const d = G.effects.disappear;
      const fi = Math.min(d.frames - 1, Math.floor(G.dying.t / 4));
      ctx.drawImage(d.img, fi * FW, 0, FW, FW, G.dying.sx - FW / 2, G.dying.sy - FW / 2, FW, FW);
    }
    if (G.appearing) {
      const a = G.effects.appear;
      const fi = Math.floor(G.appearing.t / 3);
      if (fi >= a.frames) { G.appearing = null; }
      else {
        const cx = G.body.x + P.PW / 2 - G.camera.x, cy = G.body.y + P.PH / 2 - G.camera.y;
        ctx.drawImage(a.img, fi * FW, 0, FW, FW, cx - FW / 2, cy - FW / 2, FW, FW);
        G.appearing.t++;
      }
    }
  }

  function render() {
    if (G.loading || !G.biome) {
      ctx.fillStyle = '#0b0b12'; ctx.fillRect(0, 0, VIEW_W, VIEW_H);
      ctx.fillStyle = '#888'; ctx.font = '10px monospace'; ctx.textAlign = 'center';
      ctx.fillText('generating…', VIEW_W / 2, VIEW_H / 2);
      ctx.textAlign = 'left';
      return;
    }
    // camera shake (on death) — shakes the world, not the HUD
    const ox = G.shake > 0 ? Math.round((Math.random() * 2 - 1) * G.shake * 0.6) : 0;
    const oy = G.shake > 0 ? Math.round((Math.random() * 2 - 1) * G.shake * 0.6) : 0;
    ctx.save();
    ctx.translate(ox, oy);
    drawBackground();
    drawTerrain();
    drawDecor();
    drawMarker(G.level.startCell, 'start');
    drawMarker(G.level.finishCell, 'finish');
    drawTraps();
    drawCollectibles();
    drawEnemies();
    drawPlayer();
    drawDeathFx();
    ctx.restore();

    if (G.flash > 0) {                              // white hit-flash
      ctx.fillStyle = `rgba(255,255,255,${G.flash / 12})`;
      ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    }
    drawHUD();
    drawTouchControls();
    if (G.flash > 0) G.flash--;
    if (G.shake > 0) G.shake--;
  }

  // on-screen d-pad + jump button (only after the first touch)
  function drawTouchControls() {
    if (!touchMode || G.state !== 'playing' || G.loading) return;
    const B = touchButtons();
    drawPad(B.left, 'left', touch.dir === -1);
    drawPad(B.right, 'right', touch.dir === 1);
    drawPad(B.jump, 'up', touch.jump);
  }
  function drawPad(b, kind, active) {
    ctx.beginPath(); ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    ctx.fillStyle = active ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.16)';
    ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,255,255,0.55)'; ctx.stroke();
    ctx.fillStyle = 'rgba(20,20,32,0.85)';
    const s = b.r * 0.42;
    ctx.beginPath();
    if (kind === 'left') { ctx.moveTo(b.x + s, b.y - s); ctx.lineTo(b.x - s, b.y); ctx.lineTo(b.x + s, b.y + s); }
    else if (kind === 'right') { ctx.moveTo(b.x - s, b.y - s); ctx.lineTo(b.x + s, b.y); ctx.lineTo(b.x - s, b.y + s); }
    else { ctx.moveTo(b.x - s, b.y + s * 0.7); ctx.lineTo(b.x, b.y - s); ctx.lineTo(b.x + s, b.y + s * 0.7); }
    ctx.closePath(); ctx.fill();
  }

  // ---- character-select menu ----------------------------------------
  function startGame() {
    if (!G.characters) return;
    const names = Object.keys(G.characters);
    G.charName = names[G.menuSel] || 'Ninja Frog';
    G.char = G.characters[G.charName];
    G.state = 'playing';
    G.startLevel();
  }

  function renderMenu() {
    ctx.fillStyle = '#0c0a14'; ctx.fillRect(0, 0, VIEW_W, VIEW_H);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#cdbff0'; ctx.font = '16px monospace';
    ctx.fillText('U B E R I A', VIEW_W / 2, 34);
    ctx.fillStyle = '#7f7aa0'; ctx.font = '8px monospace';
    ctx.fillText('choose your character', VIEW_W / 2, 54);

    if (G.characters) {
      const names = Object.keys(G.characters);
      const n = names.length, gap = 70, x0 = VIEW_W / 2 - (n - 1) * gap / 2, y = 110;
      const fr = Math.floor(G.frame / 6) % 11;     // idle preview
      names.forEach((name, i) => {
        const cx = x0 + i * gap, sel = i === G.menuSel;
        if (sel) {
          ctx.strokeStyle = '#7fe27f'; ctx.lineWidth = 2;
          ctx.strokeRect(cx - 26, y - 40, 52, 56);
          ctx.fillStyle = '#7fe27f'; ctx.font = '8px monospace';
          ctx.fillText(name, cx, y + 28);
        }
        const idle = G.characters[name].anims.idle;
        ctx.drawImage(idle.img, fr * 32, 0, 32, 32, Math.round(cx - 24), Math.round(y - 36), 48, 48);
      });
    }
    ctx.fillStyle = '#9a93b8'; ctx.font = '8px monospace';
    ctx.fillText('← →  select       Enter / Space  start', VIEW_W / 2, VIEW_H - 30);
    ctx.fillStyle = '#8ef0a0';
    ctx.fillText(`best ${G.bestFeet.toLocaleString()} ft`, VIEW_W / 2, VIEW_H - 16);
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  }

  function frame() {
    if (G.state === 'menu') renderMenu();
    else { update(); render(); }
    requestAnimationFrame(frame);
  }

  // click a character to select + start
  canvas.addEventListener('click', (e) => {
    if (G.state !== 'menu' || !G.characters) return;
    const r = canvas.getBoundingClientRect();
    const mx = (e.clientX - r.left) * (VIEW_W / r.width);
    const names = Object.keys(G.characters);
    const n = names.length, gap = 70, x0 = VIEW_W / 2 - (n - 1) * gap / 2;
    for (let i = 0; i < n; i++) if (Math.abs(mx - (x0 + i * gap)) < 30) { G.menuSel = i; startGame(); return; }
  });

  // ---- boot ---------------------------------------------------------
  const charOverride = params.get('char');
  const charNames = Object.keys(UB.CHARACTERS);
  Promise.all([
    Promise.all(charNames.map((nm) => UB.loadCharacter(nm).then((c) => [nm, c])))
      .then((pairs) => { G.characters = Object.fromEntries(pairs); }),
    UB.loadItems().then((it) => { G.items = it; }),
    UB.loadEnemies().then((e) => { G.enemyTypes = e; }),
    UB.loadTraps().then((t) => { G.traps = t; }),
    UB.loadEffects().then((fx) => { G.effects = fx; }),
    UB.loadClouds().then((c) => { G.clouds = c; }),
  ]).then(() => {
    if (charOverride && G.characters[charOverride]) {  // skip menu for testing
      G.menuSel = charNames.indexOf(charOverride);
      startGame();
    }
    requestAnimationFrame(frame);
  });

})(window.UB);
