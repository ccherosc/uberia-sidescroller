/* =====================================================================
   core.js — shared foundation for the Uberia roguelike side-scroller.

   Contains, in one place so generator/solver/engine stay in lock-step:
     - constants (tile size, viewport)
     - a seeded RNG (fresh seed each page load = "new adventure")
     - the SHARED physics model (used by BOTH the player and the solver,
       so a level the solver proves beatable really is beatable)
     - the verified 47-tile autotiler (one positional map serves all biomes)
     - the biome registry + a lazy, cached asset loader
   Everything hangs off the global  window.UB  namespace (works on file://,
   no bundler / ES-module / server needed).
   ===================================================================== */
'use strict';
window.UB = window.UB || {};
(function (UB) {

  // ---- constants ----------------------------------------------------
  UB.TILE = 16;
  UB.VIEW_W = 384;            // internal render buffer (scaled up by CSS)
  UB.VIEW_H = 216;
  UB.ROWS = 14;              // fixed world height in tiles
  UB.ASSET_ROOT = 'assets/Multi_Platformer_Tileset_Original/';

  // ---- seeded RNG (mulberry32) -------------------------------------
  // Deterministic given a seed, but we seed from the clock each load so
  // every reload is a brand-new adventure, while a level stays stable
  // for its lifetime (generator + solver see the same numbers).
  UB.makeRNG = function (seed) {
    let a = seed >>> 0;
    const rng = function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    rng.int = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1)); // inclusive
    rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
    rng.chance = (p) => rng() < p;
    return rng;
  };
  UB.freshSeed = () => (Date.now() ^ (Math.random() * 0x7fffffff)) >>> 0;

  // ---- shared physics model ----------------------------------------
  // The single source of truth for movement. The solver simulates with
  // these exact numbers, so reachability == real playability.
  UB.PHYS = {
    GRAVITY: 0.34,
    MOVE_ACCEL: 0.7,
    FRICTION: 0.78,
    MAX_RUN: 1.9,
    JUMP_VEL: -5.1,
    MAX_FALL: 6.5,
    PW: 12, PH: 14,          // player AABB (px)
  };

  // Advance one frame of horizontal+vertical motion against a solid grid.
  // `body` = {x,y,vx,vy,onGround}. `inputDir` in {-1,0,1}, `jump` bool.
  // Returns body (mutated). Used identically by player and solver.
  UB.stepBody = function (grid, body, inputDir, jump) {
    const P = UB.PHYS, T = UB.TILE;
    if (inputDir) body.vx += P.MOVE_ACCEL * inputDir;
    else body.vx *= P.FRICTION;
    if (body.vx > P.MAX_RUN) body.vx = P.MAX_RUN;
    if (body.vx < -P.MAX_RUN) body.vx = -P.MAX_RUN;
    if (jump && body.onGround) { body.vy = P.JUMP_VEL; body.onGround = false; }
    body.vy = Math.min(body.vy + P.GRAVITY, P.MAX_FALL);

    // horizontal
    move(grid, body, body.vx, 0);
    // vertical
    body.onGround = false;
    move(grid, body, 0, body.vy);

    // Stable grounding: gravity nudges the body down a sub-pixel amount each
    // frame, which the >=1px collision test misses — leaving onGround flicking
    // false/true and the animation stuttering. If a solid tile sits within ~1px
    // below the feet (and we're not rising), snap to rest on it.
    if (body.vy >= 0) {
      const lc = Math.floor(body.x / T);
      const rc = Math.floor((body.x + P.PW - 1) / T);
      const row = Math.floor((body.y + P.PH + 1) / T);
      for (let col = lc; col <= rc; col++) {
        if (solidAt(grid, col, row)) { body.y = row * T - P.PH; body.vy = 0; body.onGround = true; break; }
      }
    }
    return body;
  };

  function solidAt(grid, col, row) {
    if (col < 0 || col >= grid.cols || row < 0) return true;   // walls/ceiling solid
    if (row >= grid.rows) return false;                        // below world = open (pit)
    return grid.cells[row * grid.cols + col] === 1;
  }
  UB.solidAt = solidAt;

  function move(grid, body, dx, dy) {
    const T = UB.TILE, P = UB.PHYS;
    body.x += dx; body.y += dy;
    const l = Math.floor(body.x / T);
    const r = Math.floor((body.x + P.PW - 1) / T);
    const t = Math.floor(body.y / T);
    const b = Math.floor((body.y + P.PH - 1) / T);
    for (let row = t; row <= b; row++) {
      for (let col = l; col <= r; col++) {
        if (!solidAt(grid, col, row)) continue;
        const tx = col * T, ty = row * T;
        if (dx > 0) { body.x = tx - P.PW; body.vx = 0; }
        else if (dx < 0) { body.x = tx + T; body.vx = 0; }
        if (dy > 0) { body.y = ty - P.PH; body.vy = 0; body.onGround = true; }
        else if (dy < 0) { body.y = ty + T; body.vy = 0; }
      }
    }
  }

  // ---- 47-tile autotiler (verified, positional; same map for all biomes)
  // Coordinates (col,row) within each *_Terrain_47Tiles.png (12x4 grid).
  UB.TC = {
    TL: [0, 0], TOP: [3, 0], TR: [7, 0],
    LEFT: [2, 1], FILL: [3, 1], RIGHT: [0, 1],
    BL: [6, 1], BOT: [3, 1], BR: [5, 1],
  };
  // Interchangeable variants (same edge config) for the two most repetition-prone
  // tiles — verified visually across all biomes to avoid sprout/notch glitches.
  UB.TC_TOP = [[3, 0], [2, 0], [4, 0], [5, 0], [6, 0]];   // plain grass/snow/stone tops
  UB.TC_FILL = [[3, 1], [3, 2]];                          // plain dirt/stone interior
  const vhash = (c, r, n) => (((c * 73856093) ^ (r * 19349663)) >>> 0) % n;

  // Choose a tile for a solid cell from its 4-neighbourhood (seeded per-cell
  // variant pick for TOP/FILL breaks up the "repeated texture" look).
  UB.autotile = function (grid, col, row) {
    const N = solidAt(grid, col, row - 1);
    const S = solidAt(grid, col, row + 1);
    const E = solidAt(grid, col + 1, row);
    const W = solidAt(grid, col - 1, row);
    const TC = UB.TC;
    if (!N && !W) return TC.TL;
    if (!N && !E) return TC.TR;
    if (!N) return UB.TC_TOP[vhash(col, row, UB.TC_TOP.length)];
    if (!W) return TC.LEFT;
    if (!E) return TC.RIGHT;
    if (!S && !W) return TC.BL;
    if (!S && !E) return TC.BR;
    if (!S) return TC.BOT;
    return UB.TC_FILL[vhash(col, row, UB.TC_FILL.length)];
  };

  // ---- biome registry ----------------------------------------------
  // Each level lazy-loads only ONE biome's small asset set; results are
  // cached so revisiting a biome is instant.
  UB.BIOMES = {
    GrassLand:  { dir: 'GrassLand',  terrain: 'GrassLand/Terrain/Grassland_Terrain_47Tiles.png',
                  sky: ['#2f9fff', '#86d4ff'], bg1: 'GrassLand/Background/GrassLand_Background_4.png',
                  bg2: 'GrassLand/Background/GrassLand_Background_2.png', tint: '#0a3a5a', clouds: true },
    Cave:       { dir: 'Cave',       terrain: 'Cave/Terrain/Cave_Terrain_47Tiles.png',
                  sky: ['#0b1228', '#05070f'], bg1: 'Cave/Background/Cave_Background_2.png',
                  bg2: 'Cave/Background/Cave_Background_1.png', tint: '#10182e' },
    Desert:     { dir: 'Desert',     terrain: 'Desert/Terrain/Desert_Terrain_47Tiles.png',
                  sky: ['#f6c98a', '#e08a52'], bg1: 'Desert/Background/Desert_Background_3.png',
                  bg2: 'Desert/Background/Desert_Background_2.png', tint: '#7a4a2a', clouds: true },
    Dungeon:    { dir: 'Dungeon',    terrain: 'Dungeon/Terrain/Dungeon_Terrain_47Tiles.png',
                  sky: ['#0c0c16', '#05060c'], bg1: 'Dungeon/Background/Dungeon_Background_2.png',
                  bg2: 'Dungeon/Background/Dungeon_Background_1.png', tint: '#161020' },
    Factory:    { dir: 'Factory',    terrain: 'Factory/Terrain/Factory_Terrain_47Tiles.png',
                  sky: ['#2a2433', '#15121c'], bg1: 'Factory/Background/Factory_Background_3.png',
                  bg2: 'Factory/Background/Factory_Background_2.png', tint: '#241c30' },
    SnowLand:   { dir: 'SnowLand',   terrain: 'SnowLand/Terrain/SnowLand_Terrain_47Tiles.png',
                  sky: ['#9fc8e8', '#dcebf6'], bg1: 'SnowLand/Background/SnowLand_Background_4.png',
                  bg2: 'SnowLand/Background/SnowLand_Background_2.png', tint: '#3a5a72', clouds: true },
    Stronghold: { dir: 'Stronghold', terrain: 'Stronghold/Terrain/Stronghold_Terrain_47Tiles.png',
                  sky: ['#1c2750', '#0a1024'], bg1: 'Stronghold/Background/Stronghold_Background_2.png',
                  bg2: 'Stronghold/Background/Stronghold_Background_1.png', tint: '#1a2244' },
  };
  UB.BIOME_NAMES = Object.keys(UB.BIOMES);

  const _imgCache = {};
  function loadImgSrc(src) {                 // cache + load by full path under assets/
    if (_imgCache[src]) return _imgCache[src];
    const img = new Image();
    const p = new Promise((res) => {
      img.onload = () => res(img);
      img.onerror = () => { console.warn('missing asset', src); res(img); };
    });
    img.src = src;
    img._promise = p;
    _imgCache[src] = img;
    return img;
  }
  function loadImg(rel) { return loadImgSrc(UB.ASSET_ROOT + rel); }
  // Load (and cache) one biome's assets. Returns {terrain,bg1,bg2,def}.
  // Decorative, NON-colliding props scattered on surfaces (pure visuals — they
  // never touch the collision grid, so they can't affect the solver/guarantees).
  UB.BIOME_PROPS = {
    GrassLand: ['GrassLand_Bush', 'GrassLand_ChoppedTree', 'GrassLand_Flower_1', 'GrassLand_Flower_2',
      'GrassLand_Flower_3', 'GrassLand_GrassUp', 'GrassLand_TallGrass_1', 'GrassLand_TallGrass_2',
      'GrassLand_Stone_1', 'GrassLand_Stone_2', 'GrassLand_Stone_3', 'GrassLand_Tree', 'GrassLand_LoneTrunk'],
    Cave: ['Cave_ExplorerBones', 'Cave_BrokenPickaxe', 'Cave_StoneMound_Small', 'Cave_StoneMound_Left', 'Cave_StoneMound_Right'],
    Desert: ['Desert_AnimalBones', 'Desert_AnimalSkull', 'Desert_Cactus_1', 'Desert_Cactus_2', 'Desert_Cactus_3',
      'Desert_DryBush_1', 'Desert_DryBush_2', 'Desert_DryBush_3', 'Desert_DryBush_4', 'Desert_Rock_1',
      'Desert_Rock_2', 'Desert_Rock_4', 'Desert_Rock_5', 'Desert_Tree'],
    Dungeon: ['Dungeon_Bone', 'Dungeon_BrokenCoffin1', 'Dungeon_BrokenCoffin2', 'Dungeon_Coffin1', 'Dungeon_Coffin2',
      'Dungeon_Debris1', 'Dungeon_Debris2', 'Dungeon_Debris3', 'Dungeon_Jar1', 'Dungeon_Jar2',
      'Dungeon_MiniJar1', 'Dungeon_MiniJar2', 'Dungeon_Skull', 'Dungeon_RibCage', 'Dungeon_StoneBase'],
    Factory: [],
    SnowLand: ['SnowLand_Bush_1', 'SnowLand_Bush_2', 'SnowLand_Bush_3', 'SnowLand_Flower', 'SnowLand_SnowPile_1',
      'SnowLand_SnowPile_2', 'SnowLand_SnowPile_3', 'SnowLand_Snowman_1', 'SnowLand_Snowman_2',
      'SnowLand_Stone_1', 'SnowLand_Stone_2', 'SnowLand_Tree', 'SnowLand_Trunk'],
    Stronghold: ['Stronghold_Armor', 'Stronghold_Barrel', 'Stronghold_Chair', 'Stronghold_Chest', 'Stronghold_Cross',
      'Stronghold_FurniturePiece1', 'Stronghold_FurniturePiece2', 'Stronghold_FurniturePiece3', 'Stronghold_Shield1',
      'Stronghold_Shield2', 'Stronghold_SignFlag', 'Stronghold_Sword1', 'Stronghold_Table_Left',
      'Stronghold_Table_Mid', 'Stronghold_Table_Right', 'Stronghold_WaterJar'],
  };

  UB.loadBiome = async function (name) {
    const def = UB.BIOMES[name];
    const terrain = loadImg(def.terrain);
    const bg1 = loadImg(def.bg1);
    const bg2 = loadImg(def.bg2);
    const props = (UB.BIOME_PROPS[name] || []).map((n) => loadImg(def.dir + '/Props/' + n + '.png'));
    await Promise.all([terrain._promise, bg1._promise, bg2._promise, ...props.map((p) => p._promise)]);
    return { terrain, bg1, bg2, props, def, name };
  };

  // ---- playable characters (Pixel Adventure pack) -------------------
  // 32x32 frames, feet at the bottom of the frame. All four characters share
  // the same animation layout, so swapping is just a different folder.
  UB.ADVENTURE_ROOT = 'assets/Adventure/';
  UB.CHAR_FRAME = 32;
  UB.CHARACTERS = {
    'Ninja Frog':  'Main Characters/Ninja Frog/',
    'Mask Dude':   'Main Characters/Mask Dude/',
    'Pink Man':    'Main Characters/Pink Man/',
    'Virtual Guy': 'Main Characters/Virtual Guy/',
  };
  // animation file + frame count (32px wide frames)
  const CHAR_ANIMS = {
    idle: ['Idle (32x32).png', 11],
    run:  ['Run (32x32).png', 12],
    jump: ['Jump (32x32).png', 1],
    fall: ['Fall (32x32).png', 1],
    doubleJump: ['Double Jump (32x32).png', 6],
    hit:  ['Hit (32x32).png', 7],
  };
  // ---- collectibles (fruits = animated; gem = static, code-bobbed) --
  UB.FRUIT_NAMES = ['Apple', 'Bananas', 'Cherries', 'Kiwi', 'Melon', 'Orange', 'Pineapple', 'Strawberry'];
  UB.loadItems = async function () {
    const fruits = {};
    const proms = [];
    for (const n of UB.FRUIT_NAMES) {
      const img = loadImgSrc(UB.ADVENTURE_ROOT + 'Items/Fruits/' + n + '.png');
      fruits[n] = { img, frames: 17 };
      proms.push(img._promise);
    }
    const collected = loadImgSrc(UB.ADVENTURE_ROOT + 'Items/Fruits/Collected.png');
    const gem = loadImgSrc(UB.ASSET_ROOT + 'Cave/Props/Cave_JewelFloor_Big.png');
    proms.push(collected._promise, gem._promise);
    await Promise.all(proms);
    return { fruits, collected: { img: collected, frames: 6 }, gem: { img: gem } };
  };

  // ---- enemies (Pixel Adventure ground patrollers) ------------------
  // fw/fh = sprite frame; w/h = collision box (feet at frame bottom).
  // facesRight = which way the raw sprite art points (so we flip correctly).
  UB.ENEMIES = {
    Mushroom: { dir: 'Enemies/Mushroom/', fw: 32, fh: 32, w: 16, h: 14, speed: 0.45, facesRight: true,
      anims: { idle: ['Idle (32x32).png', 14], run: ['Run (32x32).png', 16], hit: ['Hit.png', 5] } },
    Chicken: { dir: 'Enemies/Chicken/', fw: 32, fh: 34, w: 16, h: 16, speed: 0.6, facesRight: false,
      anims: { idle: ['Idle (32x34).png', 13], run: ['Run (32x34).png', 14], hit: ['Hit (32x34).png', 5] } },
    AngryPig: { dir: 'Enemies/AngryPig/', fw: 36, fh: 30, w: 20, h: 15, speed: 0.5, facesRight: false,
      anims: { idle: ['Idle (36x30).png', 9], run: ['Walk (36x30).png', 16], hit: ['Hit 1 (36x30).png', 5] } },
    Slime: { dir: 'Enemies/Slime/', fw: 44, fh: 30, w: 18, h: 13, speed: 0.35, facesRight: true,
      anims: { idle: ['Idle-Run (44x30).png', 10], run: ['Idle-Run (44x30).png', 10], hit: ['Hit (44x30).png', 5] } },
    Snail: { dir: 'Enemies/Snail/', fw: 38, fh: 24, w: 18, h: 12, speed: 0.3, facesRight: false,
      anims: { idle: ['Idle (38x24).png', 15], run: ['Walk (38x24).png', 10], hit: ['Hit (38x24).png', 5] } },
    Radish: { dir: 'Enemies/Radish/', fw: 30, fh: 38, w: 16, h: 20, speed: 0.5, facesRight: true,
      anims: { idle: ['Idle 1 (30x38).png', 6], run: ['Run (30x38).png', 12], hit: ['Hit (30x38).png', 5] } },
    Bunny: { dir: 'Enemies/Bunny/', fw: 34, fh: 44, w: 18, h: 22, speed: 0.65, facesRight: false,
      anims: { idle: ['Idle (34x44).png', 8], run: ['Run (34x44).png', 12], hit: ['Hit (34x44).png', 5] } },
  };
  UB.ENEMY_NAMES = Object.keys(UB.ENEMIES);
  function loadEnemyDef(def) {
    const anims = {}; const proms = [];
    for (const key in def.anims) {
      const [file, frames] = def.anims[key];
      const img = loadImgSrc(UB.ADVENTURE_ROOT + def.dir + file);
      anims[key] = { img, frames }; proms.push(img._promise);
    }
    return { anims, proms };
  }
  UB.loadEnemy = async function (name) {
    const def = UB.ENEMIES[name];
    const { anims, proms } = loadEnemyDef(def);
    await Promise.all(proms);
    return { name, def, anims };
  };
  // Load every enemy type -> { name: {def, anims} }
  UB.loadEnemies = async function () {
    const out = {}; const all = [];
    for (const name of UB.ENEMY_NAMES) {
      const def = UB.ENEMIES[name];
      const { anims, proms } = loadEnemyDef(def);
      out[name] = { name, def, anims }; all.push(...proms);
    }
    await Promise.all(all);
    return out;
  };

  // ---- effects: spawn/despawn bursts (shared across characters) -----
  UB.loadEffects = async function () {
    const appear = loadImgSrc(UB.ADVENTURE_ROOT + 'Main Characters/Appearing (96x96).png');
    const disappear = loadImgSrc(UB.ADVENTURE_ROOT + 'Main Characters/Desappearing (96x96).png');
    await Promise.all([appear._promise, disappear._promise]);
    return { appear: { img: appear, frames: 7 }, disappear: { img: disappear, frames: 7 }, fw: 96, fh: 96 };
  };

  // ---- clouds (shared puffs; drawn only in light-sky biomes) --------
  UB.loadClouds = async function () {
    const files = ['GrassLand_Cloud_1.png', 'GrassLand_Cloud_2.png', 'GrassLand_Cloud_3.png'];
    const imgs = files.map((f) => loadImgSrc(UB.ASSET_ROOT + 'GrassLand/Background/' + f));
    await Promise.all(imgs.map((i) => i._promise));
    return imgs;
  };

  // ---- traps: trampoline (bounce) + spikes (deadly) -----------------
  UB.loadTraps = async function () {
    const tramIdle = loadImgSrc(UB.ADVENTURE_ROOT + 'Traps/Trampoline/Idle.png');
    const tramJump = loadImgSrc(UB.ADVENTURE_ROOT + 'Traps/Trampoline/Jump (28x28).png');
    const spikes = loadImgSrc(UB.ADVENTURE_ROOT + 'Traps/Spikes/Idle.png');
    await Promise.all([tramIdle._promise, tramJump._promise, spikes._promise]);
    return {
      trampoline: { idle: tramIdle, jump: { img: tramJump, frames: 8 }, fw: 28, fh: 28 },
      spikes: { img: spikes },
    };
  };

  UB.loadCharacter = async function (name) {
    const dir = UB.CHARACTERS[name] || UB.CHARACTERS['Ninja Frog'];
    const anims = {};
    const proms = [];
    for (const key in CHAR_ANIMS) {
      const [file, frames] = CHAR_ANIMS[key];
      const img = loadImgSrc(UB.ADVENTURE_ROOT + dir + file);
      anims[key] = { img, frames };
      proms.push(img._promise);
    }
    await Promise.all(proms);
    return { name, anims, fw: UB.CHAR_FRAME, fh: UB.CHAR_FRAME };
  };

})(window.UB);
