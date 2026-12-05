// A contract's storage layout: where each state variable lives (slot, offset within the slot, size).
// forge only writes it into out/ when foundry.toml asks for it (`extra_output = ["storageLayout"]`),
// so otherwise it comes from `forge inspect`, which compiles in memory and leaves out/ alone, but
// reads the sources as they are now: an edit since the build shows up here before it's built.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Contract } from "./artifacts.ts";
import { QuenchError } from "./errors.ts";
import type { Project } from "./project.ts";
import { forgeEnv, run } from "./project.ts";
import { contractSources } from "./sources.ts";

/** One state variable. Several can share a slot (packed), at increasing offsets. */
export type StorageVariable = {
	name: string;
	/** decimal */
	slot: string;
	/** bytes into the slot, from the right */
	offset: number;
	/** as written in Solidity: "uint256", "mapping(address => uint256)", "struct Vault.Position" */
	type: string;
	/** bytes it takes in its slot (32 for mappings and dynamic arrays, whose data lives elsewhere) */
	bytes: number;
	/** where it's declared ("src/Base.sol:Base" for an inherited variable) */
	contract: string;
};

export type StorageLayout = {
	variables: StorageVariable[];
	/** read from the artifact in out/, or asked of `forge inspect` */
	from: "artifact" | "forge inspect";
	/** from `forge inspect`, and a source file compiled for the contract was edited since the build */
	edited?: boolean;
};

/** One of solc's layout types: how a variable is stored, and what it holds (by type id). */
export type SolcType = {
	label: string;
	numberOfBytes: string;
	encoding: "inplace" | "mapping" | "dynamic_array" | "bytes";
	/** a struct's fields */
	members?: SolcVariable[];
	/** a static or dynamic array's items */
	base?: string;
	/** a mapping's */
	key?: string;
	value?: string;
};
export type SolcVariable = { label: string; slot: string; offset: number; type: string; contract?: string };

/** solc's layout output (`astId`s left out): the variables, and their types by id */
export type SolcLayout = { storage: SolcVariable[]; types: Record<string, SolcType> };

export function parseLayout(raw: SolcLayout): StorageVariable[] {
	return raw.storage.map((v) => {
		const t = raw.types[v.type];
		return { name: v.label, slot: v.slot, offset: v.offset, type: t?.label ?? v.type, bytes: Number(t?.numberOfBytes ?? 32), contract: v.contract ?? "" };
	});
}

/** solc's output as quench keeps it: no `astId`s, and `types` always an object (solc gives null when there are no variables). */
export function cleanLayout(raw: { storage?: SolcVariable[] | null; types?: Record<string, SolcType> | null }): SolcLayout {
	const variable = ({ label, slot, offset, type, contract }: SolcVariable): SolcVariable => ({ label, slot, offset, type, ...(contract ? { contract } : {}) });
	const types: Record<string, SolcType> = {};
	for (const [id, t] of Object.entries(raw.types ?? {})) {
		const { label, numberOfBytes, encoding, members, base, key, value } = t;
		types[id] = { label, numberOfBytes, encoding, ...(members ? { members: members.map(variable) } : {}), ...(base ? { base } : {}), ...(key ? { key } : {}), ...(value ? { value } : {}) };
	}
	return { storage: (raw.storage ?? []).map(variable), types };
}

type Raw = { layout: SolcLayout; from: StorageLayout["from"]; edited?: boolean };
const cache = new Map<string, Promise<Raw>>();

/** `c`'s storage layout as solc gives it (cached per build of it). */
export function solcLayout(project: Project, c: Contract): Promise<Raw> {
	const key = `${c.id}@${c.mtime}`;
	let p = cache.get(key);
	if (!p) {
		p = load(project, c);
		p.catch(() => cache.delete(key));
		cache.set(key, p);
	}
	return p;
}

/** `c`'s storage layout, for the Storage tab. */
export async function storageLayout(project: Project, c: Contract): Promise<StorageLayout> {
	const r = await solcLayout(project, c);
	return { variables: parseLayout(r.layout), from: r.from, ...(r.edited ? { edited: true } : {}) };
}

async function load(project: Project, c: Contract): Promise<Raw> {
	try {
		const artifact = JSON.parse(readFileSync(join(project.root, c.artifactFile), "utf8")) as { storageLayout?: SolcLayout };
		if (artifact.storageLayout) return { layout: cleanLayout(artifact.storageLayout), from: "artifact" };
	} catch {}
	const { stdout, stderr, code } = await run(["forge", "inspect", c.fqn, "storageLayout", "--json"], project.root, { env: forgeEnv(project.profile) });
	if (code !== 0) throw new QuenchError(`\`forge inspect ${c.fqn} storageLayout\` failed: ${(stderr.trim().split("\n").at(-1) ?? "").replace(/^Error:\s*/, "")}`);
	let raw: SolcLayout;
	try {
		raw = JSON.parse(stdout);
	} catch {
		throw new QuenchError(`\`forge inspect ${c.fqn} storageLayout\` didn't print JSON`);
	}
	const edited = contractSources(project, c).some((s) => s.changed);
	return { layout: cleanLayout(raw), from: "forge inspect", ...(edited ? { edited: true } : {}) };
}
