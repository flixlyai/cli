import { describe, expect, it } from "vitest";
import {
  CliError,
  EXIT,
  checkSpendCap,
  decideNextAction,
  decideResumeAction,
  estimateFromCatalog,
  main,
  mapApiError,
  newState,
  outputFileName,
  parseArgs,
  requestFingerprint,
  resolveBaseUrl,
  runGenerate,
  runResume,
} from "../src/cli.mjs";

// No network, no disk: every IO dependency is replaced by an in-memory fake.

const BASE = "https://www.flixly.ai";
const BODY = { model: "flux-dev", prompt: "a red bicycle" };
const CATALOG = {
  models: [{ id: "flux-dev", name: "FLUX dev", type: "image", estimated_credit_range: { minimum: 2, maximum: 6 }, pricing_basis: "range" }],
};

type State = Record<string, unknown> | null;

function memoryStore(initial: State = null) {
  let state: State = initial ? JSON.parse(JSON.stringify(initial)) : null;
  const saves: string[] = [];
  return {
    path: "memory",
    load: () => (state ? JSON.parse(JSON.stringify(state)) : null),
    save: (next: Record<string, unknown>) => {
      state = JSON.parse(JSON.stringify(next));
      saves.push(String(next.phase));
    },
    get current() {
      return state;
    },
    saves,
  };
}

function fakeClient(script: {
  submit?: () => unknown;
  statuses?: Array<Record<string, unknown> | CliError>;
}) {
  const calls = { submit: 0, poll: 0, download: 0, models: 0 };
  const statuses = [...(script.statuses ?? [])];
  return {
    calls,
    listModels: async () => {
      calls.models += 1;
      return CATALOG;
    },
    account: async () => ({}),
    submit: async () => {
      calls.submit += 1;
      return script.submit ? script.submit() : { id: "task1", status: "processing", output_url: null, credits_charged: 6 };
    },
    getGeneration: async (id: string) => {
      calls.poll += 1;
      const next = statuses.length > 1 ? statuses.shift()! : statuses[0];
      if (next instanceof CliError) throw next;
      return { id, ...next };
    },
    download: async () => {
      calls.download += 1;
      return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
    },
  };
}

const quiet = { sleep: async () => {}, log: () => {} };
const files: Record<string, number> = {};
const writeFile = (file: string, bytes: Uint8Array) => {
  files[file] = bytes.length;
};
const GEN_OPTIONS = { ...BODY, maxCredits: 10, out: "/tmp/out", timeout: 60 };

describe("parseArgs", () => {
  it("parses commands and both --flag value and --flag=value forms", () => {
    expect(parseArgs(["generate", "--model", "flux-dev", "--prompt=a cat", "--max-credits", "8", "--no-wait"])).toEqual({
      command: "generate",
      options: { model: "flux-dev", prompt: "a cat", maxCredits: 8, noWait: true },
    });
  });

  it("refuses an API key on the command line", () => {
    expect(() => parseArgs(["models", "--api-key", "flx_live_x"])).toThrow(/FLIXLY_API_KEY/);
  });

  it("requires a spending decision for a paid generate, but not for a dry run", () => {
    expect(() => parseArgs(["generate", "--model", "m", "--prompt", "p"])).toThrow(/--max-credits/);
    expect(parseArgs(["generate", "--model", "m", "--prompt", "p", "--dry-run"]).options.dryRun).toBe(true);
    expect(parseArgs(["generate", "--model", "m", "--prompt", "p", "--yes"]).options.yes).toBe(true);
  });

  it("rejects bad values with a usage exit code", () => {
    for (const argv of [
      ["frobnicate"],
      ["generate", "--model", "m", "--prompt", "p", "--max-credits", "-1"],
      ["quote", "--model", "m", "--prompt", "p", "--input", "[1]"],
      ["status"],
      ["models", "--unknown"],
      ["models", "--json=1"],
    ]) {
      try {
        parseArgs(argv);
        throw new Error(`accepted ${argv.join(" ")}`);
      } catch (error) {
        expect(error).toBeInstanceOf(CliError);
        expect((error as CliError).exitCode).toBe(EXIT.USAGE);
      }
    }
  });

  it("parses --input as a JSON object", () => {
    expect(parseArgs(["quote", "--model", "m", "--prompt", "p", "--input", '{"aspect_ratio":"16:9"}']).options.input).toEqual({
      aspect_ratio: "16:9",
    });
  });
});

