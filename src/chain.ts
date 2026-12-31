import type { Address, Chain, PublicClient } from "viem";
import { createPublicClient, defineChain, http } from "viem";
import * as allChains from "viem/chains";
import { rpcVar } from "./env.ts";
import { CREATEX } from "./createx.ts";
import { QuenchError } from "./errors.ts";

/** Nick's deterministic deployment proxy: calldata = salt ++ initcode, returns the address. */
export const CREATE2_FACTORY: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const chainList = Object.entries(allChains as Record<string, Chain>).filter(
	([, c]) => typeof c === "object" && c && typeof c.id === "number",
);

/** The chains --chain knows by name. Any other chain works by id, or with --rpc. */
export const NAMED_CHAINS: readonly { names: readonly string[]; chain: Chain }[] = [
	{ names: ["mainnet", "ethereum"], chain: allChains.mainnet },
	{ names: ["base"], chain: allChains.base },
	{ names: ["arbitrum", "arb"], chain: allChains.arbitrum },
	{ names: ["optimism"], chain: allChains.optimism },
	{ names: ["linea"], chain: allChains.linea },
	{ names: ["polygon"], chain: allChains.polygon },
	{ names: ["celo"], chain: allChains.celo },
	{ names: ["sepolia"], chain: allChains.sepolia },
	{ names: ["base-sepolia"], chain: allChains.baseSepolia },
	{ names: ["arbitrum-sepolia"], chain: allChains.arbitrumSepolia },
	{ names: ["optimism-sepolia"], chain: allChains.optimismSepolia },
	{ names: ["linea-sepolia"], chain: allChains.lineaSepolia },
	{ names: ["polygon-amoy"], chain: allChains.polygonAmoy },
	{ names: ["celo-sepolia"], chain: allChains.celoSepolia },
];

/** "mainnet (ethereum), base, …" for help and errors */
export const chainNames = () => NAMED_CHAINS.map((c) => c.names[0] + (c.names.length > 1 ? ` (${c.names.slice(1).join(", ")})` : "")).join(", ");

/** A chain by id (any chain viem knows) or by one of NAMED_CHAINS' names ("base", "arb", "base-sepolia"). */
export function findChain(ref: string | number): Chain | undefined {
	const id = typeof ref === "number" ? ref : /^\d+$/.test(ref) ? Number(ref) : undefined;
	if (id !== undefined) {
		const named = NAMED_CHAINS.find((c) => c.chain.id === id);
		if (named) return named.chain;
		// several viem exports can share an id; prefer the one whose key looks canonical
		const matches = chainList.filter(([, c]) => c.id === id);
		return matches.find(([k, c]) => norm(k) === norm(c.name))?.[1] ?? matches[0]?.[1];
	}
	const name = String(ref).trim().toLowerCase();
	return NAMED_CHAINS.find((c) => c.names.includes(name))?.chain;
}

/** The error for a --chain that isn't a known name. */
export function unknownChain(ref: string) {
	return new QuenchError(`unknown chain "${ref}"; use one of ${chainNames()}, or a chain id (with --rpc for a chain quench doesn't know)`);
}

function expandEnv(url: string) {
	return url.replace(/\$\{(\w+)\}/g, (_, k: string) => {
		const v = process.env[k];
		if (v === undefined) throw new QuenchError(`RPC URL references \${${k}}, which is not set`);
		return v;
	});
}

/** An rpc_endpoints entry for this chain, matched by alias (viem key or chain name) or numeric key. */
export function rpcFromFoundry(chain: Chain, endpoints: Record<string, string> | null | undefined) {
	if (!endpoints) return;
	const names = new Set([norm(chain.name), String(chain.id)]);
	for (const [k, c] of chainList) if (c.id === chain.id) names.add(norm(k));
	for (const c of NAMED_CHAINS) if (c.chain.id === chain.id) for (const n of c.names) names.add(norm(n));
	for (const [alias, url] of Object.entries(endpoints)) {
		if (names.has(norm(alias))) return { alias, url: expandEnv(url) };
	}
}

