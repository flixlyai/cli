#!/usr/bin/env node
/**
 * Flixly CLI — an experimental public REST API client.
 *
 * Requires Node 18 or newer. Set FLIXLY_API_KEY to your own account key.
 * Keys are never accepted on argv, printed, or stored in the state file.
 * Result downloads never carry your API key.
 *
 * Usage: flixly <command> [options]
 *
 * Commands
 *   models   [--type image|video|audio|3d] [--search TEXT] [--json]
 *   account  [--json]
 *   quote    --model ID --prompt TEXT [--type T] [--input JSON]
 *   generate --model ID --prompt TEXT [--type T] [--input JSON | --input-file PATH]
 *            (--max-credits N | --yes) [--dry-run] [--no-wait] [--out DIR]
 *            [--state FILE] [--timeout SEC] [--force-resubmit] [--json]
 *   resume   [--state FILE] [--out DIR] [--no-wait] [--timeout SEC] [--json]
 *   status   --id ID [--json]
 *   download --id ID [--out DIR] [--json]
 *
 * quote and --max-credits use catalog estimates, not binding request quotes.
 * --max-credits is a local estimate guard, not a server-enforced charge cap.
 * --input-file reads a JSON options file; it does not upload local media.
 *
 * Environment
 *   FLIXLY_API_KEY   required except for anonymous models
 *   FLIXLY_API_URL   default https://www.flixly.ai (HTTPS or HTTP loopback)
 *
 * Exit codes: 0 ok, 2 usage, 3 credential, 4 credits, 5 rate limit, 6 not
 * found, 7 generation failed or blocked, 8 outcome unknown (check before
 * resubmitting), 75 still processing (rerun resume), 1 anything else.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "https://www.flixly.ai";
export const DEFAULT_STATE_FILE = ".flixly-cli-state.json";
export const STATE_VERSION = 1;

export const EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  CREDENTIAL: 3,
  CREDITS: 4,
  RATE_LIMIT: 5,
  NOT_FOUND: 6,
  FAILED: 7,
  UNKNOWN_OUTCOME: 8,
  PENDING: 75,
});

const COMMANDS = new Set(["models", "account", "quote", "generate", "resume", "status", "download", "help"]);
const BOOLEAN_FLAGS = new Set(["json", "yes", "dry-run", "no-wait", "force-resubmit", "help"]);
const VALUE_FLAGS = new Set([
  "type", "search", "model", "prompt", "input", "input-file", "max-credits",
  "out", "state", "timeout", "id",
]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "blocked"]);

export class CliError extends Error {
  /**
   * @param {string} message
   * @param {number} [exitCode]
   * @param {Record<string, unknown>} [extra] code, status, retryable, retryAfterSec, outcomeKnown, taskId
   */
  constructor(message, exitCode = EXIT.ERROR, extra = {}) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    Object.assign(this, extra);
  }
}

// ─── Argument parsing (pure) ────────────────────────────────────────────

/**
 * Parse argv (without node and script path) into { command, options }.
 * @param {string[]} argv
 * @returns {{ command: string, options: Record<string, any> }}
 */
