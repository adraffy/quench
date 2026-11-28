import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { Abi, Hex } from "viem";
import { toFunctionSelector } from "viem";
import type { Project } from "./project.ts";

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
	/** Why a deployable contract can't be deployed by quench yet. */
	blocked?: string;
	abi: Abi;
	ctor?: AbiConstructor;
	bytecode: Hex;
	deployedBytecode: Hex;
	selectors: Hex[];
	compiler: CompilerInfo;
	rawMetadata: string;
	artifactFile: string;
};

type Artifact = {
	abi: Abi;
	bytecode: { object: Hex; linkReferences: Record<string, unknown> };
	deployedBytecode: { object: Hex };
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

function rel(root: string, p: string) {
	return (isAbsolute(p) ? relative(root, p) : p).replace(/\/+$/, "");
}

export function categorize(project: Project, path: string): Category {
	const { root, config } = project;
	const under = (dir: string) => {
		const d = rel(root, dir);
		return d !== "" && (path === d || path.startsWith(d + "/"));
	};
	if (under(config.src)) return "src";
	if (config.libs.some(under)) return "lib";
	if (under(config.test)) return "test";
	if (under(config.script)) return "script";
	return "other";
}

export function selectorsOf(abi: Abi): Hex[] {
	return abi.filter((x) => x.type === "function").map((x) => toFunctionSelector(x));
}

export function loadArtifacts(project: Project): Contract[] {
	const outDir = join(project.root, project.config.out);
	const contracts: Contract[] = [];
	for (const file of walk(outDir)) {
		let a: Artifact;
		try {
			a = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const target = a.metadata?.settings?.compilationTarget;
		if (!a.abi || !a.bytecode?.object || !target) continue;
		const [path, name] = Object.entries(target)[0] ?? [];
		if (!path || !name) continue;
		const settings = a.metadata!.settings;
		const bytecode = a.bytecode.object;
		const deployable = bytecode !== "0x" && bytecode.length > 2;
		const linked = Object.keys(a.bytecode.linkReferences ?? {}).length > 0;
		const fqn = `${path}:${name}`;
		contracts.push({
			id: fqn,
			fqn,
			name,
			path,
			category: categorize(project, path),
			deployable,
			blocked: deployable && linked ? "needs library linking (not supported yet)" : undefined,
			abi: a.abi,
			ctor: a.abi.find((x): x is AbiConstructor => x.type === "constructor"),
			bytecode,
			deployedBytecode: a.deployedBytecode?.object ?? "0x",
			selectors: a.methodIdentifiers
				? Object.values(a.methodIdentifiers).map((s) => `0x${s}` as Hex)
				: selectorsOf(a.abi),
			compiler: {
				version: a.metadata!.compiler.version,
				optimizer: { enabled: !!settings.optimizer?.enabled, runs: settings.optimizer?.runs ?? 200 },
				evmVersion: settings.evmVersion,
				viaIR: !!settings.viaIR,
			},
			rawMetadata: a.rawMetadata ?? "",
			artifactFile: relative(project.root, file),
		});
	}
	// same source compiled by several solc versions → disambiguate ids
	const count = new Map<string, number>();
	for (const c of contracts) count.set(c.fqn, (count.get(c.fqn) ?? 0) + 1);
	for (const c of contracts) {
		if (count.get(c.fqn)! > 1) c.id = `${c.fqn}@${c.compiler.version.split("+")[0]}`;
	}
	contracts.sort((a, b) => a.id.localeCompare(b.id));
	return contracts;
}

/** Find contracts by id, fqn, or bare name. */
export function findContracts(contracts: Contract[], ref: string): Contract[] {
	const exact = contracts.filter((c) => c.id === ref);
	if (exact.length) return exact;
	if (ref.includes(":")) return contracts.filter((c) => c.fqn === ref);
	return contracts.filter((c) => c.name === ref);
}
