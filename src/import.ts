// Recording contracts quench didn't deploy: from hardhat-deploy's (and rocketh's) deployments/ files,
// from forge's broadcast/ files, or by address. The chain decides: a file's code must be the code at
// its address, and the constructor arguments come from the deployment transaction when it can be read.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { Abi, Address, Hex } from "viem";
import { decodeAbiParameters, encodeAbiParameters, getAddress, getContractAddress, isAddress, isHex } from "viem";
import type { AbiConstructor, CompilerInfo, Contract } from "./artifacts.ts";
import { CREATE2_FACTORY } from "./chain.ts";
import { create3Addresses, CREATEX, guardSalt, readCreate3 } from "./createx.ts";
import { codeMatches } from "./check.ts";
import { codeHash, metadataTrailer } from "./codehash.ts";
import type { Context } from "./deploy.ts";
import { creationBlock } from "./deploy.ts";
import { QuenchError } from "./errors.ts";
import { planVersions } from "./importplan.ts";
import type { Libraries } from "./link.ts";
import { libraryName, placeholder, sameCode } from "./link.ts";
import { patient, rpcError } from "./patience.ts";
import type { ProxyKind } from "./proxy.ts";
import { abiBehind, bundledProxy, implementationOf, upgradesItself } from "./proxy.ts";
import type { SolcLayout } from "./storage.ts";
import { cleanLayout } from "./storage.ts";
import type { DeploymentRecord, StoredDeployment } from "./store.ts";
import { validateLabel } from "./store.ts";
import { quenchVersion } from "./upgrade.ts";
import { coerceArgs } from "./values.ts";

export type SourceKind = "hardhat-deploy" | "forge";

/** A folder of deployments quench can import from. */
export type ImportSource = {
	kind: SourceKind;
	/** as shown: relative to the project when it's inside */
	path: string;
	dir: string;
	/** undefined when the folder doesn't say */
	chainId?: number;
	/** how many files it has */
	files: number;
};

/** One deployment found in a file or at an address, before it's looked up on the chain. */
export type Found = {
	label: string;
	address: Address;
	/** the file that describes it (as shown), or undefined when it was found by address */
	file?: string;
	kind: SourceKind | "address";
	/** "contracts/A.sol:A", or just the name when that's all there is */
	artifact: string;
	abi?: Abi;
	/** the contract's code as compiled, libraries linked (absent when the file doesn't have it) */
	bytecode?: Hex;
	deployedBytecode?: Hex;
	metadata?: string;
	compiler?: CompilerInfo;
	/** the constructor's inputs: the proxy's, for one behind a proxy (whose `abi` is its implementation's) */
	ctor?: AbiConstructor;
	args?: unknown[];
	argsEncoded?: Hex;
	transactionHash?: Hex;
	block?: number;
	txIndex?: number;
	libraries?: Libraries;
	/** behind a proxy: where it points, and the implementation's storage layout */
	implementation?: Address;
	layout?: SolcLayout;
	/** why it can't be imported, known without asking the chain */
	problem?: string;
};

/** ok: the file's code is there · unknown: there's code, and the file has none to compare · missing · different · error */
export type ImportCode = "ok" | "unknown" | "missing" | "different" | "error";

/** A found deployment and what the chain, the build and the records say about it. */
export type Candidate = Found & {
	code: ImportCode;
	build: "same" | "changed" | "gone";
	/** the record at its address, if there is one */
	recorded?: { label: string; version: number };
	/** the code at its address (when it could be read) */
	onChain?: Hex;
	/** why it can't be imported */
	blocked?: string;
};

/** Public RPCs limit how often they're asked, and a folder takes several requests per file. */
const ask = patient();

/** How far a look or an import is, in contracts. `waiting`: for the RPC, which said it's asked too often. */
export type ImportProgress = { done: number; total: number; waiting: boolean };
export type OnProgress = (p: { done: number; total: number }) => void;
export const waitingForRpc = () => ask.waiting();

// ── finding ──────────────────────────────────────────────────────────────────

const readJson = (file: string): any => {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
};

const subfolders = (dir: string): string[] => {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort();
	} catch {
		return [];
	}
};

const jsonFiles = (dir: string): string[] => {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".json") && !e.name.startsWith(".")).map((e) => e.name).sort();
	} catch {
		return [];
	}
};

