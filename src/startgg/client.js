// Rate-limited GraphQL client for the start.gg API (https://developer.start.gg/docs).
//
// Rate limit (verified against start.gg docs, Aug 2026): no more than 80
// requests per 60 seconds, and a maximum of 1000 objects (including nested
// objects) per request — both enforced/respected by callers in this module
// and fetch-bracket.js's pagination.
const axios = require('axios');
const { createStartggRateLimiter } = require('../utils/rate-limiter');

const ENDPOINT = 'https://api.start.gg/gql/alpha';
const limiter = createStartggRateLimiter();

function authToken() {
  const token = process.env.STARTGG_API_TOKEN;
  if (!token) {
    throw new Error('STARTGG_API_TOKEN must be set (see .env.example)');
  }
  return token;
}

// Runs a single GraphQL query/mutation through the rate limiter. Retries on
// 429/5xx, timeouts and dropped connections. The limit is counted per minute,
// so after a 429 wait long enough for it to clear.
async function gql(query, variables = {}, { retries = 4 } = {}) {
  return limiter.schedule(async () => {
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        const response = await axios.post(
          ENDPOINT,
          { query, variables },
          {
            headers: {
              Authorization: `Bearer ${authToken()}`,
              'Content-Type': 'application/json',
            },
            timeout: 20000,
          }
        );
        if (response.data && response.data.errors && response.data.errors.length) {
          throw new Error(`start.gg GraphQL error: ${response.data.errors.map((e) => e.message).join('; ')}`);
        }
        return response.data.data;
      } catch (err) {
        const status = err.response && err.response.status;
        attempt += 1;
        const retryable = status === 429 || (status >= 500 && status < 600) || Boolean(err.isAxiosError && !err.response);
        if (!retryable || attempt > retries) throw err;
        const backoffMs = (status === 429 ? 15000 : 2000) * attempt;
        console.warn(`[startgg] request failed (status ${status || 'none'}, attempt ${attempt}), retrying in ${backoffMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  });
}

module.exports = { gql };
