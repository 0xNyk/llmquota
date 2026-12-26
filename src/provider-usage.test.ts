import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  claudeRequestAvailability,
  collectClaudeUsageWindows,
  isClaudeUsagePayload,
  reconcileClaudeActiveProfile,
} from "./providers/claude.js";
import {
  codexBlockedLimits,
  codexRequestAvailability,
  codexUsageScore,
  collectCodexUsageWindows,
  isCodexUsagePayload,
} from "./providers/codex.js";
import {
  collectCursorUsageWindows,
  cursorRequestAvailability,
  cursorUsageHint,
  cursorInstalled,
  cursorStateDbCandidates,
  cursorCliAuthCandidates,
  isCursorUsagePayload,
  readCursorAuthFromCandidates,
} from "./providers/cursor.js";
import {
  buildHermesMeters,
  discoverNousSlotsWithFallback,
  hermesAvailabilityScore,
  hermesEntitlementHint,
  hermesGlobalAuthPath,
  hermesProviderAccessToken,
  hermesPaidAccessAllowed,
  hermesRequestAvailability,
  hermesScheduledPlanChange,
  hermesSubscriptionLabels,
  hermesUsageScore,
  isNousAccountPayload,
  mergeHermesAuthFallback,
  nousPurchasedCreditMeter,
} from "./providers/hermes.js";
import { pickFighter, primaryMeter } from "./collect.js";
import { renderRoster } from "./render.js";
import { baseSnapshot } from "./snapshot.js";
import { availability, soonestReset } from "./tui-model.js";
import { availabilityScore, fetchJson } from "./util.js";
import { meterSlot } from "./tui-card-body.js";
import {
  parseHermesModelConfig,
  parseCursorModelConfig,
  parseJsonModelConfig,
  parseTomlModelConfig,
  readClaudeActiveSelection,
  readCodexActiveSelection,
  readCursorActiveSelection,
  readGrokActiveSelection,
  readHermesActiveSelection,
} from "./active-selection.js";

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg);
  console.log(`ok    ${msg}`);
}

{
  const change = hermesScheduledPlanChange({
    subscription: {
      plan: "ultra",
      pending_plan: "pro",
      current_period_end: "2026-08-12T00:00:00.000Z",
    },
  });
  assert(change?.kind === "downgrade", "Hermes named pending plan is classified as downgrade");
  assert(change?.nextPlan === "Pro", "Hermes named pending plan is preserved");
}

{
  const staleSilo = baseSnapshot({ id: "claude", displayName: "Claude · personal", installed: true });
  staleSilo.profileId = "personal";
  staleSilo.profileLabel = "personal";
  staleSilo.active = true;
  staleSilo.auth = "missing";
  const signedInDefault = baseSnapshot({ id: "claude", displayName: "Claude", installed: true });
  signedInDefault.profileId = "default";
  signedInDefault.profileLabel = "default";
  signedInDefault.auth = "ok";
  signedInDefault.active = false;
  const reconciled = reconcileClaudeActiveProfile([staleSilo, signedInDefault]);
  assert(reconciled[1]?.active === true && reconciled[0]?.active === false,
    "Claude signed-in default replaces a stale active silo profile");

  staleSilo.auth = "ok";
  staleSilo.active = true;
  signedInDefault.active = false;
  reconcileClaudeActiveProfile([staleSilo, signedInDefault]);
  assert(staleSilo.active === true && signedInDefault.active === false,
    "Claude keeps an authenticated configured silo profile active");
}

