<p align="center">
  <img src="ui/icon.svg" width="128" height="128" alt="quench icon">
</p>

# quench

[![CI](https://github.com/adraffy/quench/actions/workflows/ci.yml/badge.svg)](https://github.com/adraffy/quench/actions/workflows/ci.yml)

Browser-signed deployments for [Foundry](https://getfoundry.sh) projects. Run one command in a forge repo, open the URL, connect a wallet, pick a contract, fill in its constructor, deploy. Or write a [deployment plan](#deployment-plans) in TypeScript, review its simulation in the browser, and execute it one signature at a time.

- No private keys on the command line: your browser wallet signs.
- Typed constructor forms generated from the ABI, with NatSpec beside each field and a live preview of the predicted address, gas, cost (optionally in USD) and code size.
- Linked libraries handled for you: deployed where `forge script` puts them, and linked in the picker and in plans.
- Upgradeable contracts behind an ERC-1967 proxy (UUPS, or one with an owner), with its initializer, and upgrades of them, from the picker or a plan; the proxy is your build's, or one quench bundles and verifies.
- Each contract's source, ABI and storage layout one click away.
- ENS names wherever an address goes (`vitalik.eth`), in the form, in prompts and in plan arguments.
- Deployment plans: named steps that feed into each other, simulated on a fork first, resumable if interrupted.
- Download the transaction data, init code, constructor args, forge artifact or standard JSON input for any deployment.
- Every deployment is recorded under a label and version in `deployments/<chainId>/<label>/v<N>.json`, can be exported as JSON, TypeScript or Markdown for frontends and docs, and checked against the chain (`quench check`).
- Selectors, ERC-165 interface ids, event topics and errors in your build can be searched, in the page and with `quench find`. `quench sizes` and `quench pragmas` report code sizes and Solidity versions.
- Contracts deployed some other way can be imported: from hardhat-deploy or forge broadcast files, or by address (`quench import`).
- Checks before you sign: costs including rollup L1 fees, and a warning when CREATE2 would make the factory a contract's owner.
- Optional verification on Sourcify, Etherscan or Blockscout via `forge verify-contract`.
- `--anvil` for a throwaway local chain (or fork) with built-in test accounts.

Status: early, but both modes work end to end. See [docs/plan.md](docs/plan.md) for the design and what's next.

## Requirements

- [Bun](https://bun.sh) 1.2 or newer
- [Foundry](https://getfoundry.sh) (`forge`, `anvil`)

## Install

quench is under active development, so install it from GitHub to get the latest changes and fixes:

```sh
bun add -g github:adraffy/quench   # install
quench upgrade                     # update to the latest commit on main
quench version                     # show which version (and commit) you're running
bun remove -g @adraffy/quench      # uninstall
```

Update with `quench upgrade`.

Numbered releases are on npm, less often: `bun add -g @adraffy/quench`. `quench upgrade` then updates to the latest release instead. To switch from one to the other, run the other install command.

If `quench` isn't found after installing, add Bun's global bin folder to your `PATH`: `export PATH="$HOME/.bun/bin:$PATH"`.

quench runs its TypeScript directly with Bun, so there's no build step: the web UI is bundled when quench starts.

## Usage

Run inside a Foundry project (any folder under one with a `foundry.toml`):

```sh
quench --anvil                 # throwaway local anvil; no wallet needed
quench --chain sepolia         # a real chain, signed by your browser wallet
quench --anvil --chain base    # throwaway anvil fork of a real chain
quench --rpc http://…          # any RPC; an anvil RPC is detected automatically
```

quench runs `forge build`, prints a URL with an access token, and opens it in your browser (unless you're on SSH). It runs until Ctrl-C.

| Option | |
|---|---|
| `--chain <name\|id>` | Target chain. Default: mainnet. By name: `mainnet` (`ethereum`), `base`, `arbitrum` (`arb`), `optimism`, `linea`, `polygon`, `celo`, and the testnets `sepolia`, `base-sepolia`, `arbitrum-sepolia`, `optimism-sepolia`, `linea-sepolia`, `polygon-amoy`, `celo-sepolia`. Any other chain by id (e.g. `100`), with `--rpc` if quench doesn't know it. |
| `--rpc <url>` | RPC URL. Default: the chain's entry in `foundry.toml` `[rpc_endpoints]`, else the one saved with `quench rpc`, else its public RPC. |
| `--anvil` | Start a throwaway anvil: fresh, or a fork of `--chain`/`--rpc`. |
| `--lan` | Listen on all interfaces and print this machine's LAN URL (e.g. `http://192.168.1.20:4321`). |
| `--host <addr>` | Interface to listen on. Default: `127.0.0.1`. |
| `--port <n>` | Port. Default: 4321, or the next free one. |
| `--open` / `--no-open` | Open the browser. Default: yes, unless running over SSH. |
| `--root <dir>` | Project folder. Default: nearest `foundry.toml` upward. |
| `--profile <name>` | Foundry profile to build, deploy and verify with. Default: `$FOUNDRY_PROFILE`, else `[profile.quench]` if `foundry.toml` has one. |
| `--no-build` | Skip `forge build` (the page's rebuild button then just reloads `out/`). |
| `-v`, `--verbose` | Show forge's full build output. By default quench prints a one-line summary (files compiled, warning and lint counts). |

### Default RPCs

Public RPCs are rate-limited. Save your own once, for every project:

```sh
quench rpc https://eth-mainnet.g.alchemy.com/v2/<key>   # asks it for its chain id, saves it for that chain
quench rpc https://… --chain sepolia                    # the same, refusing a URL that serves another chain
quench rpc                                              # list saved RPCs (keys hidden)
quench rpc rm sepolia                                   # forget one (id or name)
```

They're saved as `QUENCH_RPC_<chainId>` in quench's global `.env` (see [Settings](#settings)), so a shell variable or the project's `.env` can override them. A `foundry.toml` `[rpc_endpoints]` entry for the chain still wins, unless it uses a `${VAR}` that isn't set. quench won't save an anvil fork (it reports the forked chain's id).

### Foundry profiles

If `foundry.toml` has a `[profile.quench]`, quench uses it for everything it runs (`forge build`, `forge config`, `forge verify-contract`, the standard JSON download); `--profile` or `FOUNDRY_PROFILE` pick another. A profile only overrides the keys it sets, so this is a small way to deploy with different settings than you develop with. For example, to develop with Solar but deploy solc builds that can be verified:

```toml
[profile.default]
solc = "solar"

[profile.quench]
solc = "0.8.39"
```

### On anvil

With `--anvil`, or an `--rpc` that points at an anvil:

- The page connects to a built-in wallet backed by anvil's unlocked test accounts (pick one in the header).
- Records go to a temp folder that is deleted when quench exits, never to `deployments/`. On a fork, the real chain's records are shown read-only, since those contracts exist on the fork too.
- Verification is off.

### On another machine

quench listens on `127.0.0.1` by default. To use it from another computer, either:

- **SSH tunnel** (recommended). quench prints the command when it detects SSH:
  `ssh -N -L 4321:127.0.0.1:4321 <server>`, then open the printed URL on your machine.
- **`--lan`** to listen on the network and print the LAN URL. Anyone who can reach the port *and* has the URL (it contains the token) can use it. Over plain `http://` on a LAN address the page isn't a "secure context", so some wallets may refuse to connect; the SSH tunnel avoids that.

## The picker

With no plan, quench opens the picker: choose a contract on the left, fill in its constructor, check the preview, and deploy. Your wallet signs; quench waits for the receipt and writes the record ([Deployments](#deployments)).

### The contract list

The list on the left shows every deployable contract, by folder (the default) or by file, with a search box. Contracts have a blue file icon and libraries a brown book. In the folder view, a top folder with no `src` contracts (`lib/`, `test/`, `script/`) starts closed; in the file view, `src` / `lib` / `test` / `script` filters appear when more than one of them has contracts. Drag the line between the list and the page to make it wider (double-click resets it). The view, the open folders, the filters and the width are remembered in your browser.

### The form

- **NatSpec** comments show where they help: the contract's `@title`, `@notice` and `@dev` under its name, the constructor's above its form, and each `@param` under its field (line breaks kept, `` `code` `` in monospace).
- **Constructor arguments** get a field per parameter, checked as you type. Numbers take `123`, `1e18`, `1.5 ether`, `2 gwei` or `0x…`; a `bytes32` has *Compute from…* (keccak256, namehash, text, or a number). A payable constructor also gets a **Value** field.
- An **enum** is a menu of its members, such as `Allowlist (1)`. The names come from your source files. If a file is missing or was edited since the build, the field takes the number instead.
- Address fields suggest earlier deployments, filtered by interface when the parameter is typed (e.g. `IERC20 token`).
- The *Record* section sets the label and version, and the salt or CREATE for the creation method (see [Deployments](#deployments)).

### ENS names

Under a contract's name, quench says whether you could give it an ENS primary name after deploying it, by the rules of [ENSv2 reverse resolution](https://docs.ens.domains/ensv2/reverse-resolution):

- **Nameable via Ownable** (it has `owner()`), **IContractNamer** (`isContractNamer(address)`) or **AccessControl** (`hasRole`: the default admin, or `ENS_NAMER_ROLE`).
- **Contract is not nameable**: it has none of them, so only the contract itself could set its name. It deploys all the same.

This comes from the ABI alone, so it doesn't say who the owner is. Libraries don't get the line, nor does a contract with none of these and a `fallback` function (a proxy, for example), since the ABI can't tell.

### The preview

The preview updates as you type: the predicted address, gas, fee and cost (with the rollup L1 fee, and in USD; see [Costs](#costs-in-usd)), any warnings (such as the [CREATE2 ownership check](#deployments)), and:

- **Code size**: how big the deployed code would be, against the 24,576-byte limit ([EIP-170](https://eips.ethereum.org/EIPS/eip-170)), also shown on the line under the contract's name; it turns amber from 90% and red over. Over a limit (or the init code over 49,152 bytes, [EIP-3860](https://eips.ethereum.org/EIPS/eip-3860)), the simulation fails and quench says why; a chain that allows more code only gets a warning.
- **Download** (above the Deploy button) saves:
  - **Transaction data**: exactly what the wallet will send (salt + init code for CREATE2).
  - **Init code**: creation bytecode + ABI-encoded constructor args.
  - **Constructor args**: ABI-encoded.
  - **ABI**: the contract's ABI as JSON.
  - **Forge artifact**: the contract's `out/…json` (ABI, bytecode, metadata).
  - **Standard JSON input**: the solc input for verifying anywhere, from `forge verify-contract --show-standard-json-input`.

### Libraries

A contract that calls a library's `external` or `public` functions is linked to a deployed copy of that library. (A library of `internal` functions is copied into the contracts that use it, so there's nothing to deploy, and quench doesn't list it.)

- **Deploying a library** works like any contract, but it goes where `forge script` puts libraries: CREATE2 with salt 0. Its address depends only on its code, so it's the same on every chain, and a library someone else deployed that way is found too.
- **A contract that links libraries** gets a *Libraries* section with one choice per library: the address it would have at salt 0 (with **Deploy** when it isn't on this chain yet, which then links it), each recorded deployment of it (flagged when it was built from other code than the current build), or any other address. The default is the salt-0 address once it has code, else the newest record built from the same code that's on this chain.
- The record lists the libraries linked in (`"libraries": { "src/libraries/Stats.sol:Stats": "0x…" }`), and verification passes them to `forge verify-contract --libraries`.
- **Deploy all**, when more than one is missing (or one needs another that's missing), deploys them all: as one batch when the wallet supports it ([EIP-5792](https://eips.ethereum.org/EIPS/eip-5792)), else one by one. A library that links other libraries is handled the same way, the inner ones first.
- **In a plan**, deploy the library as a unit, then the contract that links it: `.deploy("stats", "Stats").deploy("ledger", "Ledger", [250])`. The library goes to salt 0 and the next unit finds it there (and depends on it). `{ libraries: { Stats: address or handle } }` names one explicitly.

### Behind a proxy

Tick **Behind an ERC-1967 proxy** under *Proxy* in the *Record* section to deploy an upgradeable contract: the contract is the implementation, recorded as `<label>Impl`, and the label goes to an ERC-1967 proxy pointing at it, which calls an initializer (chosen in the *Initializer* section, `initialize` by default; its NatSpec and `@param` docs show with it) instead of a constructor. Two steps, each with its own preview:

1. **The implementation**, unless one with this build's code is already on chain (then it's reused).
2. **The proxy**, which can only be simulated once its implementation exists.

**Two kinds of proxy**, by who has the upgrade function:

- **UUPS**: the implementation has it (`upgradeToAndCall`), and decides who may call it. This is the default when the contract has one.
- **Ownable**: the proxy has it, along with an owner (`owner()`, `transferOwnership(address)`) who is the only one who can call it. The contract needs no upgrade code, so this is the default for any other. Give the owner's address; the zero address is refused.

An ownable proxy answers `owner()`, `transferOwnership(address)` and `upgradeToAndCall(address,bytes)` itself. If the contract has the same functions, its own can't be called through the proxy, and quench warns: a contract with an owner of its own is better off with UUPS. Since `owner()` answers, any contract behind an ownable proxy is [nameable in ENS](#ens-names) by the proxy's owner.

The proxy's record has the implementation's ABI (so its address works as the contract everywhere: suggestions, exports, plans) and a `proxy` field: which implementation, the call it made, and an ownable one's first owner. An ownable proxy's own functions are in the ABI too. The Deployments tab shows it as `ERC1967Proxy → BoxImpl v1`.

A UUPS proxy is your build's `ERC1967Proxy` when it has one (OpenZeppelin's, say; forge only builds a `lib/` contract something imports), else a minimal one bundled with quench ([vendor/erc1967](vendor/erc1967)), with the same constructor. An ownable proxy is always quench's `OwnableProxy`, from the same folder; its constructor takes the implementation, the owner and the initializer call, like hardhat-deploy's `EIP173Proxy`. quench verifies its own from a copy of that folder, so Etherscan, Sourcify and Blockscout all work.

**Upgrading.** Pick the new contract (`BoxV2`) and tick **Behind an ERC-1967 proxy**. When proxies are on record, choose **Upgrade a proxy** (and which one) or **Deploy a new proxy**. Upgrading is the default when the label is already a proxy, or, with no label typed, when the contract's name extends one (`Box` for `BoxV2`). Again two steps:

1. **The implementation**, recorded as the next `BoxImpl` version (or reused, if one with this build's code is on chain).
2. **The upgrade**: the proxy's `upgradeToAndCall` (on the current implementation for UUPS, on the proxy itself for an ownable one), optionally calling a function on the new one as it switches (*Call on upgrade*, none by default; a reinitializer, say). With no call, an implementation that only has `upgradeTo` works too.

**The storage layout is checked first.** The new implementation has to read the proxy's storage the way the old one wrote it. Every old variable must stay at its slot and offset, with a type stored the same way.
- **Allowed:** new variables after the old ones, in a `__gap`, or in a slot's unused bytes; and new fields at the end of a struct held in a mapping or an array.
- **Blocked:** a moved, removed or retyped variable. The check runs before the implementation is deployed. Tick **Upgrade anyway** only if the change is intended (the call on upgrade migrates the data, say).
- **Warned only:** a renamed variable.

The proxy's record keeps the layout it follows (from deploy, then from each upgrade). Records from before that are checked against the old implementation's code in your build.

The proxy keeps its address, label and version. Its record takes the new implementation's ABI and `proxy` field, and lists each upgrade under `upgrades` (from, to, the call, the transaction). If the proxy already points at this build's code, there's nothing to upgrade. A proxy keeps its kind. Transparent proxies (with a ProxyAdmin) aren't supported yet.

In a plan, `.upgrade("box", "Box", "BoxV2", { call: "migrate", args: [5] })` does the same (see [docs/script.md](docs/script.md)).

### Source, ABI and storage

**Showing files.** When the browser is on the machine quench runs on, click the contract's name (it highlights on hover) to show its `.sol` file in Finder, Explorer or your file manager, or the project's name at the top left to show the project folder. A **Show file** button does the same for the file you're reading in Source and a deployment's record file, and **Show** for the folders in the (i) dialog. None of this is offered to a browser on another machine, including one reached through an SSH tunnel.

**Source** lists every file compiled for the contract, from the compiler metadata: its own file, the project files it imports, and libraries. Click one to read it. A file edited since the last build is flagged, since the deployed code won't match it until you rebuild.

**ABI** lists the constructor, write and read functions, events and errors with their parameter names, selectors (event topics) and NatSpec comments. Copy it as JSON or in the human-readable format viem and ethers take, or download it.

**Storage** shows the contract's storage layout: each state variable's slot, its offset and size within the slot, and its type. Variables packed into one slot are grouped, with a bar showing where each sits in the slot's 32 bytes, and an inherited variable says which contract declares it. The layout comes from `out/` when `foundry.toml` has `extra_output = ["storageLayout"]`, else from `forge inspect`, which reads the sources as they are now (so an edit since the build is flagged). Storage in ERC-7201 namespaces isn't part of solc's layout, so it doesn't appear.

## Deployment plans

A plan is a TypeScript file of named **units** that run in order. Each unit's function gets the values of the units before it, so one step's output feeds the next:

```ts
// deploy/example.ts (trimmed; the full one is in test/example)
import { parseEther, plan } from "quench";

export default plan()
	.prompt("symbol", "string", { default: "EX" })
	.deploy("token", "Token", ({ symbol, wallet }) => ["Example", symbol, 18, parseEther("1000000"), wallet])
	.deploy("vault", "Vault", ({ token, wallet }) => [token, wallet, parseEther("1000")])
	.call("fund", async ({ token, vault }) => {
		await token.approve(vault, parseEther("100"));
		await vault.deposit(parseEther("100"));
	})
	.compute("held", ({ vault }) => vault.totalDeposits());
```

```sh
quench new deploy/example.ts                    # start a plan (+ editor types)
quench deploy/example.ts                        # simulate, then review and execute it in the browser
quench deploy/example.ts --dry                  # simulate and print the plan, then exit
quench deploy/example.ts --dry --set symbol=EXX # a value for a prompt
quench deploy/example.ts --json                 # the plan as JSON (CI)
quench deploy/example.ts --dry --from 0xabc…    # simulate as this sender, an address or ENS name (see below for the default)
quench types                                    # editor types for plans you already have
```

- **Editor types.** `quench new` and `quench types` write `.quench/quench.d.ts` from your build. When the project has no `tsconfig.json`, they create one that maps `import … from "quench"` to those types. That makes your editor check contract names, arguments and methods, with no `node_modules`. `quench types` covers the folders that already hold plans (or `deploy/`), and suits a fresh clone or plans you wrote by hand. An existing `tsconfig.json` is never edited: they print the line to add. Both add `.quench/` to an existing `.gitignore`, and every quench run refreshes the types.

- **Simulate.** quench first runs the plan on an anvil fork of the target chain, so nothing is sent. Errors (a version mismatch, a revert, a bad argument) stop with the unit and line, and quench exits without opening the browser. A sender without enough ether is still simulated; the plan says how much it has and about how much it needs.
- **Sender.** In the terminal, a plan is simulated as `--from`, else `QUENCH_FROM_<chainId>` (see [From a Safe](#from-a-safe)), else the last deployer on record, else a funded placeholder. In the page, connecting a wallet simulates it again as that wallet (a Safe stays the sender).
- **Review.** The page shows each unit, what it deploys or sends, what each transaction emitted in the simulation (its events, decoded), gas and cost, and a graph of which units feed which. Prompts are a form; changing one, or connecting a wallet, simulates again.
- **Execute.** Each transaction goes to your wallet in order, and is checked against the plan you reviewed before you're asked to sign. Deployments are recorded as they confirm. A wallet that supports [EIP-5792](https://eips.ethereum.org/EIPS/eip-5792) can take the whole plan as one batch.
- **Resume.** If a run stops part-way, the next run doesn't send what was already sent.
- **Versions.** A `deploy` is reused when the recorded version has the same code and arguments; if they differ, the plan stops and says what changed. Bump `version` in the plan to deploy a new one, or click **Deploy as v2** in the page (also offered on a reused deploy, to deploy a fresh one); a version set in the page lasts until quench exits.

### From a Safe

To deploy from a multisig, simulate the plan as the Safe:

```sh
quench deploy/example.ts --chain base --from 0xYourSafe
```

quench recognizes the Safe (it shows its owners and threshold) and simulates the plan as the Safe would run it. Nothing is signed in the browser. Instead:

1. **Export for Safe** downloads the plan as one batch for the Safe app's *Transaction Builder* (raw calls, in order; deployments go through the CREATE2 deployer, so their addresses are the ones you reviewed).
2. In the Safe app, load the file in the Transaction Builder, then have the owners sign and execute it.
3. Run quench again (or click **Simulate again**). It finds the Safe's transaction and shows the plan as executed by the Safe. Click **Record** to write the deployments, with that transaction and the Safe as deployer.

Run quench with the same sender each time: the export is noted in the plan's journal (`deployments/<chainId>/.runs/`) for that sender. To skip `--from`, name each chain's Safe in your `.env` (the project's, or quench's global one):

```sh
QUENCH_FROM_1=0xYourMainnetSafe
QUENCH_FROM_8453=0xYourBaseSafe
```

`QUENCH_FROM_<chainId>` is the default sender for plans on that chain, Safe or not; `--from` overrides it (and without either, the last deployer on record, else a funded placeholder). Both take an ENS name too (`--from treasury.example.eth`), resolved like names in arguments. CREATE deployments can't go through a Safe.

[docs/script.md](docs/script.md) covers writing plans: every unit, contract handles, editor types, batches and resuming.

Try it with `bun run try test/example/deploy/example.ts --anvil` from a checkout of quench.

## ENS names

Type an ENS name where an address goes, and quench shows the address it resolves to under the field. Names are resolved by quench when it prepares the transaction, and records keep the address, not the name. The other way round, the connected wallet shows its primary name in the header when it has one.

- Names are looked up on Ethereum (on Sepolia when you deploy to Sepolia), using the RPC quench would use for that chain (`foundry.toml`, `quench rpc`, or the public one).
- On Ethereum, Sepolia and a fresh anvil, a name means its ETH address, and a primary name is the one set for Ethereum. On another chain, quench asks for the name's address on that chain ([ENSIP-11](https://docs.ens.domains/ensip/11)) and falls back to its default EVM address ([ENSIP-19](https://docs.ens.domains/ensip/19)).
- A name with no address is an error on its field.

## Deployments

Each deployment is saved as `deployments/<chainId>/<label>/v<N>.json`. The record is a superset of a [hardhat-deploy](https://github.com/wighawag/hardhat-deploy) record (`address`, `abi`, `args`, `transactionHash`, `receipt`, `bytecode`, …) plus quench's fields (the quench version that wrote it, label, version, salt, method, linked libraries, code hash, compiler settings, verification status).

- **Label** defaults to the contract name. **Version** defaults to the next one; versions must increase.
- Deploys go through the CREATE2 deterministic deployer by default, with salt `keccak256(abi.encode(label, version))`, so the address is known before signing. The **Salt** field takes another one. Plain CREATE is available too (under *Creation Method* in the *Record* section), for EOA wallets.
- With CREATE2, `msg.sender` in the constructor is the deployer contract, not you. If a constructor sets `owner = msg.sender` (Ownable) or grants itself `DEFAULT_ADMIN_ROLE` (AccessControl), the factory would own the contract and nobody could use its admin functions. quench checks before you sign, in the preview and in plans, and warns: pass the owner as an argument, or deploy with CREATE.
- If the contract is already at its CREATE2 address but there's no record (records not committed, or someone else deployed the same version), quench recognizes it: the address proves it's the same code and arguments. The picker offers **Record** instead of **Deploy**, and plans record it without sending anything.

Commit the `deployments/` folder to keep the records.

Once you've signed, quench (not the page) waits for the transaction and writes the record, so you can switch views or reload. A deployment that's still confirming is saved in `deployments/<chainId>/.pending/` until it's recorded; if quench stops first, it finishes recording it the next time it starts.

### Importing deployments

Contracts that quench didn't deploy can be recorded too. Then they can be exported, checked, upgraded, picked for address arguments and used in plans like the rest. Use **Import** on the *Deployments* tab, or:

```sh
quench import                               # the folders with deployments in this project
quench import deployments/mainnet --dry     # what would be recorded, and why anything is left out
quench import deployments/mainnet           # hardhat-deploy or rocketh (the folder says its chain)
quench import broadcast/Deploy.s.sol/8453   # forge script --broadcast
quench import lib/ens-contracts/deployments/mainnet      # any other folder
quench import 0x… --chain base              # one contract, by its address (--as <label>, --tx <hash>)
```

- In the page, **Another folder** takes a path. When the browser is on the machine quench runs on, **Choose…** opens the system's folder dialog.
- The files aren't changed. The chain decides what's true: a file's code has to be the code at its address, and the constructor arguments, block and deployer are read from the deployment transaction.
- **Versions** follow the order of deployment: a new label starts at v1, and a label with records goes on from its latest. A contract deployed before that latest record is left out, since a higher version would make it look like the newest. Import it under another label (in the page, or with `--as` for an address).
- The code doesn't have to be in your build. hardhat-deploy's files bring their own ABI, so older contracts are recorded too; only verifying them needs a build with their code. forge's files have no ABI, so there the build must have the same code.
- **By address**, your build must have the contract's code (its metadata aside). A proxy comes with its implementation. quench looks for the deployment transaction, which needs an RPC with old state; otherwise pass its hash. Without it, the contract is recorded with its constructor arguments unknown.

### Exporting addresses

For a frontend or your docs, export the addresses: each label's latest version, every chain under `deployments/`:

```sh
quench export                                 # JSON on stdout: { chainId: { Label: { address, version, contract, block, transactionHash } } }
quench export ts --out src/deployments.ts     # export const deployments = { 1: { Token: "0x…" } } as const
quench export ts --abi --out src/contracts.ts # …plus export const abis = { Token: [...] } as const
quench export md --out DEPLOYMENTS.md         # a table per chain, with explorer links
quench export json --all --chain base         # every version, one chain
```

The *Deployments* tab's **Export** menu downloads the same files for the chain you're on.

### Checking records against the chain

`quench check` reads the code at every recorded address and compares it with the record. It also compares each label's latest version with your build:

```sh
quench check                  # every chain under deployments/
quench check --chain base     # one chain (or --rpc <url>)
quench check --strict         # also fail when the build has different code than the latest version
quench check --json           # for scripts
```

```
  Base (8453)  https://mainnet.base.org/
    ✓ Token v2     0x5FbDB2315678afecb367f032d93F642f64180aa3  on chain
    ! Vault v1     0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512  on chain · the build has different code for Vault; deploying would make v2
    ✗ Registry v1  0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0  no code at this address
```

For a proxy, it also reads the implementation it points at: `✗ … points at 0x…, not the recorded implementation` means it was upgraded outside quench.

It exits with 1 when an address has no code, has different code (immutables aside), can't be read, or is a proxy pointing elsewhere, so it can run in CI. The *Deployments* tab shows the same as a **Status** column.

## Selectors, sizes and pragmas

These commands read your build. They need no wallet or RPC, and nothing is sent anywhere unless you pass `--online`. All of them take `--json`.

```sh
quench interfaces                      # every interface, with its ERC-165 id
quench find 0x9061b923                 # a selector, interface id or event topic
quench find 0xa9059cbb0000…            # calldata or revert data: by its selector
quench find resolver ierc20            # names, in any case; several searches at once
quench find "transfer(address,uint)"   # a signature: hashed even when it isn't in the build
quench find 0x08c379a0 --online        # not in the build? ask a public signature database
quench sizes                           # code size and room left under the limit, biggest first
quench sizes --strict                  # fail when a contract is over (for CI)
quench pragmas                         # the version each file asks for, and the solc it was compiled with
```

- An **interface id** is what `type(I).interfaceId` gives in Solidity: only the functions the interface declares itself, not the ones it inherits. The build doesn't say which those are, so quench reads the interface's source. If that was edited since the build, no id is shown.
- `quench find` exits with 1 when something isn't found. Outside a Foundry project it can still hash a signature or search online.
- **`--online`** asks [Sourcify's signature database](https://docs.sourcify.dev/docs/repository/signature-database/) (which includes 4byte.directory's), or 4byte.directory if that's down. It only sends the selector or topic, and only when your build doesn't have it. Signatures made up to collide are left out.
- `quench sizes` and `quench pragmas` cover your own files; `--all` adds libraries (and, for sizes, tests).

In the page, the **Selectors** tab lists the same interfaces, functions, events and errors, with the contracts that have each one (click one for its ABI). Click an interface for its functions, or **Copy ABI** for its ABI as JSON. When nothing in the build matches a selector or topic, **Search online** looks it up.

## Verification

Tick *Verify after Deploy* (for a plan: *Verification* in the summary), or use the buttons in the *Deployments* tab. quench runs `forge verify-contract` with the compiler settings and constructor arguments saved in the record.

- **Sourcify** needs no key.
- **Etherscan** needs an API key (one Etherscan v2 key works on every chain).
- **Blockscout** works without a key on many chains, but the main explorers Blockscout runs (Ethereum, Base, Arbitrum and others) are now behind a Cloudflare check that refuses scripts. With a Blockscout API key, quench verifies through [Blockscout's API](https://docs.blockscout.com/devs/verification/foundry-verification) instead. Get one at [dev.blockscout.com](https://dev.blockscout.com); there's a free plan, which doesn't cover every chain (Base, for one). The key is only used for explorers Blockscout runs. quench finds the chain's explorer in [Blockscout's chain list](https://chains.blockscout.com) (including self-hosted ones, like OP's); set `QUENCH_BLOCKSCOUT_<chainId>` (in quench's global `.env`, say) to use your own instance.
- None of them can verify contracts built with **Solar** yet; quench says so instead of offering to verify. Deploy a solc build with a [profile](#foundry-profiles).

When one fails, **why?** next to it shows the reason and forge's output.

The easiest way to add a key is `quench etherscan <key>` or `quench blockscout <key>`, or the **Settings** dialog (gear icon). Both save it to quench's global `.env` (see [Settings](#settings)), for all projects. Without a key, the command shows the one in use (masked) and where it comes from; `rm` forgets it.

A new key is tried before it's saved, with one small request to that service: a key it doesn't recognize isn't saved. **Check** in Settings, or the command without a key, tries the one in use and shows what's left of its quota. A Blockscout plan may not cover every chain: Settings checks the chain you're on, and `quench blockscout --chain base` checks another.

quench looks for `ETHERSCAN_API_KEY` and `BLOCKSCOUT_API_KEY` in, from highest priority:

1. your shell environment
2. the project's `.env` (next to `foundry.toml`, wherever you run quench from)
3. quench's global `.env` (see [Settings](#settings)), for a default across projects
4. for Etherscan, an `[etherscan]` entry in `foundry.toml`

The startup banner says which Etherscan key it's using.

Any variable in those `.env` files is available to quench and forge, so the global file also works for RPC keys referenced as `${VAR}` in `foundry.toml`.

## Costs in USD

Previews and plans also show the cost in USD, for ETH and the other common gas tokens (POL, CELO, BNB, AVAX, xDAI, MNT). Prices come from Coinbase's public spot price (CoinGecko as a fallback): free, no account or key, cached for a minute. Testnets and anvil use the mainnet token's price. Turn it off in **Settings**; then quench makes no price requests.

Costs are gas × the current fee, plus the L1 data fee on rollups: what the rollup charges for posting the transaction to Ethereum. quench recognizes OP-stack chains (Base, OP, Celo, …) and Arbitrum chains by the fee contract each keeps at a fixed address, so this works on any of them, not only the named ones. (On an anvil fork of Arbitrum it can't be estimated, since anvil doesn't run Arbitrum's built-in contracts; nor on a fork of Linea, whose blocks are then anvil's, without Linea's costs.) On Linea, the data cost is part of the priority fee, which grows with the transaction's compressed size; quench shows it the same way, as Linea's own estimate (`linea_estimateGas`) where the transaction can run on the chain as it is, and otherwise estimated from the transaction's size.

## When out/ changes

quench loads your contracts from `out/` when it starts. If something else rebuilds them while it runs (`forge build`, `forge test` or `forge clean` in another terminal), the page keeps deploying the build quench loaded, which no longer matches your sources. quench checks `out/` every couple of seconds; when a contract in `src/` has different bytecode, the page and the terminal say which ones. Click **Rebuild** to run `forge build` with quench's profile and use the new artifacts (with `--no-build`, **Reload out/** just reads `out/` again). A plan is simulated again after a rebuild, and a plan simulated before it can't be run.

The page also says when quench stops responding, or was restarted (open the new URL it prints).

## Settings

The **Settings** dialog (gear icon) sets the Etherscan and Blockscout keys, turns USD prices on or off, and picks the block explorer that address and transaction links open: Etherscan (with its sister sites, like Basescan) or Blockscout. A chain that lacks the one you pick uses the explorer it has, and `QUENCH_BLOCKSCOUT_<chainId>` sets your own Blockscout for links too. The sun/moon button switches between light and dark (it follows your system until you pick).

Settings are saved for all projects in quench's global folder: `$QUENCH_CONFIG_DIR` when set, else `$XDG_CONFIG_HOME/quench/`, else `~/.config/quench/`. Secrets go in its `.env` (owner-only permissions: API keys, RPCs saved with `quench rpc`, anything else you add), preferences in `settings.json`. Variables in that `.env` are available to quench and forge in every project, below the shell and the project's own `.env`.

The header shows the project's folder name. The **(i)** button shows the quench and Foundry versions in use, the compiler, and where the project, RPC, records and settings are.

## Development

```sh
bun install
bun run try --anvil              # run your checkout on the example project, on a throwaway anvil
bun run try --chain sepolia      # …or on a real chain, with your browser wallet
bun run try test/example/deploy/example.ts --anvil         # the example plan, executed from the browser
bun run try test/example/deploy/example.ts --anvil --dry   # …or just simulated
bun run try test/example/deploy/libraries.ts --anvil --dry # a plan that deploys a library and links it
bun run try test/example/deploy/proxy.ts --anvil --dry     # a plan that deploys Box behind a proxy
bun run try test/example/deploy/ownable.ts --anvil --dry   # …Counter behind a proxy its owner can upgrade
bun run try test/example/deploy/upgrade.ts --anvil --dry   # …Box behind a proxy, then upgraded to BoxV2
bun test                         # unit, anvil and browser tests (needs forge and anvil; Chrome, except on macOS)
bun run test:browser             # …only the ones that drive the page in a browser
bun run check                    # typecheck
```

CI runs `bun run check` and all the tests (the browser ones as a job of their own) on every push to `main` and on pull requests; the tests use local anvil only, no public RPCs.

`bun run try` runs quench on the example Foundry project in [`test/example`](test/example): a token, a vault that takes an `IERC20`, a registry (bytes32, enum, string[]), a payable splitter (array of structs), a counter and its factory in one file, another `Counter` in `src/legacy/` (same name, so it's picked by its full name), a treasury that sets `owner = msg.sender` (quench warns that CREATE2 would make the factory its owner), a ledger that uses an internal library (`Percent`) and links an external one (`Stats`), a box meant to sit behind a proxy (`Box`, UUPS) and its upgrade (`BoxV2`), and a test helper in `test/` (`Rejector`). Any quench flags go after it. With no `--anvil` or `--chain` it uses quench's default chain, mainnet. Restart after editing quench's code (the UI is bundled at startup). Records from real chains go to `test/example/deployments/`, which git ignores.

Design notes in [docs/](docs): [plan.md](docs/plan.md) (overall), [picker.md](docs/picker.md) (picker mode), [script.md](docs/script.md) (deployment plans). Notes for coding agents (layout, conventions, how to test) are in [AGENTS.md](AGENTS.md).
