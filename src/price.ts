// USD prices of gas tokens from free public endpoints (no API key): Coinbase, falling back to
// CoinGecko. Only called when price display is enabled in Settings.
// Tokens are looked up by an explicit table, not by symbol: symbols collide across exchanges
// (Coinbase's "MNT" isn't Mantle's token).

export type Price = { usd: number; symbol: string; source: string; at: number };

/** gas token symbol (viem's nativeCurrency.symbol) → where to price it */
const TOKENS: Record<string, { coinbase?: string; coingecko: string }> = {
	ETH: { coinbase: "ETH", coingecko: "ethereum" },
	POL: { coinbase: "POL", coingecko: "polygon-ecosystem-token" },
	MATIC: { coinbase: "POL", coingecko: "polygon-ecosystem-token" },
	CELO: { coinbase: "CELO", coingecko: "celo" },
	BNB: { coinbase: "BNB", coingecko: "binancecoin" },
	AVAX: { coinbase: "AVAX", coingecko: "avalanche-2" },
	XDAI: { coinbase: "DAI", coingecko: "xdai" },
	MNT: { coingecko: "mantle" },
};

/** Whether quench knows how to price this gas token. */
export const priced = (symbol: string) => Object.hasOwn(TOKENS, symbol.toUpperCase());

const TTL = 60_000;
const cached = new Map<string, Price>();
const inflight = new Map<string, Promise<Price>>();

async function getJSON(url: string): Promise<unknown> {
	const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
	if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
	return res.json();
}

function sources(t: { coinbase?: string; coingecko: string }): { name: string; fetch(): Promise<number> }[] {
	return [
		...(t.coinbase
			? [{
				name: "Coinbase",
				async fetch() {
					const j = (await getJSON(`https://api.coinbase.com/v2/prices/${t.coinbase}-USD/spot`)) as { data?: { amount?: string } };
					return Number(j.data?.amount);
				},
			}]
			: []),
		{
			name: "CoinGecko",
			async fetch() {
				const j = (await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${t.coingecko}&vs_currencies=usd`)) as Record<string, { usd?: number }>;
				return Number(j[t.coingecko]?.usd);
			},
		},
	];
}

/** The gas token's USD price, cached for a minute. Testnet tokens get their mainnet token's price. */
export async function usdPrice(symbol: string): Promise<Price> {
	const sym = symbol.toUpperCase();
	const token = TOKENS[sym];
	if (!token) throw new Error(`no price source for ${symbol}`);
	const hit = cached.get(sym);
	if (hit && Date.now() - hit.at < TTL) return hit;
	let p = inflight.get(sym);
	if (!p) {
		p = (async () => {
			const errors: string[] = [];
			for (const s of sources(token)) {
				try {
					const usd = await s.fetch();
					if (Number.isFinite(usd) && usd > 0) {
						const price = { usd, symbol: sym, source: s.name, at: Date.now() };
						cached.set(sym, price);
						return price;
					}
					errors.push(`${s.name}: bad response`);
				} catch (err) {
					errors.push(`${s.name}: ${(err as Error).message}`);
				}
			}
			throw new Error(`no ${sym} price: ${errors.join("; ")}`);
		})().finally(() => inflight.delete(sym));
		inflight.set(sym, p);
	}
	return p;
}
