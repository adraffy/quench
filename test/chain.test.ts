import { describe, expect, test } from "bun:test";
import { findChain, redact, rpcFromFoundry } from "../src/chain.ts";

describe("findChain", () => {
	test.each([
		["1", 1],
		["mainnet", 1],
		["ethereum", 1],
		["sepolia", 11155111],
		["base-sepolia", 84532],
		["baseSepolia", 84532],
		["optimism", 10],
		[8453, 8453],
	] as const)("%p → %p", (ref, id) => {
		expect(findChain(ref)?.id).toBe(id);
	});

	test("unknown", () => {
		expect(findChain("nope")).toBeUndefined();
	});
});

test("rpcFromFoundry matches aliases and expands env", () => {
	process.env.QUENCH_TEST_KEY = "abc";
	const sepolia = findChain("sepolia")!;
	expect(rpcFromFoundry(sepolia, { sepolia: "https://x/${QUENCH_TEST_KEY}" })?.url).toBe("https://x/abc");
	expect(rpcFromFoundry(sepolia, { "11155111": "https://y" })?.url).toBe("https://y");
	expect(rpcFromFoundry(sepolia, { mainnet: "https://z" })).toBeUndefined();
	expect(() => rpcFromFoundry(sepolia, { sepolia: "https://x/${QUENCH_MISSING}" })).toThrow(/QUENCH_MISSING/);
});

test("redact hides keys", () => {
	expect(redact("https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnopqrstuvwxyz")).toBe("https://eth-mainnet.g.alchemy.com/v2/…");
	expect(redact("https://rpc.example?key=1")).toBe("https://rpc.example/?…");
});

test("lanAddresses excludes loopback, private ranges first", async () => {
	const { lanAddresses } = await import("../src/server.ts");
	const addrs = lanAddresses();
	expect(addrs).not.toContain("127.0.0.1");
	for (const a of addrs) expect(a).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
});

describe("RPC resolution", () => {
	test("--rpc, then foundry.toml, then the saved QUENCH_RPC_<id>, then the public RPC", async () => {
		const { startAnvil } = await import("./helpers.ts");
		const { resolveChain } = await import("../src/chain.ts");
		const a = await startAnvil();
		const b = await startAnvil();
		try {
			process.env.QUENCH_RPC_31337 = a.url;
			delete process.env.QUENCH_UNSET_RPC;
			expect(await resolveChain({ chain: "31337" })).toMatchObject({ rpcUrl: a.url, rpcSource: "saved" });
			expect(await resolveChain({ chain: "31337", endpoints: { anvil: b.url } })).toMatchObject({ rpcUrl: b.url, rpcSource: "foundry" });
			// a foundry.toml entry that needs an unset variable falls through to the saved RPC
			expect(await resolveChain({ chain: "31337", endpoints: { anvil: "${QUENCH_UNSET_RPC}" } })).toMatchObject({ rpcUrl: a.url, rpcSource: "saved" });
			expect(await resolveChain({ chain: "31337", rpc: b.url })).toMatchObject({ rpcUrl: b.url, rpcSource: "flag" });
			delete process.env.QUENCH_RPC_31337;
			expect(resolveChain({ chain: "31337", endpoints: { anvil: "${QUENCH_UNSET_RPC}" } })).rejects.toThrow(/QUENCH_UNSET_RPC/);
		} finally {
			delete process.env.QUENCH_RPC_31337;
			a.stop();
			b.stop();
		}
	}, 30_000);
});
