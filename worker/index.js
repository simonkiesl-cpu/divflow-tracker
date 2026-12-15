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

async function eodhd(path, env) {
  const url = new URL("https://eodhd.com/api/" + path);
  url.searchParams.set("api_token", env.EODHD_API_TOKEN);
  url.searchParams.set("fmt", "json");
  const response = await fetch(url.toString(), { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("EODHD HTTP " + response.status + " for " + path);
  const json = await response.json();
  if (!Array.isArray(json) && json && (json.code || json.message)) {
    throw new Error("EODHD returned an error for " + path);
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

async function resolveSymbol(asset, env) {
  const cacheKey = "symbol:" + asset.isin;
  if (asset.eodhdSymbol) {
    return { symbol: asset.eodhdSymbol, currency: asset.currency || "USD", name: asset.name };
  }
  const cached = await env.MARKET_DATA.get(cacheKey);
  if (cached) return JSON.parse(cached);
  const results = await eodhd("search/" + encodeURIComponent(asset.isin), env);
  const exact = results.filter((item) =>
    String(item.ISIN || item.Isin || "").toUpperCase() === String(asset.isin).toUpperCase()
  );
  exact.sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  const match = exact.find((item) => item.Code && item.Exchange);
  if (!match) return null;
  const resolved = {
    symbol: String(match.Code) + "." + String(match.Exchange),
    currency: match.Currency || "EUR",
    name: match.Name || asset.name
  };
  await env.MARKET_DATA.put(cacheKey, JSON.stringify(resolved));
  return resolved;
}

function dividendAmount(event) {
  const raw = event.value ?? event.Value ?? event.unadjustedValue ?? event.UnadjustedValue;
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

function normalizeDividendMoney(amount, currency) {
  const code = String(currency || "EUR").toUpperCase();
  if (code === "GBX" || code === "GBPX" || code === "GBPEN" || code === "GBPENCE") {
    return { amount: amount / 100, currency: "GBP" };
  }
  return { amount, currency: code };
}

function eventDate(event) {
  return String(event.date || event.Date || "").slice(0, 10);
}

async function updateOneAsset(asset, fxToEur, env) {
  const mapped = await resolveSymbol(asset, env);
  if (!mapped) return null;
  const symbol = encodeURIComponent(mapped.symbol);
  let quotes;
  let rawDividends = [];
  if (asset.type === "crypto") {
    quotes = await eodhd("eod/" + symbol + "?order=d&limit=1", env);
  } else {
    [quotes, rawDividends] = await Promise.all([
      eodhd("eod/" + symbol + "?order=d&limit=1", env),
      eodhd("div/" + symbol + "?from=2011-01-01", env).catch(() => [])
    ]);
  }
  const quote = Array.isArray(quotes) ? quotes[0] : null;
  const nativePrice = Number(quote && (quote.close ?? quote.adjusted_close));
  const priceFactor = toEurFactor(mapped.currency, fxToEur);
  const priceEur = Number.isFinite(nativePrice) && Number.isFinite(priceFactor)
    ? nativePrice * priceFactor
    : null;
  const events = (Array.isArray(rawDividends) ? rawDividends : [])
    .map((event) => {
      const rawAmount = dividendAmount(event);
      const money = rawAmount === null ? null : normalizeDividendMoney(rawAmount, event.currency || event.Currency || mapped.currency || "EUR");
      return {
        date: eventDate(event),
        paymentDate: String(event.paymentDate || event.PaymentDate || "").slice(0, 10) || null,
        amount: money ? money.amount : null,
        currency: money ? money.currency : "EUR"
      };
    })
    .filter((event) => event.date && event.amount !== null)
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-200);
  const cutoff = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  let ttmEur = 0;
  for (const event of events) {
    const factor = toEurFactor(event.currency, fxToEur);
    if (event.date >= cutoff && Number.isFinite(factor)) ttmEur += event.amount * factor;
  }
  const last = events.length ? events[events.length - 1] : null;
  const lastFactor = last ? toEurFactor(last.currency, fxToEur) : NaN;
  const paymentMonths = [...new Set(events
    .filter((event) => event.paymentDate && event.paymentDate >= cutoff)
    .map((event) => Number(event.paymentDate.slice(5, 7))))].sort((a, b) => a - b);
  const countLastYear = events.filter((event) => event.date >= cutoff).length;
  const frequency = countLastYear >= 10 ? 12 : countLastYear >= 3 ? 4 : countLastYear === 2 ? 2 : countLastYear === 1 ? 1 : 0;
  return {
    key: asset.ticker,
    value: {
      ticker: asset.ticker,
      isin: asset.isin,
      name: asset.name || mapped.name,
      type: asset.type || "stock",
      stakingApy: Number(asset.stakingApy) || 0,
      currency: mapped.currency,
      priceEur,
      lastDividendEur: last && Number.isFinite(lastFactor) ? last.amount * lastFactor : 0,
      reportedAnnualDividendEur: ttmEur,
      dividendHistory: events.map(({ date, amount, currency }) => ({ date, amount, currency })),
      dividendHistoryAvailable: asset.type !== "crypto",
      frequency,
      payMonths: paymentMonths,
      source: "EOD Historical Data",
      quoteDate: quote && quote.date || null
    }
  };
}

async function refreshMarketData(env, cron) {
  if (!env.EODHD_API_TOKEN) throw new Error("EODHD_API_TOKEN secret is missing");
  const tickerResponse = await fetch(SOURCE_TICKERS_URL, { headers: { Accept: "application/json" } });
  if (!tickerResponse.ok) throw new Error("Could not load public ticker list");
  const config = await tickerResponse.json();
  const allAssets = (config.assets || []).filter((asset) =>
    asset.isin && (
      asset.type === "stock" || asset.type === "etf" ||
      (asset.type === "crypto" && asset.eodhdSymbol)
    )
  );
  const batchByCron = { "0 4 * * *": 0, "10 4 * * *": 1 };
  const batchIndex = batchByCron[cron] ?? 0;
  const batchSize = 12;
  const assets = allAssets.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize);
  const previous = await env.MARKET_DATA.get(DATA_KEY, "json");
  const fxToEur = await loadFx(previous && previous.fxToEur);
  const activeKeys = new Set(allAssets.map((asset) => asset.ticker));
  const updatedAssets = Object.fromEntries(
    Object.entries(previous && previous.assets || {}).filter(([key]) => activeKeys.has(key))
  );
  const failed = [];
  let succeeded = 0;
  for (const asset of assets) {
    try {
      const result = await updateOneAsset(asset, fxToEur, env);
      if (result) {
        updatedAssets[result.key] = result.value;
        succeeded++;
      } else {
        failed.push(asset.isin);
      }
    } catch (error) {
      failed.push(asset.isin);
      console.log("Asset update failed: " + asset.isin + " — " + String(error));
    }
  }
  if (succeeded === 0 && assets.length > 0) throw new Error("No assets were refreshed; keeping previous KV snapshot");
  const snapshot = {
    updatedAt: new Date().toISOString(),
    source: "EOD Historical Data",
    fxToEur,
    assets: updatedAssets,
    diagnostics: { batch: batchIndex + 1, updatedAssets: succeeded, failedAssets: failed.length }
  };
  await env.MARKET_DATA.put(DATA_KEY, JSON.stringify(snapshot));
  console.log("Market snapshot updated: " + succeeded + " assets; " + failed.length + " unavailable");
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
    ctx.waitUntil(refreshMarketData(env, event.cron));
  }
};
