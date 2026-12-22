// Deploying behind an ERC-1967 proxy: the implementation is deployed as usual, then a proxy whose
// constructor stores the implementation's address in the ERC-1967 slot and calls its initializer.
// Two kinds, by who has the upgrade function:
// - UUPS: the implementation. The proxy is the project's own ERC1967Proxy when its build has one
//   (OpenZeppelin's, usually), else the one bundled in vendor/erc1967.
// - Ownable: the proxy, for its owner to call, so any implementation will do. Always quench's
//   OwnableProxy, in the same folder.
// quench verifies its own from a copy of that folder.

import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Abi, AbiFunction, Address, Hex, PublicClient } from "viem";
import { encodeFunctionData, getAddress, toFunctionSelector, toFunctionSignature } from "viem";
import type { Contract } from "./artifacts.ts";
import { contractFromArtifact } from "./artifacts.ts";
import { QuenchError } from "./errors.ts";
import type { SolcLayout } from "./storage.ts";

/** The bundled proxies' Foundry project (their sources, settings and committed artifacts). */
export const BUNDLED_PROXY_DIR = join(import.meta.dir, "..", "vendor", "erc1967");

/** bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1) */
export const IMPLEMENTATION_SLOT: Hex = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

/** "erc1967": the implementation upgrades itself (UUPS); "ownable": the proxy's owner upgrades it. */
export type ProxyKind = "erc1967" | "ownable";

/** What a record deployed behind a proxy says about it. */
export type ProxyInfo = {
	kind: ProxyKind;
	/** ownable: the owner it was deployed with (`owner()` says who it is now) */
	owner?: Address;
	implementation: Address;
	/** the implementation's record, when quench has one */
	implementationLabel?: string;
	implementationVersion?: number;
	/** the call the proxy made on deploying (its signature) */
	initializer?: string;
	/** the storage layout the proxy's storage follows (the implementation's), to check an upgrade against */
	layout?: SolcLayout;
};

const BUNDLED: Record<ProxyKind, string> = { erc1967: "ERC1967Proxy", ownable: "OwnableProxy" };
const loaded = new Map<ProxyKind, Contract>();

/** quench's own proxy of a kind (see vendor/erc1967), as a contract. */
export function bundledProxy(kind: ProxyKind = "erc1967"): Contract {
	let c = loaded.get(kind);
	if (!c) {
		const file = join(BUNDLED_PROXY_DIR, "out", `${BUNDLED[kind]}.sol`, `${BUNDLED[kind]}.json`);
		c = contractFromArtifact(file, { category: () => "other", artifactFile: file, isLib: () => false });
		if (!c) throw new QuenchError(`quench's bundled proxy is missing (${file}); reinstall quench`);
		loaded.set(kind, c);
	}
	return { ...c, bundled: true };
}

export const bundledProxies = (): Contract[] => [bundledProxy("erc1967"), bundledProxy("ownable")];

/** A proxy constructor quench can call: (address implementation, bytes data). */
const takesImplementationAndData = (c: Contract) => {
	const inputs = c.ctor?.inputs ?? [];
	return inputs.length === 2 && inputs[0]!.type === "address" && inputs[1]!.type === "bytes";
};

/** The proxy to deploy: for UUPS, the project's own ERC1967Proxy when its build has one; else the bundled one. */
export function proxyContract(contracts: readonly Contract[], kind: ProxyKind = "erc1967"): Contract {
	const own = kind === "erc1967" ? contracts.find((c) => !c.bundled && c.name === "ERC1967Proxy" && c.deployable && takesImplementationAndData(c)) : undefined;
	return own ?? bundledProxy(kind);
}

/** The proxy's constructor arguments; `data` is the initializer call. */
export const proxyArgs = (p: Pick<ProxyInfo, "kind" | "implementation" | "owner">, data: Hex): unknown[] =>
	p.kind === "ownable" ? [p.implementation, p.owner!, data] : [p.implementation, data];

const functions = (abi: Abi) => abi.filter((x): x is AbiFunction => x.type === "function");

/** `impl`'s functions an ownable proxy answers itself, so they can't be reached through it. */
export function hiddenFunctions(impl: Abi): AbiFunction[] {
	const own = new Set(functions(bundledProxy("ownable").abi).map((f) => toFunctionSelector(f)));
	return functions(impl).filter((f) => own.has(toFunctionSelector(f)));
}

/**
 * What answers at the proxy's address, for its record: the implementation's ABI and, for an ownable
 * proxy, the proxy's own functions, events and errors (in place of the implementation's functions they hide).
 */
export function abiBehind(kind: ProxyKind, impl: Abi): Abi {
	if (kind !== "ownable") return impl;
	const hidden = new Set<unknown>(hiddenFunctions(impl));
	const rest = impl.filter((x) => !hidden.has(x));
	// events and errors can be in both (OwnershipTransferred, say): list each once
	const key = (x: Abi[number]) => ("name" in x ? `${x.type} ${x.name}(${x.inputs.map((i) => i.type).join()})` : x.type);
	const has = new Set(rest.map(key));
	const own = bundledProxy("ownable").abi.filter((x) => (x.type === "function" || x.type === "event" || x.type === "error") && !has.has(key(x)));
	return [...rest, ...own];
}

/** Can a contract upgrade the proxy it's behind (UUPS)? */
export const upgradesItself = (abi: Abi) => functions(abi).some((f) => ["upgradeToAndCall(address,bytes)", "upgradeTo(address)"].includes(toFunctionSignature(f)));

/** What's wrong with putting `impl` behind a proxy of this kind, now or by upgrading to it. */
export function proxyWarnings(kind: ProxyKind, impl: Contract, proxy?: Contract): string[] {
	if (kind === "erc1967") {
		if (upgradesItself(impl.abi) || (proxy && upgradesItself(proxy.abi))) return [];
		return [`${impl.name} has no upgradeToAndCall(address,bytes): behind a UUPS proxy, it could never be upgraded. An ownable proxy can be, by its owner.`];
	}
	const hidden = hiddenFunctions(impl.abi).map((f) => toFunctionSignature(f));
	if (!hidden.length) return [];
	const list = hidden.length > 1 ? `${hidden.slice(0, -1).join(", ")} and ${hidden.at(-1)}` : hidden[0];
	return [`The proxy answers ${list} itself, so ${impl.name}'s own can't be called through it.${upgradesItself(impl.abi) ? " A UUPS proxy hides nothing." : ""}`];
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

/** A temporary copy of the bundled proxies' project, to run forge in (an install may be read-only). */
export function bundledProxyCopy(): { dir: string; cleanup(): void } {
	const dir = mkdtempSync(join(tmpdir(), "quench-proxy-"));
	cpSync(BUNDLED_PROXY_DIR, dir, { recursive: true, filter: (src) => !/[\\/](cache|build-info)([\\/]|$)/.test(src) });
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