export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") return { command: "help", options: {} };
  if (!COMMANDS.has(command)) throw new CliError(`Unknown command "${command}". Run with "help" for usage.`, EXIT.USAGE);

  /** @type {Record<string, any>} */
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith("--")) throw new CliError(`Unexpected argument "${token}".`, EXIT.USAGE);
    let [name, inline] = token.slice(2).split(/=(.*)/s, 2);
    if (name === "api-key" || name === "key") {
      throw new CliError("Pass the API key in the FLIXLY_API_KEY environment variable, not on the command line.", EXIT.USAGE);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new CliError(`--${name} takes no value.`, EXIT.USAGE);
      options[camel(name)] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliError(`Unknown option --${name}.`, EXIT.USAGE);
    const value = inline ?? rest[++i];
    if (value === undefined || (inline === undefined && value.startsWith("--"))) {
      throw new CliError(`--${name} needs a value.`, EXIT.USAGE);
    }
    options[camel(name)] = value;
  }

  if (options.help) return { command, options };
  if (options.maxCredits !== undefined) {
    const n = Number(options.maxCredits);
    if (!Number.isFinite(n) || n <= 0) throw new CliError("--max-credits must be a positive number.", EXIT.USAGE);
    options.maxCredits = n;
  }
  if (options.timeout !== undefined) {
    const n = Number(options.timeout);
    if (!Number.isFinite(n) || n <= 0) throw new CliError("--timeout must be a positive number of seconds.", EXIT.USAGE);
    options.timeout = n;
  }
  if (options.input !== undefined && options.inputFile !== undefined) {
    throw new CliError("Use --input or --input-file, not both.", EXIT.USAGE);
  }
  if (options.input !== undefined) options.input = parseInputJson(options.input, "--input");

  if (command === "quote" || command === "generate") {
    if (!options.model) throw new CliError(`${command} needs --model.`, EXIT.USAGE);
    if (!options.prompt || !options.prompt.trim()) throw new CliError(`${command} needs a non-empty --prompt.`, EXIT.USAGE);
  }
  if ((command === "status" || command === "download") && !options.id) {
    throw new CliError(`${command} needs --id.`, EXIT.USAGE);
  }
  if (command === "generate" && !options.dryRun && options.maxCredits === undefined && !options.yes) {
    throw new CliError(
      "generate spends credits. Pass --max-credits N to cap the estimate you accept, or --yes to submit without a cap. Use --dry-run to see the request first.",
      EXIT.USAGE,
    );
  }
  return { command, options };
}

function camel(flag) {
  return flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

export function parseInputJson(text, label) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`${label} must be a JSON object.`, EXIT.USAGE);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError(`${label} must be a JSON object.`, EXIT.USAGE);
  }
  return parsed;
}

/** Only https, or http on a loopback host for local development. */
export function resolveBaseUrl(raw) {
  const value = (raw || DEFAULT_BASE_URL).replace(/\/+$/, "");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new CliError("FLIXLY_API_URL is not a valid URL.", EXIT.USAGE);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new CliError("FLIXLY_API_URL must use https (http is allowed only for localhost).", EXIT.USAGE);
  }
  if (url.username || url.password) throw new CliError("FLIXLY_API_URL must not contain credentials.", EXIT.USAGE);
  return url.origin;
}

export function requireApiKey(env) {
  const key = env.FLIXLY_API_KEY;
  if (!key) {
    throw new CliError("Set FLIXLY_API_KEY. Create a key under Settings → API keys in the Flixly dashboard.", EXIT.CREDENTIAL);
  }
  if (!key.startsWith("flx_")) throw new CliError("FLIXLY_API_KEY does not look like a Flixly API key (flx_...).", EXIT.CREDENTIAL);
  return key;
}

// ─── Request identity and resumable state (pure) ────────────────────────

/** The generation request body the public API takes. */
export function buildGenerateBody(options) {
  const body = { model: options.model, prompt: options.prompt };
  if (options.type) body.type = options.type;
  if (options.input && Object.keys(options.input).length > 0) body.input = options.input;
  return body;
}

/** Stable fingerprint of a request: same model/prompt/type/input → same hash. */
export function requestFingerprint(body, baseUrl) {
  return createHash("sha256").update(canonicalJson({ baseUrl, ...body })).digest("hex");
}

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Decide what a `generate` run should do given the state file.
 *
 * The rule that makes "submit once" hold without automatic POST retries:
 * the state is written as "submitting" BEFORE the POST. If a run finds that
 * phase, the previous POST may or may not have created a charged task, and
 * the API offers no way to look it up (no task ID received), so it refuses to resubmit
 * unless the operator says so explicitly.
 */
export function decideNextAction(state, fingerprint, { forceResubmit = false } = {}) {
  if (!state) return { action: "submit" };
  if (state.version !== STATE_VERSION) return { action: "conflict", reason: "The state file was written by another version. Use --state with a new path." };

  const sameRequest = state.fingerprint === fingerprint;
  const finished = state.phase === "downloaded" || state.phase === "failed" || state.phase === "rejected";

  if (!sameRequest) {
    if (finished) return { action: "submit" };
    return {
      action: "conflict",
      reason: `This state file tracks another unfinished generation${state.id ? ` (${state.id})` : ""}. Run "resume" to finish it, or pass --state with a different path.`,
    };
  }

  switch (state.phase) {
    case "submitting":
      return forceResubmit
        ? { action: "submit" }
        : {
            action: "unknown-outcome",
            reason:
              "A previous run sent this request but never received a task id, so it may already be running and charged. Check your Flixly history before resubmitting; pass --force-resubmit only if it is not there.",
          };
    case "submitted":
    case "processing":
      return { action: "poll", id: state.id };
    case "completed":
      return { action: "download", id: state.id };
    case "downloaded":
      return { action: "done", id: state.id };
    case "rejected":
      return { action: "submit" };
    case "failed":
      return forceResubmit ? { action: "submit" } : { action: "done", id: state.id };
    default:
      return { action: "conflict", reason: `Unrecognised state phase "${state.phase}".` };
  }
}

