// `quench rpc`, `quench etherscan` and `quench blockscout`: defaults kept in quench's global .env (owner-only),
// so a shell variable or the project's .env can still override them.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createPublicClient, http } from "viem";
import { findChain, redact, unknownChain } from "./chain.ts";
import { c } from "./color.ts";
import { API_KEYS, globalEnvFile, loadEnvFiles, maskKey, notAKey, parseEnv, rpcVar, setGlobalEnv } from "./env.ts";
import { QuenchError } from "./errors.ts";
import type { KeyCheck, KeyKind } from "./keycheck.ts";
import { checkKey } from "./keycheck.ts";

const tilde = (p: string) => p.replace(homedir(), "~");

const RPC_USAGE = `usage:
  quench rpc                 list saved RPCs
  quench rpc <url>           save the default RPC for the chain it serves (asks it for eth_chainId)
  quench rpc rm <chain>      forget a chain's saved RPC (id or name)`;

/** Where a variable comes from: the shell, the project's .env, or the global .env. */
function sourceOf(name: string, sources: Record<string, string>) {
	if (process.env[name] === undefined) return undefined;
	return sources[name] ?? "shell";
}

/** Is `name` in quench's global .env (even if the shell or project .env overrides it)? */
function saved(name: string) {
	const file = globalEnvFile();
	return existsSync(file) && parseEnv(readFileSync(file, "utf8"))[name] !== undefined;
}

/** Remove a saved variable; errors say why when there's nothing saved. */
function forget(name: string, what: string, sources: Record<string, string>) {
	if (!saved(name)) {
		const from = sourceOf(name, sources);
		throw new QuenchError(from ? `${what} comes from ${from === "shell" ? "your shell" : tilde(from)} (${name}), not from quench's settings` : `no ${what} is saved`);
	}
	setGlobalEnv(name, null);
	console.log(`  ${c.green("removed")} the saved ${what}`);
	// the shell or the project's .env win over the saved value, and still apply
	const from = sourceOf(name, sources);
	if (from && from !== globalEnvFile()) console.log(c.yellow(`  note: ${name} is still set by ${from === "shell" ? "your shell" : tilde(from)}`));
}

const chainLabel = (id: number) => `${findChain(id)?.name ?? "Chain"} (${id})`;

function chainId(ref: string) {
	if (/^\d+$/.test(ref)) return Number(ref);
	const chain = findChain(ref);
	if (!chain) throw unknownChain(ref);
	return chain.id;
}

/** After saving to the global .env: say so if a higher-priority source still wins. */
function overridden(name: string, sources: Record<string, string>) {
	const from = sourceOf(name, sources);
	if (from && from !== globalEnvFile()) {
		console.log(c.yellow(`  note: ${name} is also set by ${from === "shell" ? "your shell" : tilde(from)}, which takes precedence`));
	}
}

export async function rpcCommand(args: string[], values: { chain?: string }) {
	const sources = loadEnvFiles(process.cwd());
	const [first, second] = args;

	if (first === undefined || first === "list" || first === "ls") {
		const saved = Object.keys(process.env)
			.map((k) => k.match(/^QUENCH_RPC_(\d+)$/))
			.filter((m): m is RegExpMatchArray => !!m && !!process.env[m[0]])
			.map((m) => ({ id: Number(m[1]), name: m[0], url: process.env[m[0]]! }))
			.sort((a, b) => a.id - b.id);
		if (!saved.length) {
			console.log(`  no saved RPCs ${c.gray("— save one with")} quench rpc <url>`);
			return;
		}
		const w = Math.max(...saved.map((s) => chainLabel(s.id).length));
		for (const s of saved) {
			const from = sourceOf(s.name, sources)!;
			console.log(`  ${chainLabel(s.id).padEnd(w)}  ${redact(s.url)}  ${c.gray(from === "shell" ? "(shell)" : `(${tilde(from)})`)}`);
		}
		console.log(c.gray(`\n  used when no --rpc is given; a foundry.toml [rpc_endpoints] entry for the chain wins`));
		return;
	}

	if (first === "rm" || first === "remove") {
		if (!second) throw new QuenchError(`which chain?\n${RPC_USAGE}`);
		const id = chainId(second);
		forget(rpcVar(id), `RPC for ${chainLabel(id)}`, sources);
		return;
	}

	if (second !== undefined) throw new QuenchError(RPC_USAGE);
	const url = first;
	if (!/^(https?|wss?):\/\/\S+$/i.test(url)) throw new QuenchError(`not an RPC URL: ${url}\n${RPC_USAGE}`);
	const client = createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 0 }) });
	let id: number;
	try {
		id = await client.getChainId();
	} catch (err) {
		throw new QuenchError(`could not reach ${redact(url)}: ${(err as Error).message.split("\n")[0]}`);
	}
	if (values.chain !== undefined && chainId(values.chain) !== id) {
		throw new QuenchError(`${redact(url)} is ${chainLabel(id)}, not ${values.chain}`);
	}
	// a fork reports the forked chain's id: never save it as that chain's RPC
	const info = (await client.request({ method: "anvil_nodeInfo" } as never).catch(() => undefined)) as { forkConfig?: { forkUrl?: string | null } } | undefined;
	if (info?.forkConfig?.forkUrl) {
		throw new QuenchError(`${redact(url)} is an anvil fork of ${chainLabel(id)}; not saving it as that chain's RPC (pass --rpc instead)`);
	}
	const name = rpcVar(id);
	const file = setGlobalEnv(name, url);
	console.log(`  ${c.green("saved")} ${redact(url)} as the RPC for ${c.bold(chainLabel(id))} ${c.gray(`(${name} in ${tilde(file)})`)}`);
	overridden(name, sources);
}

/** `quench etherscan` and `quench blockscout`: show and check, save (if it works) or forget an API key. */
export async function keyCommand(command: KeyKind, args: string[], values: { chain?: string } = {}) {
	const sources = loadEnvFiles(process.cwd());
	const [first] = args;
	const { name, what, format } = API_KEYS[command];
	const check = (key: string) => checkKey(command, key, values.chain === undefined ? 1 : chainId(values.chain));
	const show = (r: KeyCheck) => console.log(`  ${r.status === "ok" ? c.green(`✓ ${r.message}`) : r.status === "rejected" ? c.red(`✗ ${r.message}`) : c.yellow(`! ${r.status === "unchecked" ? `not checked: ${r.message}` : r.message}`)}`);

	if (first === undefined) {
		const key = process.env[name];
		if (!key) {
			const also = command === "etherscan" ? "(or add [etherscan] to foundry.toml)" : "(get one at dev.blockscout.com)";
			console.log(`  no ${what} ${c.gray("— save one with")} quench ${command} <key> ${c.gray(also)}`);
			return;
		}
		const from = sourceOf(name, sources)!;
		console.log(`  ${maskKey(key)} ${c.gray(from === "shell" ? "(shell)" : `(${tilde(from)})`)}`);
		show(await check(key));
		return;
	}

	if (first === "rm" || first === "remove") {
		forget(name, what, sources);
		return;
	}

	if (!format.test(first)) {
		throw new QuenchError(`${notAKey(API_KEYS[command])}
usage:
  quench ${command}           show the ${what} in use, and check it
  quench ${command} <key>     check it, then save it
  quench ${command} rm        forget it`);
	}
	const result = await check(first);
	if (result.status === "rejected") throw new QuenchError(`${result.message}; it wasn't saved`);
	const file = setGlobalEnv(name, first);
	show(result);
	console.log(`  ${c.green("saved")} the ${what} ${c.gray(`(${name} in ${tilde(file)})`)}`);
	overridden(name, sources);
}