/** The chain a hardhat-deploy (`.chainId`) or rocketh (`.chain`) folder is for. */
function folderChain(dir: string): number | undefined {
	const read = (name: string) => {
		try {
			return readFileSync(join(dir, name), "utf8").trim();
		} catch {
			return undefined;
		}
	};
	const id = Number(read(".chainId") ?? readJson(join(dir, ".chain"))?.chainId);
	return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

const runFiles = (dir: string) => jsonFiles(dir).filter((f) => /^(?!.*-latest\.json$).+-\d+\.json$/.test(f));

/** `dir` itself as a source, if it holds deployments. */
function sourceAt(root: string, dir: string): ImportSource | undefined {
	const rel = relative(root, dir);
	const path = rel && !rel.startsWith("..") ? rel : dir;
	const runs = runFiles(dir);
	const latest = existsSync(join(dir, "run-latest.json"));
	if (runs.length || latest) {
		const id = Number(basename(dir));
		return { kind: "forge", path, dir, chainId: Number.isSafeInteger(id) && id > 0 ? id : undefined, files: runs.length || 1 };
	}
	const files = jsonFiles(dir);
	const chainId = folderChain(dir);
	// without a chain file, one look inside says whether these are deployments
	if (!files.length || (chainId === undefined && !isDeployment(readJson(join(dir, files[0]!))))) return undefined;
	return { kind: "hardhat-deploy", path, dir, chainId, files: files.length };
}

const isDeployment = (j: any) => typeof j?.address === "string" && isAddress(j.address, { strict: false }) && (Array.isArray(j.abi) || typeof j.bytecode === "string");

/** The project's own deployment folders: deployments/<network>/ and broadcast/<script>/<chainId>/. */
export function findSources(root: string): ImportSource[] {
	const dirs: string[] = [];
	const deployments = join(root, "deployments");
	// deployments/<chainId>/ is quench's; one level more for grouped sets (deployments/v1/mainnet)
	for (const a of subfolders(deployments).filter((n) => !/^\d+$/.test(n))) {
		dirs.push(join(deployments, a));
		for (const b of subfolders(join(deployments, a))) dirs.push(join(deployments, a, b));
	}
	const broadcast = join(root, "broadcast");
	for (const script of subfolders(broadcast)) for (const chain of subfolders(join(broadcast, script))) if (/^\d+$/.test(chain)) dirs.push(join(broadcast, script, chain));
	return dirs.map((d) => sourceAt(root, d)).filter((s) => s !== undefined).sort((a, b) => Number(a.kind === "forge") - Number(b.kind === "forge") || a.path.localeCompare(b.path));
}

/** The source in a folder someone named (relative to the project, or absolute). */
export function sourceIn(root: string, folder: string): ImportSource {
	const dir = isAbsolute(folder) ? folder : resolve(root, folder);
	if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new QuenchError(`no folder ${folder}`);
	const source = sourceAt(root, dir);
	if (source) return source;
	const inside = subfolders(dir).filter((n) => sourceAt(root, join(dir, n)));
	throw new QuenchError(`no deployments in ${folder}${inside.length ? `; name one of its folders: ${inside.join(", ")}` : " (expected hardhat-deploy's or forge's broadcast files)"}`);
}

// ── reading files ────────────────────────────────────────────────────────────

const number = (x: unknown): number | undefined => {
	if (x === undefined || x === null || x === "") return undefined;
	const n = Number(x); // decimal, or 0x… as rocketh and forge write it
	return Number.isSafeInteger(n) ? n : undefined;
};
const hash = (x: unknown): Hex | undefined => (isHex(x) && x.length === 66 ? x : undefined);
const ctorOf = (abi: Abi | undefined) => abi?.find((x): x is AbiConstructor => x.type === "constructor");

/** The compiler settings and source path in solc's metadata. */
function fromMetadata(raw: unknown): { artifact?: string; compiler?: CompilerInfo } {
	let m: any;
	try {
		m = JSON.parse(raw as string);
	} catch {
		return {};
	}
	const [path, name] = Object.entries(m?.settings?.compilationTarget ?? {})[0] ?? [];
	const s = m?.settings ?? {};
	return {
		...(path && name ? { artifact: `${path}:${name}` } : {}),
		...(m?.compiler?.version
			? { compiler: { version: m.compiler.version, optimizer: { enabled: !!s.optimizer?.enabled, runs: s.optimizer?.runs ?? 200 }, evmVersion: s.evmVersion, viaIR: !!s.viaIR } }
			: {}),
	};
}

/** `code` with the placeholders of `libraries` (by fully qualified name) filled in; undefined if it isn't complete code. */
function linked(code: unknown, libraries: Libraries): Hex | undefined {
	if (typeof code !== "string") return undefined;
	let out = code.startsWith("0x") ? code : `0x${code}`;
	for (const [fqn, a] of Object.entries(libraries)) out = out.replaceAll(placeholder(fqn), a.slice(2).toLowerCase());
	return isHex(out) && out.length > 2 && out.length % 2 === 0 ? out : undefined;
}

/** Constructor arguments as a file has them (values, or already encoded), both ways. */
function readArgs(ctor: AbiConstructor | undefined, values: unknown, encoded: unknown): Pick<Found, "args" | "argsEncoded"> {
	const inputs = ctor?.inputs ?? [];
	try {
		if (isHex(encoded)) return { args: inputs.length ? [...decodeAbiParameters(inputs, encoded)] : [], argsEncoded: encoded };
		if (!Array.isArray(values)) return inputs.length ? {} : { args: [], argsEncoded: "0x" };
		const args = coerceArgs(inputs, values);
		return { args, argsEncoded: encodeAbiParameters(inputs, args) };
	} catch {
		return {};
	}
}

function readHardhat(source: ImportSource, contracts: readonly Contract[]): Found[] {
	const names = jsonFiles(source.dir).map((f) => f.slice(0, -5));
	const read = new Map(names.map((n) => [n, readJson(join(source.dir, `${n}.json`))]).filter(([, j]) => j && typeof j === "object" && isAddress(j.address ?? "", { strict: false })) as [string, any][]);
	const out: Found[] = [];
	for (const [label, j] of read) {
		// a proxied X is three files: X (its ABI), X_Proxy (the code at the same address) and X_Implementation
		if (label.endsWith("_Proxy") && read.get(label.slice(0, -6))?.address.toLowerCase() === j.address.toLowerCase()) continue;
		const proxy = read.get(`${label}_Proxy`);
		const behind = proxy && proxy.address.toLowerCase() === j.address.toLowerCase() ? read.get(`${label}_Implementation`) : undefined;
		const own = behind ? proxy : j; // the file about the code at this address
		const meta = fromMetadata(own.metadata);
		const name = own.contractName ?? label;
		const named = own.sourceName ? `${own.sourceName}:${name}` : name;
		const libraries: Libraries = {};
		const refs = Object.entries({ ...own.linkReferences, ...own.deployedLinkReferences }).flatMap(([path, libs]) => Object.keys(libs as object).map((l) => `${path}:${l}`));
		const links = [...refs, ...contracts.filter((c) => c.name === name).flatMap((c) => c.links ?? [])];
		for (const [lib, a] of Object.entries(own.libraries ?? {})) {
			if (typeof a !== "string" || !isAddress(a, { strict: false })) continue;
			for (const fqn of links.filter((l) => l === lib || libraryName(l) === libraryName(lib))) libraries[fqn] = getAddress(a);
		}
		const abi: Abi | undefined = Array.isArray(j.abi) ? j.abi : undefined;
		const ctor = ctorOf(Array.isArray(own.abi) ? own.abi : undefined);
		const layout = behind?.storageLayout ?? undefined;
		out.push({
			label,
			address: getAddress(j.address),
			file: join(source.path, `${label}.json`),
			kind: "hardhat-deploy",
			// rocketh compiles from "project/contracts/A.sol"; its sourceName is the path in the project
			artifact: own.sourceName ? named : (meta.artifact ?? named),
			compiler: meta.compiler,
			metadata: typeof own.metadata === "string" ? own.metadata : undefined,
			abi,
			ctor,
			bytecode: linked(own.bytecode, libraries),
			deployedBytecode: linked(own.deployedBytecode, libraries),
			...(own.args || own.argsData || ctor ? readArgs(ctor, own.args, own.argsData) : {}),
			transactionHash: hash(own.transactionHash ?? own.receipt?.transactionHash ?? own.transaction?.hash),
			block: number(own.receipt?.blockNumber),
			txIndex: number(own.receipt?.transactionIndex),
			...(Object.keys(libraries).length ? { libraries } : {}),
			...(behind ? { implementation: getAddress(behind.address), ...(layout ? { layout: cleanLayout(layout) } : {}) } : {}),
		});
	}
	return out;
}

function readForge(source: ImportSource, contracts: readonly Contract[]): Found[] {
	const runs = runFiles(source.dir);
	const out = new Map<string, Found>();
	for (const f of runs.length ? runs : ["run-latest.json"]) {
		const run = readJson(join(source.dir, f));
		const receipts = new Map<string, any>((run?.receipts ?? []).map((r: any) => [String(r.transactionHash).toLowerCase(), r]));
		for (const t of run?.transactions ?? []) {
			const r = receipts.get(String(t.hash).toLowerCase());
			const input: unknown = t.transaction?.input ?? t.transaction?.data;
			const made: { address: unknown; initcode: unknown; name?: string }[] = [];
			if (t.transactionType === "CREATE") made.push({ address: t.contractAddress, initcode: input, name: t.contractName });
			else if (t.transactionType === "CREATE2") made.push({ address: t.contractAddress, initcode: isHex(input) ? `0x${input.slice(66)}` : undefined, name: t.contractName });
			for (const a of t.additionalContracts ?? []) made.push({ address: a.address, initcode: a.initCode, name: a.contractName });
			for (const m of made) {
				if (typeof m.address !== "string" || !isAddress(m.address, { strict: false }) || out.has(m.address.toLowerCase())) continue;
				const short = m.name ? libraryName(m.name) : undefined;
				const match = isHex(m.initcode) ? matchCreation(m.initcode, contracts, short) : undefined;
				const c = match?.contract;
				out.set(m.address.toLowerCase(), {
					label: c?.name ?? short ?? getAddress(m.address).slice(0, 10),
					address: getAddress(m.address),
					file: join(source.path, f),
					kind: "forge",
					...(c ? fromBuild(c, match.libraries) : { artifact: m.name ?? "unknown" }),
					...(match ? { bytecode: match.bytecode, ...readArgs(c!.ctor, undefined, match.args) } : {}),
					transactionHash: hash(t.hash),
					block: number(r?.blockNumber),
					txIndex: number(r?.transactionIndex),
					// broadcast files have no ABI, and the build's could be wrong for other code
					...(c ? {} : { problem: `this build has no such code, and forge's file has no ABI${run?.commit ? `: build commit ${run.commit} to import it` : ""}` }),
				});
			}
		}
	}
	return [...out.values()];
}

export const readSource = (source: ImportSource, contracts: readonly Contract[]): Found[] => (source.kind === "forge" ? readForge : readHardhat)(source, contracts);

// ── matching code with the build ─────────────────────────────────────────────

const PLACEHOLDER = /__\$[0-9a-f]{34}\$__/gi;

/**
 * Whether `code` is `built`, whose library placeholders stand for any address, and (in runtime code)
 * whose zeros stand for immutables. Returns the libraries' addresses, by placeholder.
 */
function sameBytes(code: string, built: string, zeros: boolean): Map<string, string> | undefined {
	if (code.length !== built.length || !built.length) return undefined;
	const libs = new Map<string, string>();
	let plain = built;
	for (const m of built.matchAll(PLACEHOLDER)) {
		const at = code.slice(m.index, m.index + 40);
		if ((libs.get(m[0]) ?? at) !== at) return undefined;
		libs.set(m[0], at);
		plain = plain.slice(0, m.index) + at + plain.slice(m.index + 40);
	}
	const same = zeros ? codeMatches(`0x${code}`, `0x${plain}`) : code === plain;
	return same ? libs : undefined;
}

const named = (c: Contract, libs: Map<string, string>): Libraries | undefined =>
	c.links?.length ? Object.fromEntries(c.links.flatMap((l) => (libs.has(placeholder(l)) ? [[l, getAddress(`0x${libs.get(placeholder(l))}`)]] : []))) : undefined;

const RANK = { src: 0, other: 1, lib: 2, script: 3, test: 4 } as const;
/** The project's own contracts first, then by name; `prefer` before all. */
const ranked = (contracts: readonly Contract[], prefer?: string) =>
	contracts.filter((c) => c.bytecode.length > 2).sort((a, b) => Number(b.name === prefer) - Number(a.name === prefer) || Number(!!a.bundled) - Number(!!b.bundled) || RANK[a.category] - RANK[b.category]);

const withoutMetadata = (runtime: Hex): string => {
	const trailer = metadataTrailer(runtime);
	return runtime.slice(2, trailer ? -trailer.length : undefined).toLowerCase();
};

/** The build's contract whose runtime code this is (whatever its metadata hash). */
export function matchRuntime(onChain: Hex, contracts: readonly Contract[]): { contract: Contract; libraries?: Libraries } | undefined {
	const code = withoutMetadata(onChain);
	for (const c of ranked(contracts)) {
		const libs = sameBytes(code, withoutMetadata(c.deployedBytecode), true);
		if (libs) return { contract: c, libraries: named(c, libs) };
	}
}

/** Init code split into `c`'s creation code and the arguments after it, or undefined if it isn't `c`'s. */
function splitCreation(initcode: Hex, c: Pick<Contract, "bytecode" | "deployedBytecode">): { bytecode: Hex; args: Hex; libs: Map<string, string> } | undefined {
	const code = initcode.slice(2).toLowerCase();
	const built = c.bytecode.slice(2).toLowerCase();
	if (!built || code.length < built.length) return undefined;
	const mine = code.slice(0, built.length);
	const trailer = metadataTrailer(c.deployedBytecode)?.toLowerCase();
	const at = trailer ? built.lastIndexOf(trailer) : -1;
	// the metadata hash changes with comments and paths; everything around it must be the same
	const cut = (s: string) => (at < 0 ? s : s.slice(0, at) + s.slice(at + trailer!.length));
	const libs = sameBytes(cut(mine), cut(built), false);
	return libs && { bytecode: `0x${mine}`, args: `0x${code.slice(built.length)}`, libs };
}

function matchCreation(initcode: Hex, contracts: readonly Contract[], prefer?: string): { contract: Contract; bytecode: Hex; args: Hex; libraries?: Libraries } | undefined {
	for (const c of ranked(contracts, prefer)) {
		const s = splitCreation(initcode, c);
		if (s) return { contract: c, bytecode: s.bytecode, args: s.args, libraries: named(c, s.libs) };
	}
}

/** What the build knows about a contract, as a Found's fields. */
function fromBuild(c: Contract, libraries: Libraries | undefined) {
	return {
		artifact: c.fqn,
		abi: c.abi,
		ctor: c.ctor,
		bytecode: linked(c.bytecode, libraries ?? {}),
		deployedBytecode: linked(c.deployedBytecode, libraries ?? {}),
		metadata: c.rawMetadata,
		compiler: c.compiler,
		...(libraries && Object.keys(libraries).length ? { libraries } : {}),
	};
}

// ── asking the chain ─────────────────────────────────────────────────────────

/** Run `f` over `items`, a few at a time (public RPCs limit how many). */
async function each<T, R>(items: readonly T[], f: (x: T) => Promise<R>, at = 6): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(Array.from({ length: Math.min(at, items.length) }, async () => {
		for (let i = next++; i < items.length; i = next++) out[i] = await f(items[i]!);
	}));
	return out;
}

