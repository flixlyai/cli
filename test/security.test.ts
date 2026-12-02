import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { CliError, createClient, main, newState, parseArgs, runResume } from "../src/cli.mjs";

describe("public client security boundaries", () => {
  it("runs when invoked through an installed command symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "flixly-cli-bin-"));
    try {
      const bin = join(dir, "flixly");
      symlinkSync(new URL("../src/cli.mjs", import.meta.url), bin);
      const result = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Flixly CLI");
      expect(result.stderr).toBe("");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("shows command help without requiring generation arguments", () => {
    expect(parseArgs(["generate", "--help"])).toEqual({ command: "generate", options: { help: true } });
  });

  it("does not follow redirects on authenticated API calls", async () => {
    let request: RequestInit | undefined;
    const client = createClient({
      baseUrl: "https://www.flixly.ai", apiKey: "flx_fixture_key",
      fetchImpl: async (_url: string, init: RequestInit) => {
        request = init;
        return new Response(JSON.stringify({ models: [] }));
      },
    });
    await client.listModels(true);
    expect(request?.redirect).toBe("error");
    expect(request?.headers).toMatchObject({ Authorization: "Bearer flx_fixture_key" });
  });

  it("never forwards account authorization when downloading media", async () => {
    let request: RequestInit | undefined;
    const client = createClient({
      baseUrl: "https://www.flixly.ai", apiKey: "flx_fixture_key",
      fetchImpl: async (_url: string, init: RequestInit) => {
        request = init;
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
      },
    });
    await client.download("https://cdn.flixly.ai/example.png");
    expect(request?.headers).toBeUndefined();
    expect(request?.redirect).toBe("error");
    await expect(client.download("file:///etc/passwd")).rejects.toThrow(/HTTPS/);
    await expect(client.download("http://untrusted.example/image.png")).rejects.toThrow(/HTTPS/);
    await expect(client.download("https://user:password@example.com/image.png")).rejects.toThrow(/HTTPS/);
  });

  it("redacts a credential echoed by an API error", async () => {
    const key = "flx_fixture_key";
    const lines: string[] = [];
    const result = await main(["account"], { FLIXLY_API_KEY: key }, {
      client: { account: async () => { throw new CliError("API error echoed " + key); } },
      log: (line: string) => lines.push(line),
    });
    expect(result).toBe(1);
    expect(lines.join("\n")).toContain("[REDACTED]");
    expect(lines.join("\n")).not.toContain(key);
  });

  it("refuses to poll a state file against a different API host", async () => {
    const state = { ...newState("fingerprint", "https://www.flixly.ai", { model: "fixture", prompt: "fixture" }), phase: "processing", id: "fixture-task" };
    await expect(runResume({
      options: {}, client: { baseUrl: "https://different.example" }, store: { load: () => state },
    })).rejects.toThrow(/different API URL/);
  });
});
