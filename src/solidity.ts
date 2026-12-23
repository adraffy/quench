// Reading Solidity source for what the compiler's output leaves out (enum members, which functions an
// interface declares itself, pragmas). A scanner, not a parser: enough to find declarations by their braces.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Hex } from "viem";
import { keccak256, toBytes } from "viem";
import type { Contract } from "./artifacts.ts";

/** Comments and strings first, so a brace or a keyword inside one doesn't count. */
const TOKENS = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[\w$]+|\S/g;

/** The words and punctuation of a source file, without its comments and strings. */
export const tokenize = (source: string) => (source.match(TOKENS) ?? []).filter((t) => !/^(\/\/|\/\*|["'])/.test(t));

/** A source file as it is on disk, and whether that's what the contract was compiled from. */
export type SourceText = { path: string; text: string; current: boolean };

/** Reads the source files contracts were compiled from, each once. One that isn't there is left out. */
export function sourceReader(root: string) {
	const files = new Map<string, { text: string; hash: Hex } | undefined>();
	const read = (path: string) => {
		if (!files.has(path)) {
			let file: { text: string; hash: Hex } | undefined;
			try {
				const text = readFileSync(resolve(root, path), "utf8");
				file = { text, hash: keccak256(toBytes(text)) };
			} catch {}
			files.set(path, file);
		}
		return files.get(path);
	};
	return (c: Pick<Contract, "rawMetadata">): SourceText[] => {
		let sources: Record<string, { keccak256?: string }> = {};
		try {
			sources = JSON.parse(c.rawMetadata).sources ?? {};
		} catch {}
		return Object.entries(sources).flatMap(([path, { keccak256: hash }]) => {
			const file = read(path);
			return file ? [{ path, text: file.text, current: file.hash === hash }] : [];
		});
	};
}
