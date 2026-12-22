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
import { abiBehind, BUNDLED_PROXY_DIR, bundledProxies, bundledProxy, bundledProxyCopy, implementationOf, proxyContract } from "../src/proxy.ts";
import { prepareUpgrade } from "../src/proxyupgrade.ts";
import type { SignRequest } from "../src/script/engine.ts";
import { batchCalls, execute, journalBatch, simulate } from "../src/script/engine.ts";
import { formatPlan } from "../src/script/plan.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

describe("the bundled proxies", () => {
	test("the committed artifacts are what the sources build to", async () => {
		const copy = bundledProxyCopy();
		try {
			const p = Bun.spawnSync(["forge", "build", "--root", copy.dir], { stdout: "pipe", stderr: "pipe" });
			expect(p.exitCode).toBe(0);
			for (const name of ["ERC1967Proxy", "OwnableProxy"]) {
				const artifact = (dir: string) => JSON.parse(readFileSync(join(dir, "out", `${name}.sol`, `${name}.json`), "utf8"));
				expect(artifact(copy.dir).bytecode.object).toBe(artifact(BUNDLED_PROXY_DIR).bytecode.object);
				expect(artifact(copy.dir).deployedBytecode.object).toBe(artifact(BUNDLED_PROXY_DIR).deployedBytecode.object);
			}
		} finally {
			copy.cleanup();
		}
	}, 120_000);

	test("forge can verify them from a copy of their folder (the standard JSON input it would send)", () => {
		const copy = bundledProxyCopy();
		try {
			for (const c of bundledProxies()) {
				const p = Bun.spawnSync(["forge", "verify-contract", "0x0000000000000000000000000000000000000001", c.fqn, "--root", copy.dir, "--show-standard-json-input"], { stdout: "pipe", stderr: "pipe" });
				expect(p.exitCode).toBe(0);
				expect(Object.keys(JSON.parse(p.stdout.toString()).sources)).toEqual([c.path]);
			}
		} finally {
			copy.cleanup();
		}
	}, 120_000);

	test("the project's own ERC1967Proxy wins over the bundled one", () => {
		const own = { ...bundledProxy(), id: "lib/oz/ERC1967Proxy.sol:ERC1967Proxy", fqn: "lib/oz/ERC1967Proxy.sol:ERC1967Proxy", bundled: undefined } as Contract;
		expect(proxyContract([bundledProxy()]).bundled).toBe(true);
		expect(proxyContract([bundledProxy(), own]).fqn).toBe(own.fqn);
		expect(proxyContract([bundledProxy(), own], "ownable").name).toBe("OwnableProxy");
	});

	test("the ABI behind an ownable proxy: its own functions in place of the implementation's", () => {
		const impl = parseAbi(["function owner() view returns (address)", "function transferOwnership(address to)", "function set(uint256 v)", "event OwnershipTransferred(address indexed previousOwner, address indexed newOwner)"]);
		expect(abiBehind("erc1967", impl)).toBe(impl);
		const names = abiBehind("ownable", impl).map((x) => ("name" in x ? x.name : x.type));
		expect(names).toEqual(["set", "OwnershipTransferred", "owner", "transferOwnership", "upgradeToAndCall", "Upgraded", "NoOwner", "NotAContract", "NotProxyOwner"]);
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

describe("behind an ownable proxy, on anvil", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	let from: Address;
	let other: Address;
	const abi = parseAbi(["function owner() view returns (address)", "function transferOwnership(address)", "function note() view returns (uint256)", "function step() view returns (uint256)", "function write(uint256)"]);
	const send = async (tx: { to: Address | null; data: Hex }, sender = from) => {
		const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: sender, ...(tx.to ? { to: tx.to } : {}), data: tx.data }] } as never)) as Hex;
		await ctx.chain.client.waitForTransactionReceipt({ hash });
		return hash;
	};
	const read = (address: Address, functionName: "owner" | "note" | "step") => ctx.chain.client.readContract({ address, abi, functionName });
	const deployImpl = async (contract: string, label: string) => {
		const p = await prepare(ctx, { contract, label, from });
		expect(p.result.errors).toEqual([]);
		return finalize(ctx, p.prepared!, await send(p.prepared!.tx));
	};

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		writeFileSync(join(project.dir, "src", "Note.sol"), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Note {
    uint256 public note;
    error Once();
    function initialize(uint256 n) external { if (note != 0) revert Once(); note = n; }
    function write(uint256 n) external { note = n; }
}
contract NoteV2 is Note {
    uint256 public step;
    function migrate(uint256 s) external { step = s; }
}
contract NoteBad {
    uint256 public step;
    uint256 public note;
}
contract OwnedNote is Note {
    address public owner;
    function transferOwnership(address o) external { owner = o; }
}
`);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		[from, other] = ctx.anvil!.accounts as [Address, Address];
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("the picker: deployed with an owner, upgraded by the owner only, with no upgrade code in the contract", async () => {
		const v1 = await deployImpl("Note", "NoteImpl");
		const proxy = (owner: string, args: unknown[] = ["7"]) => prepare(ctx, { contract: "Note", proxy: { implementation: v1.address, owner, args }, from });
		expect((await proxy("")).result.errors[0]?.path).toBe("proxy.owner");
		expect((await proxy("0x0000000000000000000000000000000000000000")).result.errors[0]).toEqual({ path: "proxy.owner", message: "the zero address can't upgrade the proxy: give it an owner" });

		const p = await proxy(other);
		expect(p.result.errors).toEqual([]);
		expect(p.result.warnings).toEqual([]);
		expect(p.result.proxy).toMatchObject({ kind: "ownable", owner: other, implementation: v1.address, initializer: "initialize(uint256)", contract: bundledProxy("ownable").fqn });
		const r = await finalize(ctx, p.prepared!, await send(p.prepared!.tx));
		expect(r.artifact).toBe(bundledProxy("ownable").fqn);
		expect(r.proxy).toMatchObject({ kind: "ownable", owner: other });
		const names = r.abi.flatMap((x) => (x.type === "function" ? [x.name] : []));
		expect(names).toEqual(expect.arrayContaining(["note", "write", "owner", "transferOwnership", "upgradeToAndCall"]));
		expect(await read(r.address, "owner")).toBe(other);
		expect(await read(r.address, "note")).toBe(7n);
		expect(await implementationOf(ctx.chain.client, r.address)).toBe(v1.address);
		expect(buildStatus(r, ctx.contracts)).toBe("same");
		// calls the proxy doesn't answer go to the implementation, and write the proxy's storage
		await send({ to: r.address, data: encodeFunctionData({ abi, functionName: "write", args: [8n] }) });
		expect(await read(r.address, "note")).toBe(8n);
		expect(await read(v1.address, "note")).toBe(0n);

		const v2 = await deployImpl("NoteV2", "NoteImpl");
		const upgrade = (sender: Address, contract = "NoteV2", to = v2.address) =>
			prepareUpgrade(ctx, { contract, from: sender, upgrade: { label: "Note", implementation: to, ...(contract === "NoteV2" ? { call: "migrate", args: ["3"] } : {}) } });
		expect((await upgrade(from)).result.errors[0]?.message).toContain(`NotProxyOwner(${from})`);
		const bad = await deployImpl("NoteBad", "NoteBad");
		expect((await upgrade(other, "NoteBad", bad.address)).result.errors.find((e) => e.path === "layout")?.message).toContain("note moved from slot 0 to slot 1");

		const u = await upgrade(other);
		expect(u.result.errors).toEqual([]);
		expect(u.result.warnings).toEqual([]);
		const up = await finalize(ctx, u.prepared!, await send(u.prepared!.tx, other));
		expect(up.address).toBe(r.address);
		expect(up.proxy).toMatchObject({ kind: "ownable", implementation: v2.address, implementationVersion: 2 });
		expect(up.abi.flatMap((x) => (x.type === "function" ? [x.name] : []))).toEqual(expect.arrayContaining(["migrate", "owner", "upgradeToAndCall"]));
		expect(await read(r.address, "note")).toBe(8n);
		expect(await read(r.address, "step")).toBe(3n);

		// handed over: the new owner can upgrade it, the old one can't
		await send({ to: r.address, data: encodeFunctionData({ abi, functionName: "transferOwnership", args: [from] }) }, other);
		expect(await read(r.address, "owner")).toBe(from);
		const back = await deployImpl("OwnedNote", "OwnedNote");
		const to = { contract: "OwnedNote", upgrade: { label: "Note", implementation: back.address, unsafeSkipStorageCheck: true } };
		expect((await prepareUpgrade(ctx, { ...to, from: other })).result.errors[0]?.message).toContain("NotProxyOwner");
		expect((await prepareUpgrade(ctx, { ...to, from })).result.errors).toEqual([]);
	}, 60_000);

	test("warnings: functions the proxy hides, and a UUPS proxy that could never be upgraded", async () => {
		const owned = ctx.store.latest("OwnedNote")!;
		const ownable = await prepare(ctx, { contract: "OwnedNote", label: "Hidden", proxy: { implementation: owned.address, owner: from, initializer: "" }, from });
		expect(ownable.result.warnings).toEqual(["The proxy answers owner() and transferOwnership(address) itself, so OwnedNote's own can't be called through it."]);
		const note = ctx.store.get("NoteImpl", 1)!;
		const uups = await prepare(ctx, { contract: "Note", label: "Stuck", proxy: { implementation: note.address, args: ["1"] }, from });
		expect(uups.result.warnings).toEqual(["Note has no upgradeToAndCall(address,bytes): behind a UUPS proxy, it could never be upgraded. An ownable proxy can be, by its owner."]);
	}, 60_000);

	test("the example plan, and a plan that deploys and upgrades one, live", async () => {
		const example = await simulate(ctx, join(project.dir, "deploy", "ownable.ts"), { from });
		expect(example.error).toBeUndefined();
		expect(example.units[0]).toMatchObject({ status: "deployed", label: "Counter", proxy: { kind: "ownable", owner: from }, implementation: { label: "CounterImpl" } });
		expect(example.units[2]!.value).toBe("1");
		expect(formatPlan(example)).toContain("behind an ownable proxy (owner ");

		const file = join(project.dir, "deploy", "ownednote.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("note", "Note", [], ({ wallet }) => ({ as: "PlanNote", proxy: { owner: wallet, initializer: "write", args: [5], implementation: { as: "NoteImpl" } } }))
	.upgrade("v2", "PlanNote", "NoteV2", { call: "migrate", args: [2], implementation: { as: "NoteImpl" } })
	.compute("who", ({ v2 }) => v2.owner());
`);
		const expected = await simulate(ctx, file, { from });
		expect(expected.error).toBeUndefined();
		expect(expected.units[2]!.value).toBe(from);
		const run = execute(ctx, file, { expected, submit: async (req: SignRequest) => send({ to: req.tx.to, data: req.tx.data }) });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		const r = ctx.store.get("PlanNote", 1)!;
		// the initializer the plan named, not the default
		expect(r.proxy).toMatchObject({ kind: "ownable", owner: from, initializer: "write(uint256)", implementationVersion: 2 });
		expect(await read(r.address, "note")).toBe(5n);
		expect(await read(r.address, "step")).toBe(2n);
		const again = await simulate(ctx, file, { from });
		expect(again.error).toBeUndefined();
		expect(again.units.flatMap((u) => u.steps.filter((s) => !s.replayed))).toEqual([]);
	}, 60_000);

	test("a plan whose owner is undefined stops, rather than deploying the other kind", async () => {
		const file = join(project.dir, "deploy", "noowner.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan().deploy("note", "Note", [], () => ({ as: "NoOwner", proxy: { owner: undefined, args: [1] } }));
`);
		expect((await simulate(ctx, file, { from })).error?.message).toBe("NoOwner: the proxy's owner is undefined");
	}, 60_000);
});