const sameRuntime = (onChain: Hex, recorded: Hex) => codeMatches(onChain, recorded) || codeMatches(`0x${withoutMetadata(onChain)}`, `0x${withoutMetadata(recorded)}`);

/** Compare what was found with the chain, the build and the records. */
export async function examine(ctx: Context, found: readonly Found[], onProgress?: OnProgress): Promise<Candidate[]> {
	let done = 0;
	onProgress?.({ done, total: found.length });
	return each(found, async (f) => {
		const c = await examineOne(ctx, f);
		onProgress?.({ done: ++done, total: found.length });
		return c;
	});
}

async function examineOne(ctx: Context, f: Found): Promise<Candidate> {
	const at = ctx.store.all().find((r) => r.address.toLowerCase() === f.address.toLowerCase());
	const recorded = at && { recorded: { label: at.label, version: at.version } };
	let c = f;
	let code: ImportCode;
	let error: string | undefined;
	let onChain: Hex | undefined;
	try {
		onChain = await ask(() => ctx.chain.client.getCode({ address: f.address }));
		if (!onChain || onChain === "0x") code = "missing";
		else if (f.deployedBytecode) code = sameRuntime(onChain, f.deployedBytecode) ? "ok" : "different";
		else {
			// only an address and an ABI: the build may have its code
			const match = f.problem ? undefined : matchRuntime(onChain, ctx.contracts);
			code = match ? "ok" : "unknown";
			if (match) c = { ...f, ...fromBuild(match.contract, match.libraries), abi: f.abi ?? match.contract.abi };
		}
	} catch (err) {
		code = "error";
		error = rpcError(err);
	}
	let blocked = at ? `recorded as ${at.label} v${at.version}`
		: code === "missing" ? `no code at this address on ${ctx.chain.chain.name}`
		: code === "different" ? "other code is at this address than the file has"
		: code === "error" ? `couldn't read its code: ${error}`
		: (c.problem ?? (c.abi ? undefined : "the file has no ABI, and the build doesn't have its code"));
	if (!blocked && c.block === undefined) {
		// versions follow the order of deployment, so when it was deployed has to be known before one is chosen
		try {
			const made = await creationOf(ctx, c);
			c = { ...c, transactionHash: made.transactionHash, block: made.block === undefined ? undefined : Number(made.block), txIndex: made.receipt?.transactionIndex };
		} catch (err) {
			blocked = rpcError(err);
		}
	}
	// at an address, the record knows its label; a file's own label is what someone would look for
	return { ...c, ...(at && f.kind === "address" ? { label: at.label } : {}), code, build: buildOf(ctx.contracts, c), ...recorded, ...(onChain ? { onChain } : {}), ...(blocked ? { blocked } : {}) };
}

