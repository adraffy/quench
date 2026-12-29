# Deployment plans

`quench deploy/foo.ts` simulates a TypeScript deployment plan, shows it in the browser, and executes it with browser-signed transactions. The first half of this note is how to write a plan; the rest is how it works. Plans reuse picker mode's pieces (artifacts, store, prepare/finalize, verification, wallet, profiles, anvil); the code is in `src/script/`, `ui/components/PlanView.tsx` and `ui/components/PlanGraph.tsx`.

## User journey

```sh
quench new deploy/ens.ts          # scaffold a plan + editor types (once)
quench deploy/ens.ts --dry        # simulate, print the plan, exit (CI-friendly; --json for JSON)
quench deploy/ens.ts              # simulate, open the browser: review the plan, Execute, sign each step
```

1. **Build + typegen.** `forge build`, then `.quench/` gets fresh types for this project's contracts and recorded labels.
2. **Precheck.** Run the plan against a **simulation** (an anvil fork of the target chain). Version errors, reverts and exceptions are printed and quench exits non-zero; the browser never opens.
3. **Review.** The page shows the plan: each unit, decoded args, dependencies (`depends on token, wallet`), addresses, gas, cost. Prompts are a form. When a wallet connects, or a prompt changes, the plan is re-simulated.
4. **Execute.** One click. The plan runs again for real; each transaction waits for the wallet to sign it, then for its receipt. Deployments are recorded as they confirm.
5. **Verify** what was ticked.
6. **Resume** if the run stopped part-way: what it sent isn't sent again.

## Writing a plan

