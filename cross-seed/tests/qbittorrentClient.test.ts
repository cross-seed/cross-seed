import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import QBittorrent from "../src/clients/QBittorrent.js";
import { initializeLogger } from "../src/logger.js";

function brokenBodyResponse(status = 200): Response {
	// simulates a response whose headers arrive successfully but whose body
	// stream errors out mid-read (e.g. qBittorrent's embedded HTTP server
	// closing the socket while the body is still being sent - observed in
	// production as "TypeError: terminated" / "SocketError: other side
	// closed").
	const body = new ReadableStream({
		start(controller) {
			controller.error(new TypeError("terminated"));
		},
	});
	return new Response(body, { status });
}

beforeAll(() => {
	initializeLogger({ verbose: false });
});

describe("QBittorrent request retries", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("retries when the response body fails to read after a successful fetch", async () => {
		const fetchMock = vi.fn();
		// POST /auth/login
		fetchMock.mockResolvedValueOnce(
			new Response("Ok.", {
				status: 200,
				headers: { "set-cookie": "SID=test-session" },
			}),
		);
		// first POST /app/version: headers arrive, body read fails
		fetchMock.mockResolvedValueOnce(brokenBodyResponse());
		// retry succeeds
		fetchMock.mockResolvedValueOnce(new Response("4.6.0", { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);

		const client = new QBittorrent(
			"http://user:pass@localhost:8282",
			"test-client",
			0,
			false,
		);

		await expect(client.login()).resolves.toBeUndefined();

		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("gives up and returns undefined after the body read keeps failing past the retry budget", async () => {
		const fetchMock = vi.fn();
		fetchMock.mockResolvedValueOnce(
			new Response("Ok.", {
				status: 200,
				headers: { "set-cookie": "SID=test-session" },
			}),
		);
		// every /app/version attempt fails to read its body (a fresh broken
		// stream each time, since a Response's body can only be read once)
		fetchMock.mockImplementation(() =>
			Promise.resolve(brokenBodyResponse()),
		);
		vi.stubGlobal("fetch", fetchMock);

		const client = new QBittorrent(
			"http://user:pass@localhost:8282",
			"test-client",
			0,
			false,
		);

		await expect(client.login()).rejects.toThrow(
			"Unable to retrieve version",
		);
	}, 15_000);
});

describe("QBittorrent version discovery", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	function client() {
		return new QBittorrent(
			"http://localhost:8282/proxy/test-path",
			"test-client",
			0,
			false,
		);
	}

	it("shares version discovery between concurrent operations and caches it for the adapter", async () => {
		let resolveVersion!: (response: Response) => void;
		const version = new Promise<Response>((resolve) => {
			resolveVersion = resolve;
		});
		const fetchMock = vi.fn((url: string) =>
			url.endsWith("/app/version")
				? version
				: Promise.resolve(new Response(null, { status: 204 })),
		);
		vi.stubGlobal("fetch", fetchMock);
		const qb = client();
		const pending = Promise.all([
			qb.recheckTorrent("first"),
			qb.recheckTorrent("second"),
		]);

		expect(
			fetchMock.mock.calls.map(([url]) => url.split("/api/v2")[1]),
		).toEqual(["/app/version"]);
		resolveVersion(new Response("v5.3.1"));
		await pending;
		await qb.recheckTorrent("third");

		expect(
			fetchMock.mock.calls.map(([url]) => url.split("/api/v2")[1]),
		).toEqual([
			"/app/version",
			"/torrents/stop",
			"/torrents/stop",
			"/torrents/recheck",
			"/torrents/recheck",
			"/torrents/stop",
			"/torrents/recheck",
		]);
	});

	it.each([
		[404, "v5.3.1"],
		[200, ""],
		[200, "v5.3.1 invalid"],
	])(
		"rejects an unusable version response (%i, %j) and lets a later operation retry",
		async (status, body) => {
			const fetchMock = vi
				.fn<(url: string) => Promise<Response>>()
				.mockResolvedValueOnce(new Response(body, { status }))
				.mockResolvedValueOnce(new Response("v4.6.0"))
				.mockImplementation(() =>
					Promise.resolve(new Response(null, { status: 204 })),
				);
			vi.stubGlobal("fetch", fetchMock);
			const qb = client();

			await expect(qb.recheckTorrent("first")).rejects.toThrow(
				"Unable to retrieve version from /app/version",
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			await qb.recheckTorrent("second");
			expect(
				fetchMock.mock.calls.map(([url]) => url.split("/api/v2")[1]),
			).toEqual([
				"/app/version",
				"/app/version",
				"/torrents/pause",
				"/torrents/recheck",
			]);
		},
	);

	it("recovers a forbidden version request without recursively discovering the version", async () => {
		vi.useFakeTimers();
		const fetchMock = vi
			.fn<(url: string) => Promise<Response>>()
			.mockResolvedValueOnce(new Response(null, { status: 403 }))
			.mockResolvedValueOnce(
				new Response(null, {
					status: 204,
					headers: { "Set-Cookie": "SID=renewed" },
				}),
			)
			.mockResolvedValueOnce(new Response("v5.3.1"))
			.mockImplementation(() =>
				Promise.resolve(new Response(null, { status: 204 })),
			);
		vi.stubGlobal("fetch", fetchMock);

		const pending = client().recheckTorrent("first");
		await vi.runAllTimersAsync();
		await pending;

		expect(
			fetchMock.mock.calls.map(([url]) => url.split("/api/v2")[1]),
		).toEqual([
			"/app/version",
			"/auth/login",
			"/app/version",
			"/torrents/stop",
			"/torrents/recheck",
		]);
	});
});
