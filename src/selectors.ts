// Everything in a build with a 4-byte selector or an event topic, and finding it by hex, name or
// signature. Shared with the page.

import type { Abi, AbiFunction, Hex } from "viem";
import { toEventSelector, toFunctionSelector, toFunctionSignature } from "viem";
import type { Contract } from "./artifacts.ts";

export const KINDS = ["interface", "function", "event", "error"] as const;
export type SelectorKind = (typeof KINDS)[number];

export type SelectorEntry = {
	kind: SelectorKind;
	/** an interface's ERC-165 id, a function's or error's selector, an event's topic; absent when an interface has none (see `note`) */
	hex?: Hex;
	name: string;
	/** "transfer(address,uint256)"; an interface's name */
	signature: string;
	/** interface: where it's declared */
	path?: string;
	/** interface: every function in it; its id is of those not `inherited` */
	functions?: { hex: Hex; signature: string; inherited?: true }[];
	/** interface: why there's no id */
	note?: string;
	/** ids of the contracts with it in their ABI, interfaces last (interface: the contracts that have all its functions) */
	contracts: string[];
};

/** What src/interfaces.ts reads from an interface's source: the functions it declares itself, or why that isn't known. */
export type InterfaceInfo = { own: AbiFunction[]; note?: undefined } | { own?: undefined; note: string };

