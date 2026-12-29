// CREATE3 through CreateX (here, quench's local stand-in for it).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { concat, createPublicClient, http, padHex, parseAbi } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { codeMatches } from "../src/check.ts";
import { create3Addresses, create3Data, CREATEX, guardSalt, LOCAL_CREATEX_CODE, lockedSalt, readCreate3 } from "../src/createx.ts";
import type { PrepareInput } from "../src/deploy.ts";
import { defaultSalt, finalize, prepare } from "../src/deploy.ts";
import { findAt, importAll } from "../src/import.ts";
import { batchCalls, execute, journalBatch, simulate } from "../src/script/engine.ts";
import { startAnvil, tempProject } from "./helpers.ts";

const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const BOB: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const word = (start: Hex, rest = "11".repeat(32)) => `${start}${rest}`.slice(0, 66) as Hex;
/** a salt by what it starts with; "" is one anyone can use */
const SALTS: Record<string, Hex> = {
	"locked, every chain": lockedSalt(ALICE, defaultSalt("A", 1)),
	"locked, this chain": word(`${ALICE.toLowerCase() as Hex}01`),
	open: word("0x42"),
	"open, zero address": word(`0x${"00".repeat(21)}`),
	"open, zero address, this chain": word(`0x${"00".repeat(20)}01`),
	"someone else's": word(`${BOB.toLowerCase() as Hex}00`),
};

describe("salts", () => {
	test("the default: the sender, a zero byte, then the label and version", () => {
		const salt = lockedSalt(ALICE, defaultSalt("Token", 1));
		expect(salt).toStartWith(`${ALICE.toLowerCase()}00`);
		expect(salt).toHaveLength(66);
		expect(salt.slice(44)).toBe(defaultSalt("Token", 1).slice(2, 24));
	});
	test("locked ones give the same address on every chain, or one per chain; others are open", () => {
		const at = (salt: Hex, from = ALICE, chain = 1) => guardSalt(salt, from, chain) as { guarded: Hex; open: boolean };
		const every = SALTS["locked, every chain"]!;
		const here = SALTS["locked, this chain"]!;
		expect(at(every)).toEqual(at(every, ALICE, 8453));
		expect(at(every).open).toBe(false);
		expect(at(every, BOB).guarded).not.toBe(at(every).guarded);
		expect(at(every, BOB).open).toBe(true);
		expect(at(here).guarded).not.toBe(at(here, ALICE, 8453).guarded);
		expect(at(SALTS.open!)).toEqual(at(SALTS.open!, BOB, 10));
		expect(at(SALTS.open!).open).toBe(true);
		expect(guardSalt(word(`${ALICE.toLowerCase() as Hex}02`), ALICE, 1)).toHaveProperty("error");
		expect(guardSalt(word(`0x${"00".repeat(20)}ff`), ALICE, 1)).toHaveProperty("error");
		expect(guardSalt("0x12", ALICE, 1)).toHaveProperty("error");
	});
	test("one that Hexcavator dug, at the address it said", () => {
		const { guarded, open } = guardSalt("0xf39fd6e51aad88f6f4ce6ab8827279cfffb922660091e3f7363651bfccef9741", ALICE, 1) as { guarded: Hex; open: boolean };
		expect(open).toBe(false);
		expect(create3Addresses(guarded).address).toBe("0x00000000A39b5F7c9Ac62f8772A868024CfB38F6");
	});
	test("reading a call back", () => {
		expect(readCreate3(create3Data(SALTS.open!, "0x6001"))).toEqual({ salt: SALTS.open!, initcode: "0x6001" });
		expect(readCreate3("0x12345678")).toBeUndefined();
	});
});

// returns 42
const INITCODE: Hex = "0x69602a60005260206000f3600052600a6016f3";

/** Every salt above, on a node with CreateX: where a deploy goes, as quench predicts it and as the node says. */
async function sameAddresses(url: string) {
	const client = createPublicClient({ transport: http(url) });
	const chainId = await client.getChainId();
	for (const [name, salt] of Object.entries(SALTS)) {
		const guard = guardSalt(salt, ALICE, chainId) as { guarded: Hex };
		const { data } = await client.call({ account: ALICE, to: CREATEX, data: create3Data(salt, INITCODE) });
		expect(`${name}: ${data}`).toBe(`${name}: ${padHex(create3Addresses(guard.guarded).address.toLowerCase() as Hex, { size: 32 })}`);
	}
	for (const start of [`${ALICE}02`, `0x${"00".repeat(20)}02`] as Hex[]) await expect(client.call({ account: ALICE, to: CREATEX, data: create3Data(word(start), INITCODE) })).rejects.toThrow();
}

