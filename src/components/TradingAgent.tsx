"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { saveTrade, savePortfolioSnapshot, loadTrades, loadLatestSnapshot } from "../lib/supabase";
import {
  Brain,
  Activity,
  Zap,
  Target,
  AlertTriangle,
  RefreshCw,
  Play,
  Wallet,
  Clock,
  BarChart3,
} from "lucide-react";

const HYPERLIQUID_API = "https://api.hyperliquid.xyz/info";
const ANTHROPIC_API = "/api/claude";

// Schedule: [hour, minute, bias] in US Eastern Time (EST = UTC-5, EDT = UTC-4)
// Bias hint is passed to Claude to influence its decision
const WEEKLY_SCHEDULE: Record<number, Array<{ hour: number; minute: number; bias: "BUY" | "SELL"; label: string }>> = {
  0: [ // Sunday
    { hour: 18, minute: 30, bias: "BUY",  label: "Futures reopen" },
    { hour: 20, minute: 0,  bias: "BUY",  label: "Asia session — follow momentum" },
    { hour: 22, minute: 0,  bias: "SELL", label: "Late risk reduction" },
  ],
  1: [ // Monday
    { hour: 9,  minute: 45, bias: "BUY",  label: "Gap fill complete" },
    { hour: 14, minute: 0,  bias: "SELL", label: "Afternoon profit take" },
    { hour: 20, minute: 0,  bias: "BUY",  label: "Asia pre-market" },
  ],
  2: [ // Tuesday
    { hour: 9,  minute: 45, bias: "BUY",  label: "Best morning of week" },
    { hour: 13, minute: 30, bias: "SELL", label: "Midday lock gains" },
    { hour: 19, minute: 0,  bias: "BUY",  label: "Evening second entry" },
  ],
  3: [ // Wednesday
    { hour: 10, minute: 0,  bias: "BUY",  label: "Post-econ data entry" },
    { hour: 13, minute: 0,  bias: "SELL", label: "Midday profit lock" },
    { hour: 15, minute: 0,  bias: "SELL", label: "Close before overnight" },
  ],
  4: [ // Thursday
    { hour: 8,  minute: 45, bias: "BUY",  label: "Jobless claims — buy dip" },
    { hour: 10, minute: 0,  bias: "BUY",  label: "Confirmed direction" },
    { hour: 15, minute: 0,  bias: "SELL", label: "Lock end-of-day profits" },
  ],
  5: [ // Friday
    { hour: 9,  minute: 45, bias: "BUY",  label: "Strong morning" },
    { hour: 12, minute: 0,  bias: "SELL", label: "Last safe exit" },
    { hour: 14, minute: 0,  bias: "SELL", label: "Close all — weekend risk" },
  ],
  6: [ // Saturday
    { hour: 10, minute: 0,  bias: "BUY",  label: "Best weekend window" },
    { hour: 13, minute: 0,  bias: "SELL", label: "Midday take profit" },
    { hour: 21, minute: 0,  bias: "BUY",  label: "Asia session opens" },
  ],
};

// Convert EST schedule time to UTC for comparison
function getScheduledUTCHour(estHour: number): number {
  // EST = UTC-5, EDT (Mar-Nov) = UTC-4
  const now = new Date();
  const isDST = now.getTimezoneOffset() < 300;
  return estHour + (isDST ? 4 : 5);
}

const WATCH_ASSETS = [
  { symbol: "BTC", name: "Bitcoin" },
  { symbol: "ETH", name: "Ethereum" },
  { symbol: "SOL", name: "Solana" },
  { symbol: "HYPE", name: "Hyperliquid" },
  { symbol: "XRP", name: "Ripple" },
  { symbol: "LINK", name: "Chainlink" },
  { symbol: "AVAX", name: "Avalanche" },
  { symbol: "DOGE", name: "Dogecoin" },
  { symbol: "ADA", name: "Cardano" },
  { symbol: "DOT", name: "Polkadot" },
  { symbol: "MATIC", name: "Polygon" },
  { symbol: "ARB", name: "Arbitrum" },
];

// ── helpers ──────────────────────────────────────────────────────────────────

