// Deploying behind an ERC-1967 proxy (UUPS): the implementation is deployed as usual, then a proxy
// whose constructor stores the implementation's address in the ERC-1967 slot and calls its
// initializer. The proxy is the project's own ERC1967Proxy when its build has one (OpenZeppelin's,
// usually), else the one bundled in vendor/erc1967, which quench verifies from a copy of that folder.

import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AbiFunction, Address, Hex, PublicClient } from "viem";
import { encodeFunctionData, getAddress, toFunctionSignature } from "viem";
import type { Contract } from "./artifacts.ts";
import { contractFromArtifact } from "./artifacts.ts";
import { QuenchError } from "./errors.ts";
import type { SolcLayout } from "./storage.ts";

/** The bundled proxy's Foundry project (its source, settings and committed artifact). */
export const BUNDLED_PROXY_DIR = join(import.meta.dir, "..", "vendor", "erc1967");
const BUNDLED_ARTIFACT = join(BUNDLED_PROXY_DIR, "out", "ERC1967Proxy.sol", "ERC1967Proxy.json");

/** bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1) */
export const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** What a record deployed behind a proxy says about it. */
export type ProxyInfo = {
	kind: "erc1967";
	implementation: Address;
	/** the implementation's record, when quench has one */
	implementationLabel?: string;
	implementationVersion?: number;
	/** the call the proxy made on deploying (its signature) */
	initializer?: string;
	/** the storage layout the proxy's storage follows (the implementation's), to check an upgrade against */
	layout?: SolcLayout;
};

let bundled: Contract | undefined;

/** quench's own ERC1967Proxy (see vendor/erc1967), as a contract. */
export function bundledProxy(): Contract {
	bundled ??= contractFromArtifact(BUNDLED_ARTIFACT, { category: () => "other", artifactFile: BUNDLED_ARTIFACT, isLib: () => false });
	if (!bundled) throw new QuenchError(`quench's bundled proxy is missing (${BUNDLED_ARTIFACT}); reinstall quench`);
	return { ...bundled, bundled: true };
}

/** A proxy constructor quench can call: (address implementation, bytes data). */
const takesImplementationAndData = (c: Contract) => {
	const inputs = c.ctor?.inputs ?? [];
	return inputs.length === 2 && inputs[0]!.type === "address" && inputs[1]!.type === "bytes";
};

/** The proxy to deploy: the project's own ERC1967Proxy when its build has one, else the bundled one. */
export function proxyContract(contracts: readonly Contract[]): Contract {
	const own = contracts.find((c) => !c.bundled && c.name === "ERC1967Proxy" && c.deployable && takesImplementationAndData(c));
	return own ?? contracts.find((c) => c.bundled) ?? bundledProxy();
}

/**
 * The function the proxy calls on deploying, by name or signature (`initializer`), or `initialize`
 * when the implementation has exactly one; undefined for none ("" or no initialize).
 */
export function initializerOf(impl: Contract, initializer?: string): AbiFunction | undefined {
	const fns = impl.abi.filter((x): x is AbiFunction => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure");
	if (initializer === "") return undefined;
	const want = initializer ?? "initialize";
	const matches = want.includes("(") ? fns.filter((f) => toFunctionSignature(f) === want.replace(/\s+/g, "")) : fns.filter((f) => f.name === want);
	if (matches.length === 1) return matches[0];
	if (initializer === undefined) return undefined; // no initialize(): deployed without a call
	if (!matches.length) throw new QuenchError(`${impl.name} has no function ${want}`);
	throw new QuenchError(`${impl.name}.${want} is overloaded; give its signature: ${matches.map((f) => toFunctionSignature(f)).join(", ")}`);
}

/** The calldata for the initializer with `args` (already ABI values), or "0x" for none. */
export function initData(fn: AbiFunction | undefined, args: readonly unknown[]): Hex {
	return fn ? encodeFunctionData({ abi: [fn], functionName: fn.name, args }) : "0x";
}

/** The implementation an ERC-1967 proxy points at (undefined if the slot is empty). */
export async function implementationOf(client: PublicClient, proxy: Address): Promise<Address | undefined> {
	const word = await client.getStorageAt({ address: proxy, slot: IMPLEMENTATION_SLOT });
	if (!word || BigInt(word) === 0n) return undefined;
	return getAddress(`0x${word.slice(-40)}`);
}

/** A temporary copy of the bundled proxy's project, to run forge in (an install may be read-only). */
export function bundledProxyCopy(): { dir: string; cleanup(): void } {
	const dir = mkdtempSync(join(tmpdir(), "quench-proxy-"));
	cpSync(BUNDLED_PROXY_DIR, dir, { recursive: true, filter: (src) => !/[\\/](cache|build-info)([\\/]|$)/.test(src) });
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
