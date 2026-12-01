/* =========================================================
   NSE 500 Charts — app.js
   Pure jQuery + Lightweight Charts. No build step required.
   ========================================================= */

(function () {
  "use strict";

  /* ---------------------------------------------------------
     0. Config
     --------------------------------------------------------- */

  // Chart data and quote metadata are fetched through the HomeController
  // proxy endpoint, which calls Yahoo Finance server-side and avoids CORS.
  const CONTROLLER_PROXY = "/api/chart-data";
  const QUOTE_PROXY = "/api/quote-data";

  // Timeframes are generic keys — what interval/range string each maps to
  // is entirely up to the active data source (see datasources.js), not
  // hardcoded here. This is the app depending on an abstraction rather
  // than a specific provider's API shape.
  const TIMEFRAMES = [
    { key: "D", label: "Daily" },
    { key: "W", label: "Weekly" },
    { key: "M", label: "Monthly" },
    { key: "H", label: "1 Hour" }
  ];

  const SMA_PERIOD = 5;
  const MIN_HIT_RATE_ANALYSIS_BARS = 151;
  const RELATIVE_VOLUME_ICON = "▂▅█";
  const RSI_PERIOD = 14;
  const MFI_PERIOD = 14;
  const MACD_FAST = 12, MACD_SLOW = 26, MACD_SIGNAL = 9;
  const SUPER_TREND_MULTIPLIER = 3;
  const MAX_RECENT_HIGH_MONTHS = 60;
  const DEFAULT_CHART_SETTINGS = {
    barCount: 90,
    rsiEnabled: false,
    macdEnabled: false,
    mfiEnabled: false,
    supertrendEnabled: false,
    supertrendPeriod: 5
  };

  const NIFTY_STOCK = { s: "^NSEI", n: "Nifty 50 Index", i: "Index" };
  const SETTINGS_KEY = "nseCharts.settings";
  const INVALID_SYMBOLS = new Set(["DUMMYHEG"]);
  const SYNC_STORE_KEY = "nseCharts.symbolSync";
  const DEFAULT_SETTINGS = {
    theme: "light",
    density: "compact",
    priceDecimals: 0,
    axisMode: "price", // "price" (default) | "percent" change
    percentBase: "current", // % axis base: "current" (last close = 0%) | "first" (first visible bar = 0%)
    xAxisLabelsEnabled: false,
    yAxisLabelsEnabled: true,
    analysisPoints: 180, // history depth used for win-rate/analysis (display still shows barCount)
    smaEnabled: true,
    volumeProfileEnabled: true,
    volumeProfileBins: 24,
    chartSettings: {
      D: {},
      W: {},
      M: {},
      H: {}
    },
    patternsEnabled: false,
    winRateHeaderValuesEnabled: true,
    winRateChartLinesEnabled: false,
    chartColumns: 0, // "0" = responsive (web 2 / mobile 1) | "1".."4" = forced columns
    chartHeight: 0, // "0" = fit available height; positive values set each chart panel height in pixels (minimum 100)
    autoLoadNifty: true,
    rememberSelectedSymbol: true,
    indexUniverse: "nifty500",
    sortMode: "change", // "change" | "momentum" | "volume" | "symbol" | "sector"
    filters: {
      changeEnabled: false,
      changeOperator: "gt",
      changeValue: 0,
      highEnabled: false,
      highSource: "allTimeHigh",
      highPercent: 1,
      recentHighEnabled: false,
      recentHighSource: "allTimeHigh",
      recentHighMonths: 6,
      breakoutEnabled: false,
      breakoutProbability: 60,
      aboveSma: { D: false, W: false, M: false }
    },
    signalMode: [], // [] means all; otherwise an array of selected signal categories
    dataSource: "yahoo", // see datasources.js — the only currently-functional free source
    visible: { M: true, W: true, D: true, H: false },
    lastSelectedSymbol: null
  };

  /* ---------------------------------------------------------
     1. State
     --------------------------------------------------------- */

  let STOCKS = [];
  let filtered = [];
  let activeIndex = -1;
  let quoteCache = {};
  let syncStore = loadSyncStore();
  let syncInProgress = false;
  let syncStopRequested = false;
  let weeklySmaSyncPending = false;
  let universeSyncPending = false;
  let universeRequestId = 0;
  const syncAbortControllers = new Set();
  const charts = {};       // tfKey -> { chart, series, volSeries, smaSeries, rsiSeries, mfiSeries, macdLine, macdSignal, macdHist }
  const candleCache = {};  // tfKey -> full (unsliced) candle array for the current symbol
  const candleCacheRange = {}; // tfKey -> Yahoo range string used to fetch the current candleCache
  const candleMetaCache = {}; // tfKey -> Yahoo meta info for the current symbol
  const activeFetches = {}; // tfKey -> { controllers, symbol } for the in-flight request, so it can be cancelled
  let currentStock = null; // the stock object currently loaded across all panels
  let SETTINGS = loadSettings();
  let resizeObserver = null;
  let activeView = "stocks";

  /* ---------------------------------------------------------
     2. Boot
     --------------------------------------------------------- */

  $(function () {
    applyTheme(SETTINGS.theme);
    applyDensity(SETTINGS.density);
    buildChartPanels();
    bindSettingsUI();
    bindFilterUI();
    bindGlobalUI();
    updateGridLayout();

    // Stock list is embedded via stocks.js (window.STOCKS_DATA) rather than
    // fetched with AJAX, so this works straight off disk (file://) with no
    // local server required.
    $("#sortSelect").val(SETTINGS.sortMode || "change");
    $("#indexSelect").val(SETTINGS.indexUniverse || "nifty500");
    updateIndexNavigation();
    bindSignalValues();
    updateFilterUI();
    $("#chartColumnsSelect").val(String(SETTINGS.chartColumns || 0));
    const fallbackData = window.STOCKS_DATA || [];
    try {
      if (!window.matchMedia("(max-width: 760px)").matches &&
          localStorage.getItem("sc.sidebarHidden") === "1") {
        $("#app").addClass("sidebar-hidden");
      }
    } catch (err) { /* storage may be unavailable */ }
    loadStockList(fallbackData);
  });

  async function loadStockList(fallbackData) {
    const index = $("#indexSelect").val() || "nifty500";
    const requestId = ++universeRequestId;
    let data = fallbackData;
    try {
      data = await fetchIndexSymbols(index);
      $("#indexLoadStatus").text(`${$("#indexSelect option:selected").text()}: ${data.length} constituents`);
    } catch (error) {
      if (index !== "nifty500") {
        $("#indexSelect").val("nifty500");
        updateIndexNavigation();
        SETTINGS.indexUniverse = "nifty500";
        saveSettings();
        $("#indexLoadStatus").text(`Could not load ${$("#indexSelect option[value='" + index + "']").text()}; using NIFTY 500.`);
      } else if (data.length) {
        $("#indexLoadStatus").text("Live NIFTY 500 list unavailable; using the built-in list.");
      } else {
        $("#indexLoadStatus").text("Could not load the selected index constituents.");
      }
    }
    if (requestId !== universeRequestId) return;

    if (!data.length) {
      $("#stockList").html(
        `<div class="empty-hint">Stock list not found.<br>Make sure stocks.js is loaded before app.js in index.html.</div>`
      );
      if (SETTINGS.autoLoadNifty) selectNifty();
      return;
    }

    STOCKS = data.filter((stock) => stock && !INVALID_SYMBOLS.has(String(stock.s || "").trim().toUpperCase()));
    updateMarketBreadth();
    renderList(STOCKS, "", true);
    refreshFilteredList();
    syncPendingSymbols(STOCKS);

    if (SETTINGS.rememberSelectedSymbol && SETTINGS.lastSelectedSymbol) {
      restoreSavedSelection();
    } else if (SETTINGS.autoLoadNifty) {
      selectNifty();
    }
  }

  async function fetchIndexSymbols(index) {
    const response = await fetch(`/api/index-symbols?index=${encodeURIComponent(index)}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`Index request failed (${response.status})`);
    const symbols = await response.json();
    if (!Array.isArray(symbols) || !symbols.length) throw new Error("The index returned no constituents");
    return symbols;
  }

  function updateIndexNavigation() {
    const select = $("#indexSelect");
    const selectedIndex = select.prop("selectedIndex");
    const disabled = select.prop("disabled");
    $("#previousIndexBtn").prop("disabled", disabled || selectedIndex <= 0);
    $("#nextIndexBtn").prop("disabled", disabled || selectedIndex >= select[0].options.length - 1);
  }

  function navigateIndex(direction) {
    const select = $("#indexSelect");
    const nextIndex = select.prop("selectedIndex") + direction;
    if (nextIndex < 0 || nextIndex >= select[0].options.length) return;
    select.prop("selectedIndex", nextIndex).trigger("change");
  }

  async function changeIndexUniverse(index) {
    const previousIndex = SETTINGS.indexUniverse || "nifty500";
    const previousView = activeView;
    const requestId = ++universeRequestId;
    $("#indexSelect").prop("disabled", true);
    updateIndexNavigation();
    $("#indexLoadStatus").text(`Loading ${$("#indexSelect option:selected").text()}…`);
    try {
      const stocks = await fetchIndexSymbols(index);
      if (requestId !== universeRequestId) return;
      SETTINGS.indexUniverse = index;
      saveSettings();
      STOCKS = stocks.filter((stock) => stock && !INVALID_SYMBOLS.has(String(stock.s || "").trim().toUpperCase()));
      updateMarketBreadth();
      $("#indexLoadStatus").text(`${$("#indexSelect option:selected").text()}: ${STOCKS.length} constituents`);
      renderList(STOCKS, "", true);
      refreshFilteredList();
      if (syncInProgress) {
        universeSyncPending = true;
        syncStopRequested = true;
      } else {
        syncPendingSymbols(STOCKS);
      }
      if (filtered.length) selectByFilteredIndex(0);
      if (previousView !== "stocks") setActiveView(previousView);
    } catch (error) {
      if (requestId !== universeRequestId) return;
      $("#indexSelect").val(previousIndex);
      updateIndexNavigation();
      $("#indexLoadStatus").text(`Could not load ${$("#indexSelect option:selected").text()}; kept the previous index.`);
    } finally {
      if (requestId === universeRequestId) {
        $("#indexSelect").prop("disabled", false);
        updateIndexNavigation();
      }
    }
  }

  /* ---------------------------------------------------------
     3. Sidebar list
     --------------------------------------------------------- */

  function canAddCustomSymbol(query) {
    const symbol = String(query || "").trim().toUpperCase();
    const knownStocks = STOCKS.concat(Array.isArray(window.STOCKS_DATA) ? window.STOCKS_DATA : []);
    return symbol.length >= 3 &&
      !INVALID_SYMBOLS.has(symbol) &&
      !knownStocks.some((stock) => String(stock.s || "").trim().toUpperCase() === symbol);
  }

  function renderList(list, query, resetScroll = false) {
    const $list = $("#stockList");
    const scrollTop = resetScroll ? 0 : $list.scrollTop();
    const canAdd = canAddCustomSymbol(query);
    $("#addSymbolBtn").toggleClass("visible", !list.length && canAdd);
    if (!list.length) {
      $list.html(
        query
          ? query.length < 3
            ? `<div class="empty-hint">Type at least 3 characters to add a ticker.</div>`
            : canAdd
              ? `<div class="empty-hint">No match for <b>${escapeHtml(query)}</b>.<br>Click <b class="add-glyph">+</b> to add it as a ticker symbol.</div>`
              : `<div class="empty-hint">No match for <b>${escapeHtml(query)}</b>.</div>`
          : `<div class="empty-hint">No symbols match your search.</div>`
      );
      $list.scrollTop(scrollTop);
      return;
    }
    const rows = list.map((s, i) => rowHtml(s, i));
    $list.html(rows.join(""));
    $list.scrollTop(scrollTop);
  }

  function rowHtml(s, i) {
    const meta = getQuoteMeta(s);
    const syncStatus = getSyncStatus(s.s);
    const badge = syncStatus === "not-found"
      ? `<span class="not-found-mark" title="Symbol not found">X</span>`
      : meta && Number.isFinite(meta.changePct)
      ? `<span class="move-pill ${meta.changePct > 0 ? "up" : meta.changePct < 0 ? "down" : "flat"}">${fmtPercent(meta.changePct)}</span>`
      : "";
    const relativeVolume = meta && Number.isFinite(meta.relativeVolume20d)
      ? `<span class="volume-pill" title="Latest daily volume divided by the average volume of the previous 20 sessions">${meta.relativeVolume20d.toFixed(1)}x</span>`
      : "";
    const breakout = SETTINGS.filters.breakoutEnabled && window.StockPrediction &&
      typeof StockPrediction.getTrendlineBreakout === "function"
      ? StockPrediction.getTrendlineBreakout(s.s)
      : null;
    const breakoutBadge = breakout && breakout.breakout && breakout.probability !== null
      ? `<span class="breakout-pill" title="Historical next-day positive-close rate after ${breakout.samples} trend-line breakouts">↑ ${breakout.probability}%</span>`
      : "";
    return (
      `<div class="stock-row" data-idx="${i}" data-sym="${s.s}">` +
      `<span class="sym-wrap">` +
      `<span class="sym sync-${syncStatus}">${s.s}</span>` +
      `${badge}` +
      `${relativeVolume}` +
      `${breakoutBadge}` +
      `</span>` +
      `<span class="sector">${escapeHtml(s.i)}</span>` +
      `</div>`
    );
  }

  function getQuoteMeta(stock) {
    if (!stock) return null;
    return quoteCache[stock.s] || quoteCache[stock.s.toUpperCase()] || quoteCache[stock.s.toLowerCase()] || null;
  }

  function updateMarketBreadth() {
    let advances = 0;
    let declines = 0;
    let unchanged = 0;
    let quoted = 0;

    STOCKS.forEach((stock) => {
      const meta = getQuoteMeta(stock);
      if (!meta || !Number.isFinite(meta.changePct)) return;
      quoted++;
      if (meta.changePct > 0) advances++;
      else if (meta.changePct < 0) declines++;
      else unchanged++;
    });

    const total = advances + declines + unchanged;
    const ratio = !quoted ? "--" : declines ? `${(advances / declines).toFixed(2)}:1` : advances ? "All advancing" : "No declines";
    $("#breadthIndex").text($("#indexSelect option:selected").text());
    $("#breadthRatio").text(ratio);
    $("#breadthAdvances").text(advances);
    $("#breadthDeclines").text(declines);
    $("#breadthUnchanged").text(unchanged);
    $("#breadthAdvanceBar").css("width", total ? `${(advances / total) * 100}%` : "0%");
    $("#breadthDeclineBar").css("width", total ? `${(declines / total) * 100}%` : "0%");
    $("#breadthFlatBar").css("width", total ? `${(unchanged / total) * 100}%` : "0%");
    $("#headerBreadthAdvanceBar").css("width", total ? `${(advances / total) * 100}%` : "0%");
    $("#headerBreadthDeclineBar").css("width", total ? `${(declines / total) * 100}%` : "0%");
    $("#headerBreadthFlatBar").css("width", total ? `${(unchanged / total) * 100}%` : "0%");
    $("#breadthStatus").text(quoted ? `${quoted} of ${STOCKS.length} constituents have quote data` : "Waiting for quote data");
  }

  function applySort(list) {
    const mode = SETTINGS.sortMode || "change";
    const arr = list.slice();
    if (mode === "sector") {
      arr.sort((a, b) => a.i.localeCompare(b.i) || a.s.localeCompare(b.s));
    } else if (mode === "momentum") {
      arr.sort((a, b) => {
        const aM = stockMomentum(a);
        const bM = stockMomentum(b);
        if (aM !== null && bM !== null && aM !== bM) return bM - aM;
        if (aM === null && bM !== null) return 1;
        if (aM !== null && bM === null) return -1;
        return a.s.localeCompare(b.s);
      });
    } else if (mode === "volume") {
      arr.sort((a, b) => {
        const aVolume = getRelativeVolume(a);
        const bVolume = getRelativeVolume(b);
        if (aVolume !== null && bVolume !== null && aVolume !== bVolume) return bVolume - aVolume;
        if (aVolume === null && bVolume !== null) return 1;
        if (aVolume !== null && bVolume === null) return -1;
        return a.s.localeCompare(b.s);
      });
    } else if (mode === "change") {
      arr.sort((a, b) => {
        const aMeta = getQuoteMeta(a);
        const bMeta = getQuoteMeta(b);
        const aPct = aMeta && Number.isFinite(aMeta.changePct) ? aMeta.changePct : Number.NEGATIVE_INFINITY;
        const bPct = bMeta && Number.isFinite(bMeta.changePct) ? bMeta.changePct : Number.NEGATIVE_INFINITY;
        if (aPct !== bPct) return bPct - aPct;
        return a.s.localeCompare(b.s);
      });
    } else {
      arr.sort((a, b) => a.s.localeCompare(b.s)); // symbol (ticker), alphabetical
    }
    return arr;
  }

  // Strikes a balance between responsiveness and freshness: momentum comes
  // from the cached daily analysis, with the quote's daily change as a
  // fallback so rows stay reasonably ordered even before sync finishes.
  function stockMomentum(stock) {
    if (!window.StockPrediction || typeof StockPrediction.getMomentum !== "function") return null;
    return StockPrediction.getMomentum(stock.s, quoteCache);
  }

  function getRelativeVolume(stock) {
    const meta = getQuoteMeta(stock);
    return meta && Number.isFinite(meta.relativeVolume20d) ? meta.relativeVolume20d : null;
  }

  function relativeVolumeDescription(tfKey) {
    const timeframe = TIMEFRAMES.find((tf) => tf.key === tfKey);
    const label = timeframe ? timeframe.label.toLowerCase() : "chart";
    return `Latest ${label} volume divided by the average volume of the previous 20 ${label} bars`;
  }

  // Re-sorts whatever's currently filtered (keeps the active search intact),
  // re-renders, and keeps the currently-loaded symbol's highlight/position
  // in sync since its index within `filtered` may have moved.
  function resortList() {
    const currentSym = activeIndex >= 0 && filtered[activeIndex] ? filtered[activeIndex].s : null;
    filtered = applySort(filtered);
    renderList(filtered, $("#searchInput").val().trim());
    updateListMeta();
    activeIndex = currentSym ? filtered.findIndex((s) => s.s === currentSym) : -1;
    highlightActiveRow();
    updateNavButtons();
  }

  function escapeHtml(str) {
    return $("<div>").text(str || "").html();
  }

  function getSignalModes() {
    return Array.isArray(SETTINGS.signalMode) ? SETTINGS.signalMode : [];
  }

  function updateListMeta() {
    const total = STOCKS.length;
    const query = $("#searchInput").val().trim();
    const hasCriteria = query.length > 0 || activeFilterLabels().length > 0;
    $("#listMeta").text(hasCriteria ? `${filtered.length} of ${total}` : `${total} symbols`);
    updateSyncSummary();
  }

  function getWorkingDayKey(date) {
    const day = new Date(date);
    const weekday = day.getDay();
    if (weekday === 6) day.setDate(day.getDate() - 1);
    if (weekday === 0) day.setDate(day.getDate() - 2);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  }

  function loadSyncStore() {
    const today = getWorkingDayKey(new Date());
    try {
      const saved = JSON.parse(localStorage.getItem(SYNC_STORE_KEY) || "null");
      if (saved && saved.workingDay === today) {
        quoteCache = saved.quotes || {};
        return { workingDay: today, symbols: saved.symbols || {}, quotes: quoteCache };
      }
    } catch (e) { /* storage unavailable or invalid — start a fresh day */ }
    return { workingDay: today, symbols: {}, quotes: {} };
  }

  function saveSyncStore() {
    syncStore.quotes = quoteCache;
    try { localStorage.setItem(SYNC_STORE_KEY, JSON.stringify(syncStore)); }
    catch (e) { /* storage unavailable — syncing still works for this session */ }
  }

  function getSyncStatus(symbol) {
    ensureCurrentWorkingDay();
    return (syncStore.symbols[String(symbol).toUpperCase()] || {}).status || "pending";
  }

  function ensureCurrentWorkingDay() {
    const today = getWorkingDayKey(new Date());
    if (syncStore.workingDay === today) return;
    quoteCache = {};
    syncStore = { workingDay: today, symbols: {}, quotes: quoteCache };
    saveSyncStore();
  }

  function updateSyncSummary() {
    const total = STOCKS.length;
    const synced = STOCKS.filter((stock) => getSyncStatus(stock.s) === "synced").length;
    $("#syncSummary").text(total ? `${synced}/${total} synced` : "");
    $("#syncIndicator").toggleClass("visible", syncInProgress);
    $("#syncNowBtn, #syncPendingBtn").prop("disabled", syncInProgress || !total);
    $("#stopSyncBtn").prop("disabled", !syncInProgress);
  }

  function setSyncStatus(symbol, status, error) {
    syncStore.symbols[String(symbol).toUpperCase()] = {
      status,
      syncedAt: status === "synced" ? new Date().toISOString() : null,
      error: error || null
    };
    saveSyncStore();
  }

  // During a sync run the list is NOT re-rendered per symbol (that rebuilds
  // the whole table plus the analysis universe and starves the proxy queue).
  // Instead just flip the status class on the visible row so feedback stays
  // live; the full refresh happens once when the sync finishes.
  function updateRowSyncBadge(symbol, status) {
    const $sym = $(`.stock-row[data-sym="${symbol}"] .sym`);
    if (!$sym.length) return;
    $sym.attr("class", `sym sync-${status}`);
  }

  function matchesFilters(stock) {
    const filters = SETTINGS.filters;
    const active = filters.changeEnabled || filters.highEnabled || filters.recentHighEnabled || filters.breakoutEnabled ||
      filters.aboveSma.D || filters.aboveSma.W || filters.aboveSma.M;
    if (!active) return true;

    const meta = getQuoteMeta(stock);
    const needsQuoteMeta = filters.changeEnabled || filters.highEnabled || filters.recentHighEnabled ||
      filters.aboveSma.D || filters.aboveSma.W || filters.aboveSma.M;
    if (needsQuoteMeta && !meta) return false;
    if (filters.changeEnabled) {
      if (!Number.isFinite(meta.changePct)) return false;
      if (filters.changeOperator === "lt" ? meta.changePct >= filters.changeValue : meta.changePct <= filters.changeValue) return false;
    }
    if (filters.highEnabled) {
      const high = meta[filters.highSource];
      const price = meta.price;
      if (!Number.isFinite(high) || high <= 0 || !Number.isFinite(price) || price <= 0) return false;
      if (price < high * (1 - filters.highPercent / 100)) return false;
    }
    if (filters.recentHighEnabled) {
      if (meta.recentHighMonths !== filters.recentHighMonths) return false;
      const touched = filters.recentHighSource === "fiftyTwoWeekHigh"
        ? meta.recentFiftyTwoWeekHighTouch
        : meta.recentAllTimeHighTouch;
      if (touched !== true) return false;
    }
    if (filters.aboveSma.D && meta.aboveSma5 !== true) return false;
    if (filters.aboveSma.W && meta.aboveSma5Weekly !== true) return false;
    if (filters.aboveSma.M && meta.aboveSma5Monthly !== true) return false;
    if (filters.breakoutEnabled) {
      if (!window.StockPrediction || typeof StockPrediction.getTrendlineBreakout !== "function") return false;
      const breakout = StockPrediction.getTrendlineBreakout(stock.s);
      if (!breakout || !breakout.breakout || breakout.probability === null ||
          breakout.probability < filters.breakoutProbability) return false;
    }
    return true;
  }

  function matchesSignal(stock, signals) {
    if (!signals.length) return true;
    if (!window.StockPrediction || typeof StockPrediction.getSignal !== "function") return false;
    const expected = {
      signalBuy: "BUY / HOLD",
      signalWatch: "WATCH",
      signalAvoid: "AVOID"
    };
    return signals.some((signal) => StockPrediction.getSignal(stock.s, quoteCache) === expected[signal]);
  }

  function refreshFilteredList() {
    const q = $("#searchInput").val().trim().toUpperCase();
    const signals = getSignalModes();
    const searching = q.length >= 3;

    let next = searching
      ? STOCKS.concat(Array.isArray(window.STOCKS_DATA) ? window.STOCKS_DATA : [])
      : STOCKS;

    if (searching) {
      const seen = new Set();
      next = next.filter((stock) => {
        const symbol = String(stock.s || "").trim().toUpperCase();
        if (!symbol || seen.has(symbol)) return false;
        seen.add(symbol);
        return true;
      });
      next = next.filter((s) => s.s.toUpperCase().includes(q) || s.n.toUpperCase().includes(q));
    } else {
      next = next.filter(matchesFilters);
      if (signals.length) {
        next = next.filter((s) => matchesSignal(s, signals));
      }
    }

    filtered = applySort(next);
    filtered.forEach((stock) => { stock.syncStatus = getSyncStatus(stock.s); });
    updateMarketBreadth();
    renderList(filtered, q);
    updateListMeta();

    if (currentStock && filtered.some((s) => s.s === currentStock.s)) {
      activeIndex = filtered.findIndex((s) => s.s === currentStock.s);
    } else {
      activeIndex = -1;
    }

    highlightActiveRow(false);
    updateNavButtons();
    if (window.StockPrediction) StockPrediction.renderUniverse(filtered, quoteCache, currentStock);
  }

  $(document).on("click", ".stock-row", function () {
    const idx = parseInt($(this).data("idx"), 10);
    selectByFilteredIndex(idx, false);
    closeSidebarOnMobile();
  });

  let searchTimer = null;
  $("#searchInput").on("input", function () {
    const q = $(this).val().trim().toUpperCase();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      refreshFilteredList();
    }, 120);
  });

  $("#sortSelect").on("change", function () {
    SETTINGS.sortMode = $(this).val();
    saveSettings();
    resortList();
  });

  $("#signalAll").on("change", function () {
    if ($(this).prop("checked")) {
      $(".signal-option").prop("checked", false);
      SETTINGS.signalMode = [];
    } else {
      $(".signal-option").prop("checked", true);
      SETTINGS.signalMode = $(".signal-option").map(function () { return this.value; }).get();
    }
    saveSettings();
    updateFilterUI();
    refreshFilteredList();
  });

  $(".signal-option").on("change", function () {
    const signals = $(".signal-option:checked").map(function () { return this.value; }).get();
    SETTINGS.signalMode = signals;
    $("#signalAll").prop("checked", signals.length === 0 || signals.length === 3);
    saveSettings();
    updateFilterUI();
    refreshFilteredList();
  });

  // Enter: jump to the first match, or — if nothing matches the NSE 500
  // list — fetch whatever was typed directly as a raw ticker symbol.
  $("#searchInput").on("keydown", function (e) {
    if (e.key !== "Enter") return;
    const q = $(this).val().trim().toUpperCase();
    if (!q) return;
    if (filtered.length > 0) {
      selectByFilteredIndex(0);
    } else if (canAddCustomSymbol(q)) {
      loadCustomSymbol(q);
    }
  });

  // The editorial "+" shown only when the typed symbol isn't in the list:
  // clicking it adds the query as a raw ticker and loads its charts + analysis.
  $("#addSymbolBtn").on("click", function () {
    const q = $("#searchInput").val().trim().toUpperCase();
    if (!canAddCustomSymbol(q)) return;
    loadCustomSymbol(q);
    $(this).removeClass("visible");
  });

  /* ---------------------------------------------------------
     4. Selecting a symbol (click, next/prev, keyboard, pinned/custom)
     --------------------------------------------------------- */

  function selectByFilteredIndex(idx, ensureVisible = true) {
    if (idx < 0 || idx >= filtered.length) return;
    activeIndex = idx;
    const stock = filtered[idx];
    setAnalysisView(false);
    highlightActiveRow(ensureVisible);
    loadSymbol(stock);
    updateNavButtons();
  }

  function selectNifty() {
    activeIndex = -1;
    $(".stock-row, .pinned-row").removeClass("active");
    $("#pinnedNifty").addClass("active");
    setAnalysisView(false);
    loadSymbol(NIFTY_STOCK);
    updateNavButtons();
  }

  function loadCustomSymbol(q) {
    if (!canAddCustomSymbol(q)) return;
    activeIndex = -1;
    $(".stock-row, .pinned-row").removeClass("active");
    setAnalysisView(false);
    loadSymbol({ s: q, n: q, i: "Custom" });
    updateNavButtons();
  }

  $("#pinnedNifty").on("click", function () {
    selectNifty();
    closeSidebarOnMobile();
  });

  function highlightActiveRow(ensureVisible = true) {
    $(".stock-row, .pinned-row").removeClass("active");
    if (activeIndex >= 0 && filtered[activeIndex]) {
      const $row = $(`.stock-row[data-sym="${filtered[activeIndex].s}"]`);
      $row.addClass("active");
      if ($row.length && ensureVisible) {
        const $list = $("#stockList");
        const rowTop = $row.position().top + $list.scrollTop();
        const rowBottom = rowTop + $row.outerHeight();
        if (rowTop < $list.scrollTop() || rowBottom > $list.scrollTop() + $list.height()) {
          $list.scrollTop(rowTop - 40);
        }
      }
    }
  }

  function updateNavButtons() {
    $("#prevBtn").prop("disabled", activeIndex <= 0);
    $("#nextBtn").prop("disabled", activeIndex < 0 || activeIndex >= filtered.length - 1);
  }

  $("#nextBtn").on("click", () => selectByFilteredIndex(activeIndex + 1));
  $("#prevBtn").on("click", () => selectByFilteredIndex(activeIndex - 1));

  $(document).on("keydown", function (e) {
    if ($(e.target).is("input, textarea, select")) return;
    if (e.key === "ArrowDown") { e.preventDefault(); selectByFilteredIndex(activeIndex + 1 < 0 ? 0 : activeIndex + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); selectByFilteredIndex(activeIndex - 1); }
  });

  function restoreSavedSelection() {
    const saved = SETTINGS.lastSelectedSymbol;
    if (!saved || !saved.s) {
      if (SETTINGS.autoLoadNifty) selectNifty();
      return;
    }

    const savedSym = String(saved.s).toUpperCase();
    const match = STOCKS.find((stock) => String(stock.s).toUpperCase() === savedSym);
    if (match) {
      activeIndex = filtered.findIndex((stock) => String(stock.s).toUpperCase() === savedSym);
      loadSymbol(match);
      highlightActiveRow();
      updateNavButtons();
      return;
    }

    if (saved.s === "^NSEI" || saved.s === "NSEI") {
      selectNifty();
      return;
    }

    loadSymbol({ s: saved.s, n: saved.n || saved.s, i: saved.i || "Custom" });
    highlightActiveRow();
    updateNavButtons();
  }

  function rememberSelectedSymbol(stock) {
    if (!SETTINGS.rememberSelectedSymbol || !stock) return;
    SETTINGS.lastSelectedSymbol = { s: stock.s, n: stock.n, i: stock.i || "" };
    saveSettings();
  }

  $("#gridWrap").on("wheel", function (e) {
    if (!e.shiftKey) return;
    e.preventDefault();
    if (e.originalEvent.deltaY > 0) selectByFilteredIndex(activeIndex + 1 < 0 ? 0 : activeIndex + 1);
    else selectByFilteredIndex(activeIndex - 1);
  });

  $("#refreshBtn").on("click", function () {
    if (currentStock) {
      setSyncStatus(currentStock.s, "pending");
      syncSymbols([currentStock]).then(() => loadSymbol(currentStock));
    }
  });

  $("#chartColumnsSelect").on("change", function () {
    SETTINGS.chartColumns = parseInt($(this).val(), 10) || 0;
    saveSettings();
    updateGridLayout();
  });

  $("#chartHeightInput").on("change", function () {
    const value = $(this).val();
    const height = Number(value);
    SETTINGS.chartHeight = value === ""
      ? 0
      : Number.isFinite(height)
        ? Math.max(100, Math.floor(height))
        : 100;
    $(this).val(SETTINGS.chartHeight || "");
    saveSettings();
    updateGridLayout();
  });

  $("#xAxisLabelsToggle").on("change", function () {
    SETTINGS.xAxisLabelsEnabled = $(this).is(":checked");
    saveSettings();
    TIMEFRAMES.forEach((tf) => {
      const chartState = charts[tf.key];
      if (chartState) chartState.chart.applyOptions({ timeScale: { visible: SETTINGS.xAxisLabelsEnabled } });
    });
  });

  $("#yAxisLabelsToggle").on("change", function () {
    SETTINGS.yAxisLabelsEnabled = $(this).is(":checked");
    saveSettings();
    TIMEFRAMES.forEach((tf) => {
      const chartState = charts[tf.key];
      if (chartState) {
        chartState.series.priceScale().applyOptions({
          visible: SETTINGS.yAxisLabelsEnabled,
          borderVisible: SETTINGS.yAxisLabelsEnabled
        });
        drawVolumeProfile(tf.key);
      }
    });
  });

  $("#syncNowBtn").on("click", function () { syncSymbols(STOCKS); });
  $("#syncPendingBtn").on("click", function () { syncPendingSymbols(STOCKS); });
  $("#stopSyncBtn").on("click", function () {
    if (!syncInProgress) return;
    syncStopRequested = true;
    syncAbortControllers.forEach((controller) => controller.abort());
  });

  /* ---------------------------------------------------------
     5. Chart panel scaffolding (built once)
     --------------------------------------------------------- */

  function buildChartPanels() {
    const $grid = $("#chartGrid");
    TIMEFRAMES.forEach((tf) => {
      const panel = $(
        `<div class="chart-panel" data-tf="${tf.key}">` +
        `<div class="panel-head">` +
        `<div class="panel-head-left">` +
        `<span class="tf-chip ${tf.key}">${tf.key}</span>` +
        `<span class="panel-label">${tf.label}</span>` +
        `</div>` +
        `<div class="prediction-levels" aria-label="Entry, target, and stop-loss levels"></div>` +
        `</div>` +
        `<div class="chart-area">` +
        `<div class="chart-overlay chip-price" id="chip-price-${tf.key}"></div>` +
        `<div class="chart-overlay chip-volume" id="chip-volume-${tf.key}"></div>` +
        `<div class="chart-overlay chip-rsi" id="chip-rsi-${tf.key}"></div>` +
        `<div class="chart-overlay chip-mfi" id="chip-mfi-${tf.key}"></div>` +
        `<div class="chart-overlay chip-macd" id="chip-macd-${tf.key}"></div>` +
        `<div class="chart-canvas-host" id="host-${tf.key}"></div>` +
        `<canvas class="volume-profile-canvas" id="volume-profile-${tf.key}" aria-hidden="true"></canvas>` +
        `<canvas class="rsi-divergence-canvas" id="rsi-divergence-${tf.key}" aria-hidden="true"></canvas>` +
        `<div class="chart-tooltip" id="tooltip-${tf.key}"></div>` +
        `<div class="panel-state" id="state-${tf.key}">` +
        `<div class="spinner"></div><span>Select a symbol</span>` +
        `</div>` +
        `</div>` +
        `</div>`
      );
      $grid.append(panel);

      const host = document.getElementById(`host-${tf.key}`);
      const levelsHost = panel[0].querySelector(".prediction-levels");
      const chart = LightweightCharts.createChart(host, chartOptions(tf.key));

      const volSeries = chart.addHistogramSeries({
        priceFormat: { type: "volume" },
        priceScaleId: "" // implicit overlay scale, no visible axis
      });

      const series = chart.addCandlestickSeries(candleColors());

      const smaSeries = chart.addLineSeries({
        color: cssVar("--sma"), lineWidth: 1,
        priceLineVisible: false, lastValueVisible: false
      });

      const stSeries = chart.addLineSeries({
        color: cssVar("--candle-up"), lineWidth: 2,
        priceLineVisible: false, lastValueVisible: false
      });

      const rsiSeries = chart.addLineSeries({
        color: cssVar("--rsi-line"), lineWidth: 2,
        priceScaleId: "rsi",
        priceLineVisible: false, lastValueVisible: false
      });
      rsiSeries.createPriceLine({ price: 70, color: cssVar("--text-faint"), lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: false, title: "" });
      rsiSeries.createPriceLine({ price: 30, color: cssVar("--text-faint"), lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dashed, axisLabelVisible: false, title: "" });
      const mfiSeries = chart.addLineSeries({
        color: cssVar("--mfi-line"), lineWidth: 2,
        priceScaleId: "rsi",
        priceLineVisible: false, lastValueVisible: false
      });

      const macdHist = chart.addHistogramSeries({ priceScaleId: "macd", priceFormat: { type: "price", precision: 2, minMove: 0.01 } });
      const macdLine = chart.addLineSeries({
        color: cssVar("--macd-line"), lineWidth: 2, priceScaleId: "macd",
        priceLineVisible: false, lastValueVisible: false
      });
      const macdSignal = chart.addLineSeries({
        color: cssVar("--macd-signal"), lineWidth: 2, priceScaleId: "macd",
        priceLineVisible: false, lastValueVisible: false
      });

      const profileCanvas = panel[0].querySelector(`#volume-profile-${tf.key}`);
      const divergenceCanvas = panel[0].querySelector(`#rsi-divergence-${tf.key}`);
      charts[tf.key] = { chart, series, volSeries, smaSeries, stSeries, rsiSeries, mfiSeries, macdLine, macdSignal, macdHist, host, levelsHost, profileCanvas, divergenceCanvas, levelPrices: [] };
      chart.timeScale().subscribeVisibleLogicalRangeChange(() => {
        drawVolumeProfile(tf.key);
        drawRsiDivergences(tf.key);
      });
      series.applyOptions({
        autoscaleInfoProvider: (originalProvider) => {
          const info = originalProvider();
          const prices = charts[tf.key].levelPrices.filter(Number.isFinite);
          if (!info || !prices.length) return info;
          info.priceRange.minValue = Math.min(info.priceRange.minValue, ...prices);
          info.priceRange.maxValue = Math.max(info.priceRange.maxValue, ...prices);
          return info;
        }
      });
      applyPaneLayout(tf.key);
      setPanelVisible(tf.key, SETTINGS.visible[tf.key]);
      bindCrosshairTooltip(tf.key, host, chart, series);
    });

    applyAxisMode();
    applyStoredLayoutState();

    resizeObserver = new ResizeObserver(() => {
      TIMEFRAMES.forEach((tf) => {
        const h = document.getElementById(`host-${tf.key}`);
        const c = charts[tf.key];
        if (h && c && h.clientWidth > 0) {
          c.chart.applyOptions({ width: h.clientWidth, height: h.clientHeight });
          if (window.CandlePatternDetector) CandlePatternDetector.redraw(tf.key);
          drawVolumeProfile(tf.key);
          drawRsiDivergences(tf.key);
        }
      });
    });
    TIMEFRAMES.forEach((tf) => resizeObserver.observe(document.getElementById(`host-${tf.key}`)));
  }

  function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback || "";
  }

  // Hover tooltip: shows OHLC + SMA5 for whatever bar the crosshair is over,
  // positioned near the cursor and clamped inside the chart area.
  function bindCrosshairTooltip(tfKey, host, chart, series) {
    const $tip = $(`#tooltip-${tfKey}`);
    chart.subscribeCrosshairMove((param) => {
      if (!param.point || !param.time || param.point.x < 0 || param.point.y < 0 || !param.seriesData) {
        $tip.hide();
        resetPriceChip(tfKey);
        resetVolumeChip(tfKey);
        return;
      }
      const ohlc = param.seriesData.get(series);
      if (!ohlc) { $tip.hide(); resetPriceChip(tfKey); resetVolumeChip(tfKey); return; }

      // In the "current price = 0%" mode the series data is % deviations, so
      // restore the raw prices for display (layout/shape is unaffected).
      const st = charts[tfKey] && charts[tfKey].pctTx;
      const rO = st ? st.C + ohlc.open / st.k : ohlc.open;
      const rH = st ? st.C + ohlc.high / st.k : ohlc.high;
      const rL = st ? st.C + ohlc.low / st.k : ohlc.low;
      const rC = st ? st.C + ohlc.close / st.k : ohlc.close;

      const full = candleCache[tfKey];
      const hoveredTime = normalizeChartTime(param.time);
      const hoveredIndex = full
        ? full.findIndex((bar) => normalizeChartTime(bar.time) === hoveredTime)
        : -1;
      const previousClose = hoveredIndex > 0 ? full[hoveredIndex - 1].close : rO;
      $(`#chip-price-${tfKey}`).html(chipPriceHTML(rC, previousClose));

      let html = `O <b>${fmt(rO)}</b> H <b>${fmt(rH)}</b> L <b>${fmt(rL)}</b> C <b>${fmt(rC)}</b>`;
      const pct = calculateChangePercent(rC, previousClose);
      if (pct !== null) {
        const cls = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
        html += `<br><span class="change-pct ${cls}">Δ ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
      }
      const relativeVolume = relativeVolumeAtTime(tfKey, param.time);
      if (relativeVolume !== null) {
        html += `<br>${RELATIVE_VOLUME_ICON} <b>${relativeVolume.toFixed(1)}x</b> <small>${relativeVolumeDescription(tfKey)}</small>`;
        $(`#chip-volume-${tfKey}`).html(`${RELATIVE_VOLUME_ICON} <b>${relativeVolume.toFixed(1)}x</b>`);
      } else {
        $(`#chip-volume-${tfKey}`).empty();
      }
      if (window.CandlePatternDetector) {
        const pattern = CandlePatternDetector.getNameAt(tfKey, param.time);
        if (pattern) html += `<br><span class="pattern-badge ${pattern.dir}">${pattern.name}</span>`;
      }
      $tip.html(html).show();

      const w = host.clientWidth, h = host.clientHeight;
      const tipW = $tip.outerWidth(), tipH = $tip.outerHeight();
      let left = param.point.x + 14;
      let top = param.point.y + 14;
      if (left + tipW > w) left = param.point.x - tipW - 14;
      if (top + tipH > h) top = param.point.y - tipH - 14;
      $tip.css({ left: Math.max(2, left) + "px", top: Math.max(2, top) + "px" });
    });
  }

