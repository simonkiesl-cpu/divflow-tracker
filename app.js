// PDF.js Worker konfigurieren
if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

const STORAGE_KEY = 'divflow_transactions_v1';
const DIVIDEND_OVERRIDES_KEY = 'divflow_dividend_overrides_v1';
const MARKET_ENDPOINT_CONFIG_KEY = 'divflow_market_endpoint_v1';
let dividendOverrides = {};
let transactions = [];
let importWarnings = [];
let pendingImport = [];
let importPreviewPage = 0;
const IMPORT_PREVIEW_PAGE_SIZE = 25;
let marketData = { updatedAt: null, fxToEur: { EUR: 1.0, USD: 0.92 }, assets: {} };
let charts = {};

// ISIN -> Ticker Mapping für gängige Werte (ergänzt market_data.json)
const ISIN_TO_TICKER = {
  'US0378331005': 'AAPL',
  'US5949181045': 'MSFT',
  'US7561091049': 'O',
  'DE0008404005': 'ALV.DE',
  'IE00BK5BQT80': 'VWCE.DE'
};

// ==========================================
// 1. INITIALISIERUNG & DATEN LADEN
// ==========================================
document.addEventListener('DOMContentLoaded', async () => {
  registerServiceWorker();
  loadLocalTransactions();
  loadLocalDividendOverrides();
  setupNavigation();
  setupEventListeners();
  await fetchMarketData();
  renderAll();
});

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function loadLocalTransactions() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    transactions = raw ? JSON.parse(raw) : [];
  } catch (e) {
    transactions = [];
  }
}

function saveLocalTransactions() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(transactions));
}

function loadLocalDividendOverrides() {
  try {
    const raw = localStorage.getItem(DIVIDEND_OVERRIDES_KEY);
    dividendOverrides = raw ? JSON.parse(raw) : {};
  } catch (e) {
    dividendOverrides = {};
  }
}

function saveLocalDividendOverrides() {
  localStorage.setItem(DIVIDEND_OVERRIDES_KEY, JSON.stringify(dividendOverrides));
}

function getMarketEndpointConfig() {
  try {
    const raw = localStorage.getItem(MARKET_ENDPOINT_CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function updateMarketStatus(label) {
  const status = document.getElementById('market-status');
  const dt = new Date(marketData.updatedAt);
  const stamp = Number.isNaN(dt.getTime()) ? '' :
    ' ' + dt.toLocaleDateString('de-DE') + ' ' + dt.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  status.textContent = label + stamp;
}

async function fetchMarketData() {
  const config = getMarketEndpointConfig();
  try {
    let res;
    let sourceLabel;
    if (config && config.url && config.token) {
      res = await fetch(config.url.replace(/\/+$/, '') + '/market-data', {
        headers: { Authorization: 'Bearer ' + config.token },
        cache: 'no-store',
        credentials: 'omit'
      });
      if (!res.ok) throw new Error('Privater Endpunkt antwortet mit HTTP ' + res.status);
      marketData = await res.json();
      if (!marketData || !marketData.assets || !marketData.updatedAt) {
        throw new Error('Antwort des privaten Endpunkts ist unvollständig');
      }
      sourceLabel = 'Privat aktualisiert:';
    } else {
      res = await fetch('./market_data.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) throw new Error('Noch keine market_data.json vorhanden');
      marketData = await res.json();
      sourceLabel = 'Öffentliche Altdaten:';
    }
    updateMarketStatus(sourceLabel);
    return true;
  } catch (e) {
    document.getElementById('market-status').textContent =
      config && config.url ? 'Privater Marktdaten-Endpunkt nicht erreichbar' : 'Marktdaten nicht verfügbar – Prognose eingeschränkt';
    return false;
  }
}

// ==========================================
// 2. MULTI-BROKER PARSER & DUBLETTEN-FILTER
// ==========================================
function generateTxHash(tx) {
  // Eindeutiger Fingerabdruck zur Vermeidung von Dubletten beim Re-Import
  const key = `${tx.date}|${tx.ticker}|${tx.type}|${Number(tx.qty).toFixed(6)}|${Number(tx.amountEur).toFixed(2)}`;
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) - hash) + key.charCodeAt(i);
    hash |= 0;
  }
  return 'tx_' + Math.abs(hash).toString(36);
}

function addTransactionsDeduplicated(newTxs) {
  const existingIds = new Set(transactions.map((t) => t.id));
  let added = 0;
  let skipped = 0;

  for (const tx of newTxs) {
    tx.id = tx.id || generateTxHash(tx);
    if (existingIds.has(tx.id)) {
      skipped++;
    } else {
      existingIds.add(tx.id);
      transactions.push(tx);
      added++;
    }
  }
  transactions.sort((a, b) => new Date(a.date) - new Date(b.date));
  saveLocalTransactions();
  renderAll();
  return { added, skipped };
}

function resolveTicker(identifier) {
  if (!identifier) return 'UNKNOWN';
  const clean = identifier.trim().toUpperCase();
  if (marketData.assets[clean]) return marketData.assets[clean].ticker;
  const marketMatch = Object.entries(marketData.assets)
    .find(([key, asset]) => key.toUpperCase() === clean || String(asset.isin || '').toUpperCase() === clean);
  if (marketMatch) return marketMatch[1].ticker || marketMatch[0];
  if (ISIN_TO_TICKER[clean]) return ISIN_TO_TICKER[clean];
  // Krypto-Kürzel auf EUR-Paar mappen
  if (['BTC', 'ETH', 'SOL', 'ADA', 'DOT'].includes(clean)) return `${clean}-EUR`;
  return clean;
}

function convertToEur(amount, currency) {
  if (!currency || currency === 'EUR') return amount;
  const rate = marketData.fxToEur[currency] || (currency === 'USD' ? 0.92 : 1.0);
  return amount * rate;
}

// --- A. Trade Republic PDF Parser (Client-Side via PDF.js) ---
async function parseTradeRepublicPDF(file) {
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let fullText = '';

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    fullText += content.items.map((item) => item.str).join(' ') + '\n';
  }

  // ISIN extrahieren (z.B. US0378331005)
  const isinMatch = fullText.match(/ISIN:\s*([A-Z]{2}[A-Z0-9]{10})/);
  const isin = isinMatch ? isinMatch[1] : null;
  const ticker = resolveTicker(isin);

  // Datum extrahieren (DD.MM.YYYY)
  const dateMatch = fullText.match(/DATUM\s*(\d{2}\.\d{2}\.\d{4})/i) || fullText.match(/(\d{2}\.\d{2}\.\d{4})/);
  let isoDate = new Date().toISOString().slice(0, 10);
  if (dateMatch) {
    const [d, m, y] = dateMatch[1].split('.');
    isoDate = `${y}-${m}-${d}`;
  }

  const parseGermanNum = (str) => parseFloat(str.replace(/\./g, '').replace(',', '.'));

  // Typ erkennen: Dividende / Ausschüttung vs. Kauf / Sparplan vs. Verkauf
  const isDividend = /Dividende|Ausschüttung/i.test(fullText);
  const isSell = /Verkauf/i.test(fullText);

  const qtyMatch = fullText.match(/([\d.,]+)\s*Stk\./i);
  const qty = qtyMatch ? parseGermanNum(qtyMatch[1]) : 0;

  if (isDividend) {
    // Bruttobetrag suchen (vor Steuerabzug!)
    const bruttoMatch = fullText.match(/Bruttobetrag\s*([\d.,]+)\s*(EUR|USD)/i) ||
                        fullText.match(/Gesamt\s*([\d.,]+)\s*EUR/i);
    const rawVal = bruttoMatch ? parseGermanNum(bruttoMatch[1]) : 0;
    const curr = bruttoMatch ? bruttoMatch[2].toUpperCase() : 'EUR';
    return [{
      date: isoDate,
      ticker,
      type: 'DIVIDEND',
      qty,
      amountEur: convertToEur(rawVal, curr),
      broker: 'Trade Republic'
    }];
  } else {
    const sumMatch = fullText.match(/GESAMT\s*-?([\d.,]+)\s*EUR/i);
    const amountEur = sumMatch ? parseGermanNum(sumMatch[1]) : 0;
    return [{
      date: isoDate,
      ticker,
      type: isSell ? 'SELL' : 'BUY',
      qty,
      amountEur,
      broker: 'Trade Republic'
    }];
  }
}

