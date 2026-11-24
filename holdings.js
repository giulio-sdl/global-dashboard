// Index constituents and their weights. No free feed publishes index weights
// directly, so they are read from the daily holdings file of an iShares ETF
// that tracks the index (fund weights match index weights to within cash drag).

// Each fund's daily holdings file, by the iShares site that lists the fund:
// the Swiss site has the European (UCITS) funds, the US site the American ones.
const HOLDINGS_URL = {
  ch: (fundId) => `https://www.ishares.com/ch/individual/en/products/${fundId}/fund/1495092304805.ajax?fileType=csv&fileName=holdings&dataType=fund`,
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

// A number as the files write it: 1,234.56 in the US ones, 1’234.56 in the
// Swiss. An empty cell is no number, not 0.
const number = (text) => (text ? Number(text.replace(/[,’]/g, '')) : NaN);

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

export async function loadHoldings({ fund, site = 'ch' }) {
  const res = await fetch(HOLDINGS_URL[site](fund), { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`holdings file responded ${res.status}`);
  const rows = parseCsv((await res.text()).replace(/^\uFEFF/, ''));
  const head = rows.findIndex((row) => row[0] === 'Ticker');
  if (head < 0) throw new Error('holdings file has an unexpected format');
  const col = Object.fromEntries(rows[head].map((name, i) => [name, i]));
  const listed = rows.slice(head + 1);

  // The files give weights to two decimals, so a member under 0.005% of the
  // fund reads 0.00 and would be left out: some 250 of the Russell 2000's. For
  // the US file each weight is worked out again the way iShares works it out,
  // as the holding's market value over that of everything the fund holds, cash
  // included. (The Swiss files also list suspended shares and temporary lines
  // at 0.00, so theirs are taken as written.)
  const value = (row) => number(row[col['Market Value']]);
  const total = site === 'us' ? listed.map(value).filter(Number.isFinite).reduce((sum, v) => sum + v, 0) : 0;
  const weightOf = (row) => (total > 0 ? (value(row) / total) * 100 : number(row[col['Weight (%)']]));
  const isMember = (row) => row[col['Asset Class']] === 'Equity' && row[col.Ticker].trim() !== '-'
    && !NO_EXCHANGE.test(row[col.Exchange]) && number(row[col.Price]) !== 0 && !LEFTOVER.test(row[col.Name].trim());

  const items = listed
    .filter(isMember)
    .map((row) => {
      const holding = {
        ticker: row[col.Ticker].trim(),
        name: titleCase(row[col.Name].trim()),
        sector: row[col.Sector] || 'Other',
        weight: weightOf(row),
        exchange: row[col.Exchange],
        currency: row[col['Market Currency']],
        location: row[col.Location],
      };
      return { ...holding, symbols: quoteSymbols(holding) };
    })
    .filter((holding) => holding.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  if (!items.length) throw new Error('holdings file lists no equities');

  // "Fund Holdings as of" reads 20/Nov/2026 in the Swiss files and Nov 23, 2026
  // in the US ones; both are shown as 23 Nov 2026.
  const date = rows.find((row) => row[0] === 'Fund Holdings as of')?.[1] ?? '';
  const asOf = date.replace(/^([A-Za-z]+) (\d{1,2}), (\d{4})$/, '$2 $1 $3').replaceAll('/', ' ') || null;
  return { asOf, items };
}
