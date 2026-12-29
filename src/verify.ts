import { stripVTControlCharacters } from "node:util";
import type { Contract } from "./artifacts.ts";
import { blockscoutVar } from "./blockscout.ts";
import { buildStatus } from "./check.ts";
import { globalEnvFile } from "./env.ts";
import { QuenchError } from "./errors.ts";
import type { ForgeConfig } from "./project.ts";
import { solarVersion } from "./solar.ts";
import type { StoredDeployment } from "./store.ts";

// in the order they're offered: Sourcify first (no key, no account)
export const VERIFIERS = ["sourcify", "etherscan", "blockscout"] as const;
export type Verifier = (typeof VERIFIERS)[number];

export type VerifyStatus = "running" | "verified" | "failed";

export type VerifyJob = {
	label: string;
	version: number;
	verifier: Verifier;
	status: VerifyStatus;
	/** what forge printed, as plain text */
	output: string;
	/** a failure quench knows the reason for, and what to do about it */
	hint?: string;
	/** a Blockscout API key would get past it */
	needsKey?: boolean;
	/** the explorer's own page for verifying this contract by hand */
	manual?: string;
	startedAt: number;
};

/** Where the Etherscan key comes from, or undefined if there isn't one. */
export function etherscanKeySource(
	config: ForgeConfig,
	envSources: Record<string, string> = {},
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	if (env.ETHERSCAN_API_KEY) return envSources.ETHERSCAN_API_KEY ?? "environment";
	for (const [alias, e] of Object.entries(config.etherscan ?? {})) {
		const key = e?.key;
		if (!key) continue;
		// `forge config --json` leaves ${VAR} unexpanded; it only works if VAR is set
		const ref = key.match(/^\$\{(\w+)\}$/)?.[1];
		if (ref && !env[ref]) continue;
		return `foundry.toml [etherscan] ${alias}`;
	}
}

/** Which verifiers can be used, and why not. `blockscout` is this chain's explorer, if one is known. */
export function verifierAvailability(
	config: ForgeConfig,
	envSources: Record<string, string> = {},
	env: Record<string, string | undefined> = process.env,
	blockscout?: { explorer?: string; chainId: number },
): Record<Verifier, string | null> {
	return {
		sourcify: null,
		etherscan: etherscanKeySource(config, envSources, env)
			? null
			: `no Etherscan API key: set ETHERSCAN_API_KEY (shell, the project's .env, or ${globalEnvFile()}) or add [etherscan] to foundry.toml`,
		blockscout: blockscout?.explorer
			? null
			: `no Blockscout explorer known for this chain; set ${blockscout ? blockscoutVar(blockscout.chainId) : "QUENCH_BLOCKSCOUT_<chainId>"} to one's URL`,
	};
}

/** Why an imported record can't be verified from this project: forge submits the build's sources, which must be its code. */
export function cannotVerify(r: StoredDeployment, contracts: readonly Contract[]): string | undefined {
	if (!r.imported) return undefined;
	if (buildStatus(r, contracts) !== "same") return `${r.label} v${r.version} was imported, and this build doesn't have its code, so there's no source here to verify it with`;
	if (!r.argsEncoded) return `${r.label} v${r.version} was imported without its constructor arguments, which verifying needs`;
	return undefined;
}

/**
 * Arguments for `forge verify-contract`, using the compiler settings recorded at deploy time.
 * `verifierUrl`: Blockscout's endpoint for the chain (see blockscoutTarget).
 */
export function verifyArgs(root: string, chainId: number, r: StoredDeployment, verifier: Verifier, opts: { verifierUrl?: string } = {}): string[] {
	const { compiler } = r;
	if (!compiler) throw new QuenchError(`${r.label} v${r.version} was imported without its compiler settings`);
	const args = [
		"verify-contract",
		r.address,
		r.artifact,
		"--root", root,
		"--chain", String(chainId),
		"--verifier", verifier,
		"--compiler-version", compiler.version.startsWith("v") ? compiler.version : `v${compiler.version}`,
		"--watch",
	];
	if (verifier === "blockscout" && opts.verifierUrl) args.push("--verifier-url", opts.verifierUrl);
	if (r.argsEncoded && r.argsEncoded !== "0x") args.push("--constructor-args", r.argsEncoded);
	// Solar compiles different code when it knows the addresses; without them, Sourcify finds them in the deployed code
	if (!solarVersion(compiler.version)) for (const [fqn, address] of Object.entries(r.libraries ?? {})) args.push("--libraries", `${fqn}:${address}`);
	if (compiler.optimizer.enabled) args.push("--num-of-optimizations", String(compiler.optimizer.runs));
	if (compiler.evmVersion) args.push("--evm-version", compiler.evmVersion);
	if (compiler.viaIR) args.push("--via-ir");
	return args;
}

/**
 * forge's environment for a verifier. For Blockscout, forge would send the Etherscan key (from the
 * environment or foundry.toml) unless it's given another: its own, or none.
 */
export function verifyEnv(env: Record<string, string | undefined>, verifier: Verifier, blockscoutKey?: string): Record<string, string | undefined> {
	return verifier === "blockscout" ? { ...env, VERIFIER_API_KEY: blockscoutKey ?? "" } : env;
}

/** forge's output for reading in the page: no terminal colors, log timestamps, HTML pages or keys. */
export function cleanOutput(output: string, secrets: (string | undefined)[] = []): string {
	let text = stripVTControlCharacters(output)
		.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+(?=(ERROR|WARN|INFO)\b)/gm, "")
		// an HTML page where JSON was expected, up to the end of what forge logged of it
		.replace(/<!DOCTYPE html[\s\S]*?(<\/html>|$)/gi, "(an HTML page)");
	for (const s of secrets) if (s) text = text.replaceAll(s, "…");
	return text.replace(/\n{3,}/g, "\n\n").trim();
}

/** Run `forge verify-contract`; `challenged`: the explorer answered with a browser check instead of its API. */
export async function runVerify(root: string, args: string[], env: Record<string, string | undefined> = process.env, forge = process.env.QUENCH_FORGE ?? "forge") {
	const proc = Bun.spawn([forge, ...args], { cwd: root, stdout: "pipe", stderr: "pipe", env });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	const raw = [out.trim(), err.trim()].filter(Boolean).join("\n");
	const ok = code === 0 && !/verification failed|fail(ed)? to verify|error:/i.test(stripVTControlCharacters(raw));
	const challenged = !ok && /Just a moment|challenge-platform|cf-chl/i.test(raw);
	return { ok, challenged, output: cleanOutput(raw, [env.VERIFIER_API_KEY, env.ETHERSCAN_API_KEY]) };
}

/** Why a Blockscout browser check stopped forge, and what helps. */
export function challengeHint({ hosted, hasKey }: { hosted: boolean; hasKey: boolean }): { hint: string; needsKey?: boolean } {
	const why = "This explorer is behind a Cloudflare browser check that refuses scripts, so forge couldn't submit.";
	if (hosted && !hasKey) return { hint: `${why} With a Blockscout API key, quench uses Blockscout's API instead, which has no such check.`, needsKey: true };
	return { hint: `${why} Verify it on the explorer's own page, or with another verifier.` };
}