// --- B. CSV Parser (Trading 212, Coinbase, pytr) ---
function parseCSVLine(line, delimiter = ',') {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && inQuotes && line[i + 1] === '"') {
      cur += '"';
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === delimiter && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

function parseCSVText(text, selectedBroker) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  // Coinbase hat oft Metadaten-Zeilen vor dem eigentlichen Header ("Timestamp,Transaction Type,...")
  let headerIdx = lines.findIndex((l) =>
    l.includes('Action,Time,ISIN') || // Trading 212
    l.includes('Timestamp,Transaction Type') || // Coinbase
    l.includes('date;type;isin') || l.includes('Datum') ||
    (l.includes('transaction_id') && l.includes('symbol') && l.includes('amount')) // Trade Republic exports
  );
  if (headerIdx === -1) headerIdx = 0;

  const delimiter = lines[headerIdx].includes(';') ? ';' : ',';
  const headers = parseCSVLine(lines[headerIdx], delimiter).map((h) => h.replace(/^"|"$/g, ''));
  const txs = [];

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i], delimiter);
    const row = {};
    headers.forEach((h, idx) => (row[h] = cols[idx] || ''));

    // Trade Republic app CSV (native transaction export)
    const isNativeTradeRepublic =
      headers.includes('datetime') && headers.includes('date') &&
      headers.includes('transaction_id') && headers.includes('type') &&
      headers.includes('symbol') && headers.includes('amount');
    if (isNativeTradeRepublic) {
      const parseNumber = (value) => {
        const parsed = Number(String(value || '').trim());
        return Number.isFinite(parsed) ? parsed : 0;
      };
      const rawType = String(row.type || '').trim().toUpperCase();
      const date = String(row.date || row.datetime || '').slice(0, 10);
      const shares = parseNumber(row.shares);
      const price = parseNumber(row.price);
      const signedAmount = parseNumber(row.amount);
      const currency = row.currency || 'EUR';
      let ticker = resolveTicker(row.symbol);
      let type = null;
      let amountEur = 0;
      const feeEur = Math.abs(convertToEur(parseNumber(row.fee), currency));
      const taxEur = convertToEur(parseNumber(row.tax), currency);

      if (rawType === 'BUY') {
        type = 'BUY';
        amountEur = Math.abs(convertToEur(signedAmount, currency));
      } else if (rawType === 'SELL') {
        type = 'SELL';
        amountEur = Math.abs(convertToEur(signedAmount, currency));
      } else if (rawType === 'DIVIDEND') {
        type = 'DIVIDEND';
        // amount is the gross dividend; taxes are kept separately and reversals stay negative.
        amountEur = convertToEur(signedAmount, currency);
      } else if (rawType === 'INTEREST_PAYMENT') {
        type = 'INTEREST';
        ticker = 'TR-CASH';
        amountEur = convertToEur(signedAmount, currency);
      } else if (rawType === 'FREE_RECEIPT' && row.asset_class === 'CRYPTO' && ticker !== 'UNKNOWN') {
        type = 'STAKING';
        amountEur = Math.abs(convertToEur(shares * price, currency));
      }

      if (type && date && ticker !== 'UNKNOWN') {
        const transactionId = String(row.transaction_id || '').trim();
        txs.push({
          id: transactionId ? `tr_${transactionId}` : undefined,
          date,
          ticker,
          name: row.name || ticker,
          type,
          sourceType: rawType,
          qty: Math.abs(shares),
          amountEur,
          feeEur,
          taxEur,
          broker: 'Trade Republic'
        });
      } else if (!type) {
        importWarnings.push(rawType || 'Unbekannter Buchungstyp');
      } else {
        importWarnings.push(`${rawType}: fehlendes Datum oder Wertpapier`);
      }
      continue;
    }

    // 0. pytr Export (deutsche oder englische Spalten)
    const isPytrExport =
      (headers.includes('Datum') && headers.includes('Typ') && headers.includes('Wert')) ||
      (headers.includes('date') && headers.includes('type') && headers.includes('value') &&
       (headers.includes('isin') || headers.includes('shares')));
    if (isPytrExport) {      const field = (...names) => {
        for (const name of names) {
          if (Object.prototype.hasOwnProperty.call(row, name) && row[name] !== '') return row[name];
        }
        return '';
      };
      const parsePytrNumber = (value) => {
        let cleaned = String(value || '').trim().replace(/[€\s]/g, '');
        if (cleaned.includes(',')) cleaned = cleaned.replace(/\./g, '').replace(',', '.');
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : 0;
      };

      const date = String(field('Datum', 'date')).slice(0, 10);
      const label = String(field('Typ', 'type')).normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
      const isin = field('ISIN', 'isin');
      const ticker = resolveTicker(isin || field('Ticker-Symbol', 'ticker'));
      const qty = Math.abs(parsePytrNumber(field('Stück', 'shares')));
      const amount = Math.abs(parsePytrNumber(field('Wert', 'value')));
      let type = null;

      if (['kauf', 'buy'].includes(label)) type = 'BUY';
      else if (['verkauf', 'sell'].includes(label)) type = 'SELL';
      else if (['dividende', 'ausschuttung', 'dividend'].includes(label)) type = 'DIVIDEND';

      // pytr exportiert auch Steuern, Gebühren, Einlagen und Umbuchungen.
      // DivFlow kann diese Typen aktuell nicht korrekt verbuchen; nie als Kauf umdeuten.
      if (type && date && ticker !== 'UNKNOWN') {
        txs.push({ date, ticker, type, qty, amountEur: amount, broker: 'Trade Republic' });
      } else if (!type) {
        importWarnings.push(String(field('Typ', 'type') || 'Unbekannter Buchungstyp'));
      }
      continue;
    }

    // 1. Trading 212 Format
    if (headers.includes('Action') && headers.includes('Ticker')) {
      const action = row['Action'].toLowerCase();
      const date = (row['Time'] || '').slice(0, 10);
      const ticker = resolveTicker(row['ISIN'] || row['Ticker']);
      const qty = Math.abs(parseFloat(row['No. of shares'] || 0));
      const total = Math.abs(parseFloat(row['Total'] || 0));
      const curr = row['Currency (Total)'] || 'EUR';

      let type = null;
      if (action.includes('buy')) type = 'BUY';
      else if (action.includes('sell')) type = 'SELL';
      else if (action.includes('dividend')) type = 'DIVIDEND';

      if (type && date) {
        txs.push({
          date,
          ticker,
          type,
          qty,
          amountEur: convertToEur(total, curr),
          broker: 'Trading 212'
        });
      }
    }
    // 2. Coinbase Format (inkl. Staking Rewards!)
    else if (headers.includes('Transaction Type') && headers.includes('Asset')) {
      const txTypeRaw = row['Transaction Type'].toLowerCase();
      const date = (row['Timestamp'] || '').slice(0, 10);
      const ticker = resolveTicker(row['Asset']);
      const qty = Math.abs(parseFloat(row['Quantity Transacted'] || 0));
      // Coinbase Subtotal / Total inkl. Gebühren
      const amountRaw = Math.abs(parseFloat((row['Total (inclusive of fees and/or spread)'] || row['Subtotal'] || '0').replace(/[^0-9.-]/g, '')));
      const curr = row['Spot Price Currency'] || 'EUR';

      let type = null;
      if (txTypeRaw === 'buy' || txTypeRaw === 'advanced trade buy') type = 'BUY';
      else if (txTypeRaw === 'sell' || txTypeRaw === 'advanced trade sell') type = 'SELL';
      else if (txTypeRaw.includes('staking') || txTypeRaw.includes('reward') || txTypeRaw.includes('earn')) {
        type = 'STAKING';
      }

      if (type && date) {
        txs.push({
          date,
          ticker,
          type,
          qty,
          amountEur: convertToEur(amountRaw, curr),
          broker: 'Coinbase'
        });
      }
    }
    // 3. Trade Republic (pytr CSV)
    else {
      const date = (row['date'] || row['Datum'] || '').slice(0, 10);
      const ticker = resolveTicker(row['isin'] || row['ISIN'] || row['ticker']);
      const rawType = (row['type'] || row['Typ'] || '').toLowerCase();
      const qty = Math.abs(parseFloat((row['shares'] || row['Stück'] || '0').replace(',', '.')));
      const amount = Math.abs(parseFloat((row['amount'] || row['Betrag'] || '0').replace(',', '.')));

      let type = null;
      if (rawType.includes('div') || rawType.includes('aussch')) type = 'DIVIDEND';
      else if (rawType.includes('sell') || rawType.includes('verkauf')) type = 'SELL';
      else if (rawType.includes('buy') || rawType.includes('kauf')) type = 'BUY';

      if (type && date && ticker !== 'UNKNOWN') {
        txs.push({ date, ticker, type, qty, amountEur: amount, broker: 'Trade Republic' });
      } else if (!type) {
        importWarnings.push(String(rawType || 'Unbekannter Buchungstyp'));
      }
    }
  }
  return txs;
}

