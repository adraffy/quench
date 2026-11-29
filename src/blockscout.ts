// Which Blockscout explorer serves a chain, for `forge verify-contract --verifier blockscout`.
// Blockscout keeps a registry of its instances by chain id (hosted by Blockscout or self-hosted,
// like OP's explorer.optimism.io); QUENCH_BLOCKSCOUT_<chainId> overrides it with your own URL.

const REGISTRY = "https://chains.blockscout.com/api/chains";

export const blockscoutVar = (chainId: number) => `QUENCH_BLOCKSCOUT_${chainId}`;

let registry: Promise<Record<string, { explorers?: { url?: string }[] }>> | undefined;

/** The explorer's base URL ("https://base.blockscout.com/"), or undefined if none is known. */
export async function blockscoutExplorer(chainId: number, env: Record<string, string | undefined> = process.env): Promise<string | undefined> {
	const own = env[blockscoutVar(chainId)];
	if (own) return own.endsWith("/") ? own : `${own}/`;
	registry ??= fetch(REGISTRY, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } })
		.then((r) => (r.ok ? r.json() : {}))
		.catch(() => {
			registry = undefined; // try again next time
			return {};
		});
	const url = (await registry)[String(chainId)]?.explorers?.find((e) => e.url)?.url;
	return url ? (url.endsWith("/") ? url : `${url}/`) : undefined;
}

/** What forge's --verifier-url wants: the explorer's API endpoint. */
export const blockscoutApi = (explorer: string) => `${explorer}api/`;
