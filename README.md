<p align="center">
  <img src="ui/icon.svg" width="128" height="128" alt="quench icon">
</p>

# quench

[![CI](https://github.com/adraffy/quench/actions/workflows/ci.yml/badge.svg)](https://github.com/adraffy/quench/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@adraffy/quench)](https://www.npmjs.com/package/@adraffy/quench)

Browser-signed deployments for [Foundry](https://getfoundry.sh) projects. Run one command in a forge repo, open the URL, connect a wallet, pick a contract, fill in its constructor, deploy. Or write a [deployment plan](#deployment-plans) in TypeScript, review its simulation in the browser, and execute it one signature at a time.

- **Your wallet signs.** No private keys on the command line or in files.
- **Forms from the ABI**, with NatSpec beside each field and a live preview of the address, gas, cost, code size and warnings. ENS names work wherever an address goes.
- **Deployment plans**: named steps that feed into each other, simulated on a fork first, resumable if interrupted. A plan can also be handed to a [Safe](#from-a-safe).
- **Libraries and proxies**: linked libraries are deployed and linked for you, and contracts can go behind an ERC-1967 proxy (UUPS, or one with an owner) and be upgraded, with the storage layout checked first.
- **Records**: every deployment is saved in `deployments/` under a label and version. Export them for a frontend, check them against the chain, or import contracts deployed some other way.
- **Verification** on Sourcify, Etherscan or Blockscout.
- **Your build, searchable**: selectors, interface ids, events, errors, code sizes, source and storage layouts.
- **`--anvil`** for a throwaway local chain or fork, with test accounts.

Status: early, but both modes work end to end. See [docs/design.md](docs/design.md) for the design and what's next.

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

Numbered releases are on npm, less often: `bun add -g @adraffy/quench`. `quench upgrade` then updates to the latest release instead. To switch from one to the other, run the other install command.

## Usage

Run inside a Foundry project (any folder under one with a `foundry.toml`):

```sh
quench --anvil                 # throwaway local anvil; no wallet needed
quench --chain sepolia         # a real chain, signed by your browser wallet
quench --anvil --chain base    # throwaway anvil fork of a real chain
quench --rpc http://…          # any RPC; an anvil RPC is detected automatically
```

quench runs `forge build`, prints a URL with an access token, and opens it in your browser (unless you're on SSH). Without `--chain`, it's mainnet.

| Command | What it does |
|---|---|
| `quench` | Pick a contract and deploy it from the browser ([the picker](#the-picker)). |
| `quench <plan.ts>` | Review a [deployment plan](#deployment-plans) in the browser and run it. `--dry` prints it instead. |
| `quench new <plan.ts>` | Start a plan, with editor types. |
| `quench types` | Set up the editor types for plans you already have. |
| [`quench import`](docs/cli.md#quench-import) | Record contracts deployed some other way. |
| [`quench export`](docs/cli.md#quench-export) | Print recorded addresses as JSON, TypeScript or Markdown. |
| [`quench check`](docs/cli.md#quench-check) | Compare the records with the chain and your build. |
| [`quench interfaces`](docs/cli.md#quench-interfaces-quench-find) | List the build's interfaces with their ERC-165 ids. |
| [`quench find`](docs/cli.md#quench-interfaces-quench-find) | Search the build, or a public database, by selector, topic, name or signature. |
| [`quench sizes`](docs/cli.md#quench-sizes-quench-pragmas) | Show each contract's code size against the limit. |
| [`quench pragmas`](docs/cli.md#quench-sizes-quench-pragmas) | Show the Solidity version each file asks for. |
| [`quench rpc`](docs/cli.md#rpcs) | Save your own RPCs; the public ones are rate-limited. |
| [`quench etherscan`](docs/cli.md#keys) | Save or check an Etherscan API key. |
| [`quench blockscout`](docs/cli.md#keys) | Save or check a Blockscout API key. |
| `quench upgrade` | Update quench. |
| `quench version` | Show which quench this is. |

[docs/cli.md](docs/cli.md) has every command and option, and how to use a separate [Foundry profile](docs/cli.md#foundry-profiles) for deploying or run quench [on another machine](docs/cli.md#on-another-machine).

### On anvil

With `--anvil`, or an `--rpc` that points at an anvil:

- The page connects to a built-in wallet backed by anvil's unlocked test accounts (pick one in the header).
- Records go to a temp folder that is deleted when quench exits, never to `deployments/`. On a fork, the real chain's records are shown read-only, since those contracts exist on the fork too.
- Verification is off.

## The picker

With no plan, quench opens the picker: choose a contract on the left, fill in its constructor, check the preview, and deploy. Your wallet signs; quench waits for the receipt and writes the record ([Deployments](#deployments)).

### The contract list

The list on the left shows every deployable contract and library, by folder or by file, with a search box. In the folder view, only the folders of your source contracts (`src` in `foundry.toml`) start open. Drag the list's edge to make it wider (double-click resets it). Your browser remembers how you leave it, and which folders are open for each project.

### The form

- **NatSpec** comments show where they help: the contract's `@title`, `@notice` and `@dev` under its name, the constructor's above its form, and each `@param` under its field (line breaks kept, `` `code` `` in monospace).
- **Constructor arguments** get a field per parameter, checked as you type. Numbers take `123`, `1e18`, `1.5 ether`, `2 gwei` or `0x…`; a `bytes32` has *Compute from…* (keccak256, namehash, text, or a number). A payable constructor also gets a **Value** field.
- An **enum** is a menu of its members, such as `Allowlist (1)`. The names come from your source files. If a file is missing or was edited since the build, the field takes the number instead.
- Address fields suggest earlier deployments, filtered by interface when the parameter is typed (e.g. `IERC20 token`).
- The *Record* section sets the label and version, whether it goes [behind a proxy](#behind-a-proxy), the [creation method](#creation-method), and where to [verify](#verification) it.

### ENS primary name

The preview says whether you could give it an ENS primary name after deploying it, by the rules of [ENSv2 reverse resolution](https://docs.ens.domains/ensv2/reverse-resolution/#contract-account-adapters):

- **Nameable via Ownable** (it has `owner()`), **IContractNamer** (`isContractNamer(address)`) or **AccessControl** (`hasRole`: the default admin, or `ENS_NAMER_ROLE`).
- **Contract is not nameable**: it has none of them, so only the contract itself could set its name. It deploys all the same.

This line comes from the ABI alone, so it doesn't say who the owner is. Libraries don't get it, nor does a contract with none of these and a `fallback` function (a proxy, for example), since the ABI can't tell.

### The preview

The preview updates as you type: the predicted address, gas, fee and cost (with the rollup L1 fee, and in USD; see [Costs](#costs-in-usd)), any warnings (such as the [ownership check](#creation-method)), and:

- **Code size**, against the 24,576-byte limit ([EIP-170](https://eips.ethereum.org/EIPS/eip-170)): amber from 90%, red over. Over it (or with init code over 49,152 bytes, [EIP-3860](https://eips.ethereum.org/EIPS/eip-3860)), the simulation fails and quench says why; on a chain that allows more, it's only a warning.
- **Download**, above the Deploy button: a **Report** (one Markdown document with all of it, for a review or a pull request: address, salt, costs, arguments by name, warnings, compiler settings, every function, event and error with its selector and NatSpec, the interfaces it implements, and its storage layout), the transaction data your wallet will send, the init code, the encoded constructor arguments, the ABI, the contract's selectors as JSON, forge's artifact, or the standard JSON input for verifying anywhere.

### Libraries

A contract that calls a library's `external` or `public` functions is linked to a deployed copy of that library. (A library of `internal` functions is copied into the contracts that use it, so there's nothing to deploy, and quench doesn't list it.)

- **Deploying a library** works like any contract, but it goes where `forge script` puts libraries: CREATE2 with salt 0. Its address depends only on its code, so it's the same on every chain, and a library someone else deployed that way is found too.
- **A contract that links libraries** gets a *Libraries* section with one choice per library: the address it would have at salt 0 (with **Deploy** when it isn't on this chain yet, which then links it), each recorded deployment of it (flagged when it was built from other code than the current build), or any other address. The default is the salt-0 address once it has code, else the newest record built from the same code that's on this chain.
- The record lists the libraries linked in (`"libraries": { "src/libraries/Stats.sol:Stats": "0x…" }`), and verification passes them to `forge verify-contract --libraries`.
- **Deploy all**, when more than one is missing (or one needs another that's missing), deploys them all: as one batch when the wallet supports it ([EIP-5792](https://eips.ethereum.org/EIPS/eip-5792)), else one by one. A library that links other libraries is handled the same way, the inner ones first.
- **In a plan**, deploy the library as a unit, then the contract that links it: `.deploy("stats", "Stats").deploy("ledger", "Ledger", [250])`. The library goes to salt 0 and the next unit finds it there (and depends on it). `{ libraries: { Stats: address or handle } }` names one explicitly.

### Behind a proxy

Tick **Behind an ERC-1967 proxy** in the *Record* section to deploy an upgradeable contract. The contract becomes the implementation, recorded as `<label>Impl`, and the label goes to a proxy that points at it. Instead of a constructor, the proxy calls an initializer (`initialize` by default; choose it in the *Initializer* section). There are two steps, each with its own preview: the implementation (skipped when one with this build's code is already on chain), then the proxy.

**Two kinds of proxy**, by who has the upgrade function:

- **UUPS**: the implementation has it (`upgradeToAndCall`), and decides who may call it. This is the default when the contract has one. The proxy is your build's `ERC1967Proxy` when there is one (OpenZeppelin's, say), else a minimal one [bundled with quench](vendor/erc1967).
- **Ownable**: the proxy has it, along with an owner (`owner()`, `transferOwnership(address)`) who is the only one who can call it. The contract needs no upgrade code, so this is the default for any other. The proxy is always quench's `OwnableProxy`.

An ownable proxy answers those functions itself. If the contract has the same ones, they can't be called through the proxy, and quench warns: a contract with an owner of its own is better off with UUPS.

The proxy's record has the implementation's ABI, so its address works as the contract everywhere (suggestions, exports, plans). quench can verify its own proxies too.

**Upgrading.** Pick the new contract (`BoxV2`), tick **Behind an ERC-1967 proxy**, and choose **Upgrade a proxy** and which one. Again two steps: the new implementation, recorded as the next `BoxImpl` version, then the proxy's `upgradeToAndCall`, optionally calling a function on the new implementation as it switches (*Call on upgrade*: a reinitializer, say). The proxy keeps its address, label, version and kind; its record takes the new ABI and lists each upgrade.

**The storage layout is checked first**, before the implementation is deployed. Every old variable must stay at its slot and offset, with a type stored the same way.

- **Allowed:** new variables after the old ones, in a `__gap`, or in a slot's unused bytes; and new fields at the end of a struct held in a mapping or an array.
- **Blocked:** a moved, removed or retyped variable. Tick **Upgrade anyway** only if the change is intended (the call on upgrade migrates the data, say).
- **Warned only:** a renamed variable.

In a plan, `.deploy(…, { proxy: true })` and `.upgrade("box", "Box", "BoxV2", { call: "migrate", args: [5] })` do the same (see [docs/plans.md](docs/plans.md)). Transparent proxies (with a ProxyAdmin) aren't supported yet.

### Source, ABI and storage

**Source** lists every file compiled for the contract, from the compiler metadata: its own file, the project files it imports, and libraries. A file edited since the last build is flagged, since the deployed code won't match it until you rebuild.

**ABI** lists the constructor, write and read functions, events and errors with their parameter names, selectors (event topics) and NatSpec comments. Copy it as JSON or in the human-readable format viem and ethers take, or download it.

**Storage** shows the contract's storage layout: each state variable's slot, its offset and size within the slot, and its type. Variables packed into one slot are grouped, with a bar showing where each sits in the slot's 32 bytes, and an inherited variable says which contract declares it. The layout comes from `out/` when `foundry.toml` has `extra_output = ["storageLayout"]`, else from `forge inspect`, which reads the sources as they are now (so an edit since the build is flagged). Storage in ERC-7201 namespaces isn't part of solc's layout, so it doesn't appear.

When the browser is on the machine quench runs on, click a contract's name to show its file in Finder, Explorer or your file manager, or the project's name to show its folder. A **Show file** button does the same for source files and records.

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
quench new deploy/example.ts                    # start a plan
quench deploy/example.ts                        # simulate, then review and execute it in the browser
quench deploy/example.ts --dry                  # simulate and print the plan, then exit (--json for CI)
quench deploy/example.ts --dry --set symbol=EXX # a value for a prompt
```

- **Editor types.** `quench new` and `quench types` write `.quench/quench.d.ts` from your build, and a `tsconfig.json` that maps `import … from "quench"` to it if the project has none (else they print the line to add). Your editor then checks contract names, arguments and methods, with no `node_modules`. Every quench run refreshes the types.
- **Simulate.** quench first runs the plan on an anvil fork of the target chain, so nothing is sent. Errors (a version mismatch, a revert, a bad argument) stop with the unit and line, and quench exits without opening the browser. A sender without enough ether is still simulated; the plan says how much it has and about how much it needs.
- **Sender.** In the terminal, a plan is simulated as `--from`, else `QUENCH_FROM_<chainId>` (from your shell or a `.env`), else the last deployer on record, else a funded placeholder. In the page, connecting a wallet simulates it again as that wallet (a Safe stays the sender).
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

1. **Export for Safe** downloads the plan as one batch for the Safe app's *Transaction Builder* (raw calls, in order; deployments go through the CREATE2 deployer or CreateX, so their addresses are the ones you reviewed).
2. In the Safe app, load the file in the Transaction Builder, then have the owners sign and execute it.
3. Run quench again (or click **Simulate again**). It finds the Safe's transaction and shows the plan as executed by the Safe. Click **Record** to write the deployments, with that transaction and the Safe as deployer.

Run quench with the same sender each time: the export is noted in the plan's journal (`deployments/<chainId>/.runs/`) for that sender. To skip `--from`, name each chain's Safe in your `.env` (the project's, or quench's global one):

```sh
QUENCH_FROM_1=0xYourMainnetSafe
QUENCH_FROM_8453=0xYourBaseSafe
```

CREATE deployments can't go through a Safe.

[docs/plans.md](docs/plans.md) covers writing plans: every unit, contract handles, editor types, batches and resuming.

## ENS names

Type an ENS name where an address goes, and quench shows the address it resolves to under the field. Names are resolved by quench when it prepares the transaction, and records keep the address, not the name. The other way round, the connected wallet shows its primary name in the header when it has one.

- Names are looked up on Ethereum (on Sepolia when you deploy to Sepolia), using the RPC quench would use for that chain (`foundry.toml`, `quench rpc`, or the public one).
- On Ethereum, Sepolia and a fresh anvil, a name means its ETH address, and a primary name is the one set for Ethereum. On another chain, quench asks for the name's address on that chain ([ENSIP-11](https://docs.ens.domains/ensip/11)) and falls back to its default EVM address ([ENSIP-19](https://docs.ens.domains/ensip/19)).
- A name with no address is an error on its field.

## Deployments

Each deployment is saved as `deployments/<chainId>/<label>/v<N>.json`. The record is a superset of a [hardhat-deploy](https://github.com/wighawag/hardhat-deploy) record (`address`, `abi`, `args`, `transactionHash`, `receipt`, `bytecode`, …) plus quench's fields (the quench version that wrote it, label, version, salt, method, linked libraries, code hash, compiler settings, verification status).

- **Label** defaults to the contract name.
- **Version** defaults to the next one; versions must increase. If you type one that's taken, the preview says so and offers the next.

Commit the `deployments/` folder to keep the records.

Once you've signed, quench (not the page) waits for the transaction and writes the record, so you can switch views or reload. A deployment that's still confirming is saved in `deployments/<chainId>/.pending/` until it's recorded; if quench stops first, it finishes recording it the next time it starts.

### Creation method

Three ways to create the contract, chosen in the *Record* section:

- **CREATE2** (the default) goes through the deterministic deployer. The address depends on the salt, the code and its arguments, so it's known before you sign, and the same on every chain. The salt is `keccak256(abi.encode(label, version))` unless you fill in **Salt**.
- **CREATE3** goes through [CreateX](https://github.com/pcaversaccio/createx). The address depends on your account and the salt, not on the code or its arguments, so it stays the same when those change, on every chain. The default salt starts with your address, so only you can use it; quench warns about one that anyone could.
- **CREATE** is a plain deployment, for EOA wallets only. The address depends on your account's nonce.

**Extra gas.** The form shows about how much more gas CREATE2 and CREATE3 use than CREATE. For 1,000 bytes of code that's 1,000 with CREATE2 and 42,000 with CREATE3; for 10,000 bytes, 4,500 and 66,000. On a chain that charges for new state (EIP-8037, as Sepolia does), CREATE3's figure is about 177,000 higher, and so is the one shown.

**Who owns the contract.** With CREATE2 and CREATE3, `msg.sender` in the constructor is the deployer contract, not you. If a constructor sets `owner = msg.sender` (Ownable) or grants itself `DEFAULT_ADMIN_ROLE` (AccessControl), the factory would own the contract and nobody could use its admin functions. quench checks before you sign, in the preview and in plans, and warns: pass the owner as an argument, or deploy with CREATE.

**Already deployed.** If the contract is already at its CREATE2 address but there's no record (records not committed, or someone else deployed the same version), quench recognizes it: the address proves it's the same code and arguments. The picker offers **Record** instead of **Deploy**, and plans record it without sending anything. A CREATE3 address doesn't prove what's there, so [import](#import-export-check) that one instead.

**A nicer address.** The link under the salt opens [Hexcavator](https://raffy.xyz/hexcavator/), which digs for a salt in your browser. It's filled in with what the address depends on. With CREATE2 that includes the code and arguments, so finish those first. [Tacit](https://tacit.finance/shop/#addresses) sells addresses too, but as tokens that deploy through its own contract on Ethereum, not as salts for quench.

### Import, export, check

The *Deployments* tab lists the records on this chain. Click a label for its details: the constructor arguments (or a proxy's initializer call) by name, to copy, and the rest of its record. **Use these arguments** opens the contract in *Deploy* with the form filled in, for deploying another version.

The tab also has:

- **Import** records contracts that quench didn't deploy, so they can be exported, checked, upgraded and used in plans like the rest: from a hardhat-deploy, rocketh or forge broadcast folder, or by address. Each one is compared with the chain first.
- **Export** downloads the addresses, with or without ABIs, as JSON, TypeScript or Markdown.
- **Status** says whether each contract is still on chain with the recorded code, whether a proxy was upgraded outside quench, and whether your build has moved on.

[`quench import`, `quench export` and `quench check`](docs/cli.md#records) do the same from the terminal, for every chain; `quench check` can run in CI.

## Selectors

The **Selectors** tab lists every interface, function, event and error in your build, with the contracts that have each one. Search by selector, topic, calldata, name or signature. Interfaces show their ERC-165 id, open to their functions, and have **Copy ABI**. When nothing in the build matches a selector or topic, **Search online** looks it up in a public database; only then is it sent anywhere. **Export** saves the rows that match, as JSON or Markdown.

[`quench find` and `quench interfaces`](docs/cli.md#quench-interfaces-quench-find) do the same from the terminal.

## Verification

Tick *Verify after Deploy* (for a plan: *Verification* in the summary), or use the buttons in the *Deployments* tab. quench runs `forge verify-contract` with the compiler settings and constructor arguments saved in the record. When one fails, **why?** next to it shows the reason and forge's output.

- **Sourcify** needs no key.
- **Etherscan** needs an API key (one Etherscan v2 key works on every chain).
- **Blockscout** works without a key on many chains, but the main explorers Blockscout runs (Ethereum, Base, Arbitrum and others) refuse scripts. With a key from [dev.blockscout.com](https://dev.blockscout.com), quench goes through [Blockscout's API](https://docs.blockscout.com/devs/verification/foundry-verification) instead; the free plan doesn't cover every chain (Base, for one). quench finds each chain's explorer in [Blockscout's list](https://chains.blockscout.com); set `QUENCH_BLOCKSCOUT_<chainId>` to use your own instance.
- Contracts built with **Solar** (0.3.0 or later) can be verified on Sourcify only. For the others, deploy a solc build with a [profile](docs/cli.md#foundry-profiles).

Add a key in the page's **Settings**, or with [`quench etherscan <key>` or `quench blockscout <key>`](docs/cli.md#keys). It's tried before it's saved, and then used for every project.

## Costs in USD

Previews and plans also show the cost in USD, for ETH and the other common gas tokens (POL, CELO, BNB, AVAX, xDAI, MNT). Prices come from Coinbase's public spot price (CoinGecko as a fallback), with no account or key. Testnets and anvil use the mainnet token's price. With prices turned off in **Settings**, quench makes no price requests.

Costs are gas × the current fee, plus the L1 data fee on rollups: what the rollup charges for posting the transaction to Ethereum. That's estimated on OP-stack chains (Base, OP, Celo, …), Arbitrum chains and Linea. It's unknown on an anvil fork of Arbitrum or Linea, which doesn't have those chains' fee rules.

## When out/ changes

quench loads your contracts from `out/` when it starts. If something else rebuilds them while it runs (`forge build`, `forge test` or `forge clean` in another terminal), the page keeps deploying the build quench loaded, which no longer matches your sources. quench checks `out/` every couple of seconds; when a contract in `src/` has different bytecode, the page and the terminal say which ones. Click **Rebuild** to run `forge build` with quench's profile and use the new artifacts (with `--no-build`, **Reload out/** just reads `out/` again). A plan is simulated again after a rebuild, and a plan simulated before it can't be run.

The page also says when quench stops responding, or was restarted (open the new URL it prints).

## Settings

The **Settings** dialog (gear icon) sets the API keys, turns USD prices on or off, and picks the block explorer that links open: Etherscan (with its sister sites, like Basescan) or Blockscout. A chain that lacks the one you pick uses the explorer it has.

Settings are saved for all projects in `~/.config/quench/`: API keys and RPCs in its `.env`, readable only by you, the rest in `settings.json`. A project's own `.env` and your shell override that `.env` ([details](docs/cli.md#settings-files-and-variables)).

The **(i)** button shows the versions of quench and Foundry in use, and where the project, RPC, records and settings are.

## Development

```sh
bun install
bun run try --anvil              # run your checkout on the example project, on a throwaway anvil
bun run try --chain sepolia      # …or on a real chain, with your browser wallet
bun run try test/example/deploy/example.ts --anvil         # a plan, executed from the browser
bun run try test/example/deploy/example.ts --anvil --dry   # …or just simulated
bun run check                    # typecheck
bun test                         # every test (needs forge and anvil; Chrome, except on macOS)
bun run test:browser             # …only the ones that drive the page in a browser
```

`bun run try` runs quench on [`test/example`](test/example), a Foundry project with a contract or a plan for each feature: libraries, proxies and upgrades, enums, a payable constructor, an owner set from `msg.sender`, ENS naming. Any quench flags go after it; with no `--anvil` or `--chain`, it's mainnet. Restart it after editing quench's code. Records from real chains go to `test/example/deployments/`, which git ignores.

[docs/cli.md](docs/cli.md) is the command reference. Design notes: [design.md](docs/design.md) (overall), [picker.md](docs/picker.md) (picker mode) and [plans.md](docs/plans.md) (deployment plans). [AGENTS.md](AGENTS.md) has the layout, conventions and how to test.