/** What `resume` (no request on the command line) should do. */
export function decideResumeAction(state) {
  if (!state) return { action: "nothing", reason: "No state file found. Nothing to resume." };
  if (state.version !== STATE_VERSION) return { action: "conflict", reason: "The state file was written by another version." };
  if (state.phase === "submitting") {
    return {
      action: "unknown-outcome",
      reason: "The last submission never received a task id. It may exist and be charged; check your Flixly history. Rerun generate with --force-resubmit only if it is not there.",
    };
  }
  if (state.phase === "submitted" || state.phase === "processing") return { action: "poll", id: state.id };
  if (state.phase === "completed") return { action: "download", id: state.id };
  return { action: "done", id: state.id };
}

export function newState(fingerprint, baseUrl, body, now = Date.now()) {
  return {
    version: STATE_VERSION,
    fingerprint,
    baseUrl,
    request: { model: body.model, type: body.type ?? null, promptSha256: sha256(body.prompt), input: body.input ?? null },
    phase: "submitting",
    id: null,
    statusUrl: null,
    outputUrl: null,
    creditsCharged: null,
    error: null,
    file: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Map a public generation status onto the state phase. */
export function phaseForStatus(status) {
  if (status === "completed") return "completed";
  if (status === "failed" || status === "blocked") return "failed";
  return "processing";
}

// ─── Error mapping (pure) ───────────────────────────────────────────────

/**
 * Turn a non-2xx public API response into a CliError.
 *
 * `body` is the parsed JSON or null. `outcomeKnown` is false for a gateway
 * failure on POST /generate: the function may have run past the platform
 * timeout and created the task anyway (the response may be lost).
 */
export function mapApiError(status, body, headers = {}, { duringSubmit = false } = {}) {
  const err = body && typeof body === "object" ? body.error : null;
  const code = (err && err.code) || null;
  const message = (err && err.message) || `HTTP ${status}`;
  const header = (name) => headerValue(headers, name);

  if (status === 401) {
    return new CliError(
      `Credential rejected: ${message}. The key is invalid, revoked or mistyped. Create or check it under Settings → API keys.`,
      EXIT.CREDENTIAL, { code: code || "unauthorized", status, retryable: false, outcomeKnown: true },
    );
  }
  if (status === 403) {
    return new CliError(`Not allowed: ${message}.`, EXIT.CREDENTIAL, { code: code || "forbidden", status, retryable: false, outcomeKnown: true });
  }
  if (status === 402) {
    const d = (err && err.details) || {};
    const extra = d.monthly_limit !== undefined
      ? ` This key's monthly cap is ${d.monthly_limit} credits; ${d.monthly_usage ?? "?"} used; this request needs about ${d.required ?? "?"}.`
      : "";
    return new CliError(`Not enough credits: ${message}.${extra} Nothing was charged.`, EXIT.CREDITS, {
      code: code || "insufficient_credits", status, retryable: false, outcomeKnown: true,
    });
  }
  if (status === 429) {
    const retryAfter = Number(header("retry-after"));
    const resetAt = Number(header("x-ratelimit-reset"));
    const retryAfterSec = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter
      : Number.isFinite(resetAt) && resetAt > 0 ? Math.max(1, Math.ceil(resetAt - Date.now() / 1000)) : 60;
    return new CliError(`Rate limited: ${message}. Retry in ${retryAfterSec}s.`, EXIT.RATE_LIMIT, {
      code: code || "rate_limit_exceeded", status, retryable: true, retryAfterSec, outcomeKnown: true,
    });
  }
  if (status === 404) {
    return new CliError(message, EXIT.NOT_FOUND, { code: code || "not_found", status, retryable: false, outcomeKnown: true });
  }
  if (status === 400) {
    return new CliError(`Request rejected: ${message}.`, EXIT.USAGE, { code: code || "invalid_request", status, retryable: false, outcomeKnown: true });
  }
  if (duringSubmit && !err && status >= 500) {
    return new CliError(
      `The server returned HTTP ${status} without an API error body. The generation may still have started and been charged.`,
      EXIT.UNKNOWN_OUTCOME, { code: "unknown_outcome", status, retryable: false, outcomeKnown: false },
    );
  }
  if (code === "generation_failed") {
    return new CliError(`Generation failed: ${message}. Failed generations are refunded.`, EXIT.FAILED, {
      code, status, retryable: false, outcomeKnown: true, taskId: err.details?.id,
    });
  }
  return new CliError(`Server error (HTTP ${status}): ${message}.`, EXIT.ERROR, {
    code: code || "internal_error", status, retryable: status >= 500 && !duringSubmit, outcomeKnown: !!err,
  });
}

function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

/** Poll delay: start at `base`, grow 1.5x, cap at `max`; obey a 429's Retry-After. */
export function nextPollDelayMs(attempt, { baseMs = 3000, maxMs = 30000, retryAfterSec } = {}) {
  if (retryAfterSec) return retryAfterSec * 1000;
  return Math.min(maxMs, Math.round(baseMs * 1.5 ** Math.max(0, attempt)));
}

// ─── Quote (catalog estimate) ────────────────────────────────────

/**
 * This release reports the catalog range from GET /models. It does not
 * claim a binding per-request quote or server-side spending guarantee.
 */
export function estimateFromCatalog(catalog, modelId) {
  const model = (catalog?.models || []).find((m) => m.id === modelId);
  if (!model) return { found: false };
  const range = model.estimated_credit_range;
  return {
    found: true,
    name: model.name,
    type: model.type,
    minimum: range?.minimum ?? null,
    maximum: range?.maximum ?? model.estimated_credits ?? null,
    basis: model.pricing_basis ?? null,
    exact: false,
  };
}

/** Whether a submission is within the operator's --max-credits cap. */
export function checkSpendCap(estimate, maxCredits) {
  if (maxCredits === undefined) return { ok: true };
  if (!estimate.found) return { ok: false, reason: "The model is not in the public catalog, so its cost cannot be checked." };
  if (estimate.maximum == null) return { ok: false, reason: "The catalog has no price estimate for this model; pass --yes to submit without a cap." };
  if (estimate.maximum > maxCredits) {
    return { ok: false, reason: `The catalog estimate goes up to ${estimate.maximum} credits, above --max-credits ${maxCredits}.` };
  }
  return { ok: true };
}

// ─── Output file naming (pure) ──────────────────────────────────────────

const EXT_BY_TYPE = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/svg+xml": "svg",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a",
  "model/gltf-binary": "glb", "application/zip": "zip",
};

export function outputFileName(id, outputUrl, contentType) {
  const safeId = String(id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "result";
  const mime = (contentType || "").split(";")[0].trim().toLowerCase();
  let ext = EXT_BY_TYPE[mime];
  if (!ext) {
    try {
      const m = new URL(outputUrl).pathname.match(/\.([A-Za-z0-9]{2,5})$/);
      if (m) ext = m[1].toLowerCase();
    } catch {
      // fall through
    }
  }
  return `flixly-${safeId}.${ext || "bin"}`;
}

// ─── IO layer (injected so tests run without network or disk) ──────────

export function fileStateStore(path) {
  return {
    path,
    load() {
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        throw new CliError(`State file ${path} is not valid JSON. Move it aside to start over.`, EXIT.ERROR);
      }
    },
    save(state) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, path); // atomic: a crash leaves the old or the new state, never half
    },
  };
}

