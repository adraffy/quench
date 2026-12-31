// The extra gas shown beside CREATE2 and CREATE3, against what deployments really use.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address, Hex } from "viem";
import { concat, createPublicClient, custom, http, keccak256, size, toHex } from "viem";
import { chargesForState, CREATE2_FACTORY } from "../src/chain.ts";
import { create3Data, CREATEX, lockedSalt } from "../src/createx.ts";
import { extraGas, fmtExtraGas } from "../ui/lib/methodgas.ts";
import { startAnvil } from "./helpers.ts";

const ALICE: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
/** init code that returns `bytes` of code (a STOP, then JUMPDESTs) */
const initcode = (bytes: number) => concat(["0x61", toHex(bytes, { size: 2 }), "0x80600a5f395ff3", `0x00${"5b".repeat(bytes - 1)}`]);

test("CREATE3: measured with the real CreateX, on a mainnet fork", () => {
	for (const [bytes, measured] of [[456, 40_769], [744, 41_512], [2010, 44_673], [9010, 63_415], [19_010, 91_845], [24_010, 106_665]] as const) {
		expect(Math.abs(extraGas("create3", bytes) - measured)).toBeLessThan(100);
	}
});

test("where new state is charged for (EIP-8037): simulated on Sepolia", () => {
	for (const [bytes, create2, create3] of [[110, 3641, 217_175], [710, 3870, 218_783], [3010, 4750, 224_790], [9010, 7132, 240_761], [14_010, 9223, 254_627]] as const) {
		expect(Math.abs(extraGas("create2", bytes, true) - create2)).toBeLessThan(5);
		expect(Math.abs(extraGas("create3", bytes, true) - create3)).toBeLessThan(100);
	}
});

test("shown to the nearest hundred", () => {
	expect(fmtExtraGas(882)).toBe("+900 gas");
	expect(fmtExtraGas(41_514)).toBe("+41,500 gas");
});

describe("on a node", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	beforeAll(async () => { anvil = await startAnvil(); });
	afterAll(() => anvil.stop());

	/** What a deployment through `to` uses beyond the same one with CREATE, at several sizes. */
	async function compare(method: "create2" | "create3", within: number) {
		const client = createPublicClient({ transport: http(anvil.url), pollingInterval: 50 });
		const used = async (data: Hex, to?: Address) => {
			const hash = (await client.request({ method: "eth_sendTransaction", params: [{ from: ALICE, to, data, gas: "0xe00000" }] } as never)) as Hex;
			const receipt = await client.waitForTransactionReceipt({ hash });
			expect(receipt.status).toBe("success");
			return Number(receipt.gasUsed);
		};
		for (const bytes of [300, 3000, 12_000, 24_000]) {
			const code = initcode(bytes);
			const salt = keccak256(toHex(bytes));
			const extra = (method === "create2" ? await used(concat([salt, code]), CREATE2_FACTORY) : await used(create3Data(lockedSalt(ALICE, salt), code), CREATEX)) - (await used(code));
			expect(Math.abs(extraGas(method, size(code)) - extra), `${method}, ${bytes} bytes: ${extra} more gas`).toBeLessThan(within);
		}
	}

	test("which prices a chain has", async () => {
		expect(await chargesForState(createPublicClient({ transport: http(anvil.url) }))).toBe(false);
		const repriced = custom({ request: async ({ method }) => (method === "eth_estimateGas" ? toHex(210_421) : Promise.reject(new Error(method))) }, { retryCount: 0 });
		expect(await chargesForState(createPublicClient({ transport: repriced }))).toBe(true);
		expect(await chargesForState(createPublicClient({ transport: custom({ request: () => Promise.reject(new Error("no")) }, { retryCount: 0 }) }))).toBe(false);
	});

	// a zero byte in the salt costs 12 less than another
	test("CREATE2", () => compare("create2", 40), 20_000);

	test.skipIf(process.env.QUENCH_NETWORK_TESTS !== "1")("CREATE3, with mainnet's CreateX", async () => {
		const mainnet = createPublicClient({ transport: http(process.env.QUENCH_TEST_RPC ?? "https://ethereum-rpc.publicnode.com") });
		const code = await mainnet.getCode({ address: CREATEX });
		await createPublicClient({ transport: http(anvil.url) }).request({ method: "anvil_setCode", params: [CREATEX, code] } as never);
		await compare("create3", 150);
	}, 60_000);
});
