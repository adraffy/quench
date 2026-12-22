// Deploying behind an ERC-1967 proxy: the project's own ERC1967Proxy or quench's bundled one; the
// picker's prepare (implementation, then proxy) and a plan's `proxy` option.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { decodeFunctionResult, encodeFunctionData, parseAbi } from "viem";
import type { Contract } from "../src/artifacts.ts";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { buildStatus, checkRecords } from "../src/check.ts";
import { finalize, prepare } from "../src/deploy.ts";
import { BUNDLED_PROXY_DIR, bundledProxy, bundledProxyCopy, implementationOf, proxyContract } from "../src/proxy.ts";
import { prepareUpgrade } from "../src/proxyupgrade.ts";
import type { SignRequest } from "../src/script/engine.ts";
import { batchCalls, execute, journalBatch, simulate } from "../src/script/engine.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

describe("the bundled proxy", () => {
	test("its committed artifact is what its source builds to", async () => {
		const copy = bundledProxyCopy();
		try {
			const p = Bun.spawnSync(["forge", "build", "--root", copy.dir], { stdout: "pipe", stderr: "pipe" });
			expect(p.exitCode).toBe(0);
			const fresh = JSON.parse(readFileSync(join(copy.dir, "out", "ERC1967Proxy.sol", "ERC1967Proxy.json"), "utf8"));
			const committed = JSON.parse(readFileSync(join(BUNDLED_PROXY_DIR, "out", "ERC1967Proxy.sol", "ERC1967Proxy.json"), "utf8"));
			expect(fresh.bytecode.object).toBe(committed.bytecode.object);
			expect(fresh.deployedBytecode.object).toBe(committed.deployedBytecode.object);
		} finally {
			copy.cleanup();
		}
	}, 120_000);

	test("forge can verify it from a copy of its folder (the standard JSON input it would send)", () => {
		const copy = bundledProxyCopy();
		try {
			const p = Bun.spawnSync(["forge", "verify-contract", "0x0000000000000000000000000000000000000001", bundledProxy().fqn, "--root", copy.dir, "--show-standard-json-input"], { stdout: "pipe", stderr: "pipe" });
			expect(p.exitCode).toBe(0);
			const input = JSON.parse(p.stdout.toString());
			expect(Object.keys(input.sources)).toEqual(["quench/ERC1967Proxy.sol"]);
		} finally {
			copy.cleanup();
		}
	}, 120_000);

	test("the project's own ERC1967Proxy wins over the bundled one", () => {
		const own = { ...bundledProxy(), id: "lib/oz/ERC1967Proxy.sol:ERC1967Proxy", fqn: "lib/oz/ERC1967Proxy.sol:ERC1967Proxy", bundled: undefined } as Contract;
		expect(proxyContract([bundledProxy()]).bundled).toBe(true);
		expect(proxyContract([bundledProxy(), own]).fqn).toBe(own.fqn);
	});
});