{
  const hermes = parseHermesModelConfig(`
model:
  default: gpt-5.6-sol
  provider: openai-codex
providers: {}
`);
  assert(hermes.provider === "openai-codex" && hermes.model === "gpt-5.6-sol",
    "Hermes runtime provider and model parse from model config");
  const flatHermes = parseHermesModelConfig("model: z-ai/glm-4.7-flash\n");
  assert(flatHermes.model === "z-ai/glm-4.7-flash" && flatHermes.provider == null,
    "Hermes legacy flat model remains detectable without inventing provider");
  const envHermes = parseHermesModelConfig(
    "model:\n  default: ${HERMES_TEST_MODEL}\n  provider: ${HERMES_TEST_PROVIDER}\n",
    { HERMES_TEST_MODEL: "env-model", HERMES_TEST_PROVIDER: "env-provider" },
  );
  assert(envHermes.provider === "env-provider" && envHermes.model === "env-model",
    "Hermes environment-expanded runtime selection detected");
  const claude = parseJsonModelConfig('{"model":"sonnet"}', "Anthropic");
  assert(claude.provider === "Anthropic" && claude.model === "sonnet",
    "Claude configured model parses from settings JSON");
  const cursor = parseCursorModelConfig(JSON.stringify({
    model: { modelId: "fallback-model" },
    selectedModel: { modelId: "grok-4.5" },
  }));
  assert(cursor.provider === "Cursor" && cursor.model === "grok-4.5",
    "Cursor selected model parses from CLI config");
  const codex = parseTomlModelConfig('model = "gpt-5.5"\nmodel_provider = "openai"\n');
  assert(codex.provider === "openai" && codex.model === "gpt-5.5",
    "Codex configured provider and model parse from top-level TOML");
  const grok = parseTomlModelConfig('[models]\ndefault = "grok-build"\n', {
    section: "models",
    defaultProvider: "xAI",
  });
  assert(grok.provider === "xAI" && grok.model === "grok-build",
    "Grok configured new-session model parses from models table");

  const dir = mkdtempSync(join(tmpdir(), "llmquota-selection-"));
  try {
    writeFileSync(join(dir, "config.yaml"), "model:\n  default: hermes-model\n  provider: nous\n");
    const selectedHermes = readHermesActiveSelection(dir);
    assert(selectedHermes.provider === "nous" && selectedHermes.model === "hermes-model",
      "Hermes active selection reads its runtime config file");

    const claudeCwd = join(dir, "claude-workspace");
    const claudeProject = join(dir, "projects", claudeCwd.replace(/\//g, "-"));
    mkdirSync(claudeProject, { recursive: true });
    writeFileSync(join(dir, "settings.json"), '{"model":"configured-claude"}');
    writeFileSync(join(claudeProject, "session.jsonl"), [
      JSON.stringify({
        type: "assistant",
        cwd: claudeCwd,
        message: { model: "claude-opus-4-8" },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: claudeCwd,
        message: { model: "<synthetic>" },
        error: "rate_limit",
      }),
    ].join("\n"));
    assert(readClaudeActiveSelection(dir, claudeCwd).model === "claude-opus-4-8",
      "Claude latest real workspace model overrides configured default");

    writeFileSync(join(dir, "config.toml"), 'model = "configured-codex"\n');
    const sessionDir = join(dir, "sessions", "2026", "07", "15");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "rollout-test-thread.jsonl"),
      '{"type":"turn_context","payload":{"model":"active-codex"}}\n',
    );
    const selectedCodex = readCodexActiveSelection(dir, "test-thread");
    assert(selectedCodex.model === "active-codex",
      "Codex current-thread model overrides configured default");

    writeFileSync(join(dir, "cli-config.json"), '{"model":{"modelId":"cursor-live"}}');
    const selectedCursor = readCursorActiveSelection(dir);
    assert(selectedCursor.model === "cursor-live",
      "Cursor configured model reads from its CLI config file");

    writeFileSync(join(dir, "active_sessions.json"), '[{"model_id":"grok-live","provider":"xai"}]');
    const selectedGrok = readGrokActiveSelection(dir);
    assert(selectedGrok.provider === "xai" && selectedGrok.model === "grok-live",
      "Grok active session model overrides configured default");

    rmSync(join(dir, "active_sessions.json"));
    const grokCwd = join(dir, "workspace");
    const grokSession = join(dir, "sessions", encodeURIComponent(grokCwd), "session-1");
    mkdirSync(grokSession, { recursive: true });
    writeFileSync(join(grokSession, "summary.json"), JSON.stringify({
      info: { cwd: grokCwd },
      current_model_id: "grok-4.5",
      last_active_at: "2026-07-15T12:00:00Z",
    }));
    assert(readGrokActiveSelection(dir, grokCwd).model === "grok-4.5",
      "Grok latest workspace session model detected from current CLI summary");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const validators = [
    [isClaudeUsagePayload, { five_hour: null }],
    [isCodexUsagePayload, { rate_limit: null }],
    [isCursorUsagePayload, { planUsage: null }],
    [isNousAccountPayload, { paid_service_access: null }],
  ] as const;
  for (const [validate, recognizable] of validators) {
    assert(!validate({}), "empty successful provider payload rejected");
    assert(!validate({ ...recognizable, error: "upstream failure" }),
      "error-shaped successful provider payload rejected");
    assert(validate(recognizable), "known null provider field remains recognizable evidence");
  }
}

{
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => {
      throw new TypeError("fixture network failure");
    }) as typeof fetch;
    const failed = await fetchJson("https://example.invalid/usage");
    assert(!failed.ok && failed.status === 0 && failed.json == null,
      "provider network rejection becomes an isolated HTTP-0 result");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

{
  const now = Date.parse("2026-07-15T00:00:00Z");
  const windows = collectCodexUsageWindows({
    rate_limit: {
      primary_window: {
        used_percent: 16,
        limit_window_seconds: 604800,
        reset_after_seconds: 3600,
      },
    },
    additional_rate_limits: [{
      limit_name: "spark",
      rate_limit: {
        primary_window: { used_percent: 5, reset_at: 1784163600 },
        secondary_window: { used_percent: 9, reset_after_seconds: 7200 },
      },
    }],
    credits: { balance: "0", has_credits: false, unlimited: false },
    rate_limit_reset_credits: { available_count: 4 },
  }, now);
  assert(windows.find((w) => w.name === "primary")?.resetsAt === "2026-07-15T01:00:00.000Z",
    "Codex reset_after_seconds becomes a real absolute reset");
  assert(windows.some((w) => w.name === "spark_secondary" && w.usedPercent === 9),
    "Codex additional secondary windows detected");
  assert(windows.find((w) => w.name === "credits")?.detail === "balance 0 · none available",
    "Codex credit balance retained without invented currency");
  assert(/4 rate-limit resets available/.test(
    windows.find((w) => w.name === "reset_credits")?.detail || ""),
  "Codex rate-limit reset credits detected");
}

{
  const now = Date.parse("2026-07-15T10:00:00Z");
  const windows = collectCodexUsageWindows({
    rate_limit: {
      primary_window: {
        used_percent: 12,
        reset_at: 9e15,
        reset_after_seconds: 1800,
      },
    },
  }, now);
  assert(windows[0]?.resetsAt === "2026-07-15T10:30:00.000Z",
    "Codex valid relative reset survives a malformed absolute reset");
}

{
  const denied = {
    rate_limit: {
      allowed: false,
      limit_reached: false,
      primary_window: { used_percent: 17, limit_window_seconds: 604800 },
    },
    additional_rate_limits: [{
      limit_name: "model pool",
      rate_limit: {
        allowed: true,
        limit_reached: true,
        primary_window: { used_percent: 100 },
      },
    }],
    credits: { has_credits: false },
  };
  const windows = collectCodexUsageWindows(denied, Date.now(), "model-pool");
  assert(windows.find((w) => w.name === "primary")?.usedPercent === 17,
    "Codex denial does not rewrite measured utilization to a fake 100%");
  assert(codexBlockedLimits(denied).join(",") === "primary,model pool",
    "Codex explicit primary and model-pool blocking states detected");
  assert(codexUsageScore(denied, windows, "model pool") === 100,
    "Codex active-model denial drives provider availability independently of measured percent");
  const unrelatedWindows = collectCodexUsageWindows(denied, Date.now(), "gpt-5.6-sol");
  assert(unrelatedWindows.find((w) => w.name === "model pool")?.affectsAvailability === false,
    "Codex unrelated model pool remains visible without blocking the active model");
  assert(codexUsageScore(denied, unrelatedWindows, "gpt-5.6-sol") === 100,
    "Codex primary denial still blocks every model");
  const credits = windows.find((w) => w.name === "credits");
  assert(credits?.detail === "none available",
    "Codex explicit no-credit state retained without a supplied balance");
  assert(credits?.affectsAvailability === false,
    "Codex credit availability remains a nonblocking billing fact");
}

{
  const modelOnlyDenied = {
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 17, limit_window_seconds: 604800 },
    },
    code_review_rate_limit: {
      allowed: false,
      primary_window: { used_percent: 100 },
    },
    additional_rate_limits: [{
      limit_name: "GPT-5.3-Codex-Spark",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100 },
      },
    }],
  };
  const current = collectCodexUsageWindows(modelOnlyDenied, Date.now(), "gpt-5.6-sol");
  assert(current.find((w) => w.name === "code_review")?.affectsAvailability === false,
    "Codex code-review quota remains visible without blocking normal inference");
  assert(codexUsageScore(modelOnlyDenied, current, "gpt-5.6-sol") === 17,
    "Codex unrelated exhausted model and code-review pools do not block the active model");
  assert(codexRequestAvailability(modelOnlyDenied, "gpt-5.6-sol", 17) === "available",
    "Codex explicit primary allowance proves the active model is available");
  const roundedFull = {
    rate_limit: {
      allowed: true,
      limit_reached: false,
      primary_window: { used_percent: 100, limit_window_seconds: 604800 },
    },
  };
  assert(codexRequestAvailability(roundedFull, "gpt-5.6-sol", 100) === "available",
    "Codex explicit allowance outranks a rounded 100% meter");
  const spark = collectCodexUsageWindows(modelOnlyDenied, Date.now(), "gpt-5.3-codex-spark");
  assert(codexUsageScore(modelOnlyDenied, spark, "gpt-5.3-codex-spark") === 100,
    "Codex matching exhausted model pool blocks the active model");
  assert(codexRequestAvailability(modelOnlyDenied, "gpt-5.3-codex-spark", 100) === "blocked",
    "Codex explicit matching model denial proves the active model is blocked");
}

