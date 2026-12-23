# AGENTS.md

Static browser tool that cuts an STL on an axis plane, caps both faces and adds peg, snap or dowel connectors. Plain JavaScript, no build step, no dependencies besides the vendored earcut.

## Commands

- Tests: `npm test` (node:test, loads the `src/` scripts through `vm`)
- Syntax check: `for f in src/*.js; do node --check "$f"; done`
- Run: `python3 -m http.server <port>` in the repo root
- Layout and details: [BUILDING.md](BUILDING.md)

## Conventions

- Branches: work on `development`; `main` only gets tested releases.
- `src/split.js` is pure geometry with no DOM access. Keep it that way so the tests run in Node.
- Everything stays in the browser. No uploads, analytics or external requests.
- Light, dark and system themes, defaulting to the system, with the choice remembered.
- Keep README.md short. User how-to goes in `docs/guide.md`, developer detail in BUILDING.md.

## Design decisions

- Z is up. The "pos" part is the side with the larger axis coordinate.
- Pegs go on the "neg" (bottom) part by default. Print orientation puts peg parts cut face up and everything else cut face down.
- Placement works per island (each separate piece of the cut). A connector is skipped if there's no room for the socket depth plus a 0.8 mm floor.
- A loop inside another is a hole only if it winds the opposite way. The same way round means an overlapping body, which gets its own cap.
- Each body (shell) in an STL is oriented and outlined on its own, so touching and inside-out bodies work. Bodies are told apart by file order first, then by angle round a shared edge. If angles were needed, `faceOutwards` also tries ray casting, for inside-out bodies touching normal ones in a file with shuffled triangles.
- Every exported part must be watertight. The tests check this with a welded edge check; don't weaken it.

## Traps

- Earcut drops points on straight lines, which cracks the cut face of anything with aligned holes. Always go through `Split.triangulate`, which puts them back.
- OpenSCAD isn't part of the test setup. If you change the `.scad` export, render both parts of each connector type by hand (the `openscad/openscad` Docker image works) and compare their volumes with `Split.volume`.
- Load the `src/` scripts with `vm.runInThisContext`, not a separate `vm` context, which makes `Math` calls many times slower and timings meaningless.
- UI testing needs a browser with WebGL2. Headless Chromium works with SwiftShader.
