// Which Blockscout explorer serves a chain, for `forge verify-contract --verifier blockscout`.
// Blockscout keeps a registry of its instances by chain id (hosted by Blockscout or self-hosted,
// like OP's explorer.optimism.io); QUENCH_BLOCKSCOUT_<chainId> overrides it with your own URL.

import { API_KEYS } from "./env.ts";

const REGISTRY = "https://chains.blockscout.com/api/chains";

export const blockscoutVar = (chainId: number) => `QUENCH_BLOCKSCOUT_${chainId}`;

/** A Blockscout API key (from dev.blockscout.com): verification then goes through their API host. */
export const BLOCKSCOUT_KEY = API_KEYS.blockscout.name;

export type Explorer = {
	/** its base URL ("https://base.blockscout.com/") */
	url: string;
	/** run by Blockscout, so their API host serves its chain too */
	hosted: boolean;
};

let registry: Promise<Record<string, { explorers?: { url?: string; hostedBy?: string }[] }>> | undefined;

/** The chain's explorer, or undefined if none is known. */
export async function blockscoutExplorer(chainId: number, env: Record<string, string | undefined> = process.env): Promise<Explorer | undefined> {
	const own = env[blockscoutVar(chainId)];
	if (own) return { url: withSlash(own), hosted: false };
	registry ??= fetch(REGISTRY, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } })
		.then((r) => (r.ok ? r.json() : {}))
		.catch(() => {
			registry = undefined; // try again next time
			return {};
		});
	const e = (await registry)[String(chainId)]?.explorers?.find((x) => x.url);
	return e?.url ? { url: withSlash(e.url), hosted: e.hostedBy === "blockscout" } : undefined;
}

/** The explorer the page links to (no trailing slash): the one preferred, else whichever the chain has. */
export function linkExplorer(prefer: "etherscan" | "blockscout", usual: string | undefined, blockscout: string | undefined): string | undefined {
	const url = prefer === "blockscout" ? (blockscout ?? usual) : (usual ?? blockscout);
	return url?.replace(/\/+$/, "");
}

const withSlash = (url: string) => (url.endsWith("/") ? url : `${url}/`);

/**
 * Where forge submits: with a key, Blockscout's API host (their own explorers sit behind a
 * Cloudflare check that refuses scripts), else the explorer's own API. The key is only for
 * explorers Blockscout runs; it's never sent to anyone else's.
 */
export function blockscoutTarget(chainId: number, explorer: Explorer, key?: string): { url: string; key?: string } {
	return key && explorer.hosted ? { url: `https://api.blockscout.com/v2/api?chain_id=${chainId}`, key } : { url: `${explorer.url}api/` };
}
