import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import QBittorrent from "../src/clients/QBittorrent.js";
import { Decision, InjectionResult } from "../src/constants.js";
import { initializeLogger } from "../src/logger.js";
import type { Metafile } from "../src/parseTorrent.js";
import { getRuntimeConfig, setRuntimeConfig } from "../src/runtimeConfig.js";
import { resultOf } from "../src/Result.js";
import type { Searchee } from "../src/searchee.js";

beforeAll(() => {
	initializeLogger({ verbose: false });
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function buildClient(version: string) {
	const capture: { form?: FormData } = {};
	const qb = new QBittorrent(
		"http://user:pass@localhost:8080",
		"localhost:8080",
		1,
		false,
	);
	const fetchMock = vi
		.fn<(url: string, init: RequestInit) => Response>()
		.mockImplementation(() => new Response(version));
	vi.stubGlobal("fetch", fetchMock);
	vi.spyOn(qb, "isTorrentInClient").mockResolvedValue(resultOf(false));
	vi.spyOn(qb, "getTorrentInfo").mockResolvedValue({
		hash: "new",
	} as NonNullable<Awaited<ReturnType<QBittorrent["getTorrentInfo"]>>>);
	vi.spyOn(qb, "addTorrent").mockImplementation((formData) => {
		capture.form = formData;
		return Promise.resolve();
	});
	return { qb, capture, fetchMock };
}

async function injectWith(version: string) {
	setRuntimeConfig({
		...getRuntimeConfig(),
		skipRecheck: true,
		linkCategory: "",
	});
	const { qb, capture, fetchMock } = buildClient(version);
	const newTorrent = {
		infoHash: "new",
		files: [],
		getFileSystemSafeName: () => "new",
		encode: () => new Uint8Array([1]),
	} as unknown as Metafile;
	const searchee = { infoHash: "old", files: [] } as unknown as Searchee;
	const result = await qb.inject(
		newTorrent,
		searchee,
		Decision.MATCH_SIZE_ONLY,
		{
			onlyCompleted: false,
			destinationDir: "/tmp",
		},
	);
	expect(result).toBe(InjectionResult.SUCCESS);
	expect(fetchMock).toHaveBeenCalledTimes(1);
	const [[url, init]] = fetchMock.mock.calls;
	expect(new URL(url).pathname).toBe("/api/v2/app/version");
	expect(new Headers(init.headers).has("Cookie")).toBe(false);
	if (!capture.form) throw new Error("addTorrent was not called");
	return capture.form;
}

describe("qBittorrent inject skip-recheck field", () => {
	it.each(["v5.3.0", "v5.3.1.1", "v5.3.1beta1"])(
		"sends seedMode on %s",
		async (version) => {
			const form = await injectWith(version);
			expect(form.has("seedMode")).toBe(true);
			expect(form.has("skip_checking")).toBe(false);
			expect(form.get("seedMode")).toBe("true");
		},
	);

	it("keeps skip_checking before 5.3.0", async () => {
		const form = await injectWith("v5.2.0");
		expect(form.has("skip_checking")).toBe(true);
		expect(form.has("seedMode")).toBe(false);
		expect(form.get("skip_checking")).toBe("true");
	});
});
