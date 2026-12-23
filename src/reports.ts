// `quench sizes` and `quench pragmas`: how close contracts are to the code size limit, and which
// Solidity versions the project's files ask for and were compiled with.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Contract } from "./artifacts.ts";
import { byteLength, CODE_LIMIT, INITCODE_LIMIT } from "./codesize.ts";
import type { Project } from "./project.ts";

export type SizeRow = { name: string; path: string; library?: true; code: number; /** bytes left under EIP-170's limit */ left: number; /** creation code, without constructor arguments */ initcode: number; over: boolean };

/** Every deployable contract's code size, biggest first: the ones in src, or `all`. */
export function contractSizes(contracts: readonly Contract[], { all = false } = {}): SizeRow[] {
	return contracts
		.filter((c) => c.deployable && !c.bundled && (all || c.category === "src"))
		.map((c) => {
			const code = byteLength(c.deployedBytecode);
			const initcode = byteLength(c.bytecode);
			return { name: c.name, path: c.path, ...(c.library ? { library: true as const } : {}), code, left: CODE_LIMIT - code, initcode, over: code > CODE_LIMIT || initcode > INITCODE_LIMIT };
		})
		.sort((a, b) => b.code - a.code || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}

export type PragmaRow = { path: string; /** what follows `pragma solidity`; absent when there's none */ pragma?: string; /** the compilers the build used for it, "0.8.30" */ solc: string[] };

/** `pragma solidity` as written, ignoring one in a comment. */
export const pragmaOf = (source: string) => source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "").match(/\bpragma\s+solidity\s+([^;]+);/)?.[1]!.trim().replace(/\s+/g, " ");

function* solidityFiles(dir: string): Generator<string> {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isDirectory()) yield* solidityFiles(p);
		else if (e.name.endsWith(".sol")) yield p;
	}
}

/** Each Solidity file in src, test and script (`all`: and the library files in the build), by pragma, then path. */
export function pragmas(project: Project, contracts: readonly Contract[], { all = false } = {}): PragmaRow[] {
	const { src, test, script } = project.config;
	const solc = new Map<string, Set<string>>();
	for (const c of contracts) {
		if (!c.bundled) solc.set(c.path, (solc.get(c.path) ?? new Set()).add(c.compiler.version.split("+")[0]!));
	}
	const files = new Set([src, test, script].flatMap((dir) => [...solidityFiles(resolve(project.root, dir))]).map((f) => relative(project.root, f)));
	if (all) for (const path of solc.keys()) files.add(path);
	return [...files]
		.flatMap((path): PragmaRow[] => {
			try {
				return [{ path, pragma: pragmaOf(readFileSync(resolve(project.root, path), "utf8")), solc: [...(solc.get(path) ?? [])].sort() }];
			} catch {
				return [];
			}
		})
		.sort((a, b) => (a.pragma ?? "").localeCompare(b.pragma ?? "", undefined, { numeric: true }) || a.path.localeCompare(b.path));
}
