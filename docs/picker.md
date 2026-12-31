# Picker mode

How `quench` with no plan works: pick a contract, fill the constructor, deploy, record, verify. Overall design in [design.md](design.md).

The artifact details below were checked against forge 1.10.1 output.

## User journey

1. `cd my-foundry-project && quench --chain sepolia`
2. Terminal: builds, prints `quench → http://127.0.0.1:4321/#t=<token>`.
3. Browser: connect wallet → switch to sepolia if needed.
4. Pick `B` from the contract list.
5. Fill the constructor form. For `_a (contract IA)`, pick `A v1` from the suggested deployments.
6. Preview shows: predicted address, gas, cost, warnings. Label `B`, version `1`.
7. Deploy → wallet prompt → waiting for confirmation → "Deployed address 0x…", record saved to `deployments/11155111/B/v1.json`.
8. With "Verify after Deploy" ticked, verification starts once it's recorded → verified.

## Code layout

See [AGENTS.md](../AGENTS.md#layout).

## Startup sequence

1. **Find the project.** Walk up from cwd to `foundry.toml` (or `--root`). Not found → error, exit 1.
2. **Config.** `forge config --json` → `src`, `out`, `libs`, `test`, `script`, `rpc_endpoints`, `etherscan`, `bytecode_hash`, `cbor_metadata`.
3. **Build.** `forge build`; a one-line summary (files, warnings, lint findings), full output with `--verbose`. Failure → exit 1.
4. **Index artifacts** (below).
5. **Chain.** Resolve `--chain`/`--rpc` → RPC URL; `eth_chainId` must match. Check the CREATE2 factory has code on this chain; if not, CREATE2 is disabled with an explanation. CreateX and CREATE3 likewise.
6. **Store.** Load `deployments/<chainId>/**`.
7. **Pending.** Finish recording deploys sent before quench last stopped (`.pending/`).
8. **Serve.** `Bun.serve` on `127.0.0.1`, port 4321 (next free if taken). Print the URL.
9. **Watch `out/`.** Every 2s, compare `out/build-info/` with the build quench loaded; when `src` contracts' bytecode changed, warn in the terminal and the page (`/api/ping`), which offers `/api/rebuild`.

## Artifact index

From `out/<File>.sol/<Name>.json` (skip `build-info/`). Each artifact has `abi`, `bytecode {object, linkReferences, sourceMap}`, `deployedBytecode {…, immutableReferences}`, `methodIdentifiers`, `metadata`, `rawMetadata`.

```ts
type Contract = {
  id: string;            // usually the fqn; "src/A.sol:B@0.8.39" when one source is built with several compilers
  fqn: string;           // "src/A.sol:B" — from metadata.settings.compilationTarget
  name: string;          // "B"
  path: string;          // "src/A.sol"
  category: "src" | "lib" | "test" | "script" | "other";  // by path prefix, using forge config dirs
  deployable: boolean;   // bytecode.object !== "0x" (abstract contracts & interfaces are "0x"); false for a library of internal functions only (no functions in its ABI)
  library?: true;        // code starts with call protection (PUSH20 0 ADDRESS EQ, legacy pipeline), the source declares `library Name` (via-IR has no call protection), or another contract links it
  links?: string[];      // fully qualified names from bytecode + deployedBytecode linkReferences
  bundled?: true;        // one of quench's own proxies (vendor/erc1967): not listed
  abi: Abi;
  ctor?: AbiConstructor;
  enums?: Enums;         // member names of the enums in its ABI, where the source has them
  bytecode: Hex;
  deployedBytecode: Hex;
  selectors: Hex[];      // from methodIdentifiers — used for interface matching
  methods?: Record<string, Hex>;  // a library's functions by the signature solc hashes, which names its structs and enums
  compiler: { version: string; optimizer: { enabled: boolean; runs: number }; evmVersion?: string; viaIR: boolean };
  rawMetadata: string;   // sources (with keccak256) and NatSpec
  artifactFile: string;
  mtime: number;
};
```

- Same name in two files → both listed; the id disambiguates.
- Artifacts left over from an older build (e.g. after switching between Solar and solc, both `out/Foo.sol/Foo.json` and `out/src/Foo.sol/Foo.json` exist) are ignored; the banner says how many.

## Server API

All JSON. BigInts are decimal strings. Every request must carry the token from the URL (`Authorization: Bearer …`), and the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS-rebinding guard). No CORS.

