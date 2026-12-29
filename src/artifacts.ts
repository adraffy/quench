import { readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Abi, Hex } from "viem";
import { toFunctionSelector } from "viem";
import { enumReader } from "./enums.ts";
import type { Project } from "./project.ts";
import { bundledProxies } from "./proxy.ts";
import type { Enums } from "./values.ts";

export type AbiConstructor = Extract<Abi[number], { type: "constructor" }>;

export type Category = "src" | "lib" | "test" | "script" | "other";

export type CompilerInfo = {
	version: string; // "0.8.38+commit.1835d247"
	optimizer: { enabled: boolean; runs: number };
	evmVersion?: string;
	viaIR: boolean;
};

export type Contract = {
	/** Unique id. Usually equal to `fqn`; gets a `@<solc version>` suffix when one source is built with several compilers. */
	id: string;
	/** Fully qualified name, as forge expects it: "src/A.sol:B". */
	fqn: string;
	name: string;
	path: string;
	category: Category;
	/** Has creation bytecode (not an interface or abstract contract). */
	deployable: boolean;
	/** A Solidity library (deployed on its own and linked into the contracts that call it). */
	library?: true;
	/** Libraries this contract's code calls, by fully qualified name: their addresses are linked in before deploying. */
	links?: string[];
	/** one of quench's own proxies (vendor/erc1967), not the project's: not listed in the picker */
	bundled?: true;
	abi: Abi;
	ctor?: AbiConstructor;
	/** member names of the enums in its ABI, where the source has them */
	enums?: Enums;
	bytecode: Hex;
	deployedBytecode: Hex;
	selectors: Hex[];
	/** a library's functions, by the signature solc hashes: it names structs and enums, which the ABI can't tell */
	methods?: Record<string, Hex>;
	compiler: CompilerInfo;
	rawMetadata: string;
	artifactFile: string;
	/** when the artifact file was written (ms) */
	mtime: number;
};

/** solc's link references: source path → library name → where its address goes */
type LinkReferences = Record<string, Record<string, unknown>>;

const linkNames = (refs: LinkReferences | undefined) => Object.entries(refs ?? {}).flatMap(([path, libs]) => Object.keys(libs).map((name) => `${path}:${name}`));

/**
 * Whether `name` in `path` is a library. solc (legacy pipeline) starts a library's code with its
 * call protection, PUSH20 <its own address> ADDRESS EQ; via-IR doesn't, so the source decides then.
 */
function isLibrary(project: Project, path: string, name: string, runtime: Hex): boolean {
	if (/^0x730{40}3014/i.test(runtime)) return true;
	try {
		const src = readFileSync(isAbsolute(path) ? path : join(project.root, path), "utf8");
		return new RegExp(`(^|[\\s;}])library\\s+${name}\\b`).test(src);
	} catch {
		return false;
	}
}

type Artifact = {
	abi: Abi;
	bytecode: { object: Hex; linkReferences?: LinkReferences };
	deployedBytecode: { object: Hex; linkReferences?: LinkReferences };
	methodIdentifiers?: Record<string, string>;
	metadata?: {
		compiler: { version: string };
		settings: {
			compilationTarget: Record<string, string>;
			optimizer?: { enabled?: boolean; runs?: number };
			evmVersion?: string;
			viaIR?: boolean;
		};
	};
	rawMetadata?: string;
};

function* walk(dir: string): Generator<string> {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const p = join(dir, e.name);
		if (e.isDirectory()) {
			if (e.name !== "build-info") yield* walk(p);
		} else if (e.name.endsWith(".json")) {
			yield p;
		}
	}
}

/** Which of forge's folders a file is in: the innermost one, so `src = "."` doesn't take in lib/ and test/. */
export function categorize(project: Project, path: string): Category {
	const { root, config } = project;
	const dirs: [Category, string][] = [["src", config.src], ...config.libs.map((l): [Category, string] => ["lib", l]), ["test", config.test], ["script", config.script]];
	let found: { category: Category; dir: string } | undefined;
	for (const [category, d] of dirs) {
		const dir = relative(root, resolve(root, d)); // "./contracts" → "contracts", "." → ""
		if (dir === "" || path === dir || path.startsWith(`${dir}/`)) if (!found || dir.length > found.dir.length) found = { category, dir };
	}
	return found?.category ?? "other";
}

export function selectorsOf(abi: Abi): Hex[] {
	return abi.filter((x) => x.type === "function").map((x) => toFunctionSelector(x));
}

