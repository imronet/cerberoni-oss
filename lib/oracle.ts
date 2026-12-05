import type { SupabaseClient } from "@supabase/supabase-js";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export type Purpose = "chat" | "muse_rerank" | "muse_curate" | "cinema_curate" | "cinema_rerank";
export type ThinkingLevel = "minimal" | "low" | "medium" | "high";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_ESCALATION_MODEL = "gemini-3.8-flash";
const FREE_CURATORS = new Set([DEFAULT_MODEL, "gemini-3.1-flash-lite"]);
const VALID_THINKING_LEVELS = new Set<ThinkingLevel>(["minimal", "low", "medium", "high"]);

export type OracleUsage = { model: string; input: number; output: number; thinking: number | null };
export type OracleEvent = {
  purpose: Purpose;
  model: string;
  status: number;
  usage?: OracleUsage;
  cached: number;
  searches: number;
  turnId?: string;
  stepIndex?: number;
  thinkingLevel?: ThinkingLevel;
  toolCallsCount?: number;
  latencyMs?: number;
  stopReason?: string;
};
export type OracleReporter = (event: OracleEvent) => Promise<void>;

export function estimateCost(event: OracleEvent) {
  if (!event.usage) return null;
  try {
    const rates = record(record(JSON.parse(process.env.ORACLE_USAGE_RATES ?? "{}"))?.[event.model]);
    const { input, output, cached, search } = rates ?? {};
    const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (!valid(input) || !valid(output) || (event.cached && !valid(cached)) || (event.searches && !valid(search))) return null;
    const cachedTokens = Math.min(event.cached, event.usage.input);
    return ((event.usage.input - cachedTokens) * input + cachedTokens * (valid(cached) ? cached : 0)
      + (event.usage.output + (event.usage.thinking ?? 0)) * output) / 1_000_000 + event.searches * (valid(search) ? search : 0);
  } catch { return null; }
}

export function oracleWriteKey(): string | null {
  const key = process.env.ORACLE_USAGE_WRITE_KEY?.trim();
  return key && /^[a-f0-9]{64}$/.test(key) ? key : null;
}

export function oracleReporter(db: SupabaseClient): OracleReporter | undefined {
  const key = oracleWriteKey();
  if (!key) return;
  return async (event) => {
    const free = event.purpose === "muse_curate" || event.purpose === "cinema_curate" || process.env.ORACLE_GATE_PLAN !== "paid";
    const { error } = await db.rpc("oracle_record_usage", { p_key: key, p_usage: {
      operation: event.purpose,
      model: event.model,
      status: event.status,
      input: event.usage?.input,
      output: event.usage?.output,
      thinking: event.usage?.thinking,
      searches: event.searches,
      cost: free ? 0 : estimateCost(event),
      free,
      ...(event.turnId ? { turn_id: event.turnId } : {}),
      ...(event.stepIndex !== undefined ? { step_index: event.stepIndex } : {}),
      ...(event.thinkingLevel ? { thinking_level: event.thinkingLevel } : {}),
      ...(event.toolCallsCount !== undefined ? { tool_calls_count: event.toolCallsCount } : {}),
      ...(event.latencyMs !== undefined ? { latency_ms: event.latencyMs } : {}),
      ...(event.stopReason ? { stop_reason: event.stopReason } : {}),
    } }).abortSignal(AbortSignal.timeout(2200));
    if (error) console.warn("Oracle usage write failed", { code: error.code });
  };
}

export function freeCurator() {
  const model = process.env.ORACLE_MUSE_FREE_MODEL?.trim() ?? "";
  const apiKey = process.env.ORACLE_FREE_API_KEY?.trim();
  const dailyLimit = Number(process.env.ORACLE_MUSE_DAILY_LIMIT ?? 30);
  return apiKey && FREE_CURATORS.has(model) && Number.isInteger(dailyLimit) && dailyLimit >= 1 && dailyLimit <= 100
    ? { apiKey, model, dailyLimit } : null;
}

