# quench — plan

A browser-signed deployment tool for Foundry projects. Run one command in a forge repo, open the URL, connect a wallet, deploy.

## Goals

- **One command, zero config.** `quench` in any Foundry project root just works: builds, starts the server, prints the URL. No config file, no private keys.
- **Two modes, picked by whether you pass a script.**
  - No script → **picker mode**: choose any contract in the repo, fill a typed constructor form, deploy.
  - Script → **script mode**: a TypeScript file describing a multi-step deployment with arbitrary code in between, where outputs of one step feed into the next.
- **Review before signing.** Every step shows contract, decoded args, dependencies, address, gas and cost before the wallet is asked for anything. Scripts can also be planned from the terminal with `--dry`.
- **Deployments are saved and versioned.** Every deployment is recorded on disk under a label and version. Scripts reuse a version if it's already deployed and complain if it no longer matches the code or args.
- **Verification as a checkbox.** Uses `forge verify-contract` with everything quench already knows.

## Non-goals (for now)

Proxies/upgrades, Solidity library linking, multi-chain in one run, general contract interaction UI, watch mode.

## CLI

```sh
quench                               # picker mode, mainnet
quench --chain sepolia               # chain by id or name (default: 1)
quench --rpc http://localhost:8545   # chain id read from the RPC
quench deploy/ens.ts                 # script mode: simulate → review in browser → execute
quench deploy/ens.ts --dry --from 0xabc…          # print the plan; no server, no wallet
quench deploy/ens.ts --dry --from 0xabc… --json
```

