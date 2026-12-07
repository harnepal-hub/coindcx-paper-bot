const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, 'data', 'trades.json');
const PAIRS = ['B-BTC_USDT', 'B-ETH_USDT', 'B-SOL_USDT', 'B-XRP_USDT', 'B-DOGE_USDT'];

const CONFIG = {
  leverage: 3,
  riskPerTradePct: 0.012, // 1.2% risk per trade (~₹1,200 on ₹1L)
  makerFeeRate: 0.0002 * 1.18, // 0.02% + 18% GST
  maxOpenPositions: 2,
  maxDailyLosses: 2,
  maxEquityPoints: 500
};

function fmtPrice(p) {
  if (p >= 1000) return p.toFixed(1);
  if (p >= 10) return p.toFixed(2);
  if (p >= 1) return p.toFixed(4);
  return p.toFixed(5);
}

async function fetchCandles(pair, interval, limit = 220) {
  const url = `https://public.coindcx.com/market_data/candles/?pair=${pair}&interval=${interval}&limit=${limit}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${pair}`);
  const data = await res.json();
  // CoinDCX returns newest first; reverse to oldest -> newest
  return data.reverse().map(c => ({
    time: c.time,
    open: parseFloat(c.open),
    high: parseFloat(c.high),
    low: parseFloat(c.low),
    close: parseFloat(c.close),
    volume: parseFloat(c.volume)
  }));
}