| Route | Purpose |
|---|---|
| `GET /api/session` | chain (id, name, native currency, explorer, testnet, public RPC), RPC (redacted), CREATE2 availability and factory, CREATE3 availability, whether the chain charges for new state (EIP-8037), verifiers, anvil info, `script` (the plan, in plan mode), `project` (its folder name), `reveal` (the file manager, for a local browser; else null), `chooseFolder` (whether it can open the system's folder dialog too), `docs` (this version's docs on GitHub: the installed commit, the release's tag, or `main` for a checkout) |
| `GET /api/contracts` | `Contract[]` (minus internals) + deployment count, code size and `natspec` per contract (`natspecOf` in `src/sources.ts`: `title`, `notice`, `details`, and the constructor's as `ctor` with `params`), and `nameable` (`src/nameable.ts`: what would let someone give it an ENS name, `[]` for nothing, absent for a library or when the ABI can't tell), and `enums` (the members of each enum in its ABI, by name) |
| `GET /api/deployments` | all records on this chain |
| `GET /api/deployment?label=&version=` | how a record was deployed (`src/details.ts`): `ctor` and, for a proxy, `initializer` as `{ params?, args, encoded }`, decoded from `argsEncoded`; `value` and `salt`. `ctor` is absent when an import's arguments aren't known; `params` when nothing says what they are |
| `GET /api/selectors` | every interface, function, event and error in the build (`selectorIndex` in `src/selectors.ts`), built once per build; the page searches it itself |
| `GET /api/signatures?hex=0x…` | signatures for a selector or topic, from Sourcify or 4byte.directory (`src/signatures.ts`); only when the user clicks **Search online** |
| `GET /api/check` | each record against the chain, and each label's latest against the build (`src/check.ts`; the Status column) |
| `GET /api/candidates?type=IA` | deployments whose ABI implements `IA` (see below) |
| `GET /api/ens?name=x.eth` | the name's address for this chain (`{name, address, via, error?}`), cached for a minute |
| `GET /api/ens/name?address=` | the address's primary name (reverse resolution, verified forward; the chain's ENSIP-19 name, else the default), cached five minutes |
| `GET /api/code?address=` | whether an account has code (smart account → no CREATE) |
| `POST /api/prepare` | `{ contract, args, value, label, version, method, salt?, libraries?, proxy?, upgrade?, from }` → `{ ok, prepareId, label, version, method, salt, libraries, proxy?, upgrade?, size: {code, initcode}, tx, predictedAddress, initcode, argsEncoded, gas, fees, cost, l1Fee, ownership, onChain, warnings[], errors[] }` |
| `POST /api/adopt` | `{ prepareId, verify? }` records a deployment already at its CREATE2 address (prepare said `onChain`) |
| `GET /api/implementation?contract=&label=&proxy=` | behind a proxy: the newest record of `label` (`<label>Impl`) with the build's code that's on chain (reused), which proxy contract would be deployed (`{ contract, bundled }`), and `existing`: the latest record of `proxy` when it's a proxy that can be upgraded (with the implementation it points at on chain, and `layout: { error?, warnings }`, the storage layout check for this contract) |
| `GET /api/libraries?contract=` | the libraries the contract links and the choices for each (see [Libraries](#libraries)) |
| `POST /api/submitted` | `{ prepareId, txHash, background?, verify? }` → tracks it as pending, waits for the receipt, checks, writes the record |
| `GET /api/pending` | deploys sent but not recorded yet, and recently finished ones |
| `GET/POST /api/verify` | verification jobs / start one `{ label, version, verifier }` |
| `GET /api/contract?contract=` | ABI, NatSpec, and the source files compiled for it (from the metadata: path, license, lines, edited since the build) |
| `POST /api/reveal {path}` | shows a file or folder in the system file manager (`src/reveal.ts`: `open -R`, `explorer.exe /select,`, or `xdg-open` on its folder). Only for a local client (a loopback request, quench not over SSH, a desktop to show it on; `session.reveal` names the file manager, else null) and only for an existing path inside the project, the records folder or quench's config dir, after resolving links |
| `GET /api/storage?contract=` | storage layout (`src/storage.ts`): the artifact's `storageLayout` if forge wrote one, else `forge inspect <fqn> storageLayout --json` with the build's profile (in memory; out/ untouched), flagged `edited` when a source changed since the build; cached per artifact |
| `GET /api/source?contract=&path=` | one of those files' text; only files in the contract's metadata that resolve inside the project |
| `GET /api/artifact`, `/api/standard-json`, `/api/abi` | downloads |
| `POST /api/settings/check` | `{ key: "etherscan" \| "blockscout" }` → tries the key in use (`src/keycheck.ts`) → `{ status: ok \| rejected \| refused \| unchecked, message }`. Saving a key through `POST /api/settings` does this first (the answers are in `checks`): a `rejected` key is a 400 and nothing is saved |
| `GET/POST /api/settings`, `GET /api/price` | Etherscan and Blockscout keys (masked), `showPrices` and `explorer` (`etherscan`, meaning viem's default explorer for the chain, or `blockscout`: which one `/api/session`'s `chain.explorer` is, for links; `linkExplorer`), with `explorers`, what each choice is on this chain; the gas token's USD price (`src/price.ts`: a fixed table of tokens, since symbols collide across exchanges; `{disabled}` when prices are off) |
| `POST /api/dev/rpc` | anvil only: the built-in wallet's RPC (a fixed list of methods; sends only from anvil's accounts) |
| `GET /api/ping` | heartbeat (every 3s): the page shows a banner when quench stops, and `out` says whether `out/` changed under quench (`src/outwatch.ts`) |
| `POST /api/rebuild` | `forge build` with quench's profile (or reload `out/` with `--no-build`), then use the new artifacts; refused during a plan run |
| `GET /api/export?format=json\|md\|ts[&all][&abi]` | this chain's records as a file (`src/export.ts`, shared with `quench export`) |
| `GET /api/import` | folders in the project with deployments for this chain |
| `POST /api/import/choose` | opens the system's folder dialog (`src/choosefolder.ts`: `osascript`, PowerShell, `zenity` or `kdialog`) and returns the folder, or null when cancelled. Local clients only, like `/api/reveal`; it closes when the page ends the request |
| `POST /api/import/find` | `{ folder }` or `{ address, tx? }`: what's there, compared with the chain, the build and the records |
| `GET /api/import/progress` | how far that look or import is, in contracts, and whether it's waiting for an RPC that limits requests (`src/patience.ts`) |
| `POST /api/import` | `{ rows: [{ id, label }] }` records the chosen ones; each has its record or its error |
| `GET /api/about` | versions (quench; Foundry from `forge --version`; compilers) and where things are (project, records, settings, RPC) |
| `/api/plan…`, `/api/run…` | plan mode: see [plans.md](plans.md#server--ui) |

In picker mode the **browser** drives: prepare → wallet → submitted. (In plan mode the server drives; see [plans.md](plans.md).)

Once a transaction is submitted the server owns it: it waits for the receipt, checks it, and writes the record, even if the page navigates away; the entry is saved in `deployments/<chainId>/.pending/` until then. For CREATE, the server checks `from`, `data` and `value` against the prepared tx; for CREATE2, code at the predicted address proves the deployment (this also works for smart accounts, whose tx goes through the account, not the factory).

## Prepare (the core of the preview)

1. Look up the contract; reject if it isn't deployable. Link its libraries (`src/link.ts`): each `links` entry gets the address the form chose, else its default (below). No code there is an error; code that isn't the build's library is a warning. The placeholders `__$<first 17 bytes of keccak256(fqn)>$__` in both bytecodes are replaced, and the linked copy is used from here on (initcode, record, code hash).
2. Encode: `initcode = bytecode ++ abi.encode(ctorArgs)` via viem `encodeDeployData`. Encoding errors → `errors[]` with the param path (`cfg.c[2]`).
3. Version rules: `version` must not exist for `label` and must be higher than all recorded versions → else `errors[]`.
4. Tx + address:
   - **CREATE2:** `salt = keccak256(abi.encode(label, version))` unless given; for a library, salt 0 (as `forge script` deploys libraries, so the address is the same on every chain and matches forge's). `to = 0x4e59b448…956C`, `data = salt ++ initcode`. Address via `getContractAddress({ opcode: "CREATE2", from: factory, salt, bytecode: initcode })`.
   - **CREATE3** (`src/createx.ts`): `CreateX.deployCreate3(salt, initcode)`. The default salt is the sender's address, a zero byte (so CreateX lets only that sender use it, at the same address on every chain), then the first 11 bytes of the CREATE2 one. CreateX hashes the salt with the sender; `guardSalt` does the same, and says whether anyone else could use it. The address comes from that hash alone, so existing code there is an error, not an adoption, and `finalize` wants the transaction to be the prepared one or the code to match. On a fresh `--anvil`, quench places a stand-in for CreateX with the same rules.
   - **CREATE:** `to = null`, `data = initcode`, address from `from` + pending nonce. Only offered when `from` has no code (EOA, or EIP-7702 delegated EOA).
5. The version is already recorded, or lower than the latest: an error, with `predictedAddress` all the same and `nextVersion` for the preview's **Use vN** button. It says "Address in use" when the record is at that address, else "Version in use" and where it is.
6. Predicted address already has code: with CREATE2 it's this exact deployment (the address commits to salt + init code), so the result says `onChain` and the preview offers **Record Label vN** (`POST /api/adopt {prepareId, verify}` → `adopt()`: finds the creating transaction by binary search for the first block with code, then a transaction there to the factory with this data; without archive state, or when the factory was called from inside a contract, the record has no transaction). With CREATE it's an error.
7. Simulate: `eth_call` the tx from `from`. Revert → decode against the contract's ABI errors → `errors[]`. Code size (`src/codesize.ts`): the deployed code against EIP-170's 24,576 bytes and the init code against EIP-3860's 49,152 (`size`). Over a limit, the reason goes first in `errors[]` when the simulation failed, else it's a warning (the chain allowed more).
8. CREATE2 and CREATE3 ownership check (`src/owner.ts`): one `eth_call` runs a small probe contract, placed with a state override, that deploys through the factory and then reads `owner()` and `hasRole(DEFAULT_ADMIN_ROLE, factory)` on the new contract in the same call. If the factory would be the owner or admin, the preview warns (`ownership`, also in `warnings`). State overrides work on more RPCs than `eth_simulateV1`; if the RPC refuses them, there's no warning.
9. Gas: `eth_estimateGas`; fees: `estimateFeesPerGas`; cost = gas × maxFeePerGas (and the likely cost at base fee + tip). On rollups, the L1 data fee (`src/l1fee.ts`): an OP-stack chain (code at the `GasPriceOracle` predeploy `0x420…0F`) charges `getL1Fee(unsigned tx)` on top, which is added to the cost; on Arbitrum (code at ArbSys `0x…64`), `eth_estimateGas` already includes it as gas, so it's only shown (`NodeInterface.gasEstimateL1Component`). On Linea (chain 59144 or 59141, with Linea's costs in the block's `extraData`), the priority fee is 1.2 × (fixed cost + variable cost × compressed size ÷ gas): the fee shown is the base fee plus 1.2 × the fixed cost, and the rest, from `linea_estimateGas` (as the sender, else with no sender, since Linea refuses a sender without ether), is the L1 data fee added to the cost.

The UI calls prepare (debounced) whenever the form becomes valid, so the preview stays live.

**Behind a proxy** (`src/proxy.ts`): with `proxy: { implementation, owner?, initializer?, args?, data? }`, `contract` is the implementation (already deployed at `implementation`) and what's prepared is the proxy: the build's `ERC1967Proxy` (constructor `(address, bytes)`) if it has one, else quench's own (`vendor/erc1967`, appended to every build as a `bundled` contract, hidden from the list and from lookups by name). Its constructor gets the implementation's address and the initializer call (`initialize` by default, when the implementation has exactly one; `""` for none; its arguments' errors come back under `init.`). Reverts are decoded with both ABIs, and the ownership check reads `owner()` through the proxy. The record has the implementation's ABI and `proxy: { kind, implementation, implementationLabel?, implementationVersion?, initializer? }`. The bundled proxies are verified from a temporary copy of its folder (forge needs its source; an install may be read-only).

With an `owner` (an address or ENS name; errors at `proxy.owner`), it's an **ownable proxy** instead (`kind: "ownable"`, and `owner` in the record, the one it was deployed with): always quench's `OwnableProxy`, constructor `(implementation, owner, data)`, the owner in the ERC-1967 admin slot. The proxy has `owner()`, `transferOwnership(address)` and `upgradeToAndCall(address,bytes)`, so the implementation needs no upgrade code. Those are what answers at the address, so the record's ABI has them in place of any the implementation has with the same signature (`abiBehind`), and a warning names the ones hidden. For UUPS, the warning is about an implementation without an upgrade function (`proxyWarnings`).

**Upgrading a proxy** (`src/proxyupgrade.ts`): with `upgrade: { label, version?, implementation, call?, args?, data? }`, `contract` is the new implementation (already deployed at `implementation`) and what's prepared is a call to the recorded proxy `label` (its latest version, or `version`): `upgradeToAndCall(implementation, data)`, found in the record's ABI (the current implementation's for UUPS, the proxy's own for an ownable one), or `upgradeTo(implementation)` when there's no call. `call` is a function on the new implementation (name or signature; its arguments' errors come back under `init.`). It fails when the label isn't a proxy quench recorded, the implementation has no code, or the proxy already points there; it warns when the proxy points somewhere other than its record says.

**The storage layout check** (`src/layout.ts`, `checkLayout` in `src/proxyupgrade.ts`) compares the proxy's layout with the new implementation's, both in solc's format (`forge inspect … storageLayout`, or the artifact's when `extra_output` has it):
- **The proxy's layout:** `proxy.layout` in its record, written at deploy and after each upgrade. For an older record, or a proxy upgraded outside quench, it's the layout of its current implementation's contract in the build, if that record's code is the build's.
- **The rule:** every old variable (except `__gap…`) must be at the same slot and offset, with a compatible type:
  - stored the same way; `address`, `address payable` and contract types are interchangeable, as are `string` and `bytes`;
  - an enum may gain members;
  - a struct keeps its fields' places, and may gain fields at its end only as a mapping's value or a dynamic array's item;
  - a static array keeps its length; a mapping keeps its key type.
- **The result:** a mismatch is an error at path `layout` ("Box would read Box's storage wrong: owner moved from slot 0 to slot 1; …"), unless `unsafeSkipStorageCheck`, which turns it into a warning. A rename is a warning. So is a check that couldn't run, saying why. Reverts are decoded with both implementations' ABIs. Once the receipt is in, `finalize` checks the ERC-1967 slot now holds the new implementation and updates the record in place: the new ABI, `proxy.implementation*`, and an entry appended to `upgrades: [{ from, to, implementationLabel?, implementationVersion?, call?, transactionHash, block, timestamp }]`. The pending entry counts as recorded when that `transactionHash` is in `upgrades`. On a fork, a read-only record from the real chain is updated as a copy in the temp store.

In the page, *Behind an ERC-1967 proxy* (in *Record*, under *Proxy*) adds an *Initializer* section and splits the deploy in two: the implementation as `<label>Impl` (skipped when `/api/implementation` finds one), then the proxy, previewed once the implementation is on chain; a banner above the preview says which step it is. For a new proxy, two radios choose *UUPS* or *Ownable* (with the *owner* field); the default is UUPS when the contract has an upgrade function, else Ownable. Behind an ownable proxy, the preview's *ENS* line says it's nameable through the proxy's `owner()`. When proxies are on record (each label whose latest record is a proxy, those the contract's name extends first), two radios choose *Upgrade a proxy*, with a menu of them (`Box v1 → BoxImpl v1`; picking one sets the label), or *Deploy a new proxy*. Upgrading is the default when the label is a proxy (`existing`), or, with no label typed, when the contract's name extends one (`Box` for `BoxV2`, which also becomes the label's placeholder). Upgrading, a storage layout mismatch shows under the step banner before the implementation is deployed, and that step is held until *Upgrade anyway* is ticked (per upgrade, not saved with the draft; it passes `unsafeSkipStorageCheck`). The *Initializer* and *Call on upgrade* sections show the chosen function's NatSpec, and each field its `@param`, from `/api/contract`'s docs. Upgrading, the *Initializer* section becomes *Call on upgrade* (none by default), the version field is locked to the proxy's, the second step is the upgrade (the button reads *Upgrade Box v1*, or *Upgrade on mainnet*), and the banner says *Nothing to upgrade* when the proxy already points at this build's code. The Deployments tab adds "(upgraded)" after a proxy's implementation, with the upgrades in its tooltip.

