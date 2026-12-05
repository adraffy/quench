// Solidity libraries: a contract that calls a library's external functions is compiled with a
// placeholder where the library's address goes (`__$<34 hex of keccak256(fqn)>$__`), and is linked
// to a deployed library before it's deployed. quench deploys libraries the way `forge script` does:
// CREATE2 through the deterministic deployer with salt 0, so a library's address depends only on
// its code and is the same on every chain.

import type { Address, Hex } from "viem";
import { getAddress, getContractAddress, keccak256, toHex } from "viem";
import type { Contract } from "./artifacts.ts";
import { CREATE2_FACTORY } from "./chain.ts";
import { codeHash } from "./codehash.ts";
import { QuenchError } from "./errors.ts";
import type { StoredDeployment } from "./store.ts";

/** Libraries by fully qualified name ("src/Lib.sol:Lib") → address. */
export type Libraries = Record<string, Address>;

/** The CREATE2 salt quench (like forge) deploys libraries with. */
export const LIBRARY_SALT: Hex = `0x${"0".repeat(64)}`;

/** What solc puts in the code where `fqn`'s address goes. */
export const placeholder = (fqn: string) => `__$${keccak256(toHex(fqn)).slice(2, 36)}$__`;

export const libraryName = (fqn: string) => fqn.slice(fqn.lastIndexOf(":") + 1);

/** `code` with each library's placeholder replaced by its address (placeholders of other libraries stay). */
export function linkCode(code: Hex, libraries: Libraries | undefined): Hex {
	let out: string = code;
	for (const [fqn, address] of Object.entries(libraries ?? {})) out = out.split(placeholder(fqn)).join(address.slice(2).toLowerCase());
	return out as Hex;
}

/** `c` with its libraries linked in: every one it needs must be given. */
export function linkContract(c: Contract, libraries: Libraries): Contract {
	if (!c.links?.length) return c;
	const missing = c.links.filter((l) => !libraries[l]);
	if (missing.length) throw new QuenchError(`${c.name} needs an address for ${missing.map(libraryName).join(", ")}`);
	const own = Object.fromEntries(c.links.map((l) => [l, libraries[l]!]));
	return { ...c, bytecode: linkCode(c.bytecode, own), deployedBytecode: linkCode(c.deployedBytecode, own) };
}

/** The libraries `c` links, out of `libraries` (undefined when it links none). */
export const linksOf = (c: Contract, libraries: Libraries): Libraries | undefined =>
	c.links?.length ? Object.fromEntries(c.links.filter((l) => libraries[l]).map((l) => [l, getAddress(libraries[l]!)])) : undefined;

/** The build's library `fqn`, preferring the one compiled like `like` (one source built by two compilers). */
export function libraryContract(contracts: readonly Contract[], fqn: string, like?: Contract): Contract | undefined {
	const all = contracts.filter((c) => c.fqn === fqn);
	return all.find((c) => c.compiler.version === like?.compiler.version) ?? all[0];
}

/**
 * Where `lib` lands when quench deploys it (salt 0), with the libraries it links itself at their
 * own such addresses. Undefined if it links a library that isn't in the build.
 */
export function libraryAddress(contracts: readonly Contract[], lib: Contract, seen = new Set<string>()): Address | undefined {
	if (seen.has(lib.fqn)) return undefined; // libraries can't link each other in a cycle; be safe
	const libraries: Libraries = {};
	for (const l of lib.links ?? []) {
		const inner = libraryContract(contracts, l, lib);
		const at = inner && libraryAddress(contracts, inner, new Set([...seen, lib.fqn]));
		if (!at) return undefined;
		libraries[l] = at;
	}
	return getContractAddress({ opcode: "CREATE2", from: CREATE2_FACTORY, salt: LIBRARY_SALT, bytecode: linkContract(lib, libraries).bytecode });
}

/** Whether record `r` is `c` as built now: the same code once linked to the libraries `r` was linked to. */
export function sameCode(r: Pick<StoredDeployment, "codeHash" | "libraries">, c: Contract): boolean {
	return codeHash(linkCode(c.bytecode, r.libraries), linkCode(c.deployedBytecode, r.libraries)).toLowerCase() === r.codeHash?.toLowerCase();
}

/** A deployment a library slot can use. */
export type LibraryChoice = {
	address: Address;
	/** has code on this chain */
	onChain: boolean;
	/** where quench (and forge) would deploy this build's library */
	deterministic?: true;
	/** records at this address */
	records: { label: string; version: number; sameCode: boolean }[];
};

/** For each library `c` links: the build's library and the deployments of it a slot can choose from. */
export type LibrarySlot = {
	fqn: string;
	name: string;
	/** the build's library (to deploy it from the slot) */
	contract?: string;
	choices: LibraryChoice[];
	/** what's used when nothing is chosen: on chain at its deterministic address, else the newest record with this code */
	default?: Address;
};

export async function librarySlots(
	contracts: readonly Contract[],
	records: readonly StoredDeployment[],
	c: Contract,
	hasCode: (a: Address) => Promise<boolean>,
): Promise<LibrarySlot[]> {
	return Promise.all((c.links ?? []).map(async (fqn) => {
		const lib = libraryContract(contracts, fqn, c);
		const choices = new Map<string, LibraryChoice>();
		const det = lib && libraryAddress(contracts, lib);
		if (det) choices.set(det.toLowerCase(), { address: det, onChain: false, deterministic: true, records: [] });
		const mine = records.filter((r) => r.artifact === fqn).sort((a, b) => b.block - a.block || b.version - a.version);
		for (const r of mine) {
			const key = r.address.toLowerCase();
			const choice = choices.get(key) ?? { address: getAddress(r.address), onChain: false, records: [] };
			choice.records.push({ label: r.label, version: r.version, sameCode: !!lib && sameCode(r, lib) });
			choices.set(key, choice);
		}
		const list = [...choices.values()];
		await Promise.all(list.map(async (x) => (x.onChain = await hasCode(x.address).catch(() => false))));
		const fallback = list.find((x) => x.onChain && x.deterministic) ?? list.find((x) => x.onChain && x.records.some((r) => r.sameCode));
		return { fqn, name: libraryName(fqn), ...(lib?.deployable ? { contract: lib.id } : {}), choices: list, ...(fallback ? { default: fallback.address } : {}) };
	}));
}
