// Can a contract get an ENS primary name after it's deployed? ENSv2's reverse registrars let an
// account name a contract if one of these functions says so (AccountNamerLib in
// ensdomains/contracts-v2). It only takes the ABI to see which of them a contract has.

import type { Abi } from "viem";

const NAMERS: { via: string; name: string; inputs: string[]; output: string }[] = [
	{ via: "Ownable", name: "owner", inputs: [], output: "address" },
	{ via: "IContractNamer", name: "isContractNamer", inputs: ["address"], output: "bool" },
	// DEFAULT_ADMIN_ROLE or ENS_NAMER_ROLE
	{ via: "AccessControl", name: "hasRole", inputs: ["bytes32", "address"], output: "bool" },
];

/**
 * What lets someone name the contract, in the order the registrars ask; empty when nothing does.
 * Undefined when the ABI can't tell: a fallback (a proxy's, say) may answer for functions it doesn't list.
 */
export function nameableVia(abi: Abi): string[] | undefined {
	const via = NAMERS.filter((n) =>
		abi.some((x) => x.type === "function" && x.name === n.name && x.inputs.map((i) => i.type).join() === n.inputs.join() && x.outputs[0]?.type === n.output),
	).map((n) => n.via);
	return via.length || !abi.some((x) => x.type === "fallback") ? via : undefined;
}
