# Uberia

A procedurally‑generated roguelike side‑scroller that builds a brand‑new, **guaranteed‑beatable** level every run. Pure HTML5 Canvas + vanilla JavaScript — no build step, no dependencies.

▶ **Play in your browser: https://ccherosc.github.io/uberia-sidescroller/**

## Features

- **A new world every run** — reach the glowing portal to descend to the next level.
- **7 biomes** (Grassland, Cave, Desert, Dungeon, Factory, Snowland, Stronghold) with 47‑tile autotiled terrain, parallax skies, drifting clouds, and scattered decorative props.
- **Always solvable** — a physics‑accurate solver verifies a start→finish path (and a safe route around hazards) *before* you ever see the level, so no run is ever impossible.
- **4 playable characters**, double jump, **7 enemy types** (stomp to defeat), trampolines, spikes, and animated fruit & gem collectibles.
- **Vertical "hybrid" levels** that climb several screens, with a smooth follow camera.
- **"Feet traveled"** distance counter — see how far you can get in a single run (your best is saved).
- **Responsive** — fills the screen on desktop and shows more of the stage on bigger displays; **on‑screen touch controls** on phones and tablets.

## Controls

| Action | Keyboard | Touch |
| --- | --- | --- |
| Move | ← → or A D | on‑screen ◄ ► (left) |
| Jump / double‑jump | Space / W / ↑ (tap again in mid‑air) | tap the right side / jump button |
| Respawn | R | — |

## Run locally

It's a static site, so any static file server works:

```sh
npx serve .
# or:  python -m http.server 8000
```

…then open the printed URL. (Opening `index.html` directly works in most browsers too.)

## Tech notes

- `js/core.js` — constants, seeded RNG, shared physics, the autotiler, biome/asset loaders, responsive view.
- `js/worldgen.js` — the level generator **and** the headless physics solver that proves every level beatable.
- `js/game.js` — input (keyboard + touch), player/enemies/traps, camera, rendering, and the menu/run loop.

## Credits & license

Game code: MIT (see `LICENSE`).

Art is **CC0** (public domain) from these wonderful creators — please go support them:

- **Multi Platformer Tileset** — Diego "Shackhal" del Solar · https://shackhal.itch.io/multi-platformer-tileset
- **Pixel Adventure** — Pixel Frog · https://pixelfrog-assets.itch.io/pixel-adventure-1