/** One forge artifact as a Contract; undefined when it isn't a compiled contract. */
export function contractFromArtifact(
	file: string,
	{ category, artifactFile, isLib }: { category: (path: string) => Category; artifactFile: string; isLib: (path: string, name: string, runtime: Hex) => boolean },
): Contract | undefined {
	let a: Artifact;
	try {
		a = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	const target = a.metadata?.settings?.compilationTarget;
	if (!a.abi || !a.bytecode?.object || !target) return undefined;
	const [path, name] = Object.entries(target)[0] ?? [];
	if (!path || !name) return undefined;
	const settings = a.metadata!.settings;
	const bytecode = a.bytecode.object;
	const runtime = a.deployedBytecode?.object ?? "0x";
	const library = bytecode !== "0x" && bytecode.length > 2 && isLib(path, name, runtime);
	// a library of internal functions only is copied into its callers: nothing to deploy
	const deployable = bytecode !== "0x" && bytecode.length > 2 && !(library && !a.abi.some((x) => x.type === "function"));
	const links = [...new Set([...linkNames(a.bytecode.linkReferences), ...linkNames(a.deployedBytecode?.linkReferences)])].sort();
	const fqn = `${path}:${name}`;
	return {
		id: fqn,
		fqn,
		name,
		path,
		category: category(path),
		deployable,
		...(library ? { library: true as const } : {}),
		...(links.length ? { links } : {}),
		abi: a.abi,
		ctor: a.abi.find((x): x is AbiConstructor => x.type === "constructor"),
		bytecode,
		deployedBytecode: runtime,
		selectors: a.methodIdentifiers
			? Object.values(a.methodIdentifiers).map((s) => `0x${s}` as Hex)
			: selectorsOf(a.abi),
		...(library && a.methodIdentifiers ? { methods: Object.fromEntries(Object.entries(a.methodIdentifiers).map(([k, v]) => [k, `0x${v}` as Hex])) } : {}),
		compiler: {
			version: a.metadata!.compiler.version,
			optimizer: { enabled: !!settings.optimizer?.enabled, runs: settings.optimizer?.runs ?? 200 },
			evmVersion: settings.evmVersion,
			viaIR: !!settings.viaIR,
		},
		rawMetadata: a.rawMetadata ?? "",
		artifactFile,
		mtime: statSync(file).mtimeMs,
	};
}

export function loadArtifacts(project: Project): Contract[] {
	const outDir = join(project.root, project.config.out);
	const contracts: Contract[] = [];
	for (const file of walk(outDir)) {
		const c = contractFromArtifact(file, {
			category: (path) => categorize(project, path),
			artifactFile: relative(project.root, file),
			isLib: (path, name, runtime) => isLibrary(project, path, name, runtime),
		});
		if (c) contracts.push(c);
	}
	const { kept, stale } = dropStale(contracts, { solar: /^solar\b/i.test(project.config.solc ?? "") });
	lastStale = stale;
	// same source compiled by several compilers in one build → disambiguate ids
	const count = new Map<string, number>();
	for (const c of kept) count.set(c.fqn, (count.get(c.fqn) ?? 0) + 1);
	const ids = new Set<string>();
	for (const c of kept) {
		if (count.get(c.fqn)! > 1) c.id = `${c.fqn}@${c.compiler.version.split("+")[0]}`;
		// ids must be unique, even if two artifacts report the same compiler version
		let id = c.id;
		for (let i = 2; ids.has(id); i++) id = `${c.id}#${i}`;
		ids.add((c.id = id));
	}
	// whatever another contract links is a library, whichever way it was compiled
	const linked = new Set(kept.flatMap((c) => c.links ?? []));
	for (const c of kept) if (linked.has(c.fqn)) c.library = true;
	const enumsOf = enumReader(project.root);
	for (const c of kept) {
		const enums = enumsOf(c);
		if (enums) c.enums = enums;
	}
	kept.sort((a, b) => a.id.localeCompare(b.id));
	// quench's proxies are always there to deploy behind (and to look records up by)
	kept.push(...bundledProxies());
	return kept;
}

/** Artifacts the last `loadArtifacts` ignored as left over from an older build. */
export let lastStale: string[] = [];

/** How close two artifacts' write times must be to count as the same build. */
const SAME_BUILD_MS = 10_000;

const isSolar = (c: Contract) => /solar/i.test(c.compiler.version);

/**
 * forge keeps artifacts from earlier builds in out/ — e.g. after switching between
 * Solar and solc, both `out/Foo.sol/Foo.json` and `out/src/Foo.sol/Foo.json` exist for
 * the same contract. For each contract: prefer artifacts from the compiler the project
 * is configured for (Solar or solc), then keep those written by the newest build
 * (several only if one build compiled it with more than one compiler version).
 */
export function dropStale(contracts: Contract[], { solar = false } = {}): { kept: Contract[]; stale: string[] } {
	const byFqn = new Map<string, Contract[]>();
	for (const c of contracts) byFqn.set(c.fqn, [...(byFqn.get(c.fqn) ?? []), c]);
	const kept: Contract[] = [];
	const stale: string[] = [];
	for (const group of byFqn.values()) {
		if (group.length === 1) {
			kept.push(group[0]!);
			continue;
		}
		let current = group;
		const sameKind = group.filter((c) => isSolar(c) === solar);
		if (sameKind.length && sameKind.length < group.length) {
			for (const c of group) if (!sameKind.includes(c)) stale.push(c.artifactFile);
			current = sameKind;
		}
		const newest = Math.max(...current.map((c) => c.mtime));
		for (const c of current) {
			if (newest - c.mtime <= SAME_BUILD_MS) kept.push(c);
			else stale.push(c.artifactFile);
		}
	}
	return { kept, stale };
}

/** Find contracts by id, fqn, or bare name. */
export function findContracts(contracts: Contract[], ref: string): Contract[] {
	const exact = contracts.filter((c) => c.id === ref);
	if (exact.length) return exact;
	if (ref.includes(":")) return contracts.filter((c) => c.fqn === ref);
	// quench's bundled proxies only by their full names, so "ERC1967Proxy" means the project's
	return contracts.filter((c) => c.name === ref && !c.bundled);
}
