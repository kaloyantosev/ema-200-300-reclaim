(() => {
  const DATA_BRANCH = "https://raw.githubusercontent.com/kaloyantosev/ema-200-300-reclaim/data";
  const CACHE_KEY = "ha_ema_tmeo_v5";

  const TF_META = {
    "1h": { label: "1 Hour", tvInt: "60" },
    "4h": { label: "4 Hour", tvInt: "240" },
    "1d": { label: "Daily", tvInt: "D" },
  };

  // Compact positional row unpacker:
  // [0:t, 1:n, 2:mc, 3:sec, 4:dir("U"|"D"), 5:at, 6:lastClose(1|0), 7:tmeo, 8:tmeoNow, 9:p, 10:chg, 11:e65, 12:e300, 13:stillValid(1|0)]
  const unpack = (r) => ({
    t: r[0], n: r[1], mc: r[2], sec: r[3], dir: r[4], at: r[5],
    lastClose: !!r[6], tmeo: r[7], tmeoNow: r[8], p: r[9], chg: r[10],
    e65: r[11], e300: r[12], stillValid: !!r[13],
  });

  const state = {
    data: null,
    dir: "all",       // "all" | "U" | "D"
    window: "week",   // "week" | "last"
    q: "",
    sector: "",
    minMcap: 500,
    stillValid: false,
    sortBy: {
      "both:1h": "recent", "both:4h": "recent", "both:1d": "recent",
      "ema65:1h": "recent", "ema65:4h": "recent", "ema65:1d": "recent",
    },
    scanAbort: null,
  };

  // Theme
  const root = document.documentElement;
  const savedTheme = localStorage.getItem("theme");
  if (savedTheme === "dark" || savedTheme === "light") root.setAttribute("data-theme", savedTheme);
  document.getElementById("themeBtn").addEventListener("click", () => {
    const cur = root.getAttribute("data-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    localStorage.setItem("theme", next);
  });

  const fmtMcap = (m) => (m == null ? "—" : m >= 1000 ? `$${(m / 1000).toFixed(m >= 10000 ? 0 : 1)}B` : `$${Math.round(m)}M`);
  const fmtPrice = (p) => (p == null ? "—" : `$${p.toFixed(2)}`);
  const fmtChg = (c) => (c == null ? "—" : `${c > 0 ? "+" : ""}${c.toFixed(1)}%`);
  const fmtDur = (sec) => {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
  };
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  function sortRows(rows, mode) {
    const out = rows.slice();
    if (mode === "mcap") out.sort((a, b) => (b.mc ?? 0) - (a.mc ?? 0));
    else if (mode === "tmeo") out.sort((a, b) => Math.abs(a.tmeo ?? 99) - Math.abs(b.tmeo ?? 99));
    else if (mode === "chg") out.sort((a, b) => (b.chg ?? -999) - (a.chg ?? -999));
    else {
      out.sort(
        (a, b) =>
          (b.lastClose ? 1 : 0) - (a.lastClose ? 1 : 0) ||
          String(b.at).localeCompare(String(a.at)) ||
          (b.mc ?? 0) - (a.mc ?? 0)
      );
    }
    return out;
  }

  function filterRows(rawRows) {
    const q = state.q.trim().toLowerCase();
    const out = [];
    for (const raw of rawRows) {
      const r = Array.isArray(raw) ? unpack(raw) : raw;
      if (state.dir !== "all" && r.dir !== state.dir) continue;
      if (state.window === "last" && !r.lastClose) continue;
      if ((r.mc ?? 0) < state.minMcap) continue;
      if (state.sector && r.sec !== state.sector) continue;
      if (state.stillValid && !r.stillValid) continue;
      if (q && !r.t.toLowerCase().includes(q) && !r.n.toLowerCase().includes(q)) continue;
      out.push(r);
    }
    return out;
  }

  function renderBox(el) {
    const group = el.dataset.group;
    const tf = el.dataset.tf;
    const key = `${group}:${tf}`;
    const meta = TF_META[tf];
    const rawRows = state.data?.boxes?.[group]?.[tf] || [];
    const filtered = sortRows(filterRows(rawRows), state.sortBy[key]);
    const excl = state.data?.filteredByTmeo?.[group]?.[tf] ?? 0;
    const closeLabel = state.data?.marketClosedToday ? "TODAY" : "LAST CLOSE";

    const rowsHtml = filtered.length
      ? filtered
          .map((r) => {
            const tvSym = r.t.replace("-", ".");
            const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym)}&interval=${meta.tvInt}`;
            const chgCls = r.chg > 0 ? "pos" : r.chg < 0 ? "neg" : "muted";
            const dirTag = r.dir === "U"
              ? '<span class="dir-tag dir-up">&#9650; UP</span>'
              : '<span class="dir-tag dir-dn">&#9660; DN</span>';
            const tmeoCls = Math.abs(r.tmeo) >= 28 ? "tmeo-pill near" : "tmeo-pill";
            const tip = `HA Cross ${r.dir === "U" ? "UP" : "DOWN"} | Cross TMEO: ${r.tmeo} | Current TMEO: ${r.tmeoNow ?? "—"} | EMA65: ${r.e65} | EMA300: ${r.e300} | ${r.sec}`;
            return `<tr>
              <td>
                <div class="sym-cell">
                  <div class="sym-row">
                    <a class="sym-link" href="${tvUrl}" target="_blank" rel="noopener">${esc(r.t)}</a>
                    ${dirTag}
                    ${r.lastClose ? `<span class="close-tag">${closeLabel}</span>` : ""}
                  </div>
                  <span class="sym-name" title="${esc(r.n)} · ${esc(r.sec)}">${esc(r.n)}</span>
                </div>
              </td>
              <td class="r num mono">
                <div>${fmtPrice(r.p)}</div>
                <div class="${chgCls}" style="font-size:10.5px">${fmtChg(r.chg)}</div>
              </td>
              <td class="r num mono muted">${fmtMcap(r.mc)}</td>
              <td class="r num" title="${esc(tip)}"><span class="${tmeoCls}">${r.tmeo.toFixed(1)}</span></td>
              <td class="r time-cell">${esc(r.at.slice(5))}</td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="5" class="empty">No matching crosses on ${meta.label}</td></tr>`;

    el.innerHTML = `
      <div class="box-head">
        <div class="box-title-wrap">
          <span class="tf-badge">${meta.label}</span>
          <span class="count-badge">${filtered.length}</span>
          <span class="box-sub" title="Crosses excluded because TMEO > +36 (Up) or < -36 (Down)">${excl} TMEO excl</span>
        </div>
        <select class="box-sort" aria-label="Sort ${meta.label}">
          <option value="recent"${state.sortBy[key] === "recent" ? " selected" : ""}>Recent</option>
          <option value="mcap"${state.sortBy[key] === "mcap" ? " selected" : ""}>MCap</option>
          <option value="tmeo"${state.sortBy[key] === "tmeo" ? " selected" : ""}>Mid TMEO</option>
          <option value="chg"${state.sortBy[key] === "chg" ? " selected" : ""}>1D %</option>
        </select>
      </div>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Stock</th>
              <th class="r">Price</th>
              <th class="r">MCap</th>
              <th class="r">TMEO</th>
              <th class="r">Cross (ET)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>`;

    el.querySelector(".box-sort").addEventListener("change", (e) => {
      state.sortBy[key] = e.target.value;
      renderBox(el);
    });
  }

  function renderAll() {
    if (!state.data) return;
    let shownU = 0, shownD = 0;
    document.querySelectorAll(".box[data-group]").forEach((el) => {
      renderBox(el);
      const rows = filterRows(state.data.boxes?.[el.dataset.group]?.[el.dataset.tf] || []);
      for (const r of rows) if (r.dir === "U") shownU++; else shownD++;
    });
    const totalExcl = Object.values(state.data.filteredByTmeo || {}).reduce(
      (s, g) => s + Object.values(g).reduce((a, b) => a + b, 0),
      0
    );
    document.getElementById("ruleSummary").innerHTML =
      `<span><strong>${shownU + shownD}</strong> shown (<span class="pos">&#9650;${shownU}</span> / <span class="neg">&#9660;${shownD}</span>) &middot; <strong>${totalExcl}</strong> blocked by TMEO</span>`;
  }

  function populateSectors(data) {
    const secs = new Set();
    for (const g of Object.values(data.boxes || {})) {
      for (const rows of Object.values(g)) {
        for (const r of rows) {
          const sec = Array.isArray(r) ? r[3] : r.sec;
          if (sec) secs.add(sec);
        }
      }
    }
    const sel = document.getElementById("sectorSel");
    const prev = sel.value;
    sel.innerHTML = '<option value="">All Sectors</option>';
    [...secs].sort().forEach((s) => {
      const opt = document.createElement("option");
      opt.value = s;
      opt.textContent = s;
      sel.appendChild(opt);
    });
    if (secs.has(prev)) sel.value = prev;
  }

  function applyData(data, sourceTag = "") {
    state.data = data;
    const sc = data.scanned || {};
    document.getElementById("metaLine").textContent =
      `${data.universeCount?.toLocaleString() ?? "?"} stocks (≥$${data.minMarketCapM ?? 500}M) · 1D:${sc["1d"] ?? 0} / 1H:${sc["1h"] ?? 0} / 4H:${sc["4h"] ?? 0}`;

    const btnLast = document.getElementById("winLast");
    btnLast.textContent = data.marketClosedToday
      ? `Today (${data.latestClosedDate.slice(5)})`
      : `Last Close (${data.latestClosedDate.slice(5)})`;

    const sText = document.getElementById("sessionText");
    const sPill = document.getElementById("sessionPill");
    if (data.marketClosedToday) {
      sText.innerHTML = `Closed US sessions: <strong>${data.weekStart} &rarr; ${data.latestClosedDate}</strong> (today&rsquo;s regular close included).`;
      sPill.textContent = "POST-CLOSE READY";
      sPill.className = "closed-pill ok";
    } else {
      sText.innerHTML = `Closed US sessions: <strong>${data.weekStart} &rarr; ${data.latestClosedDate}</strong> &mdash; today (${esc(data.todayET || "live")}) is excluded until 16:00 ET market close.`;
      sPill.textContent = "LIVE DAY EXCLUDED";
      sPill.className = "closed-pill";
    }

    document.getElementById("footRight").textContent =
      `Updated ${data.generatedAt?.replace("T", " ").replace("Z", " UTC") ?? ""}${sourceTag ? " (" + sourceTag + ")" : ""} · Not investment advice.`;
    populateSectors(data);
    renderAll();
  }

  // Bind filter controls
  const setDir = (d) => {
    state.dir = d;
    document.getElementById("dirAll").className = d === "all" ? "active" : "";
    document.getElementById("dirUp").className = d === "U" ? "active-up" : "";
    document.getElementById("dirDn").className = d === "D" ? "active-dn" : "";
    renderAll();
  };
  document.getElementById("dirAll").addEventListener("click", () => setDir("all"));
  document.getElementById("dirUp").addEventListener("click", () => setDir("U"));
  document.getElementById("dirDn").addEventListener("click", () => setDir("D"));

  const btnWeek = document.getElementById("winWeek");
  const btnLast = document.getElementById("winLast");
  btnWeek.addEventListener("click", () => {
    state.window = "week";
    btnWeek.classList.add("active");
    btnLast.classList.remove("active");
    renderAll();
  });
  btnLast.addEventListener("click", () => {
    state.window = "last";
    btnLast.classList.add("active");
    btnWeek.classList.remove("active");
    renderAll();
  });
  document.getElementById("searchBox").addEventListener("input", (e) => { state.q = e.target.value; renderAll(); });
  document.getElementById("sectorSel").addEventListener("change", (e) => { state.sector = e.target.value; renderAll(); });
  document.getElementById("mcapSel").addEventListener("change", (e) => { state.minMcap = Number(e.target.value); renderAll(); });
  document.getElementById("stillValidChk").addEventListener("change", (e) => { state.stillValid = e.target.checked; renderAll(); });

  // On-Demand Live Analysis (chunked serverless batch scan with live progress & ETA)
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
    liveCounts.textContent = "Resolving closed US market session & stock universe...";

    const tStart = Date.now();
    const tickTimer = setInterval(() => {
      pElapsed.textContent = fmtDur((Date.now() - tStart) / 1000);
    }, 500);

    try {
      // 1. Resolve strictly closed US session from /api/session
      modalSub.textContent = "Checking latest closed US market session (after 16:00 ET)...";
      const sessResp = await fetch("/api/session", { cache: "no-store", signal: ac.signal });
      if (!sessResp.ok) throw new Error(`Session check failed (${sessResp.status})`);
      const sess = await sessResp.json();

      // 2. Load compact universe.json (>= $500M stocks)
      modalSub.textContent = `Closed through ${sess.latestClosedDate} (week ${sess.weekStart}) · Loading stock list...`;
      let universe = null;
      for (const u of [`${DATA_BRANCH}/universe.json`, "./universe.json"]) {
        try {
          const r = await fetch(u, { cache: "no-store", signal: ac.signal });
          if (r.ok) {
            const parsed = await r.json();
            if (Array.isArray(parsed) && parsed.length > 500) { universe = parsed; break; }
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
        `Scanning ${total.toLocaleString()} stocks ≥ $500M · Closed through ${sess.latestClosedDate}` +
        (sess.marketClosedToday ? " (post-close)" : " (live day excluded)");

      const both = { "1h": [], "4h": [], "1d": [] };
      const ema65 = { "1h": [], "4h": [], "1d": [] };
      const scanned = { "1h": 0, "4h": 0, "1d": 0 };
      const filtBoth = { "1h": 0, "4h": 0, "1d": 0 };
      const filt65 = { "1h": 0, "4h": 0, "1d": 0 };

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
        pEta.textContent = doneStocks >= total ? "Finalizing..." : `~${fmtDur(remSec)}`;
        liveCounts.innerHTML =
          `65 &amp; 300 EMA: 1H <b>${both["1h"].length}</b> &middot; 4H <b>${both["4h"].length}</b> &middot; 1D <b>${both["1d"].length}</b><br>` +
          `65 EMA Only: &nbsp;&nbsp;1H <b>${ema65["1h"].length}</b> &middot; 4H <b>${ema65["4h"].length}</b> &middot; 1D <b>${ema65["1d"].length}</b>`;
      }

      async function worker() {
        while (cursor < batches.length) {
          if (ac.signal.aborted) return;
          const chunk = batches[cursor++];
          const res = await fetchBatch(chunk);
          if (ac.signal.aborted) return;
          for (const tf of ["1h", "4h", "1d"]) {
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
        rows.sort((a, b) => b[6] - a[6] || String(b[5]).localeCompare(String(a[5])) || b[2] - a[2]);
      for (const tf of ["1h", "4h", "1d"]) {
        sortCompact(both[tf]);
        sortCompact(ema65[tf]);
      }

      const payload = {
        v: 5,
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

      try { localStorage.setItem(CACHE_KEY, JSON.stringify(payload)); } catch {}
      applyData(payload, `live scan in ${fmtDur((Date.now() - tStart) / 1000)}`);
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

  async function init() {
    let best = null;
    const consider = (d, tag) => {
      if (!d || d.v !== 5) return;
      if (!best || (d.generatedAt || "") > (best.data.generatedAt || "")) {
        best = { data: d, tag };
        applyData(d, tag);
      }
    };

    // 1. Check browser cache from a previous live on-demand scan
    try {
      const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      consider(cached, "cached live scan");
    } catch {}

    // 2. Load bundled screener_data.json
    try {
      const r = await fetch("./screener_data.json", { cache: "no-store" });
      if (r.ok) consider(await r.json(), "");
    } catch {}

    // 3. Upgrade if GitHub Actions data branch has a newer post-close snapshot
    try {
      const r = await fetch(`${DATA_BRANCH}/screener_data.json`, { cache: "no-store" });
      if (r.ok) consider(await r.json(), "auto-refresh");
    } catch {}

    if (!state.data) {
      document.getElementById("metaLine").textContent = "No snapshot yet — click Run Live Analysis";
    }
  }

  init();
})();