describe("resolveBaseUrl", () => {
  it("defaults to production and accepts https or loopback http only", () => {
    expect(resolveBaseUrl(undefined)).toBe(BASE);
    expect(resolveBaseUrl("http://localhost:3000/")).toBe("http://localhost:3000");
    expect(() => resolveBaseUrl("http://example.com")).toThrow(/https/);
    expect(() => resolveBaseUrl("https://user:pw@example.com")).toThrow(/credentials/);
  });
});

describe("request fingerprint and resume decisions", () => {
  const fp = requestFingerprint(BODY, BASE);

  it("is stable across key order and changes with the request", () => {
    expect(requestFingerprint({ prompt: BODY.prompt, model: BODY.model }, BASE)).toBe(fp);
    expect(requestFingerprint({ ...BODY, prompt: "other" }, BASE)).not.toBe(fp);
    expect(requestFingerprint(BODY, "http://localhost:3000")).not.toBe(fp);
  });

  it("does not store the prompt text, only its hash", () => {
    const state = newState(fp, BASE, BODY);
    expect(JSON.stringify(state)).not.toContain(BODY.prompt);
  });

  const at = (phase: string, extra: Record<string, unknown> = {}) => ({ ...newState(fp, BASE, BODY), phase, id: "task1", ...extra });

  it.each([
    [null, "submit"],
    [at("submitting", { id: null }), "unknown-outcome"],
    [at("submitted"), "poll"],
    [at("processing"), "poll"],
    [at("completed"), "download"],
    [at("downloaded"), "done"],
    [at("rejected"), "submit"],
    [at("failed"), "done"],
  ])("same request in phase %#  → %s", (state, action) => {
    expect(decideNextAction(state, fp).action).toBe(action);
  });

  it("resubmits an unknown outcome only when forced", () => {
    expect(decideNextAction(at("submitting", { id: null }), fp, { forceResubmit: true }).action).toBe("submit");
  });

  it("will not clobber another unfinished job, but replaces a finished one", () => {
    expect(decideNextAction(at("processing"), "other").action).toBe("conflict");
    expect(decideNextAction(at("downloaded"), "other").action).toBe("submit");
  });

  it("resume never submits", () => {
    expect(decideResumeAction(null).action).toBe("nothing");
    expect(decideResumeAction(at("submitting", { id: null })).action).toBe("unknown-outcome");
    expect(decideResumeAction(at("processing"))).toEqual({ action: "poll", id: "task1" });
  });
});

describe("mapApiError", () => {
  const body = (code: string, message: string, details?: Record<string, unknown>) => ({ error: { code, message, details } });

  it("maps an invalid or revoked key to the credential exit code", () => {
    expect(mapApiError(401, body("unauthorized", "Invalid or revoked API key"))).toMatchObject({
      exitCode: EXIT.CREDENTIAL,
      retryable: false,
    });
  });

  it("explains a per-key monthly cap on 402", () => {
    const err = mapApiError(402, body("insufficient_credits", "Monthly credit limit reached", { required: 50, monthly_usage: 980, monthly_limit: 1000 }));
    expect(err.exitCode).toBe(EXIT.CREDITS);
    expect(err.message).toMatch(/monthly cap is 1000.*980 used.*about 50/);
  });

  it("reads Retry-After on 429", () => {
    expect(mapApiError(429, body("rate_limit_exceeded", "Rate limit exceeded"), { "Retry-After": "17" })).toMatchObject({
      exitCode: EXIT.RATE_LIMIT,
      retryable: true,
      retryAfterSec: 17,
    });
  });

  it("treats a bodiless gateway error on submit as an unknown outcome, not a retry", () => {
    expect(mapApiError(504, null, {}, { duringSubmit: true })).toMatchObject({
      exitCode: EXIT.UNKNOWN_OUTCOME,
      outcomeKnown: false,
      retryable: false,
    });
    expect(mapApiError(503, null)).toMatchObject({ exitCode: EXIT.ERROR, retryable: true });
  });

  it("reports a refunded pipeline failure as a known failed outcome", () => {
    expect(mapApiError(500, body("generation_failed", "Provider error", { id: "t9" }), {}, { duringSubmit: true })).toMatchObject({
      exitCode: EXIT.FAILED,
      outcomeKnown: true,
      taskId: "t9",
    });
  });
});

