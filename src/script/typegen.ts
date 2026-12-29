// Generates .quench/quench.d.ts: types for `import … from "quench"` in deployment plans,
// specific to this project's contracts and recorded labels. Self-contained (no viem),
// so it works in a project without node_modules.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AbiFunction, AbiParameter } from "viem";
import { toFunctionSignature } from "viem";
import type { Contract } from "../artifacts.ts";
import type { EnumParam, Enums } from "../values.ts";
import { withEnums } from "../values.ts";

const RESERVED = new Set(
	"break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await".split(" "),
);

const ident = (name: string | undefined, i: number) => {
	const n = (name ?? "").replace(/[^\w$]/g, "_");
	if (!n) return `arg${i}`;
	return RESERVED.has(n) || /^\d/.test(n) ? `_${n}` : n;
};

const str = (s: string) => JSON.stringify(s);

type P = EnumParam & { components?: readonly AbiParameter[] };

/** TS type accepted for an ABI input. */
function inType(p: P): string {
	const arr = p.type.match(/^(.*)\[(\d*)\]$/);
	if (arr) return `readonly ${wrap(inType({ ...p, type: arr[1]! } as P))}[]`;
	if (p.type === "tuple") return tupleType(p, inType);
	if (p.type === "address") return "AddressLike";
	if (p.type === "bool") return "boolean";
	if (p.type === "string") return "string";
	if (/^bytes\d*$/.test(p.type)) return "Hex";
	if (/^u?int\d*$/.test(p.type)) return p.members ? `${p.members.map(str).join(" | ")} | IntLike` : "IntLike";
	return "unknown";
}

/** TS type of a decoded ABI output. */
function outType(p: P): string {
	const arr = p.type.match(/^(.*)\[(\d*)\]$/);
	if (arr) return `readonly ${wrap(outType({ ...p, type: arr[1]! } as P))}[]`;
	if (p.type === "tuple") return tupleType(p, outType);
	if (p.type === "address") return "Address";
	if (p.type === "bool") return "boolean";
	if (p.type === "string") return "string";
	if (/^bytes\d*$/.test(p.type)) return "Hex";
	// as viem decodes them: a number up to 48 bits (enums too), else a bigint
	const int = p.type.match(/^u?int(\d*)$/);
	if (int) return Number(int[1] || 256) <= 48 ? "number" : "bigint";
	return "unknown";
}

const wrap = (t: string) => (/[|&\s]/.test(t) && !t.startsWith("{") ? `(${t})` : t);

function tupleType(p: P, f: (p: P) => string) {
	const cs = (p.components ?? []) as P[];
	if (cs.length && cs.every((c) => c.name)) return `{ ${cs.map((c) => `${str(c.name!)}: ${f(c)}`).join("; ")} }`;
	return `readonly [${cs.map((c) => f(c)).join(", ")}]`;
}

const params = (ps: readonly AbiParameter[], enums?: Enums) => withEnums(ps, enums).map((p, i) => `${ident(p.name, i)}: ${inType(p as P)}`).join(", ");

function returns(f: AbiFunction) {
	if (f.stateMutability !== "view" && f.stateMutability !== "pure") return "Promise<Receipt>";
	const outs = f.outputs as readonly P[];
	if (!outs.length) return "Promise<void>";
	if (outs.length === 1) return `Promise<${outType(outs[0]!)}>`;
	return `Promise<readonly [${outs.map((o) => outType(o)).join(", ")}]>`;
}

/** The methods a handle to this contract has: by name (overloads as overloads) and by signature. */
function methods(c: Contract) {
	const fns = c.abi.filter((x): x is AbiFunction => x.type === "function");
	const lines: string[] = [];
	for (const f of fns) lines.push(`\t${str(f.name)}(${params(f.inputs, c.enums)}): ${returns(f)};`);
	const names = new Set<string>();
	for (const f of fns) {
		const sig = toFunctionSignature(f);
		if (names.has(sig)) continue;
		names.add(sig);
		lines.push(`\t${str(sig)}(${params(f.inputs, c.enums)}): ${returns(f)};`);
	}
	return lines.join("\n");
}

