/** An error with a message meant for the user; printed without a stack trace. */
export class QuenchError extends Error {
	override name = "QuenchError";
}