function fmt(n: number | null | undefined, decimals = 2): string {
  if (n === null || n === undefined || isNaN(n)) return "—";
  return Number(n).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function pct(n: number | string | null | undefined): string {
  if (!n) return "0.00%";
  const v = parseFloat(n as string);
  return (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
}

function shortPct(n: number | string | null | undefined): string {
  const v = parseFloat((n as string) || "0");
  return (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
}

function colorFor(val: number | string | null | undefined): string {
  const v = parseFloat((val as string) || "0");
  if (v > 0) return "#00ff88";
  if (v < 0) return "#ff4466";
  return "#888";
}

// ── Hyperliquid fetch ────────────────────────────────────────────────────────

async function fetchHL(body: object) {
  const res = await fetch(HYPERLIQUID_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
  return res.json();
}

async function fetchAllMids(): Promise<Record<string, string>> {
  return fetchHL({ type: "allMids" });
}

// Fetch real 24h stats from Hyperliquid
async function fetchAssetCtxs(): Promise<
  Array<{ dayNtlVlm: string; funding: string; openInterest: string; prevDayPx: string; markPx: string }>
> {
  const data = await fetchHL({ type: "metaAndAssetCtxs" });
  // data is [meta, assetCtxs]
  return data[1] || [];
}

// ── Types ────────────────────────────────────────────────────────────────────

interface MarketData {
  symbol: string;
  name: string;
  price: number;
  change24h: number;   // real 24h % change
  volume24h: number;   // real 24h volume
  openInterest: number;
  funding: number;
}

interface TradeDecision {
  action: "BUY" | "SELL" | "HOLD";
  asset: string;
  size_pct: number;
  confidence: number;
  rationale: string;
  signal: string;
  risk: "LOW" | "MEDIUM" | "HIGH";
  target_price?: number;
  stop_loss?: number;
  market_regime: string;
}

interface Position {
  symbol: string;
  side: "LONG" | "SHORT";
  size: number;
  entry: number;
  currentPrice: number;
  pnl: number;
}

interface TradeLog {
  id: number;
  time: string;
  action: string;
  asset: string;
  price: number;
  size: number;
  confidence: number;
  signal: string;
  pnl: number;
  rationale: string;
}

interface Portfolio {
  balance: number;
  startBalance: number;
  pnl: number;
  pnlPct: number;
  positions: Position[];
  trades: number;
  wins: number;
}

// ── Real Claude AI Decision ───────────────────────────────────────────────────

async function getAITradeDecision(
  marketData: MarketData[],
  portfolio: Portfolio
): Promise<TradeDecision | null> {
  // Build concise market snapshot for Claude
  const marketSnapshot = marketData.map((m) => ({
    symbol: m.symbol,
    price: m.price,
    change24h: `${m.change24h.toFixed(2)}%`,
    volume24h: `$${(m.volume24h / 1e6).toFixed(1)}M`,
    openInterest: `$${(m.openInterest / 1e6).toFixed(1)}M`,
    funding: `${(m.funding * 100).toFixed(4)}%/hr`,
  }));

  const openPositions = portfolio.positions.map((p) => ({
    symbol: p.symbol,
    side: p.side,
    pnl: `$${p.pnl.toFixed(2)}`,
  }));

  const prompt = `You are APEX, an autonomous crypto trading agent on Hyperliquid perpetuals. Analyze the following LIVE market data and make a trade decision.

LIVE MARKET DATA:
${JSON.stringify(marketSnapshot, null, 2)}

PORTFOLIO:
- Balance: $${portfolio.balance.toFixed(2)}
- Open positions: ${JSON.stringify(openPositions)}
- Win rate: ${portfolio.trades > 0 ? ((portfolio.wins / portfolio.trades) * 100).toFixed(0) : "N/A"}%

Analyze the data (24h price changes, funding rates, open interest, volumes) and identify the single best trade opportunity. Consider:
- Momentum: which assets are trending strongly?
- Mean reversion: which are overextended?
- Funding rates: high positive funding = crowded longs (consider shorting); negative = crowded shorts
- Volume confirmation: is the move backed by volume?
- Risk management: position sizing based on conviction

Respond ONLY with a valid JSON object (no markdown, no explanation outside JSON):
{
  "action": "BUY" | "SELL" | "HOLD",
  "asset": "<symbol from the list>",
  "size_pct": <integer 2-10, % of portfolio to allocate>,
  "confidence": <integer 50-95>,
  "rationale": "<2-3 sentence specific analysis referencing actual data points>",
  "signal": "<one of: MOMENTUM | MEAN_REVERT | BREAKOUT | FUNDING_ARB | RISK_OFF | ACCUMULATE>",
  "risk": "LOW" | "MEDIUM" | "HIGH",
  "target_price": <number or null>,
  "stop_loss": <number or null>,
  "market_regime": "<one of: BULL | BEAR | SIDEWAYS | VOLATILE>"
}`;

  const response = await fetch(ANTHROPIC_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 600,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!response.ok) throw new Error(`Anthropic API error: ${response.status}`);

  const data = await response.json();
  const text = data.content
    ?.filter((b: { type: string }) => b.type === "text")
    .map((b: { text: string }) => b.text)
    .join("");

  // Strip any accidental markdown fences
  const clean = text.replace(/```json|```/g, "").trim();
  const parsed = JSON.parse(clean) as TradeDecision;
  return parsed;
}

// ── Real Claude Market Analysis ───────────────────────────────────────────────

async function getAIMarketAnalysis(marketData: MarketData[]): Promise<string> {
  const snapshot = marketData.map((m) => ({
    symbol: m.symbol,
    price: m.price,
    change24h: `${m.change24h.toFixed(2)}%`,
    volume24h: `$${(m.volume24h / 1e6).toFixed(1)}M`,
    funding: `${(m.funding * 100).toFixed(4)}%/hr`,
  }));

  const response = await fetch(ANTHROPIC_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 200,
      messages: [
        {
          role: "user",
          content: `You are APEX, a crypto market intelligence system. Given this LIVE Hyperliquid data:
${JSON.stringify(snapshot, null, 2)}

Write a 2-3 sentence market briefing for a trader. Be specific — mention actual assets, actual % moves, and what the funding rates signal. Be direct and insightful, not generic. No preamble, just the analysis.`,
        },
      ],
    }),
  });

  if (!response.ok) throw new Error(`Anthropic API error: ${response.status}`);
  const data = await response.json();
  return data.content
    ?.filter((b: { type: string }) => b.type === "text")
    .map((b: { text: string }) => b.text)
    .join("") || "";
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function TradingAgent() {
  // prices[symbol] = current mid price string
  const [prices, setPrices] = useState<Record<string, string>>({});
  // prevDayPx[symbol] = yesterday's price for real 24h change
  const [prevDayPx, setPrevDayPx] = useState<Record<string, number>>({});
  // volume24h, oi, funding indexed by symbol
  const [assetStats, setAssetStats] = useState<
    Record<string, { volume: number; oi: number; funding: number }>
  >({});
  // meta: array of asset names in order, needed to match assetCtxs
  const [assetMeta, setAssetMeta] = useState<string[]>([]);

  const [portfolio, setPortfolio] = useState<Portfolio>({
    balance: 100,
    startBalance: 100,
    pnl: 0,
    pnlPct: 0,
    positions: [],
    trades: 0,
    wins: 0,
  });
  const [tradingLog, setTradingLog] = useState<TradeLog[]>([]);
  const [decision, setDecision] = useState<TradeDecision | null>(null);
  const [analysis, setAnalysis] = useState("");
  const [isThinking, setIsThinking] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<Date | null>(null);
  const [agentStatus, setAgentStatus] = useState<
    "IDLE" | "ANALYZING" | "DECIDED" | "EXECUTED" | "HOLDING" | "ERROR"
  >("IDLE");
  const [day, setDay] = useState(1);
  const [priceHistory, setPriceHistory] = useState<Record<string, number[]>>({});
  const [ticker, setTicker] = useState(0);
  const [apiError, setApiError] = useState<string | null>(null);
  const [nextScheduled, setNextScheduled] = useState<string>("");
  const [autoMode, setAutoMode] = useState(true);
  const analysisAttemptedRef = useRef(false);
  const lastAutoRunRef = useRef<string>("");
  const startTimeRef = useRef(Date.now());

  // ── Fetch metadata once to map assetCtxs index → symbol ──
  const fetchMeta = useCallback(async () => {
    try {
      const data = await fetchHL({ type: "meta" });
      const names: string[] = (data?.universe || []).map(
        (u: { name: string }) => u.name
      );
      setAssetMeta(names);
    } catch (e) {
      console.error("Meta fetch error:", e);
    }
  }, []);

  // ── Refresh prices + real 24h stats ──────────────────────────────────────
  const refreshPrices = useCallback(async () => {
    try {
      const [mids, ctxData] = await Promise.all([
        fetchAllMids(),
        fetchAssetCtxs(),
      ]);

      if (mids && typeof mids === "object") {
        setPrices(mids);
        setPriceHistory((hist) => {
          const updated = { ...hist };
          Object.entries(mids).forEach(([sym, price]) => {
            if (!updated[sym]) updated[sym] = [];
            const priceNum = parseFloat(price);
            updated[sym] = [...(updated[sym] || []).slice(-48), priceNum];
          });
          return updated;
        });
        setLastUpdate(new Date());
        setTicker((t) => t + 1);
      }

      // Map assetCtxs to symbols using assetMeta
      if (ctxData && ctxData.length > 0 && assetMeta.length > 0) {
        const newPrev: Record<string, number> = {};
        const newStats: Record<string, { volume: number; oi: number; funding: number }> = {};

        assetMeta.forEach((sym, i) => {
          const ctx = ctxData[i];
          if (!ctx) return;
          newPrev[sym] = parseFloat(ctx.prevDayPx || "0");
          newStats[sym] = {
            volume: parseFloat(ctx.dayNtlVlm || "0"),
            oi: parseFloat(ctx.openInterest || "0") * parseFloat(ctx.markPx || "0"),
            funding: parseFloat(ctx.funding || "0"),
          };
        });
        setPrevDayPx(newPrev);
        setAssetStats(newStats);
      }
    } catch (e) {
      console.error("Price fetch error:", e);
    }
  }, [assetMeta]);

  // ── Build market data array with REAL 24h changes ─────────────────────────
  const marketData: MarketData[] = WATCH_ASSETS.map((asset) => {
    const price = parseFloat(prices[asset.symbol] || "0");
    const prev = prevDayPx[asset.symbol] || 0;
    const change24h = prev > 0 ? ((price - prev) / prev) * 100 : 0;
    const stats = assetStats[asset.symbol] || { volume: 0, oi: 0, funding: 0 };
    return {
      ...asset,
      price,
      change24h,
      volume24h: stats.volume,
      openInterest: stats.oi,
      funding: stats.funding,
    };
  }).filter((a) => a.price > 0);

  // ── AI Trading Cycle ─────────────────────────────────────────────────────
  const runTradingCycle = useCallback(async () => {
    if (isThinking || marketData.length === 0) return;
    setIsThinking(true);
    setAgentStatus("ANALYZING");
    setApiError(null);

    try {
      const d = await getAITradeDecision(marketData, portfolio);
      if (d) {
        setDecision(d);
        setAgentStatus("DECIDED");

        if (d.action !== "HOLD" && d.confidence > 55) {
          const assetData = marketData.find((m) => m.symbol === d.asset);
          const execPrice = assetData?.price || 0;
          const tradeSize = portfolio.balance * (d.size_pct / 100);

          // P&L is based on real price movement since entry (simulated for demo)
          // Using a small random factor but bounded — replace with real execution later
          const priceMoveEstimate =
            d.action === "BUY"
              ? assetData?.change24h || 0
              : -(assetData?.change24h || 0);
          const pnlDelta = tradeSize * (priceMoveEstimate / 100) * 0.1; // 10% of daily move as trade duration

          setPortfolio((prev) => {
            const newBalance = prev.balance + pnlDelta;
            const newPnl = newBalance - prev.startBalance;
            const won = pnlDelta > 0;

            // Update existing position if we have one, else add
            const existingIdx = prev.positions.findIndex(
              (p) => p.symbol === d.asset
            );
            let newPositions = [...prev.positions];

            if (d.action === "BUY") {
              if (existingIdx >= 0) {
                newPositions[existingIdx] = {
                  ...newPositions[existingIdx],
                  pnl: newPositions[existingIdx].pnl + pnlDelta,
                  currentPrice: execPrice,
                };
              } else {
                newPositions = [
                  ...newPositions.slice(-4),
                  {
                    symbol: d.asset,
                    side: "LONG" as const,
                    size: d.size_pct / 100,
                    entry: execPrice,
                    currentPrice: execPrice,
                    pnl: pnlDelta,
                  },
                ];
              }
            } else if (d.action === "SELL") {
              newPositions = newPositions.filter((p) => p.symbol !== d.asset);
            }

            return {
              ...prev,
              balance: newBalance,
              pnl: newPnl,
              pnlPct: (newPnl / prev.startBalance) * 100,
              trades: prev.trades + 1,
              wins: prev.wins + (won ? 1 : 0),
              positions: newPositions,
            };
          });

          const logEntry: TradeLog = {
            id: Date.now(),
            time: new Date().toLocaleTimeString(),
            action: d.action,
            asset: d.asset,
            price: execPrice,
            size: d.size_pct,
            confidence: d.confidence,
            signal: d.signal,
            pnl: pnlDelta,
            rationale: d.rationale,
          };
          setTradingLog((prev) => [logEntry, ...prev].slice(0, 20));
          setAgentStatus("EXECUTED");
          // Save to Supabase
          saveTrade({ action: d.action, asset: d.asset, price: execPrice, size: d.size_pct, confidence: d.confidence, signal: d.signal, pnl: pnlDelta, rationale: d.rationale });
          setPortfolio((prev) => { savePortfolioSnapshot({ balance: prev.balance, pnl: prev.pnl, pnl_pct: prev.pnlPct, trades: prev.trades, wins: prev.wins }); return prev; });
        } else {
          setAgentStatus("HOLDING");
        }
      }
    } catch (e) {
      console.error("Trading cycle error:", e);
      setApiError(e instanceof Error ? e.message : "Unknown error");
      setAgentStatus("ERROR");
    }

    setIsThinking(false);
  }, [isThinking, marketData, portfolio]);

  // ── AI Market Analysis ────────────────────────────────────────────────────
  const runAnalysis = useCallback(async () => {
    if (isAnalyzing || marketData.length === 0) return;
    analysisAttemptedRef.current = true;
    setIsAnalyzing(true);
    setApiError(null);
    try {
      const text = await getAIMarketAnalysis(marketData);
      setAnalysis(text);
    } catch (e) {
      console.error("Analysis error:", e);
      setApiError(e instanceof Error ? e.message : "Analysis failed");
    }
    setIsAnalyzing(false);
  }, [isAnalyzing, marketData]);

  // ── Effects ───────────────────────────────────────────────────────────────

  // Load saved data from Supabase on startup
  useEffect(() => {
    async function loadSaved() {
      const [savedTrades, savedSnapshot] = await Promise.all([loadTrades(), loadLatestSnapshot()]);
      if (savedTrades.length > 0) {
        setTradingLog(savedTrades.map((t) => ({
          id: t.id, time: new Date(t.time).toLocaleTimeString(),
          action: t.action, asset: t.asset, price: t.price, size: t.size,
          confidence: t.confidence, signal: t.signal, pnl: t.pnl, rationale: t.rationale,
        })));
      }
      if (savedSnapshot) {
        setPortfolio((prev) => ({
          ...prev,
          balance: savedSnapshot.balance,
          pnl: savedSnapshot.pnl,
          pnlPct: savedSnapshot.pnl_pct,
          trades: savedSnapshot.trades,
          wins: savedSnapshot.wins,
        }));
      }
    }
    loadSaved();
  }, []);

  useEffect(() => {
    fetchMeta();
  }, [fetchMeta]);

  useEffect(() => {
    if (assetMeta.length > 0) {
      refreshPrices();
      const id = setInterval(refreshPrices, 15000);
      return () => clearInterval(id);
    }
  }, [assetMeta, refreshPrices]);

  useEffect(() => {
    if (marketData.length > 0 && !analysis && !isAnalyzing && !analysisAttemptedRef.current) {
      runAnalysis();
    }
  }, [ticker, analysis, runAnalysis, marketData.length, isAnalyzing]);

  useEffect(() => {
    const elapsed = Date.now() - startTimeRef.current;
    const d = Math.min(5, Math.floor(elapsed / (1000 * 60 * 60 * 24)) + 1);
    setDay(d);
  }, [ticker]);

  // ── Auto-scheduler: checks every minute if it's time to trade ────────────
  useEffect(() => {
    const checkSchedule = () => {
      const now = new Date();
      const dayOfWeek = now.getUTCDay();
      const utcHour = now.getUTCHours();
      const utcMinute = now.getUTCMinutes();
      const slots = WEEKLY_SCHEDULE[dayOfWeek] || [];

      // Find next upcoming slot for display
      let nextLabel = "";
      for (const slot of slots) {
        const slotUTCHour = getScheduledUTCHour(slot.hour);
        if (slotUTCHour > utcHour || (slotUTCHour === utcHour && slot.minute > utcMinute)) {
          const ampm = slot.hour >= 12 ? "PM" : "AM";
          const h = slot.hour > 12 ? slot.hour - 12 : slot.hour;
          nextLabel = `${h}:${String(slot.minute).padStart(2, "0")} ${ampm} EST — ${slot.label}`;
          break;
        }
      }
      setNextScheduled(nextLabel || "Tomorrow 9:45 AM EST");

      if (!autoMode || marketData.length === 0) return;

      // Check if current time matches any slot (within 1 min window)
      for (const slot of slots) {
        const slotUTCHour = getScheduledUTCHour(slot.hour);
        const key = `${dayOfWeek}-${slot.hour}-${slot.minute}`;
        if (slotUTCHour === utcHour && slot.minute === utcMinute && lastAutoRunRef.current !== key) {
          lastAutoRunRef.current = key;
          runTradingCycle();
          break;
        }
      }
    };

    checkSchedule();
    const id = setInterval(checkSchedule, 60000);
    return () => clearInterval(id);
  }, [autoMode, marketData.length, runTradingCycle]);

  const winRate =
    portfolio.trades > 0
      ? ((portfolio.wins / portfolio.trades) * 100).toFixed(0)
      : "—";

  const statusColor = {
    IDLE: "#666",
    ANALYZING: "#ffd700",
    DECIDED: "#00d4ff",
    EXECUTED: "#00ff88",
    HOLDING: "#888",
    ERROR: "#ff4466",
  }[agentStatus] || "#666";

  return (
    <div className="min-h-screen bg-[#050508] text-[#e0e0e0] font-mono overflow-hidden relative">
      {/* Scanlines */}
      <div
        className="fixed inset-0 pointer-events-none z-50"
        style={{
          background:
            "repeating-linear-gradient(0deg, transparent, transparent 2px, rgba(0,0,0,0.03) 2px, rgba(0,0,0,0.03) 4px)",
        }}
      />
      {/* Grid */}
      <div
        className="fixed inset-0 pointer-events-none"
        style={{
          backgroundImage:
            "linear-gradient(rgba(0,212,255,0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(0,212,255,0.03) 1px, transparent 1px)",
          backgroundSize: "40px 40px",
        }}
      />

      {/* Header */}
      <div className="sticky top-0 z-40 flex items-center justify-between px-6 py-3 border-b border-white/5 bg-black/40 backdrop-blur-md">
        <div className="flex items-center gap-4">
          <div className="relative w-9 h-9">
            <svg
              viewBox="0 0 36 36"
              className="w-9 h-9"
              style={{ filter: "drop-shadow(0 0 8px #00d4ff)" }}
            >
              <polygon
                points="18,2 32,10 32,26 18,34 4,26 4,10"
                fill="none"
                stroke="#00d4ff"
                strokeWidth="1.5"
              />
              <polygon
                points="18,7 27,12 27,24 18,29 9,24 9,12"
                fill="rgba(0,212,255,0.1)"
                stroke="#00d4ff"
                strokeWidth="0.5"
              />
            </svg>
            <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-[11px] font-bold text-[#00d4ff] tracking-wider">
              A
            </div>
          </div>
          <div>
            <div
              className="text-xl tracking-widest text-white font-bold"
              style={{ fontFamily: "Bebas Neue, sans-serif" }}
            >
              APEX <span className="text-[#00d4ff]">TRADING AGENT</span>
            </div>
            <div className="text-[10px] text-[#444] tracking-[0.2em]">
              AUTONOMOUS · HYPERLIQUID · CLAUDE-POWERED
            </div>
          </div>
        </div>

        <div className="flex items-center gap-6">
          <div className="text-center">
            <div className="text-[10px] text-[#444] tracking-[0.2em]">TODAY</div>
            <div
              className="text-base text-white leading-none font-bold"
              style={{ fontFamily: "Bebas Neue, sans-serif" }}
            >
              {new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
            </div>
          </div>
          <div className="text-center">
            <div className="text-[10px] text-[#444] tracking-[0.2em]">PORTFOLIO</div>
            <div
              className={`text-2xl leading-none font-bold ${portfolio.pnl >= 0 ? "text-[#00ff88]" : "text-[#ff4466]"}`}
              style={{ fontFamily: "Bebas Neue, sans-serif" }}
            >
              ${fmt(portfolio.balance)}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <div
              className="w-2 h-2 rounded-full"
              style={{ background: statusColor, boxShadow: `0 0 8px ${statusColor}` }}
            />
            <span
              className="text-[11px] tracking-[0.2em] font-bold"
              style={{ color: statusColor }}
            >
              {agentStatus}
            </span>
          </div>
        </div>
      </div>

      {/* API Error Banner */}
      {apiError && (
        <div className="mx-5 mt-3 p-3 bg-[#ff4466]/10 border border-[#ff4466]/30 rounded text-[11px] text-[#ff4466] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>API Error: {apiError}</span>
        </div>
      )}

      <div className="p-5 grid grid-cols-1 lg:grid-cols-[1fr_380px] gap-4 max-h-[calc(100vh-70px)] overflow-y-auto">
        <div className="flex flex-col gap-4">
          {/* Stats Row */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: "STARTING CAPITAL", value: `$${fmt(portfolio.startBalance)}`, color: "#888" },
              {
                label: "CURRENT VALUE",
                value: `$${fmt(portfolio.balance)}`,
                color: portfolio.pnl >= 0 ? "#00ff88" : "#ff4466",
              },
              {
                label: "TOTAL P&L",
                value: pct(portfolio.pnlPct),
                color: portfolio.pnl >= 0 ? "#00ff88" : "#ff4466",
                sub: `$${portfolio.pnl >= 0 ? "+" : ""}${fmt(portfolio.pnl)}`,
              },
              {
                label: "WIN RATE",
                value: `${winRate}%`,
                color: "#ffd700",
                sub: `${portfolio.wins}W / ${portfolio.trades - portfolio.wins}L`,
              },
            ].map((s, i) => (
              <div
                key={i}
                className="bg-white/[0.02] border border-white/[0.06] rounded p-4 text-center"
              >
                <div className="text-[9px] text-[#444] tracking-[0.2em] mb-1.5">{s.label}</div>
                <div
                  className="text-2xl font-bold leading-none"
                  style={{ color: s.color, fontFamily: "Bebas Neue, sans-serif" }}
                >
                  {s.value}
                </div>
                {s.sub && <div className="text-[10px] text-[#555] mt-1">{s.sub}</div>}
              </div>
            ))}
          </div>

          {/* Market Intelligence (Claude-powered) */}
          <div
            className={`bg-white/[0.02] border rounded p-4 ${isAnalyzing ? "border-yellow-500/30" : "border-white/[0.06]"}`}
          >
            <div className="flex items-center gap-2 mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <Brain className="w-3 h-3" />
              APEX MARKET INTELLIGENCE
              <span className="ml-auto text-[9px] text-[#00d4ff]/60 tracking-wider">POWERED BY CLAUDE</span>
            </div>
            <div className="flex gap-3 items-start">
              <div
                className={`w-10 h-10 shrink-0 rounded-full border border-[#00d4ff]/30 flex items-center justify-center text-lg bg-[#00d4ff]/5 ${isAnalyzing ? "animate-pulse" : ""}`}
              >
                🧠
              </div>
              <div className="flex-1">
                {isAnalyzing ? (
                  <div className="text-yellow-400 text-xs animate-pulse">
                    Claude is analyzing live Hyperliquid data...
                  </div>
                ) : analysis ? (
                  <p className="text-xs leading-relaxed text-[#ccc]">{analysis}</p>
                ) : (
                  <span className="text-[#333] text-xs">
                    Waiting for market data...
                  </span>
                )}
              </div>
              <button
                onClick={runAnalysis}
                disabled={isAnalyzing || marketData.length === 0}
                className="shrink-0 px-3 py-1.5 border border-[#00d4ff] text-[#00d4ff] rounded text-[10px] tracking-wider hover:bg-[#00d4ff]/10 transition-colors disabled:opacity-50"
              >
                {isAnalyzing ? "..." : "REFRESH"}
              </button>
            </div>
          </div>

          {/* Live Markets */}
          <div className="bg-white/[0.02] border border-white/[0.06] rounded p-4">
            <div className="flex items-center justify-between mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <div className="flex items-center gap-2">
                <Activity className="w-3 h-3" />
                LIVE MARKETS — HYPERLIQUID
              </div>
              <span className="text-[10px]">
                {lastUpdate ? `↻ ${lastUpdate.toLocaleTimeString()}` : "loading..."}
              </span>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              {marketData.length === 0 ? (
                <div className="col-span-full text-center text-[#333] py-10 text-xs animate-pulse">
                  Connecting to Hyperliquid...
                </div>
              ) : (
                marketData.map((asset) => {
                  const hist = (priceHistory[asset.symbol] || []).slice(-12);
                  const max = Math.max(...hist, 1);
                  const min = Math.min(...hist);
                  const range = max - min || 1;
                  const isSelected = decision?.asset === asset.symbol;

                  return (
                    <div
                      key={asset.symbol}
                      className={`p-3 rounded border transition-all duration-300 ${isSelected ? "bg-[#00d4ff]/10 border-[#00d4ff]/30" : "bg-white/[0.02] border-white/[0.04] hover:border-white/10"}`}
                    >
                      <div className="flex justify-between items-start mb-1">
                        <div>
                          <div
                            className="text-base text-white font-bold tracking-wider"
                            style={{ fontFamily: "Bebas Neue, sans-serif" }}
                          >
                            {asset.symbol}
                          </div>
                          <div className="text-[9px] tracking-wider text-[#00d4ff]">CRYPTO</div>
                        </div>
                        <div className="text-right">
                          <div className="text-sm font-bold text-white">
                            {asset.price > 1000
                              ? `$${(asset.price / 1000).toFixed(1)}k`
                              : `$${fmt(asset.price)}`}
                          </div>
                          <div
                            className="text-[11px]"
                            style={{ color: colorFor(asset.change24h) }}
                          >
                            {shortPct(asset.change24h)}
                          </div>
                        </div>
                      </div>

                      {/* Real volume */}
                      {asset.volume24h > 0 && (
                        <div className="text-[9px] text-[#444] mb-1">
                          Vol: ${(asset.volume24h / 1e6).toFixed(0)}M
                          {asset.funding !== 0 && (
                            <span
                              className="ml-2"
                              style={{ color: asset.funding > 0 ? "#ff4466" : "#00ff88" }}
                            >
                              f:{(asset.funding * 100).toFixed(3)}%
                            </span>
                          )}
                        </div>
                      )}

                      {hist.length > 1 && (
                        <div className="flex items-end gap-0.5 h-8">
                          {hist.map((v, i) => (
                            <div
                              key={i}
                              className="flex-1 rounded-sm transition-all duration-300"
                              style={{
                                height: `${Math.max(10, ((v - min) / range) * 100)}%`,
                                background:
                                  v >= hist[0]
                                    ? "rgba(0,255,136,0.6)"
                                    : "rgba(255,68,102,0.6)",
                              }}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Execution Log */}
          <div className="bg-white/[0.02] border border-white/[0.06] rounded p-4">
            <div className="flex items-center justify-between mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <div className="flex items-center gap-2">
                <BarChart3 className="w-3 h-3" />
                EXECUTION LOG
              </div>
              <span className="text-[10px]">{tradingLog.length} TRADES</span>
            </div>
            <div className="max-h-[220px] overflow-y-auto space-y-1">
              {tradingLog.length === 0 ? (
                <div className="text-center text-[#333] py-5 text-xs">
                  No trades executed yet
                </div>
              ) : (
                tradingLog.map((t) => (
                  <div
                    key={t.id}
                    className="py-2 border-b border-white/[0.03] text-[11px]"
                  >
                    <div className="flex justify-between items-center mb-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wider ${
                            t.action === "BUY"
                              ? "bg-[#00ff88]/15 text-[#00ff88] border border-[#00ff88]/30"
                              : "bg-[#ff4466]/15 text-[#ff4466] border border-[#ff4466]/30"
                          }`}
                        >
                          {t.action}
                        </span>
                        <span
                          className="text-sm font-bold tracking-wider text-white"
                          style={{ fontFamily: "Bebas Neue, sans-serif" }}
                        >
                          {t.asset}
                        </span>
                        <span className="text-[#444]">@${fmt(t.price)}</span>
                        <span className="text-[#555] text-[9px]">{t.signal}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="text-[#555] text-[9px]">
                          {t.size}% | {t.confidence}% conf
                        </span>
                        <span
                          className={`font-bold ${t.pnl >= 0 ? "text-[#00ff88]" : "text-[#ff4466]"}`}
                        >
                          {t.pnl >= 0 ? "+" : ""}${fmt(t.pnl)}
                        </span>
                        <span className="text-[#333] text-[9px]">{t.time}</span>
                      </div>
                    </div>
                    {/* Show Claude's rationale in log */}
                    <div className="text-[9px] text-[#444] pl-1 line-clamp-1">{t.rationale}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>

        {/* Right column */}
        <div className="flex flex-col gap-4">
          {/* Trade Decision Engine */}
          <div
            className={`bg-white/[0.02] border rounded p-4 ${isThinking ? "border-yellow-500/40" : decision ? "border-[#00d4ff]/20" : "border-white/[0.06]"}`}
            style={isThinking ? { animation: "thinking 0.8s ease-in-out infinite" } : {}}
          >
            <div className="flex items-center gap-2 mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <Zap className="w-3 h-3" />
              TRADE DECISION ENGINE
              <span className="ml-auto text-[9px] text-[#00d4ff]/60 tracking-wider">CLAUDE AI</span>
            </div>

            {isThinking ? (
              <div className="text-center py-8">
                <div className="text-3xl mb-3 animate-pulse">⚡</div>
                <div className="text-yellow-400 text-xs tracking-[0.2em] animate-pulse">
                  CLAUDE IS THINKING...
                </div>
                <div className="text-[#444] text-[10px] mt-2">
                  Analyzing live prices · Funding rates · Volume · OI
                </div>
              </div>
            ) : decision ? (
              <div>
                <div className="flex justify-between items-center mb-4">
                  <div
                    className={`px-4 py-1.5 rounded text-xl font-bold tracking-[0.2em] ${
                      decision.action === "BUY"
                        ? "bg-[#00ff88]/15 text-[#00ff88] border border-[#00ff88]/40"
                        : decision.action === "SELL"
                        ? "bg-[#ff4466]/15 text-[#ff4466] border border-[#ff4466]/40"
                        : "bg-[#888]/15 text-[#888] border border-[#888]/20"
                    }`}
                    style={{ fontFamily: "Bebas Neue, sans-serif" }}
                  >
                    {decision.action}
                  </div>
                  <div className="text-right">
                    <div
                      className="text-2xl text-white font-bold tracking-wider"
                      style={{ fontFamily: "Bebas Neue, sans-serif" }}
                    >
                      {decision.asset}
                    </div>
                    <div className="text-[10px] text-[#00d4ff] tracking-wider">
                      {decision.signal}
                    </div>
                  </div>
                </div>

                <div className="mb-3">
                  <div className="flex justify-between text-[10px] text-[#555] mb-1">
                    <span>CONFIDENCE</span>
                    <span style={{ color: decision.confidence > 70 ? "#00ff88" : "#ffd700" }}>
                      {decision.confidence}%
                    </span>
                  </div>
                  <div className="h-1 bg-white/5 rounded-full overflow-hidden">
                    <div
                      className="h-full rounded-full transition-all duration-500"
                      style={{
                        width: `${decision.confidence}%`,
                        background: decision.confidence > 70 ? "#00ff88" : "#ffd700",
                        boxShadow: `0 0 8px ${decision.confidence > 70 ? "#00ff88" : "#ffd700"}`,
                      }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 mb-3">
                  {[
                    { label: "POSITION SIZE", value: `${decision.size_pct}%` },
                    {
                      label: "RISK LEVEL",
                      value: decision.risk,
                      color: { LOW: "#00ff88", MEDIUM: "#ffd700", HIGH: "#ff4466" }[decision.risk],
                    },
                    {
                      label: "TARGET",
                      value: decision.target_price ? `$${fmt(decision.target_price)}` : "—",
                      color: "#00ff88",
                    },
                    {
                      label: "STOP LOSS",
                      value: decision.stop_loss ? `$${fmt(decision.stop_loss)}` : "—",
                      color: "#ff4466",
                    },
                  ].map((s, i) => (
                    <div key={i} className="p-2 bg-white/[0.02] rounded">
                      <div className="text-[9px] text-[#444] tracking-wider mb-1">{s.label}</div>
                      <div
                        className="text-sm font-bold tracking-wider"
                        style={{ color: s.color || "#fff", fontFamily: "Bebas Neue, sans-serif" }}
                      >
                        {s.value}
                      </div>
                    </div>
                  ))}
                </div>

                <div className="p-2.5 bg-[#00d4ff]/5 border-l-2 border-[#00d4ff]/30 rounded-r mb-3">
                  <div className="text-[10px] text-[#555] tracking-wider mb-1">
                    CLAUDE&apos;S RATIONALE
                  </div>
                  <div className="text-[11px] text-[#aaa] leading-relaxed">{decision.rationale}</div>
                </div>

                <div className="flex justify-between items-center">
                  <span className="text-[10px] px-2 py-1 rounded bg-white/[0.04] text-[#555] tracking-wider">
                    REGIME: {decision.market_regime}
                  </span>
                </div>
              </div>
            ) : (
              <div className="text-center py-8 text-[#333] text-xs">
                No decision yet — run a cycle
              </div>
            )}
          </div>

          {/* Agent Controls */}
          <div className="bg-white/[0.02] border border-white/[0.06] rounded p-4">
            <div className="flex items-center gap-2 mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <Target className="w-3 h-3" />
              AGENT CONTROLS
            </div>
            <div className="flex flex-col gap-2.5">
              <button
                onClick={runTradingCycle}
                disabled={isThinking || marketData.length === 0}
                className="w-full py-3 border border-[#00d4ff] text-[#00d4ff] rounded text-xs tracking-[0.2em] hover:bg-[#00d4ff]/10 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
              >
                {isThinking ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                {isThinking ? "CLAUDE THINKING..." : "RUN TRADING CYCLE"}
              </button>
              <button
                onClick={runAnalysis}
                disabled={isAnalyzing || marketData.length === 0}
                className="w-full py-2.5 border border-yellow-500/50 text-yellow-400 rounded text-xs tracking-[0.15em] hover:bg-yellow-500/10 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
              >
                <Brain className="w-4 h-4" />
                ANALYZE MARKETS
              </button>
              <button
                onClick={refreshPrices}
                className="w-full py-2.5 border border-[#555] text-[#555] rounded text-xs tracking-[0.15em] hover:border-[#777] hover:text-[#777] transition-all flex items-center justify-center gap-2"
              >
                <RefreshCw className="w-4 h-4" />
                REFRESH PRICES
              </button>
            </div>
            {/* Auto-scheduler toggle */}
            <div className="mt-3 p-2.5 bg-[#00d4ff]/5 border border-[#00d4ff]/10 rounded">
              <div className="flex items-center justify-between mb-1.5">
                <div className="text-[9px] text-[#00d4ff] tracking-[0.15em] flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  AUTO SCHEDULE
                </div>
                <button
                  onClick={() => setAutoMode((v) => !v)}
                  className={`px-2 py-0.5 rounded text-[9px] font-bold tracking-wider border transition-colors ${
                    autoMode
                      ? "bg-[#00ff88]/20 border-[#00ff88]/40 text-[#00ff88]"
                      : "bg-white/5 border-white/10 text-[#555]"
                  }`}
                >
                  {autoMode ? "ON" : "OFF"}
                </button>
              </div>
              <div className="text-[9px] text-[#444]">
                Next: <span className="text-[#00d4ff]">{nextScheduled || "calculating..."}</span>
              </div>
              <div className="text-[9px] text-[#333] mt-1">3 cycles/day · ~$2–3/month</div>
            </div>

            <div className="mt-2 p-2.5 bg-[#ff4466]/5 border border-[#ff4466]/10 rounded">
              <div className="text-[9px] text-[#ff4466] tracking-[0.15em] mb-1 flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" />
                DEMO MODE
              </div>
              <div className="text-[10px] text-[#555] leading-relaxed">
                Live Hyperliquid prices. Claude AI decisions. Paper trading only — no real funds at risk.
              </div>
            </div>
          </div>

          {/* Open Positions */}
          <div className="bg-white/[0.02] border border-white/[0.06] rounded p-4">
            <div className="flex items-center justify-between mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <div className="flex items-center gap-2">
                <Wallet className="w-3 h-3" />
                OPEN POSITIONS
              </div>
              <span className="text-[10px]">{portfolio.positions.length} ACTIVE</span>
            </div>
            {portfolio.positions.length === 0 ? (
              <div className="text-center text-[#333] py-4 text-xs">No open positions</div>
            ) : (
              <div className="space-y-2">
                {portfolio.positions.map((p, i) => (
                  <div
                    key={i}
                    className="flex justify-between items-center py-2 border-b border-white/[0.03] text-xs"
                  >
                    <div>
                      <span
                        className="text-sm font-bold tracking-wider text-white"
                        style={{ fontFamily: "Bebas Neue, sans-serif" }}
                      >
                        {p.symbol}
                      </span>
                      <span className="text-[#00d4ff] ml-2 text-[10px]">{p.side}</span>
                    </div>
                    <div className="text-right">
                      <div
                        className={`font-bold ${p.pnl >= 0 ? "text-[#00ff88]" : "text-[#ff4466]"}`}
                      >
                        {p.pnl >= 0 ? "+" : ""}${fmt(p.pnl)}
                      </div>
                      <div className="text-[#444] text-[9px]">
                        {(p.size * 100).toFixed(1)}% alloc
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Weekly Schedule */}
          <div className="bg-white/[0.02] border border-white/[0.06] rounded p-4">
            <div className="flex items-center gap-2 mb-3 text-[11px] tracking-[0.2em] text-[#555] border-b border-white/[0.04] pb-2">
              <Clock className="w-3 h-3" />
              TODAY&apos;S SCHEDULE
            </div>
            <div className="space-y-1.5">
              {(WEEKLY_SCHEDULE[new Date().getDay()] || []).map((slot, i) => {
                const ampm = slot.hour >= 12 ? "PM" : "AM";
                const h = slot.hour > 12 ? slot.hour - 12 : slot.hour;
                const timeStr = `${h}:${String(slot.minute).padStart(2, "0")} ${ampm}`;
                return (
                  <div key={i} className="flex items-center justify-between text-[10px]">
                    <span className="text-[#555]">{timeStr} EST</span>
                    <span className="text-[#444] flex-1 mx-2 truncate">{slot.label}</span>
                    <span className={`font-bold px-1.5 py-0.5 rounded text-[9px] ${
                      slot.bias === "BUY"
                        ? "text-[#00ff88] bg-[#00ff88]/10"
                        : "text-[#ff4466] bg-[#ff4466]/10"
                    }`}>{slot.bias}</span>
                  </div>
                );
              })}
            </div>
            <div className="mt-3 p-2 bg-[#00ff88]/5 rounded">
              <div className="text-[9px] text-[#444] tracking-[0.15em] mb-1">TOTAL ROI</div>
              <div
                className={`text-2xl font-bold tracking-wider ${portfolio.pnl >= 0 ? "text-[#00ff88]" : "text-[#ff4466]"}`}
                style={{ fontFamily: "Bebas Neue, sans-serif" }}
              >
                {pct(portfolio.pnlPct)}
              </div>
            </div>
          </div>
        </div>
      </div>

      <style jsx global>{`
        @keyframes slideIn {
          from { transform: translateX(-10px); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
        @keyframes thinking {
          0%, 100% { box-shadow: 0 0 8px #ffd700; }
          50% { box-shadow: 0 0 24px #ffd700, 0 0 48px rgba(255,215,0,0.3); }
        }
      `}</style>
    </div>
  );
}