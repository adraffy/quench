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
import { buildStatus } from "../src/check.ts";
import { finalize, prepare } from "../src/deploy.ts";
import { BUNDLED_PROXY_DIR, bundledProxy, bundledProxyCopy, implementationOf, proxyContract } from "../src/proxy.ts";
import type { SignRequest } from "../src/script/engine.ts";
import { execute, simulate } from "../src/script/engine.ts";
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
	const box = parseAbi(["function value() view returns (uint256)", "function owner() view returns (address)"]);
	const send = async (tx: { to: Address | null; data: Hex }) =>
		(await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, ...(tx.to ? { to: tx.to } : {}), data: tx.data }] } as never)) as Hex;
	const read = async (address: Address, functionName: "value" | "owner") =>
		decodeFunctionResult({ abi: box, functionName, data: (await ctx.chain.client.call({ to: address, data: encodeFunctionData({ abi: box, functionName }) })).data! });

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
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
});
