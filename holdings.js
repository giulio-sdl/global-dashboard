// Index constituents and their weights. No free feed publishes index weights
// directly, so they are read from the daily holdings file of an iShares ETF
// that tracks the index (fund weights match index weights to within cash drag).

// Each fund's daily holdings, by the iShares site that lists the fund: the
// Swiss site has the European (UCITS) funds, the US site the American ones.
// The US site serves a CSV file. The Swiss site, rebuilt in December 2026,
// serves none any more (its own "Download Holdings" link answers "Unknown
// site: ch"); its fund pages read the holdings from BlackRock's product-data
// API as JSON instead, one array per column.
const HOLDINGS_URL = {
  ch: (fundId) => `https://www.ishares.com/varnish-api/uk-retail01-product-data/product-data/api/v2/get-product-data?appSubType=ISHARES&appType=PRODUCT_PAGE&component=holdings.all&locale=en_CH&portfolioId=${fundId}&targetSite=ishares-ch&userType=individual&excludeContent=true`,
  us: (fundId) => `https://www.ishares.com/us/products/${fundId}/fund/latest-holdings.csv`,
};
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// The quote feed names non-US listings TICKER-CC. US listings carry no suffix.
const EXCHANGE_SUFFIX = {
  'New York Stock Exchange Inc.': '',
  NASDAQ: '',
  'Cboe BZX': '',
  'Nyse Mkt Llc': '',
  'London Stock Exchange': '-GB',
  Xetra: '-DE',
  'Deutsche Boerse Xetra': '-DE',
  'Boerse Berlin': '-DE',
  'Nyse Euronext - Euronext Paris': '-FR',
  'Euronext Amsterdam': '-NL',
  'Nyse Euronext - Euronext Brussels': '-BE',
  'Nyse Euronext - Euronext Lisbon': '-PT',
  'Borsa Italiana': '-IT',
  'Bolsa De Madrid': '-ES',
  'SIX Swiss Exchange': '-CH',
  'Nasdaq Omx Nordic': '-SE',
  'Nasdaq Omx Helsinki Ltd.': '-FI',
  'Omx Nordic Exchange Copenhagen A/S': '-DK',
  'Oslo Bors Asa': '-NO',
  'Wiener Boerse Ag': '-AT',
  'Irish Stock Exchange - All Market': '-IE',
  'Warsaw Stock Exchange/Equities/Main Market': '-PL',
  'Athens Exchange S.A. Cash Market': '-GR',
  'Tokyo Stock Exchange': '.T-JP',
  // Outside Europe, the US and Japan: the world indexes' members. The feed was found to
  // price none of the shares tried in Korea, Saudi Arabia, South Africa, Mexico, the Gulf,
  // Indonesia, Turkey, Hungary, Czechia or Colombia, nor on Taiwan's second board, so
  // those exchanges are left out and their members show without a price.
  'Taiwan Stock Exchange': '-TW',
  'Hong Kong Exchanges And Clearing Ltd': '-HK',
  'National Stock Exchange Of India': '-IN',
  'Bse Ltd': '-IN',
  'Shanghai Stock Exchange': '-CN',
  'Shenzhen Stock Exchange': '-CN',
  'Toronto Stock Exchange': '-CA',
  'Asx - All Markets': '-AU',
  'New Zealand Exchange Ltd': '-NZ',
  'Singapore Exchange': '-SG',
  'Tel Aviv Stock Exchange': '-IL',
  XBSP: '-BR',
  'Santiago Stock Exchange': '-CL',
  'Stock Exchange Of Thailand': '-TH',
  'Bursa Malaysia': '-MY',
  'Philippine Stock Exchange Inc.': '-PH',
  'Egyptian Exchange': '-EG',
};
// Used when the file leaves the exchange blank (mostly London investment trusts).
const CURRENCY_SUFFIX = { USD: '', GBP: '-GB', CHF: '-CH', SEK: '-SE', NOK: '-NO', DKK: '-DK', PLN: '-PL', JPY: '.T-JP' };
const COUNTRY_SUFFIX = { Netherlands: '-NL', Germany: '-DE', France: '-FR', Italy: '-IT', Spain: '-ES', Belgium: '-BE', Finland: '-FI', Ireland: '-IE', Austria: '-AT', Portugal: '-PT' };

// Besides the index's members, a fund's file lists what it was left holding
// after buyouts and spin-offs: rights to a later payment (CVRs), warrants,
// escrow shares, private placements, and shares of companies since wound up.
// The Russell 2000 fund's has some twenty, all at 0.00%. They have no ticker,
// trade on no exchange or only over the counter, are priced at 0.00, or say
// what they are at the end of their name (CVR Energy is a member).
const NO_EXCHANGE = /^NO MARKET|^Non-Nms Quotation/i;
const LEFTOVER = /\b(CVR|WARRANTS?|RIGHTS?)$/i;

