// An interface's ERC-165 id, type(I).interfaceId: the xor of the selectors of the functions it declares
// itself. Its ABI has the inherited ones too, with nothing to tell them apart, so the declarations are
// read from its source.

import type { AbiFunction, AbiParameter } from "viem";
import type { Contract } from "./artifacts.ts";
import { sourceReader, tokenize } from "./solidity.ts";
import type { InterfaceInfo } from "./selectors.ts";

/** A function as declared: its name, and each parameter's type as `typeKey` has it. */
type Declared = { name: string; params: string[] };

/** A type with its scope and array lengths dropped: how a declaration's and the ABI's spelling can be compared. */
const typeKey = (base: string, dims: number) => (base === "uint" ? "uint256" : base === "int" ? "int256" : base) + "[]".repeat(dims);

/** "IERC20 token" → "IERC20", "Lib.Payee[2] calldata p" → "Payee[]"; "?" for a function type. */
function declaredType(tokens: string[]): string {
	if (tokens[0] === "function") return "?";
	let i = 1;
	while (tokens[i] === ".") i += 2;
	return typeKey(tokens[i - 1] ?? "", tokens.filter((t) => t === "[").length);
}

function abiType(p: AbiParameter): string {
	const type = (p.internalType ?? p.type).replace(/^(contract|struct|enum) /, "");
	if (type.startsWith("function")) return "?";
	const [base, ...dims] = type.split("[");
	return typeKey(base!.replace(/ payable$/, "").split(".").at(-1)!, dims.length);
}

/** The interfaces a Solidity file declares, and the functions in each one's own body. */
export function parseInterfaces(source: string): Map<string, Declared[]> {
	const tokens = tokenize(source);
	const out = new Map<string, Declared[]>();
	let depth = 0;
	let current: Declared[] | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t === "{") depth++;
		else if (t === "}") {
			if (--depth === 0) current = undefined;
		} else if (depth === 0 && t === "interface") out.set(tokens[++i]!, (current = []));
		else if (depth === 1 && current && t === "function" && tokens[i + 2] === "(") {
			const name = tokens[i + 1]!;
			const params: string[][] = [[]];
			let nested = 0;
			for (i += 3; i < tokens.length; i++) {
				const p = tokens[i]!;
				if (p === ")" && !nested) break;
				if (p === "(") nested++;
				else if (p === ")") nested--;
				if (p === "," && !nested) params.push([]);
				else params.at(-1)!.push(p);
			}
			current.push({ name, params: params.filter((p) => p.length).map(declaredType) });
		}
	}
	return out;
}

/** The ABI's functions that are declared, or undefined when one can't be found (the ABI is of something else). */
function match(declared: Declared[], functions: AbiFunction[]): AbiFunction[] | undefined {
	const out: AbiFunction[] = [];
	for (const d of declared) {
		const named = functions.filter((f) => f.name === d.name && f.inputs.length === d.params.length);
		const f = named.length === 1 ? named[0] : named.find((f) => f.inputs.every((p, i) => abiType(p) === d.params[i]));
		if (!f) return undefined;
		out.push(f);
	}
	return out;
}

/** Tells a build's interfaces from its contracts, and which functions each declares. */
export function interfaceReader(root: string) {
	const sources = sourceReader(root);
	const parsed = new Map<string, Map<string, Declared[]>>();
	return (c: Contract): InterfaceInfo | undefined => {
		if (c.deployable || c.ctor) return undefined;
		const file = sources(c).find((s) => s.path === c.path);
		if (!file) return undefined;
		let all = parsed.get(file.path);
		if (!all) parsed.set(file.path, (all = parseInterfaces(file.text)));
		const declared = all.get(c.name);
		if (!declared) return undefined;
		if (!file.current) return { note: "edited since the build" };
		const own = match(declared, c.abi.filter((x): x is AbiFunction => x.type === "function"));
		return own ? { own } : { note: "couldn't match its source to its ABI" };
	};
}
