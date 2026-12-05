// `quench check` and the Deployments tab's Status column: does each record still match the chain,
// and has the build moved on since each label's latest version was deployed?

import type { Address, Hex, PublicClient } from "viem";
import type { Contract } from "./artifacts.ts";
import { sameCode } from "./link.ts";
import { implementationOf } from "./proxy.ts";
import type { StoredDeployment } from "./store.ts";

/** ok: the recorded code is at the address · missing: no code there · different: other code there · error: the RPC failed */
export type CodeStatus = "ok" | "missing" | "different" | "error";
/** For each label's latest version: same code in the build, different code, or the contract isn't in the build anymore. */
export type BuildStatus = "same" | "changed" | "gone";

export type CheckResult = {
	label: string;
	version: number;
	address: string;
	artifact: string;
	code: CodeStatus;
	error?: string;
	build?: BuildStatus;
	/** a proxy whose ERC-1967 slot holds another implementation than its record says (upgraded some other way) */
	implementation?: string;
};

/**
 * Whether code read from the chain is the recorded runtime code. The recorded code has zeros where
 * immutables go (the constructor fills them in), so those bytes may differ; nothing else may.
 */
export function codeMatches(onChain: Hex, recorded: Hex): boolean {
	const a = onChain.slice(2).toLowerCase();
	const b = recorded.slice(2).toLowerCase();
	if (a.length !== b.length || !a.length) return false;
	for (let i = 0; i < a.length; i += 2) {
		if (a[i] === b[i] && a[i + 1] === b[i + 1]) continue;
		if (b[i] !== "0" || b[i + 1] !== "0") return false;
	}
	return true;
}

/** How the build compares with what `r` deployed (same code ignores metadata, as in version reuse). */
export function buildStatus(r: StoredDeployment, contracts: readonly Contract[]): BuildStatus {
	const built = contracts.filter((c) => c.fqn === r.artifact);
	if (!built.length) return "gone";
	return built.some((c) => sameCode(r, c)) ? "same" : "changed";
}

/** Each label's latest record. */
function latestOf(records: readonly StoredDeployment[]): Set<StoredDeployment> {
	const latest = new Map<string, StoredDeployment>();
	for (const r of records) if ((latest.get(r.label)?.version ?? 0) < r.version) latest.set(r.label, r);
	return new Set(latest.values());
}

/** Check every record against the chain (a few at a time); the build only for each label's latest version. */
export async function checkRecords(client: PublicClient, records: readonly StoredDeployment[], contracts?: readonly Contract[]): Promise<CheckResult[]> {
	const latest = latestOf(records);
	const one = async (r: StoredDeployment): Promise<CheckResult> => {
		const base = { label: r.label, version: r.version, address: r.address, artifact: r.artifact };
		const build = contracts && latest.has(r) ? { build: buildStatus(r, contracts) } : {};
		try {
			const code = await client.getCode({ address: r.address });
			const status: CodeStatus = !code || code === "0x" ? "missing" : codeMatches(code, r.deployedBytecode) ? "ok" : "different";
			if (status === "ok" && r.proxy) {
				const now = await implementationOf(client, r.address as Address);
				if (now && now.toLowerCase() !== r.proxy.implementation.toLowerCase()) return { ...base, code: status, implementation: now, ...build };
			}
			return { ...base, code: status, ...build };
		} catch (err) {
			return { ...base, code: "error", error: (err as Error).message.split("\n")[0], ...build };
		}
	};
	const out: CheckResult[] = new Array(records.length);
	let next = 0;
	const worker = async () => {
		while (next < records.length) {
			const i = next++;
			out[i] = await one(records[i]!);
		}
	};
	await Promise.all(Array.from({ length: Math.min(8, records.length) }, worker));
	return out;
}

/** Results that should fail CI: code missing or different, the RPC failing, and with `strict` a build that moved on. */
export const isProblem = (r: CheckResult, strict = false) => r.code !== "ok" || !!r.implementation || (strict && r.build === "changed");