function calcEMA(values, period) {
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function calcRSI(closes, period = 14) {
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  const rs = losses === 0 ? 100 : gains / losses;
  return 100 - 100 / (1 + rs);
}

function calcBB(closes, period = 20, mult = 2) {
  const slice = closes.slice(-period);
  const mean = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / period;
  const std = Math.sqrt(variance);
  return { upper: mean + mult * std, middle: mean, lower: mean - mult * std };
}

function calcATR(candles, period = 14) {
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  const recent = trs.slice(-period);
  const atr = recent.reduce((a, b) => a + b, 0) / period;
  const avgAtr = trs.slice(-period - 20, -period).reduce((a, b) => a + b, 0) / 20 || atr;
  return { atr, avgAtr };
}

function calcADX(candles, period = 14) {
  let plusDM = 0, minusDM = 0, trSum = 0;
  for (let i = candles.length - period; i < candles.length; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDM += up > down && up > 0 ? up : 0;
    minusDM += down > up && down > 0 ? down : 0;
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    trSum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  if (trSum === 0) return 0;
  const plusDI = (plusDM / trSum) * 100;
  const minusDI = (minusDM / trSum) * 100;
  const sum = plusDI + minusDI;
  return sum === 0 ? 0 : (Math.abs(plusDI - minusDI) / sum) * 100;
}

function calcVWAP(candles) {
  const recent = candles.slice(-48); // Last 4 hours on 5m
  let pv = 0, v = 0;
  for (const c of recent) {
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * c.volume;
    v += c.volume;
  }
  return v === 0 ? recent[recent.length - 1].close : pv / v;
}

async function run() {
  const state = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (!Array.isArray(state.equityHistory)) {
    state.equityHistory = [{ time: state.lastRun || new Date().toISOString(), equity: Number(state.capital.toFixed(2)) }];
  }

  const today = new Date().toISOString().slice(0, 10);
  if (state.dailyLosses.date !== today) state.dailyLosses = { date: today, count: 0 };

  for (const pair of PAIRS) {
    try {
      const [c15, c5] = await Promise.all([
        fetchCandles(pair, '15m', 220),
        fetchCandles(pair, '5m', 60)
      ]);

      const latest5 = c5[c5.length - 1];
      const closes15 = c15.map(c => c.close);
      const closes5 = c5.map(c => c.close);

      const adx = calcADX(c15);
      const { atr, avgAtr } = calcATR(c15);
      const ema200 = calcEMA(closes15, 200);
      const vwap = calcVWAP(c5);
      const rsi = calcRSI(closes5);
      const bb = calcBB(closes5);

      let regime = 'DEAD';
      if (atr > avgAtr * 2) regime = 'HIGH_VOL';
      else if (adx > 25) regime = 'TRENDING';
      else if (adx < 20) regime = 'RANGING';

      let signalStatus = 'Waiting for setup';
      if (regime === 'HIGH_VOL') {
        signalStatus = 'Paused: High volatility (ATR spike)';
      } else if (regime === 'DEAD') {
        signalStatus = 'Standby: ADX 20–25 (transitional)';
      } else if (regime === 'TRENDING') {
        if (latest5.close > ema200) {
          signalStatus = rsi <= 40
            ? `Bullish Trend: RSI ${rsi.toFixed(1)} (need > 40)`
            : `Bullish Trend: Waiting for dip to VWAP (${fmtPrice(vwap)})`;
        } else {
          signalStatus = rsi >= 60
            ? `Bearish Trend: RSI ${rsi.toFixed(1)} (need < 60)`
            : `Bearish Trend: Waiting for rally to VWAP (${fmtPrice(vwap)})`;
        }
      } else if (regime === 'RANGING') {
        if (rsi < 32) {
          signalStatus = `RSI Ready (${rsi.toFixed(1)}) — need price ≤ BB Low (${fmtPrice(bb.lower)})`;
        } else if (rsi > 68) {
          signalStatus = `RSI Ready (${rsi.toFixed(1)}) — need price ≥ BB High (${fmtPrice(bb.upper)})`;
        } else {
          signalStatus = `Ranging: Need RSI < 32 or > 68 (BB: ${fmtPrice(bb.lower)} – ${fmtPrice(bb.upper)})`;
        }
      }

      // 1. Check Open Position Exit (SL / TP) & Live Floating PnL
      const openIdx = state.openPositions.findIndex(p => p.pair === pair);
      if (openIdx !== -1) {
        const pos = state.openPositions[openIdx];
        let exitPrice = null, reason = null;

        if (pos.side === 'LONG') {
          if (latest5.low <= pos.sl) { exitPrice = pos.sl; reason = 'SL'; }
          else if (latest5.high >= pos.tp) { exitPrice = pos.tp; reason = 'TP'; }
        } else {
          if (latest5.high >= pos.sl) { exitPrice = pos.sl; reason = 'SL'; }
          else if (latest5.low <= pos.tp) { exitPrice = pos.tp; reason = 'TP'; }
        }

        if (exitPrice) {
          const pctMove = pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) / pos.entryPrice
            : (pos.entryPrice - exitPrice) / pos.entryPrice;

          const grossPnl = pos.notionalInr * pctMove;
          const fees = pos.notionalInr * CONFIG.makerFeeRate * 2;
          const netPnl = grossPnl - fees;

          state.capital += netPnl;
          state.totalFees += fees;
          if (state.capital > state.peakCapital) state.peakCapital = state.capital;
          const dd = ((state.peakCapital - state.capital) / state.peakCapital) * 100;
          if (dd > state.maxDrawdownPct) state.maxDrawdownPct = Number(dd.toFixed(2));
          if (netPnl < 0) state.dailyLosses.count += 1;

          state.closedTrades.unshift({
            ...pos,
            exitPrice,
            exitTime: new Date().toISOString(),
            reason,
            fees: Number(fees.toFixed(2)),
            netPnl: Number(netPnl.toFixed(2))
          });
          state.openPositions.splice(openIdx, 1);
          signalStatus = `Closed ${pos.side} (${reason})`;
        } else {
          const livePct = pos.side === 'LONG'
            ? (latest5.close - pos.entryPrice) / pos.entryPrice
            : (pos.entryPrice - latest5.close) / pos.entryPrice;
          pos.currentPrice = latest5.close;
          pos.floatingPnl = Number((pos.notionalInr * livePct).toFixed(2));
          signalStatus = `Active ${pos.side} position`;
        }

        state.regimes[pair] = {
          price: latest5.close,
          regime,
          adx: Number(adx.toFixed(1)),
          rsi: Number(rsi.toFixed(1)),
          signalStatus,
          updatedAt: new Date().toISOString()
        };
        continue;
      }

      // 2. Check New Entry Signals
      const canTrade = state.openPositions.length < CONFIG.maxOpenPositions && state.dailyLosses.count < CONFIG.maxDailyLosses;
      let side = null, strategy = null, slPct = 0.004, rr = 2.0;

      if (canTrade) {
        if (regime === 'TRENDING') {
          if (latest5.close > ema200 && latest5.low <= vwap && latest5.close > vwap && rsi > 40) {
            side = 'LONG'; strategy = 'VWAP + 200 EMA';
          } else if (latest5.close < ema200 && latest5.high >= vwap && latest5.close < vwap && rsi < 60) {
            side = 'SHORT'; strategy = 'VWAP + 200 EMA';
          }
        } else if (regime === 'RANGING') {
          rr = 1.2;
          if (latest5.close <= bb.lower && rsi < 32) {
            side = 'LONG'; strategy = 'BB + RSI Mean Reversion';
          } else if (latest5.close >= bb.upper && rsi > 68) {
            side = 'SHORT'; strategy = 'BB + RSI Mean Reversion';
          }
        }
      } else if (state.dailyLosses.count >= CONFIG.maxDailyLosses) {
        signalStatus = 'Daily loss limit reached (paused)';
      } else {
        signalStatus = 'Max open positions (2/2) reached';
      }

      if (side) {
        const entryPrice = latest5.close;
        const sl = side === 'LONG' ? entryPrice * (1 - slPct) : entryPrice * (1 + slPct);
        const tp = side === 'LONG' ? entryPrice * (1 + slPct * rr) : entryPrice * (1 - slPct * rr);
        const notionalInr = Math.min(state.capital * CONFIG.leverage, (state.capital * CONFIG.riskPerTradePct) / slPct);

        state.openPositions.push({
          id: `${pair}-${Date.now()}`,
          pair,
          side,
          strategy,
          regime,
          entryPrice,
          currentPrice: entryPrice,
          floatingPnl: 0,
          sl: Number(sl.toFixed(6)),
          tp: Number(tp.toFixed(6)),
          notionalInr: Number(notionalInr.toFixed(2)),
          entryTime: new Date().toISOString()
        });
        signalStatus = `Opened ${side} (${strategy})`;
      }

      state.regimes[pair] = {
        price: latest5.close,
        regime,
        adx: Number(adx.toFixed(1)),
        rsi: Number(rsi.toFixed(1)),
        signalStatus,
        updatedAt: new Date().toISOString()
      };
    } catch (err) {
      console.error(`Error processing ${pair}:`, err.message);
    }
  }

  const totalFloatingPnl = state.openPositions.reduce((sum, p) => sum + (p.floatingPnl || 0), 0);
  state.floatingPnl = Number(totalFloatingPnl.toFixed(2));
  state.lastRun = new Date().toISOString();

  state.equityHistory.push({
    time: state.lastRun,
    equity: Number((state.capital + totalFloatingPnl).toFixed(2))
  });
  if (state.equityHistory.length > CONFIG.maxEquityPoints) {
    state.equityHistory = state.equityHistory.slice(-CONFIG.maxEquityPoints);
  }

  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

run();