/** Labels recorded in deployments/ (any chain) → the contract name of their latest record. */
export function recordedLabels(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const base = join(root, "deployments");
	let chains: string[] = [];
	try {
		chains = readdirSync(base);
	} catch {
		return out;
	}
	for (const chain of chains) {
		let labels: string[] = [];
		try {
			labels = readdirSync(join(base, chain));
		} catch {
			continue;
		}
		for (const label of labels) {
			const versions = (() => {
				try {
					return readdirSync(join(base, chain, label)).filter((f) => /^v\d+\.json$/.test(f));
				} catch {
					return [];
				}
			})().sort((a, b) => Number(a.slice(1, -5)) - Number(b.slice(1, -5)));
			const last = versions.at(-1);
			if (!last) continue;
			try {
				const r = JSON.parse(readFileSync(join(base, chain, label, last), "utf8"));
				if (r.artifact) out[label] = String(r.artifact).split(":").at(-1)!;
			} catch {}
		}
	}
	return out;
}

/** The .d.ts text for this project. */
export function generateTypes(all: Contract[], labels: Record<string, string> = {}): string {
	// quench's bundled proxies are deployed for you (deploy's `proxy` option), not by name
	const contracts = all.filter((c) => !c.bundled);
	// key contracts by name when unique, else by fully qualified name
	const byName = new Map<string, Contract[]>();
	for (const c of contracts) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
	const keyed: [string, Contract][] = [];
	for (const [name, cs] of byName) {
		if (cs.length === 1) keyed.push([name, cs[0]!]);
		for (const c of cs) keyed.push([c.fqn, c]);
	}
	const seen = new Set<string>();
	const entries = keyed.filter(([k]) => !seen.has(k) && seen.add(k));
	const iface = new Map<Contract, string>();
	contracts.forEach((c, i) => iface.set(c, `C${i}_${c.name.replace(/\W/g, "_")}`));

	const L: string[] = [];
	L.push("// Generated by quench from this project's build output. Don't edit: it's rewritten on every run.");
	L.push("// Regenerate with `quench types`.");
	L.push("");
	L.push("type Address = `0x${string}`;");
	L.push("type Hex = `0x${string}`;");
	L.push("/** an ENS name (\"nick.eth\"): resolved when the plan runs, as in the picker */");
	L.push("type EnsName = `${string}.${string}`;");
	L.push("/** an address, an ENS name, or a contract value (its address is used) */");
	L.push("type AddressLike = Address | EnsName | { readonly address: Address };");
	L.push("/** a bigint, a number, or a numeric string: \"123\", \"1e18\", \"1.5 ether\", \"2 gwei\" */");
	L.push("type IntLike = bigint | number | `${number}` | `${number} ${\"wei\" | \"gwei\" | \"ether\" | \"eth\"}`;");
	L.push("type MaybePromise<T> = T | Promise<T>;");
	L.push("");
	L.push("export type Receipt = { hash: Hex; gasUsed: bigint; status: \"success\" | \"reverted\"; block: bigint };");
	L.push("export type TxOpts = { value?: IntLike; gas?: IntLike };");
	L.push("export type DeployOpts = TxOpts & {");
	L.push("\t/** record label (default: the contract name) */");
	L.push("\tas?: string;");
	L.push("\t/** version to deploy or reuse (default 1) */");
	L.push("\tversion?: number;");
	L.push("\tsalt?: Hex;");
	L.push("\tmethod?: \"create2\" | \"create3\" | \"create\";");
	L.push("\t/** the libraries it links, by name: an address or a handle (default: deployed at salt 0, e.g. by an earlier unit, or recorded with this code) */");
	L.push("\tlibraries?: Record<string, Address | { readonly address: Address }>;");
	L.push("\t/** deploy behind an ERC-1967 proxy: this contract is the implementation (`<label>Impl`); the proxy calls `initializer` (default: initialize) with `args`. With an `owner`, the proxy's owner upgrades it; without, the implementation does (UUPS) */");
	L.push("\tproxy?: true | { owner?: AddressLike; initializer?: string; args?: readonly unknown[]; implementation?: { as?: string; version?: number } };");
	L.push("};");
	L.push("export type UpgradeOpts = TxOpts & {");
	L.push("\t/** the proxy's version (default: its latest) */");
	L.push("\tversion?: number;");
	L.push("\t/** a function to call on the new implementation as the proxy switches to it (a reinitializer), and its arguments */");
	L.push("\tcall?: string;");
	L.push("\targs?: readonly unknown[];");
	L.push("\t/** the new implementation's record (default: `<label>Impl`, the version recorded with this code, else the next) and constructor arguments */");
	L.push("\timplementation?: { as?: string; version?: number; args?: readonly unknown[] };");
	L.push("\tmethod?: \"create2\" | \"create3\" | \"create\";");
	L.push("\tlibraries?: Record<string, Address | { readonly address: Address }>;");
	L.push("\t/** upgrade even though the new implementation's storage layout doesn't match the proxy's */");
	L.push("\tunsafeSkipStorageCheck?: boolean;");
	L.push("};");
	L.push("");
	L.push("/** A contract on chain: its functions as methods. Views return values; others send a transaction (in a call unit). */");
	L.push("export type Handle<C extends keyof Contracts> = Contracts[C] & {");
	L.push("\treadonly address: Address;");
	L.push("\treadonly abi: readonly unknown[];");
	L.push("\treadonly label?: string;");
	L.push("\treadonly version?: number;");
	L.push("\t/** the same contract, with options (e.g. `value`) for the next transaction */");
	L.push("\twith(opts: TxOpts): Handle<C>;");
	L.push("};");
	L.push("");
	for (const c of contracts) {
		L.push(`/** ${c.fqn} */`);
		L.push(`interface ${iface.get(c)} {`);
		const m = methods(c);
		if (m) L.push(m);
		L.push("}");
	}
	L.push("");
	L.push("/** Every contract in the project (by name, and by path:Name). */");
	L.push("export interface Contracts {");
	for (const [k, c] of entries) L.push(`\t${str(k)}: ${iface.get(c)};`);
	L.push("}");
	L.push("");
	L.push("/** Constructor arguments of the deployable contracts. */");
	L.push("export interface Deployable {");
	for (const [k, c] of entries) {
		if (!c.deployable) continue;
		L.push(`\t${str(k)}: [${params(c.ctor?.inputs ?? [], c.enums)}];`);
	}
	L.push("}");
	L.push("");
	L.push("/** Labels in deployments/ → their contract. */");
	L.push("export interface Labels {");
	for (const [label, contract] of Object.entries(labels).sort()) {
		const key = entries.some(([k]) => k === contract) ? contract : undefined;
		if (key) L.push(`\t${str(label)}: ${str(key)};`);
	}
	L.push("}");
	L.push("");
	L.push(PLAN_TYPES);
	return L.join("\n") + "\n";
}