describe("behind a proxy, on anvil", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	let from: Address;
	const box = parseAbi(["function value() view returns (uint256)", "function owner() view returns (address)", "function step() view returns (uint256)"]);
	/** Send, and wait until it's mined: the next transaction's gas is estimated on what this one did. */
	const send = async (tx: { to: Address | null; data: Hex }) => {
		const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, ...(tx.to ? { to: tx.to } : {}), data: tx.data }] } as never)) as Hex;
		await ctx.chain.client.waitForTransactionReceipt({ hash });
		return hash;
	};
	const read = async (address: Address, functionName: "value" | "owner" | "step") =>
		decodeFunctionResult({ abi: box, functionName, data: (await ctx.chain.client.call({ to: address, data: encodeFunctionData({ abi: box, functionName }) })).data! });

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		// Box's first two variables swapped: it would read a Box proxy's storage wrong
		writeFileSync(
			join(project.dir, "src", "BoxBad.sol"),
			`// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract BoxBad {
    uint256 public value;
    address public owner;
    function upgradeToAndCall(address, bytes calldata) external payable {}
}
`,
		);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		from = ctx.anvil!.accounts[0]!;
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("the example plan: Box behind quench's proxy, initialized, then set through it", async () => {
		const p = await simulate(ctx, join(project.dir, "deploy", "proxy.ts"), { from });
		expect(p.error).toBeUndefined();
		expect(p.units.map((u) => `${u.key}:${u.status}`)).toEqual(["box:deployed", "set:done", "value:done"]);
		expect(p.units[0]).toMatchObject({ label: "Box", implementation: { label: "BoxImpl", version: 1, status: "deployed" } });
		expect(p.units[0]!.steps.map((s) => s.label)).toEqual(["BoxImpl", "Box"]);
		expect(p.units[2]!.value).toBe("43");
	}, 60_000);

	test("the picker's two steps: the implementation, then the proxy calling initialize", async () => {
		const impl = await prepare(ctx, { contract: "Box", label: "BoxImpl", from });
		expect(impl.result.errors).toEqual([]);
		const implRecord = await finalize(ctx, impl.prepared!, await send(impl.prepared!.tx));

		// no code at the implementation, or an initializer it doesn't have
		expect((await prepare(ctx, { contract: "Box", proxy: { implementation: from }, from })).result.errors[0]).toEqual({ path: "proxy.implementation", message: `no code at ${from}: deploy Box first` });
		expect((await prepare(ctx, { contract: "Box", proxy: { implementation: implRecord.address, initializer: "setup" }, from })).result.errors[0]).toEqual({ path: "proxy.initializer", message: "Box has no function setup" });
		expect((await prepare(ctx, { contract: "Box", proxy: { implementation: implRecord.address, args: [from, "x"] }, from })).result.errors[0]?.path).toBe("init.value_");

		const p = await prepare(ctx, { contract: "Box", proxy: { implementation: implRecord.address, args: [from, "42"] }, from });
		expect(p.result.errors).toEqual([]);
		expect(p.result).toMatchObject({ label: "Box", version: 1, proxy: { kind: "erc1967", implementation: implRecord.address, implementationLabel: "BoxImpl", implementationVersion: 1, initializer: "initialize(address,uint256)", contract: bundledProxy().fqn } });
		const r = await finalize(ctx, p.prepared!, await send(p.prepared!.tx));
		expect(r.artifact).toBe(bundledProxy().fqn);
		expect(r.abi.some((x) => x.type === "function" && x.name === "set")).toBe(true); // the implementation's ABI
		expect(r.proxy?.implementation).toBe(implRecord.address);
		// the implementation's storage layout, to check upgrades against
		expect(r.proxy?.layout?.storage.map((v) => v.label)).toEqual(["owner", "value", "initialized"]);
		expect(await read(r.address, "value")).toBe(42n);
		expect(await read(r.address, "owner")).toBe(from);
		expect(await implementationOf(ctx.chain.client, r.address)).toBe(implRecord.address);
		expect(buildStatus(r, ctx.contracts)).toBe("same");
	}, 60_000);

	test("a plan, live: an existing implementation (with this code) is reused, the proxy deployed; a rerun reuses both", async () => {
		const file = join(project.dir, "deploy", "planbox.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("box", "Box", [], ({ wallet }) => ({ as: "PlanBox", proxy: { args: [wallet, 7], implementation: { as: "BoxImpl" } } }))
	.call("set", ({ box }) => box.set(43));
`);
		const expected = await simulate(ctx, file, { from });
		expect(expected.error).toBeUndefined();
		const [unit] = expected.units;
		expect(unit).toMatchObject({ status: "deployed", label: "PlanBox", version: 1, implementation: { label: "BoxImpl", version: 1, status: "reused" }, proxy: { initializer: "initialize(address,uint256)" } });
		expect(unit!.steps).toHaveLength(1); // only the proxy is sent

		const submit = async (req: SignRequest) => send({ to: req.tx.to, data: req.tx.data });
		const run = execute(ctx, file, { expected, submit });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		const proxy = ctx.store.get("PlanBox", 1)!;
		expect(proxy.proxy).toMatchObject({ implementationLabel: "BoxImpl", implementationVersion: 1 });
		expect(await read(proxy.address, "value")).toBe(43n);

		const again = await simulate(ctx, file, { from });
		expect(again.units[0]).toMatchObject({ status: "reused", implementation: { status: "reused" } });
	}, 60_000);

	test("the picker's upgrade: Box v1 to BoxV2 (as BoxImpl v2), calling migrate; the record follows", async () => {
		const impl = await prepare(ctx, { contract: "BoxV2", label: "BoxImpl", version: 2, from });
		expect(impl.result.errors).toEqual([]);
		const v2 = await finalize(ctx, impl.prepared!, await send(impl.prepared!.tx));
		const v1 = ctx.store.get("BoxImpl", 1)!;
		const upgrade = (u: Partial<NonNullable<Parameters<typeof prepareUpgrade>[1]["upgrade"]>>, sender = from) =>
			prepareUpgrade(ctx, { contract: "BoxV2", from: sender, upgrade: { label: "Box", implementation: v2.address, ...u } });

		// not a proxy, nothing recorded, no code, no such function, not the owner
		expect((await upgrade({ label: "BoxImpl" })).result.errors[0]).toEqual({ path: "upgrade.label", message: "BoxImpl v2 isn't a proxy quench deployed" });
		expect((await upgrade({ label: "Nope" })).result.errors[0]?.message).toBe("nothing recorded as Nope on Anvil");
		expect((await upgrade({ implementation: from })).result.errors[0]).toEqual({ path: "upgrade.implementation", message: `no code at ${from}: deploy BoxV2 first` });
		expect((await upgrade({ call: "setup" })).result.errors[0]).toEqual({ path: "upgrade.call", message: "BoxV2 has no function setup" });
		expect((await upgrade({ call: "migrate", args: ["x"] })).result.errors[0]?.path).toBe("init.step_");
		expect((await upgrade({ call: "migrate", args: ["5"] }, ctx.anvil!.accounts[1]!)).result.errors[0]?.message).toContain("NotOwner");

		const p = await upgrade({ call: "migrate", args: ["5"] });
		expect(p.result.errors).toEqual([]);
		expect(p.result).toMatchObject({ label: "Box", version: 1, upgrade: { from: v1.address, to: v2.address, implementationLabel: "BoxImpl", implementationVersion: 2, call: "migrate(uint256)" } });
		const proxy = ctx.store.get("Box", 1)!;
		const r = await finalize(ctx, p.prepared!, await send(p.prepared!.tx));
		expect(r.address).toBe(proxy.address);
		expect(r.proxy).toMatchObject({ implementation: v2.address, implementationLabel: "BoxImpl", implementationVersion: 2, initializer: "initialize(address,uint256)" });
		expect(r.upgrades).toHaveLength(1);
		// BoxV2 adds a variable after Box's: the layout check passes, and the record has the new layout
		expect(p.result.warnings.filter((w) => /storage layout/i.test(w))).toEqual([]);
		expect(r.proxy?.layout?.storage.map((v) => v.label)).toEqual(["owner", "value", "initialized", "step"]);
		expect(r.upgrades![0]).toMatchObject({ from: v1.address, to: v2.address, call: "migrate(uint256)", transactionHash: expect.stringMatching(/^0x/) });
		expect(r.abi.some((x) => x.type === "function" && x.name === "increment")).toBe(true);
		expect(await implementationOf(ctx.chain.client, proxy.address)).toBe(v2.address);
		expect(await read(proxy.address, "step")).toBe(5n);
		expect(await read(proxy.address, "value")).toBe(42n);

		// again: it already points there
		expect((await upgrade({})).result.errors[0]?.message).toBe(`Box v1 already points at ${v2.address}`);

		// upgraded some other way: check flags it, and the next upgrade warns
		const fn = parseAbi(["function upgradeToAndCall(address, bytes)"]);
		await send({ to: proxy.address, data: encodeFunctionData({ abi: fn, functionName: "upgradeToAndCall", args: [v1.address, "0x"] }) });
		const [checked] = await checkRecords(ctx.chain.client, [ctx.store.get("Box", 1)!]);
		expect(checked).toMatchObject({ code: "ok", implementation: v1.address });
		expect((await upgrade({})).result.warnings[0]).toContain("it was upgraded some other way");
		await send({ to: proxy.address, data: encodeFunctionData({ abi: fn, functionName: "upgradeToAndCall", args: [v2.address, "0x"] }) });
		expect((await checkRecords(ctx.chain.client, [ctx.store.get("Box", 1)!]))[0]!.implementation).toBeUndefined();
	}, 60_000);

	test("a plan's upgrade, live: the implementation is reused (same code as BoxImpl v2), the upgrade sent; a rerun sends nothing", async () => {
		const file = join(project.dir, "deploy", "planupgrade.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.upgrade("box", "PlanBox", "BoxV2", { call: "migrate", args: [3], implementation: { as: "BoxImpl" } })
	.call("increment", ({ box }) => box.increment());
`);
		const expected = await simulate(ctx, file, { from });
		expect(expected.error).toBeUndefined();
		const [unit] = expected.units;
		expect(unit).toMatchObject({ status: "done", label: "PlanBox", version: 1, contract: "BoxV2", implementation: { label: "BoxImpl", version: 2, status: "reused" }, upgrade: { call: "migrate(uint256)" } });
		expect(unit!.steps.map((s) => s.fn)).toEqual(["upgradeToAndCall(address,bytes)"]);
		expect(ctx.store.get("PlanBox", 1)!.proxy?.implementationVersion).toBe(1); // the simulation didn't touch the real record

		const submit = async (req: SignRequest) => send({ to: req.tx.to, data: req.tx.data });
		const run = execute(ctx, file, { expected, submit });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		const proxy = ctx.store.get("PlanBox", 1)!;
		expect(proxy.proxy).toMatchObject({ implementationLabel: "BoxImpl", implementationVersion: 2 });
		expect(proxy.upgrades).toHaveLength(1);
		expect(await read(proxy.address, "value")).toBe(46n); // 43, then increment by 3

		const again = await simulate(ctx, file, { from });
		expect(again.error).toBeUndefined();
		expect(again.units[0]).toMatchObject({ status: "reused", implementation: { status: "reused" } });
		expect(again.units[0]!.steps).toEqual([]);
	}, 60_000);

	test("a plan's upgrade of something that isn't a proxy, or with args and no call", async () => {
		const file = join(project.dir, "deploy", "badupgrade.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan().upgrade("box", "BoxImpl", "BoxV2");
`);
		expect((await simulate(ctx, file, { from })).error?.message).toBe("BoxImpl v2 isn't a proxy quench deployed (deploy one with { proxy: true })");
		writeFileSync(file, `import { plan } from "quench";
export default plan().upgrade("box", "PlanBox", "BoxV2", { args: [1] });
`);
		expect((await simulate(ctx, file, { from })).error?.message).toBe("PlanBox: args without a function to call; name it: { call: \"…\", args }");
	}, 60_000);

	test("a batch: a proxy deployed and upgraded, then replayed by the live run (each step journaled with its own record)", async () => {
		const file = join(project.dir, "deploy", "batchbox.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("box", "Box", [], ({ wallet }) => ({ as: "BatchBox", proxy: { args: [wallet, 1] } }))
	.upgrade("box2", "BatchBox", "BoxV2", { call: "migrate", args: [2] })
	.call("increment", ({ box2 }) => box2.increment());
`);
		const expected = await simulate(ctx, file, { from });
		expect(expected.error).toBeUndefined();
		const calls = batchCalls(expected);
		if (typeof calls === "string") throw new Error(calls);
		expect(calls.map((c) => `${c.unit}#${c.index}:${c.step.label}`)).toEqual(["box#0:BatchBoxImpl", "box#1:BatchBox", "box2#0:BatchBoxImpl", "box2#1:BatchBox", "increment#0:BatchBox"]);
		const hashes: Hex[] = [];
		for (const c of calls) hashes.push(await send(c.tx));
		expect(journalBatch(ctx, file, expected, "bb", calls, hashes)).toBe(5);

		const asked: SignRequest[] = [];
		const run = execute(ctx, file, { expected, submit: async (req) => (asked.push(req), send(req.tx)), batch: "bb" });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		expect(asked).toEqual([]);
		expect(run.plan.units.map((u) => `${u.key}:${u.status}:${u.steps.map((s) => (s.batched ? "b" : "-")).join("")}`)).toEqual(["box:deployed:bb", "box2:done:bb", "increment:done:b"]);
		const proxy = ctx.store.get("BatchBox", 1)!;
		expect(proxy.transactionHash).toBe(hashes[1]);
		expect(ctx.store.get("BatchBoxImpl", 1)?.transactionHash).toBe(hashes[0]);
		expect(proxy.proxy).toMatchObject({ implementationLabel: "BatchBoxImpl", implementationVersion: 2 });
		expect(proxy.upgrades?.[0]?.transactionHash).toBe(hashes[3]);
		expect(await read(proxy.address, "value")).toBe(3n);
	}, 60_000);

	test("an implementation that would read the proxy's storage wrong isn't upgraded to, unless the check is skipped", async () => {
		const impl = await prepare(ctx, { contract: "BoxBad", label: "BadImpl", from });
		expect(impl.result.errors).toEqual([]);
		const bad = await finalize(ctx, impl.prepared!, await send(impl.prepared!.tx));
		const upgrade = (opts: { unsafeSkipStorageCheck?: boolean } = {}) =>
			prepareUpgrade(ctx, { contract: "BoxBad", from, upgrade: { label: "Box", implementation: bad.address, ...opts } });
		const layoutError = (r: Awaited<ReturnType<typeof upgrade>>) => r.result.errors.find((e) => e.path === "layout")?.message;
		// Box is on BoxV2 by now, which added `step`
		const expected = "BoxBad would read Box's storage wrong: owner moved from slot 0 to slot 1; value moved from slot 1 to slot 0; initialized (bool, slot 2) was removed; step (uint256, slot 3) was removed";

		expect(layoutError(await upgrade())).toBe(expected);
		const skipped = await upgrade({ unsafeSkipStorageCheck: true });
		expect(layoutError(skipped)).toBeUndefined();
		expect(skipped.result.warnings).toContain(`Storage layout check skipped: ${expected}`);

		// a record from before quench kept layouts: its implementation's, from the build
		const box = ctx.store.get("Box", 1)!;
		const { layout: _, ...noLayout } = box.proxy!;
		ctx.store.update("Box", 1, { proxy: noLayout });
		expect(layoutError(await upgrade())).toBe(expected);

		// in a plan, the error says how to go ahead anyway
		const file = join(project.dir, "deploy", "badupgrade2.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan().upgrade("box", "Box", "BoxBad", { implementation: { as: "BadImpl" } });
`);
		expect((await simulate(ctx, file, { from })).error?.message).toBe(`Box v1: ${expected} (to upgrade anyway: { unsafeSkipStorageCheck: true })`);
	}, 120_000);
});
