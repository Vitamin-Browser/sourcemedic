# Reverse-Engineering & Source Map CLI Toolkit (`./tools/`)

Use these local CLI utilities instead of reading large minified/obfuscated files raw into context or writing VLQ encoding scripts from scratch:

1. **Deobfuscate & Format (`tools/deobfuscate.mjs`):**
   ```sh
   node tools/deobfuscate.mjs <shipped.js> --out work.js --out-map work.js.map
   ```
   - Runs `webcrack` (decodes string arrays, RC4 decoders, CFF switch dispatchers, self-defending wrappers) when obfuscation is present, and formats cleanly into readable multi-line `work.js`.
   - Always keep `<shipped.js>` 100% unmodified on disk.

2. **Inspect Bundle Without Overflowing Context (`tools/inspect-bundle.mjs`):**
   ```sh
   node tools/inspect-bundle.mjs work.js --html index.html
   node tools/inspect-bundle.mjs work.js --fn fnA,fnB
   node tools/inspect-bundle.mjs work.js --chunk 1/3 --max-chars 6000
   ```
   - Shows obfuscation hints, `index.html` DOM IDs / labels / buttons / forms / headings, and a compact function inventory (`params`, `locals`, `calls`, `props`, `strings`).
   - Query specific functions (`--fn`) or small chunks (`--chunk`) rather than `cat`-ing large files.

3. **Apply Scope-Safe Renames & Build Source Map v3 (`tools/emit-map.mjs`):**
   Create `renames.json`:
   ```json
   {
     "virtualPath": "src/recovered.js",
     "globalBindings": { "a": "formatPrice", "b": "renderTable" },
     "scopedRenames": {
       "a": { "restoredName": "formatPrice", "params": { "e": "cents" }, "locals": { "t": "dollars" } }
     },
     "properties": { "A": "rankDispatchLegs", "h": "rowHeight" }
   }
   ```
   Then run:
   ```sh
   node tools/emit-map.mjs --shipped <shipped.js> --work work.js --renames renames.json --out-map <shipped.js>.map
   ```
   *(You can also pass `--recovered my_edited.js` if you rewrite `work.js` directly.)*
   - Only put minified/mangled **internal** properties in `"properties"` (e.g. `o.A` webpack exports or 1-char object fields). NEVER rename DOM properties (`textContent`, `querySelector`, `value`), Array/Object builtins, or serialized/wire keys (`JSON.stringify`, `window.__export`).

4. **Verify Source Map & Runtime Load (`tools/verify-map.mjs`):**
   ```sh
   node tools/verify-map.mjs <shipped.js> <shipped.js>.map
   ```
   - Verifies v3 structure, strict Babel AST parseability, token alignment against shipped bytes (reporting any mismatches), and non-crashing load execution.
   - Fix any reported issues until `ok: true` before finishing!
