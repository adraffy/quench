// ETH/USD from free public endpoints (no API key): Coinbase, falling back to CoinGecko.
// Only called when price display is enabled in Settings.

export type Price = { usd: number; source: string; at: number };

const TTL = 60_000;
let cached: Price | undefined;
let inflight: Promise<Price> | undefined;

async function getJSON(url: string): Promise<unknown> {
	const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
	if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
	return res.json();
}

const SOURCES: { name: string; fetch(): Promise<number> }[] = [
	{
		name: "Coinbase",
		async fetch() {
			const j = (await getJSON("https://api.coinbase.com/v2/prices/ETH-USD/spot")) as { data?: { amount?: string } };
			return Number(j.data?.amount);
		},
	},
	{
		name: "CoinGecko",
		async fetch() {
			const j = (await getJSON("https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd")) as { ethereum?: { usd?: number } };
			return Number(j.ethereum?.usd);
		},
	},
];

export async function ethUsd(): Promise<Price> {
	if (cached && Date.now() - cached.at < TTL) return cached;
	inflight ??= (async () => {
		const errors: string[] = [];
		for (const s of SOURCES) {
			try {
				const usd = await s.fetch();
				if (Number.isFinite(usd) && usd > 0) return (cached = { usd, source: s.name, at: Date.now() });
				errors.push(`${s.name}: bad response`);
			} catch (err) {
				errors.push(`${s.name}: ${(err as Error).message}`);
			}
		}
		throw new Error(`no ETH price: ${errors.join("; ")}`);
	})().finally(() => (inflight = undefined));
	return inflight;
}
