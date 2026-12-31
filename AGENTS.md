# AGENTS.md

Notes for coding agents working on quench. User-facing docs are in [README.md](README.md); design notes in [docs/](docs).

quench deploys Foundry contracts with the browser wallet as the only signer. Two modes:

- **Picker** (`quench`): choose a contract, fill a constructor form generated from the ABI, deploy, record, verify.
- **Plans** (`quench deploy/x.ts`): a chain of named units (`plan().prompt().deploy().call()…`), simulated on an anvil fork, reviewed in the page, then executed with one signature per transaction.

## Commands

```sh
bun install
bun run check                                     # tsc --noEmit (strict)
bun test                                          # all tests; needs forge and anvil on PATH
bun run test:browser                              # only the page, in a real browser (test:server: everything else)
bun test test/script.test.ts -t "live runs"       # one file / one test
bun run try --anvil                               # run this checkout on test/example, throwaway anvil
bun run try test/example/deploy/example.ts --anvil   # the example plan in the browser
bun run try test/example/deploy/example.ts --anvil --dry
```

Run `bun run check` and `bun test` before calling work done. When trying the app by hand, set `QUENCH_CONFIG_DIR` to a temp folder so your settings and keys stay out of `~/.config/quench`, and pass `--no-open --port <n>`.

## Layout