/** "src/Token.sol:Token@0.8.30" → "Token" */
export const contractName = (id: string) => id.slice(id.lastIndexOf(":") + 1).replace(/[@#].*$/, "");

/** type(I).interfaceId */
export function interfaceId(functions: readonly AbiFunction[]): Hex {
	const n = functions.reduce((x, f) => (x ^ Number(toFunctionSelector(f))) >>> 0, 0);
	return `0x${n.toString(16).padStart(8, "0")}`;
}

const RANK: Record<Contract["category"], number> = { src: 0, other: 1, script: 2, test: 3, lib: 4 };

/** Every interface, function, event and error of a build: interfaces first, the project's own before its libraries'. */
export function selectorIndex(contracts: readonly Contract[], interfaceOf: (c: Contract) => InterfaceInfo | undefined): SelectorEntry[] {
	const found = new Map<string, { entry: SelectorEntry; rank: number }>();
	const add = (c: Contract, entry: Omit<SelectorEntry, "contracts">) => {
		const key = `${entry.kind} ${entry.signature}`;
		let e = found.get(key);
		if (!e) found.set(key, (e = { entry: { ...entry, contracts: [] }, rank: RANK[c.category] }));
		e.rank = Math.min(e.rank, RANK[c.category]);
		if (!e.entry.contracts.includes(c.id)) e.entry.contracts.push(c.id);
	};
	const mine = contracts.filter((c) => !c.bundled);
	const interfaces: { c: Contract; info: InterfaceInfo }[] = [];
	const seen = new Set<string>();
	for (const c of mine) {
		const info = interfaceOf(c);
		// one source built with several compilers is still one interface
		if (info && !seen.has(c.fqn)) interfaces.push({ c, info });
		if (info) seen.add(c.fqn);
		for (const [signature, hex] of Object.entries(c.methods ?? {})) add(c, { kind: "function", hex, name: signature.split("(")[0]!, signature });
		for (const x of c.abi) {
			if (x.type === "function" && !c.methods) add(c, { kind: "function", hex: toFunctionSelector(x), name: x.name, signature: toFunctionSignature(x) });
			if (x.type === "event") add(c, { kind: "event", hex: toEventSelector(x), name: x.name, signature: signatureOf(x) });
			if (x.type === "error") add(c, { kind: "error", hex: toFunctionSelector(signatureOf(x)), name: x.name, signature: signatureOf(x) });
		}
	}
	const declaring = new Set(interfaces.map((i) => i.c.fqn));
	const isInterface = (id: string) => declaring.has(id.replace(/[@#].*$/, ""));
	for (const { entry } of found.values()) entry.contracts.sort((a, b) => Number(isInterface(a)) - Number(isInterface(b)));
	const have = mine.filter((c) => !seen.has(c.fqn)).map((c) => ({ id: c.id, selectors: new Set(c.selectors) }));
	for (const { c, info } of interfaces) {
		const functions = c.abi.filter((x): x is AbiFunction => x.type === "function");
		found.set(`interface ${c.fqn}`, {
			rank: RANK[c.category],
			entry: {
				kind: "interface",
				...(info.own?.length ? { hex: interfaceId(info.own) } : { note: info.note ?? "declares no functions of its own" }),
				name: c.name,
				signature: c.name,
				path: c.path,
				functions: functions.map((f) => ({ hex: toFunctionSelector(f), signature: toFunctionSignature(f), ...(info.own && !info.own.includes(f) ? { inherited: true as const } : {}) })),
				contracts: functions.length ? have.filter((h) => functions.every((f) => h.selectors.has(toFunctionSelector(f)))).map((h) => h.id) : [],
			},
		});
	}
	return [...found.values()]
		.sort((a, b) => KINDS.indexOf(a.entry.kind) - KINDS.indexOf(b.entry.kind) || a.rank - b.rank || a.entry.signature.localeCompare(b.entry.signature) || (a.entry.path ?? "").localeCompare(b.entry.path ?? ""))
		.map((x) => x.entry);
}

/** An event's or error's signature, spelled like a function's. */
const signatureOf = (x: Extract<Abi[number], { type: "event" | "error" }>) => toFunctionSignature({ type: "function", name: x.name, inputs: x.inputs, outputs: [], stateMutability: "view" } as AbiFunction);

const isHex = (q: string) => /^0x[0-9a-f]*$/i.test(q);

/**
 * What a search is for: a 4-byte selector or a topic, given whole. Calldata and revert data (a selector,
 * then 32-byte words) count as their selector.
 */
export function wholeHex(query: string): Hex | undefined {
	const q = query.trim().toLowerCase();
	if (!isHex(q)) return undefined;
	const digits = q.length - 2;
	if (digits === 8 || digits === 64) return q as Hex;
	return digits > 8 && (digits - 8) % 64 === 0 ? (q.slice(0, 10) as Hex) : undefined;
}

const ELEMENTARY = /^(address|bool|string|function|bytes([1-9]|[12]\d|3[0-2])?|u?int(\d+)?)(\[\d*\])*$/;

/** A signature written by hand, as it's hashed: names, `indexed` and spaces dropped, uint → uint256. Undefined when it isn't one. */
export function canonicalSignature(query: string): string | undefined {
	const q = query.trim();
	if (!/^[\w$ ]+\(.*\)[^()]*$/.test(q)) return undefined;
	try {
		const s = toFunctionSignature(q as never).replace(/\b(u?int)(?=[,)[\]])/g, "$1256");
		// a contract's, struct's or enum's name isn't what's hashed: its ABI type is
		const types = s.slice(s.indexOf("(")).split(/[(),]/).filter((t) => t && !/^(\[\d*\])+$/.test(t));
		return types.every((t) => ELEMENTARY.test(t)) ? s : undefined;
	} catch {
		return undefined;
	}
}

/** What a signature hashes to, whether or not the build has it. */
export function hashSignature(query: string): { signature: string; selector: Hex; topic: Hex } | undefined {
	const signature = canonicalSignature(query);
	return signature ? { signature, selector: toFunctionSelector(signature), topic: toEventSelector(signature) } : undefined;
}

/**
 * Entries matching a search: hex from the start of a selector or topic (or calldata, by its selector),
 * a signature, or part of a name in any case. Exact names come first.
 */
export function searchSelectors(entries: readonly SelectorEntry[], query: string): SelectorEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...entries];
	if (isHex(q)) {
		const selector = q.slice(0, 10);
		return entries.filter((e) => e.hex && (e.hex.startsWith(q) || (q.length > 10 && q.length !== 66 && e.hex === selector)));
	}
	if (q.includes("(")) {
		const signature = canonicalSignature(query)?.toLowerCase() ?? q.replace(/\s+/g, "");
		return entries.filter((e) => e.signature.toLowerCase().startsWith(signature));
	}
	const matches = entries.filter((e) => e.name.toLowerCase().includes(q));
	const exact = matches.filter((e) => isNamed(e, q));
	return [...exact, ...matches.filter((e) => !exact.includes(e))];
}

const TABLES: Record<SelectorKind, { title: string; head: [string, string, string] }> = {
	interface: { title: "Interfaces", head: ["Interface", "ERC-165 id", "File"] },
	function: { title: "Functions", head: ["Function", "Selector", "Contracts"] },
	event: { title: "Events", head: ["Event", "Topic", "Contracts"] },
	error: { title: "Errors", head: ["Error", "Selector", "Contracts"] },
};

/** One contract's: its functions, events and errors, and the interfaces it has every function of. */
export const selectorsOf = (entries: readonly SelectorEntry[], id: string): Omit<SelectorEntry, "contracts" | "functions">[] =>
	entries.filter((e) => e.contracts.includes(id)).map(({ contracts: _, functions: __, ...e }) => e);

/** Entries as Markdown: a table for each kind there is, titled when there are several. */
export function selectorsMarkdown(entries: readonly SelectorEntry[]): string {
	const kinds = KINDS.filter((k) => entries.some((e) => e.kind === k));
	const code = (s: string) => `\`${s}\``;
	return kinds
		.map((kind) => {
			const { title, head } = TABLES[kind];
			const rows = entries
				.filter((e) => e.kind === kind)
				.map((e) => [code(e.signature), e.hex ? code(e.hex) : "none", kind === "interface" ? e.path! : [...new Set(e.contracts.map(contractName))].join(", ")]);
			const table = [head, ["---", "---", "---"], ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
			return `${kinds.length > 1 ? `## ${title}\n\n` : ""}${table}\n`;
		})
		.join("\n");
}

/** Whether `query` is the entry's name, in any case. */
export const isNamed = (e: SelectorEntry, query: string) => e.name.toLowerCase() === query.trim().toLowerCase();