// ==========================================
// 3. PORTFOLIO & DIVIDENDEN-BERECHNUNGS-ENGINE
// ==========================================
function calculatePortfolioState(includeStaking) {
  const holdings = {};
  const monthlyHistory = {}; // "YYYY-MM" -> { div: 0, staking: 0 }
  let totalReceivedYtd = 0;
  const currentYear = new Date().getFullYear().toString();

  for (const tx of transactions) {
    if (!holdings[tx.ticker]) {
      holdings[tx.ticker] = {
        ticker: tx.ticker,
        name: tx.name || tx.ticker,
        qty: 0,
        costBasisEur: 0,
        receivedDivEur: 0,
        receivedStakingEur: 0,
        receivedInterestEur: 0
      };
    }
    const h = holdings[tx.ticker];
    const ym = tx.date.slice(0, 7);
    if (!monthlyHistory[ym]) monthlyHistory[ym] = { div: 0, staking: 0, interest: 0 };

    if (tx.type === 'BUY') {
      h.qty += tx.qty;
      h.costBasisEur += tx.amountEur + (tx.feeEur || 0);
    } else if (tx.type === 'SELL') {
      if (h.qty > 0) {
        const avgCost = h.costBasisEur / h.qty;
        h.costBasisEur = Math.max(0, h.costBasisEur - avgCost * tx.qty);
        h.qty = Math.max(0, h.qty - tx.qty);
      }
    } else if (tx.type === 'DIVIDEND') {
      h.receivedDivEur += tx.amountEur;
      monthlyHistory[ym].div += tx.amountEur;
      if (tx.date.startsWith(currentYear)) totalReceivedYtd += tx.amountEur;
    } else if (tx.type === 'STAKING') {
      h.qty += tx.qty; // Staking-Rewards erhöhen den Krypto-Bestand
      h.receivedStakingEur += tx.amountEur;
      monthlyHistory[ym].staking += tx.amountEur;
      if (tx.date.startsWith(currentYear) && includeStaking) totalReceivedYtd += tx.amountEur;
    } else if (tx.type === 'INTEREST') {
      h.receivedInterestEur += tx.amountEur;
      monthlyHistory[ym].interest += tx.amountEur;
      if (tx.date.startsWith(currentYear)) totalReceivedYtd += tx.amountEur;
    }
  }

  let totalValueEur = 0;
  let totalInvestedEur = 0;
  let projectedAnnualCashflowEur = 0;
  const activePositions = [];
  const calendarEvents = [];
  const next12MonthsForecast = new Array(12).fill(0);
  const now = new Date();
  const currentMonthIdx = now.getMonth(); // 0-11

  for (const [ticker, h] of Object.entries(holdings)) {
    if (h.qty <= 0.000001) continue;

    const localOverride = dividendOverrides[ticker] || {};
    const mappedInfo = localOverride.yahooTicker
      ? marketData.assets[String(localOverride.yahooTicker).trim().toUpperCase()]
      : null;
    const mInfo = marketData.assets[ticker] || mappedInfo || {
      name: h.name || ticker,
      type: ticker.includes('-EUR') ? 'crypto' : 'stock',
      priceEur: h.costBasisEur / h.qty,
      lastDividendEur: 0,
      frequency: 0,
      payMonths: [],
      stakingApy: 0
    };

    const marketPriceEur = Number(mInfo.priceEur);
    const currentPriceEur = Number.isFinite(marketPriceEur) && marketPriceEur > 0
      ? marketPriceEur
      : h.costBasisEur / h.qty;
    const currentValueEur = h.qty * currentPriceEur;
    totalValueEur += currentValueEur;
    totalInvestedEur += h.costBasisEur;

    // Dividendengrundlage: lokale Eingabe > gemeldete Jahresrate > 12-Monats-Summe > alter Rhythmus-Fallback.
    const dividendHistory = Array.isArray(mInfo.dividendHistory) ? mInfo.dividendHistory : [];
    const dividendHistoryAvailable = mInfo.dividendHistoryAvailable === true;
    const cutoffDate = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const trailingDividendPerShareEur = dividendHistoryAvailable
      ? dividendHistory.reduce((sum, event) => {
          if (!event.date || event.date < cutoffDate) return sum;
          const amount = Number(event.amount);
          const fx = Number(marketData.fxToEur[event.currency] ?? 1);
          return Number.isFinite(amount) && Number.isFinite(fx) ? sum + amount * fx : sum;
        }, 0)
      : null;
    const reportedAnnualDividendEur = Number(mInfo.reportedAnnualDividendEur);
    const hasReportedAnnualRate = Number.isFinite(reportedAnnualDividendEur) && reportedAnnualDividendEur > 0;
    const hasLocalAnnualRate = localOverride.annualDividendEur !== null && localOverride.annualDividendEur !== undefined && Number.isFinite(Number(localOverride.annualDividendEur));
    const legacyAnnualDividendEur = Number(mInfo.lastDividendEur) > 0 && Number(mInfo.frequency) > 0
      ? Number(mInfo.lastDividendEur) * Number(mInfo.frequency)
      : 0;
    let annualDividendPerShareEur = 0;
    let dividendDataStatus = 'Keine Anbieterdaten';
    if (hasLocalAnnualRate) {
      annualDividendPerShareEur = Number(localOverride.annualDividendEur);
      dividendDataStatus = 'Lokal manuell';
    } else if (hasReportedAnnualRate) {
      annualDividendPerShareEur = reportedAnnualDividendEur;
      dividendDataStatus = 'Datenanbieter, letzte 12 Monate';
    } else if (dividendHistoryAvailable) {
      annualDividendPerShareEur = trailingDividendPerShareEur;
      dividendDataStatus = 'Historie der letzten 12 Monate';
    } else if (legacyAnnualDividendEur > 0) {
      annualDividendPerShareEur = legacyAnnualDividendEur;
      dividendDataStatus = 'Schätzung aus letzter Zahlung';
    }

    let annualAssetCashflow = 0;
    const isCrypto = mInfo.type === 'crypto';
    if (!isCrypto) {
      annualAssetCashflow = h.qty * annualDividendPerShareEur;
    } else if (includeStaking && mInfo.stakingApy > 0) {
      annualAssetCashflow = currentValueEur * (mInfo.stakingApy / 100);
    }

    projectedAnnualCashflowEur += annualAssetCashflow;

    // 12-Monats-Verteilung für Balkendiagramm
    if (annualAssetCashflow > 0) {
      if (isCrypto) {
        // Staking fließt kontinuierlich / monatlich
        for (let m = 0; m < 12; m++) next12MonthsForecast[m] += annualAssetCashflow / 12;
      } else if (mInfo.payMonths && mInfo.payMonths.length > 0) {
        const perPay = annualAssetCashflow / mInfo.payMonths.length;
        for (let offset = 0; offset < 12; offset++) {
          const targetMonth1Based = ((currentMonthIdx + offset) % 12) + 1;
          if (mInfo.payMonths.includes(targetMonth1Based)) {
            next12MonthsForecast[offset] += perPay;
          }
        }
      } else {
        for (let m = 0; m < 12; m++) next12MonthsForecast[m] += annualAssetCashflow / 12;
      }
    }

    // Kalender-Events (angekündigte Ex-/Zahltage aus market_data.json)
    if (!isCrypto && mInfo.lastDividendEur > 0) {
      const estPayout = h.qty * mInfo.lastDividendEur;
      if (mInfo.exDividendDate || mInfo.payDate) {
        calendarEvents.push({
          ticker,
          name: mInfo.name,
          exDate: mInfo.exDividendDate || 'Angekündigt',
          payDate: mInfo.payDate || mInfo.exDividendDate,
          amountEur: estPayout
        });
      }
    }

    // Yield on Cost (YoC) vs. aktuelle Rendite
    const yoc = h.costBasisEur > 0 ? (annualAssetCashflow / h.costBasisEur) * 100 : 0;
    const currentYield = currentValueEur > 0 ? (annualAssetCashflow / currentValueEur) * 100 : 0;

    activePositions.push({
      ...h,
      name: mInfo.name,
      type: mInfo.type,
      currentValueEur,
      avgBuyPriceEur: h.costBasisEur / h.qty,
      currentPriceEur,
      annualCashflowEur: annualAssetCashflow,
      annualDividendPerShareEur,
      trailingDividendPerShareEur,
      dividendDataStatus,
      dividendHistoryAvailable,
      dividendHistoryByYear: dividendHistoryAvailable
        ? Object.entries(dividendHistory.reduce((totals, event) => {
            if (!event.date) return totals;
            const year = event.date.slice(0, 4);
            const amount = Number(event.amount);
            const fx = Number(marketData.fxToEur[event.currency] ?? 1);
            if (Number.isFinite(amount) && Number.isFinite(fx)) totals[year] = (totals[year] || 0) + amount * fx;
            return totals;
          }, {})).sort(([yearA], [yearB]) => yearA.localeCompare(yearB)).slice(-5)
        : [],
      yoc,
      currentYield,
      nextExDate: mInfo.exDividendDate
    });
  }

  activePositions.sort((a, b) => b.currentValueEur - a.currentValueEur);
  calendarEvents.sort((a, b) => (a.payDate || '').localeCompare(b.payDate || ''));

  return {
    totalValueEur,
    totalInvestedEur,
    projectedAnnualCashflowEur,
    totalReceivedYtd,
    activePositions,
    calendarEvents,
    next12MonthsForecast,
    monthlyHistory
  };
}

