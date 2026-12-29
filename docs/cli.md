# Command line

Every `quench` command and option. `quench --help` is the short version.

Run quench inside a Foundry project (any folder under one with a `foundry.toml`), or point it at one with `--root <dir>`.

- [Start quench](#start-quench): [options](#options), [RPCs](#rpcs), [Foundry profiles](#foundry-profiles), [on another machine](#on-another-machine)
- [Plans](#plans): `quench <plan.ts>`, `quench new`, `quench types`
- [Records](#records): `quench import`, `quench export`, `quench check`
- [The build](#the-build): `quench interfaces`, `quench find`, `quench sizes`, `quench pragmas`
- [Keys](#keys): `quench etherscan`, `quench blockscout`
- [Updating](#updating): `quench upgrade`, `quench version`
- [Settings files and variables](#settings-files-and-variables)

## Start quench

```sh
quench                         # mainnet
quench --chain sepolia         # another chain, by name or id
quench --rpc http://…          # any RPC; its chain is read from it
quench --anvil                 # a throwaway local chain
quench --anvil --chain base    # …a fork of a real one
```

quench runs `forge build`, prints a URL with an access token, and opens it in your browser. It runs until Ctrl-C.

### Options

| Option | What it does |
|---|---|
| `-c`, `--chain <name\|id>` | Target chain, by name (below) or id. Default: mainnet. |
| `--rpc <url>` | RPC URL. With `--chain` too, they have to agree. Default: see [RPCs](#rpcs). |
| `--anvil` | Start a throwaway anvil: fresh, or a fork of `--chain`/`--rpc`. |
| `--root <dir>` | Project folder. Default: nearest `foundry.toml` upward. |
| `--profile <name>` | Foundry profile to build, deploy and verify with. Default: see [Foundry profiles](#foundry-profiles). |
| `--no-build` | Skip `forge build`; the page's rebuild button just reloads `out/`. |
| `-v`, `--verbose` | Show forge's full build output instead of a one-line summary. |
| `--port <n>` | Port. Default: 4321, or the next free one. |
| `--open`<br>`--no-open` | Open the browser. Default: yes, unless running over SSH. |
| `--lan` | Listen on all interfaces (`--host 0.0.0.0`) and print the LAN URL. |
| `--host <addr>` | Interface to listen on. Default: `127.0.0.1`. |
| `-h`, `--help` | Show the help. |

Chains with a name: `mainnet` (`ethereum`), `base`, `arbitrum` (`arb`), `optimism`, `linea`, `polygon`, `celo`, and the testnets `sepolia`, `base-sepolia`, `arbitrum-sepolia`, `optimism-sepolia`, `linea-sepolia`, `polygon-amoy`, `celo-sepolia`. Any other chain goes by its id (`--chain 100`), with `--rpc` if quench doesn't know it.

An `--rpc` that points at an anvil is treated like `--anvil` ([what that changes](../README.md#on-anvil)).

### RPCs

quench uses, in order: `--rpc`, the chain's entry in `foundry.toml` `[rpc_endpoints]` (unless it needs a `${VAR}` that isn't set), the one saved with `quench rpc`, then the chain's public RPC. Public RPCs are rate-limited, so save your own once, for every project:

```sh
quench rpc https://eth-mainnet.g.alchemy.com/v2/<key>   # asks it for its chain id, saves it for that chain
quench rpc https://… --chain sepolia                    # the same, refusing a URL that serves another chain
quench rpc                                              # list saved RPCs (keys hidden)
quench rpc rm sepolia                                   # forget one (id or name)
```

quench won't save an anvil fork, which reports the forked chain's id.

### Foundry profiles

If `foundry.toml` has a `[profile.quench]`, quench uses it for everything it runs (`forge build`, `forge config`, `forge verify-contract`, the standard JSON download). `--profile` or `FOUNDRY_PROFILE` pick another. A profile only overrides the keys it sets, so you can deploy with different settings than you develop with. For example, to develop with Solar but deploy solc builds, which every verifier takes:

```toml
[profile.default]
solc = "solar"

[profile.quench]
solc = "0.8.39"
```

### On another machine

quench listens on `127.0.0.1` by default. To use it from another computer, either:

- **SSH tunnel** (recommended). quench prints the command when it detects SSH:
  `ssh -N -L 4321:127.0.0.1:4321 <server>`, then open the printed URL on your machine.
- **`--lan`** to listen on the network. Anyone who can reach the port *and* has the URL (it contains the token) can use it. Over plain `http://` on a LAN address the page isn't a "secure context", so some wallets may refuse to connect; the SSH tunnel avoids that.

## Plans

```sh
quench new deploy/example.ts                    # start a plan, and set up the editor types
quench types                                    # only the editor types, for plans you already have
quench deploy/example.ts                        # simulate, then review and execute it in the browser
quench deploy/example.ts --dry                  # simulate and print the plan, then exit
quench deploy/example.ts --dry --set symbol=EXX # a value for a prompt
```

| Option | What it does |
|---|---|
| `--dry` | Simulate the plan and print it, then exit. |
| `--json` | Print the plan as JSON (implies `--dry`). |
| `--from <address>` | Simulate as this sender: an address or ENS name (a Safe, say), never a key. |
| `--set key=value` | A value for a prompt (repeatable). |

Without `--from`, the sender is `QUENCH_FROM_<chainId>`, else the last deployer on record, else a funded placeholder. The [options above](#options) work too. `quench new` and `quench types` write `.quench/quench.d.ts`, and a `tsconfig.json` that maps `"quench"` to it if the project has none; otherwise they print the line to add. They also add `.quench/` to an existing `.gitignore`.

[plans.md](plans.md) covers writing plans.

## Records

### `quench import`

Records contracts that quench didn't deploy. Then they can be exported, checked, upgraded, picked for address arguments and used in plans like the rest.

```sh
quench import                               # the folders with deployments in this project
quench import deployments/mainnet --dry     # what would be recorded, and why anything is left out
quench import deployments/mainnet           # hardhat-deploy or rocketh (the folder says its chain)
quench import broadcast/Deploy.s.sol/8453   # forge script --broadcast
quench import lib/ens-contracts/deployments/mainnet      # any other folder
quench import 0x… --chain base              # one contract, by its address (--as <label>, --tx <hash>)
```

- The files aren't changed. The chain decides what's true: a file's code has to be the code at its address, and the constructor arguments, block and deployer are read from the deployment transaction.
- **Versions** follow the order of deployment: a new label starts at v1, and a label with records goes on from its latest. A contract deployed before that latest record is left out, since a higher version would make it look like the newest. Import it under another label (in the page, or with `--as` for an address).
- The code doesn't have to be in your build. hardhat-deploy's files bring their own ABI, so older contracts are recorded too; only verifying them needs a build with their code. forge's files have no ABI, so there the build must have the same code.
- **By address**, your build must have the contract's code (its metadata aside). A proxy comes with its implementation. quench looks for the deployment transaction, which needs an RPC with old state; otherwise pass its hash with `--tx`. Without it, the contract is recorded with its constructor arguments unknown.

### `quench export`

Prints the recorded addresses, for a frontend or your docs: each label's latest version, on every chain under `deployments/`.

```sh
quench export                                 # JSON: { chainId: { Label: { address, version, contract, block, transactionHash } } }
quench export ts --out src/deployments.ts     # export const deployments = { 1: { Token: "0x…" } } as const
quench export ts --abi --out src/contracts.ts # …plus export const abis = { Token: [...] } as const
quench export md --out DEPLOYMENTS.md         # a table per chain, with explorer links
quench export json --all --chain base         # every version, one chain
```

### `quench check`

Reads the code at every recorded address and compares it with the record. It also compares each label's latest version with your build.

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

It exits with 1 when an address has no code, has different code (immutables aside) or can't be read, so it can run in CI. So does a proxy that points at another implementation than the recorded one: it was upgraded outside quench.

## The build

These read your build, with no wallet or RPC. All of them take `--json`.

### `quench interfaces`, `quench find`

```sh
quench interfaces                      # every interface, with its ERC-165 id
quench find 0x9061b923                 # a selector, interface id or event topic
quench find 0xa9059cbb0000…            # calldata or revert data: by its selector
quench find resolver ierc20            # names, in any case; several searches at once
quench find "transfer(address,uint)"   # a signature: hashed even when it isn't in the build
quench find 0x08c379a0 --online        # not in the build? ask a public signature database
```

- An **interface id** is what `type(I).interfaceId` gives in Solidity: only the functions the interface declares itself, not the ones it inherits. quench reads those from the interface's source; if that was edited since the build, no id is shown.
- `quench find` exits with 1 when something isn't found. Outside a Foundry project it can still hash a signature or search online.
- **`--online`** asks [Sourcify's signature database](https://docs.sourcify.dev/docs/repository/signature-database/) (which includes 4byte.directory's), or 4byte.directory if that's down. It only sends the selector or topic, and only when your build doesn't have it. Signatures made up to collide are left out.

### `quench sizes`, `quench pragmas`

```sh
quench sizes                           # code size and room left under the limit, biggest first
quench sizes --strict                  # fail when a contract is over (for CI)
quench pragmas                         # the version each file asks for, and the solc it was compiled with
```

Both cover your own files; `--all` adds libraries (and, for sizes, tests).

## Keys

API keys for [verification](../README.md#verification). `quench blockscout` takes the same commands.

```sh
quench etherscan <key>             # try the key, then save it for every project
quench etherscan                   # which key is in use (masked), where it's from, and what's left of its quota
quench etherscan rm                # forget it
quench blockscout --chain base     # does the Blockscout key's plan cover that chain
```

A key is tried with one small request to that service; one it doesn't recognize isn't saved. A `foundry.toml` `[etherscan]` entry is used when there's no `ETHERSCAN_API_KEY`.

## Updating

```sh
quench upgrade    # update to the latest: the newest commit if you installed from GitHub, else npm's latest release
quench version    # which quench this is, and where it's installed (also: --version)
```

## Settings files and variables

Settings are saved for all projects in quench's global folder: `$QUENCH_CONFIG_DIR` when set, else `$XDG_CONFIG_HOME/quench/`, else `~/.config/quench/`. Preferences go in `settings.json`, and secrets (API keys, saved RPCs) in its `.env`, readable only by you.

Any variable in that `.env` is available to quench and forge in every project, so it also works for RPC keys that `foundry.toml` references as `${VAR}`. The project's own `.env` (next to `foundry.toml`) comes before it, and your shell before both.

| Variable | What it sets |
|---|---|
| `QUENCH_RPC_<chainId>` | The chain's RPC: what `quench rpc` saves. |
| `QUENCH_FROM_<chainId>` | The default sender for plans on that chain: an address or ENS name. |
| `ETHERSCAN_API_KEY` | What `quench etherscan` saves. |
| `BLOCKSCOUT_API_KEY` | What `quench blockscout` saves. |
| `QUENCH_BLOCKSCOUT_<chainId>` | Your own Blockscout for that chain. |
