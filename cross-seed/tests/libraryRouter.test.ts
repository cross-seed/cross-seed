import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "../src/trpc/index.js";

const TEST_ROOT = await mkdtemp(
	join(tmpdir(), "cross-seed-library-router-tests-"),
);

type LibraryRouterEnv = {
	db: typeof import("../src/db.js").db;
	appRouter: typeof import("../src/trpc/routers/index.js").appRouter;
	inventory: typeof import("../src/libraryInventory.js");
};

async function createLibraryRouterEnv(): Promise<LibraryRouterEnv> {
	const configDir = await mkdtemp(join(TEST_ROOT, "config-"));
	process.env.CONFIG_DIR = configDir;
	vi.resetModules();

	const { db } = await import("../src/db.js");
	const { createAppDirHierarchy, getDefaultRuntimeConfig } =
		await import("../src/configuration.js");
	const { setRuntimeConfig } = await import("../src/runtimeConfig.js");
	setRuntimeConfig({
		...getDefaultRuntimeConfig(),
		dataDirs: ["/media"],
		useClientTorrents: false,
	});
	const { appRouter } = await import("../src/trpc/routers/index.js");
	const inventory = await import("../src/libraryInventory.js");

	createAppDirHierarchy();
	await db.migrate.latest();

	return { db, appRouter, inventory };
}

function createCaller(env: LibraryRouterEnv) {
	return env.appRouter.createCaller({
		user: { id: 1, username: "tester" },
		setSession: vi.fn(),
		deleteSession: vi.fn(),
	} as unknown as Context);
}

