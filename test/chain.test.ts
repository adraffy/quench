import { describe, expect, test } from "bun:test";
import { findChain, isLocalRpc, NAMED_CHAINS, redact, rpcFromFoundry } from "../src/chain.ts";

describe("findChain", () => {
	test.each([
		["1", 1],
		["mainnet", 1],
		["ethereum", 1],
		["Base", 8453],
		["arb", 42161],
		["arbitrum", 42161],
		["optimism", 10],
		["linea", 59144],
		["polygon", 137],
		["celo", 42220],
		["sepolia", 11155111],
		["base-sepolia", 84532],
		["arbitrum-sepolia", 421614],
		["optimism-sepolia", 11155420],
		["linea-sepolia", 59141],
		["polygon-amoy", 80002],
		["celo-sepolia", 11142220],
		[8453, 8453],
		["100", 100], // any chain viem knows, by id
	] as const)("%p → %p", (ref, id) => {
		expect(findChain(ref)?.id).toBe(id);
	});

	test.each(["nope", "eth", "op-sepolia", "arbitrum-one", "baseSepolia", "gnosis"])("%p isn't a name", (ref) => {
		expect(findChain(ref)).toBeUndefined();
	});

	test("--help lists every name", () => {
		const help = Bun.spawnSync(["bun", "src/cli.ts", "--help"]).stdout.toString().replace(/\s+/g, " ");
		for (const { names } of NAMED_CHAINS) for (const n of names) expect(help).toMatch(new RegExp(`[ (]${n}[ ,;.)]`));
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

test("a node on this machine (polled every 100ms, not viem's 4s)", () => {
	for (const url of ["http://127.0.0.1:8545", "http://localhost:8545/", "http://[::1]:8545", "ws://127.0.0.2:8546"]) expect(isLocalRpc(url)).toBe(true);
	for (const url of ["https://eth.llamarpc.com", "http://192.168.1.20:8545", "not a url"]) expect(isLocalRpc(url)).toBe(false);
});