// Gemini 3.8 Flash and Gemini 4 reject thinkingLevel="minimal" with HTTP 400.
export function safeThinkingLevel(model: string, desired: ThinkingLevel): ThinkingLevel {
  if (desired === "minimal" && /(?:gemini-3\.8|gemini-4)/i.test(model)) return "low";
  return desired;
}

function parseUsageMetadata(result: unknown, model: string): { usage?: OracleUsage; cached: number; searches: number } {
  const counts = record(record(result)?.usageMetadata);
  const { promptTokenCount, candidatesTokenCount, thoughtsTokenCount, cachedContentTokenCount } = counts ?? {};
  const usage = typeof promptTokenCount === "number"
    ? {
        model,
        input: promptTokenCount,
        output: typeof candidatesTokenCount === "number" ? candidatesTokenCount : 0,
        thinking: typeof thoughtsTokenCount === "number" ? thoughtsTokenCount : null,
      }
    : undefined;
  const cached = typeof cachedContentTokenCount === "number" ? cachedContentTokenCount : 0;
  let searches = 0;
  const candidates = record(result)?.candidates;
  if (Array.isArray(candidates)) {
    for (const candidate of candidates) {
      const queries = record(record(candidate)?.groundingMetadata)?.webSearchQueries;
      if (Array.isArray(queries)) searches += queries.length;
    }
  }
  return { usage, cached, searches };
}

export async function generateContent(apiKey: string, purpose: Purpose, request: object, options: {
  maxOutputTokens: number; timeout: number; output?: object; model?: string; onUsage?: (usage: OracleUsage) => void; report?: OracleReporter;
}): Promise<unknown> {
  const model = options.model ?? (process.env.GEMINI_MODEL || DEFAULT_MODEL);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const started = performance.now();
  let status = 0;
  let usage: OracleUsage | undefined;
  let cached = 0;
  let searches = 0;
  const thinkingLevel: ThinkingLevel | undefined = model === DEFAULT_MODEL
    ? "minimal"
    : model === "gemini-3.1-flash-lite" && (purpose === "muse_curate" || purpose === "cinema_curate")
      ? "minimal"
      : undefined;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      cache: "no-store",
      signal: AbortSignal.timeout(options.timeout),
      body: JSON.stringify({
        ...request,
        generationConfig: {
          ...options.output,
          maxOutputTokens: options.maxOutputTokens,
          ...(thinkingLevel ? { thinkingConfig: { thinkingLevel: safeThinkingLevel(model, thinkingLevel) } } : {}),
        },
      }),
    });
    status = response.status;
    if (!response.ok) throw new Error(`Gemini HTTP ${status}`);
    const result: unknown = await response.json();
    const parsed = parseUsageMetadata(result, model);
    usage = parsed.usage;
    cached = parsed.cached;
    searches = parsed.searches;
    if (usage) options.onUsage?.(usage);
    return result;
  } finally {
    const latencyMs = Math.round(performance.now() - started);
    console.info("Oracle usage", { purpose, model, status, elapsedMs: latencyMs,
      input: usage?.input, output: usage?.output, thinking: usage?.thinking });
    await options.report?.({ purpose, model, status, usage, cached, searches, thinkingLevel, latencyMs })
      .catch(() => console.warn("Oracle usage write failed"));
  }
}

export type OracleFunctionDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type OracleRawContent = {
  role: string;
  parts: Record<string, unknown>[];
};

export type OracleTransportResponse = {
  status: number;
  body?: unknown;
};

export type OracleTransport = (args: {
  model: string;
  body: Record<string, unknown>;
  signal: AbortSignal;
}) => Promise<OracleTransportResponse>;

export type OracleToolExecutionResult = {
  response: Record<string, unknown>;
  emptyResult?: boolean;
};

export type OracleLoopTool<TArtifact> = {
  declaration: OracleFunctionDeclaration;
  label: (args: Record<string, unknown>) => string;
  execute: (
    args: Record<string, unknown>,
    ctx: { signal: AbortSignal; addArtifact: (key: string, artifact: TArtifact) => void },
  ) => Promise<OracleToolExecutionResult>;
};