describe.sequential("library router", () => {
	let env: LibraryRouterEnv;

	beforeEach(async () => {
		env = await createLibraryRouterEnv();
	});

	afterEach(async () => {
		await env.db.destroy();
	});

	it("separates disabled indexers from failures and retries", async () => {
		const { collectIndexerProblems, IndexerStatus } =
			await import("../src/indexers.js");
		const { insertIndexer } =
			await import("../src/services/indexerService.js");
		const { stats } = createCaller(env);
		await expect(stats.getOverview()).resolves.toMatchObject({
			totalIndexers: 0,
			enabledIndexers: 0,
			disabledIndexers: 0,
			unhealthyIndexers: 0,
		});
		const disabled = await insertIndexer({
			url: "https://disabled.example/api",
			apikey: "example",
			enabled: false,
		});
		await env.db("indexer").where({ id: disabled.id }).update({
			search_cap: false,
			status: IndexerStatus.UNKNOWN_ERROR,
		});
		await expect(stats.getOverview()).resolves.toMatchObject({
			totalIndexers: 1,
			enabledIndexers: 0,
			disabledIndexers: 1,
			healthyIndexers: 0,
			unhealthyIndexers: 0,
		});
		expect((await collectIndexerProblems()).map((p) => p.id)).toEqual([
			"indexer:none-enabled",
			`indexer:disabled:${disabled.id}`,
		]);

		const limited = await insertIndexer({
			url: "https://limited.example/api",
			apikey: "example",
			enabled: true,
		});
		await env
			.db("indexer")
			.where({ id: limited.id })
			.update({
				search_cap: true,
				status: IndexerStatus.RATE_LIMITED,
				retry_after: Date.now() + 60_000,
			});
		await expect(stats.getOverview()).resolves.toMatchObject({
			totalIndexers: 2,
			enabledIndexers: 1,
			disabledIndexers: 1,
			healthyIndexers: 0,
			unhealthyIndexers: 1,
			allIndexersHealthy: false,
		});
		expect((await collectIndexerProblems()).map((p) => p.id)).toEqual([
			`indexer:disabled:${disabled.id}`,
			`indexer:rate-limited:${limited.id}`,
		]);
		await env
			.db("indexer")
			.where({ enabled: true })
			.update({ retry_after: 1 });
		await expect(stats.getOverview()).resolves.toMatchObject({
			healthyIndexers: 1,
			unhealthyIndexers: 0,
			allIndexersHealthy: true,
		});
	});

	it("lists active inventory items with optional file details", async () => {
		const dataSourceKey =
			env.inventory.createDataLibrarySourceKey("/media/show");
		const dataItem = {
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			sourceKey: dataSourceKey,
			path: "/media/show",
			name: "Show",
			title: "Show S01",
			files: [
				{
					name: "episode.mkv",
					path: "show/episode.mkv",
					length: 100,
				},
			],
			length: 100,
			contentFingerprint: "data-fingerprint",
		};
		await env.inventory.syncLibraryItems({
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			itemsToUpsert: [dataItem],
			filesToUpsert: env.inventory.createLibraryFileInputs(dataItem),
			now: 1_000,
		});
		await env.inventory.syncLibraryItems({
			source: env.inventory.LibraryItemSource.CLIENT,
			sourceInstance: "client-a",
			itemsToUpsert: [
				{
					source: env.inventory.LibraryItemSource.CLIENT,
					sourceInstance: "client-a",
					sourceKey: env.inventory.createClientLibrarySourceKey({
						clientHost: "client-a",
						infoHash: "hash-a",
					}),
					clientHost: "client-a",
					infoHash: "hash-a",
					name: "Client Show",
					title: "Client Show S01",
					files: [],
					length: 200,
				},
			],
			now: 1_500,
		});

		const result = await createCaller(env).library.listItems({
			source: env.inventory.LibraryItemSource.DATA,
			includeFiles: true,
		});

		expect(result).toMatchObject({
			total: 1,
			limit: 50,
			offset: 0,
			sourceCounts: [
				{
					source: env.inventory.LibraryItemSource.DATA,
					count: 1,
				},
				{
					source: env.inventory.LibraryItemSource.CLIENT,
					count: 1,
				},
			],
			items: [
				{
					source: env.inventory.LibraryItemSource.DATA,
					sourceInstance: "/media",
					sourceKey: dataSourceKey,
					path: "/media/show",
					name: "Show",
					title: "Show S01",
					length: 100,
					contentFingerprint: "data-fingerprint",
					fileCount: 1,
					files: [
						{
							path: "show/episode.mkv",
							name: "episode.mkv",
							length: 100,
						},
					],
				},
			],
		});
		expect(result.items[0].lastSeenAt).toBe("1970-01-01T00:00:01.000Z");
		await expect(
			createCaller(env).stats.getOverview(),
		).resolves.toMatchObject({ indexedItems: 2, totalSearchees: 0 });
		await env.inventory.markLibraryItemsMissingBySourceKeys([
			dataSourceKey,
		]);
		await expect(
			createCaller(env).stats.getOverview(),
		).resolves.toMatchObject({ indexedItems: 1, totalSearchees: 0 });
	});

	it("paginates library items with a stable cursor", async () => {
		const items = ["/media/a", "/media/b", "/media/c"].map((path) => ({
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			sourceKey: env.inventory.createDataLibrarySourceKey(path),
			path,
			name: path.split("/").at(-1) ?? path,
			title: "Same Title",
			files: [],
			length: 100,
		}));
		await env.inventory.syncLibraryItems({
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			itemsToUpsert: items,
			now: 1_000,
		});

		const firstPage = await createCaller(env).library.listItems({
			limit: 2,
			sortBy: "title",
			sortDirection: "asc",
		});

		expect(firstPage.items.map((item) => item.sourceKey)).toEqual([
			items[0].sourceKey,
			items[1].sourceKey,
		]);
		expect(firstPage.nextCursor).toEqual(expect.any(String));

		const secondPage = await createCaller(env).library.listItems({
			limit: 2,
			cursor: firstPage.nextCursor,
			sortBy: "title",
			sortDirection: "asc",
		});

		expect(secondPage.items.map((item) => item.sourceKey)).toEqual([
			items[2].sourceKey,
		]);
		expect(secondPage.nextCursor).toBeNull();
	});

	it("returns the latest scan status with active inventory counts", async () => {
		const item = {
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			sourceKey: env.inventory.createDataLibrarySourceKey("/media/show"),
			path: "/media/show",
			name: "Show",
			title: "Show S01",
			files: [
				{
					name: "episode.mkv",
					path: "show/episode.mkv",
					length: 100,
				},
			],
			length: 100,
		};
		await env.inventory.syncLibraryItems({
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			itemsToUpsert: [item],
			filesToUpsert: env.inventory.createLibraryFileInputs(item),
			now: 1_000,
		});
		await env.inventory.syncLibraryItems({
			source: env.inventory.LibraryItemSource.DATA,
			sourceInstance: "/media",
			sourceKeysSeen: [item.sourceKey],
			now: 2_000,
		});

		const statuses = await createCaller(env).library.getScanStatuses({
			source: env.inventory.LibraryItemSource.DATA,
		});

		expect(statuses).toMatchObject([
			{
				source: env.inventory.LibraryItemSource.DATA,
				sourceInstance: "/media",
				status: env.inventory.LibraryScanStatus.SUCCEEDED,
				startedAt: "1970-01-01T00:00:02.000Z",
				finishedAt: "1970-01-01T00:00:02.000Z",
				error: null,
				itemsSeen: 1,
				itemsUpserted: 0,
				itemsRemoved: 0,
				activeItems: 1,
				activeFiles: 1,
			},
		]);
		const { getRuntimeConfig, setRuntimeConfig } =
			await import("../src/runtimeConfig.js");
		setRuntimeConfig({ ...getRuntimeConfig(), dataDirs: [] });
		await expect(
			createCaller(env).library.getScanStatuses(),
		).resolves.toEqual([]);
	});
});