function buildOf(contracts: readonly Contract[], f: Found): Candidate["build"] {
	if (inBuild(contracts, f)) return "same";
	return contracts.some((c) => c.name === libraryName(f.artifact)) ? "changed" : "gone";
}

/** The build's contract with this code, whatever the file calls it (one with its name first). */
function inBuild(contracts: readonly Contract[], f: Found): Contract | undefined {
	if (!f.bytecode || !f.deployedBytecode) return undefined;
	const record = { codeHash: codeHash(f.bytecode, f.deployedBytecode), libraries: f.libraries };
	// hashing every contract for every file is slow: their runtime code has to be as long
	const size = withoutMetadata(f.deployedBytecode).length;
	return ranked(contracts, libraryName(f.artifact)).find((c) => withoutMetadata(c.deployedBytecode).length === size && sameCode(record, c));
}

/** What's at an address: the build's contract with that code and, behind a proxy, its implementation too. */
export async function findAt(ctx: Context, address: string, transactionHash?: string): Promise<Candidate[]> {
	if (!isAddress(address, { strict: false })) throw new QuenchError(`invalid address ${address}`);
	if (transactionHash && !hash(transactionHash)) throw new QuenchError(`invalid transaction hash ${transactionHash}`);
	const { client, chain } = ctx.chain;
	const at = getAddress(address);
	const code = await ask(() => client.getCode({ address: at }));
	if (!code || code === "0x") throw new QuenchError(`no code at ${at} on ${chain.name}`);
	const look = async (a: Address, runtime: Hex, tx?: Hex): Promise<Found> => {
		const m = matchRuntime(runtime, ctx.contracts);
		const base = { address: a, kind: "address" as const, transactionHash: tx };
		if (!m) return { ...base, label: a.slice(0, 10), artifact: "unknown", problem: "this build has no contract with its code" };
		return { ...base, label: m.contract.name, ...fromBuild(m.contract, m.libraries), ...(m.contract.ctor?.inputs.length ? {} : { args: [], argsEncoded: "0x" as Hex }) };
	};
	const own = await look(at, code, hash(transactionHash));
	const implementation = await implementationOf(client, at).catch(() => undefined);
	const behind = implementation && (await client.getCode({ address: implementation }).catch(() => undefined));
	if (!implementation || !behind || behind === "0x") return examine(ctx, [own]);
	const impl = await look(implementation, behind);
	if (impl.problem) return examine(ctx, [{ ...own, problem: `it's a proxy, and this build has no contract with its implementation's code (${implementation})` }]);
	const proxied: Found = { ...own, label: impl.label, abi: impl.abi, implementation, ...(own.problem ? { artifact: "ERC1967Proxy", problem: undefined } : {}) };
	return examine(ctx, [{ ...impl, label: `${impl.label}Impl` }, proxied]);
}

