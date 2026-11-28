#!/usr/bin/env bun
import { homedir, hostname } from "node:os";
import { parseArgs } from "node:util";
import { startApp } from "./app.ts";
import { redact } from "./chain.ts";
import { c } from "./color.ts";
import { QuenchError } from "./errors.ts";
import { etherscanKeySource } from "./verify.ts";
import { canOpenBrowser, isRemoteSession, openBrowser } from "./open.ts";
import { isLoopback } from "./server.ts";
import { upgrade } from "./upgrade.ts";

const HELP = `quench — browser-signed deployments for Foundry projects

usage:
  quench [options]              pick a contract and deploy it from the browser
  quench <script.ts> [options]  run a deployment script (not implemented yet)
  quench upgrade                update quench to the latest version

options:
  --chain <id|name>   target chain (default: 1, mainnet)
  --rpc <url>         RPC URL (default: foundry.toml rpc_endpoints, then the chain's public RPC)
  --anvil             deploy to a throwaway anvil that quench starts: fresh, or a fork
                      of --chain/--rpc if given. Uses anvil's test accounts (no
                      browser wallet needed); records aren't saved to deployments/.
                      An --rpc that points at an anvil is detected and treated the same.
  --root <dir>        project directory (default: nearest foundry.toml upward from cwd)
  --port <n>          server port (default: 4321, or the next free one)
  --lan               listen on all interfaces and print this machine's LAN URL(s),
                      e.g. http://192.168.1.20:4321 (same as --host 0.0.0.0)
  --host <addr>       interface to listen on (default: 127.0.0.1)
  --open / --no-open  open the browser (default: open, unless running over SSH)
  --no-build          skip \`forge build\`
  -v, --verbose       show forge's full build output (warnings, lint findings)
  -h, --help          show this help
`;

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			chain: { type: "string" },
			rpc: { type: "string" },
			root: { type: "string" },
			port: { type: "string" },
			host: { type: "string" },
			lan: { type: "boolean" },
			open: { type: "boolean" },
			"no-open": { type: "boolean" },
			"no-build": { type: "boolean" },
			anvil: { type: "boolean" },
			verbose: { type: "boolean", short: "v" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		console.log(HELP);
		return;
	}
	if (positionals[0] === "upgrade") {
		if (positionals.length > 1) throw new QuenchError("usage: quench upgrade");
		return upgrade();
	}
	if (positionals.length) {
		throw new QuenchError(`script mode isn't implemented yet (got ${positionals[0]})`);
	}
	if (values.lan && values.host) throw new QuenchError("pass either --lan or --host, not both");
	const host = values.lan ? "0.0.0.0" : values.host;
	let port: number | undefined;
	if (values.port !== undefined) {
		port = Number(values.port);
		if (!Number.isInteger(port) || port < 0 || port > 65535) throw new QuenchError(`invalid --port ${values.port}`);
	}

	const verbose = !!values.verbose;
	if (!values["no-build"]) process.stdout.write(c.gray("  forge build…"));
	const { ctx, server } = await startApp({
		cwd: values.root,
		chain: values.chain ?? (values.rpc || values.anvil ? undefined : "1"),
		anvil: values.anvil,
		rpc: values.rpc,
		build: !values["no-build"],
		port,
		hostname: host,
	}).finally(() => {
		if (!values["no-build"] && process.stdout.isTTY) process.stdout.write("\r\x1b[K");
		else if (!values["no-build"]) process.stdout.write("\n");
	});

	const row = (k: string, v: string) => console.log(`  ${c.gray(k.padEnd(9))} ${v}`);
	const { chain } = ctx.chain;
	const deployable = ctx.contracts.filter((x) => x.deployable && x.category === "src").length;
	const b = ctx.project.build;
	if (b) {
		const what = b.compiled
			? `compiled ${b.compiled.files} file${b.compiled.files === 1 ? "" : "s"} with solc ${b.compiled.solc.join(", ")}`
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
		row("rpc", `${redact(ctx.chain.rpcUrl)} ${c.gray(`(${ctx.chain.rpcSource})`)}`);
	}
	row("project", ctx.root.replace(homedir(), "~"));
	row("contracts", `${deployable} deployable in src ${c.gray(`(${ctx.contracts.length} artifacts)`)}`);
	if (!ctx.anvil) {
		row("records", `${ctx.store.all().length} in ${ctx.store.dir.replace(homedir(), "~")}`);
		const key = etherscanKeySource(ctx.project.config, ctx.project.envSources);
		row("verify", key ? `Etherscan ${c.gray(`(key from ${key.replace(homedir(), "~")})`)}, Sourcify` : `Sourcify ${c.gray("(no Etherscan key — add one in Settings)")}`);
	}
	if (!ctx.chain.create2) row("warning", c.yellow("no CREATE2 factory on this chain; only CREATE is available"));
	console.log();
	for (const url of server.urls) console.log(`  ${c.bold("quench →")} ${c.cyan(c.underline(url))}`);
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
}

main().catch((err) => {
	if (err instanceof QuenchError) {
		console.error(`${c.red("quench:")} ${err.message}`);
	} else {
		console.error(err);
	}
	process.exit(1);
});
