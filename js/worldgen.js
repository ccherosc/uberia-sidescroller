/* =====================================================================
   worldgen.js — procedural level generation + headless solvability proof.

   generateLevel(seed, depth, biomeName) returns a level that is GUARANTEED
   beatable: it is built so consecutive platforms sit within jump reach
   (correct-by-construction), and then a physics-accurate solver re-proves a
   start->finish path using the exact same stepBody() the player uses. If a
   candidate ever fails (rare collision edge cases), we regenerate. So the
   "final playtest" of rule #2 is an instant, invisible reachability proof.
   ===================================================================== */
'use strict';
(function (UB) {

  const T = UB.TILE;

  function makeGrid(cols, rows) {
    return { cols, rows, cells: new Uint8Array(cols * rows), deadly: new Uint8Array(cols * rows), hasDeadly: false };
  }
  const set = (g, c, r, v) => { if (c >= 0 && c < g.cols && r >= 0 && r < g.rows) g.cells[r * g.cols + c] = v; };
  const get = (g, c, r) => (c >= 0 && c < g.cols && r >= 0 && r < g.rows ? g.cells[r * g.cols + c] : 0);
  function fillCol(g, c, rTop, rBot) { for (let r = rTop; r <= rBot; r++) set(g, c, r, 1); }
  const isDeadly = (g, c, r) => g.hasDeadly && c >= 0 && c < g.cols && r >= 0 && r < g.rows && g.deadly[r * g.cols + c] === 1;
  function setDeadly(g, c, r, v) { if (c >= 0 && c < g.cols && r >= 0 && r < g.rows) { g.deadly[r * g.cols + c] = v; if (v) g.hasDeadly = true; } }
  UB.isDeadly = isDeadly;

  // stand cell = in-bounds, non-deadly empty cell with solid directly beneath.
  // NB: must check column bounds — UB.solidAt() reports out-of-bounds columns
  // as solid (walls), which would otherwise make off-grid cells look standable.
  function isStand(g, c, r) {
    return c >= 0 && c < g.cols && r >= 0 && r < g.rows &&
           get(g, c, r) === 0 && !isDeadly(g, c, r) && UB.solidAt(g, c, r + 1);
  }
  UB.isStand = isStand;

  // Does an AABB (px) overlap any deadly cell? Used by the solver to reject
  // trajectories that pass through a hazard (so a SAFE route is guaranteed).
  function aabbDeadly(g, x, y, w, h) {
    if (!g.hasDeadly) return false;
    const l = Math.floor(x / T), r = Math.floor((x + w - 1) / T);
    const t = Math.floor(y / T), b = Math.floor((y + h - 1) / T);
    for (let row = t; row <= b; row++) for (let col = l; col <= r; col++) if (isDeadly(g, col, row)) return true;
    return false;
  }

  // ---- reachability table used by the generator (kept conservative) ----
  // deltaUp = how many tiles HIGHER the next surface is (negative = lower).
  // Tuned to sit at/under the solver's proven reach (recalibrated after the
  // stable-grounding fix) so candidates almost always pass on the first attempt.
  function maxGapForDelta(deltaUp) {
    if (deltaUp < 0) return 3;    // descending
    if (deltaUp === 0) return 2;  // flat
    if (deltaUp === 1) return 2;
    if (deltaUp === 2) return 1;
    return -1;                    // >2 up: disallow
  }

  // ---- the generator ------------------------------------------------
  // opts.vertical -> a taller "hybrid" level: you progress right AND climb
  // up/down via platforms. Defaults to the original flat side-scroller.
  UB.generateLevel = function (seed, depth, biomeName, opts) {
    opts = opts || {};
    const cfg = opts.vertical
      ? { rows: 22, minSr: 4, vertical: true }     // tall: ~15 tiles of climb range
      : { rows: UB.ROWS, minSr: (UB.ROWS - 3) - 4, vertical: false };
    const attempts = 24;
    for (let a = 0; a < attempts; a++) {
      const rng = UB.makeRNG((seed + a * 1013904223) >>> 0);
      const lvl = buildCandidate(rng, depth, biomeName, cfg);
      if (UB.isSolvable(lvl.grid, lvl.startCell, lvl.finishCell)) {
        lvl.attempts = a + 1;
        return lvl;
      }
    }
    // Fallback: a dead-simple flat run (always solvable) so we never hard-fail.
    return buildFlat(depth, biomeName);
  };

  function buildCandidate(rng, depth, biomeName, cfg) {
    const rows = cfg.rows;
    const cols = Math.min(90 + depth * 12, 240);
    const grid = makeGrid(cols, rows);
    const groundRow = rows - 3;          // stand row of the base ground
    const minSr = cfg.minSr;             // highest (smallest) allowed surface row

    // --- starting platform ---
    let sr = groundRow;                  // current surface (stand) row
    for (let c = 1; c <= 6; c++) fillCol(grid, c, sr + 1, rows - 1);
    const startCell = { c: 3, r: sr };
    let x = 7;

    // surface[c] = stand row of the ground at column c (rows = pit / no ground)
    const surface = new Int16Array(cols).fill(rows);
    for (let c = 1; c <= 6; c++) surface[c] = sr;

    // --- chain of platforms across gaps ---
    let lastSr = sr;
    while (x < cols - 12) {
      // choose next surface height (smaller row = higher)
      // bias toward climbing on tall levels so they actually use the height
      let delta = rng.pick(cfg.vertical ? [-2, -2, -1, 0, 0, 1, 2] : [-2, -1, 0, 0, 0, 1, 2]);
      let newSr = lastSr + delta;
      newSr = Math.max(minSr, Math.min(groundRow, newSr));
      const deltaUp = lastSr - newSr;                  // >0 means rising
      let maxGap = maxGapForDelta(deltaUp);
      if (maxGap < 1) { newSr = lastSr; maxGap = maxGapForDelta(0); } // >2 up: stay level

      const gapLo = Math.min(2, maxGap);               // (maxGap may be 1 for a +2 climb)
      const gap = rng.int(gapLo, maxGap);
      const w = rng.int(4, 8);
      const c0 = x + gap;
      if (c0 + w >= cols - 2) break;
      for (let c = c0; c < c0 + w; c++) { fillCol(grid, c, newSr + 1, rows - 1); surface[c] = newSr; }

      lastSr = newSr;
      x = c0 + w;
    }

    // --- finishing platform ---
    for (let c = x; c < cols - 1; c++) { fillCol(grid, c, lastSr + 1, rows - 1); surface[c] = lastSr; }
    const finishCell = { c: Math.min(cols - 3, x + 1), r: lastSr };

    // --- floating platforms at reachable, non-crowding heights ---
    // Placed in segment interiors (never blocking the required pit jumps), then
    // any that turn out unreachable are culled down to a <=10% budget.
    const ledges = addFloatingPlatforms(grid, surface, rng, cols, rows, groundRow);
    cullUnreachableLedges(grid, startCell, ledges, 0.10);

    // --- hazards (spikes/fire): deadly cells the solver must route around ---
    const hazards = placeHazards(grid, surface, rng, cols, rows, depth, startCell, finishCell);

    return {
      grid, biomeName, depth,
      startCell, finishCell,
      cols, rows, groundRow,
      ledges,                 // surviving floating ledges (for spawns/inspection)
      hazards,                // spikes/fire (with deadly cells already marked)
    };
  }

  // Place spikes (1-tall) and fire (2-tall) on flat ground, mark their cells
  // deadly, then remove any hazard that breaks the start->finish route — so a
  // SAFE path is always guaranteed (the solver is hazard-aware).
  function placeHazards(grid, surface, rng, cols, rows, depth, startCell, finishCell) {
    if (depth < 2) return [];                           // ease players in
    const count = Math.min(1 + Math.floor(depth / 3), 5);   // fewer, more spread out
    // a clean, 5-wide flat strip centred on c (room to hop over the spike)
    const flatHere = (c, r) => {
      for (let k = c - 2; k <= c + 2; k++) {
        if (surface[k] !== r || get(grid, k, r) === 1) return false;
        if (!UB.solidAt(grid, k, r + 1)) return false;
      }
      return true;
    };

    const cands = [];
    let lastC = -99, tries = 0;
    while (cands.length < count && tries++ < cols * 2) {
      const c = rng.int(8, cols - 9);
      if (Math.abs(c - lastC) < 8) continue;            // spacing: keep landing zones, less crowding
      const r = surface[c];
      if (r >= rows || !flatHere(c, r)) continue;
      if (Math.abs(c - startCell.c) < 5 || Math.abs(c - finishCell.c) < 5) continue;
      cands.push({ type: 'spikes', c, r, cells: [[c, r]] });
      lastC = c;
    }
    // mark deadly, verify once; on the rare failure, remove offenders (bounded)
    for (const h of cands) for (const [hc, hr] of h.cells) setDeadly(grid, hc, hr, 1);
    if (cands.length && !UB.isSolvable(grid, startCell, finishCell)) {
      let checks = 0;
      for (let i = cands.length - 1; i >= 0; i--) {
        // after a few checks, just clear the rest (keeps worst-case fast)
        if (checks++ < 5 && UB.isSolvable(grid, startCell, finishCell)) break;
        for (const [hc, hr] of cands[i].cells) setDeadly(grid, hc, hr, 0);
        cands[i].removed = true;
      }
    }
    return cands.filter((h) => !h.removed);
  }

  // Place floating ledges in the INTERIOR of ground segments (the walk zones,
  // never the pit-edge jump zones). Density is capped so the screen never gets
  // crowded; heights are kept within jump reach so most ledges are reachable.
  // Returns the list of ledges for the reachability cull pass.
  function addFloatingPlatforms(grid, surface, rng, cols, rows, groundRow) {
    const hasGround = (c) => c >= 0 && c < cols && surface[c] < rows;
    const ledges = [];
    const maxLedges = Math.max(3, Math.floor(cols / 9));  // a few more sky platforms
    // place a w-wide ledge with its stand row at ps, if the space is clear
    const tryPlace = (fx, w, ps) => {
      if (fx < 6 || fx + w > cols - 7 || ps < 2) return false;
      for (let cc = fx; cc < fx + w; cc++)
        for (let r = ps - 1; r <= ps + 1; r++)
          if (get(grid, cc, r) === 1) return false;
      const solid = [], stand = [];
      for (let cc = fx; cc < fx + w; cc++) { set(grid, cc, ps + 1, 1); solid.push([cc, ps + 1]); stand.push([cc, ps]); }
      ledges.push({ stand, solid });
      return true;
    };

    let lastX = -99, c = 1;
    while (c < cols && ledges.length < maxLedges) {
      if (!hasGround(c)) { c++; continue; }
      let start = c;
      while (c < cols && hasGround(c)) c++;
      let end = c - 1;
      if (start < 6) start = 6;
      if (end > cols - 8) end = cols - 8;
      const interiorLo = start + 1, interiorHi = end - 1;
      if (interiorHi - interiorLo + 1 < 2) continue;
      if (!rng.chance(0.8)) continue;

      let base = rows;
      for (let k = interiorLo; k <= interiorHi; k++) base = Math.min(base, surface[k]);

      const w = Math.min(rng.int(2, 3), interiorHi - interiorLo + 1);
      const fx = rng.int(interiorLo, interiorHi - w + 1);
      if (fx - lastX < 7) continue;
      const ps = Math.max(3, base - rng.int(1, 2));    // lower tier (single-jump reach)
      if (!tryPlace(fx, w, ps)) continue;
      lastX = fx + w;

      // higher tier — sky platforms reachable via the double jump (or by hopping
      // off the lower ledge). More of these "open up" the vertical space. The
      // cull keeps only the ones that really are reachable.
      if (rng.chance(0.7) && ledges.length < maxLedges) {
        const hw = Math.min(rng.int(2, 3), 3);
        const hfx = fx + rng.pick([-3, -2, 2, 3]);
        const hps = Math.max(2, ps - rng.int(2, 3));   // +3..+5 above ground
        tryPlace(hfx, hw, hps);
      }
    }
    return ledges;
  }

  // Remove floating ledges that aren't reachable from the start, keeping at most
  // budgetFrac (e.g. 10%) unreachable. Removing unreachable cells never breaks a
  // reachable one (it was never used as a stepping stone).
  function cullUnreachableLedges(grid, startCell, ledges, budgetFrac) {
    if (!ledges.length) return;
    const reach = UB.reachableFrom(grid, startCell);          // single-jump (fast)
    const cellsR1 = [...reach].map((k) => { const [c, r] = k.split(',').map(Number); return { c, r }; });
    // reachable = on the single-jump map, OR reachable via one double jump from it
    const isReachable = (L) =>
      L.stand.some(([c, r]) => reach.has(c + ',' + r)) || doubleJumpReaches(grid, cellsR1, L.stand);
    const unreachable = ledges.filter((L) => !isReachable(L));
    const budget = Math.floor(budgetFrac * ledges.length);
    if (unreachable.length <= budget) return;
    // remove the highest (most aspirational / unfair-looking) ones first
    unreachable.sort((a, b) => a.stand[0][1] - b.stand[0][1]);
    const remove = new Set(unreachable.slice(0, unreachable.length - budget));
    for (const L of remove) {
      for (const [c, r] of L.solid) set(grid, c, r, 0);
      ledges.splice(ledges.indexOf(L), 1);   // keep `ledges` = survivors
    }
  }

  function buildFlat(depth, biomeName) {
    const rows = UB.ROWS, cols = 100;
    const grid = makeGrid(cols, rows);
    const sr = rows - 3;
    for (let c = 1; c < cols - 1; c++) fillCol(grid, c, sr + 1, rows - 1);
    return {
      grid, biomeName, depth, cols, rows, groundRow: sr,
      startCell: { c: 3, r: sr }, finishCell: { c: cols - 4, r: sr }, attempts: 0, fallback: true,
    };
  }

  // ---- headless solver: physics-accurate reachability BFS -----------
  const MAXF = 150;

  // Simulate one input plan from a stand cell; return the stand cell landed on, or null.
  // vx0 lets us model a running start (the player can build speed on the platform
  // before jumping); this keeps the solver's reach in line with real play.
  function simulate(grid, sc, sr, dir, jump, hold, vx0, djFrame) {
    const P = UB.PHYS;
    const body = {
      x: sc * T + (T - P.PW) / 2,
      y: sr * T + (T - P.PH),
      vx: vx0 || 0, vy: 0, onGround: true,
    };
    for (let f = 0; f < MAXF; f++) {
      // optional mid-air second jump (models the player's double jump)
      if (djFrame != null && f === djFrame && !body.onGround) body.vy = P.JUMP_VEL;
      const din = f < hold ? dir : 0;
      const jin = jump && f === 0;
      UB.stepBody(grid, body, din, jin);
      if (body.x < -T || body.x > grid.cols * T + T || body.y > grid.rows * T + 4 * T) return null;
      if (aabbDeadly(grid, body.x, body.y, P.PW, P.PH)) return null;   // died on a hazard
      if (f > 0 && body.onGround) {
        const c = Math.floor((body.x + P.PW / 2) / T);
        const r = Math.floor((body.y + P.PH - 1) / T);
        if (isStand(grid, c, r)) return { c, r };
        return null;
      }
    }
    return null;
  }

  // All stand cells reachable from (c,r) in a single move (walk / jump / fall).
  function neighbors(grid, c, r, out) {
    out.length = 0;
    // flat walk
    for (const d of [-1, 1]) if (isStand(grid, c + d, r)) out.push(c + d + ',' + r);
    // jumps of varying commitment + walk-off falls.
    // [dir, jump, holdFrames, vx0]  — vx0 = R*dir gives a running-start takeoff.
    const R = UB.PHYS.MAX_RUN;
    const plans = [
      [0, true, 8, 0], [0, true, 18, 0],                 // hops straight up
      [-1, true, 12, 0], [-1, true, MAXF, 0],            // standing jumps
      [1, true, 12, 0], [1, true, MAXF, 0],
      [-1, true, MAXF, -R], [1, true, MAXF, R],          // running jumps (full reach)
      [-1, true, 14, -R], [1, true, 14, R],              // running jumps, early release
      [-1, false, MAXF, -R], [1, false, MAXF, R],        // run off the edge & fall
    ];
    for (const [dir, jump, hold, vx0] of plans) {
      const land = simulate(grid, c, r, dir, jump, hold, vx0);
      if (land) out.push(land.c + ',' + land.r);
    }
    return out;
  }

  // Can a double jump from any single-jump-reachable cell land on `targets`?
  // Targeted (cheap): only checks nearby reachable takeoff cells.
  function doubleJumpReaches(grid, cellsR1, targets) {
    const R = UB.PHYS.MAX_RUN;
    const [tc, tr] = targets[Math.floor(targets.length / 2)];
    let tries = 0;
    for (const cell of cellsR1) {
      if (Math.abs(cell.c - tc) > 9 || cell.r < tr || cell.r - tr > 6) continue;
      const dir = tc === cell.c ? (cell.dir || 1) : (tc > cell.c ? 1 : -1);
      for (const dj of [12, 16, 20]) {
        const land = simulate(grid, cell.c, cell.r, dir, true, MAXF, dir * R, dj);
        if (land && targets.some(([sc, sr]) => sc === land.c && sr === land.r)) return true;
      }
      if (++tries > 18) break;
    }
    return false;
  }
  UB.doubleJumpReaches = doubleJumpReaches;

  // Set of all stand-cell keys ("c,r") reachable from startCell via real physics.
  UB.reachableFrom = function (grid, startCell) {
    const seen = new Set([startCell.c + ',' + startCell.r]);
    if (!isStand(grid, startCell.c, startCell.r)) return seen;
    const queue = [startCell];
    const buf = [];
    while (queue.length) {
      const { c, r } = queue.shift();
      neighbors(grid, c, r, buf);
      for (const key of buf) {
        if (seen.has(key)) continue;
        seen.add(key);
        const [nc, nr] = key.split(',').map(Number);
        queue.push({ c: nc, r: nr });
      }
    }
    return seen;
  };

  UB.isSolvable = function (grid, startCell, finishCell) {
    if (!isStand(grid, startCell.c, startCell.r)) return false;
    if (!isStand(grid, finishCell.c, finishCell.r)) return false;
    const seen = UB.reachableFrom(grid, startCell);
    for (let dc = -2; dc <= 2; dc++) {
      if (seen.has((finishCell.c + dc) + ',' + finishCell.r)) return true;
    }
    return false;
  };

})(window.UB);
