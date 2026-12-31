import { solarVersion } from "../../src/solar.ts";
import { formatEther } from "viem";

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * A fixed-point amount with at least 4 significant figures and at most 4 decimals:
 * 0.1234 · 1.234 · 12.34 · 1,235 · <0.0001. Exact (bigint), rounded half up.
 */
export function fmtUnits(value: bigint, decimals: number): string {
	if (value < 0n) return `-${fmtUnits(-value, decimals)}`;
	if (value === 0n) return "0";
	const one = 10n ** BigInt(decimals);
	if (decimals >= 4 && value < one / 10_000n) return "<0.0001";
	const placesFor = (intDigits: number) => Math.min(4, decimals, intDigits ? Math.max(0, 4 - intDigits) : 4);
	const round = (places: number) => {
		const scale = 10n ** BigInt(decimals - places);
		return (value + scale / 2n) / scale; // value in units of 10^-places, rounded
	};
	let places = placesFor(value >= one ? (value / one).toString().length : 0);
	let n = round(places);
	// rounding can carry into a new integer digit (9.9999 → 10.00): one fewer decimal then
	const carried = placesFor(n >= 10n ** BigInt(places) ? (n / 10n ** BigInt(places)).toString().length : 0);
	if (carried < places) n = round((places = carried));
	const s = n.toString().padStart(places + 1, "0");
	const whole = BigInt(s.slice(0, s.length - places || undefined)).toLocaleString("en-US");
	return places ? `${whole}.${s.slice(-places)}` : whole;
}

/** Native-currency amount from wei: "0.0012 Ξ" (Ξ for ETH, else the symbol). */
export function fmtNative(wei: string | bigint, symbol: string) {
	return `${fmtUnits(BigInt(wei), 18)} ${symbol === "ETH" ? "Ξ" : symbol}`;
}

/** A small fee: in gwei below 0.0001 of the token ("0.61 gwei"), else like fmtNative. */
export function fmtFee(wei: string | bigint, symbol: string) {
	const v = BigInt(wei);
	return v > 0n && v < 10n ** 14n ? `${fmtGwei(v)} gwei` : fmtNative(v, symbol);
}

/** Gas price from wei, in gwei, same rounding: "2.000", "0.0123", "112.3". */
export function fmtGwei(wei: string | bigint) {
	return fmtUnits(BigInt(wei), 9);
}

/** wei of the gas token × its USD price */
export function fmtUsd(wei: string | bigint, usdPerToken: number) {
	const usd = Number(formatEther(BigInt(wei))) * usdPerToken;
	if (usd > 0 && usd < 0.01) return "<$0.01";
	return usd.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: usd < 100 ? 2 : 0 });
}

export function saveFile(contents: string | Blob, filename: string, type = "application/json") {
	const blob = contents instanceof Blob ? contents : new Blob([contents], { type });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** "0.8.38+commit.1835d247" → "solc 0.8.38"; "0.8.39+commit.a849fe3d.solar.0.3.1" → "Solar 0.3.1". */
export function compilerLabel(version: string) {
	const solar = solarVersion(version);
	return solar ? `Solar ${solar}` : `solc ${version.split("+")[0]}`;
}

const OR = new Intl.ListFormat("en", { type: "disjunction" });

/** "X", "X or Y", "X, Y, or Z" */
export const orList = (items: string[]) => OR.format(items);

/** What lets someone name it: "Ownable or IContractNamer". Behind an ownable proxy, the proxy's owner() answers. */
export const nameableText = (via: string[], proxy = false) => orList(via.map((v) => (proxy && v === "Ownable" ? "Ownable (the proxy's owner)" : v)));

/** A contract's `nameable`, with what an ownable proxy adds to it. */
export const nameableVia = (own: string[] | undefined, ownableProxy: boolean) => (ownableProxy ? ["Ownable", ...(own ?? []).filter((v) => v !== "Ownable")] : own);