{
  const windows = collectClaudeUsageWindows({
    five_hour: { utilization: 0.5, resets_at: "2026-07-15T12:00:00Z" },
    seven_day: { utilization: 42, resets_at: "2026-07-20T12:00:00Z" },
    spend: {
      used: { amount_minor: 53411, currency: "EUR", exponent: 2 },
      limit: { amount_minor: 55000, currency: "EUR", exponent: 2 },
      percent: 97,
      enabled: false,
      disabled_reason: "out_of_credits",
    },
    extra_usage: {
      utilization: 97.11090909090909,
      is_enabled: false,
      disabled_reason: "out_of_credits",
    },
    limits: [
      { kind: "session", group: "session", percent: 0.5, is_active: true },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 66,
        resets_at: "2026-07-20T12:00:00Z",
        is_active: true,
        scope: { model: { display_name: "Fable" } },
      },
      { kind: "inactive_pool", percent: 100, is_active: false },
    ],
  });
  assert(windows.find((w) => w.name === "five_hour")?.usedPercent === 0.5,
    "Claude utilization is already percentage points");
  assert(windows.find((w) => w.name === "seven_day")?.usedPercent === 42,
    "Claude weekly utilization preserved");
  const spend = windows.find((w) => w.name === "extra_usage");
  assert(spend?.usedPercent === 97.11090909090909,
    "Claude precise extra-usage utilization preferred");
  assert(/€534\.11.*€550\.00/.test(spend?.detail || ""),
    "Claude extra-usage money uses authoritative minor units");
  assert(/disabled \(out of credits\)/.test(spend?.detail || ""),
    "Claude extra-usage disabled reason retained");
  assert(spend?.affectsAvailability === false,
    "Claude extra-usage billing does not claim request blocking");
  const amountOnly = collectClaudeUsageWindows({
    spend: {
      used: { amount_minor: 1250, currency: "USD", exponent: 2 },
      limit: { amount_minor: 5000, currency: "USD", exponent: 2 },
    },
  }).find((w) => w.name === "extra_usage");
  assert(amountOnly?.usedPercent == null && /\$12\.50.*\$50\.00/.test(amountOnly?.detail || ""),
    "Claude keeps authoritative extra-usage amounts when percent is absent");
  assert(windows.some((w) => w.name === "weekly_scoped" && w.label === "Fable"),
    "Claude active dynamic scoped limits detected");
  assert(!windows.some((w) => w.name === "inactive_pool"),
    "Claude inactive dynamic limits omitted");
  assert(windows.filter((w) => w.name === "five_hour").length === 1,
    "Claude dynamic limits deduplicate legacy windows");

  const paidPayload = {
    seven_day: { utilization: 100, resets_at: "2026-07-20T12:00:00Z" },
    extra_usage: { is_enabled: true, utilization: 42 },
  };
  assert(
    claudeRequestAvailability(paidPayload, collectClaudeUsageWindows(paidPayload)) === "available",
    "Claude enabled extra usage with measured headroom prevents a false cooldown",
  );
  const paidUnknown = {
    seven_day: { utilization: 100, resets_at: "2026-07-20T12:00:00Z" },
    extra_usage: { is_enabled: true },
  };
  assert(
    claudeRequestAvailability(paidUnknown, collectClaudeUsageWindows(paidUnknown)) === "unknown",
    "Claude does not invent paid headroom when its utilization is missing",
  );
}

