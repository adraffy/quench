import { describe, expect, test } from "bun:test";
import type { AbiParameter, Address } from "viem";
import type { Chain } from "viem";
import { base, baseSepolia, foundry, mainnet, sepolia } from "viem/chains";
import type { Context } from "../src/deploy.ts";
import type { Resolver } from "../src/ens.ts";
import { ensHome, resolveNames } from "../src/ens.ts";
import { coerceValue, looksLikeName, ValueError } from "../src/values.ts";

const VITALIK: Address = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

const fake: Resolver = async (name) =>
	name === "vitalik.eth" ? { name, address: VITALIK, via: "Ethereum" } : { name, address: null, via: "Ethereum" };

describe("looksLikeName", () => {
	test("names, not hex", () => {
		expect(looksLikeName("vitalik.eth")).toBe(true);
		expect(looksLikeName(" nick.eth ")).toBe(true);
		expect(looksLikeName("0xabc.eth")).toBe(true);
		expect(looksLikeName(VITALIK)).toBe(false);
		expect(looksLikeName("0x")).toBe(false);
		expect(looksLikeName("eth")).toBe(false);
		expect(looksLikeName(5)).toBe(false);
	});
	test("an unresolved name is an error that says so", () => {
		expect(() => coerceValue({ name: "owner", type: "address" }, "vitalik.eth")).toThrow("ENS name");
	});
});

describe("resolveNames", () => {
	const params: AbiParameter[] = [
		{ name: "owner", type: "address" },
		{ name: "label", type: "string" },
		{ name: "payees", type: "address[]" },
		{ name: "cfg", type: "tuple", components: [{ name: "admin", type: "address" }, { name: "n", type: "uint256" }] } as AbiParameter,
	];

	test("replaces names in address slots only", async () => {
		const out = await resolveNames(params, ["vitalik.eth", "vitalik.eth", ["vitalik.eth", VITALIK], { admin: "vitalik.eth", n: "1" }], fake);
		expect(out).toEqual([VITALIK, "vitalik.eth", [VITALIK, VITALIK], { admin: VITALIK, n: "1" }]);
	});

	test("tuples as arrays", async () => {
		const out = await resolveNames([params[3]!], [["vitalik.eth", "2"]], fake);
		expect(out).toEqual([[VITALIK, "2"]]);
	});

	test("a name with no address fails at its path", async () => {
		const err = await resolveNames(params, [VITALIK, "", [VITALIK, "nobody.eth"], { admin: VITALIK, n: "1" }], fake).catch((e) => e);
		expect(err).toBeInstanceOf(ValueError);
		expect((err as ValueError).path).toBe("payees[1]");
		expect((err as Error).message).toContain("nobody.eth has no address");
	});

	test("leaves the wrong number of args for coerceArgs to report", async () => {
		expect(await resolveNames(params, ["vitalik.eth"], fake)).toEqual(["vitalik.eth"]);
	});
});

describe("ensHome", () => {
	const ctx = (chain: Chain, extra: Partial<Context> = {}) => ({ chain: { chain }, ...extra }) as unknown as Context;

	test("Ethereum and Sepolia ask for the ETH address", () => {
		expect(ensHome(ctx(mainnet))).toEqual({ home: mainnet, coinTypes: [60n] });
		expect(ensHome(ctx(sepolia))).toEqual({ home: sepolia, coinTypes: [60n] });
	});

	test("an L2 asks Ethereum for its own address, then the default EVM one", () => {
		const r = ensHome(ctx(base));
		expect(r.home.id).toBe(1);
		expect(r.coinTypes).toEqual([0x80000000n | 8453n, 0x80000000n]);
	});

	test("other testnets use Ethereum too", () => {
		const r = ensHome(ctx(baseSepolia));
		expect(r.home.id).toBe(1);
		expect(r.coinTypes).toEqual([0x80000000n | 84532n, 0x80000000n]);
	});

	test("anvil uses Ethereum addresses", () => {
		expect(ensHome(ctx(foundry))).toEqual({ home: mainnet, coinTypes: [60n] });
		const anvil = { url: "", fork: null, forkBlock: null, spawned: true, accounts: [] };
		expect(ensHome(ctx(foundry, { anvil }))).toEqual({ home: mainnet, coinTypes: [60n] });
	});
});

describe("primary names", () => {
	test("the endpoint rejects a bad address", async () => {
		const { startAnvil, tempProject } = await import("./helpers.ts");
		const { startApp } = await import("../src/app.ts");
		const anvil = await startAnvil();
		const project = tempProject();
		const app = await startApp({ cwd: project.dir, rpc: anvil.url, port: 0, quiet: true });
		try {
			const res = await fetch(`http://127.0.0.1:${app.server.port}/api/ens/name?address=nope`, { headers: { authorization: `Bearer ${app.server.token}` } });
			expect(res.status).toBe(400);
		} finally {
			await app.server.stop();
			app.ctx.cleanup();
			anvil.stop();
			project.cleanup();
		}
	}, 60_000);
});
