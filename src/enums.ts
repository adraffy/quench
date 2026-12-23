// The member names of the enums in a contract's ABI. The ABI only names the type ("enum Registry.Mode",
// a uint8), so the names are read from the source files the contract was compiled from.

import type { Abi } from "viem";
import type { Contract } from "./artifacts.ts";
import { sourceReader, tokenize } from "./solidity.ts";
import type { Enums } from "./values.ts";

/** Every enum a Solidity file declares, by the name the ABI uses: "Mode", or "Registry.Mode" inside a contract. */
export function parseEnums(source: string): Enums {
	const tokens = tokenize(source);
	const out: Enums = {};
	let depth = 0;
	let owner: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i]!;
		if (t === "enum" && tokens[i + 2] === "{") {
			const end = tokens.indexOf("}", i);
			if (end < 0) break;
			out[`${owner ? `${owner}.` : ""}${tokens[i + 1]}`] = tokens.slice(i + 3, end).filter((x) => x !== ",");
			i = end;
		} else if (depth === 0 && (t === "contract" || t === "interface" || t === "library")) owner = tokens[++i];
		else if (t === "{") depth++;
		else if (t === "}" && --depth === 0) owner = undefined;
	}
	return out;
}

/** The enums an ABI's parameters use, by name. */
export function enumsIn(abi: Abi): string[] {
	return [...new Set([...JSON.stringify(abi).matchAll(/"internalType":"enum ([^"[]+)/g)].map((m) => m[1]!))];
}

/** Reads enum names for a build's contracts, parsing each source file once. */
export function enumReader(root: string) {
	const sources = sourceReader(root);
	const parsed = new Map<string, Enums>();
	const enumsOf = (path: string, text: string) => {
		let e = parsed.get(path);
		if (!e) parsed.set(path, (e = /\benum\b/.test(text) ? parseEnums(text) : {}));
		return e;
	};
	/** `c`'s enums. One is left out when its source is missing or was edited since the build: its members may differ. */
	return (c: Pick<Contract, "abi" | "rawMetadata">): Enums | undefined => {
		const used = enumsIn(c.abi);
		if (!used.length) return undefined;
		const found = sources(c).flatMap((s) => (s.current ? [enumsOf(s.path, s.text)] : []));
		const out: Enums = {};
		for (const name of used) {
			const all = found.flatMap((f) => (Object.hasOwn(f, name) ? [f[name]!] : []));
			// two files can declare an enum by the same name: use it only when they agree
			if (all.length && all.every((m) => m.join() === all[0]!.join())) out[name] = all[0]!;
		}
		return Object.keys(out).length ? out : undefined;
	};
}
