# APEX — AI Market Dashboard and Trading Simulation

**Status: integration prototype with simulated trade results.** APEX combines Hyperliquid market data, Claude-generated analysis, and a React interface. It demonstrates API integration and application state; it is not evidence of profitable trading or a validated backtesting system.

## What the implementation does

- Requests market data from Hyperliquid and displays asset information.
- Sends analysis requests through the server-side `POST /api/claude` route.
- Displays model-generated decisions, confidence, and rationale.
- Updates a simulated portfolio and trade log.
- Reads and writes trade records and portfolio snapshots using Supabase.

## How simulated results work

In `src/components/TradingAgent.tsx`, the displayed trade profit/loss is estimated from the selected asset's 24-hour price change, the hypothetical trade size, and a 0.1 scaling factor. This is not realized profit/loss from executed exchange orders or a time-consistent backtest. The reviewed flow does not place exchange orders.

Model confidence is a model output, not a calibrated probability of success. Stop-loss and take-profit suggestions do not establish that those orders are executed.

## Stack

Next.js, React, TypeScript, Supabase, Hyperliquid market-data API, and the Anthropic Messages API. Exact dependency versions and commands are in `package.json` and the lockfile.

## Local setup

```sh
npm ci
npm run dev
```

Configure these environment variable names in an untracked `.env.local` before running the full integration:

- `ANTHROPIC_API_KEY`: server-side API credential.
- `NEXT_PUBLIC_SUPABASE_URL`: Supabase project URL.
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`: public client key; database access still needs appropriate policies.

Supabase storage expects `trades` and `portfolio_snapshots` tables. The fields used by the client are documented by the functions in `src/lib/supabase.ts`; this repository does not currently include a complete schema migration. A database must be configured separately for persistence to function.

The AI request route needs access controls and usage limits before an unrestricted public deployment. Credentials are not required merely to inspect the source.

## Code guide

- `src/components/TradingAgent.tsx`: market retrieval, model requests, simulated portfolio, and interface.
- `src/app/api/claude/route.ts`: server-side Anthropic request forwarding.
- `src/lib/supabase.ts`: persistence helpers and expected record fields.
- `src/app/page.tsx`: page entry point.

## Next evaluation steps

Separate simulated balances from real execution records; define a historical evaluation dataset; account for timing, transaction costs, and slippage; compare against a benchmark; and publish reproducible results before making strategy-performance claims.

[Portfolio](https://prah-lad.github.io/)