test.skipIf(process.env.QUENCH_NETWORK_TESTS !== "1")("the real CreateX, on mainnet, gives the addresses quench predicts", () => sameAddresses(process.env.QUENCH_TEST_RPC ?? "https://ethereum-rpc.publicnode.com"), 60_000);

describe("deploying", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	const rpc = <T = Hex>(method: string, params: unknown[]) => ctx.chain.client.request({ method, params } as never) as Promise<T>;
	const at = (input: Partial<PrepareInput> & { contract: string }) => prepare(ctx, { args: [], from: ALICE, method: "create3", ...input });
	const send = async (input: Parameters<typeof at>[0]) => {
		const { result, prepared } = await at(input);
		expect(result.errors).toEqual([]);
		const hash = await rpc("eth_sendTransaction", [{ from: prepared!.from, to: prepared!.tx.to, data: prepared!.tx.data, value: `0x${prepared!.tx.value.toString(16)}` }]);
		return { prepared: prepared!, result, hash, record: await finalize(ctx, prepared!, hash) };
	};

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject();
		writeFileSync(join(project.dir, "src", "Three.sol"), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Given {
    uint256 public immutable x;
    constructor(uint256 v) payable { require(v != 13, "unlucky"); x = v; }
}
contract Mine {
    address public owner = msg.sender;
}
`);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	}, 60_000);
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("without CreateX on the chain: an error that says so", async () => {
		expect(ctx.chain.create3).toBe(false);
		const { result } = await at({ contract: "Given", args: ["1"] });
		expect(result.errors[0]!.message).toContain("which CREATE3 needs, isn't deployed on");
		await rpc("anvil_setCode", [CREATEX, LOCAL_CREATEX_CODE]);
		ctx.chain.create3 = true;
	});

	test("the local stand-in follows the same rules", () => sameAddresses(anvil.url));

	test("the address doesn't depend on the code or the arguments, but on the sender", async () => {
		const a = (await at({ contract: "Given", args: ["1"], label: "X" })).result.predictedAddress;
		expect((await at({ contract: "Mine", label: "X" })).result.predictedAddress).toBe(a!);
		expect((await at({ contract: "Given", args: ["1"], label: "X", from: BOB })).result.predictedAddress).not.toBe(a!);
		expect((await at({ contract: "Given", args: ["1"], label: "X", version: 2 })).result.predictedAddress).not.toBe(a!);
	});

	test("deploys, with ether, and records the salt", async () => {
		const { record, prepared, result } = await send({ contract: "Given", args: ["7"], value: "5" });
		expect(record).toMatchObject({ address: prepared.predicted, method: "create3", salt: lockedSalt(ALICE, defaultSalt("Given", 1)), deployer: ALICE });
		expect(result.warnings).toEqual([]);
		expect(codeMatches((await ctx.chain.client.getCode({ address: record.address }))!, record.deployedBytecode)).toBe(true);
		expect(await ctx.chain.client.getBalance({ address: record.address })).toBe(5n);
		expect(await ctx.chain.client.readContract({ address: record.address, abi: parseAbi(["function x() view returns (uint256)"]), functionName: "x" })).toBe(7n);
	});

	test("a constructor that reverts: its reason, also with ether", async () => {
		for (const value of [undefined, "5"]) {
			const { result } = await at({ contract: "Given", args: ["13"], value });
			expect(result.errors.map((e) => e.message).join()).toContain("reverted: unlucky");
		}
	});

	test("owner = msg.sender: warned, it would be a proxy nobody controls", async () => {
		const { result } = await at({ contract: "Mine" });
		expect(result.ownership).toHaveLength(1);
		expect(result.ownership![0]).toContain("owner() would be the CREATE3 proxy");
		const own = await at({ contract: "Given", args: ["1"], label: "Y" });
		expect(own.result.ownership).toEqual([]);
	});

	test("a salt anyone can use: warned; one CreateX refuses: an error", async () => {
		expect((await at({ contract: "Mine", salt: SALTS.open })).result.warnings.join()).toContain("isn't locked to your account");
		const { result } = await at({ contract: "Mine", salt: word(`${ALICE.toLowerCase() as Hex}02`) });
		expect(result.errors[0]).toMatchObject({ path: "salt" });
	});

	test("a used salt: the code there isn't taken for this deployment", async () => {
		const salt = SALTS["locked, this chain"];
		await send({ contract: "Given", args: ["1"], label: "First", salt });
		const again = await at({ contract: "Given", args: ["2"], label: "Second", salt });
		expect(again.prepared).toBeUndefined();
		expect(again.result.onChain).toBeUndefined();
		expect(again.result.errors[0]!.message).toContain("you can import it by its address");
		expect((await at({ contract: "Mine", label: "Second", salt })).result.errors[0]!.message).toContain("doesn't prove what was deployed there. Use another version");
	});

	test("a transaction that made something else at the address isn't recorded", async () => {
		const { prepared } = await at({ contract: "Given", args: ["1"], label: "Swapped" });
		const hash = await rpc("eth_sendTransaction", [{ from: ALICE, to: CREATEX, data: create3Data(prepared!.salt!, INITCODE) }]);
		await expect(finalize(ctx, prepared!, hash)).rejects.toThrow("isn't Given's");
	});

	test("importing one by its address: the method, salt and arguments come from the transaction", async () => {
		const { record, hash } = await send({ contract: "Given", args: ["9"], label: "Imported" });
		// as if it had never been recorded
		rmSync(join(ctx.store.dir, "Imported"), { recursive: true });
		ctx.store.reload();
		const [r] = await importAll(ctx, await findAt(ctx, record.address, hash));
		expect(r!.error).toBeUndefined();
		expect(r!.record).toMatchObject({ address: record.address, method: "create3", salt: record.salt, args: ["9"] });
	});

	test("a plan: simulated at the address it's deployed to, then reused", async () => {
		const path = join(project.dir, "three.ts");
		writeFileSync(path, `import { plan } from "quench";
export default plan()
	.deploy("given", "Given", [3], { method: "create3", as: "Planned" })
	.deploy("mine", "Mine", [], { method: "create3", as: "PlannedMine", salt: "${SALTS.open}" });
`);
		const plan = await simulate(ctx, path, { from: ALICE });
		expect(plan.error).toBeUndefined();
		expect(plan.units.map((u) => u.method)).toEqual(["create3", "create3"]);
		expect(plan.units[1]!.warnings!.join()).toContain("CREATE3 proxy");
		expect(plan.units[1]!.warnings!.join()).toContain("isn't locked to your account");
		const { plan: ran, done } = execute(ctx, path, { expected: plan, submit: ({ tx }) => rpc("eth_sendTransaction", [{ from: ALICE, to: tx.to, data: tx.data }]) });
		await done;
		expect(ran.error).toBeUndefined();
		expect(ran.units.map((u) => [u.status, u.address])).toEqual(plan.units.map((u) => ["deployed", u.address]));
		expect(ctx.store.get("Planned", 1)).toMatchObject({ method: "create3", address: plan.units[0]!.address });
		expect((await simulate(ctx, path, { from: ALICE })).units.map((u) => u.status)).toEqual(["reused", "reused"]);
	}, 60_000);

	test("a plan sent as one batch: found again by its salt", async () => {
		const path = join(project.dir, "batch.ts");
		writeFileSync(path, `import { plan } from "quench";
export default plan()
	.deploy("one", "Given", [1], { method: "create3", as: "One" })
	.deploy("two", "Given", [2], { method: "create3", as: "Two", salt: "${word(`${ALICE.toLowerCase() as Hex}00`, "22".repeat(32))}" });
`);
		const expected = await simulate(ctx, path, { from: ALICE });
		const calls = batchCalls(expected);
		if (typeof calls === "string") throw new Error(calls);
		const hashes: Hex[] = [];
		for (const c of calls) hashes.push(await rpc("eth_sendTransaction", [{ from: ALICE, to: c.tx.to, data: c.tx.data }]));
		expect(journalBatch(ctx, path, expected, "b", calls, hashes)).toBe(2);
		const { plan: ran, done } = execute(ctx, path, { expected, batch: "b", submit: () => Promise.reject(new Error("asked again")) });
		await done;
		expect(ran.error).toBeUndefined();
		expect(ctx.store.get("Two", 1)).toMatchObject({ method: "create3", address: expected.units[1]!.address, transactionHash: hashes[1] });
	}, 60_000);
});

test("a throwaway anvil has CREATE3", async () => {
	const project = tempProject();
	const ctx = await createContext({ cwd: project.dir, anvil: true, quiet: true });
	expect(ctx.chain.create3).toBe(true);
	expect(await ctx.chain.client.getCode({ address: CREATEX })).toBe(LOCAL_CREATEX_CODE);
	ctx.cleanup();
	project.cleanup();
}, 60_000);
