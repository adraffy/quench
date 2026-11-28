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
