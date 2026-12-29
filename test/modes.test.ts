import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { createContext, startApp } from "../src/app.ts";
import { startServer } from "../src/server.ts";
import { solarProblem } from "../src/solar.ts";
import { Store } from "../src/store.ts";
import { verifyArgs } from "../src/verify.ts";
import { startAnvil, startKeyApi, tempProject } from "./helpers.ts";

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

	test("Solar builds: Sourcify takes them since 0.3.0, the explorers don't", async () => {
		const rec = JSON.parse(readFileSync(join(ctx.store.dir, "Reverter", "v1.json"), "utf8"));
		const record = (label: string, version: string) => {
			mkdirSync(join(ctx.store.dir, label), { recursive: true });
			writeFileSync(join(ctx.store.dir, label, "v1.json"), JSON.stringify({ ...rec, label, verified: {}, compiler: { ...rec.compiler, version } }));
		};
		record("SolarThing", "0.8.39+commit.a849fe3d.solar.0.3.1");
		record("OldSolar", "0.8.36+commit.d83529b.solar.0.2.0");
		ctx.store.reload();
		const verify = (label: string, verifier: string) => api("/api/verify", { label, version: 1, verifier });

		expect((await verify("SolarThing", "sourcify")).data.status).toBe("running");
		for (let i = 0; i < 50 && !ctx.store.get("SolarThing", 1)!.verified.sourcify; i++) await Bun.sleep(100);
		expect(ctx.store.get("SolarThing", 1)!.verified.sourcify).toBe(true);
		expect(readFileSync(log, "utf8")).toContain("--compiler-version v0.8.39+commit.a849fe3d.solar.0.3.1");

		for (const v of ["etherscan", "blockscout"]) {
			const { status, data } = await verify("SolarThing", v);
			expect(status).toBe(400);
			expect(data.error).toContain("SolarThing v1 was built with Solar, which only Sourcify can verify for now");
			expect(data.error).toContain("[profile.quench]");
		}
		expect((await verify("OldSolar", "sourcify")).data.error).toContain("built with Solar 0.2.0, and Sourcify needs 0.3.0 or later");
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

	test("solarProblem: by verifier, and by Solar's own version", () => {
		const ok = (v: string) => solarProblem("sourcify", v) === undefined;
		expect(["0.8.39+commit.a849fe3d.solar.0.3.1", "0.8.38+commit.a2b44354.solar.0.3.0-dev", "0.9.0+commit.00000000.solar.1.0.0"].every(ok)).toBe(true);
		expect(["0.8.30+commit.abc.solar.0.1.8", "0.8.36+commit.d83529b.solar.0.2.0"].some(ok)).toBe(false);
		expect(solarProblem("etherscan", "0.8.39+commit.ce47f2c8")).toBeUndefined();
	});

	test("verifyArgs points Blockscout at the chain's explorer API", () => {
		const r = { address: "0x0000000000000000000000000000000000000001", artifact: "src/X.sol:X", argsEncoded: "0x", compiler: { version: "0.8.30", optimizer: { enabled: false, runs: 200 }, viaIR: false } } as never;
		const args = verifyArgs("/p", 8453, r, "blockscout", { verifierUrl: "https://base.blockscout.com/api/" }).join(" ");
		expect(args).toContain("--verifier blockscout");
		expect(args).toContain("--verifier-url https://base.blockscout.com/api/");
		expect(verifyArgs("/p", 1, r, "sourcify", { verifierUrl: "https://x/" })).not.toContain("--verifier-url");
	});
});


