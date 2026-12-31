// Download → Report: everything the page knows about a deployment and its contract, as one Markdown
// document, for a pull request, a review or an audit. It's made from the preview, before anything is sent.

import type { Abi, AbiEvent, AbiFunction, AbiParameter, Hex } from "viem";
import { decodeAbiParameters, decodeFunctionData, parseAbiParameters, size, toFunctionSignature } from "viem";
import type { EventParam } from "../../src/script/events.ts";
import { paramsOf } from "../../src/script/events.ts";
import type { selectorsOf } from "../../src/selectors.ts";
import type { Enums } from "../../src/values.ts";
import { memberOf } from "../../src/values.ts";
import type { ContractInfo, PrepareResult, Session, StorageLayout } from "../api.ts";
import type { Doc, Docs } from "../components/ContractDialog.tsx";
import { compilerLabel, fmtFee, fmtGwei, fmtNative, fmtUsd, nameableText, nameableVia } from "./format.ts";
import type { AbiError } from "./signature.ts";
import { returnsText, signature } from "./signature.ts";

export type ReportInput = {
	contract: ContractInfo;
	preview: PrepareResult;
	abi: Abi;
	docs: Docs;
	selectors: ReturnType<typeof selectorsOf>;
	/** the storage layout, or why it couldn't be read */
	storage: StorageLayout | { error: string };
	chain: Session["chain"];
	/** the gas token in USD, when the page shows prices */
	usd?: number;
	explorer(kind: "address", address: string): string | undefined;
	date: Date;
};

type Rows = (readonly (string | undefined)[])[];