// ==========================================
// 4. UI RENDERING & CHARTS
// ==========================================
const fmtEur = (val) =>
  new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(val || 0);

function renderAll() {
  const includeStaking = document.getElementById('toggle-staking').checked;
  const state = calculatePortfolioState(includeStaking);

  // KPIs aktualisieren
  document.getElementById('kpi-annual-div').textContent = fmtEur(state.projectedAnnualCashflowEur);
  document.getElementById('kpi-monthly-div').textContent = fmtEur(state.projectedAnnualCashflowEur / 12);

  const portfolioYoc = state.totalInvestedEur > 0
    ? (state.projectedAnnualCashflowEur / state.totalInvestedEur) * 100
    : 0;
  const portfolioCurrentYield = state.totalValueEur > 0
    ? (state.projectedAnnualCashflowEur / state.totalValueEur) * 100
    : 0;

  document.getElementById('kpi-yoc').textContent = portfolioYoc.toFixed(2) + ' %';
  document.getElementById('kpi-current-yield').textContent = portfolioCurrentYield.toFixed(2) + ' %';
  document.getElementById('kpi-portfolio-val').textContent = fmtEur(state.totalValueEur);
  document.getElementById('kpi-received-ytd').textContent = `YTD erhalten: ${fmtEur(state.totalReceivedYtd)}`;

  const absGain = state.totalValueEur - state.totalInvestedEur;
  const pctGain = state.totalInvestedEur > 0 ? (absGain / state.totalInvestedEur) * 100 : 0;
  const deltaEl = document.getElementById('kpi-total-return');
  deltaEl.textContent = `${absGain >= 0 ? '+' : ''}${fmtEur(absGain)} (${pctGain.toFixed(1)} %)`;
  deltaEl.className = 'kpi-delta ' + (absGain >= 0 ? 'accent-green' : 'accent-red');

  renderCalendar(state.calendarEvents);
  renderPositions(state.activePositions);
  renderDividendSettings(state.activePositions);
  renderCharts(state, includeStaking);
}