// ── recording ────────────────────────────────────────────────────────────────

type Creation = {
	transactionHash?: Hex;
	receipt?: DeploymentRecord["receipt"];
	deployer?: Address;
	value?: bigint;
	block?: bigint;
	/** the deployment transaction's own: absent when a contract created it from inside a call */
	method?: "create" | "create2" | "create3";
	initcode?: Hex;
	salt?: Hex;
};

/** The init code and method, when `tx` itself created `address`. */
function createdBy(tx: { from: Address; to: Address | null; nonce: number; input: Hex }, address: Address, chainId: number): Pick<Creation, "method" | "initcode" | "salt"> | undefined {
	const same = (a: Address) => a.toLowerCase() === address.toLowerCase();
	if (!tx.to) return same(getContractAddress({ from: tx.from, nonce: BigInt(tx.nonce) })) ? { method: "create", initcode: tx.input } : undefined;
	if (tx.to.toLowerCase() === CREATEX.toLowerCase()) {
		const call = readCreate3(tx.input);
		const guard = call && guardSalt(call.salt, tx.from, chainId);
		return call && guard && !("error" in guard) && same(create3Addresses(guard.guarded).address) ? { method: "create3", ...call } : undefined;
	}
	if (tx.to.toLowerCase() !== CREATE2_FACTORY.toLowerCase() || tx.input.length <= 66) return undefined;
	const salt = tx.input.slice(0, 66) as Hex;
	const initcode = `0x${tx.input.slice(66)}` as Hex;
	return same(getContractAddress({ opcode: "CREATE2", from: CREATE2_FACTORY, salt, bytecode: initcode })) ? { method: "create2", initcode, salt } : undefined;
}