function candleColors() {
    const up = cssVar("--candle-up") || cssVar("--up", "#0EB07C");
    const down = cssVar("--candle-down") || cssVar("--down", "#F0434E");
    return {
      upColor: up, downColor: down,
      borderUpColor: up, borderDownColor: down,
      wickUpColor: up, wickDownColor: down,
      priceFormat: candleSeriesFormat()
    };
  }

  function axisDecimals() {
    return Math.max(0, Math.min(4, parseInt(SETTINGS.priceDecimals, 10) || 0));
  }

  // When "% Change" axis is anchored at the current price (percentBase =
  // "current"), the price-pane data is fed to Lightweight Charts as literal
  // % deviations from the last close ((price - close) / close * 100) on a
  // NORMAL scale — LC only knows how to compute percentages relative to a
  // series' FIRST value, so this linear transform is the only way to put 0%
  // on the last candle.
  function percentTxActive() {
    return SETTINGS.axisMode === "percent" && SETTINGS.percentBase === "current";
  }

  // Right-axis format: raw price by default (configurable to % change).
  function candleSeriesFormat() {
    return SETTINGS.axisMode === "price"
      ? priceFormatForDecimals(SETTINGS.priceDecimals)
      : { type: "percent", precision: 2, minMove: 0.01 };
  }

  function applyAxisMode() {
    const d = axisDecimals();
    const tx = percentTxActive();
    TIMEFRAMES.forEach((tf) => {
      const c = charts[tf.key];
      if (!c) return;
      const mode = SETTINGS.axisMode === "price" || tx
        ? LightweightCharts.PriceScaleMode.Normal
        : LightweightCharts.PriceScaleMode.Percentage;
      // Keep transformed % values on a custom series formatter so switching
      // back to raw prices cannot leave a stale chart-level price formatter.
      c.series.applyOptions({
        priceFormat: tx
          ? {
            type: "custom",
            minMove: 1 / Math.pow(10, d),
            formatter: (v) => `${v.toFixed(d)}%`
          }
          : candleSeriesFormat()
      });
      if (!tx) {
        c.chart.applyOptions({
          localization: { percentageFormatter: (v) => `${v.toFixed(d)}%` }
        });
      }
      c.series.priceScale().applyOptions({ mode });
    });
  }

  function priceFormatForDecimals(n) {
    const precision = Math.max(0, Math.min(4, parseInt(n, 10) || 0));
    return { type: "price", precision, minMove: 1 / Math.pow(10, precision) };
  }

  function chartOptions(tfKey) {
    const border = cssVar("--border");
    const isMobile = window.innerWidth <= 760;
    return {
      layout: {
        background: { type: "solid", color: cssVar("--panel") },
        textColor: cssVar("--text-dim"),
        fontFamily: "IBM Plex Mono, monospace",
        fontSize: isMobile ? 8 : 9
      },
      grid: { vertLines: { color: border, visible: false }, horzLines: { color: border, visible: false } },
      rightPriceScale: {
        visible: SETTINGS.yAxisLabelsEnabled,
        borderVisible: SETTINGS.yAxisLabelsEnabled,
        borderColor: border,
        scaleMargins: { top: 0.05, bottom: 0.05 }
      },
      leftPriceScale: { visible: false },
      timeScale: {
        borderColor: border,
        visible: SETTINGS.xAxisLabelsEnabled,
        timeVisible: true,
        secondsVisible: false,
        barSpacing: 4,
        rightOffset: 2,
        tickMarkPadding: 2,
        tickMarkFormatter: (time) => formatChartTick(time, tfKey, isMobile)
      },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
      autoSize: false,
      handleScroll: true,
      handleScale: true
    };
  }

  function formatChartTick(time, tfKey, isMobile) {
    if (!time) return "";
    const date = new Date(time * 1000);
    const timeZone = candleMetaCache[tfKey]?.exchangeTimezoneName;
    if (isMobile) {
      return date.toLocaleDateString("en-US", { month: "numeric", day: "numeric", timeZone });
    }
    return date.toLocaleDateString(undefined, { timeZone });
  }

  // RSI/MFI share an oscillator scale while MACD uses a separate scale, stacked
  // into vertical bands via scaleMargins — this avoids needing separate
  // chart instances (and the time-scale syncing that would require).
  function computeLayout(oscillatorOn, macdOn) {
    if (oscillatorOn && macdOn) {
      return {
        price: { top: 0.03, bottom: 0.55 },
        vol:   { top: 0.465, bottom: 0.28 },
        rsi:   { top: 0.60, bottom: 0.20 },
        macd:  { top: 0.82, bottom: 0.0 }
      };
    }
    if (oscillatorOn && !macdOn) {
      return {
        price: { top: 0.03, bottom: 0.42 },
        vol:   { top: 0.515, bottom: 0.20 },
        rsi:   { top: 0.75, bottom: 0.0 },
        macd:  { top: 1, bottom: 0 }
      };
    }
    if (!oscillatorOn && macdOn) {
      return {
        price: { top: 0.03, bottom: 0.42 },
        vol:   { top: 0.515, bottom: 0.20 },
        rsi:   { top: 1, bottom: 0 },
        macd:  { top: 0.75, bottom: 0.0 }
      };
    }
    return {
      price: { top: 0.05, bottom: 0.28 },
      vol:   { top: 0.55, bottom: 0.0 },
      rsi:   { top: 1, bottom: 0 },
      macd:  { top: 1, bottom: 0 }
    };
  }

  function applyPaneLayout(tfKey) {
    const c = charts[tfKey];
    const rsiEnabled = !!getChartSetting(tfKey, "rsiEnabled", DEFAULT_CHART_SETTINGS.rsiEnabled);
    const mfiEnabled = !!getChartSetting(tfKey, "mfiEnabled", DEFAULT_CHART_SETTINGS.mfiEnabled);
    const macdEnabled = !!getChartSetting(tfKey, "macdEnabled", DEFAULT_CHART_SETTINGS.macdEnabled);
    const oscillatorOn = rsiEnabled || mfiEnabled;
    const layout = computeLayout(oscillatorOn, macdEnabled);
    c.series.priceScale().applyOptions({ scaleMargins: layout.price });
    c.volSeries.priceScale().applyOptions({ scaleMargins: layout.vol });
    c.rsiSeries.priceScale().applyOptions({ scaleMargins: layout.rsi });
    c.macdLine.priceScale().applyOptions({ scaleMargins: layout.macd });
    c.rsiSeries.applyOptions({ visible: oscillatorOn });
    c.mfiSeries.applyOptions({ visible: mfiEnabled });
    [c.macdLine, c.macdSignal, c.macdHist].forEach((s) => s.applyOptions({ visible: macdEnabled }));

    // Top-left value overlays ride along with each pane's vertical band so
    // they keep lining up with the price, oscillator, and MACD plots regardless of
    // layout. (Native series.title labels render on the right here, over the
    // scales, so the library's built-in pane labels aren't usable.)
    const overlay = (id, m) => $(`#${id}-${tfKey}`).css("top", `${Math.round(m.top * 100)}%`);
    overlay("chip-price", layout.price);
    overlay("chip-volume", layout.vol);
    overlay("chip-rsi", layout.rsi);
    overlay("chip-mfi", layout.rsi);
    overlay("chip-macd", layout.macd);
  }

  function setPanelState(tfKey, mode, message) {
    const $state = $(`#state-${tfKey}`);
    if (mode === "hidden") { $state.addClass("hidden"); return; }
    $state.removeClass("hidden err");
    if (mode === "loading") {
      $state.html(`<div class="spinner"></div><span>${message || "Loading…"}</span>`);
    } else if (mode === "error") {
      $state.addClass("err").html(
        `<span>⚠ ${message || "Failed to load"}</span>` +
        `<button class="retry" data-tf="${tfKey}">Retry</button>`
      );
    } else if (mode === "empty") {
      $state.html(`<span>${message || "No data"}</span>`);
    }
  }

  $(document).on("click", ".retry", function () {
    const tfKey = $(this).data("tf");
    if (currentStock) loadTimeframe(currentStock, tfKey);
  });

  /* ---------------------------------------------------------
     6. Panel visibility (show/hide charts) + grid layout
     --------------------------------------------------------- */

  function setPanelVisible(tfKey, visible) {
    $(`.chart-panel[data-tf="${tfKey}"]`).toggleClass("hidden-panel", !visible);
    if (visible) {
      requestAnimationFrame(() => {
        const h = document.getElementById(`host-${tfKey}`);
        const c = charts[tfKey];
        if (h && c && h.clientWidth > 0) {
          c.chart.applyOptions({ width: h.clientWidth, height: h.clientHeight });
          c.chart.timeScale().fitContent();
        }
      });
    }
  }

  function updateGridLayout() {
    const visibleCount = TIMEFRAMES.filter((tf) => SETTINGS.visible[tf.key]).length || 1;
    const chosen = SETTINGS.chartColumns || 0;
    const chartHeight = Math.max(0, parseInt(SETTINGS.chartHeight, 10) || 0);
    const cols = chosen > 0 ? Math.min(chosen, visibleCount) : visibleCount <= 1 ? 1 : 2;
    const rows = Math.ceil(visibleCount / cols);
    const rowTracks = chartHeight > 0
      ? `repeat(${rows}, ${chartHeight}px)`
      : `repeat(${rows}, 1fr)`;
    const gridStyle = $("#chartGrid")[0].style;
    if (chartHeight > 0) {
      gridStyle.setProperty("height", "auto");
      gridStyle.setProperty("min-height", "0");
      gridStyle.setProperty("grid-auto-rows", `${chartHeight}px`);
    } else {
      gridStyle.removeProperty("height");
      gridStyle.removeProperty("min-height");
      gridStyle.removeProperty("grid-auto-rows");
    }
    if (chosen > 0) {
      // Forced layout must beat the responsive single-column media query.
      gridStyle.setProperty("grid-template-columns", `repeat(${cols}, 1fr)`, "important");
      gridStyle.setProperty("grid-template-rows", rowTracks, "important");
    } else {
      gridStyle.removeProperty("grid-template-columns");
      gridStyle.removeProperty("grid-template-rows");
      $("#chartGrid").css({
        "grid-template-columns": `repeat(${cols}, 1fr)`,
        "grid-template-rows": rowTracks
      });
    }
  }

  /* ---------------------------------------------------------
     7. Settings
     --------------------------------------------------------- */

  function loadSettings() {
    let saved = null;
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      saved = raw ? JSON.parse(raw) : null;
    } catch (e) { saved = null; }
    const merged = Object.assign({}, DEFAULT_SETTINGS, saved || {});
    const chartHeight = parseInt(merged.chartHeight, 10);
    merged.chartHeight = Number.isFinite(chartHeight) && chartHeight > 0
      ? Math.max(100, chartHeight)
      : 0;
    merged.chartSettings = normalizeChartSettings(merged.chartSettings || {});
    TIMEFRAMES.forEach((tf) => {
      const chartConfig = merged.chartSettings[tf.key] || (merged.chartSettings[tf.key] = {});
      Object.keys(DEFAULT_CHART_SETTINGS).forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(chartConfig, key)) return;
        chartConfig[key] = saved && Object.prototype.hasOwnProperty.call(saved, key)
          ? saved[key]
          : DEFAULT_CHART_SETTINGS[key];
      });
    });
    merged.chartSettings = normalizeChartSettings(merged.chartSettings);
    ["barCount", "rsiEnabled", "macdEnabled", "mfiEnabled", "supertrendEnabled", "supertrendPeriod"]
      .forEach((key) => delete merged[key]);
    merged.signalMode = normalizeSignalModes(merged.signalMode);
    merged.visible = Object.assign({}, DEFAULT_SETTINGS.visible, (saved && saved.visible) || {});
    merged.filters = Object.assign({}, DEFAULT_SETTINGS.filters, (saved && saved.filters) || {});
    if (!saved || !Object.prototype.hasOwnProperty.call(saved, "winRateHeaderValuesEnabled")) {
      merged.winRateHeaderValuesEnabled = DEFAULT_SETTINGS.winRateHeaderValuesEnabled;
    }
    if (!saved || !Object.prototype.hasOwnProperty.call(saved, "winRateChartLinesEnabled")) {
      merged.winRateChartLinesEnabled = !!(saved && saved.winRateLevelsEnabled);
    }
    merged.filters.aboveSma = Object.assign({}, DEFAULT_SETTINGS.filters.aboveSma,
      (saved && saved.filters && saved.filters.aboveSma) || {});
    merged.filters.recentHighMonths = normalizeRecentHighMonths(merged.filters.recentHighMonths);
    merged.filters.recentHighSource = merged.filters.recentHighSource === "fiftyTwoWeekHigh"
      ? "fiftyTwoWeekHigh"
      : "allTimeHigh";
    if (!saved || !saved.filters) {
      const legacyMode = saved && saved.filterMode;
      if (legacyMode === "positive" || legacyMode === "negative") {
        merged.filters.changeEnabled = true;
        merged.filters.changeOperator = legacyMode === "positive" ? "gt" : "lt";
      } else if (legacyMode === "nearHigh" || legacyMode === "allTimeHigh") {
        merged.filters.highEnabled = true;
        merged.filters.highSource = legacyMode === "nearHigh" ? "fiftyTwoWeekHigh" : "allTimeHigh";
        merged.filters.highPercent = legacyMode === "nearHigh" ? 10 : 1;
      } else if (legacyMode === "above5sma") {
        merged.filters.aboveSma.D = true;
      } else if (legacyMode && legacyMode.indexOf("signal") === 0 && (!saved.signalMode || saved.signalMode === "all")) {
        merged.signalMode = legacyMode;
      }
    }
    merged.signalMode = normalizeSignalModes(merged.signalMode);
    return merged;
  }

  function normalizeSignalModes(value) {
    const validSignals = ["signalBuy", "signalWatch", "signalAvoid"];
    if (!value || value === "all") return [];
    const values = Array.isArray(value) ? value : [value];
    return [...new Set(values.filter((signal) => validSignals.includes(signal)))];
  }

  function normalizeRecentHighMonths(value) {
    const months = parseInt(value, 10);
    if (!Number.isFinite(months)) return DEFAULT_SETTINGS.filters.recentHighMonths;
    return Math.max(1, Math.min(MAX_RECENT_HIGH_MONTHS, months));
  }

  function normalizeChartSettings(value) {
    const normalized = {};
    TIMEFRAMES.forEach((tf) => {
      const raw = value && value[tf.key];
      if (!raw || typeof raw !== "object") return;
      const cfg = {};
      if (Object.prototype.hasOwnProperty.call(raw, "barCount")) {
        const parsed = parseInt(raw.barCount, 10);
        cfg.barCount = Number.isFinite(parsed) ? Math.max(10, Math.min(5000, parsed)) : DEFAULT_CHART_SETTINGS.barCount;
      }
      if (Object.prototype.hasOwnProperty.call(raw, "rsiEnabled")) cfg.rsiEnabled = !!raw.rsiEnabled;
      if (Object.prototype.hasOwnProperty.call(raw, "mfiEnabled")) cfg.mfiEnabled = !!raw.mfiEnabled;
      if (Object.prototype.hasOwnProperty.call(raw, "macdEnabled")) cfg.macdEnabled = !!raw.macdEnabled;
      if (Object.prototype.hasOwnProperty.call(raw, "supertrendEnabled")) cfg.supertrendEnabled = !!raw.supertrendEnabled;
      if (Object.prototype.hasOwnProperty.call(raw, "supertrendPeriod")) {
        const parsed = parseInt(raw.supertrendPeriod, 10);
        cfg.supertrendPeriod = Number.isFinite(parsed) ? Math.max(1, Math.min(50, parsed)) : DEFAULT_CHART_SETTINGS.supertrendPeriod;
      }
      if (Object.keys(cfg).length) normalized[tf.key] = cfg;
    });
    return normalized;
  }

  function getChartSetting(tfKey, key, fallback) {
    const chartConfig = SETTINGS.chartSettings && SETTINGS.chartSettings[tfKey];
    if (chartConfig && Object.prototype.hasOwnProperty.call(chartConfig, key)) {
      return chartConfig[key];
    }
    return fallback;
  }

  function updateChartSetting(tfKey, key, value) {
    const settings = SETTINGS.chartSettings || (SETTINGS.chartSettings = {});
    const chartConfig = settings[tfKey] || (settings[tfKey] = {});
    const fallbackValue = DEFAULT_CHART_SETTINGS[key];
    const isSameAsFallback = value === fallbackValue || (typeof value === "number" && Number.isFinite(value) && value === Number(fallbackValue));
    if (value === undefined || value === null || isSameAsFallback) {
      delete chartConfig[key];
      if (!Object.keys(chartConfig).length) delete settings[tfKey];
      return;
    }
    chartConfig[key] = value;
  }

  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(SETTINGS)); }
    catch (e) { /* privacy mode / storage disabled — settings still work for this session */ }
  }

  function bindSettingsUI() {
    setSegActive("#themeSeg", SETTINGS.theme);
    setSegActive("#densitySeg", SETTINGS.density);
    setSegActive("#axisModeSeg", SETTINGS.axisMode);
    $("#analysisPointsInput").val(SETTINGS.analysisPoints);
    $("#chartHeightInput").val(SETTINGS.chartHeight || "");
    $("#rememberSymbolToggle").prop("checked", !!SETTINGS.rememberSelectedSymbol);
    $("#xAxisLabelsToggle").prop("checked", !!SETTINGS.xAxisLabelsEnabled);
    $("#yAxisLabelsToggle").prop("checked", !!SETTINGS.yAxisLabelsEnabled);
    $("#decimalsSelect").val(String(SETTINGS.priceDecimals));
    $("#percentBaseSelect").val(SETTINGS.percentBase);
    $("#smaToggle").prop("checked", SETTINGS.smaEnabled);
    $("#volumeProfileToggle").prop("checked", SETTINGS.volumeProfileEnabled);
    $("#volumeProfileBinsInput").val(SETTINGS.volumeProfileBins);
    $("#patternsToggle").prop("checked", SETTINGS.patternsEnabled);
    $("#winRateHeaderValuesToggle").prop("checked", SETTINGS.winRateHeaderValuesEnabled);
    $("#winRateChartLinesToggle").prop("checked", SETTINGS.winRateChartLinesEnabled);
    $("#niftyToggle").prop("checked", SETTINGS.autoLoadNifty);
    TIMEFRAMES.forEach((tf) => {
      $(`.panel-toggle[data-tf="${tf.key}"]`).prop("checked", !!SETTINGS.visible[tf.key]);
    });

    buildSourcePicker();
    bindChartConfigUI();
    $(".settings-body details.settings-section").on("toggle", function () {
      if (this.open) {
        $(this).siblings("details.settings-section[open]").prop("open", false);
      }
    });

    $("#settingsBtn").on("click", () => $("#settingsScrim").addClass("show"));
    $("#settingsClose").on("click", () => $("#settingsScrim").removeClass("show"));
    $("#settingsScrim").on("click", function (e) {
      if (e.target.id === "settingsScrim") $(this).removeClass("show");
    });

    $("#themeSeg button").on("click", function () {
      const val = $(this).data("val");
      setSegActive("#themeSeg", val);
      SETTINGS.theme = val;
      saveSettings();
      applyTheme(val);
    });

    $("#densitySeg button").on("click", function () {
      const val = $(this).data("val");
      setSegActive("#densitySeg", val);
      SETTINGS.density = val;
      saveSettings();
      applyDensity(val);
    });

    let analysisTimer = null;
    $("#analysisPointsInput").on("input", function () {
      clearTimeout(analysisTimer);
      analysisTimer = setTimeout(() => {
        let n = parseInt($("#analysisPointsInput").val(), 10);
        if (isNaN(n) || n < 20) n = 20;
        if (n > 5000) n = 5000;
        SETTINGS.analysisPoints = n;
        saveSettings();
        applyBarCountChange();
      }, 350);
    });

    $("#axisModeSeg button").on("click", function () {
      const val = $(this).data("val");
      setSegActive("#axisModeSeg", val);
      SETTINGS.axisMode = val;
      saveSettings();
      applyAxisMode();
      rerenderAllFromCache(); // the "current" base feeds transformed data
    });

    $("#percentBaseSelect").on("change", function () {
      SETTINGS.percentBase = $(this).val() === "first" ? "first" : "current";
      saveSettings();
      applyAxisMode();
      rerenderAllFromCache();
    });

    $("#decimalsSelect").on("change", function () {
      SETTINGS.priceDecimals = parseInt($(this).val(), 10) || 0;
      saveSettings();
      applyAxisMode();
    });

    $("#smaToggle").on("change", function () {
      SETTINGS.smaEnabled = $(this).is(":checked");
      saveSettings();
      TIMEFRAMES.forEach((tf) => charts[tf.key].smaSeries.applyOptions({ visible: SETTINGS.smaEnabled }));
    });

    $("#volumeProfileToggle").on("change", function () {
      SETTINGS.volumeProfileEnabled = $(this).is(":checked");
      saveSettings();
      TIMEFRAMES.forEach((tf) => drawVolumeProfile(tf.key));
    });

    let volumeProfileBinsTimer = null;
    $("#volumeProfileBinsInput").on("change", function () {
      clearTimeout(volumeProfileBinsTimer);
      volumeProfileBinsTimer = setTimeout(() => {
        const bins = Math.max(8, Math.min(64, parseInt($("#volumeProfileBinsInput").val(), 10) || 24));
        SETTINGS.volumeProfileBins = bins;
        $("#volumeProfileBinsInput").val(bins);
        saveSettings();
        TIMEFRAMES.forEach((tf) => drawVolumeProfile(tf.key));
      }, 180);
    });

    $(".chart-config-input, .chart-config-toggle").on("input change", function () {
      const tfKey = $(this).closest(".chart-config-row").data("tf");
      const type = $(this).data("type");
      if (!tfKey || !type) return;
      if (type === "barCount") {
        const parsed = parseInt($(this).val(), 10);
        const safe = Number.isFinite(parsed) ? Math.max(10, Math.min(5000, parsed)) : DEFAULT_CHART_SETTINGS.barCount;
        updateChartSetting(tfKey, "barCount", safe);
      } else if (type === "supertrendPeriod") {
        const parsed = parseInt($(this).val(), 10);
        const safe = Number.isFinite(parsed) ? Math.max(1, Math.min(50, parsed)) : DEFAULT_CHART_SETTINGS.supertrendPeriod;
        updateChartSetting(tfKey, "supertrendPeriod", safe);
      } else if (type === "rsi") {
        updateChartSetting(tfKey, "rsiEnabled", $(this).is(":checked"));
      } else if (type === "mfi") {
        updateChartSetting(tfKey, "mfiEnabled", $(this).is(":checked"));
      } else if (type === "macd") {
        updateChartSetting(tfKey, "macdEnabled", $(this).is(":checked"));
      } else if (type === "supertrend") {
        updateChartSetting(tfKey, "supertrendEnabled", $(this).is(":checked"));
      }
      saveSettings();
      applyStoredLayoutState();
      if (type === "barCount") applyBarCountChange(tfKey);
      else renderChartData(tfKey);
    });

    $("#patternsToggle").on("change", function () {
      SETTINGS.patternsEnabled = $(this).is(":checked");
      saveSettings();
      rerenderAllFromCache();
    });

    $("#winRateHeaderValuesToggle, #winRateChartLinesToggle").on("change", function () {
      SETTINGS.winRateHeaderValuesEnabled = $("#winRateHeaderValuesToggle").is(":checked");
      SETTINGS.winRateChartLinesEnabled = $("#winRateChartLinesToggle").is(":checked");
      saveSettings();
      rerenderAllFromCache();
    });

    $("#niftyToggle").on("change", function () {
      SETTINGS.autoLoadNifty = $(this).is(":checked");
      saveSettings();
    });

    $("#rememberSymbolToggle").on("change", function () {
      SETTINGS.rememberSelectedSymbol = $(this).is(":checked");
      if (!SETTINGS.rememberSelectedSymbol) {
        SETTINGS.lastSelectedSymbol = null;
      }
      saveSettings();
    });

    $(".panel-toggle").on("change", function () {
      const tfKey = $(this).data("tf");
      const checked = $(this).is(":checked");
      const stillVisible = TIMEFRAMES.filter((tf) => (tf.key === tfKey ? checked : SETTINGS.visible[tf.key]));
      if (!checked && stillVisible.length === 0) {
        $(this).prop("checked", true); // keep at least one panel visible
        return;
      }
      SETTINGS.visible[tfKey] = checked;
      saveSettings();
      applyStoredLayoutState();

      // Panel just got shown — if it was skipped while hidden (no cached
      // data yet), fetch it now for whatever symbol is currently loaded.
      // If it already has cached data, just redraw instead of re-fetching.
      if (checked && currentStock) {
        if (candleCache[tfKey]) renderChartData(tfKey);
        else loadTimeframe(currentStock, tfKey);
      }
    });
  }

  function bindChartConfigUI() {
    TIMEFRAMES.forEach((tf) => {
      const tfKey = tf.key;
      $(`#chartBarCount-${tfKey}`).val(getChartSetting(tfKey, "barCount", DEFAULT_CHART_SETTINGS.barCount));
      $(`#chartRsi-${tfKey}`).prop("checked", !!getChartSetting(tfKey, "rsiEnabled", DEFAULT_CHART_SETTINGS.rsiEnabled));
      $(`#chartMfi-${tfKey}`).prop("checked", !!getChartSetting(tfKey, "mfiEnabled", DEFAULT_CHART_SETTINGS.mfiEnabled));
      $(`#chartMacd-${tfKey}`).prop("checked", !!getChartSetting(tfKey, "macdEnabled", DEFAULT_CHART_SETTINGS.macdEnabled));
      $(`#chartSupertrend-${tfKey}`).prop("checked", !!getChartSetting(tfKey, "supertrendEnabled", DEFAULT_CHART_SETTINGS.supertrendEnabled));
      $(`#chartSupertrendPeriod-${tfKey}`).val(getChartSetting(tfKey, "supertrendPeriod", DEFAULT_CHART_SETTINGS.supertrendPeriod));
    });
  }

  function bindFilterUI() {
    const filters = SETTINGS.filters;
    $("#changeFilterEnabled").prop("checked", filters.changeEnabled);
    $("#changeFilterOperator").val(filters.changeOperator);
    $("#changeFilterValue").val(filters.changeValue);
    $("#highFilterEnabled").prop("checked", filters.highEnabled);
    $("#highFilterSource").val(filters.highSource);
    $("#highFilterPercent").val(filters.highPercent);
    $("#recentHighFilterEnabled").prop("checked", filters.recentHighEnabled);
    $("#recentHighFilterSource").val(filters.recentHighSource);
    $("#recentHighFilterMonths").val(filters.recentHighMonths);
    $("#breakoutFilterEnabled").prop("checked", filters.breakoutEnabled);
    $("#breakoutProbability").val(filters.breakoutProbability);
    $("#smaDailyFilter").prop("checked", filters.aboveSma.D);
    $("#smaWeeklyFilter").prop("checked", filters.aboveSma.W);
    $("#smaMonthlyFilter").prop("checked", filters.aboveSma.M);
    updateFilterUI();

    $("#filterBtn").on("click", () => $("#filterScrim").addClass("show"));
    $("#filterClose, #filterDoneBtn").on("click", () => $("#filterScrim").removeClass("show"));
    $("#filterScrim").on("click", function (event) {
      if (event.target.id === "filterScrim") $(this).removeClass("show");
    });
    $("#filterModal input, #filterModal select").on("input change", function (event) {
      if (this.id === "recentHighFilterMonths" && event.type === "input") return;
      const weeklyWasEnabled = SETTINGS.filters.aboveSma.W;
      const breakoutWasEnabled = SETTINGS.filters.breakoutEnabled;
      const recentHighWasEnabled = SETTINGS.filters.recentHighEnabled;
      const recentHighMonthsWere = SETTINGS.filters.recentHighMonths;
      const probabilityValue = Number($("#breakoutProbability").val());
      SETTINGS.filters = {
        changeEnabled: $("#changeFilterEnabled").prop("checked"),
        changeOperator: $("#changeFilterOperator").val() === "lt" ? "lt" : "gt",
        changeValue: Number($("#changeFilterValue").val()) || 0,
        highEnabled: $("#highFilterEnabled").prop("checked"),
        highSource: $("#highFilterSource").val() === "fiftyTwoWeekHigh" ? "fiftyTwoWeekHigh" : "allTimeHigh",
        highPercent: Math.max(0, Math.min(100, Number($("#highFilterPercent").val()) || 0)),
        recentHighEnabled: $("#recentHighFilterEnabled").prop("checked"),
        recentHighSource: $("#recentHighFilterSource").val() === "fiftyTwoWeekHigh" ? "fiftyTwoWeekHigh" : "allTimeHigh",
        recentHighMonths: normalizeRecentHighMonths($("#recentHighFilterMonths").val()),
        breakoutEnabled: $("#breakoutFilterEnabled").prop("checked"),
        breakoutProbability: Math.max(0, Math.min(100,
          Number.isFinite(probabilityValue) ? probabilityValue : DEFAULT_SETTINGS.filters.breakoutProbability)),
        aboveSma: {
          D: $("#smaDailyFilter").prop("checked"),
          W: $("#smaWeeklyFilter").prop("checked"),
          M: $("#smaMonthlyFilter").prop("checked")
        }
      };
      $("#recentHighFilterMonths").val(SETTINGS.filters.recentHighMonths);
      saveSettings();
      updateFilterUI();
      refreshFilteredList();
      if (!weeklyWasEnabled && SETTINGS.filters.aboveSma.W) {
        if (syncInProgress) {
          weeklySmaSyncPending = true;
        } else {
          syncPendingSymbols(STOCKS);
        }
      } else if (weeklyWasEnabled && !SETTINGS.filters.aboveSma.W) {
        weeklySmaSyncPending = false;
      }
      if (SETTINGS.filters.recentHighEnabled &&
          (!recentHighWasEnabled || recentHighMonthsWere !== SETTINGS.filters.recentHighMonths)) {
        if (syncInProgress) universeSyncPending = true;
        else syncPendingSymbols(STOCKS);
      }
      if (!breakoutWasEnabled && SETTINGS.filters.breakoutEnabled && !syncInProgress) {
        syncPendingSymbols(STOCKS);
      }
    });

    $("#clearFiltersBtn").on("click", function () {
      SETTINGS.filters = Object.assign({}, DEFAULT_SETTINGS.filters, {
        aboveSma: Object.assign({}, DEFAULT_SETTINGS.filters.aboveSma)
      });
      SETTINGS.signalMode = [];
      bindFilterValues();
      saveSettings();
      updateFilterUI();
      refreshFilteredList();
      weeklySmaSyncPending = false;
    });
  }

  function bindFilterValues() {
    const filters = SETTINGS.filters;
    $("#changeFilterEnabled").prop("checked", filters.changeEnabled);
    $("#changeFilterOperator").val(filters.changeOperator);
    $("#changeFilterValue").val(filters.changeValue);
    $("#highFilterEnabled").prop("checked", filters.highEnabled);
    $("#highFilterSource").val(filters.highSource);
    $("#highFilterPercent").val(filters.highPercent);
    $("#recentHighFilterEnabled").prop("checked", filters.recentHighEnabled);
    $("#recentHighFilterSource").val(filters.recentHighSource);
    $("#recentHighFilterMonths").val(filters.recentHighMonths);
    bindSignalValues();
    $("#breakoutFilterEnabled").prop("checked", filters.breakoutEnabled);
    $("#breakoutProbability").val(filters.breakoutProbability);
    $("#smaDailyFilter").prop("checked", filters.aboveSma.D);
    $("#smaWeeklyFilter").prop("checked", filters.aboveSma.W);
    $("#smaMonthlyFilter").prop("checked", filters.aboveSma.M);
  }

  function bindSignalValues() {
    const signals = getSignalModes();
    $(".signal-option").each(function () {
      $(this).prop("checked", signals.includes(this.value));
    });
    $("#signalAll").prop("checked", signals.length === 0 || signals.length === 3);
  }

  function activeFilterLabels() {
    const filters = SETTINGS.filters;
    const labels = [];
    if (filters.changeEnabled) {
      labels.push(`Change ${filters.changeOperator === "lt" ? "<" : ">"} ${filters.changeValue}%`);
    }
    if (filters.highEnabled) {
      const highLabel = filters.highSource === "fiftyTwoWeekHigh" ? "52W high" : "ATH";
      labels.push(`Within ${filters.highPercent}% of ${highLabel}`);
    }
    if (filters.recentHighEnabled) {
      const highLabel = filters.recentHighSource === "fiftyTwoWeekHigh" ? "52W high" : "ATH";
      labels.push(`${highLabel} touched in ${filters.recentHighMonths} months`);
    }
    if (filters.breakoutEnabled) labels.push(`Trend-line breakout ≥ ${filters.breakoutProbability}%`);
    if (filters.aboveSma.D) labels.push("Above 5 SMA (D)");
    if (filters.aboveSma.W) labels.push("Above 5 SMA (W)");
    if (filters.aboveSma.M) labels.push("Above 5 SMA (M)");
    const signals = getSignalModes();
    if (signals.length && signals.length < 3) {
      const signalLabels = {
        signalBuy: "BUY / HOLD",
        signalWatch: "WATCH",
        signalAvoid: "AVOID"
      };
      labels.push(`Signal: ${signals.map((signal) => signalLabels[signal]).join(", ")}`);
    }
    return labels;
  }

  function updateFilterUI() {
    const filters = SETTINGS.filters;
    const count = activeFilterLabels().length;
    $("#changeFilterControls").toggleClass("disabled", !filters.changeEnabled);
    $("#changeFilterOperator, #changeFilterValue").prop("disabled", !filters.changeEnabled);
    $("#highFilterControls").toggleClass("disabled", !filters.highEnabled);
    $("#highFilterSource, #highFilterPercent").prop("disabled", !filters.highEnabled);
    $("#recentHighFilterControls").toggleClass("disabled", !filters.recentHighEnabled);
    $("#recentHighFilterSource, #recentHighFilterMonths").prop("disabled", !filters.recentHighEnabled);
    $("#breakoutProbabilityControls").toggleClass("disabled", !filters.breakoutEnabled);
    $("#breakoutProbability").prop("disabled", !filters.breakoutEnabled);
    $("#filterBtn").toggleClass("active", count > 0);
    $("#filterCount").text(count);
    const labels = activeFilterLabels();
    $("#activeFilterSummary").toggleClass("has-filters", labels.length > 0)
      .text(labels.length ? labels.join(" · ") : "No filters selected");
  }

  function applyStoredLayoutState() {
    TIMEFRAMES.forEach((tf) => {
      setPanelVisible(tf.key, !!SETTINGS.visible[tf.key]);
      applyPaneLayout(tf.key);
    });
    updateGridLayout();
  }

  function setSegActive(containerSel, val) {
    $(`${containerSel} button`).removeClass("active");
    $(`${containerSel} button[data-val="${val}"]`).addClass("active");
  }

  // Renders one button per entry in DataSources.list(). Unavailable
  // sources (e.g. Google Finance) still show up — disabled, with a title
  // tooltip explaining why — rather than being silently hidden, so the
  // picker is honest about what actually works instead of pretending
  // there's no other option.
  function buildSourcePicker() {
    const sources = DataSources.list();
    if (sources.length <= 1) {
      $("#dataSourceSection").hide(); // nothing to actually choose between right now
      return;
    }
    const $seg = $("#sourceSeg").empty();
    sources.forEach((src) => {
      const $btn = $("<button>")
        .attr("data-val", src.id)
        .text(src.label)
        .prop("disabled", !src.available);
      if (!src.available) $btn.attr("title", src.unavailableReason || "Not available");
      $seg.append($btn);
    });
    setSegActive("#sourceSeg", SETTINGS.dataSource);

    $seg.find("button:not(:disabled)").on("click", function () {
      const val = $(this).data("val");
      setSegActive("#sourceSeg", val);
      SETTINGS.dataSource = val;
      saveSettings();
      // Cached data came from whichever source was active before — safest
      // to drop it and re-fetch fresh under the newly selected source.
      Object.keys(candleCache).forEach((k) => delete candleCache[k]);
      Object.keys(candleCacheRange).forEach((k) => delete candleCacheRange[k]);
      if (currentStock) loadSymbol(currentStock);
    });
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme === "dark" ? "dark" : "light");

    TIMEFRAMES.forEach((tf) => {
      const c = charts[tf.key];
      if (!c) return;
      c.chart.applyOptions(chartOptions(tf.key));
      c.series.applyOptions(candleColors());
      c.smaSeries.applyOptions({ color: cssVar("--sma") });
      c.stSeries.applyOptions({ color: cssVar("--candle-up") });
      c.rsiSeries.applyOptions({ color: cssVar("--rsi-line") });
      c.mfiSeries.applyOptions({ color: cssVar("--mfi-line") });
      c.macdLine.applyOptions({ color: cssVar("--macd-line") });
      c.macdSignal.applyOptions({ color: cssVar("--macd-signal") });
    });
    applyAxisMode();
    rerenderAllFromCache();
  }

  function applyDensity(density) {
    if (density === "spacious") document.documentElement.setAttribute("data-density", "spacious");
    else document.documentElement.removeAttribute("data-density");
    requestAnimationFrame(() => {
      TIMEFRAMES.forEach((tf) => {
        const h = document.getElementById(`host-${tf.key}`);
        const c = charts[tf.key];
        if (h && c && h.clientWidth > 0) c.chart.applyOptions({ width: h.clientWidth, height: h.clientHeight });
      });
    });
  }

  /* ---------------------------------------------------------
     8. Loading a symbol into all four charts
     --------------------------------------------------------- */

  function loadSymbol(stock) {
    Object.keys(activeFetches).forEach((tfKey) => {
      activeFetches[tfKey].controllers.forEach((controller) => controller.abort());
      delete activeFetches[tfKey];
    });
    currentStock = stock;
    rememberSelectedSymbol(stock);
    $("#topbarInfo").show();
    $(".big-sym .symtext").text(stock.s.replace(/^\^/, "")).attr("title", stock.n);
    $(".sector-name").text(stock.i || "—");
    $(".company-meta").text(stock.i ? `Sector • ${stock.i}` : "—");
    $("#priceBlock").html("");
    Object.keys(candleCache).forEach((k) => delete candleCache[k]);
    Object.keys(candleCacheRange).forEach((k) => delete candleCacheRange[k]);

    if (getSyncStatus(stock.s) === "not-found") {
      TIMEFRAMES.forEach((tf) => {
        if (SETTINGS.visible[tf.key]) setPanelState(tf.key, "empty", "Symbol not found");
      });
      return;
    }

    // Hidden panels (unchecked in Settings) are skipped entirely — no fetch
    // is sent for a chart the user can't currently see. If it's shown again
    // later, the panel-toggle handler fetches it on demand at that point.
    TIMEFRAMES.forEach((tf) => {
      if (SETTINGS.visible[tf.key]) loadTimeframe(stock, tf.key);
    });
  }

  function buildSymbolCandidates(stock, source) {
    if (source && typeof source.resolveSymbolCandidates === "function") {
      return source.resolveSymbolCandidates(stock);
    }
    const raw = String(stock && (stock.s || stock) ? (stock.s || stock) : "").trim();
    if (!raw) return [];
    if (raw.startsWith("^") || raw.includes(".") || raw.includes(":")) return [raw];
    return [source.resolveSymbol(stock), raw].filter(Boolean);
  }

  async function loadTimeframe(stock, tfKey) {
    const tf = TIMEFRAMES.find((t) => t.key === tfKey);
    setPanelState(tfKey, "loading", `Fetching ${tf.label.toLowerCase()}…`);

    // Cancel whatever was still in flight for this panel — otherwise rapid
    // symbol switching (next/prev, arrow keys, Shift+scroll) piles up
    // requests on the free proxies and everything slows down together.
    if (activeFetches[tfKey]) {
      activeFetches[tfKey].controllers.forEach((c) => c.abort());
    }

    const source = DataSources.get(SETTINGS.dataSource);
    const interval = source.mapInterval(tfKey);
    const range = source.mapRange(tfKey, historyPointsNeeded(tfKey));
    const candidates = buildSymbolCandidates(stock, source);

    let lastErr = null;
    for (const symbol of candidates) {
      const proxyUrl = `${CONTROLLER_PROXY}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
      const { promise, controllers } = fetchWithControllerProxy(proxyUrl);
      activeFetches[tfKey] = { controllers };

      try {
        const json = await promise;
        if (!currentStock || currentStock.s !== stock.s ||
            !activeFetches[tfKey] || activeFetches[tfKey].controllers !== controllers) return;
        const candles = source.parseCandles(json, interval);
        if (!candles.length) {
          lastErr = new Error(extractYahooError(json) || "No candles returned");
          continue;
        }
        candleCache[tfKey] = candles;
        candleCacheRange[tfKey] = range;
        candleMetaCache[tfKey] = extractMeta(json);
        renderChartData(tfKey);
        return;
      } catch (err) {
        if (!currentStock || currentStock.s !== stock.s ||
            !activeFetches[tfKey] || activeFetches[tfKey].controllers !== controllers) return;
        if (err && err.name === "AbortError") return; // cancelled on purpose, not a real failure
        lastErr = err;
      }
    }

    console.warn(`[${stock.s}/${tfKey}]`, lastErr || new Error("No data"));
    const msg = lastErr && /no data found|not found|delisted/i.test(lastErr.message)
      ? "No Yahoo data available for this symbol"
      : "No data available for this symbol";
    setPanelState(tfKey, "empty", msg);
  }

  // Re-draws a timeframe's chart from candleCache using current settings —
  // no network call needed. Indicators are computed on the FULL cached
  // history first, then windowed to the visible bar range, so they're
  // already "warmed up" instead of showing blank for their lead-in period.
  function renderChartData(tfKey) {
    const full = candleCache[tfKey];
    if (!full || !full.length) return;

    const chartBarCount = Number(getChartSetting(tfKey, "barCount", DEFAULT_CHART_SETTINGS.barCount)) || full.length;
    const n = chartBarCount > 0 ? chartBarCount : full.length;
    const bars = full.slice(-n);
    if (!bars.length) { setPanelState(tfKey, "empty", "No candles in range"); return; }

    setPanelState(tfKey, "hidden");
    const c = charts[tfKey];
    const windowStart = bars[0].time;
    c.profileBars = bars;

    // When the % axis is anchored at the current price, map every raw price-pane
    // value to its % deviation from the last close ahead of setData(). Overlay
    // (volume) and sub-panels (RSI/MFI/MACD) keep their own scales and stay raw.
    const lastFull = full[full.length - 1];
    const tx = percentTxActive() && lastFull && lastFull.close
      ? { C: lastFull.close, k: 100 / lastFull.close }
      : null;
    c.pctTx = tx;
    const X = tx ? (v) => (v - tx.C) * tx.k : (v) => v;

    c.series.setData(bars.map((b) => ({
      time: b.time,
      open: X(b.open), high: X(b.high), low: X(b.low), close: X(b.close)
    })));

    const volUp = cssVar("--vol-up"), volDown = cssVar("--vol-down");
    c.volSeries.setData(
      bars.map((b) => ({ time: b.time, value: b.volume || 0, color: b.close >= b.open ? volUp : volDown }))
    );

    const smaWin = sliceToWindow(computeSMA(full, SMA_PERIOD), windowStart)
      .map((p) => ({ time: p.time, value: X(p.value) }));
    c.smaSeries.setData(smaWin);

    const isSupertrendEnabled = !!getChartSetting(tfKey, "supertrendEnabled", DEFAULT_CHART_SETTINGS.supertrendEnabled);
    const supertrendPeriod = Number(getChartSetting(tfKey, "supertrendPeriod", DEFAULT_CHART_SETTINGS.supertrendPeriod)) || DEFAULT_CHART_SETTINGS.supertrendPeriod;
    if (isSupertrendEnabled) {
      const stWin = sliceToWindow(computeSuperTrend(full, supertrendPeriod, SUPER_TREND_MULTIPLIER), windowStart)
        .map((p) => ({ time: p.time, value: X(p.value), color: p.color }));
      c.stSeries.setData(stWin);
    } else {
      c.stSeries.setData([]);
    }

    const rsiEnabled = !!getChartSetting(tfKey, "rsiEnabled", DEFAULT_CHART_SETTINGS.rsiEnabled);
    const mfiEnabled = !!getChartSetting(tfKey, "mfiEnabled", DEFAULT_CHART_SETTINGS.mfiEnabled);
    const macdEnabled = !!getChartSetting(tfKey, "macdEnabled", DEFAULT_CHART_SETTINGS.macdEnabled);

    let rsiValues = [];
    let rsiWin = [];
    if (rsiEnabled) {
      rsiValues = computeRSI(full, RSI_PERIOD);
      rsiWin = sliceToWindow(rsiValues, windowStart);
      c.rsiSeries.setData(rsiWin);
    } else {
      c.rsiSeries.setData([]);
    }

    let mfiWin = [];
    if (mfiEnabled) {
      mfiWin = sliceToWindow(computeMFI(full, MFI_PERIOD), windowStart);
      c.mfiSeries.setData(mfiWin);
    } else {
      c.mfiSeries.setData([]);
    }

    let macdWin = [], sigWin = [], histWin = [];
    if (macdEnabled) {
      const macdRes = computeMACD(full, MACD_FAST, MACD_SLOW, MACD_SIGNAL);
      macdWin = sliceToWindow(macdRes.macd, windowStart);
      sigWin = sliceToWindow(macdRes.signal, windowStart);
      histWin = sliceToWindow(macdRes.hist, windowStart);
      const up = cssVar("--up"), down = cssVar("--down");
      c.macdLine.setData(macdWin);
      c.macdSignal.setData(sigWin);
      c.macdHist.setData(histWin.map((p) => ({ time: p.time, value: p.value, color: p.value >= 0 ? up : down })));
    } else {
      c.macdLine.setData([]); c.macdSignal.setData([]); c.macdHist.setData([]);
    }

    c.chart.timeScale().fitContent();
    drawVolumeProfile(tfKey, bars);
    c.divergenceBars = bars;
    c.divergenceValues = rsiValues;
    drawRsiDivergences(tfKey);

    if (window.CandlePatternDetector) {
      CandlePatternDetector.render(
        tfKey,
        c.chart,
        c.series,
        c.host,
        SETTINGS.patternsEnabled ? CandlePatternDetector.detect(bars) : []
      );
    }

    if (["M", "W", "D"].includes(tfKey) && window.StockPrediction) {
      const analysisDepth = Number(SETTINGS.analysisPoints) || 0;
      const analysisWin = analysisDepth > 0
        ? full.slice(-Math.max(analysisDepth, MIN_HIT_RATE_ANALYSIS_BARS))
        : full;
      StockPrediction.update(
        currentStock, analysisWin, c, tfKey, filtered, quoteCache,
        SETTINGS.winRateHeaderValuesEnabled, SETTINGS.winRateChartLinesEnabled
      );
    }

    const last = bars[bars.length - 1];
    const prev = bars.length > 1 ? bars[bars.length - 2] : last;
    const previousClose = full.length > 1 ? full[full.length - 2].close : last.close;
    $(`#chip-price-${tfKey}`).html(chipPriceHTML(last.close, previousClose));
    const relativeVolume = computeRelativeVolume20d(full);
    $(`#chip-volume-${tfKey}`).html(
      relativeVolume === null ? "" : `${RELATIVE_VOLUME_ICON} <b>${relativeVolume.toFixed(1)}x</b>`
    );

    const $chipRsi = $(`#chip-rsi-${tfKey}`);
    if (rsiEnabled && rsiWin.length) {
      $chipRsi.html(`RSI ${fmt(rsiWin[rsiWin.length - 1].value)}`).css("display", "");
    } else {
      $chipRsi.empty().css("display", "none");
    }

    const $chipMfi = $(`#chip-mfi-${tfKey}`);
    if (mfiEnabled && mfiWin.length) {
      $chipMfi.html(`MFI <b>${fmt(mfiWin[mfiWin.length - 1].value)}</b>`)
        .css({ display: "", marginTop: rsiEnabled ? "14px" : "0" });
    } else {
      $chipMfi.empty().css({ display: "none", marginTop: "0" });
    }

    const $chipMacd = $(`#chip-macd-${tfKey}`);
    if (macdEnabled && macdWin.length && sigWin.length) {
      $chipMacd.html(`MACD ${fmt(macdWin[macdWin.length - 1].value)}/${fmt(sigWin[sigWin.length - 1].value)}`).css("display", "");
    } else {
      $chipMacd.empty().css("display", "none");
    }

    if (tfKey === "D") updateTopbarPrice(last, prev, candleMetaCache[tfKey]);
  }

  function sliceToWindow(series, startTime) {
    return series.filter((p) => p.time >= startTime);
  }

  function drawVolumeProfile(tfKey, sourceBars) {
    const chartState = charts[tfKey];
    const canvas = chartState && chartState.profileCanvas;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    const bounds = canvas.getBoundingClientRect();
    const width = bounds.width;
    const height = bounds.height;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    if (!SETTINGS.volumeProfileEnabled || !width || !height) return;

    const allBars = sourceBars || chartState.profileBars;
    if (!allBars || !allBars.length) return;
    const range = chartState.chart.timeScale().getVisibleLogicalRange();
    let first = 0;
    let last = allBars.length - 1;
    if (range) {
      first = Math.max(0, Math.floor(range.from));
      last = Math.min(allBars.length - 1, Math.ceil(range.to));
    }
    const bars = allBars.slice(first, last + 1);
    if (!bars.length) return;

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    bars.forEach((bar) => {
      minPrice = Math.min(minPrice, bar.low);
      maxPrice = Math.max(maxPrice, bar.high);
    });
    if (!Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) return;
    if (maxPrice <= minPrice) {
      minPrice *= 0.999;
      maxPrice *= 1.001;
    }

    const binCount = Math.max(8, Math.min(64, Number(SETTINGS.volumeProfileBins) || 24));
    const step = (maxPrice - minPrice) / binCount;
    const volumes = new Array(binCount).fill(0);
    bars.forEach((bar) => {
      const volume = Number(bar.volume) || 0;
      if (volume <= 0) return;
      const candleRange = bar.high - bar.low;
      if (candleRange <= 0) {
        const index = Math.max(0, Math.min(binCount - 1, Math.floor((bar.close - minPrice) / step)));
        volumes[index] += volume;
        return;
      }
      for (let index = 0; index < binCount; index++) {
        const binLow = minPrice + index * step;
        const binHigh = binLow + step;
        const overlap = Math.max(0, Math.min(bar.high, binHigh) - Math.max(bar.low, binLow));
        if (overlap > 0) volumes[index] += volume * overlap / candleRange;
      }
    });

    const maxVolume = Math.max(...volumes);
    if (!Number.isFinite(maxVolume) || maxVolume <= 0) return;
    const maxWidth = Math.min(96, Math.max(56, width * 0.22));
    const transformPrice = chartState.pctTx
      ? (price) => (price - chartState.pctTx.C) * chartState.pctTx.k
      : (price) => price;
    const pointOfControl = volumes.indexOf(maxVolume);

    volumes.forEach((volume, index) => {
      if (volume <= 0) return;
      const low = minPrice + index * step;
      const high = low + step;
      const yLow = chartState.series.priceToCoordinate(transformPrice(low));
      const yHigh = chartState.series.priceToCoordinate(transformPrice(high));
      if (yLow == null || yHigh == null) return;
      const ratio = volume / maxVolume;
      context.globalAlpha = index === pointOfControl ? 0.62 : 0.12 + ratio * 0.32;
      context.fillStyle = index === pointOfControl ? cssVar("--up") : cssVar("--amber");
      context.fillRect(0, Math.min(yLow, yHigh), maxWidth * ratio, Math.max(1, Math.abs(yLow - yHigh) - 1));
    });
    const pointOfControlPrice = minPrice + (pointOfControl + 0.5) * step;
    const pointOfControlY = chartState.series.priceToCoordinate(transformPrice(pointOfControlPrice));
    if (pointOfControlY != null) {
      const rightAxisWidth = SETTINGS.yAxisLabelsEnabled ? chartState.series.priceScale().width() : 0;
      context.globalAlpha = 0.9;
      context.strokeStyle = cssVar("--up");
      context.lineWidth = 1.5;
      context.setLineDash([5, 3]);
      context.beginPath();
      context.moveTo(0, pointOfControlY);
      context.lineTo(Math.max(maxWidth + 8, width - rightAxisWidth), pointOfControlY);
      context.stroke();
      context.setLineDash([]);
    }
    context.globalAlpha = 1;
  }

  function detectRsiDivergences(bars, rsiValues) {
    const rsiByTime = new Map(rsiValues.map((point) => [point.time, point.value]));
    const pivots = { lows: [], highs: [] };
    const wing = 2;
    for (let index = wing; index < bars.length - wing; index++) {
      const rsi = rsiByTime.get(bars[index].time);
      if (!Number.isFinite(rsi)) continue;
      let isLow = true;
      let isHigh = true;
      for (let offset = 1; offset <= wing; offset++) {
        if (bars[index].low >= bars[index - offset].low || bars[index].low >= bars[index + offset].low) isLow = false;
        if (bars[index].high <= bars[index - offset].high || bars[index].high <= bars[index + offset].high) isHigh = false;
      }
      if (isLow) pivots.lows.push({ index, time: bars[index].time, price: bars[index].low, rsi });
      if (isHigh) pivots.highs.push({ index, time: bars[index].time, price: bars[index].high, rsi });
    }

    const divergences = [];
    [
      { points: pivots.lows, type: "bullish", compare: (previous, current) => current.price < previous.price && current.rsi > previous.rsi },
      { points: pivots.highs, type: "bearish", compare: (previous, current) => current.price > previous.price && current.rsi < previous.rsi }
    ].forEach(({ points, type, compare }) => {
      for (let index = 1; index < points.length; index++) {
        const previous = points[index - 1];
        const current = points[index];
        if (current.index - previous.index >= 5 && compare(previous, current)) {
          divergences.push({ previous, current, type });
        }
      }
    });
    return divergences;
  }

  function drawRsiDivergences(tfKey) {
    const chartState = charts[tfKey];
    const canvas = chartState && chartState.divergenceCanvas;
    if (!canvas) return;
    const context = canvas.getContext("2d");
    const bounds = canvas.getBoundingClientRect();
    const width = bounds.width;
    const height = bounds.height;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);
    const rsiEnabled = !!getChartSetting(tfKey, "rsiEnabled", DEFAULT_CHART_SETTINGS.rsiEnabled);
    if (!rsiEnabled || !width || !height) return;

    const bars = chartState.divergenceBars;
    const rsiValues = chartState.divergenceValues;
    if (!bars || !rsiValues || !bars.length || !rsiValues.length) return;
    const divergences = detectRsiDivergences(bars, rsiValues);
    if (!divergences.length) return;

    const priceY = (value) => chartState.series.priceToCoordinate(
      chartState.pctTx ? (value - chartState.pctTx.C) * chartState.pctTx.k : value
    );
    const drawSegment = (x1, y1, x2, y2, color) => {
      if (x1 == null || y1 == null || x2 == null || y2 == null) return;
      context.strokeStyle = color;
      context.lineWidth = 1.7;
      context.setLineDash([4, 3]);
      context.beginPath();
      context.moveTo(x1, y1);
      context.lineTo(x2, y2);
      context.stroke();
      context.setLineDash([]);
      context.fillStyle = color;
      context.beginPath();
      context.arc(x1, y1, 2.5, 0, Math.PI * 2);
      context.arc(x2, y2, 2.5, 0, Math.PI * 2);
      context.fill();
    };

    divergences.forEach(({ previous, current, type }) => {
      const color = cssVar(type === "bullish" ? "--up" : "--down");
      const x1 = chartState.chart.timeScale().timeToCoordinate(previous.time);
      const x2 = chartState.chart.timeScale().timeToCoordinate(current.time);
      const price1 = priceY(previous.price);
      const price2 = priceY(current.price);
      const rsi1 = chartState.rsiSeries.priceToCoordinate(previous.rsi);
      const rsi2 = chartState.rsiSeries.priceToCoordinate(current.rsi);
      drawSegment(x1, price1, x2, price2, color);
      drawSegment(x1, rsi1, x2, rsi2, color);
      if (x2 == null || rsi2 == null) return;
      context.font = `600 9px ${cssVar("--font-mono")}`;
      context.fillStyle = color;
      context.fillText(type === "bullish" ? "Bull div" : "Bear div", Math.min(width - 52, x2 + 5), Math.max(10, rsi2 - 6));
    });
  }

  function rerenderAllFromCache() {
    TIMEFRAMES.forEach((tf) => { if (candleCache[tf.key]) renderChartData(tf.key); });
  }

  // How much history to pull: enough for both the visible bar window and
  // the analysis depth (win-rate estimation needs more candles than are shown),
  // plus a small warm-up buffer so the SMA5 line starts exactly ON the first
  // visible candle instead of missing its first few bars.
  function historyPointsNeeded(tfKey) {
    const chartBars = tfKey
      ? Number(getChartSetting(tfKey, "barCount", DEFAULT_CHART_SETTINGS.barCount)) || 0
      : Math.max(...TIMEFRAMES.map((tf) =>
        Number(getChartSetting(tf.key, "barCount", DEFAULT_CHART_SETTINGS.barCount)) || 0
      ));
    const analysisBars = Number(SETTINGS.analysisPoints) || 0;
    const minimumAnalysisBars = analysisBars > 0
      ? Math.max(analysisBars, MIN_HIT_RATE_ANALYSIS_BARS)
      : 0;
    return (Math.max(chartBars, minimumAnalysisBars) || 80) + 4;
  }

  // Changing the bar count doesn't always need a re-fetch: if the cached
  // data was already pulled with a wide-enough range, just re-slice it
  // (instant, no network). Only when the new count needs MORE history than
  // what's cached does this go back to the network for that one panel.
  function applyBarCountChange(tfKey) {
    const source = DataSources.get(SETTINGS.dataSource);
    TIMEFRAMES.forEach((tf) => {
      if (tfKey && tf.key !== tfKey) return;
      if (!SETTINGS.visible[tf.key] || !candleCache[tf.key]) return;
      const needed = source.mapRange(tf.key, historyPointsNeeded(tf.key));
      const have = candleCacheRange[tf.key];
      if (have && source.rangeRank(tf.key, needed) > source.rangeRank(tf.key, have)) {
        if (currentStock) loadTimeframe(currentStock, tf.key);
      } else {
        renderChartData(tf.key);
      }
    });
  }

  /* ---------------------------------------------------------
     Indicator math (pure functions — see conversation for unit tests)
     --------------------------------------------------------- */

  function computeSMA(bars, period) {
    if (bars.length < period) return [];
    const out = [];
    let sum = 0;
    for (let i = 0; i < bars.length; i++) {
      sum += bars[i].close;
      if (i >= period) sum -= bars[i - period].close;
      if (i >= period - 1) out.push({ time: bars[i].time, value: sum / period });
    }
    return out;
  }

  function computeRelativeVolume20d(bars, index = bars.length - 1) {
    if (index < 20 || index >= bars.length) return null;
    const latestVolume = bars[index].volume;
    const priorVolumes = bars.slice(index - 20, index).map((bar) => bar.volume);
    if (!Number.isFinite(latestVolume) || latestVolume <= 0 ||
        priorVolumes.some((volume) => !Number.isFinite(volume) || volume <= 0)) {
      return null;
    }
    const averageVolume = priorVolumes.reduce((sum, volume) => sum + volume, 0) / priorVolumes.length;
    return averageVolume > 0 ? latestVolume / averageVolume : null;
  }

  function relativeVolumeAtTime(tfKey, time) {
    const bars = candleCache[tfKey];
    if (!bars) return null;
    const index = bars.findIndex((bar) => bar.time === time);
    return index < 0 ? null : computeRelativeVolume20d(bars, index);
  }

  // Wilder-smoothed ATR — TR series first, then the same running average
  // scheme used for RSI. atr[i] holds the raw TR before smoothing starts.
  function computeATR(bars, period) {
    const n = bars.length;
    const tr = new Array(n).fill(0);
    if (!n) return tr;
    tr[0] = bars[0].high - bars[0].low;
    for (let i = 1; i < n; i++) {
      const b = bars[i];
      const prevClose = bars[i - 1].close;
      tr[i] = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    }
    if (n <= period) return tr;
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += tr[i];
    tr[period] = sum / period;
    for (let i = period + 1; i < n; i++) {
      tr[i] = (tr[i - 1] * (period - 1) + tr[i]) / period;
    }
    return tr;
  }

  // SuperTrend: a trailing stop that hugs price and flips sides on
  // breakout. Emitted as a single line whose per-point color shows the
  // current trend (green = following the up-side lower band, red = the
  // down-side upper band). Canonical ATR-period implementation.
  function computeSuperTrend(bars, period, multiplier) {
    const n = bars.length;
    if (n <= period) return [];
    const atr = computeATR(bars, period);
    const hl2 = bars.map((b) => (b.high + b.low) / 2);
    const basicUpper = [], basicLower = [], finalUpper = [], finalLower = [];
    for (let i = 0; i < n; i++) {
      basicUpper[i] = hl2[i] + multiplier * atr[i];
      basicLower[i] = hl2[i] - multiplier * atr[i];
      if (i === 0) {
        finalUpper[0] = basicUpper[0];
        finalLower[0] = basicLower[0];
      } else {
        finalUpper[i] = (basicUpper[i] < finalUpper[i - 1] || bars[i - 1].close > finalUpper[i - 1])
          ? basicUpper[i] : finalUpper[i - 1];
        finalLower[i] = (basicLower[i] > finalLower[i - 1] || bars[i - 1].close < finalLower[i - 1])
          ? basicLower[i] : finalLower[i - 1];
      }
    }
    const up = cssVar("--candle-up") || "#0EB07C";
    const down = cssVar("--candle-down") || "#F0434E";
    const out = [];
    let dir = 1;
    for (let i = period; i < n; i++) {
      if (i === period) {
        dir = bars[i].close > finalUpper[i] ? 1 : -1;
      } else if (dir === 1) {
        if (bars[i].close < finalLower[i]) dir = -1;
      } else {
        if (bars[i].close > finalUpper[i]) dir = 1;
      }
      out.push({
        time: bars[i].time,
        value: dir === 1 ? finalLower[i] : finalUpper[i],
        color: dir === 1 ? up : down
      });
    }
    return out;
  }

  function ema(seriesData, period) {
    if (seriesData.length < period) return [];
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += seriesData[i].value;
    let prev = sum / period;
    const out = [{ time: seriesData[period - 1].time, value: prev }];
    for (let i = period; i < seriesData.length; i++) {
      prev = seriesData[i].value * k + prev * (1 - k);
      out.push({ time: seriesData[i].time, value: prev });
    }
    return out;
  }

  function computeMACD(bars, fast, slow, signalPeriod) {
    const closeSeries = bars.map((b) => ({ time: b.time, value: b.close }));
    const emaFast = ema(closeSeries, fast);
    const emaSlow = ema(closeSeries, slow);
    if (!emaSlow.length) return { macd: [], signal: [], hist: [] };
    const fastMap = new Map(emaFast.map((p) => [p.time, p.value]));
    const macdLine = emaSlow.filter((p) => fastMap.has(p.time)).map((p) => ({ time: p.time, value: fastMap.get(p.time) - p.value }));
    const signal = ema(macdLine, signalPeriod);
    const signalMap = new Map(signal.map((p) => [p.time, p.value]));
    const macdAligned = macdLine.filter((p) => signalMap.has(p.time));
    const hist = macdAligned.map((p) => ({ time: p.time, value: p.value - signalMap.get(p.time) }));
    return { macd: macdAligned, signal, hist };
  }

  function computeRSI(bars, period) {
    if (bars.length < period + 1) return [];
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      if (diff >= 0) gains += diff; else losses -= diff;
    }
    let avgGain = gains / period, avgLoss = losses / period;
    const out = [rsiPoint(bars[period].time, avgGain, avgLoss)];
    for (let i = period + 1; i < bars.length; i++) {
      const diff = bars[i].close - bars[i - 1].close;
      const gain = diff > 0 ? diff : 0, loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out.push(rsiPoint(bars[i].time, avgGain, avgLoss));
    }
    return out;
  }

  function computeMFI(bars, period) {
    if (bars.length < period + 1) return [];
    const positiveFlows = new Array(bars.length).fill(0);
    const negativeFlows = new Array(bars.length).fill(0);
    let positiveTotal = 0;
    let negativeTotal = 0;
    const out = [];

    for (let i = 1; i < bars.length; i++) {
      const previous = bars[i - 1];
      const current = bars[i];
      const previousTypical = (previous.high + previous.low + previous.close) / 3;
      const currentTypical = (current.high + current.low + current.close) / 3;
      const volume = Number.isFinite(current.volume) && current.volume > 0 ? current.volume : 0;
      const flow = currentTypical * volume;

      if (currentTypical > previousTypical) positiveFlows[i] = flow;
      else if (currentTypical < previousTypical) negativeFlows[i] = flow;

      positiveTotal += positiveFlows[i];
      negativeTotal += negativeFlows[i];
      if (i > period) {
        positiveTotal -= positiveFlows[i - period];
        negativeTotal -= negativeFlows[i - period];
      }
      if (i >= period) {
        const totalFlow = positiveTotal + negativeTotal;
        const value = totalFlow === 0 ? 50 : positiveTotal / totalFlow * 100;
        out.push({ time: current.time, value });
      }
    }
    return out;
  }

  function rsiPoint(time, avgGain, avgLoss) {
    if (avgLoss === 0) return { time, value: 100 };
    const rs = avgGain / avgLoss;
    return { time, value: 100 - 100 / (1 + rs) };
  }

  /* ---------------------------------------------------------
     Topbar price + generic formatting
     --------------------------------------------------------- */

  function updateTopbarPrice(last, prev, meta) {
    const change = last.close - prev.close;
    const pct = prev.close ? (change / prev.close) * 100 : 0;
    const dir = change > 0 ? "up" : change < 0 ? "down" : "flat";
    const arrow = change > 0 ? "▲" : change < 0 ? "▼" : "•";
    const high = meta && Number.isFinite(meta.fiftyTwoWeekHigh) ? meta.fiftyTwoWeekHigh : null;
    const highGap = high && high > 0 ? ((last.close - high) / high) * 100 : null;
    const gapHtml = highGap == null
      ? ""
      : `<div class="price-meta ${highGap < 0 ? "down" : highGap > 0 ? "up" : "flat"}">${highGap < 0 ? "↓" : highGap > 0 ? "↑" : "•"} ${fmtPercent(Math.abs(highGap))} 52W</div>`;
    $("#priceBlock").html(gapHtml || `<div class="price-meta flat">—</div>`);
  }

  function calculateChangePercent(close, previousClose) {
    if (close == null || previousClose == null || previousClose === 0) return null;
    return ((close - previousClose) / previousClose) * 100;
  }

  function normalizeChartTime(time) {
    if (typeof time === "number") return time;
    if (time && typeof time === "object" &&
        Number.isInteger(time.year) && Number.isInteger(time.month) && Number.isInteger(time.day)) {
      return Date.UTC(time.year, time.month - 1, time.day) / 1000;
    }
    return null;
  }

  // Show the candle's change from the previous candle's close. Values passed
  // here are raw prices; callers reverse the % axis transform before calling.
  function chipPriceHTML(close, previousClose) {
    if (close == null) return "";
    const pct = calculateChangePercent(close, previousClose);
    if (pct === null) return `<b>${fmt(close)}</b>`;
    const dir = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
    return `<b>${fmt(close)}</b> <span class="chip-dir ${dir}">Δ ${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>`;
  }

  // After the crosshair leaves, point the price chip back at the last candle.
  function resetPriceChip(tfKey) {
    const full = candleCache[tfKey];
    const lastBar = full && full.length ? full[full.length - 1] : null;
    const $chip = $(`#chip-price-${tfKey}`);
    if (lastBar) {
      const previousClose = full.length > 1 ? full[full.length - 2].close : lastBar.close;
      $chip.html(chipPriceHTML(lastBar.close, previousClose));
    }
    else $chip.empty();
  }

  function resetVolumeChip(tfKey) {
    const bars = candleCache[tfKey];
    const relativeVolume = bars ? computeRelativeVolume20d(bars) : null;
    $(`#chip-volume-${tfKey}`).html(
      relativeVolume === null ? "" : `${RELATIVE_VOLUME_ICON} <b>${relativeVolume.toFixed(1)}x</b>`
    );
  }

  function fmtPercent(n) {
    if (n === null || n === undefined || isNaN(n)) return "—";
    return `${n >= 0 ? "+" : "-"}${Math.abs(n).toFixed(1)}%`;
  }

  function fmt(n) {
    if (n === null || n === undefined || isNaN(n)) return "—";
    return n.toFixed(n < 10 ? 3 : 2);
  }

  /* ---------------------------------------------------------
     9. Fetch helpers — race all CORS proxies at once, take the winner
     --------------------------------------------------------- */

  // Previously these were tried one at a time: if the first proxy was slow,
  // every load waited out its full timeout before even trying the next one.
  // Now all proxies are requested simultaneously and whichever responds
  // Fetch data through the controller proxy endpoint
  // The controller handles all server-side requests to Yahoo Finance, eliminating CORS issues
  const FETCH_TIMEOUT_MS = 15000;

  function extractMeta(json) {
    const result = json && json.chart && json.chart.result && json.chart.result[0];
    return result && result.meta ? result.meta : null;
  }

  function recentHighHistoryPointsNeeded(months) {
    return 252 + months * 22 + 5;
  }

  function subtractUtcMonths(date, months) {
    const result = new Date(date);
    const day = result.getUTCDate();
    result.setUTCDate(1);
    result.setUTCMonth(result.getUTCMonth() - months);
    const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
    result.setUTCDate(Math.min(day, lastDay));
    return result;
  }

  function findRecentHighTouches(candles, allTimeHigh, months) {
    const cutoff = Math.floor(subtractUtcMonths(new Date(), months).getTime() / 1000);
    const touches = { allTimeHigh: false, fiftyTwoWeekHigh: false };
    const highIndices = [];
    let highHead = 0;

    for (let i = 0; i < candles.length; i++) {
      const high = candles[i].high;
      const firstInWindow = Math.max(0, i - 251);
      while (highHead < highIndices.length && highIndices[highHead] < firstInWindow) highHead++;
      while (highIndices.length > highHead &&
          candles[highIndices[highIndices.length - 1]].high <= high) {
        highIndices.pop();
      }
      highIndices.push(i);

      if (candles[i].time < cutoff) continue;
      if (Number.isFinite(allTimeHigh) && allTimeHigh > 0 && high >= allTimeHigh * 0.999) {
        touches.allTimeHigh = true;
      }
      const rollingHigh = candles[highIndices[highHead]].high;
      if (high >= rollingHigh * 0.999) touches.fiftyTwoWeekHigh = true;
      if (touches.allTimeHigh && touches.fiftyTwoWeekHigh) break;

      if (highHead > 256) {
        highIndices.splice(0, highHead);
        highHead = 0;
      }
    }
    return touches;
  }

  function extractYahooError(json) {
    const err = json && json.chart && json.chart.error;
    if (!err) return null;
    return err.description || err.code || null;
  }

  function syncPendingSymbols(stocks) {
    const pending = stocks.filter((stock) => {
      if (getSyncStatus(stock.s) === "not-found") return false;
      const meta = getQuoteMeta(stock);
      const filters = SETTINGS.filters;
      const relativeVolumeDataMissing = !meta ||
        !Object.prototype.hasOwnProperty.call(meta, "relativeVolume20d");
      const recentHighDataMissing = filters.recentHighEnabled &&
        (!meta || meta.recentHighMonths !== filters.recentHighMonths ||
          typeof meta.recentAllTimeHighTouch !== "boolean" ||
          typeof meta.recentFiftyTwoWeekHighTouch !== "boolean");
      return !window.StockPrediction || !StockPrediction.hasBars(stock.s) || !meta ||
        !Number.isFinite(meta.allTimeHigh) ||
        relativeVolumeDataMissing ||
        recentHighDataMissing ||
        (filters.aboveSma.D && typeof meta.aboveSma5 !== "boolean") ||
        (filters.aboveSma.W && typeof meta.aboveSma5Weekly !== "boolean") ||
        (filters.aboveSma.M && typeof meta.aboveSma5Monthly !== "boolean");
    });
    return syncSymbols(pending);
  }

  function syncSymbols(stocks) {
    if (syncInProgress || !stocks.length) return Promise.resolve();
    syncInProgress = true;
    syncStopRequested = false;
    updateSyncSummary();
    stocks.forEach((stock) => {
      setSyncStatus(stock.s, "syncing");
      updateRowSyncBadge(stock.s, "syncing");
    });
    renderList(filtered, $("#searchInput").val().trim());

    const source = DataSources.get(SETTINGS.dataSource);
    const queue = stocks.slice();
    const concurrency = 6;
    let index = 0;

    const worker = async () => {
      while (index < queue.length && !syncStopRequested) {
        const currentIndex = index++;
        const stock = queue[currentIndex];
        if (!stock) continue;
        try {
          const interval = source.mapInterval("D");
          const range = source.mapRange("D", historyPointsNeeded("D"));
          const candidates = buildSymbolCandidates(stock, source);
          let payload = null;
          let notFound = false;

          for (const symbol of candidates) {
            const proxyUrl = `${CONTROLLER_PROXY}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
            try {
              const request = fetchWithControllerProxy(proxyUrl);
              syncAbortControllers.add(request.controllers[0]);
              const { promise } = request;
              const json = await promise;
              syncAbortControllers.delete(request.controllers[0]);
              if (extractYahooError(json)) {
                notFound = true;
                continue;
              }
              const candles = source.parseCandles(json);
              if (!candles.length) {
                notFound = true;
                continue;
              }
              let allTimeHigh = null;
              let aboveSma5Monthly = null;
              try {
                const historyInterval = source.mapInterval("M");
                const historyRange = source.mapRange("M", Infinity);
                const historyUrl = `${CONTROLLER_PROXY}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(historyInterval)}&range=${encodeURIComponent(historyRange)}`;
                const historyRequest = fetchWithControllerProxy(historyUrl);
                syncAbortControllers.add(historyRequest.controllers[0]);
                const historyJson = await historyRequest.promise;
                syncAbortControllers.delete(historyRequest.controllers[0]);
                const history = source.parseCandles(historyJson);
                const highs = history.map((bar) => bar.high).filter((high) => Number.isFinite(high) && high > 0);
                allTimeHigh = highs.length ? Math.max(...highs) : null;
                const monthlySma = computeSMA(history, 5);
                const lastMonthly = history[history.length - 1];
                if (lastMonthly && monthlySma.length) {
                  aboveSma5Monthly = lastMonthly.close > monthlySma[monthlySma.length - 1].value;
                }
              } catch (err) {
                // The primary quote remains usable even when full history is unavailable.
              }
              let recentAllTimeHighTouch = null;
              let recentFiftyTwoWeekHighTouch = null;
              let recentHighMonths = null;
              if (SETTINGS.filters.recentHighEnabled) {
                recentHighMonths = normalizeRecentHighMonths(SETTINGS.filters.recentHighMonths);
                try {
                  const requiredBars = recentHighHistoryPointsNeeded(recentHighMonths);
                  let touchCandles = candles;
                  let touchHistoryAvailable = touchCandles.length >= requiredBars;
                  if (touchCandles.length < requiredBars) {
                    const touchRange = source.mapRange("D", Math.max(historyPointsNeeded("D"), requiredBars));
                    const touchUrl = `${CONTROLLER_PROXY}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(touchRange)}`;
                    const touchRequest = fetchWithControllerProxy(touchUrl);
                    syncAbortControllers.add(touchRequest.controllers[0]);
                    try {
                      const touchJson = await touchRequest.promise;
                      const touchError = extractYahooError(touchJson);
                      if (touchError) {
                        console.warn(`[${stock.s}] recent-high history unavailable: ${touchError}`);
                        touchCandles = [];
                      } else {
                        touchCandles = source.parseCandles(touchJson);
                        touchHistoryAvailable = touchCandles.length > 0;
                      }
                    } finally {
                      syncAbortControllers.delete(touchRequest.controllers[0]);
                    }
                  }
                  if (touchHistoryAvailable && touchCandles.length) {
                    const touches = findRecentHighTouches(touchCandles, allTimeHigh, recentHighMonths);
                    recentAllTimeHighTouch = touches.allTimeHigh;
                    recentFiftyTwoWeekHighTouch = touches.fiftyTwoWeekHigh;
                  } else {
                    console.warn(`[${stock.s}] recent-high history returned no usable candles`);
                  }
                } catch (err) {
                  if (err && err.name !== "AbortError") {
                    console.warn(`[${stock.s}] recent-high history unavailable`, err);
                  }
                }
              }
              let aboveSma5Weekly = null;
              if (SETTINGS.filters.aboveSma.W) {
                try {
                  const weeklyInterval = source.mapInterval("W");
                  const weeklyRange = source.mapRange("W", 100);
                  const weeklyUrl = `${CONTROLLER_PROXY}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(weeklyInterval)}&range=${encodeURIComponent(weeklyRange)}`;
                  const weeklyRequest = fetchWithControllerProxy(weeklyUrl);
                  syncAbortControllers.add(weeklyRequest.controllers[0]);
                  const weeklyJson = await weeklyRequest.promise;
                  syncAbortControllers.delete(weeklyRequest.controllers[0]);
                  const weekly = source.parseCandles(weeklyJson);
                  const weeklySma = computeSMA(weekly, 5);
                  const lastWeekly = weekly[weekly.length - 1];
                  if (lastWeekly && weeklySma.length) {
                    aboveSma5Weekly = lastWeekly.close > weeklySma[weeklySma.length - 1].value;
                  }
                } catch (err) {
                  // The primary quote remains usable when weekly history is unavailable.
                }
              }
              const barCount = Number(getChartSetting("D", "barCount", DEFAULT_CHART_SETTINGS.barCount));
              const bars = barCount > 0 ? candles.slice(-barCount) : candles;
              if (window.StockPrediction) StockPrediction.cacheBars(stock.s, candles);
              const last = bars[bars.length - 1];
              const prev = bars.length > 1 ? bars[bars.length - 2] : last;
              const change = last.close - prev.close;
              const changePct = prev.close ? (change / prev.close) * 100 : 0;
              const smaSeries = computeSMA(candles, 5);
              const sma5 = smaSeries.length ? smaSeries[smaSeries.length - 1].value : null;
              const latestDaily = candles[candles.length - 1];
              const aboveSma5 = sma5 != null && latestDaily.close > sma5;
              const relativeVolume20d = computeRelativeVolume20d(candles);
              const meta = extractMeta(json);
              payload = {
                price: last.close,
                change,
                changePct,
                aboveSma5,
                relativeVolume20d,
                aboveSma5Weekly,
                aboveSma5Monthly,
                sma5,
                fiftyTwoWeekHigh: meta && Number.isFinite(meta.fiftyTwoWeekHigh) ? meta.fiftyTwoWeekHigh : null,
                allTimeHigh,
                recentHighMonths,
                recentAllTimeHighTouch,
                recentFiftyTwoWeekHighTouch
              };
              break;
            } catch (err) {
              if (err && err.name === "AbortError") break;
              // Try the next symbol candidate if this one fails.
            }
          }

          if (!payload) {
            setSyncStatus(stock.s, notFound ? "not-found" : "error", notFound ? "Symbol not found" : "No data returned");
            updateRowSyncBadge(stock.s, notFound ? "not-found" : "error");
            continue;
          }

          quoteCache[stock.s] = payload;
          quoteCache[stock.s.toUpperCase()] = payload;
          quoteCache[stock.s.toLowerCase()] = payload;
          const resolved = source.resolveSymbol(stock);
          quoteCache[resolved] = payload;
          quoteCache[resolved.toUpperCase()] = payload;
          quoteCache[resolved.toLowerCase()] = payload;
          updateMarketBreadth();
          setSyncStatus(stock.s, "synced");
          updateRowSyncBadge(stock.s, "synced");
        } catch (err) {
          setSyncStatus(stock.s, "error", err && err.message ? err.message : "Sync failed");
          console.warn(`[${stock.s}] change load failed`, err);
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
    return Promise.allSettled(workers).then(() => {
      syncAbortControllers.clear();
      if (syncStopRequested) {
        stocks.forEach((stock) => {
          if (getSyncStatus(stock.s) === "syncing") setSyncStatus(stock.s, "pending");
        });
      }
      const syncWeeklyAfterCurrentRun = weeklySmaSyncPending && SETTINGS.filters.aboveSma.W && !syncStopRequested;
      weeklySmaSyncPending = false;
      syncInProgress = false;
      saveSyncStore();
      refreshFilteredList();
      updateSyncSummary();
      if (window.StockPrediction) StockPrediction.renderUniverse(filtered, quoteCache, currentStock);
      if (syncWeeklyAfterCurrentRun) syncPendingSymbols(STOCKS);
      if (universeSyncPending) {
        universeSyncPending = false;
        syncPendingSymbols(STOCKS);
      }
    });
  }

  function fetchWithControllerProxy(proxyUrl) {
    const controller = new AbortController();
    const promise = fetchWithTimeout(proxyUrl, FETCH_TIMEOUT_MS, controller);
    return { promise, controllers: [controller] };
  }

  function fetchWithTimeout(url, ms, controller) {
    const timer = setTimeout(() => controller.abort(), ms);
    return fetch(url, { cache: "no-store", signal: controller.signal })
      .then((r) => {
        clearTimeout(timer);
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .catch((err) => { clearTimeout(timer); throw err; });
  }

  /* ---------------------------------------------------------
     10. Misc UI: mobile sidebar toggle
     --------------------------------------------------------- */

  function bindGlobalUI() {
    const fullscreenElement = document.documentElement;
    const fullscreenButton = $("#fullscreenBtn");
    const fullscreenAvailable = Boolean(fullscreenElement.requestFullscreen && document.exitFullscreen);
    fullscreenButton.prop("disabled", !fullscreenAvailable);

    const updateFullscreenButton = () => {
      const active = document.fullscreenElement === fullscreenElement;
      fullscreenButton
        .attr("aria-pressed", String(active))
        .attr("aria-label", active ? "Exit fullscreen" : "Enter fullscreen")
        .attr("title", active ? "Exit fullscreen (Esc)" : "Enter fullscreen");
    };

    fullscreenButton.on("click", async function () {
      if (!fullscreenAvailable) return;
      try {
        if (document.fullscreenElement === fullscreenElement) await document.exitFullscreen();
        else await fullscreenElement.requestFullscreen();
      } catch (error) {
        fullscreenButton.attr("title", "Fullscreen could not be started");
      }
    });
    document.addEventListener("fullscreenchange", updateFullscreenButton);
    updateFullscreenButton();

    $("#indexSelect").on("change", function () {
      changeIndexUniverse($(this).val());
    });
    $("#previousIndexBtn").on("click", function () {
      navigateIndex(-1);
    });
    $("#nextIndexBtn").on("click", function () {
      navigateIndex(1);
    });

    $("#menuToggle").on("click", function () {
      const mobile = window.matchMedia("(max-width: 760px)").matches;
      if (mobile) {
        $("#sidebar").addClass("open");
        $("#scrim").addClass("show");
      } else {
        const hidden = $("#app").toggleClass("sidebar-hidden").hasClass("sidebar-hidden");
        try { localStorage.setItem("sc.sidebarHidden", hidden ? "1" : ""); } catch (err) { /* storage may be unavailable */ }
      }
    });
    $("#scrim").on("click", closeSidebarOnMobile);
    $("#analysisBtn").on("click", function () {
      const showingAnalysis = activeView === "analysis";
      setAnalysisView(!showingAnalysis);
      if (!showingAnalysis && window.StockPrediction) {
        if (currentStock && candleCache.D) {
          StockPrediction.update(
            currentStock, candleCache.D, charts.D, "D", filtered, quoteCache,
            SETTINGS.winRateHeaderValuesEnabled, SETTINGS.winRateChartLinesEnabled
          );
        } else {
          StockPrediction.renderUniverse(filtered, quoteCache, currentStock);
        }
      }
    });
    $("#columnInfoBtn").on("click", function (event) {
      event.stopPropagation();
      $("#columnInfoPopover").toggleClass("show");
      initPopoverTabs();
    });
    $("#columnInfoPopover").on("click", function (event) {
      event.stopPropagation();
    });
    $("#trendlineInfoBtn").on("click", function (event) {
      event.stopPropagation();
      const isOpen = $("#trendlineInfoPopover").toggleClass("show").hasClass("show");
      $(this).attr("aria-expanded", String(isOpen));
    });
    $("#trendlineInfoPopover").on("click", function (event) {
      event.stopPropagation();
    });
    $(document).on("click", function () {
      $("#columnInfoPopover").removeClass("show");
      $("#trendlineInfoPopover").removeClass("show");
      $("#trendlineInfoBtn").attr("aria-expanded", "false");
    });
    $(document).on("click", ".row-chart-btn", function (event) {
      event.preventDefault();
      event.stopPropagation();
      const symbol = String($(this).data("symbol") || "");
      openChartForSymbol(symbol);
    });
    $(document).on("click", ".prediction-stock-cell", function (event) {
      if ($(event.target).closest(".row-chart-btn").length) return;
      openChartForSymbol(String($(this).data("symbol") || ""));
    });
    $(document).on("keydown", ".prediction-stock-cell", function (event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      openChartForSymbol(String($(this).data("symbol") || ""));
    });

    function openChartForSymbol(symbol) {
      const index = filtered.findIndex((stock) => stock.s === symbol);
      if (index >= 0) selectByFilteredIndex(index);
      setAnalysisView(false);
    }
  }

  function setAnalysisView(showAnalysis) {
    setActiveView(showAnalysis ? "analysis" : "stocks");
  }

  function setActiveView(view) {
    activeView = view;
    $("#stockChartView").toggle(view === "stocks");
    $("#analysisView").toggleClass("show", view === "analysis");
    $("#analysisBtn").toggleClass("active", view === "analysis").attr({
      "aria-pressed": String(view === "analysis"),
      title: view === "analysis" ? "Show charts" : "Show analysis table",
      "aria-label": view === "analysis" ? "Show charts" : "Show analysis table"
    });
  }

  function initPopoverTabs() {
    const popover = $("#columnInfoPopover");
    if (popover.data("tabsInited")) return;
    popover.data("tabsInited", true);
    popover.on("click", ".popover-tab", function () {
      const tab = $(this).data("tab");
      popover.find(".popover-tab").removeClass("active");
      $(this).addClass("active");
      popover.find(".popover-panel").removeClass("active");
      popover.find(".popover-panel[data-panel='" + tab + "']").addClass("active");
    });
  }

  function closeSidebarOnMobile() {
    $("#sidebar").removeClass("open");
    $("#scrim").removeClass("show");
  }
})();
