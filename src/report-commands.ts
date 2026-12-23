// The read-only commands about the build: quench interfaces, find, sizes and pragmas.

import type { Contract } from "./artifacts.ts";
import { CODE_LIMIT, INITCODE_LIMIT, NEAR_LIMIT } from "./codesize.ts";
import { c } from "./color.ts";
import { interfaceReader } from "./interfaces.ts";
import type { Project } from "./project.ts";
import { contractSizes, pragmas } from "./reports.ts";
import type { SelectorEntry } from "./selectors.ts";
import { contractName, hashSignature, isNamed, searchSelectors, selectorIndex, wholeHex } from "./selectors.ts";
import type { OnlineSignatures } from "./signatures.ts";
import { lookupSignatures } from "./signatures.ts";

type Build = { project: Project; contracts: Contract[] };

const print = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Contracts named before "+3 more". */
const SHOWN = 4;

const hexCell = (e: SelectorEntry) => c.yellow((e.hex ?? "—").padEnd(10));

/** Where it is: an interface's file and the contracts with its functions, else the contracts that have it. */
function where(e: SelectorEntry) {
	const names = [...new Set(e.contracts.map(contractName))];
	const list = names.slice(0, SHOWN).join(", ") + (names.length > SHOWN ? ` +${names.length - SHOWN} more` : "");
	return c.gray(e.kind === "interface" ? [e.path, e.note, list && `functions in ${list}`].filter(Boolean).join(" · ") : list);
}

// a topic is long: signatures aren't lined up after it, or it would push every other row apart
const line = (e: SelectorEntry) => `  ${c.gray(e.kind.padEnd(9))}  ${hexCell(e)}  ${c.bold(e.signature)}  ${where(e)}`;

type Found = { query: string; matches: SelectorEntry[]; hashed?: ReturnType<typeof hashSignature>; online?: OnlineSignatures | { error: string } };

/** `quench interfaces` */
export function interfacesCommand({ project, contracts }: Build, { json = false } = {}) {
	const interfaces = selectorIndex(contracts, interfaceReader(project.root)).filter((e) => e.kind === "interface");
	if (json) return print(interfaces.map(({ hex, name, path, note, functions, contracts }) => ({ interfaceId: hex ?? null, name, file: path, ...(note ? { note } : {}), functions, contracts })));
	if (!interfaces.length) return console.log(c.gray("  no interfaces in this build"));
	const wide = Math.max(...interfaces.map((e) => e.name.length));
	for (const e of interfaces) console.log(`  ${hexCell(e)}  ${c.bold(e.name.padEnd(wide))}  ${where(e)}`);
}

