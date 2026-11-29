#!/usr/bin/env bun
import { homedir, hostname } from "node:os";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Address } from "viem";
import { isAddress } from "viem";
import type { AppContext } from "./app.ts";
import { createContext } from "./app.ts";
import { etherscanCommand, rpcCommand } from "./config-commands.ts";
import { findChain, redact, unknownChain } from "./chain.ts";
import { c } from "./color.ts";
import { QuenchError } from "./errors.ts";
import { etherscanKeySource } from "./verify.ts";
import { canOpenBrowser, isRemoteSession, openBrowser } from "./open.ts";
import { loadArtifacts } from "./artifacts.ts";
import type { ExportFormat } from "./export.ts";
import { FORMATS, recordsOnDisk, renderExport, writeExport } from "./export.ts";
import { findRoot, loadProject } from "./project.ts";
import { simulate } from "./script/engine.ts";
import { scaffold, TSCONFIG_HINT } from "./script/scaffold.ts";
import { writeTypes } from "./script/typegen.ts";
import { formatPlan, planJSON } from "./script/plan.ts";
import type { QuenchServer, ServerOptions } from "./server.ts";
import { isLoopback, startServer } from "./server.ts";
import { upgrade, versionInfo } from "./upgrade.ts";

const HELP = `quench — browser-signed deployments for Foundry projects

usage:
  quench [options]              pick a contract and deploy it from the browser
  quench <plan.ts> [options]    review a deployment plan in the browser and run it
  quench new <plan.ts>          start a deployment plan (+ editor types)
  quench types                  regenerate editor types (.quench/quench.d.ts)
  quench rpc [<url> | rm <chain>]  list, save or forget default RPCs (saving asks the
                                URL for its chain id)
  quench etherscan [<key> | rm] show, save or forget the Etherscan API key
  quench export [json|md|ts]    recorded addresses for frontends and docs (latest version per
                                label; --all for every version, --abi to add ABIs, --chain for
                                one chain, --out <file> to write a file)
  quench upgrade                update quench to the latest version
  quench version                show which quench this is (also: --version)

options:
  --chain <name|id>   target chain (default: mainnet). By name: mainnet (ethereum), base,
                      arbitrum (arb), optimism, linea, polygon, celo; sepolia,
                      base-sepolia, arbitrum-sepolia, optimism-sepolia, linea-sepolia,
                      polygon-amoy, celo-sepolia. Any other chain by id.
  --rpc <url>         RPC URL (default: foundry.toml rpc_endpoints, then the one saved
                      with \`quench rpc\`, then the chain's public RPC)
  --anvil             deploy to a throwaway anvil that quench starts: fresh, or a fork
                      of --chain/--rpc if given. Uses anvil's test accounts (no
                      browser wallet needed); records aren't saved to deployments/.
                      An --rpc that points at an anvil is detected and treated the same.
  --root <dir>        project directory (default: nearest foundry.toml upward from cwd)
  --profile <name>    Foundry profile to build, deploy and verify with (default:
                      $FOUNDRY_PROFILE, else [profile.quench] if foundry.toml has one)
  --port <n>          server port (default: 4321, or the next free one)
  --lan               listen on all interfaces and print this machine's LAN URL(s),
                      e.g. http://192.168.1.20:4321 (same as --host 0.0.0.0)
  --host <addr>       interface to listen on (default: 127.0.0.1)
  --open / --no-open  open the browser (default: open, unless running over SSH)
  --no-build          skip \`forge build\`
  -v, --verbose       show forge's full build output (warnings, lint findings)

plan options:
  --dry               simulate the plan and print it, then exit
  --json              print the plan as JSON (implies --dry)
  --from <address>    simulate as this sender (default: the last deployer on
                      record, else a funded placeholder account)
  --set key=value     value for a prompt() unit (repeatable)
  -h, --help          show this help
`;

type Values = Record<string, string | string[] | boolean | undefined>;

/** Subcommands: `quench <name> [args]`. */
const COMMANDS: Record<string, { run: (args: string[], values: Values) => Promise<void>; args: number }> = {
	upgrade: { run: () => upgrade(), args: 0 },
	version: { run: () => printVersion(), args: 0 },
	types: { run: (_, v) => typesCommand(v), args: 0 },
	new: { run: (a, v) => newCommand(a[0], v), args: 1 },
	rpc: { run: (a, v) => rpcCommand(a, { chain: v.chain as string | undefined }), args: 2 },
	etherscan: { run: (a) => etherscanCommand(a), args: 1 },
	export: { run: (a, v) => exportCommand(a[0], v), args: 1 },
};