```
src/
  cli.ts              arg parsing, commands (new, types, rpc, etherscan, blockscout, export, check, import, interfaces, find, sizes, pragmas, upgrade, version), banner
  app.ts              createContext: project + artifacts + chain + store (+ anvil detection)
  project.ts          foundry.toml discovery, forge config/build, profiles, .env loading
  artifacts.ts        out/ → Contract[] (stale-artifact dedupe)
  chain.ts            --chain/--rpc resolution (flag → foundry.toml → QUENCH_RPC_<id> → public)
  store.ts            deployments/<chainId>/<label>/v<N>.json; dot-folders are ignored
  deploy.ts           prepare (encode, predict, simulate, gas) and finalize (receipt → record)
  details.ts          a record's constructor arguments and a proxy's initializer call, decoded by name (the Deployments tab's details)
  createx.ts          CREATE3 through CreateX: salts, addresses, and a stand-in for a fresh anvil
  codehash.ts         creation code hash without the CBOR metadata (what "same code" means)
  codesize.ts         code and init code size limits (EIP-170, EIP-3860); shared with the page
  link.ts             Solidity libraries: placeholders, linking, salt-0 addresses, the picker's library choices
  anvil.ts            spawn anvil (--anvil, plan simulations)
  server.ts           Bun.serve: static UI, /api/*, token + Host checks, pending deploys, runs
  pending.ts          deployments/<chainId>/.pending/ (sent, not yet recorded)
  verify.ts           forge verify-contract (Etherscan, Sourcify, Blockscout)
  blockscout.ts       a chain's Blockscout explorer (registry, or QUENCH_BLOCKSCOUT_<chainId>), and where forge submits (their API host with a key)
  env.ts              .env parsing, global config dir, settings.json
  config-commands.ts  quench rpc / quench etherscan / quench blockscout
  keycheck.ts         does an API key work (one read of Etherscan or Blockscout; tests use startKeyApi)
  import.ts           quench import and the Import dialog: hardhat-deploy / rocketh / forge broadcast files, or an address → records
  importplan.ts       which version each import gets; shared with the page
  patience.ts         reading a lot from a public RPC: wait and ask again after "too many requests"
  export.ts           quench export (json, md, ts) and the Deployments tab's Export menu
  safe.ts             Safe senders: detection, the Transaction Builder file, finding the Safe's execution of an exported batch
  check.ts            quench check and the Deployments tab's Status: records vs code on chain (immutables masked) and vs the build
  values.ts           user input → ABI values ("1.5 ether", "1e18", …)
  sources.ts          a contract's compiled source files and NatSpec, from its metadata
  solidity.ts         reading Solidity source: tokens without comments and strings, and a contract's files (are they what was built?)
  solar.ts            builds made with Solar: its version, and which verifiers take them; shared with the page
  selectors.ts        the build's interfaces, functions, events and errors by hash, and searching them; shared with the page
  interfaces.ts       an interface's own functions, read from its source (its ERC-165 id leaves out the inherited ones)
  signatures.ts       a selector or topic looked up online (Sourcify, else 4byte.directory; tests use startSignatureApi)
  reports.ts          code sizes and pragmas
  report-commands.ts  quench interfaces / find / sizes / pragmas
  enums.ts            enum member names, read from the source files a contract was built from (the ABI has only the type's name)
  storage.ts          a contract's storage layout (the artifact's, else forge inspect)
  proxy.ts            ERC-1967 proxies, UUPS (the project's ERC1967Proxy or the bundled one) or ownable (the bundled OwnableProxy): the initializer call, the ABI at the proxy, verifying the bundled ones
  proxyupgrade.ts     upgrading a recorded proxy (upgradeToAndCall, the implementation's or an ownable proxy's own): prepareUpgrade, checkLayout, finalizeUpgrade (the record is updated in place)
  layout.ts           the storage layout check before an upgrade (compareLayouts), and the layout a proxy's storage follows
  reveal.ts           "Show file": is the page on this machine, is the path allowed, the file manager command
  choosefolder.ts     the Import dialog's Choose…: the system's folder dialog, opened by quench (tests pass `startServer` a stand-in)
  ens.ts              ENS names in address slots (resolved on mainnet, or Sepolia for Sepolia)
  outwatch.ts         notices out/ rebuilt under quench (bytecode diff); rebuild with quench's profile
  about.ts            the (i) dialog's data: versions, folders, RPC
  price.ts            gas token → USD (Coinbase, CoinGecko fallback; a fixed token table), cached a minute
  owner.ts            CREATE2 and CREATE3 ownership check: would the factory be owner()/admin? (probe via eth_call state override)
  nameable.ts         can someone give the contract an ENS name (ENSv2's AccountNamerLib rules, from the ABI)
  l1fee.ts            rollup L1 data fee: OP stack (GasPriceOracle) or Arbitrum (NodeInterface), detected by probing; Linea (extraData costs, linea_estimateGas)
  upgrade.ts          quench upgrade / version (GitHub or npm installs)
  log.ts              logWarn, logError: lines printed while the server runs, starting with the time
  errors.ts, json.ts, color.ts, open.ts   QuenchError, bigint-safe JSON, terminal colors, opening the browser
  ui-css.ts           Tailwind compiled server-side
  script/
    runtime.ts        what `import … from "quench"` resolves to
    load.ts           loads a plan file with "quench" as a Bun virtual module
    types.ts          unit/plan types (the runtime's public API)
    engine.ts         simulate() on an anvil fork, execute() live; Runner, journal replay, divergence check
    journal.ts        deployments/<chainId>/.runs/ (resume without re-sending)
    batch.ts          whether an atomic EIP-5792 batch fits in one transaction (shared with the UI)
    plan.ts           --dry text table and --json
    events.ts         a step's events, decoded (the emitter's ABI, else the build's by selector)
    typegen.ts        .quench/quench.d.ts for editors
    scaffold.ts       quench new
ui/                   React 19 + Tailwind v4 + shadcn/ui (components/ui/), bundled by Bun at startup
  index.html, main.tsx   the page and its entry; context.ts the app context (session, contracts, deployments, …)
  styles.css          Tailwind + the theme tokens (light and dark), e.g. --gas, --contract, --library
  App.tsx             boot, polling (pending, verify), tabs, the contract list (by folder or by file)
  hooks/useHeartbeat.ts   /api/ping every 3s (and on focus): quench stopped or restarted, and out/ status
  hooks/useStayPut.ts     what was clicked stays where it is when the click changes the page above it
  components/         DeployView (picker), PlanView + PlanGraph (plans), ContractDialog (source, ABI, storage), Deployments, DeploymentDialog (a record's details), Args (arguments by name, type and value: plans and deployment details), ExportMenu (Deployments' and Selectors' Export), ImportDialog, Selectors,
                      AbiForm, Libraries (a contract's library slots), ProxySection (behind a proxy, upgrades), Verify (VerifyChoices, VerifyStatus), Header (wallet menu, banners),
                      LabelHistory, OutBanner, AboutDialog, SettingsDialog, QuenchIcon, common.tsx + Section.tsx (shared pieces)
  lib/graph.ts        layered layout of a plan's units (tested in test/graph.test.ts)
  lib/format.ts       amounts (fmtUnits, fmtNative, fmtFee, fmtUsd, fmtGwei); lib/ens.ts primary names; lib/storage.ts per-browser preferences
  lib/tree.ts         the contract list's folders, and which start open
  lib/report.ts       Download → Report: a deployment and its contract as one Markdown document
  lib/signature.ts    a function, event or error as Solidity writes it (the ABI tab and the report)
  lib/reuse.ts        "Use these arguments": a record's arguments as the Deploy form holds them
  lib/hexcavator.ts   the link to dig for a salt with a nicer address
  lib/methodgas.ts    how much more gas CREATE2 and CREATE3 use than CREATE, by init code size
  lib/docs.ts         the docs sections the page links to (`HelpLink`)
  lib/theme.ts        light/dark (follows the system until picked); lib/utils.ts cn()
  api.ts              fetch wrapper + JSON types mirroring the server
  wallet.ts           EIP-6963 discovery, built-in anvil wallet, sendTransaction, EIP-5792 batches
vendor/erc1967/       the bundled proxies, source and compiled (see Proxies below)
test/
  example/            Foundry project used by tests and `bun run try` (Token, Vault, Registry, Splitter, Counter + CounterFactory in one file, legacy/Counter, Treasury: owner = msg.sender, Guestbook: nameable via Ownable and IContractNamer, Ledger linking the Stats library and inlining Percent; Box, a UUPS contract to deploy behind a proxy, and BoxV2 to upgrade it to; test/mocks/Rejector, a helper in a second top folder; deploy/example.ts, deploy/libraries.ts, deploy/proxy.ts, deploy/ownable.ts and deploy/upgrade.ts plans)
  fixtures/project/   a minimal Foundry project (tempProject's default)
  helpers.ts          startAnvil, tempProject (copies a project to a temp dir)
  browser/            the page in a real browser: page.ts (Page: click, fill and see by the text a user sees), setup.ts (startQuench offline, startChain: a node that hides it's anvil, injectWallet: a fake EIP-6963 wallet), picker.test.ts, plan.test.ts
```

