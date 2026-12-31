import { describe, expect, it } from "vitest";
import xml2js from "xml2js";
import { parseTorznabResults } from "../src/torznab.js";

const PAGE = "https://tracker.example/torrents/1";
const DOWNLOAD = "https://tracker.example/api?t=get&amp;id=1&amp;apikey=key";
const DOWNLOAD_URL = "https://tracker.example/api?t=get&id=1&apikey=key";
const MAGNET = "magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
const TORRENT_TYPE = "application/x-bittorrent";
const MAGNET_TYPE = "application/x-bittorrent;x-scheme-handler/magnet";

async function parseLink(elements: string): Promise<string> {
	const xml = (await xml2js.parseStringPromise(`<rss><channel><item>
		<title>Example</title>
		<guid>1</guid>
		${elements}
		<size>42</size>
		<pubDate>Tue, 15 Dec 2026 00:00:00 +0000</pubDate>
	</item></channel></rss>`)) as Parameters<typeof parseTorznabResults>[0];
	return parseTorznabResults(xml, 1)[0].link;
}

function enclosure(url: string, type: string): string {
	return `<enclosure url="${url}" length="0" type="${type}" />`;
}

describe("torznab download link", () => {
	it("prefers the torrent enclosure over a link to a web page", async () => {
		expect(
			await parseLink(
				`<link>${PAGE}</link>${enclosure(DOWNLOAD, TORRENT_TYPE)}`,
			),
		).toBe(DOWNLOAD_URL);
	});

	it("uses the enclosure when there is no link", async () => {
		expect(await parseLink(enclosure(DOWNLOAD, TORRENT_TYPE))).toBe(
			DOWNLOAD_URL,
		);
	});

	it("skips a magnet enclosure in favor of a torrent enclosure", async () => {
		expect(
			await parseLink(
				`<link>${PAGE}</link>${enclosure(MAGNET, MAGNET_TYPE)}${enclosure(DOWNLOAD, TORRENT_TYPE)}`,
			),
		).toBe(DOWNLOAD_URL);
	});

	it.each([
		["there is no enclosure", ""],
		["the enclosure is a magnet", enclosure(MAGNET, MAGNET_TYPE)],
		["the enclosure is an nzb", enclosure(DOWNLOAD, "application/x-nzb")],
		["the enclosure has no url", enclosure("", TORRENT_TYPE)],
		["the enclosure has no attributes", "<enclosure />"],
	])("falls back to the link when %s", async (_, element) => {
		expect(await parseLink(`<link>${PAGE}</link>${element}`)).toBe(PAGE);
	});
});
