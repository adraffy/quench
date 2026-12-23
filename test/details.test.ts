// A deployment's details: what it was deployed with, by name, and filling the form with it again.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import type { PrepareInput } from "../src/deploy.ts";
import { finalize, prepare } from "../src/deploy.ts";
import { deploymentDetails } from "../src/details.ts";
import { startServer } from "../src/server.ts";
import type { ContractInfo, Deployment, DeploymentDetails } from "../ui/api.ts";
import { formValues, refill } from "../ui/lib/reuse.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

const SHAPES = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
contract Shapes {
    enum Size { S, M, L }
    struct Item { address who; Size size; uint8[] marks; }
    constructor(Item memory one, Item[] memory many, bytes memory data, bool on) payable {}
}
`;

describe("a deployment's details", () => {
	let anvil: Awaited<ReturnType<typeof startAnvil>>;
	let project: ReturnType<typeof tempProject>;
	let ctx: AppContext;
	let server: ReturnType<typeof startServer>;
	let from: Address;

	const send = async (tx: { to: Address | null; data: Hex; value: bigint | string }) => {
		const hash = (await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from, ...(tx.to ? { to: tx.to } : {}), data: tx.data, value: `0x${BigInt(tx.value).toString(16)}` }] } as never)) as Hex;
		await ctx.chain.client.waitForTransactionReceipt({ hash });
		return hash;
	};
	const deploy = async (input: Omit<PrepareInput, "from">) => {
		const p = await prepare(ctx, { ...input, from });
		expect(p.result.errors).toEqual([]);
		return finalize(ctx, p.prepared!, await send(p.prepared!.tx));
	};
	const get = async <T,>(path: string) => {
		const res = await fetch(new URL(path, server.url), { headers: { authorization: `Bearer ${server.token}` } });
		return { status: res.status, data: (await res.json()) as T };
	};
	/** What the page works out for a record, from what the server gives it. */
	const again = async (label: string, version = 1) => {
		const [details, contracts, records] = await Promise.all([
			get<DeploymentDetails>(`/api/deployment?label=${label}&version=${version}`),
			get<ContractInfo[]>("/api/contracts"),
			get<Deployment[]>("/api/deployments"),
		]);
		const d = records.data.find((r) => r.label === label && r.version === version)!;
		return { details: details.data, d, contracts: contracts.data, records: records.data, refill: refill(d, details.data, contracts.data, records.data) };
	};

	beforeAll(async () => {
		anvil = await startAnvil();
		project = tempProject(EXAMPLE);
		writeFileSync(join(project.dir, "src", "Shapes.sol"), SHAPES);
		ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
		from = ctx.anvil!.accounts[0]!;
		server = startServer(ctx, { port: 0 });
	}, 60_000);
	afterAll(() => {
		server?.stop();
		ctx?.cleanup();
		anvil?.stop();
		project?.cleanup();
	});

	test("structs, lists, enums and ether: decoded by name, and the form's values encode the same", async () => {
		const item = { who: from, size: "L", marks: ["1", "2"] };
		const r = await deploy({ contract: "Shapes", args: [item, [item, { ...item, size: 0, marks: [] }], "0x1234", true], value: "5" });
		const a = await again("Shapes");
		expect(a.details.ctor!.encoded).toBe(r.argsEncoded!);
		expect(a.details.ctor!.params!.map((p) => `${p.type} ${p.name}`)).toEqual(["tuple one", "tuple[] many", "bytes data", "bool on"]);
		expect(a.details.ctor!.params![0]!.components![1]).toEqual({ name: "size", type: "uint8", members: ["S", "M", "L"] });
		expect(a.details.value).toBe("5");
		const filled = a.refill as Exclude<typeof a.refill, { why: string } | undefined>;
		expect(filled.fill).toEqual({
			args: [{ who: from, size: "2", marks: ["1", "2"] }, [{ who: from, size: "2", marks: ["1", "2"] }, { who: from, size: "0", marks: [] }], "0x1234", true],
			label: "",
			version: "",
			value: "5",
		});
		const p = await prepare(ctx, { contract: filled.contract.id, args: filled.fill.args, value: filled.fill.value, label: "Other", from });
		expect(p.result.argsEncoded).toBe(r.argsEncoded!);
	}, 60_000);

	test("another label is kept; a constructor that changed, or a contract that's gone, says so", async () => {
		const { details, d, contracts, records } = await again("Shapes");
		expect(refill({ ...d, label: "Mine" }, details, contracts, records)).toMatchObject({ fill: { label: "Mine" } });
		const changed = contracts.map((c) => (c.name === "Shapes" ? { ...c, ctor: { ...c.ctor!, inputs: c.ctor!.inputs.slice(1) } } : c));
		expect(refill(d, details, changed, records)).toEqual({ why: "Shapes's constructor takes other arguments in this build" });
		expect(refill(d, details, contracts.filter((c) => c.name !== "Shapes"), records)).toEqual({ why: "Shapes isn't in the build anymore" });
	}, 60_000);

	test("a proxy: the initializer's arguments and its own, before and after an upgrade", async () => {
		const impl = await deploy({ contract: "Box", label: "BoxImpl" });
		await deploy({ contract: "Box", proxy: { implementation: impl.address, args: [from, "42"] } });
		const check = async () => {
			const a = await again("Box");
			expect(a.details.initializer).toMatchObject({ signature: "initialize(address,uint256)", args: [from, "42"] });
			expect(a.details.ctor!.params!.map((p) => p.type)).toEqual(["address", "bytes"]);
			expect(a.details.ctor!.args).toEqual([impl.address, a.details.initializer!.encoded]);
			expect(a.refill).toMatchObject({ contract: { name: "Box" }, fill: { args: [], label: "", proxy: { on: true, mode: "new", kind: "erc1967", initializer: "initialize(address,uint256)", args: [from, "42"] } } });
			return a;
		};
		expect((await check()).details.initializer!.params!.map((p) => p.name)).toEqual(["owner_", "value_"]);
		const next = await deploy({ contract: "BoxV2", label: "BoxImpl" });
		const up = await prepare(ctx, { contract: "BoxV2", upgrade: { label: "Box", implementation: next.address }, from });
		expect(up.result.errors).toEqual([]);
		await finalize(ctx, up.prepared!, await send(up.prepared!.tx));
		await check(); // still Box, though the proxy now points at BoxV2

		// an upgrade that drops the initializer: the recorded signature still decodes it, without names
		const r = ctx.store.get("Box", 1)!;
		const dropped = deploymentDetails({ ...r, abi: r.abi.filter((x) => x.type !== "function") }, ctx.contracts).initializer!;
		expect([dropped.args, dropped.params!.map((p) => p.name)]).toEqual([[from, 42n], ["", ""]]);
	}, 60_000);

	test("an ownable proxy: its owner is filled in too; with nothing called, there's nothing to fill", async () => {
		const { address: implementation } = ctx.store.get("BoxImpl", 1)!;
		await deploy({ contract: "Box", label: "Owned", proxy: { implementation, owner: from, args: [from, "7"] } });
		const a = await again("Owned");
		expect(a.details.ctor!.params!.map((p) => p.type)).toEqual(["address", "address", "bytes"]);
		expect(a.refill).toMatchObject({ contract: { name: "Box" }, fill: { label: "Owned", proxy: { kind: "ownable", owner: from, args: [from, "7"] } } });
		await deploy({ contract: "Box", label: "Bare", proxy: { implementation, initializer: "" } });
		const bare = await again("Bare");
		expect([bare.details.initializer, bare.refill]).toEqual([undefined, undefined]);
	}, 60_000);

	test("an import whose arguments aren't known, and a record that doesn't exist", async () => {
		const { argsEncoded: _, ...r } = ctx.store.get("Shapes", 1)!;
		const details = deploymentDetails({ ...r, args: [] }, ctx.contracts);
		expect(details.ctor).toBeUndefined();
		// an ABI that doesn't fit what was encoded: the values as recorded, unnamed
		const odd = deploymentDetails({ ...ctx.store.get("Shapes", 1)!, abi: [] }, ctx.contracts).ctor!;
		expect(odd.params).toBeUndefined();
		expect(odd.args).toHaveLength(4);
		expect(await get("/api/deployment?label=Nope&version=1")).toEqual({ status: 404, data: { error: "no record of Nope v1" } });
	});
});

test("formValues: structs by position or by name, and renamed fields", () => {
	const was = [{ name: "p", type: "tuple", components: [{ name: "x", type: "uint256" }, { name: "", type: "bool" }] }];
	const now = [{ name: "q", type: "tuple", components: [{ name: "left", type: "uint256" }, { name: "", type: "bool" }] }];
	expect(formValues(now, was, [["7", true]])).toEqual([{ left: "7", "1": true }]);
	expect(formValues(now, was, [{ x: 7, "1": false }])).toEqual([{ left: "7", "1": false }]);
	expect(formValues(now, [{ name: "p", type: "uint256" }], ["7"])).toBeUndefined();
});