/** `client`, for a search that takes many requests. */
const patientClient = (client: Context["chain"]["client"]) =>
	({ getCode: (a: Parameters<typeof client.getCode>[0]) => ask(() => client.getCode(a)), getBlockNumber: (a: Parameters<typeof client.getBlockNumber>[0]) => ask(() => client.getBlockNumber(a)) }) as typeof client;

/** How a contract was created: from its transaction, or by finding its first block (needs an archive node). */
async function creationOf(ctx: Context, f: Found): Promise<Creation> {
	const { client } = ctx.chain;
	let hash = f.transactionHash;
	let block: bigint | undefined;
	if (!hash) {
		block = f.block === undefined ? await creationBlock(patientClient(client), f.address) : BigInt(f.block);
		if (block === undefined) return {};
		const b = await ask(() => client.getBlock({ blockNumber: block!, includeTransactions: true })).catch(() => undefined);
		hash = b?.transactions.find((t) => createdBy(t, f.address, ctx.chain.chain.id))?.hash;
		if (!hash) return { block };
	}
	const made = hash;
	const [tx, receipt] = await Promise.all([ask(() => client.getTransaction({ hash: made })), ask(() => client.getTransactionReceipt({ hash: made }))]).catch((err) => {
		if (!/could not be found/.test((err as Error).message)) throw err;
		if (f.kind === "address") throw new QuenchError(`${ctx.chain.chain.name} has no transaction ${hash}`);
		return [undefined, undefined] as const;
	});
	// a file can name one that never made it (replaced by another, say): look for the real one
	if (!tx) return f.transactionHash ? creationOf(ctx, { ...f, transactionHash: undefined }) : {};
	if (receipt.status !== "success") throw new QuenchError(`transaction ${hash} reverted, so it didn't deploy ${f.address}`);
	const created = createdBy(tx, f.address, ctx.chain.chain.id);
	// named by hand, it has to be the one; a file's may have created it from inside a call
	if (f.kind === "address" && f.transactionHash && !created) throw new QuenchError(`transaction ${hash} didn't deploy ${f.address} itself`);
	return {
		...created,
		transactionHash: hash,
		receipt: {
			from: receipt.from,
			to: receipt.to,
			contractAddress: receipt.contractAddress ?? null,
			transactionIndex: receipt.transactionIndex,
			gasUsed: receipt.gasUsed.toString(),
			effectiveGasPrice: receipt.effectiveGasPrice.toString(),
			blockHash: receipt.blockHash,
			blockNumber: Number(receipt.blockNumber),
			status: 1,
		},
		deployer: getAddress(receipt.from),
		value: created && tx.value,
		block: receipt.blockNumber,
	};
}