describe("catalog estimate and spend cap", () => {
  it("returns the catalog range, flagged as not exact", () => {
    expect(estimateFromCatalog(CATALOG, "flux-dev")).toMatchObject({ found: true, minimum: 2, maximum: 6, exact: false });
    expect(estimateFromCatalog(CATALOG, "nope")).toEqual({ found: false });
  });

  it("refuses when the top of the range exceeds the cap or no price is known", () => {
    const est = estimateFromCatalog(CATALOG, "flux-dev");
    expect(checkSpendCap(est, 6).ok).toBe(true);
    expect(checkSpendCap(est, 5).ok).toBe(false);
    expect(checkSpendCap({ ...est, maximum: null }, 5).ok).toBe(false);
    expect(checkSpendCap(est, undefined).ok).toBe(true);
  });
});

describe("outputFileName", () => {
  it("uses the content type, then the URL extension, and sanitises the id", () => {
    expect(outputFileName("abc", "https://cdn.flixly.ai/x/y", "image/png")).toBe("flixly-abc.png");
    expect(outputFileName("abc", "https://cdn.flixly.ai/x/y.mp4", "application/octet-stream")).toBe("flixly-abc.mp4");
    expect(outputFileName("../../etc", "https://cdn.flixly.ai/x", null)).toBe("flixly-etc.bin");
  });
});

