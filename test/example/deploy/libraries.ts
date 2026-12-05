// A plan that deploys a library and a contract that links it. From the quench repo:
//   bun run try test/example/deploy/libraries.ts --anvil --dry
import { plan } from "quench";

export default plan()
	// a library goes to salt 0 (where forge script puts it): the same address on every chain
	.deploy("stats", "Stats")
	// Ledger calls Stats: it's linked to the Stats above, found at its salt-0 address
	.deploy("ledger", "Ledger", [250])
	.call("record", async ({ ledger }) => {
		await ledger.add(1000n);
		await ledger.add(3000n);
	})
	.compute("average", ({ ledger }) => ledger.average());
