import type { Address, Chain, PublicClient } from "viem";
import { createPublicClient, defineChain, http } from "viem";
import * as allChains from "viem/chains";
import { rpcVar } from "./env.ts";
import { QuenchError } from "./errors.ts";

/** Nick's deterministic deployment proxy: calldata = salt ++ initcode, returns the address. */
export const CREATE2_FACTORY: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const chainList = Object.entries(allChains as Record<string, Chain>).filter(
	([, c]) => typeof c === "object" && c && typeof c.id === "number",
);

/** Look up a chain by id or name ("1", "mainnet", "sepolia", "base-sepolia", "baseSepolia"). */
export function findChain(ref: string | number): Chain | undefined {
	const id = typeof ref === "number" ? ref : /^\d+$/.test(ref) ? Number(ref) : undefined;
	if (id !== undefined) {
		// several viem exports can share an id; prefer the one whose key looks canonical
		const matches = chainList.filter(([, c]) => c.id === id);
		return matches.find(([k, c]) => norm(k) === norm(c.name))?.[1] ?? matches[0]?.[1];
	}
	const n = norm(String(ref));
	if (n === "ethereum" || n === "eth") return allChains.mainnet;
	return (chainList.find(([k]) => norm(k) === n) ?? chainList.find(([, c]) => norm(c.name) === n))?.[1];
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
	if (chain.id === 1) names.add("ethereum");
	for (const [alias, url] of Object.entries(endpoints)) {
		if (names.has(norm(alias))) return { alias, url: expandEnv(url) };
	}
}

export type ChainContext = {
	chain: Chain;
	rpcUrl: string;
	/** saved: QUENCH_RPC_<chainId>, e.g. from `quench rpc <url>` */
	rpcSource: "flag" | "foundry" | "saved" | "default";
	client: PublicClient;
	create2: boolean;
};

export async function resolveChain(opts: {
	chain?: string;
	rpc?: string;
	endpoints?: Record<string, string> | null;
}): Promise<ChainContext> {
	let chain: Chain | undefined;
	if (opts.chain !== undefined) {
		chain = findChain(opts.chain);
		if (!chain && !opts.rpc) throw new QuenchError(`unknown chain "${opts.chain}" (pass --rpc to use a custom chain)`);
	}
	let rpcUrl: string;
	let rpcSource: ChainContext["rpcSource"];
	if (opts.rpc) {
		rpcUrl = opts.rpc;
		rpcSource = "flag";
	} else {
		chain ??= allChains.mainnet;
		// the project's foundry.toml, then the default saved with `quench rpc`, then the public RPC
		let fromFoundry: ReturnType<typeof rpcFromFoundry>;
		let foundryError: unknown;
		try {
			fromFoundry = rpcFromFoundry(chain, opts.endpoints);
		} catch (err) {
			foundryError = err; // e.g. it uses ${MAINNET_RPC_URL}, which isn't set
		}
		const saved = process.env[rpcVar(chain.id)];
		if (fromFoundry) {
			rpcUrl = fromFoundry.url;
			rpcSource = "foundry";
		} else if (saved) {
			rpcUrl = saved;
			rpcSource = "saved";
		} else if (foundryError) {
			throw foundryError;
		} else {
			const url = chain.rpcUrls.default.http[0];
			if (!url) throw new QuenchError(`no RPC known for ${chain.name}; pass --rpc`);
			rpcUrl = url;
			rpcSource = "default";
		}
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
	const client = createPublicClient({ chain, transport: http(rpcUrl) }) as PublicClient;
	const code = await client.getCode({ address: CREATE2_FACTORY });
	return { chain, rpcUrl, rpcSource, client, create2: !!code && code !== "0x" };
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
