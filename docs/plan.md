# quench — plan

A browser-signed deployment tool for Foundry projects. Run one command in a forge repo, open the URL, connect a wallet, deploy.

## Goals

- **One command, zero config.** `quench` in any Foundry project root just works: builds, starts the server, prints the URL. No config file, no private keys.
- **Two modes, picked by whether you pass a plan.**
  - No plan → **picker mode**: choose any contract in the repo, fill a typed constructor form, deploy.
  - A plan → **plan mode**: a TypeScript file of named units (deploys, calls, computed values) where outputs of one feed into the next.
- **Review before signing.** Every deploy shows contract, decoded args, address, gas and cost before the wallet is asked for anything. Plans are simulated on a fork first, and can be printed from the terminal with `--dry`.
- **Deployments are saved and versioned.** Every deployment is recorded on disk under a label and version. Plans reuse a version if it's already deployed and complain if it no longer matches the code or args.
- **Verification as a checkbox.** Uses `forge verify-contract` with everything quench already knows.

## Non-goals (for now)

Transparent proxies (UUPS and ownable proxies deploy and upgrade; see What's next), multi-chain in one run, general contract interaction UI, watch mode.

## CLI

```sh
quench                               # picker mode, mainnet
quench --chain sepolia               # chain by name or id (default: mainnet)
quench --rpc http://localhost:8545   # chain id read from the RPC
quench --anvil [--chain base]        # throwaway anvil, fresh or a fork
quench deploy/ens.ts                 # plan mode: simulate → review in browser → execute
quench deploy/ens.ts --dry --from 0xabc…          # print the plan; no server, no wallet
quench deploy/ens.ts --dry --json --set owner=0x…
quench new deploy/ens.ts             # start a plan (+ editor types)
quench types                         # editor types (+ tsconfig.json if there's none)
quench rpc <url> | quench rpc | quench rpc rm <chain>     # default RPCs
quench etherscan <key> | quench etherscan | quench etherscan rm          # also: quench blockscout …
quench export [json|md|ts] [--all] [--abi] [--chain x] [--out file]   # addresses for frontends and docs
quench check [--chain x | --rpc url] [--strict] [--json]               # records vs the chain and the build
quench import [<folder|address>] [--dry] [--tx 0x…] [--as Label]      # record contracts deployed some other way
quench upgrade | quench version
```

- Other flags: `--root <dir>` (project folder), `--profile <name>` (Foundry profile; `[profile.quench]` is used when it exists), `--port <n>`, `--host`/`--lan`, `--open`/`--no-open`, `--no-build`, `-v`/`--verbose` (see the README).
- `--chain <name|id>` (default mainnet) and/or `--rpc <url>`. Names are a short list (`NAMED_CHAINS` in `src/chain.ts`: mainnet, base, arbitrum, optimism, linea, polygon, celo and their testnets); any other chain viem knows works by id. With only `--rpc`, the chain comes from `eth_chainId`; with both, they must agree.
- **RPC resolution:** `--rpc` → `foundry.toml` `[rpc_endpoints]` entry for that chain → the one saved with `quench rpc` (`QUENCH_RPC_<id>`) → the chain's public RPC (viem's chain list). A `foundry.toml` entry that needs an unset `${VAR}` falls through to the saved one.
- `--anvil` starts a throwaway anvil: fresh, or a fork of `--chain`/`--rpc` when given. An `--rpc` that points at an anvil is detected via `anvil_nodeInfo` and treated the same way. On anvil: the page gets a built-in wallet backed by anvil's unlocked test accounts (no browser wallet needed), records go to a temp folder that's deleted on exit (on a fork, the real chain's records are shown read-only), and verification is off.
- `--from <address>` is just an address (or an ENS name, resolved on Ethereum, or Sepolia for Sepolia), never a key: the sender impersonated on the simulation fork (`anvil_impersonateAccount`), so access-controlled calls simulate correctly. Without it: `QUENCH_FROM_<chainId>` (from the environment or a `.env`; e.g. the chain's Safe), else the last deployer on record, else a funded placeholder (the plan says which). In the browser, the plan is re-simulated as the connected wallet. A sender without ether for gas is still simulated (its transactions at no fee, as for a Safe), and the plan says how much it has and about how much it needs; sending value it doesn't have is an error.
- **Remote machines:** quench prints the URL and runs until Ctrl-C. It opens a browser only when running locally (not over SSH; `--open`/`--no-open` override). Over SSH it prints an `ssh -N -L <port>:127.0.0.1:<port> <host>` hint, so the page is still served from localhost (a secure context, and the Host check stays on). `--lan` (or `--host 0.0.0.0`) listens on all interfaces instead; then only the URL token protects the API.
- **Builds:** `forge build` runs at startup. quench doesn't watch sources, but it notices when something else rebuilds `out/` and the page offers to rebuild with quench's profile.
- **Chain:** the UI shows the target chain prominently and asks the wallet to switch to it before anything can be signed.
- Installed globally from GitHub while it's under development (`bun add -g github:adraffy/quench`), or from npm for numbered releases (`bun add -g @adraffy/quench`). It needs Bun either way. TypeScript runs directly on Bun; the UI is bundled at startup.

## Architecture

```
forge build ──► out/*.json ──► artifact index (abi, bytecode, metadata, source path)
                                    │
  plan.ts ──► engine (Bun) ◄────────┤◄── deployment store (deployments/<chainId>/…)
                │  units: prompt / deploy / use / at / call / compute
                ▼
        HTTP server (Bun.serve) ◄── polled ──►  browser UI (wallet = signer)
                │
                ├─► RPC (reads, fees, receipts) / anvil fork (simulation)
                └─► forge verify-contract
```

- **Forge is a subprocess.** It has no plugin system and `ffi` points the wrong way (Solidity → shell). We run `forge build` and `forge config --json` (compiler settings, remappings, `rpc_endpoints`, etherscan keys) and read `out/`.
- **The browser is the only signer.** In picker mode the page prepares, signs and hands the hash to the server. In a plan run the server drives: the page polls for the next transaction to sign (`{to, data, value}`), sends it through the wallet and posts the hash back. Either way the server waits for the receipt over RPC and writes the record, so the page can reload. Keys never touch the CLI.
- **viem** for ABI encoding/validation, address prediction, gas/fee math — server and browser.
- **Wallets** via EIP-6963 discovery (Ambire, Rabby, MetaMask, …), with a thin EIP-1193 wrapper (no wallet library). Plans can be sent as one EIP-5792 `wallet_sendCalls` batch when the wallet supports it.

## Deployment method

Default: **CREATE2 via the deterministic deployer** (`0x4e59b44847b379578588920cA78FbF26c0B4956C`).

- Every deploy is a normal contract call, so it works with smart-account wallets (Ambire), which often can't send raw contract-creation txs.
- Addresses are known before signing, so whole sequences can be planned.
- **Default salt = `keccak256(abi.encode(label, version))`**, so the same version of the same code and args lands at the same address on every chain. Overridable with `salt`.
- If there's no record but the predicted address already has code (record lost, or deployed by someone else), that code is provably this deployment (the address commits to the salt and the exact init code, arguments included), so quench **adopts** it: it writes the record instead of sending it again, with the transaction that created it when it can find it (`adopt` in `src/deploy.ts`). The picker offers **Record Label vN**; plans do it automatically.
- Caveat: `msg.sender` in the constructor is the factory. quench warns before signing when a constructor would make the factory the `owner()` or `DEFAULT_ADMIN_ROLE` holder.

Per-deploy option for plain **CREATE** (EOA wallets only; address predicted from nonce).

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
    .pending/          ← sent, not yet recorded (finished on the next start)
    .runs/             ← plan run journals (resume), then their history
```

- Files are never rewritten (except to add verification status), so history is kept and git merges don't conflict. Dot-folders aren't labels.
- **Label** defaults to the contract name. Set it explicitly (`as: "USDC"`) when the same contract is deployed for different purposes, or to keep a stable label across a contract rename.
- **Run journals** record every transaction a plan run sends, so an interrupted run's transactions aren't sent again (see [script.md](script.md#journal-resume)).

### Record

```jsonc
{
  // hardhat-deploy compatible
  "address": "0x…", "abi": [...], "args": [...], "transactionHash": "0x…", "receipt": {...},
  "bytecode": "0x…", "deployedBytecode": "0x…", "metadata": "…",
  // quench
  "quench": "0.0.1",     // the quench version that wrote it
  "label": "PublicResolver", "version": 2,
  "artifact": "src/PublicResolver.sol:PublicResolver",
  "chainId": 1, "block": 21000000, "txIndex": 42, "timestamp": "2026-11-28T11:02:51Z",
  "deployer": "0x…", "method": "create2", "salt": "0x…",
  "proxy": { "kind": "erc1967", "implementation": "0x…", "implementationLabel": "BoxImpl", "implementationVersion": 1, "initializer": "initialize(address,uint256)" },   // optional: an ERC-1967 proxy (its abi is the implementation's)
  // in "proxy": "layout": { "storage": [...], "types": {...} }, solc's storage layout, to check upgrades against
  "upgrades": [{ "from": "0x…", "to": "0x…", "implementationLabel": "BoxImpl", "implementationVersion": 2, "call": "migrate(uint256)", "transactionHash": "0x…", "block": 21000100, "timestamp": "…" }],   // optional: a proxy's upgrades; abi and proxy follow the latest
  "value": "1000000000000000000",   // optional: wei sent to a payable constructor (absent when none)
  "adopted": true,       // optional: recorded from code already at its CREATE2 address
  "imported": { "from": "hardhat-deploy", "file": "deployments/mainnet/Root.json" },   // optional: deployed by something else ("forge", or "address")
  "libraries": { "src/libraries/Stats.sol:Stats": "0x…" },   // optional: the libraries linked in
  "enums": { "Registry.Mode": ["Open", "Allowlist", "Closed"] },   // optional: the members of the enums in abi, from the source it was built from
  "codeHash": "0x…",     // keccak(creation bytecode with the CBOR metadata hash removed)
  "argsEncoded": "0x…",
  "compiler": { "version": "0.8.39+commit.…", "optimizer": { … }, … },
  "verified": { "etherscan": true, "sourcify": false }
}
```

`quench` is the version that wrote the record, not a format version: records written before it was added don't have it and aren't rewritten (a missing field means "before quench stamped its version"). Fields only ever get added, so there's no format version yet; one comes with the first change old readers couldn't handle.

An imported record can lack what couldn't be found: `timestamp` (its `block` is then 0), `method` (a contract created it), `argsEncoded` (its arguments aren't known; `args` is empty) and `compiler`.

The `codeHash` ignores the metadata hash, so editing comments or moving/renaming files doesn't count as a code change. Changing logic or compiler settings does.

### Importing records

`quench import` and the *Deployments* tab's **Import** record deployments quench didn't make (`src/import.ts`):

- **Reading.** hardhat-deploy's and rocketh's files (`deployments/<network>/<Name>.json`, the chain from `.chainId` or `.chain`; `X`, `X_Proxy` and `X_Implementation` become a proxy record and its implementation's), forge's `broadcast/<script>/<chainId>/run-*.json`, or an address. One folder at a time: archived sets of the same contracts would otherwise compete for the latest version.
- **Matching.** The file's `deployedBytecode` must be the code on chain (immutables and the metadata hash aside). Without one (or by address), the build's runtime code is searched for it, with library placeholders standing for any address; those addresses are kept as `libraries`. When only the metadata differs, the record keeps the chain's code, so `quench check` compares like with like.
- **Arguments.** The init code comes from the deployment transaction (its address is recomputed from the sender and nonce, or the CREATE2 salt), and what follows the creation code is the arguments. A file's own are used only when a contract did the creating.
- **Versions** (`src/importplan.ts`, shared with the page) follow deployment order and never put an older contract after a newer record.

### Checking records

`quench check` (and the *Deployments* tab's Status column, via `/api/check`) compares every record with the chain and each label's latest version with the build (`src/check.ts`):

- **Chain:** `getCode` at the address. *On chain* when it equals the record's `deployedBytecode`, where only bytes that are zero in the record may differ (immutables, which the constructor fills in); *missing* when there's no code; *different* otherwise.
- **Build:** the build's `codeHash` for the record's artifact against the record's. *Changed* means deploying now would make a new version; *gone* means the contract isn't in the build. Older versions aren't compared with the build: they're expected to differ.
- Without `--chain` or `--rpc` it checks every chain under `deployments/`, each with its usual RPC. It exits 1 on missing, different or unreadable code; `--strict` adds a changed build.

## Picker mode (no plan)

1. **Contract picker.** Deployable contracts from `out/` (non-abstract, non-empty bytecode), by folder (`lib/`, `test/`, `script/` closed at first) or by file (with `src` / `lib` / `test` / `script` filters). Each shows its deployment count on this chain; libraries have their own icon.
2. **Libraries**, when the contract links any: for each, the salt-0 address (with **Deploy**), its recorded deployments, or any address.
3. **Constructor form generated from the ABI**, one typed field per param, with NatSpec (the contract's under its name, each `@param` under its field):
   - `address` — suggested deployments whose ABI implements the param's interface (`contract IFoo`), all deployments, your wallet, or any address.
   - `uintN` / `intN` — range-checked, with `1.5 ether` / `2 gwei` / `1e18` input.
   - enum — a menu of its members, or a number when their names aren't known.
   - `bool` checkbox, `string` text, `bytes`/`bytesN` hex with length check (+ *Compute from…*: keccak, namehash, text, a number).
   - `T[]` / `T[N]` add/remove rows; `tuple` nested fieldset; `payable` → value field.
4. **Label + version.** Label defaults to the contract name (editable); version defaults to the next unused one. The label's recorded versions are listed, with a history dialog.
5. **Preview** — predicted address, gas, cost, code size (against EIP-170), warnings, downloads. **Deploy** → status → recorded as `<label>/v<N>.json` (or **Record**, when it's already at its CREATE2 address). **Verify** checkboxes.

Details in [picker.md](picker.md).

## Plan mode

A plan is a chain of named units, run in order; each unit's function gets the earlier units' values by key:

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

### Versions instead of matching

Every `deploy` has a label and a version (default `1`). quench looks up `deployments/<chainId>/<label>/v<version>.json`:

| Record for label + version | Code and args | Result |
|---|---|---|
| none | — | **deploy** |
| exists | same | **reuse** |
| exists | different | **error**: shows what changed (code, which args) and asks you to bump the version or switch to `use()` |

Versions are positive integers and **strictly increasing** per label and chain: a version that isn't recorded yet must be higher than every recorded one. After v3, `version: 2` is fine if v2 exists (reuse or error as above), but if v2 was never deployed, it's an error. Gaps (v3 → v5) are allowed.

So deploying a new version is a one-character edit (`version: 2`), and nothing is ever redeployed by accident. Reusing an old deployment after a refactor is explicit: `use("key", "Label")` takes the recorded deployment as-is without checking code.

### Flow

1. **Precheck.** Simulate on an anvil fork as `--from` (else `QUENCH_FROM_<chainId>`, the last deployer, or a placeholder). Errors are printed and quench exits non-zero; the browser never opens. `--dry` is this step plus printing the plan (`--json` for JSON).
2. **Review** in the browser: units, decoded args, dependencies (`depends on token, wallet`), addresses, gas, cost. Prompts are a form; changing one, or connecting a wallet, re-simulates (as that wallet).
3. **Execute.** The plan runs again for real; each transaction waits for the wallet, then its receipt. Each one is compared with the reviewed simulation before it's signed; a difference stops the run. With an EIP-5792 wallet, all of them can go as one batch instead.
4. **Resume** after a failure, Stop, or quench exiting: transactions already sent are replayed from the journal, not sent again.
5. **Verify** deployments that were ticked.

**From a Safe:** with `--from <safe>`, step 3 is **Export for Safe** instead: a Transaction Builder file the owners load, sign and execute in the Safe app. The next simulation finds the Safe's transaction on chain, and **Record** writes the deployments from it.

Details in [script.md](script.md).

## Verification

`forge verify-contract <addr> <path:Name> --chain <id> --constructor-args <hex> --compiler-version … --num-of-optimizations …` using settings from the record, so it matches the build. Etherscan v2 (one key for all chains: `quench etherscan <key>`, `ETHERSCAN_API_KEY`, or `foundry.toml`), Sourcify (no key), and Blockscout (`--verifier-url` from Blockscout's chain registry, or `QUENCH_BLOCKSCOUT_<chainId>`; with `BLOCKSCOUT_API_KEY`, Blockscout's API host for the explorers they run). Runs async; status shown in the UI and written to the record. Unverified deployments can be verified later from the *Deployments* tab. Solar builds can't be verified yet; a `[profile.quench]` with solc works around it.

## Stack

- Bun (runtime, server, UI bundling), TypeScript, viem.
- UI: React 19, Tailwind v4, shadcn/ui, lucide icons; bundled by Bun when quench starts (no build step, no Vite).
- No database: state is the deployment store (records, pending, run journals) plus in-memory server state.

## What's next

Fixes and gaps:
- **Import by address without the source**: take the ABI of code this build doesn't have from Sourcify or an explorer.

Features:
- **Transparent proxies** (OpenZeppelin v5's, with their ProxyAdmin): deploying and upgrading them, next to the UUPS and ownable proxies quench already handles.
- **Live values in the Storage tab** for a deployed record: each slot's value read from the chain.
- **Propose to the Safe directly** (Safe Transaction Service) instead of downloading a Transaction Builder file; needs an owner's signature in the browser.
- **Export-as-plan** from the picker: a starter `deploy/x.ts` from what was deployed.
- **A hardhat-deploy format for `quench export`**: the latest version per label in hardhat-deploy's layout (`deployments/<network>/<Name>.json`), for tools that read it.

Infrastructure:
- **`--compile` single binary**: needs the UI bundle and CSS built ahead of time.

Revisit (non-goals today): running one plan on several chains.