export type OracleStepRecord = {
  stepIndex: number;
  model: string;
  thinkingLevel: ThinkingLevel;
  status: number;
  inputTokens: number | null;
  outputTokens: number | null;
  thinkingTokens: number | null;
  toolCallsCount: number;
  latencyMs: number;
  stopReason: string;
};

export type OracleLoopConfig<TArtifact> = {
  apiKey: string;
  purpose?: Purpose;
  turnId?: string;
  systemInstruction: string;
  contents: OracleRawContent[];
  tools: OracleLoopTool<TArtifact>[];
  fastModel?: string;
  fastThinkingLevel?: ThinkingLevel;
  paidEscalationEnabled?: boolean;
  escalationModel?: string;
  maxToolRounds?: number;
  maxToolCallsTotal?: number;
  maxCumulativeInputTokens?: number;
  softWallBudgetMs?: number;
  hardTimeoutMs?: number;
  perToolTimeoutMs?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  report?: OracleReporter;
  onStatus?: (status: { step: number; maxSteps: number; label: string }) => void;
  transport?: OracleTransport;
};

export type OracleLoopResult<TArtifact> = {
  text: string | null;
  artifacts: TArtifact[];
  degraded: boolean;
  degradedReason?: "rate_limit" | "budget" | "timeout";
  httpStatus?: number;
  stopReason: string;
  steps: OracleStepRecord[];
  toolCallsTotal: number;
};

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeValue(entry);
    }
    return out;
  }
  return value;
}