| Unit | What it does |
|---|---|
| `.prompt(key, type, { label, default, description })` | A value from the form in the browser, or `--set key=…`. `type` is an ABI type (`uint256`, `address`, `string`, …). |
| `.deploy(key, contract, args, opts)` | Deploys a contract, or reuses the recorded one ([below](#deploy)). |
| `.upgrade(key, label, contract, opts)` | Upgrades a recorded proxy ([below](#upgrade)). |
| `.use(key, label, { version })` | A recorded deployment (default: the latest version), as-is. For a label that isn't recorded yet, `{ contract: "Token" }` gives the editor its type. |
| `.at(key, contract, address)` | Any contract, by its ABI and address. |
| `.call(key, fn)` | Transactions: each state-changing method call in `fn` is one. |
| `.compute(key, fn)` | A value: reads, fetches, math. No transactions. |

Each unit's function gets the earlier units' values by key, plus `wallet` (the sender's address), `chain` (`{ id, name }`), `env` (environment variables) and `log` (shown under the unit). Using `wallet` or `chain` makes them dependencies; reading `env` or calling `log` doesn't.

#### `.deploy`

Deploys the label `opts.as` (default: the contract's name) at `opts.version` (default 1), or reuses it when that version is already recorded with the same code and arguments. If it differs, the plan stops and says what changed. `args` returning `null` skips the unit.

- **`salt`**, **`method`** (`"create2"`, `"create3"` or `"create"`) override the defaults. **`value`** sends ether to a payable constructor. **`gas`** sets the gas limit.
- **`libraries`** (`{ Stats: address or handle }`, by name or fully qualified name) says where the libraries it links are. Any other is linked where it is: at its salt-0 address (deployed by an earlier unit, say) or recorded with this code. That unit becomes a dependency. A library that's nowhere stops the plan with the line to add. A library itself deploys at salt 0, as in the picker.
- **`proxy`** (`true`, or `{ owner, initializer, args, implementation: { as, version } }`) deploys it behind an ERC-1967 proxy, in two steps:
  - The contract, with the unit's `args`, is the implementation. It's deployed or reused first as `<label>Impl`, at the version recorded with this code and arguments, else the next (or `implementation.version`).
  - The proxy then calls `initializer` (default `initialize`) with `proxy.args`.
  - With `owner` (an address, a handle or an ENS name) it's an ownable proxy, and the contract needs no upgrade code. Without, it's UUPS.
  - The unit's value is the proxy, with the implementation's functions.

#### `.upgrade`

Upgrades the proxy (UUPS or ownable) recorded as `label`, at its latest version or `opts.version`, to `contract`. The proxy can come from an earlier unit of the same plan, which becomes a dependency.

- The new implementation is deployed or reused first, as `<label>Impl` (**`implementation`**: `{ as, version, args }`; by default the version recorded with this code, else the next).
- Then the proxy's `upgradeToAndCall` is sent, calling **`call`** (a function on the new implementation, by name or signature) with **`args`**, or nothing. Nothing is sent when the proxy already points there (the unit shows "already upgraded").
- Before any of that, the new implementation's storage layout is checked against the proxy's ([the rules](../README.md#behind-a-proxy)). A mismatch stops the plan, unless **`unsafeSkipStorageCheck`** makes it a warning.
- The proxy keeps its address, label and version; its record takes the new ABI and the upgrade. The unit's value is the proxy, with the new implementation's functions.

#### Keys, values and handles

A unit's key is a name (letters, digits, `_` and `$`), unique in the plan, and not one of `wallet`, `chain`, `env` or `log`.

- `args`, `opts` and `address` can be values or functions of the earlier units.
- **Addresses** can be ENS names (`"nick.eth"`, or `--set owner=vitalik.eth`), resolved as in the picker (see the README).
- **Contract values are handles:** pass one anywhere an address goes, read with `await vault.totalDeposits()`, send with `await token.approve(…)` (in a `call`), `.with({ value, gas })` for payable calls or a gas limit, `handle["f(uint256)"](…)` for overloads.
- `quench` also exports these viem helpers: `parseEther`, `parseUnits`, `formatEther`, `formatUnits`, `getAddress`, `keccak256`, `toHex`, `stringToHex`, `encodeAbiParameters`, `namehash`, `labelhash`, `zeroAddress` and `zeroHash`.
- The plan runs once to simulate and again to execute, so side effects in its functions (requests, files) happen each time.

**Editor types.** quench writes `.quench/quench.d.ts` from your build output on every run (or `quench types`). Mapped in `tsconfig.json` as `"paths": { "quench": ["./.quench/quench.d.ts"] }` (`quench new` and `quench types` add this when there's no tsconfig, and add `.quench/` to an existing `.gitignore`), it makes your editor check contract names, constructor arguments, method names and argument types, return values, recorded labels for `use`, and that each unit only uses earlier ones. It needs no `node_modules`.

**Versions from the page.** When a deploy's version is recorded with other code or arguments (say, after changing a prompt), the plan stops at that unit and offers **Deploy as vN** (the next free version). A reused deploy offers **Deploy vN instead**. Either sets that unit's version for the session, as if the plan file said `{ version: N }`, shown as "version set here" with a link back to the plan's. The page sends these with `POST /api/plan/simulate {versions: {key: N}}`; the live run uses the same ones. To keep it, put the version in the plan file.

**Batches.** If your wallet supports EIP-5792 (`wallet_sendCalls`), **Send as one batch** sends all the plan's transactions as one wallet request. CREATE deploys can't be batched. A wallet that sends the batch as a single transaction (most EIP-7702 and smart accounts) needs it to fit in one transaction's gas, so quench doesn't offer a batch that wouldn't (details below).

**Resuming.** If a run stops part-way (a rejected signature, a revert, **Stop**, or quench exits), what it sent is kept in `deployments/<chainId>/.runs/`. Simulating again shows those transactions as sent earlier, and **Resume** continues without sending them twice. A run that finishes starts fresh next time: its deploys are reused, and its `call` units send their transactions again.

## Why units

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

Why a chain of units instead of a free-form `async` script:

- **The structure is known before running**: names, kinds, contracts. The page can show every unit immediately; units after a failure show as "not run".
- **Exact dependencies**: each function gets a tracked object; whatever it reads becomes an edge (shown as `depends on token, wallet`). Using a later or unknown unit is an error.
- **Prompts are inputs**, not pauses: rendered as a form, given with `--set`; changing one re-simulates.
- **Resumable**: every transaction belongs to a named unit, so a journal can say which ones an interrupted run already sent.
- **Typed by the chain**: each call to `.deploy(…)` etc. returns `Plan<Env & { key: Value }>`, so a unit's function is typed with exactly the units before it. (An object literal can't do this: TypeScript can't infer properties that reference each other.)

### How `import "quench"` works

The plan lives in the user's project, which doesn't depend on quench (it's installed globally).

- **At runtime** quench registers `"quench"` as a Bun virtual module (`plugin({ setup(b) { b.module("quench", …) } })`) before importing the plan, so the import resolves to quench's own script runtime. Nothing to install. (Checked: a plain `onResolve` hook doesn't catch bare imports from files outside the package; the virtual module does.)
- **In the editor** types come from `.quench/quench.d.ts`, generated from the artifacts. `quench new` and `quench types` add a small `tsconfig.json` mapping `"quench"` to it, only if the project has none; otherwise they print the line to add. Its `include` covers the new plan's folder (`quench new`) or the folders already holding plans, `.ts` files that import "quench" a few levels down, `lib/`, `node_modules/` and build output aside (`quench types`; `deploy/` if there are none). The generated types are self-contained (no viem), so they work without `node_modules`.

### Typegen

From each artifact's ABI:

- `deploy<"Token">(name, args: [name: string, symbol: string, decimals: Uint, supply: Uint, holder: Address], opts?)` → `Handle<"Token">`
- handle methods per function; `view`/`pure` return decoded outputs (objects for named tuples); others return a `Receipt`. Overloads by signature: `handle["setAddr(bytes32,uint256,bytes)"]`.
- `use<"USDC">()` typed from recorded labels (all chains in `deployments/`), mapping each label to its artifact.
- `use(key, label, { version, contract })` types a label that isn't recorded yet.
- Solidity → TS: `uintN`/`intN` → `IntLike` in (a `bigint`, a number, or a numeric string such as `"1e18"` or `"1.5 ether"`); out, as in viem, a `number` up to 48 bits (`decimals()`, an enum) and a `bigint` above, `address` → `AddressLike` in (an address, an ENS name, or a handle; `` `0x${string}` `` out), `bytes*` → hex string, `bool`, `string`, arrays, tuples → named objects.
- An enum also takes a member's name: `"Allowlist"` for `Registry.Mode.Allowlist`, or its number, `1`. The editor suggests the names, and a wrong one is an error that lists them. They come from the source the contract was built from; a contract taken with `use()` keeps the names it was deployed with. If the source was edited since the build, or isn't there, only numbers work. Functions return the number.

## Engine

One `Runner`, run against a **backend**:

| | Simulation | Live |
|---|---|---|
| chain | anvil fork of the target (fork of the throwaway anvil with `--anvil`) | the real chain |
| sender | in the terminal: `--from` (an address or ENS name), else `QUENCH_FROM_<chainId>` (the same), else the last deployer on record, else a funded placeholder. In the page, a connected wallet simulates again as itself (a Safe stays the sender) | the connected wallet (a Safe: its execution, found on chain) |
| transactions | sent on the fork as the sender (`anvil_impersonateAccount`), mined instantly | the browser signs each; quench waits for the receipt |
| records | a temp store layered over the real one (later `use()`s see them) | written to `deployments/` as each confirms |
| reads | the fork | the real chain |

- **Units and steps.** Each unit records its status (deployed / reused / adopted / done / skipped / failed / not run), the keys it read, its value, logs, and its transactions (steps: target, calldata, value, gas, decoded args with their ABI names and types). A deploy unit also records `nextVersion`, `conflict` when its version is recorded with other code or args, and `warnings` (the CREATE2 ownership check, as in the picker; the summary points to them before Execute, and `--dry` prints them).
- **Version resolution** for `deploy` exactly as in [design.md](design.md): no record → deploy; same code + args → reuse; different → error with the diff; must increase. No record but this exact deployment already at its CREATE2 address → **adopted** (recorded, no transaction; the simulation doesn't look for the creating transaction, the live run does).
- **Dependencies.** Exact: the keys a unit's function reads from its environment (tracked by a proxy).
- **Divergence check.** The live run compares each transaction with the reviewed simulation (same unit, same position, same `{to, data, value}`). A mismatch stops the run before it's signed. The live run also checks the plan file still has the same units.
- **ENS names.** A name in an address slot (prompt values, `deploy`/call arguments, `at()`) is resolved before encoding, on Ethereum (Sepolia when deploying to Sepolia; never the fork), in both runs; the plan shows the address.
- **Rebuilds.** A plan remembers which build it was simulated with. After a rebuild from the page (`out/` changed under quench), `/api/run` refuses the old simulation and the page simulates again.
- **Events.** Each step keeps the events its transaction emitted (`src/script/events.ts`), from the simulation's receipt (and a live run's). A log is decoded with the ABI of the contract that emitted it when quench knows it (deployed or named by the plan, or on record; a constructor's events come from the address being deployed), else with any event in the build that has the same selector and decodes (so a `Transfer` from a token the plan never named is still read). What can't be decoded keeps its first topic. At most 50 per step, with a count of the rest. `--dry` prints them under the step (`⚡ Token.Transfer(from=sender, to=Vault v1, amount=100)`, the sender and the plan's deployments by name); the page shows them under the step's arguments, set off by a rule.
- **Cost.** `gasUsed` from the simulation × current fees, plus each transaction's L1 data fee on rollups (`l1Fee` per step and in total, estimated against the real chain, since the fork's `gasUsed` leaves it out on Arbitrum too; on Linea, `linea_estimateGas` for a step that can run on the chain as it is, else 1.2 × the variable cost × the deflated transaction, which runs ~15% low); total at the top. USD as in picker mode.

## Server + UI

- `GET /api/plan` → the latest simulation (units, errors, logs, totals, sender) and prompt values; `POST /api/plan/simulate {from, values}` re-simulates (as the connected wallet, with the form's values). Each simulation has an `id`.
- `POST /api/run {planId, verify}` starts the live run of that simulation (409 if the plan changed since); `GET /api/run` (polled ~1s) returns the live plan, where it is (`current`: running / signing / confirming), and the **transaction waiting for a signature** (`request: {id, tx}`); the page sends it through the wallet and `POST /api/run/signed {id, hash}` (or `{id, error}` when the wallet rejects it). `POST /api/run/stop` stops before the next signature. A `rev` counter lets the page ignore replies that arrive out of order, and each request is signed at most once.
- **Plan view** replaces the contract picker (a *Plan* tab):
  - *Inputs*: the prompts, in the same ABI form as constructors.
  - *Plan graph*: the units drawn from their `deps`, layered top to bottom (`ui/lib/graph.ts`); it can be hidden. Hovering a node or a row highlights it and its edges; clicking a node scrolls to its row.
  - *Unit rows*, one per unit: kind (a call's transaction count beside it), label/version or value, status when it adds something (always during a run), "depends on …" at the top right, address with the creation method, gas and cost, arguments as a name/type/value table, the events each transaction emitted (name, the emitting contract, arguments in the same table; five, then "N more"), transactions and logs. Values are copyable, lists show one item per line, and an address that's a known deployment gets a chip with its name (to its unit in the plan, else to the explorer). The failing unit shows its error and line.
  - *Summary* (sticky): sender, transactions, gas, L1 data on rollups, cost, a *Verification* list, and Execute (red on mainnet; **Resume** when a journal exists; a "No browser wallet found" alert at the top when there's none). The sender is the account the plan was simulated as: the connected wallet (connecting or switching accounts simulates again), else `--from`, `QUENCH_FROM_<chainId>`, the last deployer on record, or a placeholder; a Safe stays the sender. When there's nothing left to send but deployments to record (a unit was adopted, or its transactions were sent by an earlier run or executed by a Safe), it offers **Record** instead.
- During a run the summary becomes *Run*: the transaction to sign (signed automatically by the page that pressed Execute; a button otherwise), the hash while confirming, **Stop after this step**; each unit shows queued / sign in wallet / confirming / deployed / done / failed. Afterwards: done or the error, and *Back to the plan* (re-simulates).
- `--anvil` works the same (the built-in wallet signs each transaction).

### Batches (EIP-5792)

When the wallet answers `wallet_getCapabilities` and the plan has two or more unsent transactions (none a CREATE), the summary offers **Send as one batch** (on by default):

1. `POST /api/run {planId, batch: true, atomic}`: the server takes the reviewed plan's unsent transactions (`batchCalls`) and puts them in `run.batch` (`awaiting`).
2. The page sends them with `wallet_sendCalls` (version `2.0.0`, `atomicRequired: false`; `1.0` for wallets on the first draft) and posts the wallet's id to `POST /api/run/batch` (`pending`), or the error (the run fails; nothing was sent).
3. The page polls `wallet_getCallsStatus` and posts the final status to `POST /api/run/batch`. 200 or 600 (partly reverted): each successful call's transaction is written to the journal (`journalBatch`); one receipt for all calls when the wallet sent them as one transaction (`atomic`). 4xx/5xx: the run fails; nothing changed.
4. The live run starts as usual. Its transactions match the journal, so they're replayed: deployments are recorded from them, nothing is signed again. Steps from this run's batch are marked `batched` (not "sent earlier"); their gas is the batch's. Anything the batch didn't complete is asked for one by one.

**Size.** A wallet that sends the batch atomically (`wallet_getCapabilities` says `atomic: supported|ready`, or doesn't say) runs every call in one transaction. The simulation records `txGasLimit`: the target chain's block gas limit, or EIP-7825's 2²⁴ if lower (applied on every chain). When the unsent calls' gas plus 10% (`batchGas`, `src/script/batch.ts`) is over it, the page doesn't offer the batch and says why, and `batchCalls` refuses it. A non-atomic wallet sends separate transactions, so the check doesn't apply.

The batch is exactly the reviewed simulation's transactions. The live run recomputes each unit afterwards, so a plan whose later transactions depend on values read between earlier ones can diverge after a batch; the divergence check then stops it before anything else is sent.

### Safe senders

A plan simulated as a Safe (`--from <safe>`) is exported instead of signed (`src/safe.ts`):

- **Detection.** The sender has code and answers `VERSION()`, `getThreshold()`, `getOwners()` and `nonce()` on the real chain: `plan.safe`. The page then keeps the Safe as the sender (connecting a wallet doesn't re-simulate as the wallet) and offers **Export for Safe** instead of Execute.
- **Simulation.** The fork impersonates the Safe. A Safe pays no gas (the owner who executes the batch does), so each simulated transaction is sent at a gas price of 0 (`anvil_setNextBlockBaseFeePerGas 0`); `value` still comes from the Safe's balance.
- **Export.** `POST /api/plan/safe {planId}` returns the unsent transactions (`safeTransactions`) as a Transaction Builder file, `<plan>.safe.<chainId>.json` (`version: "1.0"`, `chainId`, `meta.createdFromSafeAddress`, and each call as `{to, value, data}` with no `contractMethod`). The steps are journaled as `proposed`, with the block, the Safe's nonce and the transactions (`journal.safe`). A later export replaces the proposal.
- **Finding the execution.** Each simulation of a plan with a proposal that hasn't been seen executed reads the Safe's `ExecutionSuccess` logs from the export's block (in chunks of up to 10,000 blocks, smaller when the RPC refuses a range). The first transaction whose input contains the batch (the calls packed as MultiSend packs them, or the single call's data and target) is the execution. That holds whichever MultiSend version, nonce or gas settings the Safe app used, and through relayers or modules that wrap the call. The proposed steps then become confirmed with that hash (`batch: "safe"`), so they're replayed: shown as *executed by the Safe*, not sent again.
- **Recording.** With nothing left to send, the page offers **Record**: a live run with no signatures, which records the deployments from the Safe's transaction (`finalize`; the deployer is the Safe). `/api/run` refuses a Safe plan that still has unsent transactions, and a Safe run never asks the browser to sign.
- Deployments that are on chain with no journal entry (exported from another machine, say) are adopted as usual; their calls are then shown as unsent, so check before exporting again.

### Journal (resume)

A live run writes each transaction to `deployments/<chainId>/.runs/<plan>@<sender>.json` when it's sent and again when it confirms (dot-folders are ignored by the store). A step is identified by its unit, its position in the unit and its exact `{to, data, value}`. On the next simulation or run by the same sender, a matching step is **replayed**: not sent again; if it was sent but not confirmed, the run waits for its receipt (a deployment is then recorded from it). A reverted step is dropped so it's sent again. When a run completes, the file is renamed with a timestamp (kept as history) and the next run starts fresh.

## Decisions

- **`import { plan } from "quench"`** resolved by quench at runtime, typed via `.quench/` + a tsconfig path; quench only creates `tsconfig.json` if there isn't one.
- **One Execute click, then one wallet prompt per transaction**, or one for the whole plan when the wallet supports EIP-5792 batches.
- **A Safe gets a file, not an API call.** The Transaction Builder file works with any Safe deployment and needs no API key; the Safe Transaction Service would let quench propose directly, but needs an owner's signature and a key per chain. The execution is found on chain, so nothing depends on Safe's services.
- **Simulation sender** when nothing better is known: a funded placeholder; access-controlled calls may then revert in `--dry`, which the plan says.
- **A sender without enough ether**: the simulation retries a transaction the node refuses for lack of funds at gas price 0 (base fee 0 for that block), so the plan still shows what it does; `plan.funds` (balance and about what's needed: cost plus value, or just value for a Safe) is shown under the totals in `--dry` and in the Summary. Value the sender doesn't have stops the plan with the amounts.