/** Text inside a table's cell: one line, no column breaks, no HTML. */
const cell = (s: string) => s.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|").trim();
/** Someone else's text (NatSpec, a warning): not HTML either. */
const prose = (s: string) => s.replace(/</g, "&lt;");
/** Code, even with backticks in it. */
const code = (s: string) => {
	const ticks = "`".repeat(Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
	const pad = ticks.length > 1 ? " " : "";
	return `${ticks}${pad}${s}${pad}${ticks}`;
};
const num = (n: number | string) => BigInt(n).toLocaleString("en-US");

const table = (head: string[], rows: Rows) => [head, head.map(() => "---"), ...rows.map((r) => r.map((c) => cell(c ?? "")))].map((r) => `| ${r.join(" | ")} |`).join("\n");
/** A table without the columns that no row fills. */
const filled = (head: string[], rows: Rows) => {
	const used = head.map((_, i) => i === 0 || rows.some((r) => r[i]));
	return table(head.filter((_, i) => used[i]), rows.map((r) => r.filter((_, i) => used[i])));
};
/** "**Name**: value" lines, without the ones there's nothing to say about. */
const facts = (rows: [string, string | undefined][]) => rows.filter(([, v]) => v).map(([k, v]) => `- **${k}**: ${v}`).join("\n");

const docText = (d: Doc | undefined) => prose([d?.notice, d?.details].filter(Boolean).join(" "));
/** A NatSpec entry by signature (own keys only: "constructor" must not find Object's). */
const docOf = (m: Record<string, Doc>, key: string) => (Object.hasOwn(m, key) ? m[key] : undefined);

/** An argument in full, an enum's with its member's name. */
function valueText(v: unknown, p: EventParam): string {
	const member = memberOf(v, p.members);
	if (member) return `${code(String(v))} (${member})`;
	const text = typeof v === "object" ? JSON.stringify(v, (_, x: unknown) => (typeof x === "bigint" ? x.toString() : x)) : typeof v === "string" && (/^\s*$|\n|^\s|\s$/.test(v)) ? JSON.stringify(v) : String(v);
	return code(text);
}

function argsTable(params: readonly EventParam[], values: readonly unknown[], docs?: Record<string, string>) {
	return filled(["Name", "Type", "Value", "Description"], params.map((p, i) => [p.name ? code(p.name) : String(i), code(p.type), valueText(values[i], p), prose(docs?.[p.name] ?? "")]));
}

function decode(inputs: readonly AbiParameter[], data: Hex): readonly unknown[] | undefined {
	try {
		return decodeAbiParameters(inputs, data) as readonly unknown[];
	} catch {
		return undefined;
	}
}

/** The call a proxy makes on deploying, or on an upgrade: what it is, and its arguments. */
function callSection(title: string, data: Hex, abi: Abi, docs: Docs, enums?: Enums): string[] {
	if (size(data) < 4) return [];
	try {
		const { functionName, args = [] } = decodeFunctionData({ abi, data });
		const fn = abi.find((x): x is AbiFunction => x.type === "function" && x.name === functionName && x.inputs.length === args.length)!;
		const doc = docOf(docs.methods, toFunctionSignature(fn));
		return [`## ${title}`, code(toFunctionSignature(fn)), docText(doc), args.length ? argsTable(paramsOf(fn.inputs, enums), args, doc?.params) : ""];
	} catch {
		return [`## ${title}`, fence(data)];
	}
}

const fence = (s: string) => `\`\`\`\n${s}\n\`\`\``;

/** What a proxy's constructor was given last: the call to its implementation. */
function initializerData(p: PrepareResult): Hex | undefined {
	if (!p.proxy || !p.argsEncoded) return undefined;
	return decode(parseAbiParameters(p.proxy.kind === "ownable" ? "address, address, bytes" : "address, bytes"), p.argsEncoded)?.at(-1) as Hex | undefined;
}

const upgradeData = (p: PrepareResult): Hex | undefined => {
	if (!p.tx) return undefined;
	return decode(parseAbiParameters("address, bytes"), `0x${p.tx.data.slice(10)}`)?.[1] as Hex | undefined;
};

const maxed = (likely: string, max: string) => (likely === max ? likely : `${likely} (at most ${max})`);

export function reportMarkdown({ contract: c, preview: p, abi, docs, selectors, storage, chain, usd, explorer, date }: ReportInput): string {
	const sym = chain.nativeCurrency.symbol;
	const address = (a: string) => {
		const url = explorer("address", a);
		return url ? `[${code(a)}](${url})` : code(a);
	};
	const byRecord = (a: string, label?: string, version?: number) => `${address(a)}${label && version !== undefined ? ` (${label} v${version})` : ""}`;
	const { fees: f, cost, l1Fee, tx } = p;
	const gasPrice = f && (f.baseFeePerGas ? BigInt(f.baseFeePerGas) + BigInt(f.maxPriorityFeePerGas ?? 0) : BigInt(f.maxFeePerGas));
	const nameable = nameableVia(c.nameable, p.proxy?.kind === "ownable");
	const initializer = initializerData(p);
	const [created, verb] = p.upgrade ? ["Upgrade", "upgrades"] : ["Deployment", "deploys"];

	const out = [
		`# ${p.label ?? c.name}${p.version === undefined ? "" : ` v${p.version}`}`,
		docs.title && `**${prose(docs.title)}**`,
		docs.notice && prose(docs.notice),
		docs.details && prose(docs.details),
		`*From quench's preview on ${date.toISOString().slice(0, 16).replace("T", " ")} UTC, before the transaction that ${verb} it was sent. Costs are estimates.*`,

		`## ${created}`,
		facts([
			["Chain", `${chain.name} (${chain.id})`],
			[p.upgrade ? "Proxy" : "Predicted address", p.predictedAddress && address(p.predictedAddress)],
			["From implementation", p.upgrade && address(p.upgrade.from)],
			["To implementation", p.upgrade && byRecord(p.upgrade.to, p.upgrade.implementationLabel, p.upgrade.implementationVersion)],
			["Method", p.upgrade ? code("upgradeToAndCall") : p.method?.toUpperCase()],
			["Salt", p.salt && code(p.salt)],
			["Proxy", p.proxy && (p.proxy.kind === "ownable" ? "ERC-1967, upgraded by its owner" : "ERC-1967, upgraded by its implementation (UUPS)")],
			["Proxy's owner", p.proxy?.owner && address(p.proxy.owner)],
			["Implementation", p.proxy && byRecord(p.proxy.implementation, p.proxy.implementationLabel, p.proxy.implementationVersion)],
			["Value", tx && BigInt(tx.value) > 0n ? fmtNative(tx.value, sym) : undefined],
			["Gas", p.gas && num(p.gas)],
			["Gas price", f && `${maxed(fmtGwei(gasPrice!), fmtGwei(f.maxFeePerGas))} gwei`],
			["L1 data fee", l1Fee && BigInt(l1Fee.wei) > 0n ? `${fmtFee(l1Fee.wei, sym)}, in the ${l1Fee.inGas ? "gas" : "cost"}` : undefined],
			["Cost", cost && maxed(fmtNative(cost.likely, sym), fmtNative(cost.max, sym)) + (usd === undefined ? "" : `, ${maxed(fmtUsd(cost.likely, usd), fmtUsd(cost.max, usd))}`)],
			["Calldata", tx && `${num(size(tx.data))} bytes`],
			["Init code", p.size?.initcode ? `${num(p.size.initcode)} bytes` : undefined],
			["ENS", nameable && (nameable.length ? `nameable via ${nameableText(nameable, p.proxy?.kind === "ownable")}` : "not nameable")],
		]),
		...(p.errors.length ? ["### Errors", p.errors.map((e) => `- ${prose(e.message)}`).join("\n")] : []),
		...(p.warnings.length ? ["### Warnings", p.warnings.map((w) => `- ${prose(w)}`).join("\n")] : []),
		...ctorSection(p, c, docs),
		...(initializer ? callSection("Initializer", initializer, abi, docs, c.enums) : []),
		...(p.upgrade ? callSection("Call on upgrade", upgradeData(p) ?? "0x", abi, docs, c.enums) : []),
		...(Object.keys(p.libraries ?? {}).length ? ["## Libraries", table(["Library", "Address"], Object.entries(p.libraries!).map(([fqn, a]) => [code(fqn), address(a)]))] : []),

		"## Contract",
		facts([
			["Source", code(c.fqn)],
			["Compiler", `${compilerLabel(c.compiler)} (${code(c.compiler)})`],
			["Optimizer", c.optimizer.enabled ? `${num(c.optimizer.runs)} runs` : "off"],
			["Via IR", c.viaIR ? "yes" : undefined],
			["EVM version", c.evmVersion ?? undefined],
			["Code size", `${num(c.codeSize)} bytes`],
			["Author", docs.author && prose(docs.author)],
		]),
		...abiSections(abi, docs, selectors),
		...storageSection(storage, c),
	];
	return `${out.filter(Boolean).join("\n\n")}\n`;
}

function ctorSection(p: PrepareResult, c: ContractInfo, docs: Docs): string[] {
	const inputs = c.ctor?.inputs ?? [];
	// a proxy's are its implementation and the call to it, and an upgrade has none
	if (p.proxy || p.upgrade || !inputs.length || !p.argsEncoded) return [];
	const values = decode(inputs, p.argsEncoded);
	const doc = docOf(docs.methods, "constructor");
	return ["## Constructor arguments", docText(doc), values ? argsTable(paramsOf(inputs, c.enums), values, doc?.params) : "", "ABI-encoded:", fence(p.argsEncoded)];
}

const TITLES = { function: "Functions", event: "Events", error: "Errors" } as const;

function abiSections(abi: Abi, docs: Docs, selectors: ReportInput["selectors"]): string[] {
	// the build's hashes are the ones to list: a library's functions can take types that the ABI only names
	const item = new Map<string, AbiFunction | AbiEvent | AbiError>();
	for (const x of abi) {
		if (x.type === "function" || x.type === "event" || x.type === "error") item.set(`${x.type} ${toFunctionSignature({ type: "function", name: x.name, inputs: x.inputs, outputs: [], stateMutability: "view" } as AbiFunction)}`, x);
	}
	const of = (kind: string) => selectors.filter((e) => e.kind === kind);
	const text = (e: (typeof selectors)[number]) => {
		const x = item.get(`${e.kind} ${e.signature}`);
		return code(x ? `${signature(x)}${x.type === "function" ? returnsText(x) : ""}` : e.signature);
	};
	const access = (e: (typeof selectors)[number]) => {
		const x = item.get(`${e.kind} ${e.signature}`);
		return x?.type === "function" && x.stateMutability !== "nonpayable" ? x.stateMutability : "";
	};
	const sections = (["function", "event", "error"] as const).flatMap((kind) => {
		const rows = of(kind);
		if (!rows.length) return [];
		const doc = docs[kind === "function" ? "methods" : kind === "event" ? "events" : "errors"];
		const describe = (e: (typeof selectors)[number]) => docText(docOf(doc, e.signature));
		const hex = (e: (typeof selectors)[number]) => (e.hex ? code(e.hex) : "none");
		return [
			`## ${TITLES[kind]}`,
			kind === "function"
				? filled(["Function", "Selector", "Kind", "Description"], rows.map((e) => [text(e), hex(e), access(e), describe(e)]))
				: filled([kind === "event" ? "Event" : "Error", kind === "event" ? "Topic" : "Selector", "Description"], rows.map((e) => [text(e), hex(e), describe(e)])),
		];
	});
	const interfaces = of("interface");
	return interfaces.length
		? [...sections, "## Interfaces", "It has every function of these.", table(["Interface", "ERC-165 id", "File"], interfaces.map((e) => [code(e.signature), e.hex ? code(e.hex) : "none", code(e.path ?? "")]))]
		: sections;
}

function storageSection(storage: ReportInput["storage"], c: ContractInfo): string[] {
	if ("error" in storage) return ["## Storage", `The layout couldn't be read: ${prose(storage.error)}`];
	if (!storage.variables.length) return [];
	const rows = storage.variables.map((v) => [code(v.name), code(v.type), v.slot, String(v.offset), String(v.bytes), v.contract === c.fqn ? "" : code(v.contract.slice(v.contract.lastIndexOf(":") + 1))]);
	return [
		"## Storage",
		storage.edited ? "Sources were edited since the build: this is the layout of the code as it is now, not of the build." : "",
		filled(["Variable", "Type", "Slot", "Offset", "Bytes", "Declared in"], rows),
	];
}