// A number as the US files write it: 1,234.56. An empty cell is no number, not 0.
const number = (text) => (text ? Number(text.replace(/,/g, '')) : NaN);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// The symbols a holding might be quoted under, most likely first.
function quoteSymbols({ ticker, exchange, currency, location }) {
  const suffix = EXCHANGE_SUFFIX[exchange] ?? CURRENCY_SUFFIX[currency];
  if (suffix == null) return [];
  const parts = ticker.split(/\s+/);
  // Share classes are written "VOLV B" in the file and VOLV.B or NDAFI in the feed.
  const forms = [parts.join('.'), parts.join('')];
  // SIX registered shares: the feed keeps NESN as is but writes LOGN as LOG.N.
  if (suffix === '-CH' && /^[A-Z]{3,}N$/.test(ticker)) forms.push(`${ticker.slice(0, -1)}.N`);
  const symbols = forms.map((form) => form + suffix);
  // A company listed away from home (DSM-Firmenich on SIX) may only be quoted on its home exchange.
  const home = COUNTRY_SUFFIX[location];
  if (home && home !== suffix) symbols.push(parts.join('.') + home);
  return [...new Set(symbols)];
}

const titleCase = (text) => text.toLowerCase().replace(/(^|[\s\-.&/(])([a-z])/g, (_, lead, letter) => lead + letter.toUpperCase());

// The Swiss site's holdings, as the same rows the US file gives. Its weights
// come to five decimals, so even the smallest member keeps its own.
async function swissHoldings(res) {
  const all = (await res.json())?.componentsByNameMap?.holdings?.containersByNameMap?.all?.dataPointsByNameMap;
  if (!Array.isArray(all?.ticker?.value)) throw new Error('holdings data has an unexpected format');
  const column = (name) => all[name]?.value ?? [];
  const [ticker, name, sector, weight, exchange, currency, location, assetClass, price] = ['ticker', 'issueName', 'sectorName',
    'holdingPercent', 'exchange', 'marketCurrencyCode', 'countryOfRisk', 'assetClass', 'unitPrice'].map(column);
  const rows = ticker.map((_, i) => ({
    ticker: ticker[i] ?? '', name: name[i] ?? '', sector: sector[i], weight: Number(weight[i]), exchange: exchange[i] ?? '',
    currency: currency[i], location: location[i], assetClass: assetClass[i], price: price[i] == null ? NaN : Number(price[i]),
  }));
  // 20261214 → 14 Dec 2026, as the US file's date is shown.
  const date = String(all.asOfDate?.value ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  const asOf = date ? `${Number(date[3])} ${MONTHS[date[2] - 1]} ${date[1]}` : null;
  return { asOf, rows };
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// The US site's holdings file, a CSV with a few lines about the fund above the table.
async function usHoldings(res) {
  const rows = parseCsv((await res.text()).replace(/^\uFEFF/, ''));
  const head = rows.findIndex((row) => row[0] === 'Ticker');
  if (head < 0) throw new Error('holdings file has an unexpected format');
  const col = Object.fromEntries(rows[head].map((name, i) => [name, i]));
  const listed = rows.slice(head + 1);

  // The file gives weights to two decimals, so a member under 0.005% of the
  // fund reads 0.00 and would be left out: some 250 of the Russell 2000's. So
  // each weight is worked out again the way iShares works it out, as the
  // holding's market value over that of everything the fund holds, cash included.
  const value = (row) => number(row[col['Market Value']]);
  const total = listed.map(value).filter(Number.isFinite).reduce((sum, v) => sum + v, 0);
  const weightOf = (row) => (total > 0 ? (value(row) / total) * 100 : number(row[col['Weight (%)']]));

  // "Fund Holdings as of" reads Nov 23, 2026; it is shown as 23 Nov 2026.
  const date = rows.find((row) => row[0] === 'Fund Holdings as of')?.[1] ?? '';
  const asOf = date.replace(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/, '$2 $1 $3') || null;
  return {
    asOf,
    rows: listed.filter((row) => row.length > col.Ticker).map((row) => ({
      ticker: row[col.Ticker], name: row[col.Name], sector: row[col.Sector], weight: weightOf(row), exchange: row[col.Exchange],
      currency: row[col['Market Currency']], location: row[col.Location], assetClass: row[col['Asset Class']], price: number(row[col.Price]),
    })),
  };
}

export async function loadHoldings({ fund, site = 'ch' }) {
  const res = await fetch(HOLDINGS_URL[site](fund), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`holdings file responded ${res.status}`);
  const { asOf, rows } = await (site === 'us' ? usHoldings : swissHoldings)(res);

  // The Swiss funds also list suspended shares and temporary lines at 0.00,
  // which the weight test below leaves out.
  const isMember = (row) => row.assetClass === 'Equity' && row.ticker.trim() && row.ticker.trim() !== '-'
    && !NO_EXCHANGE.test(row.exchange) && row.price !== 0 && !LEFTOVER.test(row.name.trim());

  const items = rows
    .filter(isMember)
    .map((row) => {
      const holding = {
        ticker: row.ticker.trim(),
        name: titleCase(row.name.trim()),
        sector: row.sector || 'Other',
        weight: row.weight,
        exchange: row.exchange,
        currency: row.currency,
        location: row.location,
      };
      return { ...holding, symbols: quoteSymbols(holding) };
    })
    .filter((holding) => holding.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  if (!items.length) throw new Error('holdings file lists no equities');
  return { asOf, items };
}
