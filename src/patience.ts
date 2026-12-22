// Reading a lot from a public RPC: when it says "too many requests", wait and ask again, all together.

import { HttpRequestError, RpcRequestError } from "viem";

/** How long to wait after each refusal in a row (ms), before giving up. */
const WAITS = [1000, 2000, 4000, 8000, 15_000];

const find = <T>(err: unknown, is: (e: unknown) => e is T): T | undefined => {
	for (let e = err; e; e = (e as { cause?: unknown }).cause) if (is(e)) return e;
};

/** Did the RPC refuse because it was asked too often? */
export function isThrottled(err: unknown): boolean {
	const http = find(err, (e) => e instanceof HttpRequestError);
	if (http) return http.status === 429;
	const rpc = find(err, (e) => e instanceof RpcRequestError);
	return !!rpc && (rpc.code === 429 || rpc.code === -32005 || /rate limit|too many requests/i.test(rpc.message));
}

/** An RPC failure in one line, with what to do about it when it's a limit. */
export function rpcError(err: unknown): string {
	if (isThrottled(err)) return "the RPC keeps answering \"too many requests\"; try again in a minute, or use one with a higher limit (quench rpc <url>)";
	const http = find(err, (e) => e instanceof HttpRequestError);
	if (http?.status) return `the RPC answered HTTP ${http.status}`;
	return (err as Error).message.split("\n")[0]!;
}

/** Runs requests that share one limit: a refused one makes them all wait before asking again (`waiting()` meanwhile). */
export function patient(waits: readonly number[] = WAITS) {
	let until = 0;
	async function ask<T>(request: () => Promise<T>): Promise<T> {
		for (const wait of waits) {
			for (let left = until - Date.now(); left > 0; left = until - Date.now()) await Bun.sleep(left);
			try {
				return await request();
			} catch (err) {
				if (!isThrottled(err)) throw err;
				until = Math.max(until, Date.now() + wait);
			}
		}
		for (let left = until - Date.now(); left > 0; left = until - Date.now()) await Bun.sleep(left);
		return request();
	}
	return Object.assign(ask, { waiting: () => until > Date.now() });
}