export function createClient({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 330_000 }) {
  async function call(method, path, body, { duringSubmit = false, auth = true } = {}) {
    const headers = { Accept: "application/json" };
    if (auth && apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (body) headers["Content-Type"] = "application/json";
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ac.signal, redirect: "error" });
    } catch (cause) {
      throw new CliError(
        duringSubmit
          ? "The connection failed after the request was sent. The generation may have started and been charged."
          : `Could not reach Flixly: ${cause?.name === "AbortError" ? "timed out" : "network error"}.`,
        duringSubmit ? EXIT.UNKNOWN_OUTCOME : EXIT.ERROR,
        { code: duringSubmit ? "unknown_outcome" : "network_error", retryable: !duringSubmit, outcomeKnown: !duringSubmit },
      );
    } finally {
      clearTimeout(timer);
    }
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok) throw mapApiError(res.status, parsed, res.headers, { duringSubmit });
    if (parsed === null) {
      throw new CliError(`Unexpected non-JSON response (HTTP ${res.status}).`, duringSubmit ? EXIT.UNKNOWN_OUTCOME : EXIT.ERROR, {
        outcomeKnown: !duringSubmit,
      });
    }
    return parsed;
  }
  return {
    baseUrl,
    listModels: (authed) => call("GET", "/api/v1/models", undefined, { auth: authed }),
    account: () => call("GET", "/api/v1/account"),
    submit: (body) => call("POST", "/api/v1/generate", body, { duringSubmit: true }),
    getGeneration: (id) => call("GET", `/api/v1/generations/${encodeURIComponent(id)}`),
    async download(outputUrl) {
      // No Authorization header: result URLs are capability URLs and may be on the CDN.
      let url;
      try { url = new URL(outputUrl); } catch { throw new CliError("The result URL is invalid.", EXIT.ERROR); }
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password) {
        throw new CliError("Result downloads require HTTPS or HTTP loopback without URL credentials.", EXIT.ERROR);
      }
      const res = await fetchImpl(url.href, { method: "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new CliError(`Download failed (HTTP ${res.status}). Rerun "resume" to try again.`, EXIT.ERROR);
      const bytes = new Uint8Array(await res.arrayBuffer());
      return { bytes, contentType: res.headers.get("content-type") };
    },
  };
}