export function canonicalToolCallKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(canonicalizeValue(args))}`;
}

function defaultRestTransport(apiKey: string): OracleTransport {
  return async ({ model, body, signal }) => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      cache: "no-store",
      signal,
      body: JSON.stringify(body),
    });
    const parsed = response.ok ? await response.json().catch(() => undefined) : undefined;
    return { status: response.status, body: parsed };
  };
}

function extractTextFromParts(parts: readonly Record<string, unknown>[]): string | null {
  const chunks = parts
    .filter((part) => part.thought !== true && typeof part.text === "string" && part.text.trim())
    .map((part) => String(part.text).trim());
  return chunks.length ? chunks.join("\n\n") : null;
}

type IncomingCall = { id?: string; name: string; args: Record<string, unknown> };

function extractFunctionCalls(parts: readonly Record<string, unknown>[]): IncomingCall[] {
  const calls: IncomingCall[] = [];
  for (const part of parts) {
    const fc = record(part.functionCall);
    if (!fc || typeof fc.name !== "string" || !fc.name) continue;
    const args = record(fc.args) ?? {};
    const id = typeof fc.id === "string" && fc.id.trim() ? fc.id.trim() : undefined;
    calls.push({ ...(id ? { id } : {}), name: fc.name, args });
  }
  return calls;
}

function resolveEnvThinkingLevel(): ThinkingLevel {
  const raw = process.env.ORACLE_GATE_THINKING_LEVEL?.trim().toLowerCase() as ThinkingLevel | undefined;
  return raw && VALID_THINKING_LEVELS.has(raw) ? raw : "minimal";
}

// Reusable Bounded Hybrid Agent runtime (Fast-Path + Selective Escalation) over v1beta:generateContent.
// Preserves raw candidates[0].content (including opaque thoughtSignature), enforces hard guardrails,
// deduplicates tool calls, degrades gracefully on mid-loop HTTP 429, and emits per-step redacted telemetry.
export async function runBoundedOracleLoop<TArtifact>(
  config: OracleLoopConfig<TArtifact>,
): Promise<OracleLoopResult<TArtifact>> {
  const purpose: Purpose = config.purpose ?? "chat";
  const paidPlan = process.env.ORACLE_GATE_PLAN === "paid";
  const paidEscalation = config.paidEscalationEnabled ?? (paidPlan && process.env.ORACLE_GATE_ESCALATION === "true");
  const fastModel = config.fastModel ?? (process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL);
  const fastThinking = config.fastThinkingLevel ?? resolveEnvThinkingLevel();
  const escalationModel = config.escalationModel ?? (process.env.ORACLE_GATE_ESCALATION_MODEL?.trim() || DEFAULT_ESCALATION_MODEL);

  const envRounds = Number(process.env.ORACLE_GATE_MAX_ROUNDS);
  const defaultRounds = Number.isInteger(envRounds) && envRounds >= 1 && envRounds <= 4 ? envRounds : (paidPlan ? 3 : 2);
  const maxToolRounds = config.maxToolRounds ?? defaultRounds;
  const maxToolCallsTotal = config.maxToolCallsTotal ?? 5;
  const maxCumulativeInputTokens = config.maxCumulativeInputTokens ?? 16_000;
  const softWallBudgetMs = config.softWallBudgetMs ?? 18_000;
  const hardTimeoutMs = config.hardTimeoutMs ?? 25_000;
  const perToolTimeoutMs = config.perToolTimeoutMs ?? 6_000;
  const maxOutputTokens = config.maxOutputTokens ?? 900;

  const transport = config.transport ?? defaultRestTransport(config.apiKey);
  const toolMap = new Map(config.tools.map((tool) => [tool.declaration.name, tool]));
  const declarations = config.tools.map((tool) => tool.declaration);
  const workingContents: OracleRawContent[] = [...config.contents];
  const verifiedArtifacts = new Map<string, TArtifact>();
  const seenCalls = new Set<string>();
  const steps: OracleStepRecord[] = [];

  const loopStarted = performance.now();
  const hardDeadlineSignal = AbortSignal.timeout(hardTimeoutMs);
  const loopSignal = config.signal ? AbortSignal.any([config.signal, hardDeadlineSignal]) : hardDeadlineSignal;

  let toolCallsTotal = 0;
  let cumulativeInputTokens = 0;
  let lastRoundEmpty = false;
  const maxSteps = maxToolRounds + 1;

  const addArtifact = (key: string, artifact: TArtifact) => {
    if (!verifiedArtifacts.has(key)) verifiedArtifacts.set(key, artifact);
  };

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    if (loopSignal.aborted) {
      return {
        text: null,
        artifacts: [...verifiedArtifacts.values()],
        degraded: verifiedArtifacts.size > 0,
        degradedReason: "timeout",
        stopReason: "aborted",
        steps,
        toolCallsTotal,
      };
    }

    const elapsedMs = performance.now() - loopStarted;
    const allowTools = declarations.length > 0
      && stepIndex < maxToolRounds
      && toolCallsTotal < maxToolCallsTotal
      && cumulativeInputTokens < maxCumulativeInputTokens
      && elapsedMs < softWallBudgetMs;

    const shouldEscalate = lastRoundEmpty || stepIndex >= 2;
    const model = shouldEscalate && paidEscalation ? escalationModel : fastModel;
    const desiredThinking: ThinkingLevel = shouldEscalate
      ? (paidEscalation ? "low" : "medium")
      : fastThinking;
    const thinkingLevel = safeThinkingLevel(model, desiredThinking);

    config.onStatus?.({
      step: Math.min(stepIndex + 1, maxSteps),
      maxSteps,
      label: stepIndex === 0 ? "Analizando tu solicitud…" : "Redactando respuesta con resultados verificados…",
    });

    // Note: Do NOT include `store: false` in v1beta:generateContent REST body (unsupported field on generateContent).
    const requestBody: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: config.systemInstruction }] },
      contents: workingContents,
      generationConfig: {
        maxOutputTokens,
        thinkingConfig: { thinkingLevel },
      },
      ...(allowTools ? {
        tools: [{ functionDeclarations: declarations }],
        toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
      } : declarations.length > 0 ? {
        tools: [{ functionDeclarations: declarations }],
        toolConfig: { functionCallingConfig: { mode: "NONE" } },
      } : {}),
    };

    const stepStarted = performance.now();
    let status = 0;
    let body: unknown;
    try {
      const remainingMs = Math.max(2500, hardTimeoutMs - (performance.now() - loopStarted));
      const callSignal = AbortSignal.any([loopSignal, AbortSignal.timeout(Math.min(12_000, remainingMs))]);
      const response = await transport({ model, body: requestBody, signal: callSignal });
      status = response.status;
      body = response.body;
    } catch {
      const latencyMs = Math.round(performance.now() - stepStarted);
      const stopReason = loopSignal.aborted ? "timeout" : "network_error";
      steps.push({
        stepIndex, model, thinkingLevel, status: 0,
        inputTokens: null, outputTokens: null, thinkingTokens: null,
        toolCallsCount: 0, latencyMs, stopReason,
      });
      await config.report?.({
        purpose, model, status: 0, cached: 0, searches: 0,
        turnId: config.turnId, stepIndex, thinkingLevel, toolCallsCount: 0, latencyMs, stopReason,
      }).catch(() => undefined);
      return {
        text: null,
        artifacts: [...verifiedArtifacts.values()],
        degraded: verifiedArtifacts.size > 0,
        degradedReason: loopSignal.aborted ? "timeout" : undefined,
        stopReason,
        steps,
        toolCallsTotal,
      };
    }

    const latencyMs = Math.round(performance.now() - stepStarted);
    const { usage, cached, searches } = parseUsageMetadata(body, model);
    if (usage) cumulativeInputTokens += usage.input;

    if (status === 429) {
      const stopReason = verifiedArtifacts.size > 0 ? "rate_limit_degraded" : "rate_limit";
      steps.push({
        stepIndex, model, thinkingLevel, status,
        inputTokens: usage?.input ?? null, outputTokens: usage?.output ?? null, thinkingTokens: usage?.thinking ?? null,
        toolCallsCount: 0, latencyMs, stopReason,
      });
      await config.report?.({
        purpose, model, status, usage, cached, searches,
        turnId: config.turnId, stepIndex, thinkingLevel, toolCallsCount: 0, latencyMs, stopReason,
      }).catch(() => undefined);
      return {
        text: null,
        artifacts: [...verifiedArtifacts.values()],
        degraded: verifiedArtifacts.size > 0,
        degradedReason: "rate_limit",
        httpStatus: 429,
        stopReason,
        steps,
        toolCallsTotal,
      };
    }

    if (status < 200 || status >= 300) {
      const stopReason = `http_${status}`;
      steps.push({
        stepIndex, model, thinkingLevel, status,
        inputTokens: usage?.input ?? null, outputTokens: usage?.output ?? null, thinkingTokens: usage?.thinking ?? null,
        toolCallsCount: 0, latencyMs, stopReason,
      });
      await config.report?.({
        purpose, model, status, usage, cached, searches,
        turnId: config.turnId, stepIndex, thinkingLevel, toolCallsCount: 0, latencyMs, stopReason,
      }).catch(() => undefined);
      return {
        text: null,
        artifacts: [...verifiedArtifacts.values()],
        degraded: verifiedArtifacts.size > 0,
        httpStatus: status,
        stopReason,
        steps,
        toolCallsTotal,
      };
    }

    const candidates = record(body)?.candidates;
    const first = Array.isArray(candidates) ? record(candidates[0]) : null;
    const rawContent = record(first?.content);
    const rawParts = Array.isArray(rawContent?.parts)
      ? rawContent.parts.filter((part): part is Record<string, unknown> => Boolean(record(part)))
      : [];
    const calls = allowTools ? extractFunctionCalls(rawParts) : [];
    const text = extractTextFromParts(rawParts);

    if (!calls.length) {
      const stopReason = typeof first?.finishReason === "string" ? first.finishReason : "STOP";
      steps.push({
        stepIndex, model, thinkingLevel, status,
        inputTokens: usage?.input ?? null, outputTokens: usage?.output ?? null, thinkingTokens: usage?.thinking ?? null,
        toolCallsCount: 0, latencyMs, stopReason,
      });
      await config.report?.({
        purpose, model, status, usage, cached, searches,
        turnId: config.turnId, stepIndex, thinkingLevel, toolCallsCount: 0, latencyMs, stopReason,
      }).catch(() => undefined);
      return {
        text,
        artifacts: [...verifiedArtifacts.values()],
        degraded: false,
        httpStatus: status,
        stopReason,
        steps,
        toolCallsTotal,
      };
    }

    // Preserve candidates[0].content completely unmodified (including thought + opaque thoughtSignature).
    workingContents.push(rawContent as OracleRawContent);

    const remainingSlots = Math.max(0, maxToolCallsTotal - toolCallsTotal);
    const batch = calls.slice(0, remainingSlots);
    const overflow = calls.slice(remainingSlots);
    steps.push({
      stepIndex, model, thinkingLevel, status,
      inputTokens: usage?.input ?? null, outputTokens: usage?.output ?? null, thinkingTokens: usage?.thinking ?? null,
      toolCallsCount: batch.length, latencyMs, stopReason: "tool_call",
    });
    await config.report?.({
      purpose, model, status, usage, cached, searches,
      turnId: config.turnId, stepIndex, thinkingLevel, toolCallsCount: batch.length, latencyMs, stopReason: "tool_call",
    }).catch(() => undefined);

    lastRoundEmpty = false;
    const responseParts: Record<string, unknown>[] = [];

    // Guardrail #1: only include `id` inside functionResponse when incoming functionCall carried an `id`.
    const buildResponsePart = (call: IncomingCall, payload: Record<string, unknown>) => ({
      functionResponse: {
        name: call.name,
        ...(call.id ? { id: call.id } : {}),
        response: payload,
      },
    });

    for (const call of batch) {
      toolCallsTotal++;
      const tool = toolMap.get(call.name);
      const callKey = canonicalToolCallKey(call.name, call.args);

      if (!tool) {
        responseParts.push(buildResponsePart(call, { status: "UNKNOWN_TOOL", hint: "Use only declared tools." }));
        continue;
      }

      if (seenCalls.has(callKey)) {
        responseParts.push(buildResponsePart(call, { status: "ALREADY_QUERIED", hint: "Reuse previous data or answer now." }));
        continue;
      }
      seenCalls.add(callKey);

      config.onStatus?.({
        step: Math.min(stepIndex + 1, maxSteps),
        maxSteps,
        label: tool.label(call.args),
      });

      const toolSignal = AbortSignal.any([loopSignal, AbortSignal.timeout(perToolTimeoutMs)]);
      let onAbort: (() => void) | undefined;
      try {
        const timeoutPromise = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new Error("TOOL_TIMEOUT"));
          if (toolSignal.aborted) {
            onAbort();
          } else {
            toolSignal.addEventListener("abort", onAbort, { once: true });
          }
        });
        const result = await Promise.race([
          tool.execute(call.args, { signal: toolSignal, addArtifact }),
          timeoutPromise,
        ]);
        if (result.emptyResult) lastRoundEmpty = true;
        responseParts.push(buildResponsePart(call, result.response));
      } catch {
        lastRoundEmpty = true;
        if (toolSignal.aborted) {
          responseParts.push(buildResponsePart(call, { status: "TOOL_TIMEOUT", hint: "Tool timed out; answer using available results." }));
        } else {
          responseParts.push(buildResponsePart(call, { status: "TOOL_ERROR", hint: "Catalog temporarily unavailable." }));
        }
      } finally {
        if (onAbort) toolSignal.removeEventListener("abort", onAbort);
      }
    }

    // Keep functionResponse count strictly equal to functionCall count so Gemini never returns HTTP 400.
    for (const call of overflow) {
      responseParts.push(buildResponsePart(call, {
        status: "TOOL_BUDGET_REACHED",
        hint: "Tool call budget reached; answer now using available verified results.",
      }));
    }

    workingContents.push({ role: "user", parts: responseParts });
  }

  return {
    text: null,
    artifacts: [...verifiedArtifacts.values()],
    degraded: verifiedArtifacts.size > 0,
    degradedReason: "budget",
    stopReason: "max_steps",
    steps,
    toolCallsTotal,
  };
}