function renderCalendar(events) {
  const container = document.getElementById('calendar-list');
  if (events.length === 0) {
    container.innerHTML = `<div class="card muted">Keine anstehenden Dividenden-Termine gefunden. Importiere Aktien oder aktualisiere market_data.json.</div>`;
    return;
  }
  container.innerHTML = events.map((ev) => `
    <div class="list-item">
      <div class="item-left">
        <span class="item-title">${ev.name} (${ev.ticker})</span>
        <span class="item-meta">Ex-Tag: <strong>${ev.exDate}</strong> • Zahltag: <strong>${ev.payDate}</strong></span>
      </div>
      <div class="item-right">
        <span class="item-title accent-green">+${fmtEur(ev.amountEur)}</span>
        <span class="badge badge-div">Brutto</span>
      </div>
    </div>
  `).join('');
}


function renderDividendSettings(positions) {
  const select = document.getElementById('dividend-position-select');
  const tickerInput = document.getElementById('dividend-yahoo-ticker');
  const annualInput = document.getElementById('dividend-annual-per-share');
  const status = document.getElementById('dividend-settings-status');
  const previous = select.value;
  select.replaceChildren();

  if (positions.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Noch keine offenen Positionen';
    select.appendChild(option);
    select.disabled = true;
    tickerInput.disabled = true;
    annualInput.disabled = true;
    status.textContent = 'Importiere zuerst Positionen. Einstellungen und Transaktionen bleiben auf diesem Gerät.';
    return;
  }

  select.disabled = false;
  tickerInput.disabled = false;
  annualInput.disabled = false;
  for (const position of positions) {
    const option = document.createElement('option');
    option.value = position.ticker;
    option.textContent = position.name === position.ticker
      ? position.ticker
      : `${position.name} (${position.ticker})`;
    select.appendChild(option);
  }
  select.value = positions.some((position) => position.ticker === previous)
    ? previous
    : positions[0].ticker;
  const override = dividendOverrides[select.value] || {};
  tickerInput.value = override.yahooTicker || '';
  annualInput.value = override.annualDividendEur !== null && override.annualDividendEur !== undefined && Number.isFinite(Number(override.annualDividendEur))
    ? override.annualDividendEur
    : '';
  status.textContent = 'Leer lassen: Marktdaten-Schätzung verwenden. Jahresbetrag wird brutto je Anteil in EUR gespeichert.';
}