// ─── Workflows ──────────────────────────────────────────────────────────

/**
 * Poll until terminal or timeout, persisting every status change. A 429
 * waits for Retry-After; transient 5xx and network errors back off and retry.
 */
export async function waitForResult({ client, store, state, timeoutSec = 1200, sleep, log, now = Date.now }) {
  const deadline = now() + timeoutSec * 1000;
  let attempt = 0;
  for (;;) {
    let gen;
    try {
      gen = await client.getGeneration(state.id);
    } catch (error) {
      if (!(error instanceof CliError) || !error.retryable) throw error;
      if (now() + nextPollDelayMs(attempt, { retryAfterSec: error.retryAfterSec }) > deadline) throw error;
      log(`  ${error.message} Retrying.`);
      await sleep(nextPollDelayMs(attempt++, { retryAfterSec: error.retryAfterSec }));
      continue;
    }
    const phase = phaseForStatus(gen.status);
    Object.assign(state, {
      phase,
      outputUrl: gen.output_url ?? state.outputUrl,
      creditsCharged: gen.credits_charged ?? state.creditsCharged,
      error: gen.error ?? null,
      lastStatus: gen.status,
    });
    store.save(state);
    if (TERMINAL_STATUSES.has(gen.status)) return gen;
    const delay = nextPollDelayMs(attempt++);
    if (now() + delay > deadline) {
      throw new CliError(`Generation ${state.id} is still ${gen.status}. Rerun "resume" later; it will not be resubmitted.`, EXIT.PENDING, {
        outcomeKnown: true,
      });
    }
    log(`  ${gen.status}…`);
    await sleep(delay);
  }
}

export async function downloadResult({ client, store, state, outDir, writeFile, log }) {
  if (!state.outputUrl) throw new CliError(`Generation ${state.id} completed without an output URL.`, EXIT.FAILED);
  const { bytes, contentType } = await client.download(state.outputUrl);
  const file = resolve(outDir, outputFileName(state.id, state.outputUrl, contentType));
  writeFile(file, bytes);
  Object.assign(state, { phase: "downloaded", file });
  store.save(state);
  log(`Saved ${file}`);
  return file;
}

