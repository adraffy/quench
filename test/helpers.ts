import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAnvil } from "../src/anvil.ts";

export const FIXTURE = join(import.meta.dir, "fixtures", "project");

// keep the developer's real ~/.config/quench/.env out of tests
process.env.QUENCH_CONFIG_DIR = mkdtempSync(join(tmpdir(), "quench-config-"));

export const EXAMPLE = join(import.meta.dir, "example");

/** Copy a test project (sources only; default: the fixture) into a temp dir. */
export function tempProject(from = FIXTURE) {
	const dir = mkdtempSync(join(tmpdir(), "quench-test-"));
	cpSync(from, dir, {
		recursive: true,
		filter: (src) => !/\/(out|cache|deployments)(\/|$)/.test(src.slice(from.length)),
	});
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** An anvil for a test, on a port the OS picks (a random one could be taken, and anvil would just exit). */
export function startAnvil(extra: string[] = []) {
	return spawnAnvil({ args: extra });
}

export const GOOD_ETHERSCAN = "ABCDEFGHIJ1234567890";
export const GOOD_BLOCKSCOUT = "proapi_abcdefghijkl";

/** Stand-ins for Etherscan and Blockscout that know one key each; quench's key checks go here until `stop`. */
export function startKeyApi() {
	const requests: string[] = [];
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			requests.push(url.pathname + url.search);
			if (url.pathname.startsWith("/etherscan/")) {
				const key = url.searchParams.get("apikey");
				if (key === GOOD_ETHERSCAN) return Response.json({ status: "1", message: "OK", result: { creditsUsed: 22, creditsAvailable: 99978, creditLimit: 100000, limitInterval: "daily" } });
				return Response.json({ status: "0", message: "NOTOK", result: key?.startsWith("RATELIMITED") ? "Max rate limit reached" : "Invalid API Key (#err2)" });
			}
			const key = req.headers.get("authorization");
			if (key === "Bearer proapi_brokenserver") return new Response("oops", { status: 500 });
			if (key !== `Bearer ${GOOD_BLOCKSCOUT}`) return Response.json({ error: "Unauthorized" }, { status: 401 });
			if (url.searchParams.get("chain_id") === "8453") return Response.json({ error: "Featured chain 8453 requires one of the following plans: Builder" }, { status: 402 });
			return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" }, { headers: { "x-credits-remaining": "98000" } });
		},
	});
	const url = `http://127.0.0.1:${server.port}`;
	const was = process.env.QUENCH_KEY_API;
	process.env.QUENCH_KEY_API = url;
	return {
		url,
		requests,
		stop() {
			if (was === undefined) delete process.env.QUENCH_KEY_API;
			else process.env.QUENCH_KEY_API = was;
			void server.stop(true);
		},
	};
}

/** A stand-in for Sourcify's signature database; online searches go here until `stop`. */
export function startSignatureApi() {
	const requests: string[] = [];
	const known: Record<string, { name: string; filtered?: boolean; hasVerifiedContract?: boolean }[]> = {
		"0x9061b923": [{ name: "junk_1234(bytes)", filtered: true }, { name: "notWhatHashes(uint256)" }, { name: "resolve(bytes,bytes)", hasVerifiedContract: true }],
		"0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef": [{ name: "Transfer(address,address,uint256)" }],
	};
	const server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			requests.push(url.pathname + url.search);
			const kind = url.searchParams.has("event") ? "event" : "function";
			const hex = url.searchParams.get(kind)!;
			if (hex.startsWith("0x500")) return new Response("oops", { status: 500 });
			return Response.json({ ok: true, result: { function: {}, event: {}, [kind]: { [hex]: known[hex] ?? null } } });
		},
	});
	const url = `http://127.0.0.1:${server.port}`;
	const was = process.env.QUENCH_SIGNATURES_API;
	process.env.QUENCH_SIGNATURES_API = url;
	return {
		url,
		requests,
		stop() {
			if (was === undefined) delete process.env.QUENCH_SIGNATURES_API;
			else process.env.QUENCH_SIGNATURES_API = was;
			void server.stop(true);
		},
	};
}