/** What the file says, corrected by the init code that was really sent. */
function argsFrom(f: Found, initcode: Hex | undefined, onChain: Hex): Pick<Found, "bytecode" | "args" | "argsEncoded"> {
	if (!initcode) return { bytecode: f.bytecode, args: f.args, argsEncoded: f.argsEncoded };
	if (f.bytecode) {
		const s = splitCreation(initcode, { bytecode: f.bytecode, deployedBytecode: f.deployedBytecode ?? "0x" });
		if (s) return { bytecode: s.bytecode, ...readArgs(f.ctor, undefined, s.args) };
		return { bytecode: f.bytecode, args: f.args, argsEncoded: f.argsEncoded };
	}
	if (!f.ctor?.inputs.length) return { bytecode: initcode, args: [], argsEncoded: "0x" };
	// no compiled code to split at: it ends with the metadata the code on chain ends with, and then come the arguments
	const trailer = metadataTrailer(onChain)?.toLowerCase();
	const at = trailer ? initcode.toLowerCase().lastIndexOf(trailer) : -1;
	if (at > 0) {
		const end = at + trailer!.length;
		const rest = `0x${initcode.slice(end)}` as Hex;
		const read = readArgs(f.ctor, undefined, rest);
		if (read.args && encodeAbiParameters(f.ctor.inputs, read.args) === rest.toLowerCase()) return { bytecode: initcode.slice(0, end) as Hex, ...read };
	}
	return { args: f.args, argsEncoded: f.argsEncoded };
}

/** How quench could upgrade a proxy, or undefined if it can't (a transparent proxy, say). */
function proxyKind(f: Found, ctx: Context, onChain: Hex): ProxyKind | undefined {
	if (upgradesItself(f.abi ?? [])) return "erc1967";
	return matchRuntime(onChain, [bundledProxy("ownable")]) ? "ownable" : undefined;
}

