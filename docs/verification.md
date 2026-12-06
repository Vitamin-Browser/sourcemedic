# What SourceMedic verifies

SourceMedic uses inference to propose names. Its verification pipeline checks
the transformation and can reject a proposed output. A verified result can
retain names when the system has insufficient evidence to rename them.

## Before and after

This input ran through the standalone service's real transformation and
verification pipeline using a local deterministic inference fixture:

```js
const a=1;console.log(a)
```

The fixture proposed `value` for `a`. The resulting response contained:

```json
{
  "status": "verified",
  "complete": true,
  "code": "const value = 1;\nconsole.log(value);",
  "verification": {
    "static_rename_checks": "passed",
    "runtime_parity": "not_run"
  }
}
```

This example shows static verification. A model-backed example will accompany
the released Athelas checkpoint.

## Static and runtime checks

Static checks cover supported rename invariants, such as scoped bindings and
declared module surfaces. The compatibility field `formally_equivalent` reports
these scoped checks. General program equivalence and external reflection remain
outside that guarantee.

To request runtime verification for JavaScript, supply a harness or probes that
exercise the relevant behavior. For example, submit this payload to
`POST /v1/heal`:

```json
{
  "code": "function a(b){return b+1}module.exports=a",
  "verify_parity": true,
  "function_probes": [{"target": "module.exports", "args": [4]}]
}
```

For a named ESM export, use a target such as
`globalThis.__wd_esm_exports["add"]`. For a factory returning a function, provide
`resultArgs` to exercise the returned function. Runtime results cover the inputs
and observables exercised by the probes. Missing isolation, unsupported
execution or failed original execution cannot count as a runtime pass. HTML
runtime parity requires browser tests outside the service.

## Obfuscated input

When JavaScript looks obfuscated, the service deobfuscates it before renaming.
It resolves string decoders inside the isolation sandbox, and removes
self-defending and debug-protection code. The static rename checks and module
runtime checks then compare the deobfuscated text with the returned code. The
deobfuscation step itself is outside the static checks. Such responses report
`verification.deobfuscation`:

- `unverified` when no runtime parity was requested.
- `runtime_parity_passed` when the raw input and the returned code behaved the
  same under the supplied probes or harness. Otherwise the request is rejected.

Request runtime parity for obfuscated input whenever behavior matters.

## Source maps

Every map SourceMedic returns has the shipped script as its generated file and
is checked against the shipped bytes before it is returned:

- Recovered and normalized maps are built by pairing tokens of the readable code
  with tokens of the shipped script. Where a transformation kept an exact map
  (normalization, renaming, deobfuscation), its pairs are used; the gaps are
  filled by aligning the two token streams. A pair always joins tokens of the
  same kind with the same text, except identifiers, which renaming changes. A
  renamed identifier is paired only next to a matching non-identifier token, so
  a decoded string-array call is never mapped to an unrelated name.
- The check then reads every mapping back: each mapped shipped token must land
  at the start of a readable token of the same kind and, apart from
  identifiers, the same text. `verification.source_map` is `passed` only when
  no mapping fails. `report.coverage` and `report.identifier_coverage` give the
  shares of shipped tokens and identifiers that are mapped.
- A map that shipped with the script is checked structurally (it points at
  authored sources, so tokens cannot be compared): every segment must lie inside
  the script and inside its source, and at least half the script's tokens must
  fall under a mapping. Otherwise SourceMedic maps the script itself.

Tokens that deobfuscation removed or replaced (string arrays, decoder calls,
self-defending code) stay unmapped. A map is exact about the tokens it maps; it
does not claim the readable code behaves like the shipped code beyond what the
rename checks and any runtime parity establish.

## Bundles

The JavaScript bundle path starts above 40,000 characters and applies segment
and slice budgets. Budget overflow rejects the request without returning
partial transformed code. Static checks cover each module's renames. Splitting
the bundle into modules and rebuilding it with esbuild is not statically
checked: `verification.rebundle: "passed"` means the rebuild succeeded with no
external or out-of-tree imports. Request runtime parity for bundles to compare
the original and rebuilt bundle's behavior. The response's `source_map` maps the
original bundle to every recovered module; keep each module's scoped manifest
with that module.

Run your application tests before using returned code. Store the source,
transformation, and verification together so a rejected or superseded result
can be traced back to the original input. Embedded `sourcesContent` holds the
recovered code; treat it as sensitive when the input is.
