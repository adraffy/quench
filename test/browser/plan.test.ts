import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Page, skipBrowser } from "./page.ts";
import { injectWallet, startChain, startQuench } from "./setup.ts";

const T = 60_000;

describe.skipIf(skipBrowser)("a plan in the page, with a browser wallet", () => {
	let chain: Awaited<ReturnType<typeof startChain>>;
	let q: Awaited<ReturnType<typeof startQuench>>;
	let page: Page;

	beforeAll(async () => {
		chain = await startChain();
		q = await startQuench({ rpc: chain.url, plan: "example.ts" });
		page = await Page.open(q.url);
		await injectWallet(page, chain);
	}, T);
	afterAll(async () => {
		try {
			page?.close();
		} finally {
			await q?.stop();
			chain?.stop();
		}
	});

	test("reviewed, run until a signature is refused, resumed after a reload, recorded", async () => {
		await page.click("Connect wallet", { in: "header" });
		await page.see("Execute · 5 transactions", { in: "Summary" });
		await page.fill("symbol", "BRW");
		await page.see("BRW", { in: "#unit-token" });

		// two signed, the third refused: the run stops there, and says so
		await page.evaluate("window.__wallet.signs = 2");
		await page.click(/^Execute/, { in: "Summary" });
		await page.see("Failed at fund (#4)", { in: "Run" });
		await page.see("rejected in the wallet 2 transactions were sent", { in: "Run" });
		expect(q.ctx.store.latest("Token")?.args[1]).toBe("BRW");
		expect(q.ctx.store.latest("Registry")).toBeUndefined();

		// the page is reloaded; the two aren't sent again
		await page.reload();
		await injectWallet(page, chain, { connected: true });
		await page.click(/^Back to the plan/);
		await page.click("Resume · 3 transactions", { in: "Summary" });
		await page.see("Done · 3 transactions sent", { in: "Run" });
		const sent = await page.evaluate<number>(`window.__wallet.requests.filter((m) => m === "eth_sendTransaction").length`);
		expect(sent).toBe(3);
		for (const label of ["Token", "Vault", "Registry"]) expect(q.ctx.store.latest(label)?.version).toBe(1);

		await page.click(/^Back to the plan/);
		// done: the deploys would be reused, and only the calls made again
		await page.see("Execute · 2 transactions", { in: "Summary" });

		// a deployment's arguments are listed, without the picker's form to put them in
		await page.click(/^Deployments/, { in: "header" });
		await page.click("Token v1", { in: "table" });
		await page.see(/symbol_ string BRW/, { in: "[role=dialog]" });
		await page.gone("Use these arguments");
	}, T);
});
