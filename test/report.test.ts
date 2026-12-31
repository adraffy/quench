// Download → Report: the Markdown document of a deployment, from what the server gives the page.

import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Address } from "viem";
import type { AppContext } from "../src/app.ts";
import { createContext } from "../src/app.ts";
import type { SelectorEntry } from "../src/selectors.ts";
import { selectorsOf } from "../src/selectors.ts";
import { startServer } from "../src/server.ts";
import type { ContractInfo, PrepareInput, PrepareResult, Session, StorageLayout } from "../ui/api.ts";
import type { ReportInput } from "../ui/lib/report.ts";
import { reportMarkdown } from "../ui/lib/report.ts";
import { EXAMPLE, startAnvil, tempProject } from "./helpers.ts";

let anvil: Awaited<ReturnType<typeof startAnvil>>;
let project: ReturnType<typeof tempProject>;
let ctx: AppContext;
let server: ReturnType<typeof startServer>;
let me: Address;

const api = async <T,>(path: string, body?: unknown): Promise<T> => {
	const res = await fetch(new URL(path, server.url), { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
	expect(res.status).toBe(200);
	return (await res.json()) as T;
};

async function report(name: string, input: Partial<PrepareInput> = {}, extra: Partial<ReportInput> = {}) {
	const contract = (await api<ContractInfo[]>("/api/contracts")).find((c) => c.name === name)!;
	const q = `contract=${encodeURIComponent(contract.id)}`;
	const [preview, detail, entries, storage, session] = await Promise.all([
		api<PrepareResult>("/api/prepare", { contract: contract.id, args: [], from: me, ...input }),
		api<Pick<ReportInput, "abi" | "docs">>(`/api/contract?${q}`),
		api<SelectorEntry[]>("/api/selectors"),
		api<StorageLayout>(`/api/storage?${q}`),
		api<Session>("/api/session"),
	]);
	const text = reportMarkdown({ contract, preview, ...detail, selectors: selectorsOf(entries, contract.id), storage, chain: session.chain, explorer: () => undefined, date: new Date("2026-12-31T12:00:00Z"), ...extra });
	// every table's rows have as many columns as its head
	for (const block of text.trim().split("\n\n").filter((b) => b.startsWith("|"))) {
		const columns = block.split("\n").map((l) => l.replace(/\\\|/g, "").split("|").length);
		if (new Set(columns).size > 1) throw new Error(`uneven table:\n${block}`);
	}
	expect(text).not.toMatch(/undefined|\[object/);
	return { text, preview, contract };
}

beforeAll(async () => {
	anvil = await startAnvil();
	project = tempProject(EXAMPLE);
	ctx = await createContext({ cwd: project.dir, rpc: anvil.url, quiet: true });
	me = ctx.anvil!.accounts[0]!;
	server = startServer(ctx, { port: 0 });
}, 60_000);
afterAll(() => {
	server?.stop();
	ctx?.cleanup();
	anvil?.stop();
	project?.cleanup();
});

test("the deployment, its arguments, and everything in the contract", async () => {
	const { text, preview } = await report("Token", { args: ["A | `B`", "TKN", "18", "1.5 ether", me] }, { usd: 2000, explorer: (_, a) => `https://scan.test/${a}` });
	expect(preview.errors).toEqual([]);
	expect(text).toStartWith("# Token v1\n");
	expect(text).toContain("2026-12-31 12:00 UTC, before the transaction");
	expect(text).toContain(`- **Predicted address**: [\`${preview.predictedAddress}\`](https://scan.test/${preview.predictedAddress})`);
	expect(text).toContain(`- **Salt**: \`${preview.salt}\``);
	expect(text).toMatch(/- \*\*Cost\*\*: .*Ξ.*\$/);
	expect(text).toContain("`` A \\| `B` ``");
	expect(text).toContain("`1500000000000000000`");
	expect(text).toContain(preview.argsEncoded!);
	expect(text).toMatch(/\| `transfer\(address \w+, uint256 \w+\) → bool` \| `0xa9059cbb` \|/);
	expect(text).toMatch(/\| `Transfer\(address indexed \w+, address indexed \w+, uint256 \w+\)` \| `0xddf252ad[0-9a-f]{56}` \|/);
	expect(text).toContain("| `IERC20` | `0x36372b07` | `src/interfaces/IERC20.sol` |");
	expect(text).toContain("## Storage\n\n| Variable | Type | Slot |");
});

test("a contract with no arguments leaves their section out", async () => {
	const { text } = await report("CounterFactory", { method: "create3" }, { storage: { error: "forge inspect failed" } });
	expect(text).toContain("- **Method**: CREATE3");
	expect(text).toContain("- **ENS**: not nameable");
	expect(text).not.toContain("## Constructor arguments");
	expect(text).toContain("The layout couldn't be read: forge inspect failed");
});

test("behind a proxy: the implementation and the initializer call, by name", async () => {
	const box = await api<ContractInfo[]>("/api/contracts").then((cs) => cs.find((c) => c.name === "Box")!);
	const impl = await api<PrepareResult>("/api/prepare", { contract: box.id, args: [], from: me, label: "BoxImpl" });
	const hash = await ctx.chain.client.request({ method: "eth_sendTransaction", params: [{ from: me, to: impl.tx!.to!, data: impl.tx!.data }] } as never);
	await ctx.chain.client.waitForTransactionReceipt({ hash });
	const call = (await api<Pick<ReportInput, "abi">>(`/api/contract?contract=${encodeURIComponent(box.id)}`)).abi.find((x) => x.type === "function" && x.name === "initialize") as unknown as { inputs: { type: string }[] };
	const args = call.inputs.map((p) => (p.type === "address" ? me : "7"));
	for (const owner of [undefined, me]) {
		const { text, preview } = await report("Box", { proxy: { implementation: impl.predictedAddress!, owner, initializer: "initialize", args } });
		expect(preview.errors).toEqual([]);
		expect(text).toContain(`- **Implementation**: \`${impl.predictedAddress}\``);
		expect(text).toContain("## Initializer\n\n`initialize(");
		expect(text).toContain(`| \`${me}\` |`);
		expect(text).not.toContain("## Constructor arguments");
		expect(text.includes("**Proxy's owner**")).toBe(owner !== undefined);
	}
});
