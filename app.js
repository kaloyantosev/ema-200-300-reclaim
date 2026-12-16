(() => {
  const DATA_BRANCH_URL =
    "https://raw.githubusercontent.com/kaloyantosev/ema-200-300-reclaim/data/screener_data.json";
  const LOCAL_URL = "./screener_data.json";

  const TF_META = {
    "1h": { label: "1 Hour", short: "1H", tvInt: "60" },
    "4h": { label: "4 Hour", short: "4H", tvInt: "240" },
    "1d": { label: "Daily", short: "1D", tvInt: "D" },
  };

  const state = {
    data: null,
    window: "week", // "week" | "today"
    q: "",
    sector: "",
    minMcap: 500,
    stillAbove: false,
    sortBy: {
      "both:1h": "recent",
      "both:4h": "recent",
      "both:1d": "recent",
      "ema65_only:1h": "recent",
      "ema65_only:4h": "recent",
      "ema65_only:1d": "recent",
    },
  };

  // Theme toggle
  const root = document.documentElement;
  const savedTheme = localStorage.getItem("theme");
  if (savedTheme === "dark" || savedTheme === "light") {
    root.setAttribute("data-theme", savedTheme);
  }
  document.getElementById("themeBtn").addEventListener("click", () => {
    const cur =
      root.getAttribute("data-theme") ||
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    localStorage.setItem("theme", next);
  });

  // Formatting helpers
  const fmtMcap = (m) => {
    if (m == null) return "—";
    if (m >= 1000) return `$${(m / 1000).toFixed(m >= 10000 ? 0 : 1)}B`;
    return `$${Math.round(m)}M`;
  };
  const fmtPrice = (p) => (p == null ? "—" : `$${p < 10 ? p.toFixed(2) : p.toFixed(2)}`);
  const fmtChg = (c) => {
    if (c == null) return "—";
    const sign = c > 0 ? "+" : "";
    return `${sign}${c.toFixed(1)}%`;
  };
  const fmtTime = (at, tf) => {
    if (!at) return "—";
    // YYYY-MM-DD or YYYY-MM-DD HH:MM -> MM-DD HH:MM / MM-DD
    return tf === "1d" ? at.slice(5) : at.slice(5);
  };
  const esc = (s) =>
    String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  function sortRows(rows, mode) {
    const out = rows.slice();
    if (mode === "mcap") {
      out.sort((a, b) => (b.mc ?? 0) - (a.mc ?? 0));
    } else if (mode === "tmeo") {
      out.sort((a, b) => (a.tmeo ?? 999) - (b.tmeo ?? 999));
    } else if (mode === "chg") {
      out.sort((a, b) => (b.chg ?? -999) - (a.chg ?? -999));
    } else {
      // recent: today first, then latest timestamp, then market cap
      out.sort(
        (a, b) =>
          (b.today ? 1 : 0) - (a.today ? 1 : 0) ||
          String(b.at).localeCompare(String(a.at)) ||
          (b.mc ?? 0) - (a.mc ?? 0)
      );
    }
    return out;
  }

  function filterRows(rows) {
    const q = state.q.trim().toLowerCase();
    return rows.filter((r) => {
      if (state.window === "today" && !r.today) return false;
      if ((r.mc ?? 0) < state.minMcap) return false;
      if (state.sector && r.sec !== state.sector) return false;
      if (state.stillAbove && !r.stillAbove) return false;
      if (q && !r.t.toLowerCase().includes(q) && !r.n.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function renderBox(el) {
    const group = el.dataset.group;
    const tf = el.dataset.tf;
    const key = `${group}:${tf}`;
    const meta = TF_META[tf];
    const rawRows = state.data?.boxes?.[group]?.[tf] || [];
    const filtered = sortRows(filterRows(rawRows), state.sortBy[key]);
    const excl = state.data?.filteredByTmeo?.[group]?.[tf] ?? 0;

    const rowsHtml = filtered.length
      ? filtered
          .map((r) => {
            const tvSym = r.t.replace("-", ".");
            const tvUrl = `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(tvSym)}&interval=${meta.tvInt}`;
            const chgCls = r.chg > 0 ? "pos" : r.chg < 0 ? "neg" : "muted";
            const tmeoCls = r.tmeo >= 30 ? "tmeo-pill near" : "tmeo-pill";
            const tip = `Cross TMEO: ${r.tmeo} | Current TMEO: ${r.tmeoNow ?? "—"} | EMA65: ${r.e65} | EMA300: ${r.e300} | ${r.sec}`;
            return `<tr>
              <td>
                <div class="sym-cell">
                  <div class="sym-row">
                    <a class="sym-link" href="${tvUrl}" target="_blank" rel="noopener">${esc(r.t)}</a>
                    ${r.today ? '<span class="today-tag">TODAY</span>' : ""}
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
              <td class="r time-cell">${esc(fmtTime(r.at, tf))}</td>
            </tr>`;
          })
          .join("")
      : `<tr><td colspan="5" class="empty">No matching stocks on ${meta.label}</td></tr>`;

    el.innerHTML = `
      <div class="box-head">
        <div class="box-title-wrap">
          <span class="tf-badge">${meta.label}</span>
          <span class="count-badge">${filtered.length}</span>
          <span class="box-sub" title="Crosses rejected because TMEO > 40">${excl} &gt;40 excl</span>
        </div>
        <select class="box-sort" data-key="${key}" aria-label="Sort ${meta.label}">
          <option value="recent"${state.sortBy[key] === "recent" ? " selected" : ""}>Recent</option>
          <option value="mcap"${state.sortBy[key] === "mcap" ? " selected" : ""}>MCap</option>
          <option value="tmeo"${state.sortBy[key] === "tmeo" ? " selected" : ""}>Low TMEO</option>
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
              <th class="r">Cross</th>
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
    document.querySelectorAll(".box[data-group]").forEach(renderBox);

    const d = state.data;
    const totalShown = [...document.querySelectorAll(".box[data-group]")].reduce((acc, el) => {
      return acc + filterRows(d.boxes?.[el.dataset.group]?.[el.dataset.tf] || []).length;
    }, 0);
    const totalExcl = Object.values(d.filteredByTmeo || {}).reduce(
      (s, g) => s + Object.values(g).reduce((a, b) => a + b, 0),
      0
    );
    document.getElementById("ruleSummary").innerHTML =
      `<span><strong>${totalShown}</strong> shown &middot; <strong>${totalExcl}</strong> blocked (TMEO &gt; 40)</span>`;
  }

  function populateSectors(data) {
    const secs = new Set();
    for (const g of Object.values(data.boxes || {})) {
      for (const rows of Object.values(g)) {
        for (const r of rows) if (r.sec) secs.add(r.sec);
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

  function applyData(data) {
    state.data = data;
    const sc = data.scanned || {};
    document.getElementById("metaLine").textContent =
      `Scanned ${data.universeCount?.toLocaleString() ?? "?"} stocks (≥$${data.minMarketCapM ?? 500}M) · 1D:${sc["1d"] ?? 0} / 1H:${sc["1h"] ?? 0} / 4H:${sc["4h"] ?? 0} · Week of ${data.weekStart} · Latest ${data.latestDate}`;
    document.getElementById("footRight").textContent =
      `Updated ${data.generatedAt?.replace("T", " ").replace("Z", " UTC") ?? ""} · Not investment advice.`;
    populateSectors(data);
    renderAll();
  }

  // Bind controls
  const btnWeek = document.getElementById("winWeek");
  const btnToday = document.getElementById("winToday");
  btnWeek.addEventListener("click", () => {
    state.window = "week";
    btnWeek.classList.add("active");
    btnToday.classList.remove("active");
    renderAll();
  });
  btnToday.addEventListener("click", () => {
    state.window = "today";
    btnToday.classList.add("active");
    btnWeek.classList.remove("active");
    renderAll();
  });
  document.getElementById("searchBox").addEventListener("input", (e) => {
    state.q = e.target.value;
    renderAll();
  });
  document.getElementById("sectorSel").addEventListener("change", (e) => {
    state.sector = e.target.value;
    renderAll();
  });
  document.getElementById("mcapSel").addEventListener("change", (e) => {
    state.minMcap = Number(e.target.value);
    renderAll();
  });
  document.getElementById("stillAboveChk").addEventListener("change", (e) => {
    state.stillAbove = e.target.checked;
    renderAll();
  });

  async function init() {
    let localData = null;
    try {
      const r = await fetch(LOCAL_URL, { cache: "no-store" });
      if (r.ok) localData = await r.json();
    } catch {}
    if (localData) applyData(localData);

    // Check data branch for a newer scheduled GitHub Actions scan
    try {
      const r = await fetch(DATA_BRANCH_URL, { cache: "no-store" });
      if (r.ok) {
        const remoteData = await r.json();
        if (!localData || (remoteData.generatedAt && remoteData.generatedAt > (localData.generatedAt || ""))) {
          applyData(remoteData);
        }
      }
    } catch {}

    if (!state.data) {
      document.getElementById("metaLine").textContent = "Failed to load screener_data.json";
    }
  }

  init();
})();
