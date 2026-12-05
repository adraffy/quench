// Plans sent by a Safe: simulated as the Safe, exported as a Transaction Builder batch, and
// recorded once the Safe has executed it. A small stand-in for a Safe runs the batch here: it
// executes MultiSend-packed calls as itself and emits ExecutionSuccess, as a Safe does.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { encodeDeployData, encodeFunctionData, getAddress } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import { carriesBatch, multiSendPayload, safeInfo, transactionBuilderFile } from "../src/safe.ts";
import { execute, proposeToSafe, safeTransactions, simulate } from "../src/script/engine.ts";
import { Journal } from "../src/script/journal.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

const MOCK_SAFE = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract MockSafe {
    event ExecutionSuccess(bytes32 txHash, uint256 payment);
    address[] owners;
    uint256 threshold;
    uint256 public nonce;
    constructor(address[] memory owners_, uint256 threshold_) { owners = owners_; threshold = threshold_; }
    function VERSION() external pure returns (string memory) { return "1.4.1"; }
    function getOwners() external view returns (address[] memory) { return owners; }
    function getThreshold() external view returns (uint256) { return threshold; }
    /// what execTransaction does with a MultiSendCallOnly batch: each packed call, as this Safe
    function execTransaction(bytes calldata txs) external returns (bool) {
        uint256 i;
        while (i < txs.length) {
            address to = address(bytes20(txs[i + 1:i + 21]));
            uint256 value = uint256(bytes32(txs[i + 21:i + 53]));
            uint256 len = uint256(bytes32(txs[i + 53:i + 85]));
            (bool ok, bytes memory ret) = to.call{value: value}(txs[i + 85:i + 85 + len]);
            if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
            i += 85 + len;
        }
        emit ExecutionSuccess(keccak256(abi.encode(nonce)), 0);
        nonce++;
        return true;
    }
}
`;

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let alice: Address;
let bob: Address;
let safe: Address;
let file: string;

const send = async (tx: { to?: Address; data: Hex }) => {
	const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: alice, ...tx }] } as never)) as Hex;
	return ctx.chain.client.waitForTransactionReceipt({ hash });
};

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject(EXAMPLE);
	writeFileSync(join(project.dir, "src", "MockSafe.sol"), MOCK_SAFE);
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	[alice, bob] = ctx.anvil!.accounts as [Address, Address];
	const mock = ctx.contracts.find((c) => c.name === "MockSafe")!;
	const r = await send({ data: encodeDeployData({ abi: mock.abi, bytecode: mock.bytecode, args: [[alice, bob], 2n] }) });
	safe = getAddress(r.contractAddress!);
	file = join(project.dir, "deploy", "example.ts");
}, 90_000);
afterAll(() => {
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

describe("Safe", () => {
	test("recognized by its owners and threshold; an account isn't", async () => {
		expect(await safeInfo(ctx.chain.client, safe)).toEqual({ version: "1.4.1", threshold: 2, owners: [alice, bob], nonce: 0 });
		expect(await safeInfo(ctx.chain.client, alice)).toBeUndefined();
	});

	test("carriesBatch: the packed calls, or one call's own data", () => {
		const a = { to: alice, data: "0x12345678" as Hex, value: "0" };
		const b = { to: bob, data: "0xabcdef01" as Hex, value: "5" };
		const wrapped = (inner: Hex) => encodeFunctionData({ abi: [{ type: "function", name: "f", inputs: [{ type: "bytes" }], outputs: [], stateMutability: "nonpayable" }], args: [inner] });
		expect(carriesBatch(wrapped(multiSendPayload([a, b])), [a, b])).toBe(true);
		expect(carriesBatch(wrapped(multiSendPayload([a])), [a, b])).toBe(false);
		expect(carriesBatch(wrapped(`0x${alice.slice(2)}${a.data.slice(2)}`), [a])).toBe(true);
	});

	test("export, execute in the Safe, then record", async () => {
		// simulated as the Safe, which has no ether for gas
		const plan = await simulate(ctx, file, { from: safe });
		expect(plan.error).toBeUndefined();
		expect(plan.safe).toMatchObject({ threshold: 2, owners: [alice, bob], nonce: 0 });
		const calls = safeTransactions(plan);
		if (typeof calls === "string") throw new Error(calls);
		expect(calls.map((c) => `${c.unit}#${c.index}`)).toEqual(["token#0", "vault#0", "fund#0", "fund#1", "registry#0"]);

		const builder = transactionBuilderFile({ chainId: 31337, safe, name: "example", description: "", transactions: calls.map((c) => c.tx) });
		expect(builder).toMatchObject({ version: "1.0", chainId: "31337", meta: { createdFromSafeAddress: safe } });
		expect(builder.transactions[0]).toEqual({ to: calls[0]!.tx.to, value: "0", data: calls[0]!.tx.data, contractMethod: null, contractInputsValues: null });

		proposeToSafe(ctx, file, plan, calls, await ctx.chain.client.getBlockNumber({ cacheTime: 0 }));
		const waiting = await simulate(ctx, file, { from: safe });
		expect(waiting.safe?.proposed).toMatchObject({ nonce: 0, transactions: 5 });
		expect(waiting.safe?.proposed?.executed).toBeUndefined();
		expect(waiting.resumed).toBeUndefined();
		expect(waiting.units.flatMap((u) => u.steps).some((s) => s.replayed)).toBe(false);

		// someone else's transaction through the Safe doesn't count
		await send({ to: safe, data: encodeFunctionData({ abi: ctx.contracts.find((c) => c.name === "MockSafe")!.abi, functionName: "execTransaction", args: ["0x"] }) });
		expect((await simulate(ctx, file, { from: safe })).safe?.proposed?.executed).toBeUndefined();

		// the owners execute the batch
		const executed = await send({ to: safe, data: encodeFunctionData({ abi: ctx.contracts.find((c) => c.name === "MockSafe")!.abi, functionName: "execTransaction", args: [multiSendPayload(calls.map((c) => c.tx))] }) });
		const done = await simulate(ctx, file, { from: safe });
		expect(done.error).toBeUndefined();
		expect(done.safe?.proposed?.executed).toBe(executed.transactionHash);
		const steps = done.units.flatMap((u) => u.steps);
		expect(steps.every((s) => s.replayed && s.safe && s.hash === executed.transactionHash)).toBe(true);
		expect(done.units.map((u) => u.status)).toEqual(["done", "deployed", "deployed", "done", "done", "deployed"]);
		expect(safeTransactions(done)).toBe("nothing to send");

		// recording: a live run with nothing to sign
		const live = execute(ctx, file, { expected: done, submit: () => Promise.reject(new Error("nothing should be signed")) });
		await live.done;
		expect(live.plan.error).toBeUndefined();
		const token = ctx.store.get("Token", 1)!;
		expect(token).toMatchObject({ address: plan.units[1]!.address, transactionHash: executed.transactionHash, deployer: safe });
		expect(token.quench).toBe(JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")).version);
		expect(ctx.store.get("Registry", 1)?.transactionHash).toBe(executed.transactionHash);
		expect(existsSync(Journal.path(ctx.store.dir, "deploy/example.ts", safe))).toBe(false);
	}, 120_000);

	test("CREATE isn't for a Safe", async () => {
		const f = join(project.dir, "deploy", "create.ts");
		writeFileSync(f, `import { plan } from "quench";\nexport default plan().deploy("c", "src/Counter.sol:Counter", [1], { method: "create", as: "C" });\n`);
		const plan = await simulate(ctx, f, { from: safe });
		expect(plan.error?.message).toContain("Use CREATE2");
		expect(safeTransactions(plan)).toBe("the plan has an error");
	}, 60_000);
});
