import { createClient } from "@supabase/supabase-js";

export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

export async function saveTrade(trade: {
  action: string;
  asset: string;
  price: number;
  size: number;
  confidence: number;
  signal: string;
  pnl: number;
  rationale: string;
}) {
  const { error } = await supabase.from("trades").insert([{ ...trade, time: new Date().toISOString() }]);
  if (error) console.error("Save trade error:", error.message);
}

export async function savePortfolioSnapshot(portfolio: {
  balance: number;
  pnl: number;
  pnl_pct: number;
  trades: number;
  wins: number;
}) {
  const { error } = await supabase.from("portfolio_snapshots").insert([{ ...portfolio, time: new Date().toISOString() }]);
  if (error) console.error("Save snapshot error:", error.message);
}

export async function loadTrades() {
  const { data, error } = await supabase
    .from("trades")
    .select("*")
    .order("time", { ascending: false })
    .limit(50);
  if (error) console.error("Load trades error:", error.message);
  return data || [];
}

export async function loadLatestSnapshot() {
  const { data, error } = await supabase
    .from("portfolio_snapshots")
    .select("*")
    .order("time", { ascending: false })
    .limit(1)
    .single();
  if (error) return null;
  return data;
}
