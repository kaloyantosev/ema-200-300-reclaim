(() => {
  const DATA_BRANCH = "https://raw.githubusercontent.com/kaloyantosev/ema-200-300-reclaim/data";
  const CACHE_KEY = "ha_ema_tmeo_v7";
  const LEGACY_CACHE_KEYS = ["ha_ema_tmeo_v6"];
  const STARS_KEY = "ha_ema_tmeo_stars_v1";
  const PAGE_SIZE = 20;
  const MAX_ACTIVE_CHARTS = 24;
  const MAX_CHART_CONCURRENCY = 4;

  const TF_META = {
    "4h": { label: "4H", longLabel: "4 Hour", tvInt: "240" },
    "1d": { label: "Daily", longLabel: "Daily", tvInt: "D" },
  };
  const GROUP_LABEL = {
    all: "All EMAs",
    both: "EMA 65 & 300",
    ema65: "EMA 65 Only",
  };
  const DEFAULT_RVOL_4H = 1.7;
  const DEFAULT_RVOL_MIN = { small: 0.75, mid: 1.0, large: 1.0 };
  const TIER_LABEL = { small: "Small Cap", mid: "Mid Cap", large: "Large Cap" };

  function isCommonStock(name) {
    const s = String(name || "").trim();
    if (!s) return true;
    if (/\d+(?:\.\d+)?%/.test(s)) return false;
    if (/\b(Notes?|Due\s+\d{4}|Debentures?|Bonds?|Subordinated|Fixed[\s-]Rate|Fixed-to-Floating|Floating[\s-]Rate|Variable[\s-]Rate|Reset[\s-]Rate)\b/i.test(s)) return false;
    if (/\b(Senior|Junior|Global|Medium-Term)\s+Not/i.test(s)) return false;
    if (/\b(Preferr\w*|Convertibl\w*|Cumulativ\w*|Non-Cumulativ\w*|Perpetual|Series\s+[A-Z0-9]\b|Corporate\s+Units?|Tangible\s+Equity\s+Unit\w*|Mandatory\s+Convert\w*)\b/i.test(s)) return false;
    if (/\bDepositar\w*\s+Sha/i.test(s) && !/\bAmerican\s+Depositar/i.test(s)) return false;
    if (/\bDepositor\w*\s+Sha/i.test(s) && !/\bAmerican\s+Depositor/i.test(s)) return false;
    if (/\b(ETF|ETN|Warrants?|Rights?|Closed-End|Fund|STRATS)\b/i.test(s)) return false;
    if (/\b(Term|Income|Dividend|Equity|Small-Cap|Micro-Cap|Resources|Technology|Allocation|Royalty|Opportunit(?:y|ies)|Sciences)\s+Trust\b/i.test(s)) return false;
    return true;
  }

  const getCapTier = (mc) => {
    const m = Number(mc) || 0;
    if (m >= 10000) return "large";
    if (m >= 2000) return "mid";
    return "small";
  };

  function getMinRvol4h() {
    return state.backtest?.rvolMin4h ?? DEFAULT_RVOL_4H;
  }

  function getMinRvol(mc, tf = "4h") {
    if (tf === "4h") return getMinRvol4h();
    return (state.backtest?.rvolMinByTier || DEFAULT_RVOL_MIN)[getCapTier(mc)] ?? 1.0;
  }

  /** Return all targets T1..T12 with proved backtested edge (hit% > breakeven 100/(R+1)) for this stock's tier/tf/group/dir. */
  function getProvedTargets(tf, group, dir, mc) {
    const fk = `${tf}_${group}`;
    const dirKey = dir === "D" ? "short" : "long";
    const tier = getCapTier(mc);
    const targets = state.backtest?.filters?.[fk]?.[dirKey]?.[tier]?.targets;
    if (!Array.isArray(targets)) return [];
    return targets.filter((t) => t && t.pct > 100 / (t.r + 1));
  }

  // Compact positional row unpacker (supports both v6 14-col and v7 17-col with vol/avgVol/rvol):
  // [0:t, 1:n, 2:mc, 3:sec, 4:dir, 5:at, 6:lastClose, 7:tmeo, 8:tmeoNow, 9:p, 10:chg, 11:e65, 12:e300, 13:stillValid, 14:vol, 15:avgVol, 16:rvol]
  const unpack = (r) => ({
    t: r[0],
    n: r[1],
    mc: r[2],
    sec: r[3],
    dir: r[4],
    at: r[5],
    lastClose: !!r[6],
    tmeo: r[7],
    tmeoNow: r[8],
    p: r[9],
    chg: r[10],
    e65: r[11],
    e300: r[12],
    stillValid: !!r[13],
    vol: r.length > 14 ? r[14] : null,
    avgVol: r.length > 15 ? r[15] : null,
    rvol: r.length > 16 ? r[16] : null,
    limitEntry: r.length > 17 ? r[17] : null,
    sl: r.length > 18 ? r[18] : null,
  });

  const state = {
    data: null,
    backtest: null,
    storageOnline: false,
    view: "screener", // "screener" | "stars"
    // Pending filter selections (applied on OK click)
    draft: {
      tf: "4h",       // 4H only in screener (Daily remains in /backtest)
      group: "all",   // "all" | "both" | "ema65"
      dir: "all",     // "all" | "U" | "D"
      window: "week", // "week" | "last"
      q: "",
    },
    applied: null,    // copy of draft once user clicks OK
    matchedRows: [],
    excludedLowVol: 0,
    renderedCount: 0,
    stars: [],
    starSort: "rvol", // "rvol" | "added"
    scanAbort: null,
  };

  // Chart data cache & active LightweightCharts instances
  const chartDataCache = new Map();
  const chartInFlight = new Map();
  const activeCharts = new Map(); // cardId -> { chart, series, data, tf, el, mountEl }
  let chartObserver = null;
  let fetchQueueRunning = 0;
  const fetchQueue = [];

  // Formatters
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  const fmtMcap = (m) =>
    m == null
      ? "—"
      : m >= 1000
      ? `$${(m / 1000).toFixed(m >= 10000 ? 0 : 1)}B`
      : `$${Math.round(m)}M`;
  const fmtVol = (v) => {
    if (v == null || !Number.isFinite(v)) return "—";
    if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
    return String(Math.round(v));
  };
  const fmtRvol = (rv) => (rv == null || !Number.isFinite(rv) ? "—" : `${rv.toFixed(2)}x`);
  const fmtPrice = (p) => (p == null || !Number.isFinite(p) ? "—" : `$${p.toFixed(2)}`);
  const fmtChg = (c) => (c == null || !Number.isFinite(c) ? "—" : `${c > 0 ? "+" : ""}${c.toFixed(1)}%`);
  const fmtDur = (sec) => {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60),
      s = sec % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  };
  const hexA = (hex, a) =>
    `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${a})`;

  const fmtETAxis = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

  function isDarkTheme() {
    const t = document.documentElement.getAttribute("data-theme");
    if (t === "dark") return true;
    if (t === "light") return false;
    return matchMedia("(prefers-color-scheme: dark)").matches;
  }

  // Theme toggle
  const root = document.documentElement;
  const savedTheme = localStorage.getItem("theme");
  if (savedTheme === "dark" || savedTheme === "light") root.setAttribute("data-theme", savedTheme);
  document.getElementById("themeBtn").addEventListener("click", () => {
    const next = isDarkTheme() ? "light" : "dark";
    root.setAttribute("data-theme", next);
    localStorage.setItem("theme", next);
    applyThemeToActiveCharts();
  });

  function chartColors() {
    return {
      bg: "#000000",
      text: "#9a9aa6",
      grid: "rgba(255,255,255,0.04)",
      sep: "rgba(255,255,255,0.12)",
      qDiv: "rgba(255,255,255,0.10)",
      zero: "rgba(255,255,255,0.42)",
      bound: "rgba(255,255,255,0.18)",
    };
  }

  function applyThemeToActiveCharts() {
    const c = chartColors();
    for (const entry of activeCharts.values()) {
      try {
        entry.chart.applyOptions({
          layout: {
            background: { type: "solid", color: c.bg },
            textColor: c.text,
            panes: { separatorColor: c.sep },
          },
          grid: {
            vertLines: { color: c.grid },
            horzLines: { color: c.grid },
          },
        });
      } catch {}
    }
  }

  // Stars persistence (localStorage + Vercel Blob /api/stars)
  function loadLocalStars() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STARS_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveLocalStars() {
    try {
      localStorage.setItem(STARS_KEY, JSON.stringify(state.stars));
    } catch {}
  }

  async function syncStarsToCloud() {
    saveLocalStars();
    try {
      const r = await fetch("/api/stars", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stars: state.stars }),
      });
      if (r.ok) {
        const j = await r.json();
        if (j.storage) setStorageStatus("Vercel Blob synced");
      }
    } catch {}
  }

  function isStarred(ticker) {
    return state.stars.some((s) => s.t === ticker);
  }

  function updateStarBadges() {
    const n = state.stars.length;
    document.getElementById("starCountBadge").textContent = String(n);
    document.getElementById("starsHeadingCount").textContent = String(n);
    document.querySelectorAll(".star-btn[data-ticker]").forEach((btn) => {
      const starred = isStarred(btn.dataset.ticker);
      btn.classList.toggle("starred", starred);
      btn.innerHTML = starred ? "&#9733;" : "&#9734;";
      btn.title = starred ? "Remove from Saved" : "Save stock (Star)";
    });
  }

  function toggleStar(row, tf, group) {
    const idx = state.stars.findIndex((s) => s.t === row.t);
    if (idx >= 0) {
      state.stars.splice(idx, 1);
    } else {
      state.stars.unshift({
        t: row.t,
        n: row.n,
        mc: row.mc,
        sec: row.sec,
        tf: "4h",
        group: group || row.group || "both",
        dir: row.dir || "U",
        at: row.at || "",
        p: row.p ?? null,
        chg: row.chg ?? null,
        tmeo: row.tmeo ?? null,
        vol: row.vol ?? null,
        avgVol: row.avgVol ?? null,
        rvol: row.rvol ?? null,
        starredAt: new Date().toISOString(),
      });
    }
    updateStarBadges();
    syncStarsToCloud();
    if (state.view === "stars") renderStarsView();
  }

  // Filtering (enforces Down = Both EMAs strictly under both + RVOL floor) & sorting by RVOL desc
  function getMatchingResult(filter) {
    if (!state.data?.boxes) return { rows: [], excludedLowVol: 0 };
    const groups = filter.group === "all" ? ["both", "ema65"] : [filter.group];
    const q = (filter.q || "").trim().toLowerCase();
    const out = [];
    const seen = new Set();
    let excludedLowVol = 0;

    for (const grp of groups) {
      const rawRows = state.data.boxes?.[grp]?.[filter.tf] || [];
      for (const raw of rawRows) {
        const r = Array.isArray(raw) ? unpack(raw) : { ...raw };
        // Deduplicate across Both + EMA 65 Only (Both has priority)
        if (seen.has(r.t)) continue;
        // Common stocks & equity ADRs only (exclude notes, preferreds, CEFs/funds)
        if (!isCommonStock(r.n)) continue;
        // Down filter: ONLY stocks under BOTH EMAs (never EMA 65 Only)
        if (grp === "ema65" && r.dir === "D") continue;
        if (r.dir === "D" && !r.stillValid) continue;
        if (filter.dir !== "all" && r.dir !== filter.dir) continue;
        if (filter.window === "last" && !r.lastClose) continue;
        if (q && !r.t.toLowerCase().includes(q) && !r.n.toLowerCase().includes(q)) continue;

        // Minimum Recent Vol / Avg Vol (20D): 4H >= 1.70x across all caps
        const minRvol = getMinRvol(r.mc, filter.tf);
        if (r.rvol == null || r.rvol < minRvol) {
          excludedLowVol++;
          continue;
        }
        seen.add(r.t);
        r._group = grp;
        out.push(r);
      }
    }

    // Primary sort: highest Recent Volume vs Average Volume (rvol) descending
    out.sort(
      (a, b) =>
        (b.rvol ?? -1) - (a.rvol ?? -1) ||
        (b.lastClose ? 1 : 0) - (a.lastClose ? 1 : 0) ||
        String(b.at).localeCompare(String(a.at)) ||
        (b.mc ?? 0) - (a.mc ?? 0)
    );
    return { rows: out, excludedLowVol };
  }

  function getMatchingRows(filter) {
    return getMatchingResult(filter).rows;
  }

  function filtersEqual(a, b) {
    if (!a || !b) return false;
    return a.tf === b.tf && a.group === b.group && a.dir === b.dir && a.window === b.window && a.q === b.q;
  }

  function syncFilterUI() {
    const d = state.draft;
    // Guard invariant: Down is strictly EMA 65 & 300 only
    if (d.group === "ema65" && d.dir === "D") d.dir = "U";

    document.getElementById("tf4h").className = "active";
    document.getElementById("grpAll").className = d.group === "all" ? "active" : "";
    document.getElementById("grpBoth").className = d.group === "both" ? "active" : "";
    const grp65Btn = document.getElementById("grp65");
    grp65Btn.className = d.group === "ema65" ? "active" : d.dir === "D" ? "dimmed" : "";
    grp65Btn.title = d.dir === "D" ? "Clicking switches to ▲ Up (Down is EMA 65 & 300 only)" : "";

    document.getElementById("dirAll").className = d.dir === "all" ? "active" : "";
    document.getElementById("dirUp").className = d.dir === "U" ? "active-up" : "";
    const dirDnBtn = document.getElementById("dirDn");
    dirDnBtn.className = d.dir === "D" ? "active-dn" : d.group === "ema65" ? "dimmed" : "";
    dirDnBtn.title = d.group === "ema65" ? "Clicking switches to EMA 65 & 300 (Down requires both EMAs)" : "";

    document.getElementById("winWeek").className = d.window === "week" ? "active" : "";
    document.getElementById("winLast").className = d.window === "last" ? "active" : "";

    const previewCount = getMatchingRows(d).length;
    document.getElementById("okCount").textContent = String(previewCount);
    const applyBtn = document.getElementById("applyBtn");
    applyBtn.classList.toggle("dirty", Boolean(state.applied && !filtersEqual(state.draft, state.applied)));
  }

  // Bounded chart fetch queue
  function enqueueChartFetch(key, fn) {
    return new Promise((resolve, reject) => {
      fetchQueue.push({ key, fn, resolve, reject });
      drainFetchQueue();
    });
  }

  function drainFetchQueue() {
    while (fetchQueueRunning < MAX_CHART_CONCURRENCY && fetchQueue.length > 0) {
      const job = fetchQueue.shift();
      fetchQueueRunning++;
      job
        .fn()
        .then(job.resolve, job.reject)
        .finally(() => {
          fetchQueueRunning--;
          drainFetchQueue();
        });
    }
  }

  function fetchChartData(symbol, tf, group = "", dir = "") {
    const latestClosedDate = state.data?.latestClosedDate || "";
    const weekStart = state.data?.weekStart || "";
    const cacheKey = `${symbol}:${tf}:${group}:${dir}:${latestClosedDate}`;
    if (chartDataCache.has(cacheKey)) return Promise.resolve(chartDataCache.get(cacheKey));
    if (chartInFlight.has(cacheKey)) return chartInFlight.get(cacheKey);

    const p = enqueueChartFetch(cacheKey, async () => {
      const qs = new URLSearchParams({ symbol, tf });
      if (latestClosedDate) qs.set("latestClosedDate", latestClosedDate);
      if (weekStart) qs.set("weekStart", weekStart);
      if (group) qs.set("group", group);
      if (dir && dir !== "all") qs.set("dir", dir);
      const r = await fetch(`/api/chart?${qs.toString()}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      chartDataCache.set(cacheKey, data);
      return data;
    }).finally(() => {
      chartInFlight.delete(cacheKey);
    });

    chartInFlight.set(cacheKey, p);
    return p;
  }

  function disposeChart(cardId) {
    const entry = activeCharts.get(cardId);
    if (!entry) return;
    try {
      entry.chart.remove();
    } catch {}
    activeCharts.delete(cardId);
  }

  function disposeAllCharts() {
    for (const id of [...activeCharts.keys()]) disposeChart(id);
    if (chartObserver) {
      chartObserver.disconnect();
      chartObserver = null;
    }
  }

  function evictFarCharts(keepCardId) {
    if (activeCharts.size <= MAX_ACTIVE_CHARTS) return;
    const vh = window.innerHeight || 900;
    const ranked = [];
    for (const [id, entry] of activeCharts.entries()) {
      if (id === keepCardId) continue;
      const rect = entry.el.getBoundingClientRect();
      const dist = rect.bottom < 0 ? -rect.bottom : rect.top > vh ? rect.top - vh : 0;
      ranked.push({ id, dist });
    }
    ranked.sort((a, b) => b.dist - a.dist);
    while (activeCharts.size > MAX_ACTIVE_CHARTS - 2 && ranked.length) {
      const victim = ranked.shift();
      if (victim.dist === 0) break;
      disposeChart(victim.id);
      const cardEl = document.querySelector(`.stock-card[data-card-id="${victim.id}"]`);
      if (cardEl) {
        const st = cardEl.querySelector(".chart-status");
        if (st) {
          st.classList.remove("hidden");
          st.textContent = "Scroll to reload chart";
        }
      }
    }
  }

  // Exact TMEO+Q 5-state coloring from tmeo.pine
  function tmeoColor(val, prevVal) {
    if (val == null || prevVal == null) return "#808080";
    const delta = val - prevVal;
    if (val >= 40) return delta >= 0 ? "#00ff88" : "#ffcc00";
    if (val <= -40) return delta <= 0 ? "#ff0055" : "#ff6600";
    return "#808080";
  }

  function renderChartIntoCard(cardEl, data, tf) {
    const LWC = window.LightweightCharts;
    const cardId = cardEl.dataset.cardId;
    const mountEl = cardEl.querySelector(".chart-mount");
    const statusEl = cardEl.querySelector(".chart-status");
    const readoutEl = cardEl.querySelector(".chart-readout");
    if (!LWC || !mountEl) return;

    disposeChart(cardId);
    mountEl.innerHTML = "";

    const cols = chartColors();
    const isDaily = tf === "1d";

    const chart = LWC.createChart(mountEl, {
      autoSize: true,
      layout: {
        background: { type: "solid", color: cols.bg },
        textColor: cols.text,
        fontFamily: "'Inter', system-ui, sans-serif",
        fontSize: 11,
        panes: { separatorColor: cols.sep },
      },
      grid: {
        vertLines: { color: cols.grid },
        horzLines: { color: cols.grid },
      },
      crosshair: {
        mode: LWC.CrosshairMode.Normal,
      },
      rightPriceScale: {
        mode: LWC.PriceScaleMode.Normal,
        borderVisible: false,
        autoScale: true,
        scaleMargins: { top: 0.08, bottom: 0.08 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: !isDaily,
        secondsVisible: false,
        rightOffset: 10,
      },
      localization: !isDaily
        ? {
            timeFormatter: (t) =>
              typeof t === "number" ? `${fmtETAxis.format(new Date(t * 1000))} ET` : String(t),
          }
        : undefined,
      // TradingView-style mouse wheel zoom & drag-to-pan when cursor is over the chart
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
      },
    });

    const quiet = { priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };
    const rows = data.candles || [];

    // 1. Heikin Ashi Candles (pane 0)
    const haData = [];
    const e65Data = [];
    const e300Data = [];
    const tmeoLineData = [];
    const tmeoShadeData = [];
    const rowByTime = new Map();

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]; // [0:t, 1:ho, 2:hh, 3:hl, 4:hc, 5:e65, 6:e300, 7:tmeo, 8:qAvg]
      const time = r[0];
      rowByTime.set(time, r);
      haData.push({ time, open: r[1], high: r[2], low: r[3], close: r[4] });
      e65Data.push(r[5] == null ? { time } : { time, value: r[5] });
      e300Data.push(r[6] == null ? { time } : { time, value: r[6] });
      const prevTmeo = i > 0 ? rows[i - 1][7] : null;
      const curTmeo = r[7];
      if (curTmeo == null) {
        tmeoLineData.push({ time });
      } else {
        const col = tmeoColor(curTmeo, prevTmeo);
        tmeoLineData.push({ time, value: curTmeo, color: col });
        tmeoShadeData.push({
          time,
          value: 100,
          color: hexA(col, col === "#808080" ? 0.05 : 0.09),
        });
      }
    }

    // Quarterly vertical dividers on main chart (Daily only, matching tmeo.pine)
    const qStarts = data.quarterStarts || [];
    if (isDaily && qStarts.length) {
      const qMain = chart.addSeries(
        LWC.HistogramSeries,
        { ...quiet, color: cols.qDiv, base: 0, priceScaleId: "quarters" },
        0
      );
      qMain.setData(qStarts.map((t) => ({ time: t, value: 1 })));
      qMain.priceScale().applyOptions({ visible: false, scaleMargins: { top: 0, bottom: 0 } });
    }

    const candlesSeries = chart.addSeries(
      LWC.CandlestickSeries,
      {
        upColor: "#f7c924",
        downColor: "#ea6608",
        wickUpColor: "#f7c924",
        wickDownColor: "#ea6608",
        borderVisible: false,
        priceLineVisible: true,
        priceLineColor: "#d4b22a",
        priceLineStyle: LWC.LineStyle.Dotted,
        lastValueVisible: true,
      },
      0
    );
    candlesSeries.setData(haData);

    // EMA 65 (yellow) & EMA 300 (purple)
    const s65 = chart.addSeries(
      LWC.LineSeries,
      { ...quiet, color: "#facc15", lineWidth: 2, lastValueVisible: true },
      0
    );
    s65.setData(e65Data);

    const s300 = chart.addSeries(
      LWC.LineSeries,
      { ...quiet, color: "#a855f7", lineWidth: 2, lastValueVisible: true },
      0
    );
    s300.setData(e300Data);

    // Draw horizontal ATR-Guarded Equilibrium Retest levels (LIMIT, SL, + ALL backtest-proved green targets) & Entry arrow
    const hudEl = cardEl.querySelector(".atr-hud");
    const setup = data.setup;
    if (setup && setup.limitEntry != null && setup.sl != null) {
      const mcapM = Number(cardEl.dataset.mc) || 0;
      const tier = getCapTier(mcapM);
      const proved = getProvedTargets(tf, setup.kind || cardEl.dataset.group || "both", setup.dir, mcapM);

      const baseEntry = setup.signalClose ?? setup.limitEntry;
      const baseRisk = setup.origRisk ?? setup.risk;

      if (setup.signalClose != null) {
        candlesSeries.createPriceLine({
          price: setup.signalClose,
          color: "#facc15",
          lineWidth: 1,
          lineStyle: LWC.LineStyle.Dashed,
          axisLabelVisible: true,
          title: "ENTRY (Signal)",
        });
      }
      candlesSeries.createPriceLine({
        price: setup.limitEntry,
        color: "#22d3ee",
        lineWidth: 2,
        lineStyle: LWC.LineStyle.Dashed,
        axisLabelVisible: true,
        title: setup.atrClamped ? "LIMIT (1.5×ATR)" : `LIMIT (-${setup.pullbackPct}%)`,
      });
      candlesSeries.createPriceLine({
        price: setup.sl,
        color: "#ef4444",
        lineWidth: 2,
        lineStyle: LWC.LineStyle.Solid,
        axisLabelVisible: true,
        title: `SL (${setup.riskAtr ?? "—"}×ATR)`,
      });

      const plottedTargets = [];
      for (const t of proved) {
        const px = setup.dir === "U" ? baseEntry + t.r * baseRisk : baseEntry - t.r * baseRisk;
        if (!Number.isFinite(px) || px <= 0) continue;
        const distPct = ((px - baseEntry) / baseEntry) * 100;
        const distLabel = `${distPct >= 0 ? "+" : ""}${distPct.toFixed(1)}%`;
        const alpha = t.r <= 2 ? 0.92 : t.r <= 5 ? 0.68 : 0.46;
        candlesSeries.createPriceLine({
          price: Math.round(px * 100) / 100,
          color: `rgba(74, 222, 128, ${alpha})`,
          lineWidth: 1,
          lineStyle: LWC.LineStyle.Dotted,
          axisLabelVisible: true,
          title: `T${t.r} (${distLabel})`,
        });
        plottedTargets.push({ r: t.r, px });
      }

      // Single crisp arrow on the exact entry candle (or signal candle while limit is still pending)
      if (typeof LWC.createSeriesMarkers === "function") {
        const isFilled = Boolean(setup.fillTime && rowByTime.has(setup.fillTime));
        const markerTime = isFilled
          ? setup.fillTime
          : setup.signalTime && rowByTime.has(setup.signalTime)
          ? setup.signalTime
          : null;
        if (markerTime != null) {
          LWC.createSeriesMarkers(candlesSeries, [
            {
              time: markerTime,
              position: setup.dir === "U" ? "belowBar" : "aboveBar",
              shape: setup.dir === "U" ? "arrowUp" : "arrowDown",
              color: isFilled ? (setup.dir === "U" ? "#22d3ee" : "#f87171") : "#facc15",
              text: isFilled ? "ENTRY" : "SIGNAL",
            },
          ]);
        }
      }

      if (hudEl) {
        const stCls =
          setup.status === "FILLED"
            ? "st-filled"
            : setup.status === "STOPPED"
            ? "st-stopped"
            : setup.status === "MISSED" || setup.status === "EXPIRED"
            ? "st-missed"
            : "st-pending";
        const stTxt =
          setup.status === "PENDING"
            ? `LIMIT PENDING (${setup.barsElapsed}/${setup.maxBars}b)`
            : setup.status === "FILLED"
            ? "ENTRY FILLED"
            : setup.status === "MISSED"
            ? "CANCELLED +1.5R"
            : setup.status === "EXPIRED"
            ? "EXPIRED 20b"
            : "SL HIT";
        const tgtSummary = plottedTargets.length
          ? plottedTargets.length === 1
            ? `${TIER_LABEL[tier]} Edge: T${plottedTargets[0].r} ${fmtPrice(plottedTargets[0].px)}`
            : `${TIER_LABEL[tier]} Edge: T${plottedTargets[0].r}–T${plottedTargets[plottedTargets.length - 1].r} (${fmtPrice(plottedTargets[0].px)} → ${fmtPrice(plottedTargets[plottedTargets.length - 1].px)})`
          : `${TIER_LABEL[tier]}: No proved T1+ edge`;
        hudEl.innerHTML =
          `<span class="st-pill ${stCls}">${stTxt}</span>` +
          `<span class="hud-atr">ATR14 ${fmtPrice(setup.atr)} (1.5&times;=${fmtPrice(setup.minSlAtr)})</span>` +
          `<span class="hud-lim">Limit ${fmtPrice(setup.limitEntry)}</span>` +
          `<span class="hud-sl">SL ${fmtPrice(setup.sl)} (${setup.riskPct != null ? setup.riskPct.toFixed(1) + "%" : "—"} &middot; ${setup.riskAtr ?? "—"}&times;ATR)</span>` +
          `<span class="hud-tgt">${tgtSummary}</span>`;
        hudEl.classList.remove("hidden");
      }
    } else if (hudEl) {
      hudEl.classList.add("hidden");
    }

    // 2. TMEO+Q Oscillator Pane (pane 1, fixed [-100, 100])
    const oscAutoscale = () => ({ priceRange: { minValue: -100, maxValue: 100 } });

    if (tmeoShadeData.length) {
      const shadeSeries = chart.addSeries(
        LWC.HistogramSeries,
        { ...quiet, base: -100, autoscaleInfoProvider: oscAutoscale },
        1
      );
      shadeSeries.setData(tmeoShadeData);
    }

    if (isDaily && qStarts.length) {
      const qOsc = chart.addSeries(
        LWC.HistogramSeries,
        { ...quiet, color: cols.qDiv, base: -100, autoscaleInfoProvider: oscAutoscale },
        1
      );
      qOsc.setData(qStarts.map((t) => ({ time: t, value: 100 })));
    }

    const tmeoSeries = chart.addSeries(
      LWC.LineSeries,
      {
        ...quiet,
        color: "#808080",
        lineWidth: 2.5,
        lastValueVisible: true,
        autoscaleInfoProvider: oscAutoscale,
      },
      1
    );
    tmeoSeries.setData(tmeoLineData);

    const refLevels = [
      { price: 100, color: cols.bound, style: LWC.LineStyle.Solid },
      { price: 40, color: "rgba(16, 185, 129, 0.55)", style: LWC.LineStyle.Dotted },
      { price: 0, color: cols.zero, style: LWC.LineStyle.Solid },
      { price: -40, color: "rgba(239, 68, 68, 0.55)", style: LWC.LineStyle.Dotted },
      { price: -100, color: cols.bound, style: LWC.LineStyle.Solid },
    ];
    for (const lv of refLevels) {
      tmeoSeries.createPriceLine({
        price: lv.price,
        color: lv.color,
        lineWidth: 1,
        lineStyle: lv.style,
        axisLabelVisible: false,
      });
    }

    const panes = chart.panes();
    if (panes[1]) panes[1].setHeight(138);

    // Pane 0 = Logarithmic price scale; Pane 1 (TMEO+Q -100..+100) = Normal linear scale
    chart.priceScale("right", 0).applyOptions({
      mode: LWC.PriceScaleMode.Logarithmic,
      borderVisible: false,
      autoScale: true,
      scaleMargins: { top: 0.08, bottom: 0.08 },
    });
    chart.priceScale("right", 1).applyOptions({
      mode: LWC.PriceScaleMode.Normal,
      borderVisible: false,
      autoScale: true,
      scaleMargins: { top: 0.1, bottom: 0.1 },
    });

    // Default visible window: 4 months back, showing complete price action
    const reset4M = () => {
      const from = Math.max(0, data.fourMonthIdx ?? Math.max(0, rows.length - (isDaily ? 86 : 340)));
      const to = Math.max(from + 10, rows.length - 1 + 10);
      chart.timeScale().setVisibleLogicalRange({ from, to });
      chart.priceScale("right", 0).applyOptions({ autoScale: true });
    };
    reset4M();

    // Crosshair readout
    const setReadout = (r) => {
      if (!readoutEl || !r) return;
      const tVal = r[7] != null ? r[7].toFixed(1) : "—";
      readoutEl.textContent = `HA ${fmtPrice(r[4])} · E65 ${fmtPrice(r[5])} · E300 ${fmtPrice(r[6])} · TMEO ${tVal}`;
    };
    if (rows.length) setReadout(rows[rows.length - 1]);
    chart.subscribeCrosshairMove((param) => {
      if (!param?.time) {
        if (rows.length) setReadout(rows[rows.length - 1]);
        return;
      }
      const r = rowByTime.get(param.time);
      if (r) setReadout(r);
    });

    // Update right panel live volume stats if the row came from an older snapshot without rvol
    if (data.rvol != null) {
      const rvolNum = cardEl.querySelector(".rvol-num");
      const rvolSub = cardEl.querySelector(".rvol-sub");
      const rvolFill = cardEl.querySelector(".rvol-fill");
      if (rvolNum && rvolNum.dataset.hydrated !== "1") {
        const cls = data.rvol >= 1.5 ? "hot" : data.rvol >= 1.0 ? "warm" : "cool";
        rvolNum.textContent = fmtRvol(data.rvol);
        rvolNum.className = `rvol-num ${cls}`;
        rvolNum.dataset.hydrated = "1";
        if (rvolSub) rvolSub.textContent = `${fmtVol(data.vol)} vs ${fmtVol(data.avgVol)} (20D avg)`;
        if (rvolFill) {
          rvolFill.style.width = `${Math.min(100, Math.round((data.rvol / 3) * 100))}%`;
          rvolFill.className = `rvol-fill ${cls}`;
        }
      }
    }

    if (statusEl) statusEl.classList.add("hidden");
    activeCharts.set(cardId, { chart, reset4M, data, tf, el: cardEl, mountEl });
    evictFarCharts(cardId);
  }

  async function mountCardChart(cardEl) {
    const cardId = cardEl.dataset.cardId;
    if (activeCharts.has(cardId)) return;
    const symbol = cardEl.dataset.symbol;
    const tf = cardEl.dataset.tf;
    const group = cardEl.dataset.group || "";
    const dir = cardEl.dataset.dir || "";
    const statusEl = cardEl.querySelector(".chart-status");
    if (statusEl) {
      statusEl.classList.remove("hidden");
      statusEl.innerHTML = `<span class="spinner"></span><span>Loading ${esc(symbol)} (${TF_META[tf].label})...</span>`;
    }
    try {
      const data = await fetchChartData(symbol, tf, group, dir);
      if (!document.body.contains(cardEl)) return;
      if (cardEl.dataset.tf !== tf) return; // user switched TF on card while loading
      renderChartIntoCard(cardEl, data, tf);
    } catch (err) {
      if (!document.body.contains(cardEl)) return;
      if (statusEl) {
        statusEl.classList.remove("hidden");
        statusEl.textContent = `Chart unavailable for ${symbol} (${err.message})`;
      }
    }
  }

  function ensureObserver() {
    if (chartObserver) return chartObserver;
    chartObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            mountCardChart(entry.target);
          }
        }
      },
      { rootMargin: "420px 0px" }
    );
    return chartObserver;
  }

  function zoomChart(cardId, factor) {
    const entry = activeCharts.get(cardId);
    if (!entry) return;
    const ts = entry.chart.timeScale();
    const range = ts.getVisibleLogicalRange();
    if (!range) return;
    const span = range.to - range.from;
    const nextSpan = Math.max(15, Math.min(entry.data.candles.length + 20, span * factor));
    const right = range.to;
    ts.setVisibleLogicalRange({ from: right - nextSpan, to: right });
  }

  function buildStockCard(row, tf, group, opts = {}) {
    const cardId = `${opts.prefix || "s"}_${row.t}_${tf}_${Math.random().toString(36).slice(2, 7)}`;
    const card = document.createElement("article");
    card.className = "stock-card";
    card.dataset.cardId = cardId;
    card.dataset.symbol = row.t;
    card.dataset.tf = tf;
    card.dataset.group = group || "";
    card.dataset.dir = row.dir || "";
    card.dataset.mc = String(row.mc ?? 0);

    const starred = isStarred(row.t);
    const tvSym = row.t.replace("-", ".");
    const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym)}&interval=${TF_META[tf].tvInt}`;
    const dirHtml =
      row.dir === "D"
        ? '<span class="dir-tag dir-dn">&#9660; CROSS DOWN</span>'
        : '<span class="dir-tag dir-up">&#9650; CROSS UP</span>';
    const closeLabel = state.data?.marketClosedToday ? "TODAY" : "LAST CLOSE";
    const tier = getCapTier(row.mc);
    const minRvol = getMinRvol(row.mc, tf);
    const rvol = row.rvol;
    const rvolCls = rvol == null ? "cool" : rvol >= 1.5 ? "hot" : rvol >= minRvol ? "warm" : "cool";
    const rvolBarW = rvol == null ? 0 : Math.min(100, Math.round((rvol / 3) * 100));
    const showTfToggle = Boolean(opts.allowTfToggle);
    const provedTargets = getProvedTargets(tf, group || "both", row.dir || "U", row.mc);
    const targetDaysHtml = provedTargets.length
      ? `<div class="td-list">${provedTargets
          .map((t) => {
            const avg = t.avgDays != null ? `${t.avgDays.toFixed(1)}d` : "—";
            const sd = t.sdDays != null ? ` <span class="td-sd">&plusmn; ${t.sdDays.toFixed(1)}d</span>` : "";
            return `<div class="td-row"><span class="td-lbl">T${t.r}</span><span class="td-val">${avg}${sd}</span></div>`;
          })
          .join("")}</div>`
      : `<div class="td-empty">No proved targets for ${esc(TIER_LABEL[tier])}</div>`;

    card.innerHTML = `
      <div class="chart-col">
        <div class="chart-bar">
          <div class="chart-legend">
            <span class="lg-pill">${TF_META[tf].label} &middot; LOG</span>
            <span class="lg-item"><span class="lg-dot" style="background:#facc15"></span>EMA 65</span>
            <span class="lg-item"><span class="lg-dot" style="background:#a855f7"></span>EMA 300</span>
            <span class="chart-readout"></span>
          </div>
          <div class="chart-tools">
            ${
              showTfToggle
                ? `<button class="ct-btn tf-sw${tf === "4h" ? " active" : ""}" data-sw="4h" type="button">4H</button>
                   <button class="ct-btn tf-sw${tf === "1d" ? " active" : ""}" data-sw="1d" type="button">1D</button>`
                : ""
            }
            <button class="ct-btn zoom-out" type="button" title="Zoom out">&minus;</button>
            <button class="ct-btn zoom-in" type="button" title="Zoom in">+</button>
            <button class="ct-btn reset-4m" type="button" title="Reset to 4 months">4M</button>
          </div>
        </div>
        <div class="chart-stage">
          <div class="chart-mount"></div>
          <div class="atr-hud hidden"></div>
          <div class="pane-badge">TMEO+Q (20, 5)</div>
          <div class="chart-status"><span class="spinner"></span><span>Queued ${esc(row.t)}...</span></div>
        </div>
      </div>

      <aside class="info-col">
        <div class="info-head">
          <div class="ticker-wrap">
            <div class="ticker-line">
              <a class="ticker-sym" href="${tvUrl}" target="_blank" rel="noopener">${esc(row.t)}</a>
            </div>
            <div class="company-name">${esc(row.n || row.t)}</div>
          </div>
          <button class="star-btn${starred ? " starred" : ""}" data-ticker="${esc(row.t)}" type="button" title="${starred ? "Remove from Saved" : "Save stock (Star)"}">
            ${starred ? "&#9733;" : "&#9734;"}
          </button>
        </div>

        <div class="badge-row">
          ${dirHtml}
          <span class="meta-tag">${esc(GROUP_LABEL[group] || "EMA 65 & 300")}</span>
          <span class="meta-tag">${esc(TIER_LABEL[tier])}</span>
          ${row.lastClose ? `<span class="meta-tag">${closeLabel}</span>` : ""}
        </div>

        <div class="metric-stack">
          <div class="metric-box rvol-box">
            <div class="metric-k">Recent Vol / Avg Vol (20D) &middot; Min &ge;${minRvol.toFixed(2)}x</div>
            <div class="rvol-top">
              <span class="rvol-num ${rvolCls}" data-hydrated="${rvol != null ? "1" : "0"}">${fmtRvol(rvol)}</span>
            </div>
            <div class="rvol-sub">${rvol != null ? `${fmtVol(row.vol)} vs ${fmtVol(row.avgVol)} avg` : "Loading volume..."}</div>
            <div class="rvol-bar"><div class="rvol-fill ${rvolCls}" style="width:${rvolBarW}%"></div></div>
          </div>

          <div class="metric-box">
            <div class="metric-k">Sector</div>
            <div class="metric-v">${esc(row.sec || "Other")}</div>
          </div>

          <div class="metric-box">
            <div class="metric-k">Market Cap</div>
            <div class="metric-v mono num">${fmtMcap(row.mc)}</div>
          </div>

          <div class="metric-box targets-days-box">
            <div class="metric-k">Days to Target &middot; Avg &plusmn; SD</div>
            ${targetDaysHtml}
          </div>
        </div>
      </aside>
    `;

    // Card button bindings
    card.querySelector(".star-btn").addEventListener("click", () => toggleStar(row, card.dataset.tf, group));
    card.querySelector(".zoom-out").addEventListener("click", () => zoomChart(cardId, 1.45));
    card.querySelector(".zoom-in").addEventListener("click", () => zoomChart(cardId, 0.7));
    card.querySelector(".reset-4m").addEventListener("click", () => activeCharts.get(cardId)?.reset4M());

    if (showTfToggle) {
      card.querySelectorAll(".tf-sw").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextTf = btn.dataset.sw;
          if (card.dataset.tf === nextTf) return;
          card.dataset.tf = nextTf;
          card.querySelectorAll(".tf-sw").forEach((b) => b.classList.toggle("active", b.dataset.sw === nextTf));
          const pill = card.querySelector(".lg-pill");
          if (pill) pill.textContent = `${TF_META[nextTf].label} · LOG`;
          const nextTvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym)}&interval=${TF_META[nextTf].tvInt}`;
          card.querySelectorAll(".ticker-sym, .tv-link").forEach((a) => (a.href = nextTvUrl));
          const starObj = state.stars.find((s) => s.t === row.t);
          if (starObj) {
            starObj.tf = nextTf;
            syncStarsToCloud();
          }
          disposeChart(cardId);
          mountCardChart(card);
        });
      });
    }

    return card;
  }

  // Apply filter (OK button) and render stock chart cards
  function applyFiltersAndRender() {
    state.applied = { ...state.draft };
    const matched = getMatchingResult(state.applied);
    state.matchedRows = matched.rows;
    state.excludedLowVol = matched.excludedLowVol;
    state.renderedCount = 0;
    syncFilterUI();

    disposeAllCharts();

    const host = document.getElementById("resultsHost");
    const bar = document.getElementById("resultsBar");
    const loadMoreWrap = document.getElementById("loadMoreWrap");

    const f = state.applied;
    const dirLabel = f.dir === "U" ? "▲ Cross Up" : f.dir === "D" ? "▼ Cross Down" : f.group === "ema65" ? "▲ Cross Up" : "All Crosses";
    const winLabel = f.window === "last" ? "Last Close" : "This Week";
    const min4h = getMinRvol4h();
    const volLabel = `Vol &ge; ${min4h.toFixed(2)}x`;

    bar.classList.remove("hidden");
    document.getElementById("resultsTitle").textContent =
      `${TF_META[f.tf].longLabel} · ${GROUP_LABEL[f.group]} · ${dirLabel} · ${winLabel}`;
    document.getElementById("resultsMeta").innerHTML =
      `<strong>${state.matchedRows.length}</strong> stocks &middot; ${volLabel}` +
      (state.excludedLowVol > 0 ? ` &middot; ${state.excludedLowVol} low-vol filtered` : "") +
      ` &middot; Sorted by <strong>Recent / Avg Vol &darr;</strong>`;

    if (!state.matchedRows.length) {
      const lowNote =
        state.excludedLowVol > 0
          ? ` (${state.excludedLowVol} signal${state.excludedLowVol === 1 ? "" : "s"} excluded for Recent/Avg Volume below ${min4h.toFixed(2)}x.)`
          : "";
      host.innerHTML = `<div class="prompt-card"><h3>No matching 4H stocks</h3><p>Try switching cross type or expanding the window to This Week.${lowNote}</p></div>`;
      loadMoreWrap.classList.add("hidden");
      return;
    }

    host.innerHTML = '<div class="cards-list" id="screenerCardsList"></div>';
    appendMoreScreenerCards();
  }

  function appendMoreScreenerCards() {
    const listEl = document.getElementById("screenerCardsList");
    const loadMoreWrap = document.getElementById("loadMoreWrap");
    const loadMoreBtn = document.getElementById("loadMoreBtn");
    if (!listEl || !state.applied) return;

    const obs = ensureObserver();
    const nextEnd = Math.min(state.matchedRows.length, state.renderedCount + PAGE_SIZE);
    const frag = document.createDocumentFragment();
    for (let i = state.renderedCount; i < nextEnd; i++) {
      const row = state.matchedRows[i];
      const card = buildStockCard(row, state.applied.tf, row._group || state.applied.group, { prefix: "sc" });
      frag.appendChild(card);
      obs.observe(card);
    }
    listEl.appendChild(frag);
    state.renderedCount = nextEnd;

    const rem = state.matchedRows.length - state.renderedCount;
    if (rem > 0) {
      loadMoreWrap.classList.remove("hidden");
      loadMoreBtn.textContent = `Show next ${Math.min(PAGE_SIZE, rem)} stocks (${rem} remaining)`;
    } else {
      loadMoreWrap.classList.add("hidden");
    }
  }

  // Saved Stars View
  function renderStarsView() {
    disposeAllCharts();
    const host = document.getElementById("starsHost");
    updateStarBadges();

    if (!state.stars.length) {
      host.innerHTML = `<div class="prompt-card"><h3>No saved stocks yet</h3><p>Click the &#9734; star on any stock card in the Screener to save it here.</p></div>`;
      return;
    }

    const sorted = state.stars.slice();
    if (state.starSort === "rvol") {
      sorted.sort((a, b) => (b.rvol ?? -1) - (a.rvol ?? -1) || (b.mc ?? 0) - (a.mc ?? 0));
    } else {
      sorted.sort((a, b) => String(b.starredAt || "").localeCompare(String(a.starredAt || "")));
    }

    const listEl = document.createElement("div");
    listEl.className = "cards-list";
    const obs = ensureObserver();
    for (const s of sorted) {
      const card = buildStockCard(s, "4h", s.group || "both", { prefix: "st", allowTfToggle: false });
      listEl.appendChild(card);
      obs.observe(card);
    }
    host.innerHTML = "";
    host.appendChild(listEl);
  }

  function setView(view) {
    state.view = view;
    const isStars = view === "stars";
    document.getElementById("screenerView").classList.toggle("hidden", isStars);
    document.getElementById("starsView").classList.toggle("hidden", !isStars);
    document.getElementById("starsMenuBtn").classList.toggle("active", isStars);
    document.getElementById("navScreener").classList.toggle("active", !isStars);

    if (isStars) {
      renderStarsView();
    } else if (state.applied) {
      applyFiltersAndRender();
    } else {
      disposeAllCharts();
    }
  }

  function setStorageStatus(label) {
    const el = document.getElementById("storagePill");
    if (el) el.textContent = label;
  }

  function applyData(data, sourceTag = "") {
    state.data = data;
    const sc = data.scanned || {};
    document.getElementById("metaLine").textContent =
      `${data.universeCount?.toLocaleString() ?? "?"} stocks · 4H:${sc["4h"] ?? 0}`;

    const btnLast = document.getElementById("winLast");
    btnLast.textContent = data.marketClosedToday
      ? `Last Close (${data.latestClosedDate.slice(5)})`
      : `Last Close (${data.latestClosedDate.slice(5)})`;

    const sText = document.getElementById("sessionText");
    const sPill = document.getElementById("sessionPill");
    if (data.marketClosedToday) {
      sText.innerHTML = `Closed US week: <strong>${data.weekStart} &rarr; ${data.latestClosedDate}</strong> (today&rsquo;s regular close included).`;
      sPill.textContent = "POST-CLOSE READY";
      sPill.className = "closed-pill ok";
    } else {
      sText.innerHTML = `Closed US week: <strong>${data.weekStart} &rarr; ${data.latestClosedDate}</strong> &mdash; live day (${esc(data.todayET || "today")}) excluded until 16:00 ET close.`;
      sPill.textContent = "LIVE DAY EXCLUDED";
      sPill.className = "closed-pill";
    }

    document.getElementById("footRight").textContent =
      `Updated ${data.generatedAt?.replace("T", " ").replace("Z", " UTC") ?? ""}${sourceTag ? " (" + sourceTag + ")" : ""} · Not investment advice.`;

    syncFilterUI();
    if (state.view === "screener" && state.applied) {
      applyFiltersAndRender();
    }
  }

  // Bind filter & navigation controls (Down strictly locked to EMA 65 & 300)
  document.getElementById("tf4h").addEventListener("click", () => { state.draft.tf = "4h"; syncFilterUI(); });
  document.getElementById("grpAll").addEventListener("click", () => { state.draft.group = "all"; syncFilterUI(); });
  document.getElementById("grpBoth").addEventListener("click", () => { state.draft.group = "both"; syncFilterUI(); });
  document.getElementById("grp65").addEventListener("click", () => {
    state.draft.group = "ema65";
    if (state.draft.dir === "D") state.draft.dir = "U";
    syncFilterUI();
  });
  document.getElementById("dirAll").addEventListener("click", () => { state.draft.dir = "all"; syncFilterUI(); });
  document.getElementById("dirUp").addEventListener("click", () => { state.draft.dir = "U"; syncFilterUI(); });
  document.getElementById("dirDn").addEventListener("click", () => {
    state.draft.dir = "D";
    if (state.draft.group === "ema65") state.draft.group = "both";
    syncFilterUI();
  });
  document.getElementById("winWeek").addEventListener("click", () => { state.draft.window = "week"; syncFilterUI(); });
  document.getElementById("winLast").addEventListener("click", () => { state.draft.window = "last"; syncFilterUI(); });
  document.getElementById("searchBox").addEventListener("input", (e) => { state.draft.q = e.target.value; syncFilterUI(); });
  document.getElementById("searchBox").addEventListener("keydown", (e) => {
    if (e.key === "Enter") applyFiltersAndRender();
  });
  document.getElementById("applyBtn").addEventListener("click", applyFiltersAndRender);
  document.getElementById("loadMoreBtn").addEventListener("click", appendMoreScreenerCards);

  document.getElementById("starsMenuBtn").addEventListener("click", () => {
    setView(state.view === "stars" ? "screener" : "stars");
  });
  document.getElementById("navScreener").addEventListener("click", (e) => {
    e.preventDefault();
    setView("screener");
  });
  document.getElementById("backFromStarsBtn").addEventListener("click", () => setView("screener"));
  document.getElementById("starSortRvol").addEventListener("click", () => {
    state.starSort = "rvol";
    document.getElementById("starSortRvol").classList.add("active");
    document.getElementById("starSortAdded").classList.remove("active");
    renderStarsView();
  });
  document.getElementById("starSortAdded").addEventListener("click", () => {
    state.starSort = "added";
    document.getElementById("starSortAdded").classList.add("active");
    document.getElementById("starSortRvol").classList.remove("active");
    renderStarsView();
  });
  document.getElementById("clearStarsBtn").addEventListener("click", () => {
    if (!state.stars.length) return;
    if (!confirm(`Remove all ${state.stars.length} saved stocks?`)) return;
    state.stars = [];
    updateStarBadges();
    syncStarsToCloud();
    renderStarsView();
  });

  // On-Demand Refresh: prunes old weekly data (< current Monday), runs full scan, saves fresh snapshot to Vercel Blob
  async function runOnDemandAnalysis() {
    const runBtn = document.getElementById("runBtn");
    const overlay = document.getElementById("loadOverlay");
    const modalSub = document.getElementById("modalSub");
    const pbarFill = document.getElementById("pbarFill");
    const pProg = document.getElementById("pProg");
    const pEta = document.getElementById("pEta");
    const pElapsed = document.getElementById("pElapsed");
    const pSpeed = document.getElementById("pSpeed");
    const liveCounts = document.getElementById("liveCounts");

    const ac = new AbortController();
    state.scanAbort = ac;
    runBtn.disabled = true;
    overlay.classList.add("open");
    pbarFill.style.width = "0%";
    pProg.textContent = "0 / 0 (0%)";
    pEta.textContent = "Calculating...";
    pElapsed.textContent = "0s";
    pSpeed.textContent = "—";
    liveCounts.textContent = "Resolving closed US session & pruning old weeks...";

    const tStart = Date.now();
    const tickTimer = setInterval(() => {
      pElapsed.textContent = fmtDur((Date.now() - tStart) / 1000);
    }, 500);

    try {
      // 1. Resolve strictly closed US session & current Monday (weekStart)
      modalSub.textContent = "Checking latest closed US market session (after 16:00 ET)...";
      const sessResp = await fetch("/api/session", { cache: "no-store", signal: ac.signal });
      if (!sessResp.ok) throw new Error(`Session check failed (${sessResp.status})`);
      const sess = await sessResp.json();

      // 2. Delete all old weekly data (< current Monday) from Vercel Blob + local cache
      modalSub.textContent = `Cleaning snapshots older than Monday ${sess.weekStart}...`;
      chartDataCache.clear();
      for (const k of LEGACY_CACHE_KEYS) {
        try { localStorage.removeItem(k); } catch {}
      }
      try {
        const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
        if (cached && cached.weekStart && cached.weekStart < sess.weekStart) {
          localStorage.removeItem(CACHE_KEY);
        }
      } catch {}

      let prunedCount = 0;
      try {
        const pr = await fetch("/api/snapshot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "prune", weekStart: sess.weekStart }),
          signal: ac.signal,
        });
        if (pr.ok) {
          const pj = await pr.json();
          prunedCount = pj.deletedCount || 0;
          if (pj.storage) setStorageStatus(prunedCount > 0 ? `Pruned ${prunedCount} old week(s)` : "Vercel Blob clean");
        }
      } catch {}

      // 3. Load compact universe.json (>= $500M stocks)
      modalSub.textContent = `Week ${sess.weekStart} → ${sess.latestClosedDate} · Loading stock universe...`;
      let universe = null;
      for (const u of [`${DATA_BRANCH}/universe.json`, "./universe.json"]) {
        try {
          const r = await fetch(u, { cache: "no-store", signal: ac.signal });
          if (r.ok) {
            const parsed = await r.json();
            if (Array.isArray(parsed) && parsed.length > 500) {
              universe = parsed.filter((x) => isCommonStock(x[1]));
              break;
            }
          }
        } catch {}
      }
      if (!universe) throw new Error("Failed to load universe.json");

      const total = universe.length;
      const BATCH_SIZE = 50;
      const CONCURRENCY = 4;
      const batches = [];
      for (let i = 0; i < total; i += BATCH_SIZE) batches.push(universe.slice(i, i + BATCH_SIZE));

      modalSub.textContent =
        `Scanning ${total.toLocaleString()} stocks ≥ $500M · Week ${sess.weekStart} → ${sess.latestClosedDate}` +
        (prunedCount > 0 ? ` · Deleted ${prunedCount} old week(s)` : "");

      const both = { "4h": [], "1d": [] };
      const ema65 = { "4h": [], "1d": [] };
      const scanned = { "4h": 0, "1d": 0 };
      const filtBoth = { "4h": 0, "1d": 0 };
      const filt65 = { "4h": 0, "1d": 0 };

      let doneStocks = 0;
      let cursor = 0;
      let emaRate = null;
      const scanT0 = Date.now();

      async function fetchBatch(chunk) {
        const body = JSON.stringify({
          stocks: chunk,
          latestClosedDate: sess.latestClosedDate,
          weekStart: sess.weekStart,
        });
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await fetch("/api/scan-batch", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
            signal: ac.signal,
          });
          if (r.ok) return r.json();
          if (attempt === 1) throw new Error(`Batch scan failed (${r.status})`);
        }
      }

      function updateProgress() {
        const pct = Math.min(100, Math.round((doneStocks / total) * 100));
        const elapsedSec = Math.max(0.5, (Date.now() - scanT0) / 1000);
        const instRate = doneStocks / elapsedSec;
        emaRate = emaRate == null ? instRate : 0.35 * instRate + 0.65 * emaRate;
        const remSec = emaRate > 0 ? (total - doneStocks) / emaRate : 0;

        pbarFill.style.width = `${pct}%`;
        pProg.textContent = `${doneStocks.toLocaleString()} / ${total.toLocaleString()} (${pct}%)`;
        pSpeed.textContent = `${Math.round(emaRate)} stocks/s`;
        pEta.textContent = doneStocks >= total ? "Saving to storage..." : `~${fmtDur(remSec)}`;
        liveCounts.innerHTML =
          `65 &amp; 300 EMA (4H): <b>${both["4h"].length}</b><br>` +
          `65 EMA Only (4H): &nbsp;&nbsp;<b>${ema65["4h"].length}</b>`;
      }

      async function worker() {
        while (cursor < batches.length) {
          if (ac.signal.aborted) return;
          const chunk = batches[cursor++];
          const res = await fetchBatch(chunk);
          if (ac.signal.aborted) return;
          for (const tf of ["4h", "1d"]) {
            scanned[tf] += res.scanned?.[tf] || 0;
            filtBoth[tf] += res.filteredByTmeo?.both?.[tf] || 0;
            filt65[tf] += res.filteredByTmeo?.ema65?.[tf] || 0;
            if (res.both?.[tf]?.length) both[tf].push(...res.both[tf]);
            if (res.ema65?.[tf]?.length) ema65[tf].push(...res.ema65[tf]);
          }
          doneStocks += chunk.length;
          updateProgress();
        }
      }

      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      if (ac.signal.aborted) return;

      const sortCompact = (rows) =>
        rows.sort(
          (a, b) =>
            (b[16] ?? -1) - (a[16] ?? -1) ||
            b[6] - a[6] ||
            String(b[5]).localeCompare(String(a[5])) ||
            b[2] - a[2]
        );
      for (const tf of ["4h", "1d"]) {
        sortCompact(both[tf]);
        sortCompact(ema65[tf]);
      }

      const payload = {
        v: 7,
        generatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
        latestClosedDate: sess.latestClosedDate,
        weekStart: sess.weekStart,
        todayET: sess.todayET,
        marketClosedToday: sess.marketClosedToday,
        minMarketCapM: 500,
        tmeoLimit: 36,
        universeCount: total,
        scanned,
        filteredByTmeo: { both: filtBoth, ema65: filt65 },
        boxes: { both, ema65 },
      };

      // 4. Save to Vercel Blob (and prune any stale weeks again) + localStorage
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(payload)); } catch {}
      try {
        const sr = await fetch("/api/snapshot", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "save", snapshot: payload }),
          signal: ac.signal,
        });
        if (sr.ok) {
          const sj = await sr.json();
          if (sj.storage) setStorageStatus(`Vercel Blob · week ${sess.weekStart}`);
        }
      } catch {}

      applyData(payload, `live refresh in ${fmtDur((Date.now() - tStart) / 1000)}`);
      overlay.classList.remove("open");
    } catch (err) {
      if (err.name === "AbortError") {
        overlay.classList.remove("open");
      } else {
        modalSub.textContent = `Error: ${err.message}`;
        pEta.textContent = "Failed";
      }
    } finally {
      clearInterval(tickTimer);
      runBtn.disabled = false;
      state.scanAbort = null;
    }
  }

  document.getElementById("runBtn").addEventListener("click", runOnDemandAnalysis);
  document.getElementById("cancelScanBtn").addEventListener("click", () => {
    if (state.scanAbort) state.scanAbort.abort();
    document.getElementById("loadOverlay").classList.remove("open");
  });

  // Boot: load stars + newest valid snapshot (Vercel Blob > localStorage > GitHub data branch > bundled)
  async function init() {
    // 1. Load local stars immediately, then reconcile with Vercel Blob
    state.stars = loadLocalStars();
    updateStarBadges();
    fetch("/api/stars", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!j) return;
        if (j.storage) {
          state.storageOnline = true;
          setStorageStatus("Vercel Blob synced");
          if (Array.isArray(j.stars)) {
            if (j.stars.length > 0 || state.stars.length === 0) {
              state.stars = j.stars;
              saveLocalStars();
              updateStarBadges();
              if (state.view === "stars") renderStarsView();
            } else if (state.stars.length > 0) {
              // Seed cloud from local stars if cloud was empty
              syncStarsToCloud();
            }
          }
        } else {
          setStorageStatus("Local browser storage");
        }
      })
      .catch(() => setStorageStatus("Local browser storage"));

    // 1.5 Load backtest_data.json first so per-tier RVOL thresholds & proved green targets are ready immediately
    try {
      const btResp = await fetch("./backtest_data.json", { cache: "no-store" });
      if (btResp.ok) {
        const bt = await btResp.json();
        if (bt?.filters) state.backtest = bt;
      }
    } catch {}

    // 2. Load newest screener snapshot (prefer newer latestClosedDate, then v7 with RVOL, then generatedAt)
    let best = null;
    const score = (d) =>
      `${d.latestClosedDate || "0000-00-00"}|${d.v >= 7 ? "1" : "0"}|${d.generatedAt || ""}`;
    const consider = (d, tag) => {
      if (!d || (d.v !== 6 && d.v !== 7) || !d.boxes) return;
      if (!best || score(d) > score(best.data)) {
        best = { data: d, tag };
        applyData(d, tag);
      }
    };

    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      consider(cached, "cached");
    } catch {}

    await Promise.allSettled([
      fetch("/api/snapshot", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          if (j?.storage) {
            state.storageOnline = true;
            setStorageStatus(j.snapshot ? `Vercel Blob · week ${j.snapshot.weekStart}` : "Vercel Blob ready");
          }
          if (j?.snapshot) consider(j.snapshot, "Blob storage");
        }),
      fetch("./screener_data.json", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => consider(d, "")),
      fetch(`${DATA_BRANCH}/screener_data.json`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => consider(d, "auto-refresh")),
    ]);

    if (!state.data) {
      document.getElementById("metaLine").textContent = "No snapshot yet — click Refresh Data";
    }
  }

  init();
})();
