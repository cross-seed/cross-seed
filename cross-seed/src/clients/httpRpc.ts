import { createHash, randomBytes } from "crypto";
import { Readable } from "stream";
import Deserializer from "xmlrpc/lib/deserializer.js";
import { serializeMethodCall } from "xmlrpc/lib/serializer.js";
import type { RpcTransport } from "./scgi.js";

export interface HttpRpcClientOptions {
	url: string;
	username?: string;
	password?: string;
	headers?: Record<string, string>;
}

export interface DigestChallenge {
	realm: string;
	nonce: string;
	opaque?: string;
	qop?: string;
	algorithm?: string;
	stale?: boolean;
}

const md5 = (value: string): string =>
	createHash("md5").update(value).digest("hex");

const quote = (value: string): string =>
	`"${value.replace(/([\\"])/g, "\\$1")}"`;

export function parseDigestChallenge(
	header: string | null,
): DigestChallenge | null {
	if (!header) return null;
	const scheme = header.match(/(?:^|,\s*)Digest\s+/i);
	if (!scheme || scheme.index === undefined) return null;

	let params = header.slice(scheme.index + scheme[0].length);
	const nextScheme = params.search(
		/,\s*(?:Basic|Bearer|Negotiate|NTLM|Digest)\s+/i,
	);
	if (nextScheme !== -1) params = params.slice(0, nextScheme);

	const values: Record<string, string> = {};
	const pattern = /([a-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/gi;
	for (const param of params.matchAll(pattern)) {
		const value = param[2] ?? param[3] ?? "";
		values[param[1].toLowerCase()] = value.replace(/\\(.)/g, "$1");
	}

	if (!values.realm || !values.nonce) return null;
	return {
		realm: values.realm,
		nonce: values.nonce,
		opaque: values.opaque,
		qop: values.qop,
		algorithm: values.algorithm,
		stale: values.stale?.toLowerCase() === "true",
	};
}

export function createDigestAuthorization(
	challenge: DigestChallenge,
	{
		username,
		password,
		method,
		uri,
		body,
		cnonce = randomBytes(8).toString("hex"),
		nc = "00000001",
	}: {
		username: string;
		password: string;
		method: string;
		uri: string;
		body: string;
		cnonce?: string;
		nc?: string;
	},
): string {
	const algorithm = (challenge.algorithm ?? "MD5").toUpperCase();
	if (algorithm !== "MD5" && algorithm !== "MD5-SESS") {
		throw new Error(
			`Unsupported HTTP Digest algorithm: ${challenge.algorithm}`,
		);
	}

	const offeredQop =
		challenge.qop
			?.split(",")
			.map((value) => value.trim().toLowerCase())
			.filter(Boolean) ?? [];
	const qop = offeredQop.includes("auth")
		? "auth"
		: offeredQop.includes("auth-int")
			? "auth-int"
			: undefined;
	if (challenge.qop && !qop) {
		throw new Error(`Unsupported HTTP Digest qop: ${challenge.qop}`);
	}

	let ha1 = md5(`${username}:${challenge.realm}:${password}`);
	if (algorithm === "MD5-SESS") {
		ha1 = md5(`${ha1}:${challenge.nonce}:${cnonce}`);
	}
	const ha2 = md5(
		qop === "auth-int"
			? `${method.toUpperCase()}:${uri}:${md5(body)}`
			: `${method.toUpperCase()}:${uri}`,
	);
	const response = qop
		? md5(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
		: md5(`${ha1}:${challenge.nonce}:${ha2}`);

	const fields = [
		`username=${quote(username)}`,
		`realm=${quote(challenge.realm)}`,
		`nonce=${quote(challenge.nonce)}`,
		`uri=${quote(uri)}`,
		`response=${quote(response)}`,
		`algorithm=${algorithm === "MD5-SESS" ? "MD5-sess" : "MD5"}`,
	];
	if (challenge.opaque !== undefined) {
		fields.push(`opaque=${quote(challenge.opaque)}`);
	}
	if (qop) {
		fields.push(`qop=${qop}`, `nc=${nc}`, `cnonce=${quote(cnonce)}`);
	}
	return `Digest ${fields.join(", ")}`;
}

function normalizeTransportError(error: unknown): Error {
	if (!(error instanceof Error)) return new Error(String(error));
	const cause = error.cause;
	if (
		!("code" in error) &&
		cause &&
		typeof cause === "object" &&
		"code" in cause
	) {
		const message =
			cause instanceof Error && cause.message
				? `${error.message}: ${cause.message}`
				: error.message;
		return Object.assign(new Error(message), {
			code: String(cause.code),
			cause,
		});
	}
	return error;
}

export function createHttpRpcClient(
	options: HttpRpcClientOptions,
): RpcTransport {
	const endpoint = new URL(options.url);
	const digestUri = `${endpoint.pathname}${endpoint.search}`;
	const requestHeaders: Record<string, string> = {
		"Content-Type": "text/xml",
		Accept: "text/xml",
		"Accept-Charset": "UTF8",
		...(options.headers ?? {}),
	};
	const credentials =
		options.username && options.password
			? { username: options.username, password: options.password }
			: null;
	const basicAuth = credentials
		? `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`
		: undefined;

	return {
		methodCall(method, params, callback) {
			let payload: string;
			try {
				payload = serializeMethodCall(method, params);
			} catch (error) {
				callback(error, undefined);
				return;
			}

			const run = async (): Promise<unknown> => {
				let authorization = basicAuth;

				for (let attempt = 0; attempt < 3; attempt++) {
					const headers = { ...requestHeaders };
					if (authorization) headers.Authorization = authorization;

					let response: Response;
					try {
						response = await fetch(options.url, {
							method: "POST",
							headers,
							body: payload,
						});
					} catch (error) {
						throw normalizeTransportError(error);
					}

					if (response.status === 401 && credentials) {
						const challenge = parseDigestChallenge(
							response.headers.get("www-authenticate"),
						);
						if (challenge && (attempt === 0 || challenge.stale)) {
							await response.body?.cancel().catch(() => {});
							authorization = createDigestAuthorization(
								challenge,
								{
									...credentials,
									method: "POST",
									uri: digestUri,
									body: payload,
								},
							);
							continue;
						}
					}

					if (!response.ok) {
						await response.body?.cancel().catch(() => {});
						throw new Error(
							`HTTP ${response.status} ${response.statusText} from rTorrent at ${endpoint.origin}${endpoint.pathname}`,
						);
					}

					const body = Buffer.from(await response.arrayBuffer());
					return new Promise<unknown>((resolve, reject) => {
						new Deserializer().deserializeMethodResponse(
							Readable.from([body]),
							(error, value) => {
								if (error) {
									reject(
										error instanceof Error
											? error
											: new Error(
													"XML-RPC response parsing failed",
												),
									);
								} else resolve(value);
							},
						);
					});
				}

				throw new Error(
					`HTTP 401 Unauthorized from rTorrent at ${endpoint.origin}${endpoint.pathname}`,
				);
			};

			run().then(
				(value) => callback(null, value),
				(error) => callback(error, undefined),
			);
		},
	};
}
