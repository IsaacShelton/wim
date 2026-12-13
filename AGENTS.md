# Notes for agents working on Wim

Wim is a Vim-like desktop code editor. Node.js runs the editor; a window (macOS through
`osascript`, or the Tauri app in `native/`) only draws it and forwards input. The README is the
user documentation, and `REQUIREMENTS.txt` is the feature list with numbered "Decided:" notes for
choices made along the way.

## Build and test

- `npm run build` — `tsc -p . && tsc -p src/ui`. The first compiles `src/**` **and `test/**`** into
  `dist/`; the second builds the browser client. Type errors in tests fail the build.
- `npm test` — builds, then runs `node --test`, which discovers `dist/test/*.test.js`.
- One test file: `npm run build && node --test dist/test/editor.test.js`.
- `npm start` / `node wim.js [file|dir]` — run it. `npm run native` builds the Tauri app.
- Node >= 20 (the checkout has been used with Node 23).
- **`dist/` can be stale.** There is an incremental build state file at
  `dist/tsconfig.src.tsbuildinfo`; if a test does not see a source change, run
  `rm -rf dist dist/tsconfig.src.tsbuildinfo && npm run build`.
- **Known pre-existing failure on master:** `,x and :q ask whether to save unsaved changes` in
  `test/ui.test.ts` (expects `ichangedtwo`, gets `changedtwo`). It is unrelated to new work; check
  the baseline before chasing it.

## Where things live

| Path | Purpose |
| --- | --- |
| `src/editor/` | The editor core: modes, motions, operators, ex commands, buffer. Pure (no window/UI) and unit tested. |
| `src/editor/editor.ts` | `Editor` class: key dispatch (`handleKey`/`handleKeys`), insert/replace handling (`insertKey` → `applyInsertKey`), undo, dot repeat, `Options` (`:set` toggles) and `defaultOptions()`. |
| `src/editor/buffer.ts` | `Buffer`: text as lines of code points. `lineString`, `lineLen`, `insertText`, `insertChar`, `replaceLine`, `deleteRange`, `pos`, `chars`, `isWhitespace`. |
| `src/editor/keys.ts` | `KeyInput`, `parseKeys('i<Esc>')`, `ch`, `plain`, `ctrl`, `alt`, `charOf`, `keyToString`. |
| `src/editor/ex.ts` | `:` commands, including `:set` option parsing. |
| `src/app.ts` | `WimApp`: wires config into the editor (around the `new Editor(...)` in the constructor), routes input, paints frames. |
| `src/config.ts` | `Config`, `DEFAULT_CONFIG`, `parseConfig`, `loadConfig`, `configPath()`. |
| `src/ui/client.ts`, `src/server.ts`, `src/protocol.ts` | The window's page, the WebSocket between Node and the page, and the messages (drawing commands/input). |
| `wim.config.json` | Wim's own settings file at the repo root (also loaded by tests). |

## Test patterns

- Tests import from `../src/...` (compiled to `dist/src`).
- Editor tests build an editor from text with `|` marking the cursor and drive keys:

  ```ts
  const ed = Editor.fromText('foo |bar', new MemoryClipboard());
  ed.handleKeys(parseKeys('ihello<Esc>'));
  assert.equal(ed.buffer.lineString(0), 'foo hello bar');
  ```

  `test/editor.test.ts` has reusable `editor()` / `state()` / `check(before, keys, after)` helpers.
- `test/ui.test.ts` has a harness that starts the server/page and asserts on drawing commands.
- `test/config.test.ts` checks the defaults, that bad settings warn and are ignored, and that the
  repo's own `wim.config.json` loads with **no warnings** (so keep it valid when adding settings).

## Settings conventions

- Settings live under sections in `Config`: `theme`, `claude`, `opencode`, `terminal`, `editor`.
- Add a field to `Config` and `DEFAULT_CONFIG`, then parse it in `parseConfig` with the existing
  `warn(key, expected)` convention (bad values are reported and left at the default; unknown keys
  are ignored).
- Config tests assert whole objects (`assert.deepEqual(c.editor, {...})`), so update them when the
  shape changes; object literals typed as `Config` also need the new field.
- Document settings in the README Settings table (and add a short example if it helps), and update
  `REQUIREMENTS.txt` with a numbered section when adding a feature.

## Editor behavior conventions

- Editor behavior belongs in `src/editor/` so it can be unit tested without the window; UI-only
  things (painting, mouse) live in `src/app.ts` / `src/ui/client.ts`.
- Config is copied onto the editor in the `WimApp` constructor (`this.editor.options.wrap =
  this.config.editor.wrap;`, `this.editor.registers.yankToClipboard = ...`).
- Insert/Replace keys: character keys reach the `default:` case of `applyInsertKey`, which calls
  `insertChar` (autopairs live in `src/editor/autopairs.ts`). Work that changes typed text usually
  hooks in there.
- Undo is snapshot based: insert sessions group changes until `<Esc>` (`undoPending` /
  `commitUndo`), so changes made while typing in one insert session undo together.
- Code style: 4-space indent, single quotes, semicolons, comments explain *why*. Keep new code in
  the same style as the surrounding file.

## Other notes

- `dist/`, `target/`, `native/target/`, `native/gen/` are build output and gitignored; don't commit
  them.
- The app runs from this checkout: `wim.js` starts the editor, and the native app runs that same
  `wim.js` (with `WIM_HOME`/`WIM_NODE` overrides) rather than bundling Node.
