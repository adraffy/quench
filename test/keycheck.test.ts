// Checking an API key, against a local stand-in for Etherscan and Blockscout (helpers' startKeyApi).

import { afterAll, beforeAll, expect, test } from "bun:test";
import { checkKey } from "../src/keycheck.ts";
import { GOOD_ETHERSCAN, GOOD_BLOCKSCOUT, startKeyApi } from "./helpers.ts";

let keys: ReturnType<typeof startKeyApi>;
beforeAll(() => {
	keys = startKeyApi();
});
afterAll(() => keys.stop());

test("Etherscan: works (with what's left), or isn't recognized", async () => {
	expect(await checkKey("etherscan", GOOD_ETHERSCAN)).toEqual({ status: "ok", message: "works: 99,978 of 100,000 calls left today" });
	expect(await checkKey("etherscan", "ABCDEFGHIJ0000000000")).toEqual({ status: "rejected", message: "Etherscan doesn't recognize this key" });
});

test("Blockscout: works, isn't recognized, or its plan leaves the chain out", async () => {
	expect(await checkKey("blockscout", GOOD_BLOCKSCOUT)).toEqual({ status: "ok", message: "works on Ethereum: 98,000 credits left" });
	expect((await checkKey("blockscout", "proapi_nobodyknows")).status).toBe("rejected");
	const base = await checkKey("blockscout", GOOD_BLOCKSCOUT, 8453);
	expect(base.status).toBe("refused");
	expect(base.message).toContain("on Base: Featured chain 8453 requires one of the following plans");
	// in a header, so it's not in a URL that could be logged
	expect(keys.requests.filter((r) => r.includes("/blockscout/")).join()).not.toContain("proapi_");
});

test("no clear answer: said so, without the key", async () => {
	expect(await checkKey("etherscan", "RATELIMITED000000000")).toEqual({ status: "unchecked", message: "Etherscan answered: Max rate limit reached" });
	expect(await checkKey("blockscout", "proapi_brokenserver")).toEqual({ status: "unchecked", message: "Blockscout answered: HTTP 500" });
	const was = process.env.QUENCH_KEY_API;
	process.env.QUENCH_KEY_API = "http://127.0.0.1:1";
	try {
		expect(await checkKey("etherscan", GOOD_ETHERSCAN)).toEqual({ status: "unchecked", message: "couldn't reach Etherscan" });
	} finally {
		process.env.QUENCH_KEY_API = was;
	}
});