## How it fits together

- **No build step.** TypeScript runs directly on Bun. The UI is bundled with `Bun.build` when the server starts, so restart quench after editing `ui/`. CSS is compiled with `@tailwindcss/node` in `src/ui-css.ts` (the Bun Tailwind plugin skips files under `~/.bun`, i.e. global installs).
- **The server is authoritative.** The page prepares through `/api/prepare` and signs; the server waits for receipts, checks them, and writes records, so the page can reload or navigate mid-deploy. In a plan run the server drives: the page polls `/api/run` and signs the `request` it finds.
- **Polling.** viem polls for receipts every 4s; a client for a node on this machine (`isLocalRpc` in `src/chain.ts`: `--anvil`, a plan's fork, the tests' anvils) polls every 100ms, since anvil mines at once. The page asks the server about pending deploys every 1.5s and a run every second, or every 250ms on anvil.
- **Anvil** (`--anvil`, or an `--rpc` that answers `anvil_nodeInfo`): built-in wallet over `/api/dev/rpc`, records in a temp store (`ephemeral`), verification off. On a fork, real records are shown read-only.
- **CREATE2** through the deterministic deployer by default; salt `keccak256(abi.encode(label, version))`, or 0 for a library (where `forge script` puts it). CREATE3 (CreateX) and plain CREATE are the other two methods.
- **Proxies** (`src/proxy.ts`): `prepare` with `proxy: { implementation, initializer, args }` deploys the proxy (the build's ERC1967Proxy, else `vendor/erc1967`, appended to every build as a `bundled` contract hidden from lists) and records it with the implementation's ABI. With an `owner` in it, that's `OwnableProxy` (`proxy.kind: "ownable"`), and the record's ABI has the proxy's own functions too (`abiBehind`). `prepare` with `upgrade: { label, implementation, call, args }` goes to `prepareUpgrade` (`src/proxyupgrade.ts`): a call to the proxy's `upgradeToAndCall`; `finalize` then updates the proxy's record in place (ABI, `proxy`, `upgrades`), the one change a record gets besides `verified`. Plans: `.upgrade()`, whose unit has two steps like a proxy deploy (implementation, then the upgrade call). The bundled proxy's artifact in `vendor/erc1967/out/` is committed: rebuild it with `forge build` there after editing its source (`test/proxy.test.ts` checks they match).
- **Libraries** are linked in `prepare`: the record holds the linked code and `libraries`; anything comparing a record with the build links the build first (`sameCode`). Plans link the same way (`Runner.libraries` resolves them, then `prepare`).
- **Artifacts are loaded once.** `ctx.contracts` is the build quench loaded; `OutWatch` compares `out/` with it on a timer, and only `/api/rebuild` replaces it (a plan simulated before that can't run).
- **Plans run twice**: simulated, then live. A live run compares every transaction with the reviewed simulation before asking for a signature, and journals what it sent.

## Rules the product keeps

- Versions are positive integers, strictly increasing per label and chain; a recorded version is reused only if code and args match, otherwise it's an error that says what changed.
- Mainnet is the default chain. The buttons that send on real mainnet are red ("Deploy to mainnet", "Execute … on mainnet"); the chain badge stays neutral so it doesn't read as an error.
- `quench upgrade` only (no `update` alias; it's a "did you mean").
- Never put private keys on the command line or in files; the browser wallet signs. Secrets (Etherscan and Blockscout keys, RPC URLs) live in the global `.env`, written owner-only (`setGlobalEnv`).
- Files quench writes are written atomically (temp file + rename).

## Code conventions

- Tabs, double quotes, semicolons. TypeScript strict with `noUncheckedIndexedAccess`; imports use `.ts`/`.tsx` extensions.
- Use viem for ABI, addresses, units and RPC; don't add dependencies for things viem or Bun already do.
- Errors meant for the user are `QuenchError` (printed without a stack). In plans, `ScriptError`.
- JSON with bigints: `toJSON` (`src/json.ts`) on the server; the UI receives bigints as decimal strings.
- Comments explain why, not what. Keep functions small and named for what they return.
- When changing the server's JSON, update the mirrored types in `ui/api.ts`.

## UI conventions

- Build from the shadcn components in `ui/components/ui/` and the helpers in `components/common.tsx` and `Section.tsx`: `Section` (titled card), `Row` (right-aligned label column), `Hex` (address/hash with copy + explorer), `HelpLink` (a "?" to the docs; `Section` and `SectionDivider` take `help`), `Ver` (versions, always in the version color), `CopyButton`, `Hint`, `ContractIcon` (a contract's or library's icon, in its color), `ShowFile` (a button that reveals a file, for a browser on quench's machine), `Revealable` (an icon and name that reveal a file or folder when clicked, used for the project and contract names), `Natspec` (a NatSpec comment: `text-comment`, line breaks kept, backticks as code).
- Colors come from theme tokens (`text-success`, `text-warning`, `text-destructive`, `text-primary`, `text-version`); amounts always use theirs: `text-gas` (gas), `text-mint` (ether / native), `text-usd` (USD), `text-value` (argument and prompt values); plan unit names are `text-unit`; contract and library icons are `text-contract` and `text-library`; NatSpec comments are `text-comment`. In the Selectors tab a hash and its kind take the kind's color (`text-kind-interface`, `-function`, `-event`, `-error`). Light and dark both need to work.
- Amounts: `fmtUnits` / `fmtNative` / `fmtFee` / `fmtUsd` / `fmtGwei` in `ui/lib/format.ts`.
- Check UI changes in a browser at a desktop width (~1400px) and a narrow one before calling them done.

## Tests

- `bun test` spins up anvil instances (`startAnvil`, on ports the OS picks) and copies `test/example` to temp dirs; tests must not touch the real `~/.config/quench` (set `QUENCH_CONFIG_DIR`) or the repo's `test/example/deployments/`.
- Prefer integration tests against anvil over mocks: real `forge build` output, real transactions.
- A fake viem transport (`custom(...)`) that refuses a method should pass `{ retryCount: 0 }`: viem otherwise retries it with backoff, about 1s per refusal.
- Browser tests (`test/browser/`) use `Bun.WebView`: the system's WebKit on macOS, Chrome elsewhere (skipped if there's none, except in CI). Find things by their visible text or label, in a section by its title (`{ in: "Preview" }`); every action waits, and a click the page moves away from is aimed again, so no sleeps. A new field needs a label (`htmlFor`, or `aria-label`). A wait that times out prints the page's text and saves a screenshot; an error the page logs fails the test. They cover the main flows; put logic in `ui/lib/` or the server and test it there.
- CLI behavior is tested by spawning `src/cli.ts` (`test/cli.test.ts`); keep messages there in sync with the code.
- CI (`.github/workflows/ci.yml`: two jobs on Ubuntu, `test` with `bun run check` and `bun run test:server`, `browser` with `bun run test:browser`; pinned Bun and Foundry) has no public RPCs to rely on: tests use local anvil only. A test that needs a real chain must skip unless `QUENCH_NETWORK_TESTS=1`. (forge still downloads solc and its release list, which CI allows.)

## Releases

Publishing a GitHub release publishes to npm (`.github/workflows/release.yml`):

1. Set `version` in `package.json` and merge that to main.
2. `gh release create v<version> --generate-notes`. The tag must be `v` and that version, or the workflow stops.

It runs CI's jobs first, then `npm publish`. A release marked as a pre-release goes to npm's `next` tag instead of `latest`. There is no npm token: npm trusts `release.yml` by its file name, so don't rename it.

## Docs

When behavior changes, update the one place that covers it, and link to it from elsewhere rather than repeating it:

- `README.md`: what quench does and how to use the page. Its command table is one line per command.
- `docs/cli.md`: every command and option. A test checks that everything in `quench --help` is there.
- `docs/plans.md`: writing plans, and how they work.
- `docs/picker.md`: how the picker and the server work. `docs/design.md`: the overall design and what's next.
- This file: the layout. A new file needs a line above.

Write plainly: short sentences, concrete examples, no marketing.
