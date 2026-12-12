import { afterEach, expect, it, vi } from "vitest";
import { trpcClient } from "./trpc";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("lets the UI read daemon status while Health is still checking services", async () => {
  let finish!: (response: Response) => void;
  const health = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const requests: string[] = [];
  vi.stubGlobal("fetch", (input: string) => {
    const url = new URL(input, "http://localhost");
    const path = url.pathname.split("/").pop()!;
    requests.push(path);
    if (path.includes("health.get")) return health;
    const result = { result: { data: null } };
    return Response.json(url.searchParams.has("batch") ? [result] : result);
  });
  const pending = trpcClient.health.get.query({ includeDatabase: false });
  const recovery = trpcClient.settings.recovery.query();
  try {
    await vi.waitFor(() => expect(requests).toContain("settings.recovery"), {
      timeout: 500,
    });
    await expect(recovery).resolves.toBeNull();
  } finally {
    finish(Response.json({ result: { data: { problems: [] } } }));
    await Promise.allSettled([pending, recovery]);
  }
});