/** `quench find <hex|name|signature>…`; without a build (outside a project) only `online` can answer. */
export async function findCommand(queries: string[], build: Build | undefined, { online = false, json = false } = {}) {
	const entries = build ? selectorIndex(build.contracts, interfaceReader(build.project.root)) : [];
	const found = await Promise.all(
		queries.map(async (query): Promise<Found> => {
			const all = searchSelectors(entries, query);
			const named = all.filter((e) => isNamed(e, query));
			const matches = named.length ? named : all;
			if (matches.length) return { query, matches };
			const hashed = hashSignature(query);
			if (hashed) return { query, matches, hashed };
			const hex = wholeHex(query);
			if (!online || !hex) return { query, matches };
			return { query, matches, online: await lookupSignatures(hex).catch((err) => ({ error: (err as Error).message })) };
		}),
	);
	const missing = found.some((f) => !f.matches.length && !f.hashed && !(f.online && "signatures" in f.online && f.online.signatures.length));
	if (missing) process.exitCode = 1;
	if (json) return print(found);
	found.forEach((f, i) => {
		if (queries.length > 1) console.log(`${i ? "\n" : ""}${c.bold(f.query)}`);
		for (const e of f.matches) console.log(line(e));
		if (f.matches.length) return;
		const missed = build ? "not in this build" : "not in a Foundry project";
		if (f.hashed) {
			console.log(`  ${c.gray("selector")}  ${c.yellow(f.hashed.selector)}  ${c.bold(f.hashed.signature)}  ${c.gray(missed)}`);
			console.log(`  ${c.gray("topic   ")}  ${c.yellow(f.hashed.topic)}`);
		} else if (!f.online) {
			console.log(`  ${c.gray(missed)}${wholeHex(f.query) && !online ? c.gray(" — --online looks it up in a public database") : ""}`);
		} else if ("error" in f.online) {
			console.log(`  ${c.gray(missed)}; ${c.red(`couldn't search online: ${f.online.error}`)}`);
		} else if (!f.online.signatures.length) {
			console.log(`  ${c.gray(`${missed}, and not known to ${f.online.source}`)}`);
		} else {
			const hex = wholeHex(f.query)!;
			const kind = hex.length === 66 ? "event" : "function or error";
			for (const s of f.online.signatures) console.log(`  ${c.gray(kind)}  ${c.yellow(hex)}  ${c.bold(s)}  ${c.gray(`${missed}; from ${f.online.source}`)}`);
		}
	});
}

/** `quench sizes`: with `strict`, fails when a contract is over a limit. */
export function sizesCommand({ contracts }: Build, { all = false, json = false, strict = false } = {}) {
	const rows = contractSizes(contracts, { all });
	const over = rows.filter((r) => r.over).length;
	if (strict && over) process.exitCode = 1;
	if (json) return print(rows);
	if (!rows.length) return console.log(c.gray(`  no deployable contracts${all ? "" : " in src (--all includes libraries and tests)"}`));
	const wide = Math.max(8, ...rows.map((r) => r.name.length));
	const tone = (share: number) => (share > 1 ? c.red : share > NEAR_LIMIT ? c.yellow : (s: string) => s);
	console.log(c.gray(`  ${"contract".padEnd(wide)}  ${"bytes".padStart(7)}  ${"left".padStart(7)}  ${"used".padStart(5)}  ${"init code".padStart(9)}`));
	for (const r of rows) {
		const color = tone(r.code / CODE_LIMIT);
		console.log(
			`  ${c.bold(r.name.padEnd(wide))}  ${color(String(r.code).padStart(7))}  ${color(String(r.left).padStart(7))}  ${color(`${Math.round((r.code / CODE_LIMIT) * 100)}%`.padStart(5))}  ${tone(r.initcode / INITCODE_LIMIT)(String(r.initcode).padStart(9))}  ${c.gray(`${r.path}${r.library ? " · library" : ""}`)}`,
		);
	}
	console.log(c.gray(`\n  limits: ${CODE_LIMIT} bytes of code (EIP-170), ${INITCODE_LIMIT} of init code (EIP-3860)`) + (over ? c.red(` · ${count(over, "contract")} over`) : ""));
}

/** `quench pragmas` */
export function pragmasCommand({ project, contracts }: Build, { all = false, json = false } = {}) {
	const rows = pragmas(project, contracts, { all });
	if (json) return print(rows);
	if (!rows.length) return console.log(c.gray("  no Solidity files"));
	const specs = [...new Set(rows.map((r) => r.pragma))];
	const colors = [c.green, c.cyan, c.yellow, c.magenta, c.blue];
	const label = (p?: string) => p ?? "no pragma";
	const wide = Math.max(...rows.map((r) => label(r.pragma).length));
	const solcWide = Math.max(...rows.map((r) => r.solc.join(", ").length));
	for (const r of rows) {
		const color = r.pragma === undefined ? c.red : colors[specs.indexOf(r.pragma) % colors.length]!;
		console.log(`  ${color(label(r.pragma).padEnd(wide))}  ${c.gray(r.solc.join(", ").padEnd(solcWide))}  ${r.path}`);
	}
	const used = [...new Set(rows.flatMap((r) => r.solc))].sort();
	console.log(c.gray(`\n  ${count(rows.length, "file")}, ${count(specs.length, "pragma")}${used.length ? ` · compiled with solc ${used.join(", ")}` : ""}`));
}
