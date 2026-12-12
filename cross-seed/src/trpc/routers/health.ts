import { z } from "zod";
import { getDaemonRecovery } from "../../daemonRecovery.js";
import { authedProcedure, router } from "../index.js";
import { collectDbDiagnostics } from "../../diagnostics/db.js";
import { collectProblems } from "../../problems.js";
import { Label, logger } from "../../logger.js";

export const healthRouter = router({
	get: authedProcedure
		.input(z.object({ includeDatabase: z.boolean() }).optional())
		.query(async ({ input }) => {
			try {
				const [problems, db] = await Promise.all([
					getDaemonRecovery()
						? Promise.resolve([
								{
									id: "daemon:recovery",
									severity: "error" as const,
									summary:
										"Cross-seed is paused until its settings are repaired",
									details: getDaemonRecovery()!.message,
								},
							])
						: collectProblems(),
					// The sidebar polls for problems only. dbstat scans the entire database.
					input?.includeDatabase === false
						? null
						: collectDbDiagnostics(),
				]);
				return { problems, diagnostics: { db } };
			} catch (error) {
				const message =
					error instanceof Error
						? error.message
						: String(error ?? "");
				logger.error({
					label: Label.SERVER,
					message: `Failed to collect health information: ${message}`,
				});
				throw new Error(
					`Failed to collect health information: ${message}`,
				);
			}
		}),
});
