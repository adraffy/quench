import type { ForgeConfig } from "./project.ts";
import type { StoredDeployment } from "./store.ts";

export const VERIFIERS = ["etherscan", "sourcify"] as const;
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

/** Which verifiers can be used, and why not. */
export function verifierAvailability(config: ForgeConfig, env = process.env): Record<Verifier, string | null> {
	const hasKey = !!env.ETHERSCAN_API_KEY || Object.values(config.etherscan ?? {}).some((e) => !!e?.key);
	return {
		etherscan: hasKey ? null : "no Etherscan API key (set ETHERSCAN_API_KEY or [etherscan] in foundry.toml)",
		sourcify: null,
	};
}

/** Arguments for `forge verify-contract`, using the compiler settings recorded at deploy time. */
export function verifyArgs(root: string, chainId: number, r: StoredDeployment, verifier: Verifier): string[] {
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
	if (r.argsEncoded && r.argsEncoded !== "0x") args.push("--constructor-args", r.argsEncoded);
	if (r.compiler.optimizer.enabled) args.push("--num-of-optimizations", String(r.compiler.optimizer.runs));
	if (r.compiler.evmVersion) args.push("--evm-version", r.compiler.evmVersion);
	if (r.compiler.viaIR) args.push("--via-ir");
	return args;
}

/** Run `forge verify-contract`; resolves with success + combined output. */
export async function runVerify(root: string, args: string[], forge = process.env.QUENCH_FORGE ?? "forge") {
	const proc = Bun.spawn([forge, ...args], { cwd: root, stdout: "pipe", stderr: "pipe", env: process.env });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	const output = (out + err).trim();
	const ok = code === 0 && !/verification failed|fail(ed)? to verify|error:/i.test(output);
	return { ok, output };
}
