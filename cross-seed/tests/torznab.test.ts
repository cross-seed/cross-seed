import { expect, it } from "vitest";
import xml2js from "xml2js";
import { parseTorznabResults } from "../src/torznab.js";

it.each(["", ' isPermaLink="false"'])(
	"keeps GUID text for RSS cursors with %s",
	async (attrs) => {
		const xml: unknown =
			await xml2js.parseStringPromise(`<rss><channel><item>
 <title>Example</title><guid${attrs}>stable-id</guid><link>https://example.org/file</link>
 <size>42</size><pubDate>Tue, 15 Dec 2026 00:00:00 +0800</pubDate>
 </item></channel></rss>`);
		expect(
			parseTorznabResults(
				xml as Parameters<typeof parseTorznabResults>[0],
				1,
			)[0].guid,
		).toBe("stable-id");
	},
);
