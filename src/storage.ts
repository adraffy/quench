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

/** solc's layout output */
type SolcLayout = {
	storage?: { label: string; slot: string; offset: number; type: string; contract: string }[];
	types?: Record<string, { label?: string; numberOfBytes?: string }> | null;
};

export function parseLayout(raw: SolcLayout): StorageVariable[] {
	return (raw.storage ?? []).map((v) => {
		const t = raw.types?.[v.type];
		return { name: v.label, slot: v.slot, offset: v.offset, type: t?.label ?? v.type, bytes: Number(t?.numberOfBytes ?? 32), contract: v.contract };
	});
}

const cache = new Map<string, Promise<StorageLayout>>();

/** `c`'s storage layout (cached per build of it). */
export function storageLayout(project: Project, c: Contract): Promise<StorageLayout> {
	const key = `${c.id}@${c.mtime}`;
	let p = cache.get(key);
	if (!p) {
		p = load(project, c);
		p.catch(() => cache.delete(key));
		cache.set(key, p);
	}
	return p;
}

async function load(project: Project, c: Contract): Promise<StorageLayout> {
	try {
		const artifact = JSON.parse(readFileSync(join(project.root, c.artifactFile), "utf8")) as { storageLayout?: SolcLayout };
		if (artifact.storageLayout) return { variables: parseLayout(artifact.storageLayout), from: "artifact" };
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
	return { variables: parseLayout(raw), from: "forge inspect", ...(edited ? { edited: true } : {}) };
}