export async function runGenerate({ options, client, store, baseUrl, sleep, log, writeFile }) {
  const body = buildGenerateBody(options);
  const fingerprint = requestFingerprint(body, baseUrl);

  const priceCheck = async () => {
    const estimate = estimateFromCatalog(await client.listModels(true), body.model);
    if (!estimate.found) throw new CliError(`Model "${body.model}" is not in the public catalog. Run "models" to list ids.`, EXIT.NOT_FOUND);
    return estimate;
  };

  if (options.dryRun) {
    return { dryRun: true, request: body, estimate: await priceCheck(), fingerprint };
  }

  let state = store.load();
  const decision = decideNextAction(state, fingerprint, { forceResubmit: options.forceResubmit });
  if (decision.action === "conflict") throw new CliError(decision.reason, EXIT.USAGE);
  if (decision.action === "unknown-outcome") throw new CliError(decision.reason, EXIT.UNKNOWN_OUTCOME);

  if (decision.action === "submit") {
    const cap = checkSpendCap(await priceCheck(), options.maxCredits);
    if (!cap.ok) throw new CliError(cap.reason, EXIT.USAGE);
    state = newState(fingerprint, baseUrl, body);
    store.save(state); // BEFORE the POST: this is what makes a crash detectable
    let created;
    try {
      created = await client.submit(body);
    } catch (error) {
      if (error instanceof CliError && error.outcomeKnown) {
        Object.assign(state, { phase: "rejected", error: error.message });
        store.save(state);
      }
      throw error;
    }
    Object.assign(state, {
      id: created.id,
      statusUrl: created.status_url ?? null,
      outputUrl: created.output_url ?? null,
      creditsCharged: created.credits_charged ?? null,
      phase: phaseForStatus(created.status),
      lastStatus: created.status,
    });
    if (state.phase === "processing") state.phase = "submitted";
    store.save(state);
    log(`Submitted ${created.id} (${created.status}); charged ${created.credits_charged ?? "?"} credits.`);
  } else {
    log(`Resuming ${state.id} from ${store.path}; not resubmitting.`);
  }

  return finish({ options, client, store, state, sleep, log, writeFile });
}

export async function runResume({ options, client, store, sleep, log, writeFile }) {
  const state = store.load();
  const decision = decideResumeAction(state);
  if (decision.action === "nothing") throw new CliError(decision.reason, EXIT.NOT_FOUND);
  if (decision.action === "conflict") throw new CliError(decision.reason, EXIT.USAGE);
  if (decision.action === "unknown-outcome") throw new CliError(decision.reason, EXIT.UNKNOWN_OUTCOME);
  if (client.baseUrl && state.baseUrl !== client.baseUrl) {
    throw new CliError("The state file belongs to a different API URL. Use its original FLIXLY_API_URL to resume.", EXIT.USAGE);
  }
  return finish({ options, client, store, state, sleep, log, writeFile });
}

async function finish({ options, client, store, state, sleep, log, writeFile }) {
  if (state.phase === "submitted" || state.phase === "processing") {
    if (options.noWait) return summary(state);
    await waitForResult({ client, store, state, timeoutSec: options.timeout ?? 1200, sleep, log });
  }
  if (state.phase === "failed") {
    throw new CliError(`Generation ${state.id} ${state.lastStatus ?? "failed"}: ${state.error || "no reason given"}.`, EXIT.FAILED);
  }
  if (state.phase === "completed") {
    await downloadResult({ client, store, state, outDir: options.out || ".", writeFile, log });
  }
  return summary(state);
}

function summary(state) {
  return {
    id: state.id,
    phase: state.phase,
    status: state.lastStatus ?? null,
    credits_charged: state.creditsCharged,
    output_url: state.outputUrl,
    file: state.file,
  };
}

// ─── CLI entry ──────────────────────────────────────────────────────────