/** The RPC for a chain without --rpc: the project's foundry.toml, then the one saved with `quench rpc`, then the public RPC. */
export function rpcFor(chain: Chain, endpoints?: Record<string, string> | null): { url: string; source: "foundry" | "saved" | "default" } {
	let fromFoundry: ReturnType<typeof rpcFromFoundry>;
	let foundryError: unknown;
	try {
		fromFoundry = rpcFromFoundry(chain, endpoints);
	} catch (err) {
		foundryError = err; // e.g. it uses ${MAINNET_RPC_URL}, which isn't set
	}
	if (fromFoundry) return { url: fromFoundry.url, source: "foundry" };
	const saved = process.env[rpcVar(chain.id)];
	if (saved) return { url: saved, source: "saved" };
	if (foundryError) throw foundryError;
	const url = chain.rpcUrls.default.http[0];
	if (!url) throw new QuenchError(`no RPC known for ${chain.name}; pass --rpc`);
	return { url, source: "default" };
}

export type ChainContext = {
	chain: Chain;
	rpcUrl: string;
	/** saved: QUENCH_RPC_<chainId>, e.g. from `quench rpc <url>` */
	rpcSource: "flag" | "foundry" | "saved" | "default";
	client: PublicClient;
	create2: boolean;
	/** CreateX is on this chain, for CREATE3 */
	create3: boolean;
};

export async function resolveChain(opts: {
	chain?: string;
	rpc?: string;
	endpoints?: Record<string, string> | null;
}): Promise<ChainContext> {
	let chain: Chain | undefined;
	if (opts.chain !== undefined) {
		chain = findChain(opts.chain);
		if (!chain && !opts.rpc) throw unknownChain(opts.chain);
	}
	let rpcUrl: string;
	let rpcSource: ChainContext["rpcSource"];
	if (opts.rpc) {
		rpcUrl = opts.rpc;
		rpcSource = "flag";
	} else {
		chain ??= allChains.mainnet;
		({ url: rpcUrl, source: rpcSource } = rpcFor(chain, opts.endpoints));
	}
	const probe = createPublicClient({ transport: http(rpcUrl) });
	let id: number;
	try {
		id = await probe.getChainId();
	} catch (err) {
		throw new QuenchError(`could not reach RPC ${redact(rpcUrl)}: ${(err as Error).message.split("\n")[0]}`);
	}
	if (chain && chain.id !== id) {
		throw new QuenchError(`RPC ${redact(rpcUrl)} is chain ${id}, but --chain is ${chain.name} (${chain.id})`);
	}
	chain ??= findChain(id) ?? defineChain({
		id,
		name: `Chain ${id}`,
		nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
		rpcUrls: { default: { http: [rpcUrl] } },
	});
	// viem polls for receipts every 4s; a node on this machine (anvil, a plan's fork) mines at once,
	// so waiting for the next poll would only stall
	const client = createPublicClient({ chain, transport: http(rpcUrl), ...(isLocalRpc(rpcUrl) ? { pollingInterval: LOCAL_POLLING_MS } : {}) }) as PublicClient;
	const has = async (address: Address) => ((await client.getCode({ address })) ?? "0x") !== "0x";
	const [create2, create3] = await Promise.all([has(CREATE2_FACTORY), has(CREATEX)]);
	return { chain, rpcUrl, rpcSource, client, create2, create3 };
}

/**
 * Whether the chain charges for the state a transaction adds (EIP-8037; Sepolia does), which makes creating a
 * contract cost several times more: an empty one takes about 208,000 gas there, and 53,000 elsewhere.
 */
export async function chargesForState(client: PublicClient): Promise<boolean> {
	try {
		return (await client.estimateGas({ account: "0x000000000000000000000000000000000000dEaD", data: "0x00" })) > 120_000n;
	} catch {
		return false; // it only decides an approximate figure on the page
	}
}

/** How often to poll a node on this machine (for receipts, new blocks). */
export const LOCAL_POLLING_MS = 100;

/** Whether `url` is a node on this machine (loopback). */
export function isLocalRpc(url: string): boolean {
	try {
		const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
		return host === "localhost" || host === "::1" || /^127\./.test(host);
	} catch {
		return false;
	}
}

/** Hide likely API keys in RPC URLs for display. */
export function redact(url: string) {
	try {
		const u = new URL(url);
		const path = u.pathname.replace(/[A-Za-z0-9_-]{16,}/g, "…");
		return `${u.protocol}//${u.host}${path}${u.search ? "?…" : ""}`;
	} catch {
		return url;
	}
}
