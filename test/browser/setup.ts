// What the browser tests run against: quench on a copy of the example project, offline.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppOptions } from "../../src/app.ts";
import { createContext } from "../../src/app.ts";
import { simulate } from "../../src/script/engine.ts";
import { startServer } from "../../src/server.ts";
import { EXAMPLE, startAnvil, tempProject } from "../helpers.ts";
import type { Page } from "./page.ts";

/** a chain no wallet, explorer or viem knows */
export const CHAIN_ID = 94_242;

/** Settings of its own, no prices, and dead ends where quench would ask the network (ENS, Blockscout's registry). */
function offline() {
	const dir = mkdtempSync(join(tmpdir(), "quench-config-"));
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ showPrices: false }));
	const env: Record<string, string> = { QUENCH_CONFIG_DIR: dir, QUENCH_RPC_1: "http://127.0.0.1:1", QUENCH_SIGNATURES_API: "http://127.0.0.1:1", [`QUENCH_BLOCKSCOUT_${CHAIN_ID}`]: "http://127.0.0.1:1", QUENCH_BLOCKSCOUT_31337: "http://127.0.0.1:1" };
	const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, env);
	return () => {
		for (const [k, v] of Object.entries(was)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(dir, { recursive: true, force: true });
	};
}

/** quench on a copy of the example (plus `sources`, by file name in src/; with `plan`, a file in deploy/), stopped and removed by `stop`. */
export async function startQuench(opts: AppOptions & { sources?: Record<string, string>; plan?: string } = {}) {
	const { sources = {}, plan, ...rest } = opts;
	const restore = offline();
	const project = tempProject(EXAMPLE);
	for (const [name, code] of Object.entries(sources)) writeFileSync(join(project.dir, "src", name), code);
	try {
		const ctx = await createContext({ cwd: project.dir, quiet: true, ...rest });
		const path = plan && join(project.dir, "deploy", plan);
		// as the CLI does: the page opens on a plan that's simulated already
		const server = startServer(ctx, { port: 0, ...(path ? { script: { path, plan: await simulate(ctx, path) } } : {}) });
		return {
			ctx,
			dir: project.dir,
			url: server.url,
			async stop() {
				await server.stop();
				ctx.cleanup();
				project.cleanup();
				restore();
			},
		};
	} catch (err) {
		project.cleanup();
		restore();
		throw err;
	}
}

/**
 * A node that doesn't say it's anvil, so quench treats it like a real chain: records are kept, and
 * only a browser wallet can sign. The page may call it too (injectWallet).
 */
export async function startChain() {
	const anvil = await startAnvil(["--chain-id", String(CHAIN_ID)]);
	const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
	const relay = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			if (req.method === "OPTIONS") return new Response(null, { headers: cors });
			const body = (await req.json()) as { id: number; method: string };
			if (body.method?.startsWith("anvil_")) return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }, { headers: cors });
			const res = await fetch(anvil.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
			return new Response(await res.text(), { headers: { ...cors, "content-type": "application/json" } });
		},
	});
	const url = `http://127.0.0.1:${relay.port}`;
	const accounts = (await rpc<Address[]>(url, "eth_accounts")).slice(0, 2);
	return {
		url,
		accounts,
		stop() {
			void relay.stop(true);
			anvil.stop();
		},
	};
}

export async function rpc<T>(url: string, method: string, params: unknown[] = []): Promise<T> {
	const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
	const { result, error } = (await res.json()) as { result: T; error?: { message: string } };
	if (error) throw new Error(error.message);
	return result;
}

/**
 * A browser wallet, as an extension would inject one (EIP-6963), signing with the node's unlocked
 * accounts. `window.__wallet` is the user's side of it: `signs` is how many more transactions they
 * sign before refusing.
 */
export async function injectWallet(page: Page, chain: { url: string; accounts: Address[] }, { chainId = CHAIN_ID, connected = false } = {}) {
	await page.evaluate(`(() => {
		const on = {};
		const emit = (ev, x) => (on[ev] ?? []).forEach((fn) => fn(x));
		const w = (window.__wallet = {
			signs: Infinity,
			requests: [],
			chainId: ${chainId},
			connected: ${connected},
			account: ${JSON.stringify(chain.accounts[0])},
			setAccount(a) { w.account = a; emit("accountsChanged", [a]); },
			setChain(id) { w.chainId = id; emit("chainChanged", "0x" + id.toString(16)); },
		});
		const node = async (method, params) => {
			const res = await fetch(${JSON.stringify(chain.url)}, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
			const { result, error } = await res.json();
			if (error) throw Object.assign(new Error(error.message), { code: error.code });
			return result;
		};
		const provider = {
			on: (ev, fn) => void (on[ev] ??= []).push(fn),
			removeListener: (ev, fn) => void (on[ev] = (on[ev] ?? []).filter((x) => x !== fn)),
			async request({ method, params }) {
				w.requests.push(method);
				if (method === "eth_accounts") return w.connected ? [w.account] : [];
				if (method === "eth_requestAccounts") return (w.connected = true), [w.account];
				if (method === "eth_chainId") return "0x" + w.chainId.toString(16);
				if (method === "wallet_switchEthereumChain") return w.setChain(Number(params[0].chainId)), null;
				if (method === "eth_sendTransaction") {
					if (w.signs-- <= 0) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
					if (params[0].from.toLowerCase() !== w.account.toLowerCase()) throw new Error("not my account");
					return node(method, params);
				}
				throw Object.assign(new Error("unsupported: " + method), { code: 4200 });
			},
		};
		const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info: { uuid: "test-wallet", name: "Test Wallet", icon: "", rdns: "test.wallet" }, provider }) }));
		window.addEventListener("eip6963:requestProvider", announce);
		announce();
	})()`);
}

/** Reads a uint or an address from a contract. */
export async function read(url: string, to: Address, data: Hex): Promise<bigint> {
	return BigInt(await rpc<Hex>(url, "eth_call", [{ to, data }, "latest"]));
}