function saveDividendSettings() {
  const ticker = document.getElementById('dividend-position-select').value;
  const yahooTicker = document.getElementById('dividend-yahoo-ticker').value.trim().toUpperCase();
  const annualRaw = document.getElementById('dividend-annual-per-share').value.trim();
  const status = document.getElementById('dividend-settings-status');
  if (!ticker) {
    status.textContent = 'Es gibt noch keine Position zum Bearbeiten.';
    return;
  }

  const annualDividendEur = annualRaw === '' ? null : Number(annualRaw);
  if (annualDividendEur !== null && (!Number.isFinite(annualDividendEur) || annualDividendEur < 0)) {
    status.textContent = 'Bitte einen gültigen Jahresbetrag ab 0 EUR eingeben.';
    return;
  }
  if (!yahooTicker && annualDividendEur === null) {
    delete dividendOverrides[ticker];
    status.textContent = 'Lokale Korrektur entfernt; Anbieterdaten werden wieder verwendet.';
  } else {
    dividendOverrides[ticker] = { yahooTicker, annualDividendEur };
    status.textContent = 'Dividenden-Einstellung nur auf diesem Gerät gespeichert.';
  }
  saveLocalDividendOverrides();
  renderAll();
}

function renderPositions(positions) {
  const container = document.getElementById('positions-list');
  if (positions.length === 0) {
    container.innerHTML = `<div class="card muted">Noch keine Positionen vorhanden. Gehe auf <strong>Import</strong> oder lade das Demo-Portfolio.</div>`;
    return;
  }
  container.innerHTML = positions.map((p) => {
    const historyMarkup = p.dividendHistoryByYear.length
      ? `<details class="dividend-history-details"><summary>Marktdaten-Historie je Anteil</summary><span class="item-meta">${p.dividendHistoryByYear.map(([year, amount]) => `${year}: ${fmtEur(amount)}`).join(' · ')} · zum aktuellen Wechselkurs umgerechnet</span></details>`
      : `<span class="item-meta">Marktdaten-Historie: ${p.dividendHistoryAvailable ? 'keine Ausschüttungen erfasst' : 'nicht verfügbar'}</span>`;
    return `
    <div class="list-item">
      <div class="item-left">
        <span class="item-title">${p.name}</span>
        <span class="item-meta">${p.qty.toFixed(p.type === 'crypto' ? 4 : 2)} Stk. • Ø ${fmtEur(p.avgBuyPriceEur)}</span>
        <span class="item-meta">YoC: <strong class="accent-green">${p.yoc.toFixed(2)}%</strong> (Aktuell: ${p.currentYield.toFixed(2)}%)</span>
        <span class="item-meta">Dividende je Anteil/J: ${fmtEur(p.annualDividendPerShareEur)} · ${p.dividendDataStatus}</span>
        ${historyMarkup}
      </div>
      <div class="item-right">
        <span class="item-title">${fmtEur(p.currentValueEur)}</span>
        <span class="item-meta">Cashflow: ${fmtEur(p.annualCashflowEur)}/J</span>
        ${p.type === 'crypto' ? '<span class="badge badge-staking">Staking</span>' : ''}
      </div>
    </div>
  `;
  }).join('');
}

function renderCharts(state, includeStaking) {
  const monthNames = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
  const nowMonth = new Date().getMonth();
  const forecastLabels = Array.from({ length: 12 }, (_, i) => monthNames[(nowMonth + i) % 12]);

  // 1. 12-Monats Prognose Chart
  if (charts.forecast) charts.forecast.destroy();  charts.forecast = new Chart(document.getElementById('chart-forecast'), {
    type: 'bar',
    data: {
      labels: forecastLabels,
      datasets: [{
        label: 'Prognose (€ Brutto)',
        data: state.next12MonthsForecast.map((v) => Number(v.toFixed(2))),
        backgroundColor: '#10B981',
        borderRadius: 6
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#9CA3AF' } },
        y: { grid: { color: '#2A2F3A' }, ticks: { color: '#9CA3AF' } }
      }
    }
  });

  // 2. Historische Dividenden & Staking Chart
  const sortedMonths = Object.keys(state.monthlyHistory).sort().slice(-12);
  if (charts.history) charts.history.destroy();
  charts.history = new Chart(document.getElementById('chart-history'), {
    type: 'bar',
    data: {
      labels: sortedMonths.length ? sortedMonths : ['Keine Historie'],
      datasets: [
        {
          label: 'Dividenden brutto (€)',
          data: sortedMonths.map((m) => Number(state.monthlyHistory[m].div.toFixed(2))),
          backgroundColor: '#10B981',
          borderRadius: 4
        },
        {
          label: 'Zinsen (€)',
          data: sortedMonths.map((m) => Number((state.monthlyHistory[m].interest || 0).toFixed(2))),
          backgroundColor: '#3B82F6',
          borderRadius: 4
        },
        ...(includeStaking ? [{
          label: 'Staking (€)',
          data: sortedMonths.map((m) => Number(state.monthlyHistory[m].staking.toFixed(2))),
          backgroundColor: '#8B5CF6',
          borderRadius: 4
        }] : [])
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { labels: { color: '#F3F4F6', boxWidth: 12 } } },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { color: '#9CA3AF' } },
        y: { stacked: true, grid: { color: '#2A2F3A' }, ticks: { color: '#9CA3AF' } }
      }
    }
  });

  // 3. Asset Allokation Donut
  const alloc = { stock: 0, etf: 0, crypto: 0 };
  state.activePositions.forEach((p) => {
    alloc[p.type] = (alloc[p.type] || 0) + p.currentValueEur;
  });

  if (charts.allocation) charts.allocation.destroy();
  charts.allocation = new Chart(document.getElementById('chart-allocation'), {
    type: 'doughnut',
    data: {
      labels: ['Aktien', 'ETFs', 'Krypto'],
      datasets: [{
        data: [alloc.stock, alloc.etf, alloc.crypto],
        backgroundColor: ['#10B981', '#3B82F6', '#8B5CF6'],
        borderWidth: 0
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '68%',
      plugins: { legend: { position: 'right', labels: { color: '#F3F4F6' } } }
    }
  });
}

// ==========================================
// 5. NAVIGATION, EVENT-HANDLER & DEMO-DATEN
// ==========================================
function setupNavigation() {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((t) => t.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.tab).classList.add('active');
    });
  });
}