/** `quench export [json|md|ts]`: recorded addresses, to stdout or --out. */
async function exportCommand(format: string | undefined, v: Values) {
	const f = (format ?? "json") as ExportFormat;
	if (!(FORMATS as readonly string[]).includes(f)) throw new QuenchError(`unknown format "${format}"; use ${FORMATS.join(", ")}`);
	const root = findRoot(typeof v.root === "string" ? v.root : process.cwd());
	let chains: number[] | undefined;
	if (typeof v.chain === "string") {
		const chain = findChain(v.chain);
		if (!chain) throw unknownChain(v.chain);
		chains = [chain.id];
	}
	const text = renderExport(f, recordsOnDisk(root, chains), { all: !!v.all, abi: !!v.abi });
	if (typeof v.out === "string") {
		writeExport(resolve(v.out), text);
		console.log(`  ${c.green("wrote")}  ${v.out}`);
	} else {
		process.stdout.write(text);
	}
}

/** Words people try that mean a command, for "did you mean". */
const HINTS: Record<string, string> = { update: "upgrade", "self-update": "upgrade", "--upgrade": "upgrade" };

/** Closest command name, for "did you mean". */
function suggest(word: string) {
	if (HINTS[word.toLowerCase()]) return HINTS[word.toLowerCase()];
	const dist = (a: string, b: string) => {
		const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
		for (let j = 1; j <= b.length; j++) d[0]![j] = j;
		for (let i = 1; i <= a.length; i++) {
			for (let j = 1; j <= b.length; j++) {
				d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
			}
		}
		return d[a.length]![b.length]!;
	};
	const best = Object.keys(COMMANDS).map((k) => [k, dist(word.toLowerCase(), k)] as const).sort((x, y) => x[1] - y[1])[0];
	return best && best[1] <= 3 ? best[0] : undefined;
}

async function printVersion() {
	const v = await versionInfo();
	console.log(`quench ${v.version}${v.commit ? ` (${v.commit})` : ""} · ${v.how}`);
	console.log(c.gray(`  ${v.dir.replace(homedir(), "~")}`));
}

