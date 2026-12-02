/**
 * Supabase Edge Function: fetch-quotes
 *
 * Fetches stock quotes, historical prices, and options data from Yahoo Finance
 *
 * Supports:
 * - Ticker validation (check if symbol exists)
 * - Historical price data (OHLCV)
 * - Options chains (calls, puts, expirations)
 *
 * Note: JWT verification is currently disabled due to Supabase ES256 token bug
 * See: https://github.com/supabase/supabase/issues/42810
 */

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const CHART_URL = 'https://query2.finance.yahoo.com/v8/finance/chart';

/**
 * Classify a bar timestamp as 'pre', 'regular' or 'post'.
 * A bar older than the current pre-market belongs to the after-hours session
 * of the previous trading day.
 */
function classifySession(timestamp, periods) {
  if (timestamp >= periods.regular.start && timestamp < periods.regular.end) {
    return 'regular';
  }
  if (timestamp >= periods.pre.start && timestamp < periods.regular.start) {
    return 'pre';
  }
  return 'post';
}

/**
 * Return { price, time, session } for the newest bar that has a close,
 * or null if the chart result does not contain one.
 */
function latestBar(result) {
  const periods = result?.meta?.currentTradingPeriod;
  const timestamps = result?.timestamp || [];
  const closes = result?.indicators?.quote?.[0]?.close || [];
  if (!periods) return null;

  for (let i = closes.length - 1; i >= 0; i--) {
    if (closes[i] != null && timestamps[i] != null) {
      return {
        price: closes[i],
        time: timestamps[i],
        session: classifySession(timestamps[i], periods)
      };
    }
  }
  return null;
}

function isRegularSessionOpen(periods) {
  const now = Math.floor(Date.now() / 1000);
  return now >= periods.regular.start && now < periods.regular.end;
}

/**
 * Fetch the newest pre-market or after-hours trade for a symbol.
 * Yahoo's chart meta does not contain a pre-market or post-market price, so
 * read the newest 1-minute bar of a chart that includes extended hours.
 */
