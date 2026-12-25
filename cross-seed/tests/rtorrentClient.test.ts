import { createHash } from "crypto";
import { createServer } from "http";
import type { AddressInfo } from "net";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import RTorrent from "../src/clients/RTorrent.js";
import { initializeLogger } from "../src/logger.js";

type MethodCallCallback = (err: unknown, data: unknown) => void;

function md5(value: string): string {
	return createHash("md5").update(value).digest("hex");
}

function parseDigestAuthorization(
	header: string | undefined,
): Record<string, string> | null {
	if (!header?.startsWith("Digest ")) return null;
	const values: Record<string, string> = {};
	for (const match of header
		.slice("Digest ".length)
		.matchAll(/([a-z0-9_-]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gi)) {
		values[match[1].toLowerCase()] = (match[2] ?? match[3] ?? "").replace(
			/\\(.)/g,
			"$1",
		);
	}
	return values;
}

function downloadListXml(infoHash = "abc123"): string {
	return `<?xml version="1.0"?><methodResponse><params><param><value><array><data><value><string>${infoHash}</string></value></data></array></value></param></params></methodResponse>`;
}

function newRTorrent(): RTorrent {
	return new RTorrent("http://localhost:8080/RPC2", "test-client", 0, false);
}

function stubMethodCall(
	client: RTorrent,
	implementation: (
		method: string,
		args: unknown[],
		callback: MethodCallCallback,
	) => void,
) {
	client.client = { methodCall: implementation };
}

describe("RTorrent methodCallP retries", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	beforeAll(() => {
		initializeLogger({ verbose: false });
	});

	it("retries after a transient RPC failure and succeeds", async () => {
		let calls = 0;
		const client = newRTorrent();
		stubMethodCall(client, (_method, _args, callback) => {
			calls++;
			if (calls === 1) {
				callback(
					Object.assign(new Error("socket hang up"), {
						code: "ECONNRESET",
					}),
					undefined,
				);
				return;
			}
			callback(null, ["abc123"]);
		});

		const pending = client.isTorrentInClient("abc123");
		await vi.runAllTimersAsync();
		const result = await pending;

		if (!result.isOk()) throw new Error("expected an Ok result");
		expect(result.unwrap()).toBe(true);
		expect(calls).toBe(2);
	});

	it("gives up after exhausting retries on a connection that never succeeds", async () => {
		let calls = 0;
		const client = newRTorrent();
		stubMethodCall(client, (_method, _args, callback) => {
			calls++;
			callback(
				Object.assign(new Error("socket hang up"), {
					code: "ECONNRESET",
				}),
				undefined,
			);
		});

		const pending = client.isTorrentInClient("abc123");
		await vi.runAllTimersAsync();
		const result = await pending;

		expect(result.isErr()).toBe(true);
		expect(calls).toBe(4); // 1 initial attempt + 3 retries
	});

	it.each([
		Object.assign(new Error("Could not find info-hash."), {
			faultCode: -501,
			faultString: "Could not find info-hash.",
		}),
		new TypeError("unexpected client bug"),
		{ faultCode: -501, faultString: "Unknown method" },
	])("does not retry permanent or unexpected failures: %s", async (error) => {
		const client = newRTorrent();
		const methodCall = vi.fn(
			(_method, _args, callback: MethodCallCallback) => {
				callback(error, undefined);
			},
		);
		stubMethodCall(client, methodCall);

		const result = await client.isTorrentInClient("abc123");

		expect(result.isErr()).toBe(true);
		expect(methodCall).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("RTorrent HTTP authentication", () => {
	const username = "user";
	const password = "secret";
	const realm = "ruTorrent";
	const nonce = "test-nonce";
	const opaque = "test-opaque";

	beforeAll(() => {
		initializeLogger({ verbose: false });
	});

	it("authenticates with an HTTP Digest challenge from ruTorrent's httprpc", async () => {
		const authorizations: Array<string | undefined> = [];
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				authorizations.push(req.headers.authorization);
				const auth = parseDigestAuthorization(
					req.headers.authorization,
				);
				const validDigest =
					auth &&
					auth.username === username &&
					auth.realm === realm &&
					auth.nonce === nonce &&
					auth.uri === req.url &&
					auth.qop === "auth" &&
					auth.response ===
						md5(
							`${md5(`${username}:${realm}:${password}`)}:${nonce}:${auth.nc}:${auth.cnonce}:${auth.qop}:${md5(`POST:${req.url}`)}`,
						);

				if (!validDigest) {
					res.writeHead(401, {
						"WWW-Authenticate": `Digest realm="${realm}", qop="auth", algorithm=MD5, nonce="${nonce}", opaque="${opaque}"`,
						"Content-Type": "text/html",
					});
					res.end(
						"<html><head><title>Login</title></head><body>Unauthorized</body></html>",
					);
					return;
				}

				res.writeHead(200, { "Content-Type": "text/xml" });
				res.end(downloadListXml());
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;

		try {
			const client = new RTorrent(
				`http://${username}:${password}@127.0.0.1:${port}/rutorrent/plugins/httprpc/action.php`,
				"test-client",
				0,
				false,
			);
			const result = await client.isTorrentInClient("abc123");

			if (!result.isOk()) {
				throw new Error(
					`expected an Ok result, got: ${String(result.unwrapErr())}`,
				);
			}
			expect(result.unwrap()).toBe(true);
			expect(authorizations).toHaveLength(2);
			expect(authorizations[1]).toMatch(/^Digest /);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("keeps HTTP Basic authentication working", async () => {
		const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
		const authorizations: Array<string | undefined> = [];
		const server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				authorizations.push(req.headers.authorization);
				if (req.headers.authorization !== expected) {
					res.writeHead(401, {
						"WWW-Authenticate": 'Basic realm="ruTorrent"',
					});
					res.end("Unauthorized");
					return;
				}
				res.writeHead(200, { "Content-Type": "text/xml" });
				res.end(downloadListXml());
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const { port } = server.address() as AddressInfo;

		try {
			const client = new RTorrent(
				`http://${username}:${password}@127.0.0.1:${port}/RPC2`,
				"test-client",
				0,
				false,
			);
			const result = await client.isTorrentInClient("abc123");

			if (!result.isOk()) {
				throw new Error(
					`expected an Ok result, got: ${String(result.unwrapErr())}`,
				);
			}
			expect(result.unwrap()).toBe(true);
			expect(authorizations).toEqual([expected]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
