import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { createContext, startApp } from "../src/app.ts";
import { startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { verifyArgs } from "../src/verify.ts";
import { startAnvil, tempProject } from "./helpers.ts";

function client(base: string, token: string) {
	return async <T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }> => {
		const res = await fetch(base + path, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, data: (await res.json()) as T };
	};
}

describe("--anvil", () => {
	let project: ReturnType<typeof tempProject>;
	let app: Awaited<ReturnType<typeof startApp>>;
	let api: ReturnType<typeof client>;

	beforeAll(async () => {
		project = tempProject();
		app = await startApp({ cwd: project.dir, anvil: true, port: 0, quiet: true });
		api = client(`http://127.0.0.1:${app.server.port}`, app.server.token);
	}, 60_000);

	afterAll(async () => {
		await app?.server.stop();
		app?.ctx.cleanup();
		project?.cleanup();
	});

	test("starts a fresh anvil with test accounts", async () => {
		const { data } = await api("/api/session");
		expect(data.anvil.spawned).toBe(true);
		expect(data.anvil.fork).toBeNull();
		expect(data.anvil.accounts.length).toBeGreaterThan(0);
		expect(data.chain.name).toBe("Anvil");
	});

	test("deploys with the built-in wallet; record is ephemeral", async () => {
		const { data: session } = await api("/api/session");
		const from: Address = session.anvil.accounts[1];
		const prep = await api("/api/prepare", { contract: "Reverter", args: ["0"], from });
		expect(prep.data.ok).toBe(true);
		const sent = await api<{ result: Hex }>("/api/dev/rpc", {
			method: "eth_sendTransaction",
			params: [{ from, to: prep.data.tx.to, data: prep.data.tx.data }],
		});
		expect(sent.data.result).toMatch(/^0x[0-9a-f]{64}$/);
		const done = await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: sent.data.result });
		expect(done.status).toBe(200);
		expect(done.data.record.ephemeral).toBe(true);
		expect(done.data.record.deployer).toBe(from);
		expect(existsSync(join(project.dir, "deployments"))).toBe(false);
	});

	test("dev rpc only signs for anvil accounts and allows few methods", async () => {
		const bad = await api("/api/dev/rpc", { method: "eth_sendTransaction", params: [{ from: "0x0000000000000000000000000000000000000001", data: "0x" }] });
		expect(bad.status).toBe(400);
		expect((await api("/api/dev/rpc", { method: "anvil_setBalance", params: [] })).status).toBe(400);
	});

	test("verification is unavailable", async () => {
		const { status } = await api("/api/verify", { label: "Reverter", version: 1, verifier: "sourcify" });
		expect(status).toBe(400);
	});

	test("cleanup stops anvil", async () => {
		const url = app.ctx.anvil!.url;
		const ctx = await createContext({ cwd: project.dir, anvil: true, build: false });
		const otherUrl = ctx.anvil!.url;
		expect(otherUrl).not.toBe(url);
		ctx.cleanup();
		await Bun.sleep(200);
		const alive = await fetch(otherUrl, { method: "POST", body: "{}" }).then(() => true, () => false);
		expect(alive).toBe(false);
	}, 30_000);
});

describe("--anvil fork", () => {
	let upstream: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let app: Awaited<ReturnType<typeof startApp>>;
	let api: ReturnType<typeof client>;

	beforeAll(async () => {
		upstream = await startAnvil();
		project = tempProject();
		// a "real" record on the upstream chain
		const dir = join(project.dir, "deployments", "31337", "Real");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "v1.json"), JSON.stringify({
			address: "0x0000000000000000000000000000000000000abc", abi: [], args: [], block: 0, txIndex: 0,
			timestamp: new Date(0).toISOString(), artifact: "src/Fixtures.sol:A", verified: {},
		}));
		app = await startApp({ cwd: project.dir, anvil: true, rpc: upstream.url, port: 0, quiet: true });
		api = client(`http://127.0.0.1:${app.server.port}`, app.server.token);
	}, 60_000);

	afterAll(async () => {
		await app?.server.stop();
		app?.ctx.cleanup();
		upstream?.stop();
		project?.cleanup();
	});

	test("reports the fork and shows real records read-only", async () => {
		const { data } = await api("/api/session");
		expect(data.anvil.fork).not.toBeNull();
		expect(data.anvil.forkBlock).not.toBeNull();
		expect(data.chain.name).toEndWith(" fork");
		const { data: deps } = await api<any[]>("/api/deployments");
		expect(deps.find((d) => d.label === "Real")?.readonly).toBe(true);
		const v = await api("/api/prepare", { contract: "A", label: "Real", version: 1, from: data.anvil.accounts[0] });
		expect(v.data.errors[0].message).toMatch(/already deployed/);
	});
});

