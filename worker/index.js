const DATA_KEY = "market_data_v1";
const SOURCE_TICKERS_URL = "https://raw.githubusercontent.com/simonkiesl-cpu/divflow-tracker/main/scripts/tickers.json";
const CORS_HEADERS = {
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin"
};

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = new Set([env.APP_ORIGIN || "https://simonkiesl-cpu.github.io", "http://localhost:8000"]);
  const headers = { ...CORS_HEADERS };
  if (allowed.has(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function jsonResponse(request, env, body, status = 200) {
  const headers = corsHeaders(request, env);
  headers["Content-Type"] = "application/json; charset=utf-8";
  headers["Cache-Control"] = "no-store";
  return new Response(JSON.stringify(body), { status, headers });
}

function equalSecret(actual, expected) {
  if (!actual || !expected || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

const DAILY_LIMIT = 20;
const MAX_DAILY_QUOTES = 15;

async function eodhd(path, env, budget) {
  if (budget.used >= DAILY_LIMIT) throw new Error("Daily EODHD budget exhausted");
  const delay = Math.max(0, 3200 - (Date.now() - budget.lastRequestAt));
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  budget.used++;
  budget.lastRequestAt = Date.now();
  const url = new URL("https://eodhd.com/api/" + path);
  url.searchParams.set("api_token", env.EODHD_API_TOKEN);
  url.searchParams.set("fmt", "json");
  const response = await fetch(url.toString(), { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("EODHD HTTP " + response.status);
  const json = await response.json();
  if (!Array.isArray(json) && json && (json.code || json.message)) {
    throw new Error("EODHD returned an error");
  }
  return json;
}

function toEurFactor(currency, fxToEur) {
  const code = String(currency || "EUR").toUpperCase();
  if (code === "EUR") return 1;
  if (code === "GBX" || code === "GBPEN" || code === "GBPENCE") return (fxToEur.GBP || 0) * 0.01;
  return Number(fxToEur[code]);
}

async function loadFx(previous) {
  try {
    const response = await fetch("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD,GBP,CHF,CAD,JPY", {
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error("FX provider HTTP " + response.status);
    const data = await response.json();
    const fx = { EUR: 1 };
    for (const [currency, perEur] of Object.entries(data.rates || {})) {
      if (Number(perEur) > 0) fx[currency] = 1 / Number(perEur);
    }
    return fx;
  } catch (error) {
    return previous || { EUR: 1 };
  }
}

function rotate(items, cursor) {
  if (!items.length) return [];
  const offset = (Number.isInteger(cursor) && cursor >= 0 ? cursor : 0) % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

async function resolveSymbol(asset, env, budget) {
  if (asset.eodhdSymbol) {
    return { symbol: asset.eodhdSymbol, currency: asset.currency || "USD", name: asset.name };
  }
  const results = await eodhd("search/" + encodeURIComponent(asset.isin), env, budget);
  const exact = (Array.isArray(results) ? results : []).filter((item) =>
    String(item.ISIN || item.Isin || "").toUpperCase() === String(asset.isin).toUpperCase()
  );
  exact.sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  const match = exact.find((item) => item.Code && item.Exchange);
  return match ? {
    symbol: String(match.Code) + "." + String(match.Exchange),
    currency: match.Currency || "EUR",
    name: match.Name || asset.name
  } : null;
}

function dividendAmount(event) {
  const raw = event.value ?? event.Value ?? event.unadjustedValue ?? event.UnadjustedValue;
  if (raw === null || raw === undefined || raw === "") return null;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

function normalizeDividendMoney(amount, currency) {
  const raw = String(currency || "EUR");
  const code = raw.toUpperCase();
  if (raw === "GBp" || ["GBX", "GBPX", "GBPEN", "GBPENCE"].includes(code)) {
    return { amount: amount / 100, currency: "GBP" };
  }
  return { amount, currency: code };
}

function applyDividends(value, raw, mapped, fxToEur, now) {
  const events = raw.map((event) => {
    const amount = dividendAmount(event);
    const money = amount === null ? null : normalizeDividendMoney(amount, event.currency || event.Currency || mapped.currency);
    return {
      date: String(event.date || event.Date || "").slice(0, 10),
      paymentDate: String(event.paymentDate || event.PaymentDate || "").slice(0, 10) || null,
      amount: money ? money.amount : null,
      currency: money ? money.currency : "EUR"
    };
  }).filter((event) => event.date && event.amount !== null && event.amount >= 0)
    .sort((a, b) => a.date.localeCompare(b.date));
  const cutoff = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  const today = now.slice(0, 10);
  const past = events.filter((event) => event.date >= cutoff && event.date <= today);
  const last = past[past.length - 1];
  const lastFactor = last ? toEurFactor(last.currency, fxToEur) : NaN;
  const total = past.reduce((sum, event) => {
    const factor = toEurFactor(event.currency, fxToEur);
    return sum + (Number.isFinite(factor) ? event.amount * factor : 0);
  }, 0);
  const months = [...new Set(past.filter((event) => event.paymentDate)
    .map((event) => Number(event.paymentDate.slice(5, 7))).filter((month) => month >= 1 && month <= 12))];
  Object.assign(value, {
    lastDividendEur: last && Number.isFinite(lastFactor) ? last.amount * lastFactor : 0,
    reportedAnnualDividendEur: total,
    dividendHistory: events.map(({ date, amount, currency }) => ({ date, amount, currency })),
    dividendHistoryAvailable: true,
    dividendUpdatedAt: now,
    frequency: past.length >= 10 ? 12 : past.length >= 3 ? 4 : past.length,
    payMonths: months.sort((a, b) => a - b)
  });
}

async function refreshMarketData(env) {
  if (!env.EODHD_API_TOKEN) throw new Error("EODHD_API_TOKEN secret is missing");
  const response = await fetch(SOURCE_TICKERS_URL, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("Could not load public ticker list");
  const config = await response.json();
  const assets = (config.assets || []).filter((asset) =>
    asset.ticker && asset.isin && (asset.type === "stock" || asset.type === "etf" ||
      (asset.type === "crypto" && asset.eodhdSymbol))
  );
  const previous = await env.MARKET_DATA.get(DATA_KEY, "json");
  const state = previous?.refreshState || {};
  const now = new Date().toISOString();
  const day = now.slice(0, 10);
  if (state.lastRunDay === day) return;
  const keys = new Set(assets.map((asset) => asset.ticker));
  const values = Object.fromEntries(Object.entries(previous?.assets || {}).filter(([key]) => keys.has(key)));
  const mappings = Object.fromEntries(Object.entries(state.mappings || {}).filter(([key]) => keys.has(key)));
  const fxToEur = await loadFx(previous?.fxToEur);
  const budget = { used: 0, lastRequestAt: 0 };
  let quoteCursor = state.quoteCursor || 0;
  let mappingCursor = state.mappingCursor || 0;
  let dividendCursor = state.dividendCursor || 0;
  let quotesUpdated = 0;
  let quoteAttempts = 0;
  let dividendsUpdated = 0;
  let failures = 0;
  const indexOf = (asset) => assets.findIndex((item) => item.ticker === asset.ticker);
  const next = (asset) => (indexOf(asset) + 1) % Math.max(1, assets.length);
  const ordered = rotate(assets, quoteCursor);

  // Reuse earlier ISIN matches, including the cache from the previous worker.
  for (const asset of assets) {
    if (asset.eodhdSymbol) {
      mappings[asset.ticker] = { symbol: asset.eodhdSymbol, currency: asset.currency || "USD", name: asset.name };
    } else if (!mappings[asset.ticker]) {
      const cached = await env.MARKET_DATA.get("symbol:" + asset.isin, "json");
      if (cached?.symbol) mappings[asset.ticker] = cached;
    }
  }

  async function updateQuote(asset) {
    const mapped = mappings[asset.ticker];
    quoteAttempts++;
    quoteCursor = next(asset);
    try {
      const quotes = await eodhd("eod/" + encodeURIComponent(mapped.symbol) + "?order=d&limit=1", env, budget);
      const quote = Array.isArray(quotes) ? quotes[0] : null;
      const price = Number(quote?.close ?? quote?.adjusted_close);
      const rawCurrency = mapped.currency || "EUR";
      const normalized = normalizeDividendMoney(price, rawCurrency);
      const factor = toEurFactor(normalized.currency, fxToEur);
      if (!(price > 0) || !(factor > 0)) throw new Error("Quote or exchange rate unavailable");
      values[asset.ticker] = {
        ...values[asset.ticker],
        ticker: asset.ticker, isin: asset.isin, name: asset.name || mapped.name,
        type: asset.type, stakingApy: Number(asset.stakingApy) || 0,
        currency: normalized.currency, priceEur: normalized.amount * factor,
        source: "EOD Historical Data", quoteDate: quote.date || null, quoteUpdatedAt: now
      };
      quotesUpdated++;
    } catch (error) {
      failures++;
      console.log("Quote unavailable: " + asset.ticker);
    }
  }

  // Refresh mapped quotes first, leaving room for dividends.
  for (const asset of ordered) {
    if (quoteAttempts >= MAX_DAILY_QUOTES || budget.used >= DAILY_LIMIT - 1) break;
    if (mappings[asset.ticker]) await updateQuote(asset);
  }
  // New ISIN searches also consume the daily budget.
  for (const asset of rotate(assets, mappingCursor)) {
    if (mappings[asset.ticker]) continue;
    if (budget.used >= DAILY_LIMIT - 2 || quoteAttempts >= MAX_DAILY_QUOTES) break;
    mappingCursor = next(asset);
    try {
      const mapped = await resolveSymbol(asset, env, budget);
      if (!mapped) { failures++; continue; }
      mappings[asset.ticker] = mapped;
      await updateQuote(asset);
    } catch (error) {
      failures++;
      console.log("Symbol unavailable: " + asset.ticker);
    }
  }

  const dividendAssets = assets.filter((asset) => asset.type !== "crypto");
  for (const asset of rotate(dividendAssets, dividendCursor)) {
    if (budget.used >= DAILY_LIMIT) break;
    const mapped = mappings[asset.ticker];
    if (!mapped || !values[asset.ticker]) continue;
    dividendCursor = (dividendAssets.findIndex((item) => item.ticker === asset.ticker) + 1) % dividendAssets.length;
    try {
      const from = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
      const raw = await eodhd("div/" + encodeURIComponent(mapped.symbol) + "?from=" + from, env, budget);
      if (!Array.isArray(raw)) throw new Error("Dividend data unavailable");
      applyDividends(values[asset.ticker], raw, mapped, fxToEur, now);
      dividendsUpdated++;
    } catch (error) {
      failures++;
      console.log("Dividends unavailable: " + asset.ticker);
    }
  }
  const snapshot = {
    updatedAt: quotesUpdated || dividendsUpdated ? now : (previous?.updatedAt || null),
    source: "EOD Historical Data", fxToEur, assets: values,
    refreshState: { lastRunDay: day, quoteCursor, mappingCursor, dividendCursor, mappings },
    diagnostics: { apiCalls: budget.used, quotesUpdated, dividendsUpdated, failures }
  };
  await env.MARKET_DATA.put(DATA_KEY, JSON.stringify(snapshot));
  console.log("Daily market update: " + budget.used + " calls, " + quotesUpdated + " quotes, " + dividendsUpdated + " dividends");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (url.pathname === "/health" && request.method === "GET") return jsonResponse(request, env, { ok: true });
    if (url.pathname !== "/market-data" || request.method !== "GET") {
      return jsonResponse(request, env, { error: "Not found" }, 404);
    }
    const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!equalSecret(supplied, env.DIVFLOW_READ_TOKEN)) return jsonResponse(request, env, { error: "Unauthorized" }, 401);
    const snapshot = await env.MARKET_DATA.get(DATA_KEY, "json");
    if (!snapshot) return jsonResponse(request, env, { error: "Market data has not been generated yet" }, 503);
    return jsonResponse(request, env, snapshot);
  },
  async scheduled(event, env, ctx) {
    event.noRetry();
    ctx.waitUntil(refreshMarketData(env));
  }
};