const USAGE = readFileSync(new URL(import.meta.url), "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim();

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const redact = (line) => env.FLIXLY_API_KEY ? String(line).split(env.FLIXLY_API_KEY).join("[REDACTED]") : String(line);
  const writeLog = deps.log ?? ((line) => process.stderr.write(`${line}\n`));
  const writeOut = deps.out ?? ((line) => process.stdout.write(`${line}\n`));
  const log = (line) => writeLog(redact(line));
  const out = (line) => writeOut(redact(line));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const writeFile = deps.writeFile ?? ((file, bytes) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.part`, bytes);
    renameSync(`${file}.part`, file);
  });

  try {
    const { command, options } = parseArgs(argv);
    if (command === "help" || options.help) {
      out(USAGE);
      return EXIT.OK;
    }
    const baseUrl = resolveBaseUrl(env.FLIXLY_API_URL);
    const anonymousOk = command === "models" && !env.FLIXLY_API_KEY;
    const apiKey = anonymousOk ? null : requireApiKey(env);
    const client = deps.client ?? createClient({ baseUrl, apiKey, fetchImpl: deps.fetch ?? fetch });
    const store = deps.store ?? fileStateStore(resolve(options.state || DEFAULT_STATE_FILE));
    const print = (value, text) => out(options.json ? JSON.stringify(value, null, 2) : text);

    if (options.inputFile) options.input = parseInputJson(readFileSync(options.inputFile, "utf8"), "--input-file");

    switch (command) {
      case "models": {
        const catalog = await client.listModels(!!apiKey);
        let models = catalog.models || [];
        if (options.type) models = models.filter((m) => m.type === options.type);
        if (options.search) {
          const q = options.search.toLowerCase();
          models = models.filter((m) => `${m.id} ${m.name}`.toLowerCase().includes(q));
        }
        print({ models, total: models.length }, models.map((m) => {
          const r = m.estimated_credit_range;
          return `${m.id.padEnd(36)} ${String(m.type).padEnd(6)} ${r ? `${r.minimum}-${r.maximum} cr` : ""}`;
        }).join("\n") + `\n${models.length} models${apiKey ? "" : " (set FLIXLY_API_KEY to see credit estimates)"}`);
        return EXIT.OK;
      }
      case "account": {
        const acct = await client.account();
        print(acct, `Credits available: ${acct.credits?.total}\nRate limit: ${acct.plan?.rate_limit}/min, ${acct.plan?.parallel_limit} generations in flight`);
        return EXIT.OK;
      }
      case "quote": {
        const estimate = estimateFromCatalog(await client.listModels(true), options.model);
        if (!estimate.found) throw new CliError(`Model "${options.model}" is not in the public catalog.`, EXIT.NOT_FOUND);
        print(estimate, `${estimate.name}: ${estimate.minimum ?? "?"}-${estimate.maximum ?? "?"} credits (catalog range, not an exact quote)\n${estimate.basis ?? ""}`);
        return EXIT.OK;
      }
      case "generate": {
        const result = await runGenerate({ options, client, store, baseUrl, sleep, log, writeFile });
        print(result, result.dryRun
          ? `Dry run, nothing sent.\nPOST ${baseUrl}/api/v1/generate\n${JSON.stringify(result.request, null, 2)}\nEstimate: ${result.estimate.minimum ?? "?"}-${result.estimate.maximum ?? "?"} credits (catalog range)`
          : `${result.id}: ${result.phase}${result.file ? ` → ${result.file}` : ""}`);
        return EXIT.OK;
      }
      case "resume": {
        const result = await runResume({ options, client, store, sleep, log, writeFile });
        print(result, `${result.id}: ${result.phase}${result.file ? ` → ${result.file}` : ""}`);
        return EXIT.OK;
      }
      case "status": {
        const gen = await client.getGeneration(options.id);
        print(gen, `${gen.id}: ${gen.status}${gen.output_url ? ` ${gen.output_url}` : ""}${gen.error ? ` (${gen.error})` : ""}`);
        return EXIT.OK;
      }
      case "download": {
        const gen = await client.getGeneration(options.id);
        if (gen.status !== "completed") throw new CliError(`Generation ${gen.id} is ${gen.status}.`, TERMINAL_STATUSES.has(gen.status) ? EXIT.FAILED : EXIT.PENDING);
        const { bytes, contentType } = await client.download(gen.output_url);
        const file = resolve(options.out || ".", outputFileName(gen.id, gen.output_url, contentType));
        writeFile(file, bytes);
        print({ id: gen.id, file }, `Saved ${file}`);
        return EXIT.OK;
      }
      default:
        throw new CliError(`Unknown command ${command}.`, EXIT.USAGE);
    }
  } catch (error) {
    if (error instanceof CliError) {
      log(`flixly: ${error.message}`);
      return error.exitCode;
    }
    log(`flixly: unexpected error: ${error?.message ?? error}`);
    return EXIT.ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  let interrupted = false;
  process.on("SIGINT", () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    process.stderr.write(`\nflixly: interrupted. Progress is saved; rerun "resume" (or the same generate command) to continue without resubmitting.\n`);
    process.exit(130);
  });
  main().then((code) => process.exit(code));
}