/** The plan API (same for every project). */
const PLAN_TYPES = `/** ABI type name → the TS type of a prompt's value. */
type PromptValue<T extends string> = T extends \`\${string}[\${string}]\` ? readonly unknown[]
	: T extends "address" ? Address
	: T extends "bool" ? boolean
	: T extends "string" ? string
	: T extends \`bytes\${string}\` ? Hex
	: T extends \`\${"u" | ""}int\${string}\` ? bigint
	: unknown;

export type Builtins = {
	/** the sender: the connected wallet (or the simulated sender) */
	wallet: Address;
	chain: { id: number; name: string };
	/** process environment (and .env files) */
	env: Record<string, string | undefined>;
	/** add a line to the plan */
	log(...parts: unknown[]): void;
};

type Arg<E, T> = T | ((env: E) => MaybePromise<T>);
type With<E, K extends string, V> = Plan<E & { [P in K]: V }>;
type HandleOf<C> = C extends keyof Contracts ? Handle<C> : never;

/**
 * A deployment plan: named units run in order. Each unit's function gets the values of the
 * units before it (by key), plus \`wallet\`, \`chain\`, \`env\` and \`log\`.
 */
export interface Plan<E = Builtins> {
	/** A value given when running (\`--set key=value\`, or a form in the browser). \`type\` is an ABI type. */
	prompt<K extends string, T extends string>(key: K, type: T, opts?: { label?: string; description?: string; default?: PromptValue<T> | string }): With<E, K, PromptValue<T>>;
	/** Deploy a contract, or reuse it if that label + version is already deployed identically. Return \`null\` args to skip it. */
	deploy<K extends string, C extends keyof Deployable>(
		key: K,
		contract: C,
		...rest: Deployable[C] extends [] ? [args?: Arg<E, [] | null>, opts?: Arg<E, DeployOpts>] : [args: Arg<E, Deployable[C] | null>, opts?: Arg<E, DeployOpts>]
	): With<E, K, HandleOf<C>>;
	/** An existing deployment from the records (latest version, or \`{ version }\`). */
	use<K extends string, L extends keyof Labels>(key: K, label: L, opts?: { version?: number }): With<E, K, HandleOf<Labels[L]>>;
	use<K extends string, C extends keyof Contracts>(key: K, label: string, opts: { version?: number; contract: C }): With<E, K, Handle<C>>;
	/** Upgrade the proxy (UUPS or ownable) recorded as \`label\` to \`contract\` (deployed or reused as \`<label>Impl\`); nothing is sent if it already points there. */
	upgrade<K extends string, C extends keyof Deployable>(key: K, label: keyof Labels | (string & {}), contract: C, opts?: Arg<E, UpgradeOpts>): With<E, K, Handle<C>>;
	/** Any contract by name (for its ABI) and address. */
	at<K extends string, C extends keyof Contracts>(key: K, contract: C, address: Arg<E, AddressLike>): With<E, K, Handle<C>>;
	/** Transactions: call contract methods; each transaction is a step of the plan. */
	call<K extends string, T>(key: K, fn: (env: E) => MaybePromise<T>): With<E, K, Awaited<T>>;
	/** A computed value: reads, fetches, math (no transactions). */
	compute<K extends string, T>(key: K, fn: (env: E) => MaybePromise<T>): With<E, K, Awaited<T>>;
}

/** Start a deployment plan: \`export default plan().deploy("token", "Token", […])…\` */
export declare function plan(): Plan<Builtins>;

// helpers (from viem)
export declare const zeroAddress: Address;
export declare const zeroHash: Hex;
export declare function parseEther(ether: string, unit?: "wei" | "gwei"): bigint;
export declare function parseUnits(value: string, decimals: number): bigint;
export declare function formatEther(wei: bigint, unit?: "wei" | "gwei"): string;
export declare function formatUnits(value: bigint, decimals: number): string;
export declare function getAddress(address: string): Address;
export declare function keccak256(value: Hex | Uint8Array): Hex;
export declare function toHex(value: string | number | bigint | boolean | Uint8Array): Hex;
export declare function stringToHex(value: string): Hex;
export declare function namehash(name: string): Hex;
export declare function labelhash(label: string): Hex;
export declare function encodeAbiParameters(params: readonly { type: string; name?: string }[], values: readonly unknown[]): Hex;
`;

/** Write .quench/quench.d.ts. Returns its path. */
export function writeTypes(root: string, contracts: Contract[]): string {
	const dir = join(root, ".quench");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "quench.d.ts");
	const text = generateTypes(contracts, recordedLabels(root));
	const old = existsSync(file) ? readFileSync(file, "utf8") : "";
	if (old !== text) writeFileSync(file, text);
	return file;
}
