import { formatEther, formatGwei } from "viem";

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Wei as a short native-currency amount; tiny amounts in gwei so they don't round to 0. */
export function fmtNative(wei: string | bigint, symbol: string) {
	const n = BigInt(wei);
	if (n === 0n) return `0 ${symbol}`;
	if (n < 10n ** 12n) return `${formatGwei(n)} gwei`;
	const [w, f = ""] = formatEther(n).split(".");
	const frac = f.slice(0, 6).replace(/0+$/, "");
	return `${w}${frac ? "." + frac : ""} ${symbol}`;
}

export function fmtGwei(wei: string | bigint) {
	const g = Number(formatGwei(BigInt(wei)));
	return g >= 100 ? g.toFixed(0) : g >= 1 ? g.toFixed(2) : g.toPrecision(2);
}

export function fmtUsd(wei: string | bigint, usdPerEth: number) {
	const usd = Number(formatEther(BigInt(wei))) * usdPerEth;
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
