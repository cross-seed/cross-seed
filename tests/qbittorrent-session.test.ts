import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import QBittorrent from "../src/clients/QBittorrent.js";
import { initializeLogger } from "../src/logger.js";

function client() {
	return new QBittorrent(
		"http://user:pass@localhost:8080",
		"test-client",
		0,
		false,
	);
}

function inventoryResponse(...cookies: string[]) {
	const headers = new Headers();
	for (const cookie of cookies) headers.append("Set-Cookie", cookie);
	return Response.json([], { headers });
}

describe("qBittorrent WebUI session reuse", () => {
	beforeAll(() => {
		initializeLogger({ verbose: false });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it.each([
		[undefined, "SID=fresh"],
		["QBT_SID_8080=stale", "QBT_SID_8080=fresh"],
	])(
		"adopts a successful response's session (sent %j)",
		async (initial, replacement) => {
			const qb = client();
			qb.cookie = initial;
			const fetchMock = vi
				.fn<(url: string, init: RequestInit) => Promise<Response>>()
				.mockResolvedValueOnce(
					inventoryResponse(
						"unrelated=discard",
						replacement + "; Path=/; HttpOnly",
					),
				)
				.mockResolvedValueOnce(
					inventoryResponse("SID=; Max-Age=0", "unrelated=discard"),
				)
				.mockResolvedValueOnce(inventoryResponse());
			vi.stubGlobal("fetch", fetchMock);

			for (let i = 0; i < 3; i++)
				await expect(qb.getAllTorrentInfo()).resolves.toEqual([]);

			expect(
				fetchMock.mock.calls.map(([url, init]) => [
					new URL(url).pathname,
					new Headers(init.headers).get("Cookie"),
				]),
			).toEqual([
				["/api/v2/torrents/info", initial ?? null],
				["/api/v2/torrents/info", replacement],
				["/api/v2/torrents/info", replacement],
			]);
		},
	);

	it("ignores a replacement from a late response to an older request", async () => {
		const qb = client();
		qb.cookie = "SID=stale";
		let resolveLate!: (response: Response) => void;
		const late = new Promise<Response>((resolve) => {
			resolveLate = resolve;
		});
		const fetchMock = vi
			.fn()
			.mockReturnValueOnce(late)
			.mockResolvedValueOnce(inventoryResponse("SID=current"))
			.mockResolvedValueOnce(inventoryResponse());
		vi.stubGlobal("fetch", fetchMock);

		const first = qb.getAllTorrentInfo();
		await qb.getAllTorrentInfo();
		resolveLate(inventoryResponse("SID=late"));
		await first;
		await qb.getAllTorrentInfo();

		expect(
			new Headers(fetchMock.mock.calls[2][1].headers).get("Cookie"),
		).toBe("SID=current");
	});

	it("authenticates and retries after a 403", async () => {
		vi.useFakeTimers();
		const qb = client();
		qb.cookie = "SID=stale";
		const fetchMock = vi
			.fn<(url: string, init: RequestInit) => Promise<Response>>()
			.mockResolvedValueOnce(
				new Response(null, {
					status: 403,
					headers: { "Set-Cookie": "SID=rejected" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(null, {
					status: 204,
					headers: { "Set-Cookie": "SID=renewed; Path=/" },
				}),
			)
			.mockResolvedValueOnce(new Response("v5.3.1"))
			.mockResolvedValueOnce(inventoryResponse());
		vi.stubGlobal("fetch", fetchMock);

		const pending = expect(qb.getAllTorrentInfo()).resolves.toEqual([]);
		await vi.runAllTimersAsync();
		await pending;

		expect(
			fetchMock.mock.calls.map(([url, init]) => [
				new URL(url).pathname,
				new Headers(init.headers).get("Cookie"),
			]),
		).toEqual([
			["/api/v2/torrents/info", "SID=stale"],
			["/api/v2/auth/login", null],
			["/api/v2/app/version", "SID=renewed"],
			["/api/v2/torrents/info", "SID=renewed"],
		]);
	});
});
