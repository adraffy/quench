// The member names of the enums in a contract's ABI. The ABI only names the type ("enum Registry.Mode",
// a uint8), so the names are read from the source files the contract was compiled from.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Abi, Hex } from "viem";
import { keccak256, toBytes } from "viem";
import type { Contract } from "./artifacts.ts";
import type { Enums } from "./values.ts";

/** Comments and strings first, so a brace or "enum" inside one doesn't count. */
const TOKENS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[\w$]+|\S/g;

/** Every enum a Solidity file declares, by the name the ABI uses: "Mode", or "Registry.Mode" inside a contract. */
export function parseEnums(source: string): Enums {
	const tokens = (source.match(TOKENS) ?? []).filter((t) => !/^(\/\/|\/\*|["'])/.test(t));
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
	const files = new Map<string, { hash: Hex; enums: Enums } | undefined>();
	const read = (path: string) => {
		if (!files.has(path)) {
			let file: { hash: Hex; enums: Enums } | undefined;
			try {
				const text = readFileSync(resolve(root, path), "utf8");
				if (/\benum\b/.test(text)) file = { hash: keccak256(toBytes(text)), enums: parseEnums(text) };
			} catch {}
			files.set(path, file);
		}
		return files.get(path);
	};
	/** `c`'s enums. One is left out when its source is missing or was edited since the build: its members may differ. */
	return (c: Pick<Contract, "abi" | "rawMetadata">): Enums | undefined => {
		const used = enumsIn(c.abi);
		if (!used.length) return undefined;
		let sources: Record<string, { keccak256?: string }> = {};
		try {
			sources = JSON.parse(c.rawMetadata).sources ?? {};
		} catch {}
		const found = Object.entries(sources).flatMap(([path, { keccak256: hash }]) => {
			const file = read(path);
			return file && file.hash === hash ? [file.enums] : [];
		});
		const out: Enums = {};
		for (const name of used) {
			const all = found.flatMap((f) => (Object.hasOwn(f, name) ? [f[name]!] : []));
			// two files can declare an enum by the same name: use it only when they agree
			if (all.length && all.every((m) => m.join() === all[0]!.join())) out[name] = all[0]!;
		}
		return Object.keys(out).length ? out : undefined;
	};
}