{
  const globalAuth = {
    providers: { nous: { access_token: "global-token" } },
    credential_pool: {
      nous: [{ id: "global", access_token: "global-pool-token" }],
    },
  };
  const fallback = mergeHermesAuthFallback(
    { providers: {}, credential_pool: { nous: [] } },
    globalAuth,
  );
  assert(fallback.providerFromGlobal, "Hermes profile inherits missing global provider state");
  assert(fallback.poolFromGlobal, "Hermes empty profile pool inherits global pool");
  assert(fallback.auth.providers?.nous?.access_token === "global-token",
    "Hermes global provider fallback retains source state");
  assert(fallback.auth.credential_pool?.nous?.[0]?.id === "global",
    "Hermes global pool fallback retains source entries");
  assert(
    hermesProviderAccessToken({
      providers: { "openai-codex": { tokens: { access_token: "nested-token" } } },
    }, "OpenAI Codex") === "nested-token",
    "Hermes active provider token resolves nested OAuth state across label variants",
  );
  assert(
    hermesProviderAccessToken({
      credential_pool: { "openai-codex": [{ access_token: "pool-token" }] },
    }, "openai-codex") === "pool-token",
    "Hermes active provider token falls back to its credential pool",
  );
  const inheritedSlots = discoverNousSlotsWithFallback(
    { providers: {}, credential_pool: { nous: [] } },
    globalAuth,
    "/tmp/hermes/profiles/work/auth.json",
    "/tmp/hermes/auth.json",
  );
  assert(inheritedSlots.length === 1 && inheritedSlots[0]?.authFilePath === "/tmp/hermes/auth.json",
    "Hermes inherited credential keeps global persistence ownership");

  const shadowed = mergeHermesAuthFallback(
    {
      providers: { nous: { access_token: "profile-token" } },
      credential_pool: {
        nous: [{ id: "profile", access_token: "profile-pool-token" }],
      },
    },
    globalAuth,
  );
  assert(!shadowed.providerFromGlobal && !shadowed.poolFromGlobal,
    "Hermes configured profile shadows global Nous credentials");
  assert(shadowed.auth.credential_pool?.nous?.[0]?.id === "profile",
    "Hermes profile pool wins per-provider");
  assert(
    hermesGlobalAuthPath("/tmp/hermes/profiles/work", "/var/unused") ===
      "/tmp/hermes/auth.json",
    "Hermes Docker-style profile resolves global auth root",
  );
  assert(hermesGlobalAuthPath("/tmp/custom-hermes", "/var/unused") == null,
    "Hermes arbitrary custom home does not inherit unrelated auth");
}

