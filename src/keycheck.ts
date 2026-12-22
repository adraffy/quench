// Does an API key work? One small read with it: Etherscan's own "how much have I used", or (Blockscout
// has none) the latest block of a chain, which also says whether the key's plan covers that chain.

import { findChain } from "./chain.ts";
import type { API_KEYS } from "./env.ts";

export type KeyKind = keyof typeof API_KEYS;

export type KeyCheck = {
	/**
	 * ok: it works · rejected: the service doesn't know the key · refused: it does, but won't serve this
	 * (the chain isn't in its plan, say) · unchecked: no clear answer
	 */
	status: "ok" | "rejected" | "refused" | "unchecked";
	message: string;
};

/** Where the services are. Tests point them at a local server; nothing else can, so a project's .env can't collect keys. */
function base(kind: KeyKind): string {
	const local = process.env.QUENCH_KEY_API;
	if (local && /^http:\/\/127\.0\.0\.1:\d+$/.test(local)) return `${local}/${kind}`;
	return kind === "etherscan" ? "https://api.etherscan.io" : "https://api.blockscout.com";
}

/** What a service said, short enough to show. */
const said = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
const count = (n: number) => n.toLocaleString("en-US");

/** Try `key`. `chainId`: the chain a Blockscout key should work on (an Etherscan key works on all of them). */
export async function checkKey(kind: KeyKind, key: string, chainId = 1): Promise<KeyCheck> {
	const url =
		kind === "etherscan"
			? `${base(kind)}/v2/api?chainid=1&module=getapilimit&action=getapilimit&apikey=${encodeURIComponent(key)}`
			: `${base(kind)}/v2/api?chain_id=${chainId}&module=block&action=eth_block_number`;
	const service = kind === "etherscan" ? "Etherscan" : "Blockscout";
	let res: Response;
	let body: Body;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "error", headers: kind === "blockscout" ? { authorization: `Bearer ${key}` } : {} });
		body = await res.json().catch(() => undefined);
	} catch {
		// not the error's own text: it can hold the URL, and so the key
		return { status: "unchecked", message: `couldn't reach ${service}` };
	}
	return kind === "etherscan" ? etherscanAnswer(res, body) : blockscoutAnswer(res, body, chainId);
}

type Body = { status?: string; result?: unknown; error?: unknown } | undefined;

function etherscanAnswer(res: Response, body: Body): KeyCheck {
	if (/invalid api key/i.test(String(body?.result))) return { status: "rejected", message: "Etherscan doesn't recognize this key" };
	if (res.ok && body?.status === "1") {
		const u = body.result as { creditsAvailable?: unknown; creditLimit?: unknown; limitInterval?: unknown } | undefined;
		const left = typeof u?.creditsAvailable === "number" && typeof u.creditLimit === "number";
		return { status: "ok", message: left ? `works: ${count(u.creditsAvailable as number)} of ${count(u.creditLimit as number)} calls left${u.limitInterval === "daily" ? " today" : ""}` : "works" };
	}
	return { status: "unchecked", message: `Etherscan answered: ${said(body?.result) ?? `HTTP ${res.status}`}` };
}

function blockscoutAnswer(res: Response, body: Body, chainId: number): KeyCheck {
	if (res.status === 401) return { status: "rejected", message: "Blockscout doesn't recognize this key" };
	const on = ` on ${findChain(chainId)?.name ?? `chain ${chainId}`}`;
	if (res.status === 402) return { status: "refused", message: `the key is known, but Blockscout won't serve it${on}: ${said(body?.error) ?? "its plan doesn't cover that"}` };
	if (res.ok && body && !body.error) {
		const left = Number(res.headers.get("x-credits-remaining") ?? NaN);
		return { status: "ok", message: `works${on}${Number.isFinite(left) ? `: ${count(left)} credits left` : ""}` };
	}
	return { status: "unchecked", message: `Blockscout answered: ${said(body?.error) ?? `HTTP ${res.status}`}` };
}
