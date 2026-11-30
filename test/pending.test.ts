// Pending deployments survive quench stopping: saved to disk, finished on the next start.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { prepare } from "../src/deploy.ts";
import { pendingDir, savePending } from "../src/pending.ts";
import { startServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let alice: Address;

const rpc = (method: string, params: unknown[] = []) =>
	fetch(anvil.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
		.then((r) => r.json() as Promise<{ result: unknown }>)
		.then((j) => j.result);

function client(server: ReturnType<typeof startServer>) {
	return async <T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }> => {
		const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return { status: res.status, data: (await res.json()) as T };
	};
}

async function waitFor(api: ReturnType<typeof client>, id: string) {
	for (let i = 0; i < 100; i++) {
		const e = (await api<any[]>("/api/pending")).data.find((p) => p.id === id);
		if (e && e.status !== "pending") return e;
		await Bun.sleep(100);
	}
	throw new Error("still pending");
}

beforeAll(async () => {
	anvil = await startAnvil(["--no-mining"]); // transactions wait until we mine
	project = tempProject();
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	// treat it as a real chain: records (and pending files) go to the project's deployments/
	alice = ctx.anvil!.accounts[0]!;
	ctx.anvil = undefined;
	ctx.store = new Store(ctx.project.root, ctx.chain.chain.id);
}, 60_000);

afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

test("a pending deploy is saved to disk, then removed once recorded", async () => {
	const server = startServer(ctx, { port: 0 });
	const api = client(server);
	try {
		const prep = await api("/api/prepare", { from: alice, contract: "A", label: "Saved" });
		const hash = (await rpc("eth_sendTransaction", [{ from: alice, to: prep.data.tx.to, data: prep.data.tx.data }])) as Hex;
		await api("/api/submitted", { prepareId: prep.data.prepareId, txHash: hash, background: true });
		const file = join(pendingDir(ctx.store.dir), `${prep.data.prepareId}.json`);
		expect(existsSync(file)).toBe(true);
		await rpc("evm_mine");
		expect((await waitFor(api, prep.data.prepareId)).status).toBe("confirmed");
		expect(existsSync(file)).toBe(false);
		expect(ctx.store.get("Saved", 1)?.address).toBe(prep.data.predictedAddress);
	} finally {
		await server.stop();
	}
}, 30_000);

test("quench stopped mid-confirmation: the next start finishes recording it", async () => {
	// what a server writes when the wallet returns the hash, before it's mined…
	const { prepared } = await prepare(ctx, { contract: "A", label: "Resumed", from: alice });
	const hash = (await rpc("eth_sendTransaction", [{ from: alice, to: prepared!.tx.to, data: prepared!.tx.data }])) as Hex;
	savePending(ctx.store.dir, { prepared: prepared!, txHash: hash, verify: [], submittedAt: Date.now() });
	// …then quench is gone; the transaction lands meanwhile
	await rpc("evm_mine");
	expect(ctx.store.get("Resumed", 1)).toBeUndefined();

	const server = startServer(ctx, { port: 0 });
	const api = client(server);
	try {
		expect(server.resumed).toBe(1);
		const e = await waitFor(api, prepared!.id);
		expect(e.status).toBe("confirmed");
		expect(e.record.address).toBe(prepared!.predicted);
		expect(ctx.store.get("Resumed", 1)?.transactionHash).toBe(hash);
		expect(readdirSync(pendingDir(ctx.store.dir))).toEqual([]);
	} finally {
		await server.stop();
	}
}, 30_000);

test("already recorded before stopping: the leftover file is just cleaned up", async () => {
	const rec = ctx.store.get("Resumed", 1)!;
	const { prepared } = await prepare(ctx, { contract: "A", label: "Other", from: alice }); // any prepared shape
	savePending(ctx.store.dir, {
		prepared: { ...prepared!, label: "Resumed", version: 1, predicted: rec.address },
		txHash: rec.transactionHash!,
		verify: [],
		submittedAt: Date.now(),
	});
	const server = startServer(ctx, { port: 0 });
	const api = client(server);
	try {
		expect((await waitFor(api, prepared!.id)).status).toBe("confirmed");
		expect(readdirSync(pendingDir(ctx.store.dir))).toEqual([]);
		expect(ctx.store.versions("Resumed")).toHaveLength(1);
	} finally {
		await server.stop();
	}
}, 30_000);

test("the .pending folder isn't mistaken for a label", () => {
	expect(ctx.store.all().map((r) => r.label).sort()).toEqual(["Resumed", "Saved"]);
});