describe("verification", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let server: ReturnType<typeof startServer>;
	let ctx: Awaited<ReturnType<typeof createContext>>;
	let api: ReturnType<typeof client>;
	const fake = mkdtempSync(join(tmpdir(), "quench-fakeforge-"));
	const log = join(fake, "args.txt");

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject();
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		// pretend this is a real chain so verification is allowed
		ctx.anvil = undefined;
		ctx.store = new Store(ctx.project.root, ctx.chain.chain.id);
		server = startServer(ctx, { port: 0 });
		api = client(`http://127.0.0.1:${server.port}`, server.token);
		const script = join(fake, "forge");
		writeFileSync(script, `#!/bin/sh\necho "$@" > "${log}"\necho "Contract successfully verified"\n`);
		chmodSync(script, 0o755);
		process.env.QUENCH_FORGE = script;
	}, 60_000);

	afterAll(async () => {
		delete process.env.QUENCH_FORGE;
		await server?.stop();
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("runs forge verify-contract with recorded settings and marks the record", async () => {
		const accounts = (await ctx.chain.client.request({ method: "eth_accounts" } as never)) as Address[];
		const from = accounts[0]!;
		const prep = await api("/api/prepare", { contract: "Reverter", args: ["0"], from });
		const res = await fetch(anvil.url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendTransaction", params: [{ from, to: prep.data.tx.to, data: prep.data.tx.data }] }),
		});
		const hash = ((await res.json()) as { result: Hex }).result;
		expect((await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash })).status).toBe(200);

		const started = await api("/api/verify", { label: "Reverter", version: 1, verifier: "sourcify" });
		expect(started.data.status).toBe("running");
		let jobs: any[] = [];
		for (let i = 0; i < 50; i++) {
			jobs = (await api<any[]>("/api/verify")).data;
			if (jobs[0]?.status !== "running") break;
			await Bun.sleep(100);
		}
		expect(jobs[0].status).toBe("verified");
		const args = readFileSync(log, "utf8");
		expect(args).toContain("verify-contract");
		expect(args).toContain("src/Fixtures.sol:Reverter");
		expect(args).toContain("--verifier sourcify");
		expect(args).toContain("--constructor-args 0x" + "0".repeat(64));
		expect(args).toContain("--num-of-optimizations 200");
		const saved = JSON.parse(readFileSync(join(ctx.store.dir, "Reverter", "v1.json"), "utf8"));
		expect(saved.verified.sourcify).toBe(true);
	}, 30_000);

	test("etherscan needs a key", async () => {
		const saved = process.env.ETHERSCAN_API_KEY;
		delete process.env.ETHERSCAN_API_KEY;
		const { status, data } = await api("/api/verify", { label: "Reverter", version: 1, verifier: "etherscan" });
		if (saved !== undefined) process.env.ETHERSCAN_API_KEY = saved;
		expect(status).toBe(400);
		expect(data.error).toMatch(/API key/);
	});

	test("verifyArgs adds via-ir and evm version when recorded", () => {
		const args = verifyArgs("/p", 1, {
			address: "0x0000000000000000000000000000000000000001",
			artifact: "src/X.sol:X",
			argsEncoded: "0x",
			compiler: { version: "0.8.30+commit.abc", optimizer: { enabled: false, runs: 200 }, evmVersion: "cancun", viaIR: true },
		} as never, "etherscan");
		expect(args).toContain("--via-ir");
		expect(args.join(" ")).toContain("--evm-version cancun");
		expect(args.join(" ")).toContain("--compiler-version v0.8.30+commit.abc");
		expect(args).not.toContain("--constructor-args");
		expect(args).not.toContain("--num-of-optimizations");
	});
});