/** The record for a candidate, read from the chain. */
async function recordOf(ctx: Context, f: Candidate, version: number): Promise<DeploymentRecord> {
	const { client, chain } = ctx.chain;
	const { onChain } = f;
	if (!onChain || onChain === "0x") throw new QuenchError(`no code at ${f.address}`);
	const made = await creationOf(ctx, f);
	const block = made.block === undefined ? undefined : await ask(() => client.getBlock({ blockNumber: made.block! }));
	const { bytecode, args, argsEncoded } = argsFrom(f, made.initcode, onChain);
	// the chain's own code when only the metadata hash differs, so later checks compare like with like
	const runtime = f.deployedBytecode && codeMatches(onChain, f.deployedBytecode) ? f.deployedBytecode : onChain;
	const kind = f.implementation && proxyKind(f, ctx, onChain);
	const owner = kind === "ownable" && args?.length === 3 ? (args[1] as Address) : undefined;
	const impl = f.implementation && ctx.store.all().find((r) => r.address.toLowerCase() === f.implementation!.toLowerCase());
	const creation = bytecode ?? "0x";
	// the names in this build's source, only when it's the same code
	const enums = f.implementation ? impl?.enums : inBuild(ctx.contracts, f)?.enums;
	return {
		address: f.address,
		abi: kind ? abiBehind(kind, f.abi!) : f.abi!,
		args: args ?? [],
		...(made.transactionHash ? { transactionHash: made.transactionHash } : {}),
		...(made.receipt ? { receipt: made.receipt } : {}),
		bytecode: creation,
		deployedBytecode: runtime,
		metadata: f.metadata ?? "",
		quench: quenchVersion(),
		label: f.label,
		version,
		artifact: artifactIn(ctx.contracts, f),
		chainId: chain.id,
		block: Number(made.block ?? f.block ?? 0),
		txIndex: made.receipt?.transactionIndex ?? f.txIndex ?? 0,
		...(block ? { timestamp: new Date(Number(block.timestamp) * 1000).toISOString() } : {}),
		...(made.deployer ? { deployer: made.deployer } : {}),
		imported: { from: f.kind, ...(f.file ? { file: f.file } : {}) },
		...(made.method ? { method: made.method } : {}),
		...(made.salt ? { salt: made.salt } : {}),
		...(made.value ? { value: made.value.toString() } : {}),
		...(f.libraries ? { libraries: f.libraries } : {}),
		...(enums ? { enums } : {}),
		...(kind
			? { proxy: { kind, ...(owner ? { owner } : {}), implementation: f.implementation!, ...(impl ? { implementationLabel: impl.label, implementationVersion: impl.version } : {}), ...(f.layout ? { layout: f.layout } : {}) } }
			: {}),
		// the metadata to leave out is the one in this creation code: the chain's, or the build's when there's no transaction
		codeHash: codeHash(creation, creation.includes(metadataTrailer(runtime) ?? "?") ? runtime : (f.deployedBytecode ?? runtime)),
		...(argsEncoded ? { argsEncoded } : {}),
		...(f.compiler ? { compiler: f.compiler } : {}),
		verified: {},
	};
}

/** The build's name for it when it has the same code (Hardhat and forge can spell a path differently). */
function artifactIn(contracts: readonly Contract[], f: Found): string {
	if (contracts.some((c) => c.fqn === f.artifact)) return f.artifact;
	return inBuild(contracts, f)?.fqn ?? f.artifact;
}

export type ImportResult = { label: string; address: Address; record?: StoredDeployment; error?: string };

/** Record candidates, oldest first; one that fails doesn't stop the rest. */
export async function importAll(ctx: Context, chosen: readonly Candidate[], onProgress?: OnProgress): Promise<ImportResult[]> {
	const plan = planVersions(chosen, ctx.store.all());
	const results: ImportResult[] = new Array(chosen.length);
	const ready: { i: number; version: number }[] = [];
	chosen.forEach((f, i) => {
		const p = plan[i]!;
		const error = f.blocked ?? validateLabel(f.label) ?? ("blocked" in p ? p.blocked : undefined);
		if (error || "blocked" in p) results[i] = { label: f.label, address: f.address, error };
		else ready.push({ i, version: p.version });
	});
	// implementations before the proxies that name them; a label's versions in order
	let done = 0;
	onProgress?.({ done, total: ready.length });
	const write = async ({ i, version }: { i: number; version: number }) => {
		const f = chosen[i]!;
		try {
			results[i] = { label: f.label, address: f.address, record: ctx.store.write(await recordOf(ctx, f, version)) };
		} catch (err) {
			results[i] = { label: f.label, address: f.address, error: rpcError(err) };
		}
		onProgress?.({ done: ++done, total: ready.length });
	};
	const labels = (rows: typeof ready) => [...Map.groupBy(rows, (r) => chosen[r.i]!.label).values()].map((g) => g.sort((a, b) => a.version - b.version));
	const inOrder = async (rows: typeof ready) => {
		for (const r of rows) await write(r);
	};
	await each(labels(ready.filter((r) => !chosen[r.i]!.implementation)), inOrder, 4);
	await each(labels(ready.filter((r) => chosen[r.i]!.implementation)), inOrder, 4);
	return results;
}