- `--chain <id|name>` (default `1`, mainnet) and/or `--rpc <url>`. With only `--rpc`, the chain comes from `eth_chainId`; with both, they must agree.
- **RPC resolution:** `--rpc` → `foundry.toml` `[rpc_endpoints]` entry for that chain → the chain's public default RPC (from viem's chain list). Nothing is required, but a real RPC is recommended for script simulation (public RPCs rate-limit anvil forks).
- `--anvil` starts a throwaway anvil: fresh, or a fork of `--chain`/`--rpc` when given. An `--rpc` that points at an anvil is detected via `anvil_nodeInfo` and treated the same way. On anvil: the page gets a built-in wallet backed by anvil's unlocked test accounts (no browser wallet needed), records go to a temp folder that's deleted on exit (on a fork, the real chain's records are shown read-only), and verification is off.
- `--from <address>` is just an address, never a key. It's the sender impersonated on the anvil fork (`anvil_impersonateAccount`), so access-controlled `send`s simulate correctly. If omitted with `--dry`, a placeholder sender is used and the plan warns that `send`s may revert. Without `--dry`, the connected wallet is the sender.
- **Remote machines:** quench prints the URL and runs until Ctrl-C. It opens a browser only when running locally (not over SSH; `--open`/`--no-open` override). Over SSH it prints an `ssh -N -L <port>:127.0.0.1:<port> <host>` hint, so the page is still served from localhost (a secure context, and the Host check stays on). `--host 0.0.0.0` listens on all interfaces instead; then only the URL token protects the API.
- **Modal:** `forge build` runs once at startup. No watch mode. The UI shows the target chain prominently and asks the wallet to switch to it before any step can be signed.
- Install once globally (`bun add -g quench`; later a single binary via `bun build --compile`). The UI is prebuilt and embedded.

## Architecture

```
forge build ──► out/*.json ──► artifact index (abi, bytecode, metadata, source path)
                                    │
  script.ts ──► engine (Bun) ◄──────┤◄── deployment store (deployments/<chainId>/…)
                  │  steps: deploy / use / at / send / read
                  ▼
           HTTP + WebSocket server  ◄──►  browser UI (wallet = signer)
                  │
                  ├─► RPC (reads, fees, receipts) / anvil fork (simulation)
                  └─► forge verify-contract
```

- **Forge is a subprocess.** It has no plugin system and `ffi` points the wrong way (Solidity → shell). We run `forge build` and `forge config --json` (compiler settings, remappings, `rpc_endpoints`, etherscan keys) and read `out/`.
- **The browser is the only signer.** The server sends `{to, data, value}` over WebSocket; the browser asks the wallet and returns the tx hash; the server waits for the receipt over RPC. Keys never touch the CLI.
- **viem** for ABI encoding/validation, address prediction, gas/fee math — server and browser.
- **Wallets** via EIP-6963 discovery (Ambire, Rabby, MetaMask, …). EIP-5792 `wallet_sendCalls` for batching when supported.

## Deployment method

Default: **CREATE2 via the deterministic deployer** (`0x4e59b44847b379578588920cA78FbF26c0B4956C`).

- Every deploy is a normal contract call, so it works with smart-account wallets (Ambire), which often can't send raw contract-creation txs.
- Addresses are known before signing, so whole sequences can be planned and batched.
- **Default salt = `keccak256(label, version)`**, so the same version of the same code and args lands at the same address on every chain. Overridable with `salt`.
- If there's no record but the predicted address already has code (record lost, or deployed by someone else), quench stops with an error: use a different `salt`, or `at()` to use the existing contract. Adopting such contracts into the store may come later.
- Caveat: `msg.sender` in the constructor is the factory. After simulation, if the contract has `owner()` (or similar) equal to the factory, the UI warns.

Per-deploy toggle to plain **CREATE** (EOA wallets only; address predicted from nonce).

## Deployment store

### Is there a standard?

Not really. The closest things:

| Tool | Layout | History? | Notes |
|---|---|---|---|
| hardhat-deploy | `deployments/<network>/<Name>.json` + `.chainId` | No — latest per name, overwritten | De facto format; many tools read it (address, abi, args, tx, receipt, bytecode, metadata). |
| Hardhat Ignition | `ignition/deployments/chain-<id>/deployed_addresses.json` + `journal.jsonl` | Journal only | Tied to Ignition's module/future model. |
| Foundry | `broadcast/<Script>/<chainId>/run-<ts>.json`, `run-latest.json` | Yes, per script run | Transactions/receipts, not a per-contract registry. |

**Decision:** own layout, one immutable file per **label + version**, where each record is a **superset of a hardhat-deploy record** (same field names for `address`, `abi`, `args`, `transactionHash`, `receipt`, `bytecode`, `deployedBytecode`, `metadata`). Later: `quench export --hardhat-deploy` writes the latest version per label in hardhat-deploy's layout.

### Layout

```
deployments/
  1/
    ENSRegistry/
      v1.json
    PublicResolver/
      v1.json
      v2.json          ← new version; v1 kept
    runs/
      2026-11-28T110201Z-ens.json   ← one file per script run
```

- Files are never rewritten (except to add verification status), so history is kept and git merges don't conflict.
- **Label** defaults to the contract name. Set it explicitly (`as: "USDC"`) when the same contract is deployed for different purposes, or to keep a stable label across a contract rename.
- **Run files** record every step of a script run (deploys, reuses, sends, with tx hashes), so an interrupted run's `send`s aren't repeated (`--resume`).

### Record

```jsonc
{
  // hardhat-deploy compatible
  "address": "0x…", "abi": [...], "args": [...], "transactionHash": "0x…", "receipt": {...},
  "bytecode": "0x…", "deployedBytecode": "0x…", "metadata": "…",
  // quench
  "label": "PublicResolver", "version": 2,
  "artifact": "src/PublicResolver.sol:PublicResolver",
  "chainId": 1, "block": 21000000, "txIndex": 42, "timestamp": "2026-11-28T11:02:51Z",
  "deployer": "0x…", "method": "create2", "salt": "0x…",
  "codeHash": "0x…",     // keccak(creation bytecode with the CBOR metadata hash removed)
  "argsEncoded": "0x…",
  "run": "2026-11-28T110201Z-ens",
  "verified": { "etherscan": true, "sourcify": false }
}
```

The `codeHash` ignores the metadata hash, so editing comments or moving/renaming files doesn't count as a code change. Changing logic or compiler settings does.

## Picker mode (no script)

1. **Contract picker.** Deployable contracts from `out/` (non-abstract, non-empty bytecode), default `src/`, toggle to include `lib/`, `test/`, `script/`. Each shows its existing deployments on this chain.
2. **Constructor form generated from the ABI**, one typed field per param:
   - `address` — three ways to fill it:
     - **Suggested:** if the param's `internalType` is `contract IFoo`, deployments on this chain whose ABI implements `IFoo` are listed first.
     - **All deployments:** the full list of deployments on this chain (label, version, address, date).
     - **Manual:** any address or ENS name.
   - `uintN` / `intN` — range-checked bigint, wei/gwei/ether and decimals helpers.
   - `bool` toggle, `string` text, `bytes`/`bytesN` hex with length check (+ keccak/namehash helper).
   - `T[]` / `T[N]` add/remove rows; `tuple` nested fieldset; `payable` → value field.
3. **Label + version.** Label defaults to the contract name (editable); version defaults to the next unused one.
4. **Preview** — calldata, predicted address, gas, cost. **Deploy** → status → recorded as `<label>/v<N>.json`. **Verify** checkbox.
5. Later: "export as script" — turn what you clicked into a `deploy/*.ts` file.

## Script mode

### Versions instead of matching

Every `deploy()` in a script has a label and a version (default `1`). When the script runs, quench looks up `deployments/<chainId>/<label>/v<version>.json`:

| Record for label + version | Code and args | Result |
|---|---|---|
| none | — | **deploy** |
| exists | same | **reuse** |
| exists | different | **error**: shows what changed (code, which args) and asks you to bump the version or switch to `use()` |

Versions are positive integers and **strictly increasing** per label and chain: a version that isn't recorded yet must be higher than every recorded one. After v3, `version: 2` is fine if v2 exists (reuse or error as above), but if v2 was never deployed, it's an error. Gaps (v3 → v5) are allowed.

So deploying a new version is a one-character edit (`version: 2`), and nothing is ever redeployed by accident. Reusing an old deployment after a refactor is explicit: replace `deploy(...)` with `use("Label")`, which takes the recorded deployment as-is without checking code.

### API

```ts
// deploy/ens.ts
import { script } from "quench";

export default script(async ({ deploy, use, at, send, read, env, wallet }) => {
  const owner = env.OWNER ?? wallet.address;

  // known external contract, typed with a local artifact's ABI
  const weth = at("IWETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2");

  // take an existing deployment as-is (latest version, or { version: 3 })
  const registry = await use("ENSRegistry");

  // deploy v2, or reuse v2 if it's already deployed with the same code + args
  const resolver = await deploy("PublicResolver", [registry.address, owner], { version: 2 });

  // same contract twice, distinguished by label
  const usdc = await deploy("Token", ["USD Coin", "USDC"], { as: "USDC" });
  const dai  = await deploy("Token", ["Dai", "DAI"], { as: "DAI" });

  // call functions on any contract handle
  await registry.setResolver(ZERO_HASH, resolver.address);   // nonpayable → transaction step
  const name = await resolver.name(node);                     // view → read, no step
  await weth.with({ value: parseEther("1") }).deposit();      // tx options
  await resolver["setAddr(bytes32,uint256,bytes)"](node, 60, addr); // overloads by signature
});
```

| Call | Meaning |
|---|---|
| `deploy(name, args, opts?)` | Deploy label + version, or reuse it if already deployed identically; error if it differs. `name` is `"Contract"` or `"src/Foo.sol:Contract"`. Options: `version`, `as`, `salt`, `method`, `value`. Returns a contract handle. |
| `use(label, opts?)` | Take a recorded deployment (latest version, or `{ version }`). Never deploys, never compares code. Fails the plan if none exists. Returns a contract handle. |
| `at(artifact, address)` | Attach an ABI to an address that isn't in the store. Returns a contract handle. |
| `handle.fn(...args)` | Typed against the handle's ABI. `view`/`pure` → `eth_call`, returns the decoded value. Anything else → a transaction step in the plan, returns the receipt. |
| `handle.with({ value, gas })` | Tx options for the next call. |
| `send(target, fn, args, opts?)` / `read(target, fn, args)` | Low-level form of the above, for computed function names. |

**Typegen:** quench writes `.quench/types.d.ts` from the artifacts, so contract names, labels and arg types are editor errors.

### Flow

1. **Precheck (before the server starts).** Run the script on an anvil fork with sender `--from`, else the most recent deployer for this chain in the store, else a placeholder. Each `deploy()` is resolved against the store. Any version error is printed and quench exits non-zero; the web UI never opens. (If args depend on `wallet.address`, pass `--from` so the precheck sees the real values.) `--dry` is this step plus printing the plan.
2. **Simulate** again once the wallet connects, with the real sender. Result: the plan. Version errors here (only possible if args depend on the sender) are shown in the UI and block execution.
3. **Review** in the UI.
4. **Execute** — the script runs again for real; each `await deploy()` and each transaction call blocks until the browser signs and the receipt lands. Contiguous independent steps can be batched with EIP-5792.
5. **Verify** ticked contracts.

The script must produce the same steps in simulation and execution; the engine compares each live step to the plan and stops on divergence.

### The plan

An ordered list of steps, as text or JSON. No graph for now.

During simulation the engine records which earlier steps each step depends on: a dependency exists when an arg (or the `send` target) equals an address produced by an earlier step, or a value returned by a `read` on one. These show up as `← #n` annotations under each step.

- **`--dry`:** prints the plan in the terminal, no server or wallet:

```
quench deploy/ens.ts --dry --chain sepolia --from 0xabc…

 #  step                       action              address       gas      cost
 1  ENSRegistry v3             use                 0x1234…       —        —
 2  PublicResolver v2          deploy (create2)    0x5678…       2.10M    0.0042 ETH
      └ args[0] ← #1 ENSRegistry
 3  USDC v1 (Token)            reuse               0x9abc…       —        —
 4  DAI v1 (Token)             deploy (create2)    0xdef0…       1.20M    0.0024 ETH
 5  ENSRegistry.setResolver    send                0x1234…       48k      0.0001 ETH
      └ args[1] ← #2 PublicResolver
                                                              total  0.0067 ETH
```

A version error looks like:

```
✗ PublicResolver v2 is already deployed on sepolia (0x5678…, 2026-11-28) but differs:
    code     changed
    args[1]  0xabc… → 0xdef…
  bump it with { version: 3 }, or take the existing one with use("PublicResolver")
```

`--json` prints the plan as JSON (for CI or diffing plans).

- **UI:** the same list. Each row expands to decoded args and dependencies. Version errors are shown inline with the fix. Totals at the top.
- Later: a dependency graph view, built from the same data.

## Verification

`forge verify-contract <addr> <path:Name> --chain <id> --constructor-args <hex> --compiler-version … --num-of-optimizations …` using settings from the artifact metadata, so it matches the build. Etherscan v2 (one key for all chains, from `foundry.toml` or `ETHERSCAN_API_KEY`) and Sourcify (no key). Runs async; status shown in the UI and written to the record. Reused deployments that aren't verified yet can be verified from the UI too.

## Stack

- Bun (runtime, server, single-binary build), TypeScript, viem.
- UI: Vite + React, built at publish time and embedded.
- No database: state is the deployment store plus in-memory session.

## Milestones

1. **Scaffold** — CLI (`--chain`, `--rpc`), detect Foundry project, `forge build`, `forge config --json`, artifact index, RPC resolution.
2. **Deployment store** — label/version layout, record read/write, metadata-stripped code hash, on-chain existence check.
3. **Server + UI shell** — server, WebSocket signer bridge, EIP-6963 connect, chain switching.
4. **Picker mode** — contract picker, ABI form for every Solidity type, address suggestions by interface + full deployment list + manual entry, label/version, CREATE2/CREATE deploy, record. *(first usable version)*
5. **Verification** — checkbox, `forge verify-contract`, status.
6. **Script mode** — script API (`deploy` / `use` / `at`, typed contract handles, `send` / `read`), typegen from artifacts so scripts typecheck, version resolution and errors, precheck before the server starts, anvil-fork simulation with `--from`, dependency tracking, `--dry` text/JSON, execution with divergence check.
7. **Plan UI** — step list with dependency annotations and inline version errors.
8. **Polish** — EIP-5792 batching, `--resume`, ENS input, export-as-script, `export --hardhat-deploy`, `--compile` binary, dependency graph view, warn in the UI when `out/` is rebuilt by something other than quench.

## Open questions

- Adopting existing contracts with no record (CREATE2 collision, or contracts deployed by other tools): later, design TBD. For now it's an error.

See [PICKER.md](PICKER.md) for the picker-mode implementation sketch and [SCRIPT.md](SCRIPT.md) for script mode.