{
  const windows = buildHermesMeters({
    subscription: {
      monthly_credits: 20,
      credits_remaining: 0,
      current_period_end: "2026-08-01T00:00:00Z",
      rollover_credits: 2.25,
    },
    paid_service_access: {
      purchased_credits_remaining: 7.5,
      total_usable_credits: 7.5,
    },
  });
  assert(windows.find((w) => w.name === "subscription")?.usedPercent === 100,
    "Hermes exhausted subscription grant detected");
  assert(/\$2\.25 rollover/.test(windows.find((w) => w.name === "subscription")?.detail || ""),
    "Hermes rollover balance retained");
  assert(/Nous paid credits \$7\.50 remaining · live/.test(
    windows.find((w) => w.name === "topup")?.detail || ""),
    "Hermes paid-credit remainder retained without fake percent");
  const zeroRollover = buildHermesMeters({
    subscription: { monthly_credits: 20, credits_remaining: 5, rollover_credits: 0 },
  });
  assert(!/rollover/.test(zeroRollover[0]?.detail || ""),
    "Hermes zero rollover is omitted");
  assert(/cached 5h ago/.test(nousPurchasedCreditMeter({
    purchased_credits_remaining: 33.1897,
  }, 5 * 3600_000)?.detail || ""),
    "Hermes inactive Nous paid-credit fact includes cache age");
  assert(hermesUsageScore(windows, 7.5) == null,
    "Hermes top-up availability prevents false KO score");
  assert(hermesUsageScore(windows, 0) === 100,
    "Hermes depleted account remains KO");

  const authoritative = {
    subscription: { monthly_credits: 20, credits_remaining: 15 },
    paid_service_access: { allowed: false, reason: "account_missing" },
  };
  assert(hermesPaidAccessAllowed(authoritative) === false,
    "Hermes preferred allowed entitlement field detected");
  assert(/account unavailable/i.test(hermesEntitlementHint(authoritative) || ""),
    "Hermes account-missing entitlement is not mislabeled credits depleted");
  const deniedWindows = buildHermesMeters(authoritative);
  assert(deniedWindows[0]?.usedPercent === 25,
    "Hermes denial does not rewrite measured subscription utilization");
  assert(hermesAvailabilityScore(authoritative, deniedWindows, null) === 100,
    "Hermes explicit paid-service denial drives provider availability");
  assert(
    hermesPaidAccessAllowed({ paid_service_access: { allowed: true, paid_access: false } }) === true,
    "Hermes allowed entitlement wins over legacy paid_access conflict",
  );
  assert(
    hermesRequestAvailability({ paid_service_access: { allowed: true } }, 100, null) === "available",
    "Hermes explicit paid entitlement outranks a rounded 100% meter",
  );
  const memberSpendPayload = {
    paid_service_access: {
      member_spend_usd: "12.50",
      member_spend_cap_usd: 20,
      member_spend_cap_remaining_usd: "7.50",
      member_spend_cap_exceeded: false,
    },
  };
  const memberSpend = buildHermesMeters(memberSpendPayload)
    .find((w) => w.name === "member_spend");
  assert(memberSpend?.usedPercent === 62.5 && /\$12\.50.*\$20\.00/.test(memberSpend.detail || ""),
    "Hermes member spend and cap retain authoritative decimal units");
  const uncappedSpend = buildHermesMeters({
    paid_service_access: { member_spend_usd: "666.79", member_spend_cap_usd: null },
  }).find((w) => w.name === "member_spend");
  assert(uncappedSpend?.usedPercent == null && /\$666\.79 member spend/.test(uncappedSpend?.detail || ""),
    "Hermes member spend remains visible without inventing a cap percentage");
  const capped = { paid_service_access: { member_spend_cap_exceeded: true } };
  assert(hermesAvailabilityScore(capped, [], null) === 100 &&
    hermesRequestAvailability(capped, null, null) === "blocked",
  "Hermes explicit member spend cap exhaustion blocks unknown entitlement");
  assert(/member spend cap reached/i.test(hermesEntitlementHint(capped) || ""),
    "Hermes member spend cap explains the billing block");
  assert(hermesRequestAvailability({
    paid_service_access: { allowed: true, member_spend_cap_exceeded: true },
  }, 100, null) === "available",
  "Hermes aggregate allowance wins over a contradictory cap subfield");

  const malformed = buildHermesMeters({
    subscription: { monthly_credits: Number.NaN, credits_remaining: 10 },
    paid_service_access: { total_usable_credits: Number.NaN },
  });
  assert(malformed.length === 0, "Hermes malformed monetary facts stay unknown");
  assert(buildHermesMeters({
    subscription: { monthly_credits: 20, credits_remaining: -1 },
  }).length === 0, "Hermes negative subscription balance stays unknown");
  assert(buildHermesMeters({
    paid_service_access: { purchased_credits_remaining: -1, total_usable_credits: -2 },
  }).length === 0, "Hermes negative paid-credit balances stay unknown");
  const aggregateFallback = buildHermesMeters({
    paid_service_access: { purchased_credits_remaining: 3, total_usable_credits: -2 },
  });
  assert(/\$3\.00 remaining/.test(aggregateFallback[0]?.detail || ""),
    "Hermes valid paid credits survive a malformed aggregate balance");

  const accessFallback = buildHermesMeters({
    subscription: { monthly_credits: 20 },
    paid_service_access: {
      subscription_credits_remaining: 5,
      purchased_credits_remaining: 3,
      total_usable_credits: 8,
    },
  });
  assert(accessFallback.find((w) => w.name === "subscription")?.usedPercent === 75,
    "Hermes access entitlement fills missing subscription remainder");
  assert(/subscription \$5\.00.*paid \$3\.00 remaining/.test(
    accessFallback.find((w) => w.name === "topup")?.detail || ""),
  "Hermes usable-credit components remain distinct");
  const labels = hermesSubscriptionLabels({
    paid_service_access: {
      allowed: true,
      subscription_tier: 2,
      subscription_monthly_charge: 20,
    },
  });
  assert(labels.plan === "tier 2" && labels.subscription === "Nous tier 2 · $20.00/mo",
    "Hermes entitlement tier and charge fill missing subscription object");
}

