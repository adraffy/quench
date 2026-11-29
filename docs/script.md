# Script mode — implementation sketch

Milestones 6 + 7 of [plan.md](plan.md): `quench deploy/foo.ts` runs a TypeScript deployment script, shows the plan, and executes it with browser-signed transactions. Picker mode stays as is; script mode reuses its pieces (artifacts, store, prepare/finalize, verification, wallet, profiles, anvil).

## User journey

```sh
quench new deploy/ens.ts          # scaffold a script + editor types (once)
quench deploy/ens.ts --dry        # simulate, print the plan, exit (CI-friendly; --json for JSON)
quench deploy/ens.ts              # simulate, open the browser: review the plan, Execute, sign each step
```

1. **Build + typegen.** `forge build`, then `.quench/` gets fresh types for this project's contracts and recorded labels.
2. **Precheck.** Run the script against a **simulation** (an anvil fork of the target chain). Version errors, reverts and script exceptions are printed and quench exits non-zero; the browser never opens.
3. **Review.** The page shows the plan: each step, decoded args, dependencies (`← #2`), predicted addresses, gas, cost. When a wallet connects, the plan is re-simulated with that sender.
4. **Execute.** One click. The script runs again for real; each transaction step waits for the wallet to sign it, then for its receipt. Deployments are recorded as they confirm.
5. **Verify** what was ticked.

## The plan

```ts
// deploy/ens.ts
import { namehash, plan } from "quench";

export default plan()
	.prompt("owner", "address")
	.deploy("registry", "ENSRegistry", [])
	.deploy("resolver", "PublicResolver", ({ registry, owner }) => [registry, owner], { version: 2 })
	.call("wire", ({ registry, resolver }) => registry.setResolver(namehash(""), resolver))
	.compute("name", ({ resolver }) => resolver.name(namehash("x.eth")));
```

A plan is a chain of named **units**, run in order: `prompt`, `deploy`, `use`, `at`, `call` (transactions), `compute` (values). Each unit's function receives the earlier units' values by key plus `wallet`, `chain`, `env`, `log`.

Why units instead of a free-form `async` script:

- **The structure is known before running**: names, kinds, contracts. The page can show every unit immediately; units after a failure show as "not run".
- **Exact dependencies**: each function gets a tracked object; whatever it reads becomes an edge (`← token, wallet`). Using a later or unknown unit is an error.
- **Prompts are inputs**, not pauses: rendered as a form, given with `--set`; changing one re-simulates.
- **Resume by name** (phase 3): every unit has a status, so a failed run continues from the unit that failed.
- **Typed by the chain**: each call to `.deploy(…)` etc. returns `Plan<Env & { key: Value }>`, so a unit's function is typed with exactly the units before it. (An object literal can't do this: TypeScript can't infer properties that reference each other.)

### How `import "quench"` works

The script lives in the user's project, which doesn't depend on quench (it's installed globally).

- **At runtime** quench registers `"quench"` as a Bun virtual module (`plugin({ setup(b) { b.module("quench", …) } })`) before importing the script, so the import resolves to quench's own script runtime. Nothing to install. (Checked: a plain `onResolve` hook doesn't catch bare imports from files outside the package; the virtual module does.)
- **In the editor** types come from `.quench/quench.d.ts`, generated from the artifacts. `quench new` (or `quench types`) adds a small `tsconfig.json` mapping `"quench"` to it, only if the project has none (otherwise it prints the two lines to add). The generated types are self-contained (no viem), so they work without `node_modules`.

### Typegen

From each artifact's ABI:

- `deploy<"Token">(name, args: [name: string, symbol: string, decimals: Uint, supply: Uint, holder: Address], opts?)` → `Handle<"Token">`
- handle methods per function; `view`/`pure` return decoded outputs (`bigint` for ints, objects for named tuples); others return a `Receipt`. Overloads by signature: `handle["setAddr(bytes32,uint256,bytes)"]`.
- `use<"USDC">()` typed from recorded labels (all chains in `deployments/`), mapping each label to its artifact.
- Solidity → TS: `uintN`/`intN` → `bigint | number | string` in (`bigint` out), `address` → `` `0x${string}` ``, `bytes*` → hex string, `bool`, `string`, arrays, tuples → named objects.

