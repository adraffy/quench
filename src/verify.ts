import { blockscoutApi, blockscoutVar } from "./blockscout.ts";
import { globalEnvFile } from "./env.ts";
import type { ForgeConfig } from "./project.ts";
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
	output: string;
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

/** Arguments for `forge verify-contract`, using the compiler settings recorded at deploy time. */
export function verifyArgs(root: string, chainId: number, r: StoredDeployment, verifier: Verifier, opts: { blockscout?: string } = {}): string[] {
	const args = [
		"verify-contract",
		r.address,
		r.artifact,
		"--root", root,
		"--chain", String(chainId),
		"--verifier", verifier,
		"--compiler-version", r.compiler.version.startsWith("v") ? r.compiler.version : `v${r.compiler.version}`,
		"--watch",
	];
	if (verifier === "blockscout" && opts.blockscout) args.push("--verifier-url", blockscoutApi(opts.blockscout));
	if (r.argsEncoded && r.argsEncoded !== "0x") args.push("--constructor-args", r.argsEncoded);
	for (const [fqn, address] of Object.entries(r.libraries ?? {})) args.push("--libraries", `${fqn}:${address}`);
	if (r.compiler.optimizer.enabled) args.push("--num-of-optimizations", String(r.compiler.optimizer.runs));
	if (r.compiler.evmVersion) args.push("--evm-version", r.compiler.evmVersion);
	if (r.compiler.viaIR) args.push("--via-ir");
	return args;
}

/** Run `forge verify-contract`; resolves with success + combined output. */
export async function runVerify(root: string, args: string[], env: Record<string, string | undefined> = process.env, forge = process.env.QUENCH_FORGE ?? "forge") {
	const proc = Bun.spawn([forge, ...args], { cwd: root, stdout: "pipe", stderr: "pipe", env });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	let output = (out + err).trim();
	const ok = code === 0 && !/verification failed|fail(ed)? to verify|error:/i.test(output);
	// an explorer behind a bot check answers forge with an HTML challenge page
	if (!ok && /Just a moment|challenge-platform|cf-chl/i.test(output)) {
		output = "The explorer answered with a browser check (Cloudflare) instead of its API, so forge couldn't submit. Try again later, or verify on another explorer.\n\n" + output.replace(/<!DOCTYPE[\s\S]*$/i, "").trim();
	}
	return { ok, output };
}
