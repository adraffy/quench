// A function, event or error as it reads in Solidity, with the names of its parameters and types.

import type { Abi, AbiEvent, AbiFunction, AbiParameter } from "viem";

export type AbiError = Extract<Abi[number], { type: "error" }>;

/** "IERC20 asset_", "Payee[] payees_", "uint256": the Solidity type when the ABI type hides it */
export function paramText(p: AbiParameter) {
	const it = (p as { internalType?: string }).internalType;
	const named = it && /^(contract|struct|enum) /.test(it) ? it.replace(/^(contract|struct|enum) /, "").split(".").at(-1)! : p.type;
	return p.name ? `${named} ${p.name}` : named;
}

/** "Transfer(address indexed from, address indexed to, uint256 value)" */
export function signature(x: AbiFunction | AbiEvent | AbiError) {
	const params = x.inputs.map((p) => (x.type === "event" && (p as { indexed?: boolean }).indexed ? paramText(p).replace(/^(\S+)/, "$1 indexed") : paramText(p)));
	return `${x.name}(${params.join(", ")})`;
}

/** What a function returns: " → uint256", " → (uint256 a, bool b)", or nothing */
export const returnsText = (f: AbiFunction) => (f.outputs.length ? ` → ${f.outputs.length === 1 ? paramText(f.outputs[0]!) : `(${f.outputs.map(paramText).join(", ")})`}` : "");