## Engine

One script function, run against a **backend**:

| | Simulation | Live |
|---|---|---|
| chain | anvil fork of the target (fork of the throwaway anvil with `--anvil`) | the real chain |
| sender | `--from`, else the connected wallet, else the last deployer on record, else a funded placeholder | the connected wallet |
| transactions | sent on the fork as the sender (`anvil_impersonateAccount`), mined instantly | the browser signs each; quench waits for the receipt |
| records | in-memory overlay on the store (later `use()`s see them) | written to `deployments/` as each confirms |
| reads | the fork | the real chain |

- **Units and steps.** Each unit records its status (deployed / reused / done / skipped / failed / not run), the keys it read, its value, logs, and its transactions (steps: target, calldata, value, gas, decoded args).
- **Version resolution** for `deploy` exactly as in [plan.md](plan.md): no record → deploy; same code + args → reuse; different → error with the diff; must increase.
- **Dependencies.** Exact: the keys a unit's function reads from its environment (tracked by a proxy).
- **Divergence check.** The live run compares each step with the plan (kind, target, calldata, value). A mismatch stops the run before signing anything else.
- **Cost.** `gasUsed` from the simulation × current fees; total at the top. USD as in picker mode.
- The script runs at least twice (simulation, then live). Side effects in it (`fetch`, files) happen each time; documented.

## Server + UI

- `GET /api/plan` → the latest simulation (units, errors, logs, totals, sender) and prompt values; `POST /api/plan/simulate {from, values}` re-simulates (as the connected wallet, with the form's values). Each simulation has an `id`.
- `POST /api/run {planId, verify}` starts the live run of that simulation (409 if the plan changed since); `GET /api/run` (polled ~1s) returns the live plan, where it is (`current`: running / signing / confirming), and the **transaction waiting for a signature** (`request: {id, tx}`); the page sends it through the wallet and `POST /api/run/signed {id, hash}` (or `{id, error}` when the wallet rejects it). `POST /api/run/stop` stops before the next signature. A `rev` counter lets the page ignore replies that arrive out of order, and each request is signed at most once.

### Journal (resume)

A live run writes each transaction to `deployments/<chainId>/.runs/<plan>@<sender>.json` when it's sent and again when it confirms (dot-folders are ignored by the store). A step is identified by its unit, its position in the unit and its exact `{to, data, value}`. On the next simulation or run by the same sender, a matching step is **replayed**: not sent again; if it was sent but not confirmed, the run waits for its receipt (a deployment is then recorded from it). A reverted step is dropped so it's sent again. When a run completes, the file is renamed with a timestamp (kept as history) and the next run starts fresh.
- **Script view** replaces the contract picker: plan table (step, action, address, gas, cost), rows expand to decoded args and dependencies; version errors inline with the fix; logs; "Execute" (red on mainnet); live progress per step (waiting for signature / pending / confirmed / reused); verify checkboxes as in picker mode.
- `--anvil` works the same (built-in wallet signs each step).

## Phases

1. ✅ **Engine + `--dry`.** Script loading (Bun plugin), `quench` runtime module, ctx API, simulation backend (anvil fork + impersonation), version resolution, dependencies, plan table / JSON, precheck errors. Testable headless against the example project.
2. ✅ **Typegen + `quench new`.** `.quench/quench.d.ts`, tsconfig mapping, a starter script for the example project; typecheck test.
3. ✅ **Live run + plan UI.** Run API, signing loop, divergence check, records, plan view in the page, verification, resume.

Each phase ends usable: phase 1 already gives `--dry` plans in CI.

## Decisions

- **`import { script } from "quench"`** resolved by quench at runtime, typed via `.quench/` + a tsconfig path; quench only creates `tsconfig.json` if there isn't one.
- **One Execute click, then one wallet prompt per transaction** (EIP-5792 batching later, per [plan.md](plan.md)).
- **Simulation sender** when nothing better is known: a funded placeholder; access-controlled calls may then revert in `--dry`, which the plan says.
