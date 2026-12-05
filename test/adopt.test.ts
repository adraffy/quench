// Adopting a CREATE2 deployment that's on chain with no record: the address proves the code and
// arguments, so quench records it instead of failing (or sending it again).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { adopt, prepare } from "../src/deploy.ts";
import { execute, simulate } from "../src/script/engine.ts";
import { startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let alice: Address;
let bob: Address;

/** Someone else deploys it: the same factory call quench would make, but quench never hears of it. */
async function deployBehindQuench(contract: string, label: string, args: unknown[] = [], from = bob) {
	const { prepared } = await prepare(ctx, { contract, label, args, from });
	if (!prepared) throw new Error("prepare failed");
	const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, to: prepared.tx.to, data: prepared.tx.data }] } as never)) as Hex;
	await ctx.chain.client.waitForTransactionReceipt({ hash });
	return { address: prepared.predicted, hash };
}

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject();
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	[alice, bob] = ctx.anvil!.accounts as [Address, Address];
}, 60_000);
afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

describe("adopting", () => {
	test("prepare says it's on chain; adopt records it, with the transaction that created it", async () => {
		const { address, hash } = await deployBehindQuench("Owned", "Owned");
		const { result, prepared } = await prepare(ctx, { contract: "Owned", label: "Owned", from: alice });
		expect(result).toMatchObject({ ok: true, onChain: true, predictedAddress: address });
		expect(result.errors).toEqual([]);
		const r = await adopt(ctx, prepared!);
		expect(r).toMatchObject({ address, label: "Owned", version: 1, adopted: true, transactionHash: hash, deployer: bob, method: "create2" });
		expect(r.quench).toBe(JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")).version);
		expect(ctx.store.get("Owned", 1)?.address).toBe(address);
		// now it's recorded: the next prepare is the next version
		expect((await prepare(ctx, { contract: "Owned", label: "Owned", from: alice })).result.version).toBe(2);
	}, 30_000);

	test("without looking for the transaction: a record with no transaction", async () => {
		const { address } = await deployBehindQuench("Owned", "NoTx");
		const { prepared } = await prepare(ctx, { contract: "Owned", label: "NoTx", from: alice });
		const r = await adopt(ctx, prepared!, { findTx: false });
		expect(r).toMatchObject({ address, adopted: true });
		expect(r.transactionHash).toBeUndefined();
		expect(r.deployer).toBeUndefined();
	}, 30_000);

	test("a plan adopts it instead of failing, and the live run records it", async () => {
		const { address, hash } = await deployBehindQuench("Owned", "FromPlan");
		const file = join(project.dir, "adopt.ts");
		writeFileSync(file, `import { plan } from "quench";\nexport default plan().deploy("owned", "Owned", [], { as: "FromPlan" });\n`);
		const expected = await simulate(ctx, file, { from: alice });
		expect(expected.error).toBeUndefined();
		expect(expected.units[0]).toMatchObject({ status: "adopted", address, steps: [] });
		const run = execute(ctx, file, { expected, submit: async () => { throw new Error("nothing should be signed"); } });
		await run.done;
		expect(run.plan.error).toBeUndefined();
		expect(ctx.store.get("FromPlan", 1)).toMatchObject({ address, adopted: true, transactionHash: hash });
	}, 60_000);
});