describe("settings, prices, downloads", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let server: ReturnType<typeof startServer>;
	let ctx: Awaited<ReturnType<typeof createContext>>;
	let api: ReturnType<typeof client>;
	let savedKey: string | undefined;
	let keys: ReturnType<typeof startKeyApi>;

	beforeAll(async () => {
		keys = startKeyApi();
		savedKey = process.env.ETHERSCAN_API_KEY;
		delete process.env.ETHERSCAN_API_KEY;
		delete process.env.BLOCKSCOUT_API_KEY;
		anvil = await startAnvil();
		project = tempProject();
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		ctx.anvil = undefined; // treat as a real chain so verification settings apply
		server = startServer(ctx, { port: 0 });
		api = client(`http://127.0.0.1:${server.port}`, server.token);
	}, 60_000);

	afterAll(async () => {
		if (savedKey !== undefined) process.env.ETHERSCAN_API_KEY = savedKey;
		else delete process.env.ETHERSCAN_API_KEY;
		keys?.stop();
		await server?.stop();
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("saving an Etherscan key writes the global .env (0600) and enables Etherscan", async () => {
		expect((await api("/api/session")).data.verifiers.etherscan).toMatch(/no Etherscan API key/);
		const { status, data } = await api("/api/settings", { etherscanKey: "ABCDEFGHIJ1234567890" });
		expect(status).toBe(200);
		expect(data.etherscan.set).toBe(true);
		expect(data.etherscan.masked).toBe("ABCD…7890");
		expect(data.checks.etherscan.status).toBe("ok");
		expect((await api("/api/settings/check", { key: "etherscan" })).data.message).toContain("99,978 of 100,000");
		expect(JSON.stringify(data)).not.toContain("ABCDEFGHIJ1234567890");
		const file = data.globalEnvFile as string;
		expect(readFileSync(file, "utf8")).toContain("ETHERSCAN_API_KEY=ABCDEFGHIJ1234567890");
		expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
		expect((await api("/api/session")).data.verifiers.etherscan).toBeNull();
	});

	test("clearing the key removes it", async () => {
		const { data } = await api("/api/settings", { etherscanKey: null });
		expect(data.etherscan.set).toBe(false);
		expect(readFileSync(data.globalEnvFile, "utf8")).not.toContain("ETHERSCAN_API_KEY");
	});

	test("a Blockscout key is saved the same way, next to Etherscan's", async () => {
		expect((await api("/api/settings", { blockscoutKey: "proapi_abcdefghijkl" })).data.blockscout).toMatchObject({ set: true, masked: "proa…ijkl" });
		const { data } = await api("/api/settings", { blockscoutKey: null });
		expect(data.blockscout.set).toBe(false);
		expect(readFileSync(data.globalEnvFile, "utf8")).not.toContain("BLOCKSCOUT_API_KEY");
	});

	test("a key the service doesn't know isn't saved, nor the good one with it", async () => {
		const { status, data } = await api("/api/settings", { etherscanKey: "ABCDEFGHIJ1234567890", blockscoutKey: "proapi_nobodyknows" });
		expect(status).toBe(400);
		expect(data.error).toBe("Blockscout doesn't recognize this key. Nothing was saved.");
		expect((await api("/api/settings")).data.etherscan.set).toBe(false);
		expect((await api("/api/settings/check", { key: "blockscout" })).status).toBe(400); // none set
	});

	test("rejects junk keys, saving neither when one is bad", async () => {
		expect((await api("/api/settings", { etherscanKey: "not a key!" })).status).toBe(400);
		expect((await api("/api/settings", { etherscanKey: "ABCDEFGHIJ1234567890", blockscoutKey: "not_theirs_123456" })).status).toBe(400);
		expect((await api("/api/settings")).data.etherscan.set).toBe(false);
	});

	test("price display can be turned off", async () => {
		const { data } = await api("/api/settings", { showPrices: false });
		expect(data.showPrices).toBe(false);
		expect((await api("/api/price")).data).toEqual({ disabled: true });
	});

	test("the block explorer links use: Etherscan (the chain's main one), or Blockscout", async () => {
		const chain = ctx.chain.chain;
		ctx.chain.chain = { ...chain, blockExplorers: { default: { name: "Scan", url: "https://scan.example" } } };
		process.env.QUENCH_BLOCKSCOUT_31337 = "https://scout.example";
		const other = startServer(ctx, { port: 0 });
		const ask = client(`http://127.0.0.1:${other.port}`, other.token);
		try {
			const { data } = await ask("/api/settings");
			expect(data.explorer).toBe("etherscan");
			expect(data.explorers).toEqual({ etherscan: "https://scan.example", blockscout: "https://scout.example/" });
			expect((await ask("/api/session")).data.chain.explorer).toBe("https://scan.example");
			expect((await ask("/api/settings", { explorer: "blockscout" })).data.explorer).toBe("blockscout");
			expect((await ask("/api/session")).data.chain.explorer).toBe("https://scout.example");
			expect((await ask("/api/settings", { explorer: "elsewhere" })).data.explorer).toBe("blockscout"); // not a choice: unchanged
			await ask("/api/settings", { explorer: "etherscan" });
		} finally {
			ctx.chain.chain = chain;
			delete process.env.QUENCH_BLOCKSCOUT_31337;
			await other.stop();
		}
	});

	test("downloads: forge artifact and standard JSON input", async () => {
		const id = "src/Fixtures.sol:A";
		const art = await fetch(`http://127.0.0.1:${server.port}/api/artifact?contract=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${server.token}` } });
		expect(art.headers.get("content-disposition")).toContain('filename="A.json"');
		expect(((await art.json()) as { abi: unknown[] }).abi.length).toBeGreaterThan(0);
		const std = await fetch(`http://127.0.0.1:${server.port}/api/standard-json?contract=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${server.token}` } });
		expect(std.status).toBe(200);
		const input = (await std.json()) as { language: string; sources: Record<string, unknown> };
		expect(input.language).toBe("Solidity");
		expect(Object.keys(input.sources)).toContain("src/Fixtures.sol");
	}, 30_000);

	test("prepare returns init code and encoded args", async () => {
		const { data } = await api("/api/prepare", { contract: "Reverter", args: ["7"], from: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" });
		expect(data.argsEncoded).toBe("0x" + (7).toString(16).padStart(64, "0"));
		expect(data.tx.data.endsWith(data.initcode.slice(2))).toBe(true);
	});
});