async function fetchExtendedHoursBar(symbol) {
  try {
    const response = await fetch(
      `${CHART_URL}/${symbol}?range=1d&interval=1m&includePrePost=true`,
      { headers: { 'User-Agent': USER_AGENT } }
    );
    if (!response.ok) return null;

    const data = await response.json();
    const result = data.chart?.result?.[0];
    const bar = latestBar(result);
    if (!bar || bar.session === 'regular') return null;

    // A bar that is older than the last regular trade is stale.
    return bar.time > (result.meta?.regularMarketTime ?? 0) ? bar : null;
  } catch (error) {
    console.error(`Error fetching extended hours bar for ${symbol}:`, error);
    return null;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-client-info, apikey',
      },
    });
  }

  try {
    const { symbols, fetchPrices = false, fetchOptions = false, startDate, endDate, interval = '1d', expirationDate } = await req.json();

    if (!symbols || !Array.isArray(symbols) || symbols.length === 0) {
      return new Response(
        JSON.stringify({ error: 'symbols array is required' }),
        {
          status: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    const getCookie = async () => {
      try {
        const response = await fetch('https://fc.yahoo.com', {
          headers: { 'User-Agent': USER_AGENT }
        });

        const setCookieHeader = response.headers.get('set-cookie');
        if (!setCookieHeader) return null;

        const match = setCookieHeader.match(/A3=([^;]+)/);
        return match ? `A3=${match[1]}` : null;
      } catch (error) {
        console.error('Error getting cookie:', error);
        return null;
      }
    };

    const getCrumb = async (cookie) => {
      try {
        const response = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
          headers: {
            'User-Agent': USER_AGENT,
            'Cookie': cookie
          }
        });

        if (!response.ok) return null;
        return await response.text();
      } catch (error) {
        console.error('Error getting crumb:', error);
        return null;
      }
    };

    let cookie = null;
    let crumb = null;
    if (fetchOptions) {
      cookie = await getCookie();
      if (cookie) {
        crumb = await getCrumb(cookie);
      }
      if (!cookie || !crumb) {
        return new Response(
          JSON.stringify({ error: 'Failed to authenticate with Yahoo Finance for options data' }),
          {
            status: 500,
            headers: {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            },
          }
        );
      }
    }

    const fetchPromises = symbols.map(async (symbol) => {
      try {
        if (fetchOptions) {
          // Build options URL with optional expiration date filter
          let yahooUrl = `https://query2.finance.yahoo.com/v7/finance/options/${symbol}?crumb=${crumb}`;

          // If expirationDate provided (YYYY-MM-DD), add date filter to get only that expiration
          if (expirationDate) {
            const expirationTimestamp = Math.floor(Date.parse(expirationDate + 'T00:00:00Z') / 1000);
            yahooUrl += `&date=${expirationTimestamp}`;
          }

          const response = await fetch(yahooUrl, {
            headers: {
              'User-Agent': USER_AGENT,
              'Cookie': cookie
            }
          });

          if (!response.ok) {
            return { symbol, valid: false, data: null };
          }

          const data = await response.json();

          const optionChain = data.optionChain?.result?.[0];
          const isValid = optionChain !== null && optionChain !== undefined;

          if (!isValid) {
            return { symbol, valid: false, data: null };
          }

          const quote = optionChain.quote || {};
          const options = optionChain.options?.[0] || {};

          return {
            symbol,
            valid: true,
            data: {
              quote: {
                symbol: quote.symbol,
                regularMarketPrice: quote.regularMarketPrice,
                preMarketPrice: quote.preMarketPrice ?? null,
                postMarketPrice: quote.postMarketPrice ?? null,
                currency: quote.currency,
                exchangeName: quote.fullExchangeName || quote.exchangeName
              },
              expirationDates: optionChain.expirationDates || [],
              strikes: optionChain.strikes || [],
              calls: options.calls || [],
              puts: options.puts || []
            }
          };
        }

        if (fetchPrices) {
          let yahooUrl = `${CHART_URL}/${symbol}`;

          // Parse dates as UTC and convert to Unix timestamps
          const period1 = Math.floor(Date.parse(startDate + 'T00:00:00Z') / 1000);
          const period2 = Math.floor(Date.parse(endDate + 'T23:59:59Z') / 1000);

          // Add includePrePost for intraday intervals to get extended hours data
          const isIntraday = ['1m', '5m', '15m', '30m', '60m'].includes(interval);
          yahooUrl += `?period1=${period1}&period2=${period2}&interval=${interval}${isIntraday ? '&includePrePost=true' : ''}`;

          const response = await fetch(yahooUrl, {
            headers: { 'User-Agent': USER_AGENT }
          });

          if (!response.ok) {
            return { symbol, valid: false, data: null };
          }

          const data = await response.json();
          const isValid = data.chart?.result !== null && !data.chart?.error;

          if (!isValid) {
            return { symbol, valid: false, data: null };
          }

          const result = data.chart.result[0];

          // Get arrays
          const timestamps = result.timestamp || [];
          const closes = result.indicators?.quote?.[0]?.close || [];

          let regularMarketPrice = result.meta?.regularMarketPrice;
          let regularMarketTime = result.meta?.regularMarketTime;
          let preMarketPrice = null;
          let preMarketTime = null;
          let postMarketPrice = null;
          let postMarketTime = null;

          const periods = result.meta?.currentTradingPeriod;
          let bar = null;
          if (isIntraday) {
            bar = latestBar(result);
          } else if (periods && !isRegularSessionOpen(periods)) {
            bar = await fetchExtendedHoursBar(symbol);
          }

          if (bar?.session === 'post') {
            postMarketPrice = bar.price;
            postMarketTime = bar.time;
          } else if (bar?.session === 'pre') {
            preMarketPrice = bar.price;
            preMarketTime = bar.time;
          } else if (bar) {
            regularMarketPrice = bar.price;
            regularMarketTime = bar.time;
          }

          return {
            symbol,
            valid: true,
            data: {
              timestamps: timestamps,
              open: result.indicators?.quote?.[0]?.open || [],
              high: result.indicators?.quote?.[0]?.high || [],
              low: result.indicators?.quote?.[0]?.low || [],
              close: closes,
              volume: result.indicators?.quote?.[0]?.volume || [],
              meta: {
                currency: result.meta?.currency,
                symbol: result.meta?.symbol,
                exchangeName: result.meta?.exchangeName,
                regularMarketPrice: regularMarketPrice,
                regularMarketTime: regularMarketTime,
                preMarketPrice: preMarketPrice,
                preMarketTime: preMarketTime,
                postMarketPrice: postMarketPrice,
                postMarketTime: postMarketTime
              }
            }
          };
        }

        const yahooUrl = `${CHART_URL}/${symbol}`;

        const response = await fetch(yahooUrl, {
          headers: { 'User-Agent': USER_AGENT }
        });

        if (!response.ok) {
          return { symbol, valid: false, data: null };
        }

        const data = await response.json();
        const isValid = data.chart?.result !== null && !data.chart?.error;

        return { symbol, valid: isValid, data: null };

      } catch (error) {
        return { symbol, valid: false, data: null };
      }
    });

    const results = await Promise.all(fetchPromises);

    const valid = results.filter(r => r.valid).map(r => r.symbol);
    const invalid = results.filter(r => !r.valid).map(r => r.symbol);

    if (fetchOptions) {
      return new Response(
        JSON.stringify({
          optionsResponse: {
            result: results
              .filter(r => r.valid)
              .map(r => ({ symbol: r.symbol, ...r.data }))
          },
          valid,
          invalid
        }),
        {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    const quoteResponse = {
      result: results
        .filter(r => r.valid)
        .map(r => fetchPrices ? { symbol: r.symbol, ...r.data } : { symbol: r.symbol })
    };

    return new Response(
      JSON.stringify({
        quoteResponse,
        valid,
        invalid
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );

  } catch (error) {
    return new Response(
      JSON.stringify({ error: error.message }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  }
});
