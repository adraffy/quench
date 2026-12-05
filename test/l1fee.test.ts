// L1 data fees on rollups, against anvil with stand-ins for each family's fee contract at its
// fixed address (no network): a GasPriceOracle that charges 1000 wei, an Arbitrum NodeInterface
// that reports 500 gas of L1 component.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex, PublicClient } from "viem";
import { createPublicClient, custom, http } from "viem";
import { linea } from "viem/chains";
import { createContext } from "../src/app.ts";
import type { AppContext } from "../src/app.ts";
import { prepare } from "../src/deploy.ts";
import { l1Fee, lineaCosts, lineaGasPrice, rollupKind } from "../src/l1fee.ts";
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
	}, 60_000);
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

// Linea publishes its costs in each block's extraData (here as on mainnet: 0.03 gwei fixed,
// 1.394682 gwei per compressed byte) and prices a transaction with linea_estimateGas.
const LINEA_EXTRA = `0x01${"00007530"}${"001547fa"}${"0000b60b"}${"00".repeat(19)}` as Hex;

const fakeLinea = ({ chainId = 59144, extraData = LINEA_EXTRA, estimate }: { chainId?: number; extraData?: Hex; estimate?: { gasLimit: Hex; priorityFeePerGas: Hex } } = {}) =>
	createPublicClient({
		chain: { ...linea, id: chainId },
		transport: custom({
			async request({ method }: { method: string }) {
				if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
				if (method === "eth_getCode") return "0x";
				if (method === "eth_getBlockByNumber") return { number: "0x10", hash: `0x${"11".repeat(32)}`, baseFeePerGas: "0x7", extraData, timestamp: "0x1", transactions: [] };
				if (method === "linea_estimateGas" && estimate) return { baseFeePerGas: "0x7", ...estimate };
				throw new Error(`${method} not supported`);
			},
		}, { retryCount: 0 }), // a fake has nothing to retry (viem would back off ~1s per refusal)
	}) as PublicClient;

describe("Linea", () => {
	test("its costs come from the block's extraData", () => {
		expect(lineaCosts(LINEA_EXTRA)).toEqual({ fixed: 30_000_000n, variable: 1_394_682_000n });
		expect(lineaCosts("0x")).toBeUndefined();
		expect(lineaCosts(`0xd883010e0c846765746888676f312e32322e34856c696e7578` as Hex)).toBeUndefined(); // geth's vanity data
	});

	test("recognized by chain id and extraData; the gas price is the base fee plus the fixed cost", async () => {
		expect(await rollupKind(fakeLinea())).toBe("linea");
		expect(await rollupKind(fakeLinea({ chainId: 1 }))).toBeNull();
		expect(await rollupKind(fakeLinea({ extraData: "0x" }))).toBeNull(); // an anvil fork of Linea
		expect(await lineaGasPrice(fakeLinea(), 7n)).toBe(7n + 36_000_000n);
		expect(await lineaGasPrice(fakeLinea({ chainId: 1 }), 7n)).toBeUndefined();
	});

	test("L1 data: Linea's own figure for a transaction it can estimate, otherwise from the compressed size", async () => {
		// linea_estimateGas: 38,550,274 wei per gas over 21,000 gas, of which 36,000,000 is the fixed cost
		const exact = fakeLinea({ estimate: { gasLimit: "0x5208", priorityFeePerGas: "0x24c3b02" } });
		expect(await l1Fee(exact, { to: ALICE, data: "0x", from: ALICE }, 1n)).toEqual({ wei: 2_550_274n * 21_000n, kind: "linea" });
		// Linea can't run it (e.g. it calls a contract an earlier step deploys): 1.2 × the variable cost × the deflated transaction
		const small = await l1Fee(fakeLinea(), { to: ALICE, data: "0x" }, 1n);
		const big = await l1Fee(fakeLinea(), { to: ALICE, data: `0x${crypto.getRandomValues(new Uint8Array(2000)).toHex()}` as Hex, from: ALICE }, 1n);
		// a sender Linea refuses (no ether for gas): asked again without one
		const refused = createPublicClient({
			chain: linea,
			transport: custom({
				async request({ method, params }: { method: string; params?: unknown[] }) {
					if (method === "eth_chainId") return "0xe708";
					if (method === "eth_getCode") return "0x";
					if (method === "eth_getBlockByNumber") return { number: "0x10", hash: `0x${"11".repeat(32)}`, baseFeePerGas: "0x7", extraData: LINEA_EXTRA, timestamp: "0x1", transactions: [] };
					if (method === "linea_estimateGas" && !(params?.[0] as { from?: string }).from) return { baseFeePerGas: "0x7", gasLimit: "0x5208", priorityFeePerGas: "0x24c3b02" };
					throw new Error("transaction up-front gas cost exceeds transaction sender account balance");
				},
			}, { retryCount: 0 }),
		}) as PublicClient;
		expect(await l1Fee(refused, { to: ALICE, data: "0x", from: ALICE }, 1n)).toEqual({ wei: 2_550_274n * 21_000n, kind: "linea" });
		expect(small?.kind).toBe("linea");
		expect(small!.wei % ((1_394_682_000n * 12n) / 10n)).toBe(0n);
		expect(big!.wei / ((1_394_682_000n * 12n) / 10n)).toBeGreaterThan(2000n);
	});
});