function setupEventListeners() {
  const marketConfig = getMarketEndpointConfig();
  if (marketConfig) {
    document.getElementById('market-endpoint-url').value = marketConfig.url || '';
    document.getElementById('market-endpoint-token').value = marketConfig.token || '';
    document.getElementById('market-endpoint-status').textContent = 'Zugangsdaten sind nur auf diesem Gerät gespeichert.';
  }
  document.getElementById('btn-save-market-endpoint').addEventListener('click', async () => {
    const urlField = document.getElementById('market-endpoint-url');
    const tokenField = document.getElementById('market-endpoint-token');
    const status = document.getElementById('market-endpoint-status');
    const url = urlField.value.trim().replace(/\/+$/, '');
    const token = tokenField.value.trim();
    if (!url && !token) {
      localStorage.removeItem(MARKET_ENDPOINT_CONFIG_KEY);
      status.textContent = 'Privater Endpunkt getrennt.';
      await fetchMarketData();
      renderAll();
      return;
    }
    if (!url.startsWith('https://') || !token) {
      status.textContent = 'Bitte eine HTTPS-Worker-URL und den Leseschlüssel eingeben.';
      return;
    }
    localStorage.setItem(MARKET_ENDPOINT_CONFIG_KEY, JSON.stringify({ url, token }));
    status.textContent = 'Verbindung wird geprüft …';
    const connected = await fetchMarketData();
    status.textContent = connected ? 'Verbunden. Daten wurden geladen.' : 'Verbindung fehlgeschlagen. URL und Leseschlüssel prüfen.';
    renderAll();
  });
  document.getElementById('toggle-staking').addEventListener('change', renderAll);
  document.getElementById('dividend-position-select').addEventListener('change', () => {
    const positions = calculatePortfolioState(document.getElementById('toggle-staking').checked).activePositions;
    renderDividendSettings(positions);
  });
  document.getElementById('btn-save-dividend-settings').addEventListener('click', saveDividendSettings);
  document.getElementById('btn-reset-dividend-settings').addEventListener('click', () => {
    const ticker = document.getElementById('dividend-position-select').value;
    if (!ticker || !dividendOverrides[ticker]) return;
    delete dividendOverrides[ticker];
    saveLocalDividendOverrides();
    renderAll();
  });

  // Drag & Drop / File Upload
  const dropZone = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');
  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    handleFiles(e.dataTransfer.files);
  });
  fileInput.addEventListener('change', (e) => handleFiles(e.target.files));
  document.getElementById('btn-confirm-import').addEventListener('click', () => {
    const includeFreeReceipts = document.getElementById('include-free-receipts').checked;
    const accepted = pendingImport.filter((tx) => includeFreeReceipts || tx.sourceType !== 'FREE_RECEIPT');
    const excludedRewards = pendingImport.length - accepted.length;
    const res = addTransactionsDeduplicated(accepted);
    const warningSummary = [
      importWarnings.length ? `${importWarnings.length} nicht unterstützte CSV-Zeilen übersprungen.` : '',
      excludedRewards ? `${excludedRewards} FREE_RECEIPT-Zeilen wegen unklarer Zuordnung ausgelassen.` : ''
    ].filter(Boolean).join(' ');
    document.getElementById('import-log').textContent =
      `Import abgeschlossen: ${res.added} neu, ${res.skipped} Dubletten übersprungen. ${warningSummary}`;
    cancelImportPreview();
  });
  document.getElementById('btn-cancel-import').addEventListener('click', cancelImportPreview);
  document.getElementById('btn-preview-prev').addEventListener('click', () => {
    importPreviewPage = Math.max(0, importPreviewPage - 1);
    renderImportPreview();
  });
  document.getElementById('btn-preview-next').addEventListener('click', () => {
    importPreviewPage += 1;
    renderImportPreview();
  });

  // Manuelle Transaktion
  document.getElementById('manual-tx-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const tx = {
      ticker: resolveTicker(document.getElementById('tx-ticker').value),
      type: document.getElementById('tx-type').value,
      date: document.getElementById('tx-date').value,
      qty: parseFloat(document.getElementById('tx-qty').value),
      amountEur: parseFloat(document.getElementById('tx-amount').value),
      broker: 'Manuell'
    };
    const res = addTransactionsDeduplicated([tx]);
    document.getElementById('import-log').textContent = `Manuell gespeichert (${res.added} neu).`;
    e.target.reset();
  });

  // JSON Backup Export
  document.getElementById('btn-export-json').addEventListener('click', () => {
    const backup = { version: 2, transactions, dividendOverrides };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `divflow_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  });

  // JSON Backup Import
  const backupInput = document.getElementById('backup-file-input');
  document.getElementById('btn-import-json').addEventListener('click', () => backupInput.click());
  backupInput.addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const imported = JSON.parse(await file.text());
    const importedTransactions = Array.isArray(imported) ? imported : imported.transactions;
    if (!Array.isArray(importedTransactions)) throw new Error('Backup enthält keine gültige Transaktionsliste.');
    if (!Array.isArray(imported) && imported.dividendOverrides && typeof imported.dividendOverrides === 'object') {
      dividendOverrides = { ...dividendOverrides, ...imported.dividendOverrides };
      saveLocalDividendOverrides();
    }
    const res = addTransactionsDeduplicated(importedTransactions);
    document.getElementById('import-log').textContent = `Backup wiederhergestellt: ${res.added} importiert, ${res.skipped} Dubletten übersprungen; lokale Dividendeneinstellungen übernommen.`;
  });

  // Demo-Daten laden
  document.getElementById('btn-load-demo').addEventListener('click', loadDemoPortfolio);

  // Alle Daten löschen
  document.getElementById('btn-clear-data').addEventListener('click', () => {
    if (confirm('Wirklich alle lokal gespeicherten Transaktionen löschen?')) {
      transactions = [];
      saveLocalTransactions();
      renderAll();
    }
  });
}

function renderImportPreview() {
  const panel = document.getElementById('import-preview');
  const body = document.getElementById('import-preview-body');
  const summary = document.getElementById('import-preview-summary');
  body.replaceChildren();
  const pageCount = Math.max(1, Math.ceil(pendingImport.length / IMPORT_PREVIEW_PAGE_SIZE));
  importPreviewPage = Math.min(importPreviewPage, pageCount - 1);

  const ids = new Set(transactions.map((tx) => tx.id || generateTxHash(tx)));
  let duplicates = 0;
  for (const tx of pendingImport) {
    tx.id = tx.id || generateTxHash(tx);
    if (ids.has(tx.id)) duplicates++;
    else ids.add(tx.id);
  }

  const inferredStakingCount = pendingImport.filter((tx) => tx.sourceType === 'FREE_RECEIPT').length;
  document.getElementById('include-free-receipts-option').hidden = inferredStakingCount === 0;
  summary.textContent =
    `${pendingImport.length} erkannte Buchungen. ${duplicates} davon sind bereits gespeichert oder doppelt in dieser Datei.` +
    (importWarnings.length
      ? ` ${importWarnings.length} weitere Zeilen werden übersprungen (z. B. ${[...new Set(importWarnings)].slice(0, 4).join(', ')}).`
      : '') +
    (inferredStakingCount
      ? ` ${inferredStakingCount} FREE_RECEIPT-Kryptozeilen werden nur mit dem Häkchen unten als geschätzte Staking-Rewards (Stück × Kurs) übernommen; sie können auch Depotzugänge sein.`
      : '');

  const pageStart = importPreviewPage * IMPORT_PREVIEW_PAGE_SIZE;
  for (const tx of pendingImport.slice(pageStart, pageStart + IMPORT_PREVIEW_PAGE_SIZE)) {
    const row = document.createElement('tr');
    for (const value of [
      tx.date,
      tx.name ? `${tx.name} (${tx.ticker})` : tx.ticker,
      tx.sourceType === 'FREE_RECEIPT' ? 'STAKING*' : tx.type,
      Number(tx.qty || 0).toString(),
      new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(tx.amountEur || 0),
      new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(tx.feeEur || 0),
      new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(tx.taxEur || 0)
    ]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.appendChild(cell);
    }
    body.appendChild(row);
  }

  document.getElementById('import-preview-count').textContent =
    `Seite ${importPreviewPage + 1} von ${pageCount} · ${pendingImport.length} Buchungen`;
  document.getElementById('btn-preview-prev').disabled = importPreviewPage === 0;
  document.getElementById('btn-preview-next').disabled = importPreviewPage >= pageCount - 1;
  document.getElementById('btn-confirm-import').disabled = pendingImport.length === 0;
  panel.hidden = false;
}

function cancelImportPreview() {
  pendingImport = [];
  importPreviewPage = 0;
  document.getElementById('include-free-receipts').checked = false;
  document.getElementById('file-input').value = '';
  document.getElementById('import-preview').hidden = true;
}

async function handleFiles(fileList) {
  importWarnings = [];
  pendingImport = [];
  const broker = document.getElementById('broker-select').value;
  const allParsed = [];

  try {
    for (const file of fileList) {
      if (file.name.toLowerCase().endsWith('.pdf')) {
        allParsed.push(...await parseTradeRepublicPDF(file));
      } else if (file.name.toLowerCase().endsWith('.json')) {
        const jsonTxs = JSON.parse(await file.text());
        if (!Array.isArray(jsonTxs)) throw new Error(`${file.name}: JSON muss ein Array enthalten.`);
        allParsed.push(...jsonTxs);
      } else {
        allParsed.push(...parseCSVText(await file.text(), broker));
      }
    }

    pendingImport = allParsed;
    importPreviewPage = 0;
    document.getElementById('include-free-receipts').checked = false;
    renderImportPreview();
    document.getElementById('import-log').textContent = '';
  } catch (error) {
    document.getElementById('import-log').textContent =
      `Import-Vorschau konnte nicht erstellt werden: ${error.message || error}`;
  }
}

function loadDemoPortfolio() {
  const demo = [
    { date: '2024-03-15', ticker: 'O', type: 'BUY', qty: 80, amountEur: 3850.00, broker: 'Trade Republic' },
    { date: '2024-06-10', ticker: 'ALV.DE', type: 'BUY', qty: 18, amountEur: 4680.00, broker: 'Trade Republic' },
    { date: '2024-09-05', ticker: 'MSFT', type: 'BUY', qty: 10, amountEur: 3820.00, broker: 'Trading 212' },
    { date: '2025-01-12', ticker: 'ETH-EUR', type: 'BUY', qty: 1.5, amountEur: 4200.00, broker: 'Coinbase' },
    { date: '2025-11-15', ticker: 'O', type: 'DIVIDEND', qty: 80, amountEur: 19.40, broker: 'Trade Republic' },
    { date: '2025-12-01', ticker: 'ETH-EUR', type: 'STAKING', qty: 0.0042, amountEur: 12.80, broker: 'Coinbase' },
    { date: '2025-12-15', ticker: 'O', type: 'DIVIDEND', qty: 80, amountEur: 19.50, broker: 'Trade Republic' }
  ];
  // Fallback-Marktdaten setzen, falls market_data.json noch nicht gelaufen ist
  if (Object.keys(marketData.assets).length === 0) {
    marketData.assets = {
      'O': { ticker: 'O', name: 'Realty Income', type: 'stock', priceEur: 54.20, lastDividendEur: 0.245, frequency: 12, payMonths: [1,2,3,4,5,6,7,8,9,10,11,12], exDividendDate: '2026-12-31', payDate: '2027-01-15' },
      'ALV.DE': { ticker: 'ALV.DE', name: 'Allianz SE', type: 'stock', priceEur: 298.50, lastDividendEur: 13.80, frequency: 1, payMonths: [5], exDividendDate: '2027-05-09', payDate: '2027-05-12' },
      'MSFT': { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock', priceEur: 415.00, lastDividendEur: 0.76, frequency: 4, payMonths: [3,6,9,12], exDividendDate: '2027-02-18', payDate: '2027-03-11' },
      'ETH-EUR': { ticker: 'ETH-EUR', name: 'Ethereum', type: 'crypto', priceEur: 3150.00, lastDividendEur: 0, frequency: 0, stakingApy: 3.4 }
    };
  }
  const res = addTransactionsDeduplicated(demo);
  document.getElementById('import-log').textContent = `Demo-Portfolio geladen (${res.added} Transaktionen).`;
}