describe("submit once, recover after interruption", () => {
  it("polls to completion and downloads, submitting exactly once", async () => {
    const store = memoryStore();
    const client = fakeClient({ statuses: [{ status: "processing" }, { status: "completed", output_url: "https://cdn.flixly.ai/r.png", credits_charged: 6 }] });
    const result = await runGenerate({ options: GEN_OPTIONS, client, store, baseUrl: BASE, writeFile, ...quiet });
    expect(client.calls.submit).toBe(1);
    expect(result).toMatchObject({ id: "task1", phase: "downloaded", credits_charged: 6 });
    expect(store.saves[0]).toBe("submitting"); // persisted before the POST
  });

  it("an interrupted wait resumes by id and never resubmits", async () => {
    const store = memoryStore();
    const first = fakeClient({ statuses: [{ status: "processing" }] });
    await expect(
      runGenerate({ options: { ...GEN_OPTIONS, timeout: 1 }, client: first, store, baseUrl: BASE, writeFile, ...quiet }),
    ).rejects.toMatchObject({ exitCode: EXIT.PENDING });
    expect(store.current).toMatchObject({ phase: "processing", id: "task1" });

    // Same generate command again: resumes.
    const second = fakeClient({ statuses: [{ status: "completed", output_url: "https://cdn.flixly.ai/r.png" }] });
    await runGenerate({ options: GEN_OPTIONS, client: second, store, baseUrl: BASE, writeFile, ...quiet });
    expect(second.calls.submit).toBe(0);
    expect(store.current).toMatchObject({ phase: "downloaded" });
  });

  it("a lost submit response blocks automatic resubmission", async () => {
    const store = memoryStore();
    const lost = fakeClient({
      submit: () => {
        throw new CliError("connection reset", EXIT.UNKNOWN_OUTCOME, { outcomeKnown: false });
      },
    });
    await expect(runGenerate({ options: GEN_OPTIONS, client: lost, store, baseUrl: BASE, writeFile, ...quiet })).rejects.toMatchObject({
      exitCode: EXIT.UNKNOWN_OUTCOME,
    });
    expect(store.current).toMatchObject({ phase: "submitting", id: null });

    const retry = fakeClient({});
    await expect(runGenerate({ options: GEN_OPTIONS, client: retry, store, baseUrl: BASE, writeFile, ...quiet })).rejects.toMatchObject({
      exitCode: EXIT.UNKNOWN_OUTCOME,
    });
    await expect(runResume({ options: {}, client: retry, store, writeFile, ...quiet })).rejects.toMatchObject({ exitCode: EXIT.UNKNOWN_OUTCOME });
    expect(retry.calls.submit).toBe(0);
  });

  it("a definite rejection (no credits) is recorded and may be retried", async () => {
    const store = memoryStore();
    const broke = fakeClient({
      submit: () => {
        throw mapApiError(402, { error: { code: "insufficient_credits", message: "Insufficient credits" } }, {}, { duringSubmit: true });
      },
    });
    await expect(runGenerate({ options: GEN_OPTIONS, client: broke, store, baseUrl: BASE, writeFile, ...quiet })).rejects.toMatchObject({
      exitCode: EXIT.CREDITS,
    });
    expect(store.current).toMatchObject({ phase: "rejected" });
    const funded = fakeClient({ statuses: [{ status: "completed", output_url: "https://cdn.flixly.ai/r.png" }] });
    await runGenerate({ options: GEN_OPTIONS, client: funded, store, baseUrl: BASE, writeFile, ...quiet });
    expect(funded.calls.submit).toBe(1);
  });

  it("a key revoked mid-wait stops with a credential error and keeps the job for a new key", async () => {
    const store = memoryStore();
    const revoked = fakeClient({ statuses: [mapApiError(401, { error: { code: "unauthorized", message: "Invalid or revoked API key" } })] });
    await expect(runGenerate({ options: GEN_OPTIONS, client: revoked, store, baseUrl: BASE, writeFile, ...quiet })).rejects.toMatchObject({
      exitCode: EXIT.CREDENTIAL,
    });
    expect(store.current).toMatchObject({ phase: "submitted", id: "task1" });
  });

  it("waits out a rate limit while polling", async () => {
    const store = memoryStore();
    const slept: number[] = [];
    const client = fakeClient({
      statuses: [
        mapApiError(429, { error: { code: "rate_limit_exceeded", message: "slow down" } }, { "retry-after": "2" }),
        { status: "completed", output_url: "https://cdn.flixly.ai/r.png" },
      ],
    });
    await runGenerate({ options: GEN_OPTIONS, client, store, baseUrl: BASE, writeFile, log: () => {}, sleep: async (ms: number) => void slept.push(ms) });
    expect(slept).toContain(2000);
    expect(store.current).toMatchObject({ phase: "downloaded" });
  });

  it("reports a blocked generation as failed instead of polling forever", async () => {
    const store = memoryStore();
    const client = fakeClient({ statuses: [{ status: "blocked", error: "Content policy" }] });
    await expect(runGenerate({ options: GEN_OPTIONS, client, store, baseUrl: BASE, writeFile, ...quiet })).rejects.toMatchObject({
      exitCode: EXIT.FAILED,
    });
    expect(client.calls.download).toBe(0);
  });

  it("refuses to submit above --max-credits without calling the API", async () => {
    const store = memoryStore();
    const client = fakeClient({});
    await expect(
      runGenerate({ options: { ...GEN_OPTIONS, maxCredits: 3 }, client, store, baseUrl: BASE, writeFile, ...quiet }),
    ).rejects.toThrow(/above --max-credits 3/);
    expect(client.calls.submit).toBe(0);
    expect(store.current).toBeNull();
  });
});

describe("main", () => {
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    const lines: string[] = [];
    const code = await main(argv, env as unknown as NodeJS.ProcessEnv, { log: (l: string) => lines.push(l), out: (l: string) => lines.push(l), client: fakeClient({}) });
    return { code, text: lines.join("\n") };
  };

  it("needs a key for anything but the anonymous catalog", async () => {
    expect((await run(["account"])).code).toBe(EXIT.CREDENTIAL);
    expect((await run(["models"])).code).toBe(EXIT.OK);
  });

  it("never echoes the key", async () => {
    const key = "flx_live_secretsecretsecret";
    const { text } = await run(["account", "--json"], { FLIXLY_API_KEY: key });
    expect(text).not.toContain("secretsecret");
  });

  it("prints usage", async () => {
    const { code, text } = await run(["help"]);
    expect(code).toBe(EXIT.OK);
    expect(text).toMatch(/Exit codes/);
  });
});
