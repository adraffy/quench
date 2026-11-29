// L1 data fees on rollups, against anvil with stand-ins for each family's fee contract at its
// fixed address (no network): a GasPriceOracle that charges 1000 wei, an Arbitrum NodeInterface
// that reports 500 gas of L1 component.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex, PublicClient } from "viem";
import { createPublicClient, http } from "viem";
import { createContext } from "../src/app.ts";
import type { AppContext } from "../src/app.ts";
import { prepare } from "../src/deploy.ts";
import { l1Fee, rollupKind } from "../src/l1fee.ts";
import { simulate } from "../src/script/engine.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
// PUSH2 1000, PUSH1 0, MSTORE, RETURN(0, 32): any call returns uint256(1000)
const ORACLE_CODE: Hex = "0x6103e860005260206000f3";
// returns (uint64 500, uint256 7, uint256 0)
const NODE_INTERFACE_CODE: Hex = "0x6101f46000526007602052600060405260606000f3";

const setCode = (url: string, address: Address, code: Hex) =>
	fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setCode", params: [address, code] }) });

const client = (url: string) => createPublicClient({ transport: http(url) }) as PublicClient;

describe("rollup detection", () => {
	test("by the contract at each family's address", async () => {
		const plain = await startAnvil();
		const op = await startAnvil();
		const arb = await startAnvil();
		try {
			await setCode(op.url, "0x420000000000000000000000000000000000000F", ORACLE_CODE);
			await setCode(arb.url, "0x0000000000000000000000000000000000000064", "0xfe");
			await setCode(arb.url, "0x00000000000000000000000000000000000000C8", NODE_INTERFACE_CODE);
			expect(await rollupKind(client(plain.url))).toBeNull();
			expect(await rollupKind(client(op.url))).toBe("op");
			expect(await rollupKind(client(arb.url))).toBe("arbitrum");
			const tx = { to: ALICE, data: "0x1234" as Hex };
			expect(await l1Fee(client(plain.url), tx, 10n)).toBeUndefined();
			expect(await l1Fee(client(op.url), tx, 10n)).toEqual({ wei: 1000n, kind: "op" });
			expect(await l1Fee(client(arb.url), tx, 10n)).toEqual({ wei: 5000n, gas: 500n, kind: "arbitrum" });
		} finally {
			plain.stop();
			op.stop();
			arb.stop();
		}
	});
});

describe("on an OP-stack chain", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;

	beforeAll(async () => {
		anvil = await startAnvil();
		await setCode(anvil.url, "0x420000000000000000000000000000000000000F", ORACLE_CODE);
		project = tempProject(EXAMPLE);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	});
	afterAll(() => {
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("the picker adds the L1 fee to the cost", async () => {
		const { result } = await prepare(ctx, { contract: "Token", args: ["T", "T", "18", "1000", ALICE], from: ALICE });
		expect(result.errors).toEqual([]);
		expect(result.l1Fee).toEqual({ wei: 1000n, inGas: false });
		expect(result.cost!.likely - result.gas! * (result.fees!.baseFeePerGas! + (result.fees!.maxPriorityFeePerGas ?? 0n))).toBe(1000n);
	});

	test("a plan adds each transaction's L1 fee", async () => {
		const file = join(project.dir, "deploy", "l1.ts");
		writeFileSync(file, `import { plan } from "quench";
export default plan()
	.deploy("token", "Token", ({ wallet }) => ["L1", "L1", 18, 1000n, wallet])
	.call("send", ({ token }) => token.transfer("0x000000000000000000000000000000000000dEaD", 1n));
`);
		const p = await simulate(ctx, file, { from: ALICE });
		expect(p.error).toBeUndefined();
		const steps = p.units.flatMap((u) => u.steps);
		expect(steps.map((s) => s.l1Fee)).toEqual(["1000", "1000"]);
		expect(p.l1Fee).toBe("2000");
		expect(BigInt(p.cost!)).toBe(BigInt(p.gas) * BigInt(p.gasPrice!) + 2000n);
	});
});
