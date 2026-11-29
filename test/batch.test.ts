import { describe, expect, test } from "bun:test";
import { batchGas, oversizedBatch, TX_GAS_CAP } from "../src/script/batch.ts";
import type { Plan } from "../src/script/engine.ts";
import { batchCalls } from "../src/script/engine.ts";

const TO = "0x00000000000000000000000000000000000000aa";

/** a plan of deploys through the CREATE2 deployer, with these gas amounts */
const plan = (gas: number[], extra: Partial<Plan> = {}) =>
	({
		id: "p",
		script: "deploy/x.ts",
		chain: { id: 1, name: "Ethereum" },
		sender: TO,
		senderSource: "flag",
		prompts: [],
		gas: "0",
		txGasLimit: TX_GAS_CAP.toString(),
		units: gas.map((g, i) => ({
			n: i + 1,
			key: `u${i}`,
			kind: "deploy",
			status: "deployed",
			deps: [],
			logs: [],
			steps: [{ kind: "deploy", tx: { to: TO, data: "0x", value: "0" }, gas: String(g) }],
		})),
		...extra,
	}) as unknown as Plan;

describe("batch size", () => {
	test("the calls' gas plus 10%", () => {
		expect(batchGas(plan([1_000_000, 2_000_000]))).toBe(3_300_000n);
	});

	test("replayed transactions don't count", () => {
		const p = plan([5_000_000, 5_000_000]);
		(p.units[0]!.steps[0] as { replayed?: boolean }).replayed = true;
		expect(batchGas(p)).toBe(5_500_000n);
	});

	test("three big deploys don't fit in one transaction", () => {
		const big = plan([6_000_000, 6_000_000, 5_000_000]);
		expect(oversizedBatch(big)).toBe("~18.7M gas, over the 16.8M limit for one transaction on Ethereum");
		expect(oversizedBatch(plan([6_000_000, 6_000_000]))).toBeUndefined();
	});

	test("a lower block gas limit wins", () => {
		expect(oversizedBatch(plan([2_000_000, 2_000_000], { txGasLimit: "4000000" }))).toContain("over the 4.0M limit");
	});

	test("no limit known: no check", () => {
		expect(oversizedBatch(plan([9_000_000, 9_000_000], { txGasLimit: undefined }))).toBeUndefined();
	});

	test("batchCalls refuses an oversized atomic batch, not a sequential one", () => {
		const big = plan([9_000_000, 9_000_000]);
		expect(batchCalls(big)).toBe("one transaction would need ~19.8M gas, over the 16.8M limit for one transaction on Ethereum");
		expect(batchCalls(big, { atomic: false })).toHaveLength(2);
	});
});