{
  const mac = cursorStateDbCandidates({
    platform: "darwin",
    env: {},
    homeDir: "/tmp/llmquota-macos-home",
  });
  assert(mac[0] === "/tmp/llmquota-macos-home/Library/Application Support/Cursor/User/globalStorage/state.vscdb",
    "Cursor macOS IDE state path detected");
  const linux = cursorStateDbCandidates({
    platform: "linux",
    env: { XDG_CONFIG_HOME: "/var/config" },
    homeDir: "/tmp/llmquota-linux-home",
  });
  assert(linux[0] === "/var/config/Cursor/User/globalStorage/state.vscdb",
    "Cursor Linux XDG state path detected");
  const windows = cursorStateDbCandidates({
    platform: "win32",
    env: { APPDATA: "C:\\TestHome\\AppData\\Roaming" },
    homeDir: "C:\\TestHome",
  });
  assert(windows[0] === "C:\\TestHome\\AppData\\Roaming\\Cursor\\User\\globalStorage\\state.vscdb",
    "Cursor Windows APPDATA state path detected");
  const override = cursorStateDbCandidates({
    platform: "linux",
    env: { LLMQUOTA_CURSOR_STATE_DB: "/custom/cursor.vscdb" },
    homeDir: "/tmp/llmquota-linux-home",
  });
  assert(override[0] === "/custom/cursor.vscdb" && override.length === 1,
    "Cursor explicit state database override wins");

  const dir = mkdtempSync(join(tmpdir(), "llmquota-cursor-"));
  try {
    const malformed = join(dir, "state.vscdb");
    writeFileSync(malformed, "not sqlite");
    // Pin CLI auth lookup to the empty temp dir so a real Cursor CLI login on the
    // host cannot satisfy the fallback and mask the malformed-state error.
    const auth = readCursorAuthFromCandidates([malformed], {
      homeDir: dir,
      platform: "linux",
      env: {},
    });
    assert(auth.dbPath === malformed && auth.error != null,
      "Cursor malformed local state is isolated without throwing");
    assert(cursorInstalled(false, auth), "Cursor IDE-only state counts as installed");

    const valid = join(dir, "valid.vscdb");
    const db = new DatabaseSync(valid);
    try {
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
      insert.run("cursorAuth/accessToken", "fixture-token");
      insert.run("cursorAuth/cachedEmail", "cursor@example.test");
      insert.run("cursorAuth/stripeMembershipType", "pro");
      insert.run("cursorAuth/stripeSubscriptionStatus", "active");
    } finally {
      db.close();
    }
    const fallback = readCursorAuthFromCandidates([malformed, valid]);
    assert(fallback.dbPath === valid && fallback.error == null,
      "Cursor discovery skips an unreadable candidate when a valid state database follows");
    assert(fallback.accessToken === "fixture-token" && fallback.membership === "pro",
      "Cursor auth and subscription facts are read from IDE state");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const linuxDir = mkdtempSync(join(tmpdir(), "llmquota-cursor-cli-linux-"));
  try {
    const linuxHome = linuxDir;
    const linuxConfigDir = join(linuxHome, ".config", "cursor");
    const legacyCursorDir = join(linuxHome, ".cursor");
    mkdirSync(linuxConfigDir, { recursive: true });
    mkdirSync(legacyCursorDir, { recursive: true });

    const linuxCliCandidates = cursorCliAuthCandidates({
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(linuxCliCandidates.length === 2,
      "Cursor CLI auth has two candidate paths on Linux");
    assert(linuxCliCandidates[0] === join(linuxHome, ".config", "cursor", "auth.json"),
      "Cursor CLI auth primary path on Linux is .config/cursor/auth.json");
    assert(linuxCliCandidates[1] === join(linuxHome, ".cursor", "auth.json"),
      "Cursor CLI auth fallback path on Linux is .cursor/auth.json");

    const xdgPath = linuxCliCandidates[0]!;
    writeFileSync(xdgPath, JSON.stringify({
      accessToken: "xdg-token-linux",
      email: "xdg@linux.test",
    }));

    const xdgAuth = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(xdgAuth.accessToken === "xdg-token-linux" && xdgAuth.email === "xdg@linux.test",
      "Cursor CLI XDG auth.json is read when IDE state.vscdb is absent on Linux");
    assert(xdgAuth.source === "cli_file",
      "Cursor CLI auth source is correctly identified");
    assert(xdgAuth.cliAuthPath === xdgPath,
      "Cursor CLI XDG auth path is captured in result");

    const legacyPath = linuxCliCandidates[1]!;
    writeFileSync(legacyPath, JSON.stringify({
      accessToken: "legacy-token-linux",
      email: "legacy@linux.test",
    }));

    const bothCliPresent = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(bothCliPresent.accessToken === "xdg-token-linux",
      "Cursor prefers XDG CLI auth when both XDG and legacy paths exist");
    assert(bothCliPresent.cliAuthPath === xdgPath,
      "Cursor returns XDG path when both CLI paths exist");

    rmSync(xdgPath);
    const legacyOnly = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(legacyOnly.accessToken === "legacy-token-linux",
      "Cursor falls back to legacy .cursor/auth.json when XDG path is absent");
    assert(legacyOnly.cliAuthPath === legacyPath,
      "Cursor returns legacy path when only legacy CLI auth exists");

    const validDb = join(linuxHome, "state.vscdb");
    const db = new DatabaseSync(validDb);
    try {
      db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
      insert.run("cursorAuth/accessToken", "ide-token-456");
      insert.run("cursorAuth/cachedEmail", "ide@example.test");
      insert.run("cursorAuth/stripeMembershipType", "ultra");
    } finally {
      db.close();
    }

    const bothPresent = readCursorAuthFromCandidates([validDb], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(bothPresent.accessToken === "ide-token-456" && bothPresent.email === "ide@example.test",
      "Cursor IDE state.vscdb is preferred when both IDE and CLI auth exist");
    assert(bothPresent.source === "ide_vscdb",
      "Cursor IDE source is correctly identified when both exist");

    writeFileSync(xdgPath, JSON.stringify({
      accessToken: "xdg-token-linux",
      email: "xdg@linux.test",
    }));

    const malformedDb = join(linuxHome, "malformed.vscdb");
    writeFileSync(malformedDb, "not sqlite");
    const cliFallback = readCursorAuthFromCandidates([malformedDb], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(cliFallback.accessToken === "xdg-token-linux",
      "Cursor falls back to CLI auth when IDE state.vscdb is malformed");
    assert(cliFallback.source === "cli_file",
      "Cursor source is CLI when falling back from malformed IDE state");

    writeFileSync(xdgPath, JSON.stringify({
      accessToken: "",
      email: "empty@example.test",
    }));
    writeFileSync(legacyPath, JSON.stringify({
      accessToken: "",
      email: "empty2@example.test",
    }));
    const emptyToken = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(emptyToken.accessToken === null,
      "Cursor CLI auth with empty token returns null");

    writeFileSync(xdgPath, "not json");
    const invalidJson = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(invalidJson.accessToken === null,
      "Cursor CLI auth with invalid JSON returns null");

    rmSync(xdgPath);
    rmSync(legacyPath);
    const neitherPresent = readCursorAuthFromCandidates([], {
      homeDir: linuxHome,
      platform: "linux",
      env: {},
    });
    assert(neitherPresent.accessToken === null && neitherPresent.source === null,
      "Cursor returns null when neither IDE nor CLI auth exists");
  } finally {
    rmSync(linuxDir, { recursive: true, force: true });
  }

  const macDir = mkdtempSync(join(tmpdir(), "llmquota-cursor-cli-mac-"));
  try {
    const macHome = macDir;
    const macCliCandidates = cursorCliAuthCandidates({
      homeDir: macHome,
      platform: "darwin",
      env: {},
    });
    assert(macCliCandidates.length === 2,
      "Cursor CLI auth has two candidate paths on macOS");
    assert(macCliCandidates[0] === join(macHome, "Library", "Application Support", "cursor", "auth.json"),
      "Cursor CLI auth primary path on macOS uses Library/Application Support/cursor/auth.json");
    assert(macCliCandidates[1] === join(macHome, ".cursor", "auth.json"),
      "Cursor CLI auth fallback path on macOS is .cursor/auth.json");
  } finally {
    rmSync(macDir, { recursive: true, force: true });
  }

  const winDir = mkdtempSync(join(tmpdir(), "llmquota-cursor-cli-win-"));
  try {
    const winHome = winDir;
    const winAppData = join(winHome, "AppData", "Roaming");
    mkdirSync(winAppData, { recursive: true });
    const winCliCandidates = cursorCliAuthCandidates({
      homeDir: winHome,
      platform: "win32",
      env: { APPDATA: winAppData },
    });
    assert(winCliCandidates.length === 2,
      "Cursor CLI auth has two candidate paths on Windows");
    assert(winCliCandidates[0]!.endsWith("AppData\\Roaming\\cursor\\auth.json"),
      "Cursor CLI auth primary path on Windows uses AppData/Roaming/cursor/auth.json");
    assert(winCliCandidates[1]!.endsWith(".cursor\\auth.json"),
      "Cursor CLI auth fallback path on Windows is .cursor/auth.json");
  } finally {
    rmSync(winDir, { recursive: true, force: true });
  }
}

{
  const windows = collectCursorUsageWindows({
    billingCycleStart: "1783573607000",
    billingCycleEnd: "1786252007000",
    planUsage: {
      totalSpend: 108146,
      includedSpend: 40000,
      bonusSpend: 68146,
      limit: 40000,
      autoPercentUsed: 56.837,
      apiPercentUsed: 100,
      totalPercentUsed: 72.09733333333334,
    },
    autoBucketModels: ["grok-4.5", "composer-2"],
    spendLimitUsage: {
      totalSpend: 2451,
      individualLimit: 2000,
      individualUsed: 2451,
      limitType: "user",
    },
  }, "grok-4.5");
  const plan = windows.find((w) => w.name === "plan_total");
  assert(plan?.usedPercent === 72.09733333333334, "Cursor total pool percent preserved");
  assert(/\$1,081\.46 used.*\$400\.00 plan.*\$681\.46 bonus/.test(plan?.detail || ""),
    "Cursor plan, bonus, and consumed value stay distinct");
  assert(plan?.affectsAvailability === false,
    "Cursor aggregate spend remains visible without masquerading as the active pool");
  assert(windows.find((w) => w.name === "auto")?.affectsAvailability === true,
    "Cursor active model binds to its authoritative Auto bucket");
  assert(windows.find((w) => w.name === "api")?.affectsAvailability === false,
    "Cursor inactive named/API pool does not exhaust an Auto-bucket model");
  assert(availabilityScore(windows) === 56.837,
    "Cursor score follows the active model pool instead of the exhausted unrelated pool");
  const liveMessages = {
    autoBucketModels: ["grok-4.5"],
    displayMessage: "You've hit your usage limit",
    autoModelSelectedDisplayMessage: "You've used 57% of your included total usage",
    namedModelSelectedDisplayMessage: "You've used 100% of your included API usage",
  };
  assert(cursorUsageHint(liveMessages, "grok-4.5")?.includes("57%") === true,
    "Cursor hint follows the active Auto pool instead of a contradictory generic warning");
  assert(cursorUsageHint(liveMessages, "claude-fable-5")?.includes("100%") === true,
    "Cursor hint follows the named/API pool for a model outside Auto buckets");
  const billed = windows.find((w) => w.name === "on_demand");
  assert(Math.round(billed?.usedPercent || 0) === 123, "Cursor on-demand cap utilization derived");
  assert(/\$24\.51.*\$20\.00 user cap/.test(billed?.detail || ""),
    "Cursor on-demand spend and cap detected");
  assert(billed?.affectsAvailability === false,
    "Cursor on-demand billing does not claim request blocking");

  const exhaustedIncluded = collectCursorUsageWindows({
    planUsage: { apiPercentUsed: 100 },
    enabled: true,
    spendLimitUsage: { individualUsed: 500, individualLimit: 2000 },
  }, "claude-fable-5");
  assert(cursorRequestAvailability({
    planUsage: { apiPercentUsed: 100 },
    enabled: true,
    spendLimitUsage: { individualUsed: 500, individualLimit: 2000 },
  }, exhaustedIncluded) === "available",
  "Cursor enabled on-demand headroom prevents a false included-pool cooldown");
  assert(cursorRequestAvailability({
    planUsage: { apiPercentUsed: 100 },
    enabled: true,
    spendLimitUsage: { individualUsed: 2000, individualLimit: 2000 },
  }, exhaustedIncluded) === "blocked",
  "Cursor exhausted on-demand cap remains blocked");
  assert(cursorRequestAvailability({
    planUsage: { apiPercentUsed: 100 },
    enabled: true,
    spendLimitUsage: { individualUsed: 500, individualLimit: null },
  }, exhaustedIncluded) === "unknown",
  "Cursor does not infer unlimited paid usage from a missing cap");
}

{
  const p = baseSnapshot({
    id: "test",
    displayName: "Semantic test",
    installed: true,
    auth: "ok",
  });
  p.windows = [
    {
      name: "quota",
      label: "quota",
      usedPercent: 20,
      resetsAt: "2026-08-01T00:00:00Z",
      availableIn: "17d",
      windowSeconds: 7 * 86400,
    },
    {
      name: "billing",
      label: "billing",
      usedPercent: 100,
      resetsAt: "2026-07-16T00:00:00Z",
      availableIn: "1d",
      windowSeconds: 30 * 86400,
      detail: "$10.00 / $10.00 spent",
      affectsAvailability: false,
    },
  ];
  p.score = availabilityScore(p.windows);
  assert(p.score === 20, "billing-only utilization excluded from provider score");
  assert(availability(p) === "ready", "billing-only 100% does not create false KO");
  assert(primaryMeter(p)?.name === "quota", "primary meter prefers blocking quota");
  assert(
    meterSlot(p.windows[0]!, 40, 0).priority < meterSlot(p.windows[1]!, 40, 0).priority,
    "tight cards prioritize request quota over billing utilization",
  );
  assert(soonestReset(p)?.label === "quota", "back-in clock ignores billing-only reset");
  const rendered = renderRoster(
    {
      checkedAt: "2026-07-15T00:00:00Z",
      providers: [p],
      pick: { id: "test", line: "test" },
      pathNotes: [],
    },
    {
      json: false,
      plain: true,
      emoji: false,
      who: false,
      doctor: false,
      refresh: false,
    },
  );
  assert(rendered.includes("billing") && rendered.includes("$10.00 / $10.00 spent"),
    "billing-only meter remains visible in plain output");

  const billingOnly = baseSnapshot({
    id: "billing-only",
    displayName: "Billing only",
    installed: true,
    auth: "ok",
  });
  billingOnly.windows = [p.windows[1]!];
  billingOnly.score = availabilityScore(billingOnly.windows);
  assert(primaryMeter(billingOnly) == null,
    "billing-only account has no false primary quota meter");
}

{
  const unavailable = baseSnapshot({
    id: "offline",
    displayName: "Offline provider",
    installed: true,
    auth: "ok",
  });
  unavailable.error = "usage unavailable (network error)";
  assert(availability(unavailable) === "unknown",
    "authenticated provider with failed usage probe is unknown, not ready");
  const unavailablePick = pickFighter([unavailable]);
  assert(unavailablePick.id == null,
    "provider without current usage evidence is excluded from automatic pick");
  assert(unavailablePick.line.startsWith("usage unavailable"),
    "network-unknown roster is not mislabeled as rate-limit exhaustion");
}

{
  const grok = baseSnapshot({
    id: "grok",
    displayName: "Grok",
    installed: true,
    auth: "ok",
  });
  grok.subscription = "Grok · grok.com OAuth";
  grok.planBilling = {
    planName: "Build",
    cost: null,
    listCost: null,
    renewsOn: null,
    discount: null,
    source: "config",
  };
  grok.score = 6;
  grok.requestAvailability = "available";
  const pick = pickFighter([grok]);
  assert(pick.line.includes("Build") && !pick.line.includes("grok.com OAuth"),
    "recommendation prefers declared product plan over auth transport");
}

{
  const claude = collectClaudeUsageWindows({
    five_hour: { utilization: Number.NaN },
    seven_day: { utilization: 25, resets_at: "definitely-not-a-date" },
    spend: { percent: -1 },
  });
  const cursor = collectCursorUsageWindows({
    billingCycleEnd: "2026-08-01 00:00:00",
    planUsage: { totalPercentUsed: Number.NaN, autoPercentUsed: -1 },
    spendLimitUsage: { individualUsed: 1, individualLimit: 2 },
  });
  const hermes = buildHermesMeters({
    subscription: {
      monthly_credits: 20,
      credits_remaining: 10,
      current_period_end: "tomorrow-ish",
    },
  });
  const codex = collectCodexUsageWindows({
    rate_limit: {
      primary_window: { used_percent: 10, reset_at: Number.MAX_VALUE },
    },
  });
  assert(claude.length === 1 && claude[0]?.resetsAt == null,
    "Claude malformed utilization is omitted and malformed reset stays unknown");
  assert(cursor.length === 1 && cursor[0]?.resetsAt == null,
    "Cursor malformed usage is omitted and malformed billing reset stays unknown");
  assert(hermes[0]?.resetsAt == null, "Hermes malformed subscription reset stays unknown");
  assert(codex[0]?.resetsAt == null, "Codex extreme reset epoch stays unknown without throwing");
}

console.log("\nall provider usage parser tests passed");