async function main() {
	let parsed;
	try {
		parsed = parseArgs({
		allowPositionals: true,
		options: {
			chain: { type: "string" },
			rpc: { type: "string" },
			root: { type: "string" },
			profile: { type: "string" },
			port: { type: "string" },
			host: { type: "string" },
			lan: { type: "boolean" },
			open: { type: "boolean" },
			"no-open": { type: "boolean" },
			"no-build": { type: "boolean" },
			anvil: { type: "boolean" },
			verbose: { type: "boolean", short: "v" },
			version: { type: "boolean" },
			dry: { type: "boolean" },
			json: { type: "boolean" },
			from: { type: "string" },
			set: { type: "string", multiple: true },
			all: { type: "boolean" },
			abi: { type: "boolean" },
			out: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	} catch (err) {
		// node's messages are fine but end with advice about `--` that doesn't apply here
		throw new QuenchError(`${(err as Error).message.split(". ")[0]}\nrun ${c.bold("quench --help")} for the list of options`);
	}
	const { values, positionals } = parsed;
	if (values.help) {
		console.log(HELP);
		return;
	}
	if (values.version) return printVersion();

	const [first, ...rest] = positionals;
	if (first !== undefined) {
		const command = COMMANDS[first];
		if (command) {
			if (rest.length > command.args) {
				throw new QuenchError(command.args ? `\`quench ${first}\` takes ${command.args} argument${command.args === 1 ? "" : "s"}` : `\`quench ${first}\` takes no arguments`);
			}
			await command.run(rest, values);
			process.exit(process.exitCode ?? 0);
		}
		if (!/\.(ts|mts|js|mjs)$/.test(first)) {
			const guess = suggest(first);
			throw new QuenchError(
				`unknown command "${first}"${guess ? ` — did you mean ${c.bold(`quench ${guess}`)}?` : ""}\n` +
					`commands: ${Object.keys(COMMANDS).join(", ")} · run ${c.bold("quench --help")} for options`,
			);
		}
		if (rest.length) throw new QuenchError(`one script at a time (got ${positionals.join(", ")})`);
		if (await runScript(first, values)) return; // serving the plan
		// don't wait for idle HTTP keep-alive sockets to time out
		process.exit(process.exitCode ?? 0);
	}
	if (values.dry || values.json || values.from || values.set) throw new QuenchError("--dry, --json, --from and --set are for plans: quench <plan.ts> --dry");
	const listen = serverOptions(values);

	if (!values["no-build"]) process.stdout.write(c.gray("  forge build…"));
	const ctx = await createContext({
		cwd: values.root,
		chain: values.chain ?? (values.rpc || values.anvil ? undefined : "1"),
		anvil: values.anvil,
		rpc: values.rpc,
		build: !values["no-build"],
		profile: values.profile,
	}).finally(() => {
		if (!values["no-build"] && process.stdout.isTTY) process.stdout.write("\r\x1b[K");
		else if (!values["no-build"]) process.stdout.write("\n");
	});
	printContext(ctx, !!values.verbose);
	serve(ctx, listen, values);
}

/** --port, --host / --lan */
function serverOptions(values: Values): ServerOptions {
	if (values.lan && values.host) throw new QuenchError("pass either --lan or --host, not both");
	const hostname = values.lan ? "0.0.0.0" : (values.host as string | undefined);
	let port: number | undefined;
	if (values.port !== undefined) {
		port = Number(values.port);
		if (!Number.isInteger(port) || port < 0 || port > 65535) throw new QuenchError(`invalid --port ${values.port}`);
	}
	return { port, hostname };
}

const row = (k: string, v: string) => console.log(`  ${c.gray(k.padStart(9))}  ${v}`);

/** build, chain, project, records, … */
function printContext(ctx: AppContext, verbose: boolean) {
	const { chain } = ctx.chain;
	const deployable = ctx.contracts.filter((x) => x.deployable && x.category === "src").length;
	const b = ctx.project.build;
	if (b) {
		const what = b.compiled
			? `compiled ${b.compiled.files} file${b.compiled.files === 1 ? "" : "s"} with ${b.compiled.solc.join(", ")}`
			: "up to date";
		const issues = [
			b.warnings.length && c.yellow(`${b.warnings.length} warning${b.warnings.length === 1 ? "" : "s"}`),
			b.lints.length && c.yellow(`${b.lints.length} lint finding${b.lints.length === 1 ? "" : "s"} (${[...new Set(b.lints)].join(", ")})`),
		].filter(Boolean);
		row("build", `${what} ${c.gray(`in ${(b.ms / 1000).toFixed(1)}s`)}${issues.length ? " · " + issues.join(" · ") : ""}${issues.length && !verbose ? c.gray(" — --verbose to show") : ""}`);
		if (verbose && b.output) console.log(c.gray(b.output.split("\n").map((l) => "    " + l).join("\n")));
	}
	const chainName = c.bold(`${chain.name} (${chain.id})`);
	row("chain", chain.id === 1 && !ctx.anvil ? `${c.red(chainName)} ${c.red("← mainnet")}` : ctx.anvil ? c.yellow(chainName) : c.green(chainName));
	if (ctx.anvil) {
		const a = ctx.anvil;
		const what = a.fork ? `fork of ${a.fork} at block ${a.forkBlock}` : "fresh chain";
		row("anvil", `${what} ${c.gray(`· ${a.spawned ? "started by quench" : "already running"} at ${a.url}`)}`);
		row("wallet", `built-in: ${a.accounts.length} unlocked test accounts`);
		row("records", `kept in a temp folder until quench exits${a.fork ? "; real records shown read-only" : ""}`);
	} else {
		const rpcFrom = ctx.chain.rpcSource === "saved" ? `QUENCH_RPC_${chain.id}` : ctx.chain.rpcSource;
	row("rpc", `${redact(ctx.chain.rpcUrl)} ${c.gray(`(${rpcFrom})`)}`);
	}
	row("project", ctx.root.replace(homedir(), "~"));
	const prof = ctx.project.profile;
	if (prof.name !== "default") {
		const why = { flag: "--profile", env: "FOUNDRY_PROFILE", auto: "[profile.quench] in foundry.toml", default: "" }[prof.source];
		row("profile", `${c.bold(prof.name)} ${c.gray(`(${why})`)}`);
	}
	row("contracts", `${deployable} deployable in src ${c.gray(`(${ctx.contracts.length} artifacts)`)}`);
	if (ctx.staleArtifacts.length) {
		const n = ctx.staleArtifacts.length;
		row("", c.yellow(`ignored ${n} stale artifact${n === 1 ? "" : "s"} in out/ from an older build`) + c.gray(" — `forge clean` removes them"));
	}
	if (!ctx.anvil) {
		row("records", `${ctx.store.all().length} in ${ctx.store.dir.replace(homedir(), "~")}`);
		const key = etherscanKeySource(ctx.project.config, ctx.project.envSources);
		row("verify", key ? `Etherscan ${c.gray(`(key from ${key.replace(homedir(), "~")})`)}, Sourcify` : `Sourcify ${c.gray("(no Etherscan key — add one in Settings)")}`);
	}
	if (!ctx.chain.create2) row("warning", c.yellow("no CREATE2 factory on this chain; only CREATE is available"));
}

/** Start the server, print its URL(s), open the browser, and run until Ctrl-C. */
function serve(ctx: AppContext, listen: ServerOptions, values: Values): QuenchServer {
	const server = startServer(ctx, listen);
	const host = listen.hostname;
	if (server.resumed) row("pending", c.yellow(`finishing ${server.resumed} deployment${server.resumed === 1 ? "" : "s"} sent before quench last stopped`));
	console.log();
	for (const url of server.urls) console.log(`  ${c.bold("quench →".padStart(9))}  ${c.cyan(c.underline(url))}`);
	console.log();
	if (!isLoopback(host ?? "127.0.0.1")) {
		console.log(c.yellow(`  listening on ${host}: anyone who can reach this port and has the URL (with its token) can use it`));
		console.log(c.gray(`  over plain http on a LAN address, some wallets and browser features may be restricted;`));
		console.log(c.gray(`  an SSH tunnel to 127.0.0.1 avoids that`));
		console.log();
	} else if (isRemoteSession()) {
		console.log(`  over SSH? forward the port from your machine, then open the URL there:`);
		console.log(`    ${c.bold(`ssh -N -L ${server.port}:127.0.0.1:${server.port} ${hostname()}`)}`);
		console.log();
	}
	const open = values["no-open"] ? false : (values.open ?? canOpenBrowser());
	if (open && !openBrowser(server.url)) console.log(c.yellow(`  couldn't open a browser; open the URL yourself`));
	console.log(c.gray(`  Ctrl-C to stop`));

	const stop = async () => {
		await server.stop();
		ctx.cleanup();
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	return server;
}

/** `--set key=value` → { key: value }; values that look like JSON arrays/objects are parsed. */
function parseSets(sets: string[] = []): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const s of sets) {
		const i = s.indexOf("=");
		if (i < 1) throw new QuenchError(`--set expects key=value, got "${s}"`);
		const raw = s.slice(i + 1);
		let value: unknown = raw;
		if (/^\s*[[{]/.test(raw)) {
			try {
				value = JSON.parse(raw);
			} catch {}
		}
		out[s.slice(0, i)] = value;
	}
	return out;
}

/** Simulate a plan; with --dry print it, otherwise serve it to the browser. Returns true while serving. */
async function runScript(path: string, values: Values): Promise<boolean> {
	const json = !!values.json;
	const dry = json || !!values.dry;
	const listen = dry ? {} : serverOptions(values);
	const from = values.from as string | undefined;
	if (from !== undefined && !isAddress(from, { strict: false })) throw new QuenchError(`--from: not an address: ${from}`);
	if (!existsSync(resolve(path))) throw new QuenchError(`no such script: ${path}`);
	const say = (s: string) => (json ? process.stderr.write(s) : process.stdout.write(s));
	if (!values["no-build"]) say(c.gray("  forge build…"));
	const ctx = await createContext({
		cwd: values.root as string | undefined,
		chain: (values.chain as string | undefined) ?? (values.rpc || values.anvil ? undefined : "1"),
		anvil: !!values.anvil,
		rpc: values.rpc as string | undefined,
		build: !values["no-build"],
		profile: values.profile as string | undefined,
	}).finally(() => {
		if (!values["no-build"]) say(process.stdout.isTTY && !json ? "\r\x1b[K" : "\n");
	});
	let serving = false;
	try {
		writeTypes(ctx.project.root, ctx.contracts);
		if (!dry) printContext(ctx, !!values.verbose);
		if (!json) say(c.gray("  simulating…"));
		const sets = parseSets(values.set as string[] | undefined);
		const plan = await simulate(ctx, resolve(path), { from: from as Address | undefined, values: sets });
		if (!json) say(process.stdout.isTTY ? "\r\x1b[K" : "\n");
		if (json) {
			console.log(planJSON(plan));
		} else {
			if (!dry) console.log();
			console.log(formatPlan(plan, ctx.chain.chain.nativeCurrency.symbol));
		}
		if (plan.error) {
			process.exitCode = 1;
			if (!dry) console.log(c.gray("\n  fix the plan and run quench again; nothing was sent"));
			return false;
		}
		if (dry) return false;
		console.log(c.gray("\n  this was a simulation; review the plan in the browser and execute it from there"));
		serve(ctx, { ...listen, script: { path: resolve(path), plan, values: sets } }, values);
		serving = true;
		return true;
	} finally {
		if (!serving) ctx.cleanup();
	}
}

/** Build (unless --no-build) and load the project, without a chain. */
async function loadForTypes(values: Values) {
	if (!values["no-build"]) process.stdout.write(c.gray("  forge build…"));
	const project = await loadProject(values.root as string | undefined ?? process.cwd(), { build: !values["no-build"], profile: values.profile as string | undefined }).finally(() => {
		if (!values["no-build"]) process.stdout.write(process.stdout.isTTY ? "\r\x1b[K" : "\n");
	});
	return { project, contracts: loadArtifacts(project) };
}

async function typesCommand(values: Values) {
	const { project, contracts } = await loadForTypes(values);
	const file = writeTypes(project.root, contracts);
	console.log(`  ${c.green("wrote")} ${relative(process.cwd(), file) || file}`);
	const tsconfig = join(project.root, "tsconfig.json");
	if (!existsSync(tsconfig) || !/"quench"\s*:/.test(readFileSync(tsconfig, "utf8"))) {
		console.log(c.gray(`  for editor types, map "quench" to it in tsconfig.json: ${TSCONFIG_HINT}`));
	}
}

async function newCommand(path: string | undefined, values: Values) {
	if (!path) throw new QuenchError("usage: quench new <plan.ts>   (e.g. quench new deploy/plan.ts)");
	if (!/\.(ts|mts)$/.test(path)) throw new QuenchError(`a plan is a TypeScript file: ${path}.ts?`);
	const { project, contracts } = await loadForTypes(values);
	const pick = contracts.find((x) => x.deployable && !x.blocked && x.category === "src");
	const r = scaffold(project.root, resolve(path), pick);
	writeTypes(project.root, contracts);
	const rel = (p: string) => relative(process.cwd(), p) || p;
	console.log(`  ${c.green("created")} ${rel(r.plan)}${pick ? c.gray(` (deploys ${pick.name}; edit the arguments)`) : ""}`);
	console.log(`  ${c.green("wrote")}   ${rel(join(project.root, ".quench", "quench.d.ts"))} ${c.gray("(editor types; regenerated on every run)")}`);
	if (r.tsconfig === "created") console.log(`  ${c.green("created")} ${rel(join(project.root, "tsconfig.json"))} ${c.gray('(maps "quench" to the types)')}`);
	if (r.tsconfig === "needs-mapping") console.log(c.yellow(`  add to your tsconfig.json for editor types: ${TSCONFIG_HINT}`));
	if (r.gitignore === "added") console.log(`  ${c.green("added")}   .quench/ to .gitignore`);
	console.log();
	console.log(`  next: ${c.bold(`quench ${rel(r.plan)} --dry`)}`);
}

main().catch((err) => {
	if (err instanceof QuenchError) {
		console.error(`${c.red("quench:")} ${err.message}`);
	} else {
		console.error(err);
	}
	process.exit(1);
});