## Libraries

`GET /api/libraries?contract=<id>` lists, for each library the contract links, the choices (`librarySlots` in `src/link.ts`):

- the build's library at salt 0 (`deterministic`), with the libraries it links at their own salt-0 addresses;
- every record whose `artifact` is the library, grouped by address, each marked `sameCode` when the build linked to that record's own `libraries` hashes to its `codeHash`;
- whether each has code on this chain.

`default` is the salt-0 address if it has code, else the newest record with the same code that has code; with neither, prepare says to deploy the library first. The form's *Libraries* section shows the choices as radios plus an *Other address* field, and a **Deploy** button on the salt-0 choice when it isn't deployed (prepare + send + `/api/submitted`, like the main button, with the library's default label and version), which then selects that choice. When more than one library is missing, or a missing one links another that's missing, **Deploy all** deploys them deepest first (each missing library's own libraries are looked up with `/api/libraries`): as one EIP-5792 batch (`sendCalls`, then `/api/submitted` per call with its receipt's hash) when the wallet takes one and none of them needs another on chain first, else one transaction at a time, waiting for each to be recorded. The record keeps `libraries` (fqn → address); `buildStatus` and the Libraries choices compare code after linking the build to the record's libraries; verification adds `--libraries <fqn>:<address>` for each.

## Constructor form

Generated recursively from the ABI param tree. Client-side validation with viem for instant feedback; the server re-validates.

| ABI type | Widget | Notes |
|---|---|---|
| `address` | text + suggestions | **Suggested** (by `internalType`), **all deployments**, **my address**, or typed. Checksummed; invalid checksum is an error. Or an ENS name: the field shows what it resolves to (`/api/ens`), and the server resolves it again in `/api/prepare` (`src/ens.ts`). |
| `uintN` / `intN` | text | Accepts `123`, `1e18`, `0x…`, `1.5 ether`, `2 gwei`; shows the parsed value and range (`uint96`: 0 … 2⁹⁶−1). |
| `bool` | checkbox | |
| `string` | text | one line |
| `bytes` | textarea | hex, even length |
| `bytesN` | hex | exact length; `bytes32` has "Compute from…": keccak256, namehash, right-padded utf-8 text, or a number as a left-padded word (123 → `0x…7b`) |
| enum (`internalType: "enum B.Kind"`, ABI type `uint8`) | menu | The members, with their numbers. The ABI has only the enum's name, so `src/enums.ts` reads the members from the source files listed in the contract's metadata, skipping any edited since the build (its keccak256 differs). Without names it's a number field. |
| `tuple` | fieldset | `internalType` struct name as the legend |
| `T[]` | list | add / remove rows |
| `T[N]` | fixed list | exactly N rows |
| payable ctor | value field | same parser as `uint256` |

Draft form values are saved in `localStorage` per chain and contract, so a reload doesn't lose them.

### Address suggestions

For a param with `internalType: "contract IA"`:

1. Find artifacts named `IA` (could be several); take the union of their `selectors`.
2. A deployment matches if its recorded ABI's selectors ⊇ that set.
3. Interfaces with no functions → no filtering.

The same applies inside tuples and arrays (`contract IA[]`). Plain `address` params get no suggestions, just the full list.

## Deploy

1. UI: wallet `eth_sendTransaction(tx)` with `from` = connected account.
2. UI: `POST /api/submitted` with the hash (in the background); shows "Waiting for confirmation" with the tx hash. The deploy also appears in the *Deployments* tab as confirming.
3. Server: wait for the receipt; require `status = success` and code at the predicted address; write `deployments/<chainId>/<label>/v<N>.json` atomically (temp file + hard link, which fails if the file exists; updates to a record use temp file + rename); start the ticked verifications.
4. UI: done card with the deployed address, transaction, record path and verification status. Coming back to the contract later shows it until dismissed.

Rejected in wallet → back to the form, nothing written. Reverted on chain → error shown, nothing written.

## Code hash

`codeHash = keccak256(creation bytecode with the CBOR metadata removed)`. solc appends CBOR metadata to the runtime code, ending in a 2-byte length. Take that length from the end of `deployedBytecode`, find those same bytes in the creation bytecode, and remove them. If `cbor_metadata = false` or `bytecode_hash = "none"`, there's nothing to strip. Contracts that create other contracts (`new X`) embed X's metadata too; stripping those is later.

It's written into every record. Plans compare it to reuse a version; the picker uses it for the library choices (`sameCode`) and the Deployments tab's "build differs" (`/api/check`). For a linked contract, the build is linked to the record's `libraries` before hashing.

## Verification

```sh
forge verify-contract <address> <path:Name> \
  --root <project> --chain <id> \
  --constructor-args <hex> \
  --compiler-version <from artifact metadata> \
  --num-of-optimizations <runs if enabled> \
  --verifier etherscan|sourcify|blockscout --watch
  [--evm-version <v>] [--via-ir]             # as recorded
  [--libraries <path:Name>:<address> …]      # each linked library (not for Solar)
  [--verifier-url https://<explorer>/api/ | https://api.blockscout.com/v2/api?chain_id=<id>]   # blockscout
```

Etherscan key from `ETHERSCAN_API_KEY` (shell, project `.env`, or quench's global `.env` via Settings or `quench etherscan`) or `foundry.toml` `[etherscan]`; if missing, the Etherscan checkbox is disabled with a hint. Sourcify needs no key. Blockscout needs only the chain's explorer (`src/blockscout.ts`: `QUENCH_BLOCKSCOUT_<chainId>`, else Blockscout's registry at chains.blockscout.com, looked up once when quench starts); without one its checkbox is disabled with a hint. With `BLOCKSCOUT_API_KEY` (same places, or `quench blockscout`), and an explorer the registry says Blockscout hosts, forge submits to `api.blockscout.com` (`blockscoutTarget`), since their own explorers answer scripts with a Cloudflare check. forge would otherwise send the Etherscan key to Blockscout, so its own key, or an empty one, goes in `VERIFIER_API_KEY` (`verifyEnv`). forge's output is cleaned for the page (`cleanOutput`: no terminal colors, HTML pages or keys); a failed job can carry a `hint`, `needsKey` and `manual` (the explorer's own verification page), shown in the *why?* dialog. Success is written into the record. Solar builds go to Sourcify only, from Solar 0.3.0 on (`src/solar.ts`); the page and the server say why for the others. Their linked libraries aren't passed: given the addresses, Solar compiles different code than the unlinked code quench deployed.

## Wallet (UI)

- EIP-6963 discovery (plus a legacy `window.ethereum` fallback) → list of installed wallets; a thin EIP-1193 wrapper, no wallet library. Reconnects silently to the last wallet used.
- On anvil, a built-in wallet over `/api/dev/rpc` with a picker for anvil's test accounts.
- Chain mismatch → banner + "Switch to Sepolia" (`wallet_switchEthereumChain`, then `wallet_addEthereumChain` if unknown).
- Account type: code at the account → smart account → CREATE disabled. Undeployed smart accounts (e.g. a fresh Ambire account) look like EOAs; CREATE is labelled "EOA only" and CREATE2 is the default either way.

## UI screens

- **Header:** the project's folder name (with the quench icon; for a local browser, a button that shows the folder: `Revealable` in `common.tsx`), chain badge (a blue dot on live chains, green on testnets, dashed with a flask on anvil; the Deploy button is what turns red on mainnet), Deploy / Deployments / Selectors tabs, about (quench and Foundry versions, the compiler, project, RPC, folders), theme toggle, settings, wallet (its primary ENS name when it has one); banners for a wrong chain, for quench stopping or restarting, and for `out/` rebuilt outside quench.
- **Left:** contract list (300px; its edge drags from 200 to 560px, double-click resets, arrow keys too; remembered per browser) with search, shown by folder (the default: the source tree, collapsible; only folders with source contracts, by forge's `src`, start open, so `lib/`, `test/` and `script/` don't (`startsOpen` in `ui/lib/tree.ts`); a folder that is all its parent has opens with it, and every folder opens while searching; what you open or close is remembered per project; a file with one same-named contract is one row) or by file, with `src` / `lib` / `test` / `script` filters when more than one of them has contracts (the folder view needs none: close a folder instead). Badges: deployment count. Contracts have a blue file icon and libraries a brown book (`text-contract`, `text-library`); a contract's tooltip names the libraries it links. Abstract contracts, interfaces and internal-only libraries hidden.
- **Main:** contract name (for a local browser, a button that shows its file, like the project's name), path and compiler, *Source*, *ABI* and *Storage* buttons, then its NatSpec (`@title`, `@notice`, `@dev`, in the comment color with a left border) → *Libraries* (when it links any) → *Constructor* (its NatSpec, then each field with its `@param`) → *Initializer* or *Call on upgrade* (behind a proxy) → *Record* (label, version, recorded versions + history; whether it goes behind a proxy; under a "Creation Method" divider, a card each for CREATE, CREATE2 and CREATE3, with about how much more gas the last two use than CREATE (`ui/lib/methodgas.ts`), and the salt for them; under a "Verify after Deploy" divider, one checkbox per verifier) → *Preview* (sticky: a "No browser wallet found" alert when there's none, predicted address, salt, whether it can get an ENS name (even while the form is incomplete: "Nameable via Ownable", or an amber "Contract is not nameable" linking to the ENS docs), errors, record, gas, fee, L1 data on rollups, cost, calldata, code size (amber from 90% of the limit, red over), warnings such as the CREATE2 ownership check, then below a divider the Download menu (its Report is written in the page: `ui/lib/report.ts`) and Deploy). The line under the contract's name ends with its code size, colored the same way.
- **Deployments tab:** confirming deploys first, then records on this chain: label + version, contract, full address, date, method, status (on chain, no code, or different code, plus "build differs" on a label's latest version when the build has other code; the same check as `quench check`), verification (hidden on anvil); an **Export** menu (JSON, JSON with ABIs, TypeScript, Markdown) for this chain, and **Import** for contracts deployed some other way (a folder, or an address). A label opens the record's details: its arguments, and **Use these arguments**, which fills the contract's form (`ui/lib/reuse.ts`: label, arguments, value; for a proxy, a new one with the same kind, owner and initializer call). It isn't there in a plan's page, which has no Deploy tab; it's off, saying why, when the contract isn't in the build or its constructor takes other types now.
- **Selectors tab:** a search box, filters with counts (interfaces, functions, events, errors), and a row for each match: hash, kind, signature, and the contracts that have it (each opens its ABI). An interface opens to its functions, inherited ones marked. **Copy ABI** copies its ABI as JSON. When nothing matches, a signature is hashed, and a whole selector or topic gets **Search online**. **Export** saves every row that matches the search and filter, as JSON (the entries `quench find --json` gives) or a Markdown table for each kind.
- **Help:** a "?" beside *Libraries*, *Proxy*, *Creation Method* and *Verify after Deploy* opens that part of the docs, as do links in the Import dialog, in a Safe plan's summary, and in the (i) dialog (`HelpLink`; the sections are in `ui/lib/docs.ts`).

## Testing

- **Unit:** artifact indexing (fixture `out/`), value parsers, salt, address prediction, CBOR stripping, store version rules.
- **Integration:** fixture forge project + `anvil` (with the CREATE2 factory, which anvil includes by default): prepare → send with an anvil account → submitted → record written → re-prepare same version errors.
- **CLI:** spawn `src/cli.ts` and check output and exit codes.
- **Browser:** `test/browser/` drives the page with `Bun.WebView`.

## Limitations

- **Smart-account wallets:** the transaction on chain may come from a relayer or bundler, not the account. A CREATE2 deployment is proven by the code at its address, so that's fine; CREATE isn't offered to a smart account.
- **The ownership check** needs `eth_call` state overrides (geth, reth, anvil and the public RPCs tried all support them) and only knows `owner()` and `hasRole`; other ownership schemes aren't checked.
- **ENS names** (`src/nameable.ts`) follow `AccountNamerLib` in ensdomains/contracts-v2 (branch `feat/account-namer-access-control`, not final): `owner()`, `isContractNamer(address)`, `hasRole(bytes32,address)`. Only the ABI is read, not who the owner or admin would be. A contract that names itself (a reverse claim in its constructor, or `contractName()` for `syncName` on L2) isn't recognized.
- **CREATE2 factory missing** on some chains — CREATE2 is disabled there (the banner says so).
- **L2 costs:** L1 data fees are estimated for OP-stack, Arbitrum and Linea chains; other rollups (zkSync, Scroll, …) aren't recognized, so their costs leave it out. Arbitrum's precompiles don't run on an anvil fork, so there it's unknown.

## Decisions made

- Package name: `@adraffy/quench` (`quench` is taken on npm); the binary is `quench`. GitHub is the suggested install while it changes quickly; numbered releases go to npm.
- UI: React + Tailwind + shadcn/ui, bundled by Bun at startup.
- Default port 4321, or the next free one.
