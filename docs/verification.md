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

## Bundles and source maps

The JavaScript bundle path starts above 40,000 characters and applies segment
and slice budgets. Budget overflow rejects the request without returning
partial transformed code. Static checks cover each module's renames. Splitting
the bundle into modules and rebuilding it with esbuild is not statically
checked: `verification.rebundle: "passed"` means the rebuild succeeded with no
external or out-of-tree imports. Request runtime parity for bundles to compare
the original and rebuilt bundle's behavior. Keep each module's scoped manifest with that module.
Rebuilt bundles currently lack an aggregate source map. Where maps are
available, treat embedded source as sensitive if the input is sensitive.

Run your application tests before using returned code. Store the source,
transformation, and verification together so a rejected or superseded result
can be traced back to the original input.
