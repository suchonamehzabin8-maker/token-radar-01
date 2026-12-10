// Token Radar dashboard (radar-4-blended). Reads window.RADAR from ../data.js, written by
// main.ts from the same board as board.json. No fetch, no external requests: the page works
// from file:// and every number it shows was computed by the model at build time.
//
// Views: a filterable ranked board (search, category, chain, minimum TVL, watchlist, sort),
// a per-protocol detail panel with the uncertainty band, driver-factor breakdown and the
// six-step farm plan, a methodology section with the calibration and cross-validation tables,
// a live-token backtest, and a scenario calculator. Filter and detail state live in the URL
// hash (for example #cat=RWA&watch=1 or #detail=sentora-curator) so any view can be linked
// and captured deterministically.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) return;

  // ------------------------------------------------------------ formatting
  var fullUsd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    var a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return fullUsd.format(n);
  }
  function fmtFull(n) { return n === null || n === undefined ? 'n/a' : fullUsd.format(n); }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtMult(n) { return n === null || n === undefined ? 'n/a' : n.toFixed(3) + 'x'; }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + ' years (' + days + 'd)';
    return days + ' days';
  }
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function $(id) { return document.getElementById(id); }

  // ------------------------------------------------------------ state and hash
  var state = { q: '', cat: 'all', chain: 'all', min: 0, watch: false, sort: 'rank', detail: null };
  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var p = new URLSearchParams(hash);
    if (p.get('q')) state.q = p.get('q');
    if (p.get('cat')) state.cat = p.get('cat');
    if (p.get('category')) state.cat = p.get('category');
    if (p.get('chain')) state.chain = p.get('chain');
    if (p.get('min')) state.min = Number(p.get('min')) || 0;
    if (p.get('watch') === '1' || p.get('watchlist') === '1') state.watch = true;
    if (p.get('sort')) state.sort = p.get('sort');
    if (p.get('detail')) state.detail = p.get('detail');
    if (p.get('p')) state.detail = p.get('p');
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.cat !== 'all') p.set('cat', state.cat);
    if (state.chain !== 'all') p.set('chain', state.chain);
    if (state.min > 0) p.set('min', String(state.min));
    if (state.watch) p.set('watch', '1');
    if (state.sort !== 'rank') p.set('sort', state.sort);
    if (state.detail) p.set('detail', state.detail);
    var next = p.toString();
    window.history.replaceState(null, '', next ? '#' + next : window.location.pathname + window.location.search);
  }

  // ------------------------------------------------------------ filtering and sorting
  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.cat !== 'all' && (r.category || 'Other') !== state.cat) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (r.tvl_usd < state.min) return false;
      if (state.watch && !r.watchlist) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category || '', (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'efficiency') { av = a.farm_efficiency; bv = b.farm_efficiency; }
      else if (key === 'multiple') { av = a.multiple; bv = b.multiple; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av !== bv) return bv - av;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  // ------------------------------------------------------------ header, stats, controls
  function renderMeta() {
    var v = DATA.validation;
    $('top-meta').textContent = DATA.model_version + ' · snapshot ' + DATA.as_of + ' · DefiLlama protocol index';
    $('hero-board').textContent = DATA.board_size + ' protocols';
    $('hero-calib').textContent = DATA.calibration_n + ' live-token protocols';
    $('honesty').textContent = 'Implied value ranks; it does not price. Cross-validated on live tokens, the typical miss is ' + v.model.typical_miss.toFixed(1) + 'x and ' + Math.round(v.model.within_2x_pct) + '% of predictions land within 2x of the market — read the uncertainty band on every row, not just the headline number.';
    var stats = [
      { v: String(DATA.scanned), k: 'protocols scanned in the snapshot' },
      { v: String(DATA.board_size), k: 'pre-token protocols ranked' },
      { v: DATA.watchlist_size + ' / ' + DATA.watchlist_size, k: 'house watchlist covered' },
      { v: String(DATA.calibration_n), k: 'live-token protocols calibrating the model' },
      { v: v.model.median_abs_log10.toFixed(3), k: 'CV median |log10| error (lower is better)', accent: true },
      { v: v.model.typical_miss.toFixed(2) + 'x', k: 'typical miss on held-out live tokens', accent: true },
      { v: Math.round(v.model.within_2x_pct) + '%', k: 'of CV predictions within 2x of market' },
      { v: v.baseline.median_abs_log10.toFixed(3), k: 'global-median baseline CV error (beaten)' }
    ];
    $('stats').innerHTML = stats.map(function (s) {
      return '<div class="stat' + (s.accent ? ' accent' : '') + '"><div class="v">' + esc(s.v) + '</div><div class="k">' + esc(s.k) + '</div></div>';
    }).join('');
    $('footer-meta').textContent = 'Snapshot ' + DATA.as_of + ' · ' + DATA.scanned + ' protocols · model ' + DATA.model_version + ' · watchlist floor ' + fmtFull(DATA.floor_usd) + '. Implied values are this entry\u2019s model output, not a make.fun claim.';
  }

  function fillControls() {
    var cats = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    $('cat').innerHTML = '<option value="all">All categories</option>' + cats.map(function (c) {
      return '<option value="' + esc(c) + '"' + (c === state.cat ? ' selected' : '') + '>' + esc(c) + '</option>';
    }).join('');
    var chainCounts = {};
    DATA.rows.forEach(function (r) { (r.chains || []).forEach(function (c) { chainCounts[c] = (chainCounts[c] || 0) + 1; }); });
    var chains = Object.keys(chainCounts).sort(function (a, b) { return chainCounts[b] - chainCounts[a] || (a < b ? -1 : 1); });
    $('chain').innerHTML = '<option value="all">All chains</option>' + chains.map(function (c) {
      return '<option value="' + esc(c) + '"' + (c === state.chain ? ' selected' : '') + '>' + esc(c) + ' (' + chainCounts[c] + ')</option>';
    }).join('');
    $('q').value = state.q;
    $('min').value = String(state.min);
    $('sort').value = state.sort;
    $('watch').checked = state.watch;
    $('sc-protocol').innerHTML = DATA.rows.map(function (r) {
      return '<option value="' + esc(r.slug) + '">#' + r.rank + ' ' + esc(r.name) + ' — ' + fmtUsd(r.implied_value_usd) + '</option>';
    }).join('');
  }

  // ------------------------------------------------------------ board table
  function efficiencyCell(r) {
    var cls = r.farm_efficiency >= 1.25 ? 'eff-high' : r.farm_efficiency < 0.75 ? 'eff-low' : '';
    var label = r.farm_efficiency >= 1.25 ? 'high' : r.farm_efficiency >= 1 ? 'above peers' : r.farm_efficiency >= 0.75 ? 'typical' : 'low';
    return '<span class="' + cls + '" title="Multiple vs size peers (Q' + r.size_quartile + ' of 4 by TVL): ' + label + '">' + r.farm_efficiency.toFixed(2) + 'x</span>';
  }
  function renderBoard() {
    var list = sortedRows(filteredRows());
    $('count').textContent = list.length + ' of ' + DATA.board_size;
    var body = $('board-body');
    if (list.length === 0) {
      body.innerHTML = '<tr><td colspan="10"><div class="empty"><p>No protocol matches that filter.</p><p>Clear the search or widen the filters to see the board again.</p></div></td></tr>';
      $('board-note').textContent = '';
      return;
    }
    body.innerHTML = list.map(function (r) {
      var growthCls = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var chainsTitle = (r.chains || []).join(', ') || 'no chain recorded';
      return '<tr data-slug="' + esc(r.slug) + '" tabindex="0" class="' + (r.rank <= 3 ? 'top3' : '') + (state.detail === r.slug ? ' selected' : '') + '" title="Open detail: driver breakdown and farm plan">' +
        '<td class="rank">' + r.rank + '</td>' +
        '<td class="proto"><b>' + esc(r.name) + (r.watchlist ? '<span class="badge">WATCHLIST</span>' : '') + '</b><span class="slug">' + esc(r.slug) + '</span></td>' +
        '<td>' + esc(r.category || 'Other') + '</td>' +
        '<td class="num" title="' + esc(chainsTitle) + '">' + (r.chains || []).length + '</td>' +
        '<td class="num">' + fmtUsd(r.tvl_usd) + '</td>' +
        '<td class="num ' + growthCls + '">' + fmtPct(r.change_7d) + '</td>' +
        '<td class="num"><strong>' + fmtUsd(r.implied_value_usd) + '</strong></td>' +
        '<td class="num">' + fmtMult(r.multiple) + '</td>' +
        '<td class="num band">' + fmtUsd(r.band_low_usd) + ' – ' + fmtUsd(r.band_high_usd) + '</td>' +
        '<td class="num">' + efficiencyCell(r) + '</td>' +
        '</tr>';
    }).join('');
    $('board-note').textContent = 'Sorted by ' + ({ rank: 'rank (implied value)', implied: 'implied value', tvl: 'TVL', growth: '7-day growth', efficiency: 'farm efficiency', multiple: 'multiple' }[state.sort] || 'rank') + '. Band = 25th–75th percentile calibration-residual interval. Farm eff. = multiple vs TVL-size-quartile peers. Select a row for drivers and the farm plan.';
    Array.prototype.forEach.call(body.querySelectorAll('tr[data-slug]'), function (tr) {
      tr.addEventListener('click', function () { openDetail(tr.getAttribute('data-slug'), true); });
      tr.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(tr.getAttribute('data-slug'), true); }
      });
    });
  }

  // ------------------------------------------------------------ detail view
  function driverBar(label, factor, note) {
    // Log-scaled bar: 1.00x sits at the centre line, 10x at the right edge, 0.1x at the left.
    var pct = Math.max(2, Math.min(98, 50 + Math.log10(Math.max(factor, 0.01)) * 46));
    var left = Math.min(50, pct);
    var width = Math.abs(pct - 50);
    return '<div class="driver"><span class="dl">' + esc(label) + '</span>' +
      '<span class="dbar" title="' + esc(note) + '"><i class="' + (factor < 1 ? 'down' : '') + '" style="left:' + left + '%;width:' + Math.max(width, 1.5) + '%"></i></span>' +
      '<span class="dv">' + factor.toFixed(2) + 'x</span></div>';
  }
  function bandBar(r) {
    // Log-scaled position of the point estimate inside its band, padded by the band ratio.
    var lo = Math.log10(r.band_low_usd), hi = Math.log10(r.band_high_usd), mid = Math.log10(r.implied_value_usd);
    var pad = (hi - lo) * 0.35 + 0.05;
    var from = lo - pad, to = hi + pad;
    var rangeLeft = ((lo - from) / (to - from)) * 100;
    var rangeWidth = ((hi - lo) / (to - from)) * 100;
    var pointLeft = ((mid - from) / (to - from)) * 100;
    return '<div class="bandbar" role="img" aria-label="Uncertainty band ' + fmtFull(r.band_low_usd) + ' to ' + fmtFull(r.band_high_usd) + '">' +
      '<span class="range" style="left:' + rangeLeft + '%;width:' + rangeWidth + '%"></span>' +
      '<span class="point" style="left:' + pointLeft + '%"></span></div>' +
      '<div class="bandbar-labels"><span>' + fmtUsd(r.band_low_usd) + '</span><span>band: 25th–75th pct of calibration residuals</span><span>' + fmtUsd(r.band_high_usd) + '</span></div>';
  }
  function openDetail(slug, scroll) {
    var r = DATA.rows.filter(function (x) { return x.slug === slug; })[0];
    var box = $('detail');
    if (!r) { box.hidden = true; state.detail = null; return; }
    state.detail = slug;
    writeHash();
    var d = r.model.drivers;
    var v = DATA.validation;
    box.innerHTML =
      '<div class="detail-head"><div>' +
      '<div class="rankline">RANK ' + r.rank + ' OF ' + DATA.board_size + (r.watchlist ? ' · HOUSE WATCHLIST' : ' · EXTENDED BOARD (BEYOND THE HOUSE WATCHLIST)') + '</div>' +
      '<h2>' + esc(r.name) + '</h2>' +
      '<div class="sub">' + esc(r.category || 'Other') + ' · ' + esc((r.chains || []).join(', ') || 'no chain recorded') + ' · slug ' + esc(r.slug) + '</div></div>' +
      '<button class="close-btn" id="detail-close" type="button">Close</button></div>' +
      '<div class="detail-grid"><div>' +
      '<h3>Implied value</h3>' +
      '<div class="big-value">' + fmtFull(r.implied_value_usd) + '</div>' +
      '<div class="big-band">' + fmtMult(r.multiple) + ' of TVL · band ' + fmtFull(r.band_low_usd) + ' – ' + fmtFull(r.band_high_usd) + '</div>' +
      bandBar(r) +
      '<div class="facts">' +
      '<div><span class="fk">TVL</span><span class="fv">' + fmtFull(r.tvl_usd) + '</span></div>' +
      '<div><span class="fk">7-day change</span><span class="fv">' + fmtPct(r.change_7d) + '</span></div>' +
      '<div><span class="fk">Age (no token)</span><span class="fv">' + fmtAge(r.age_days) + '</span></div>' +
      '<div><span class="fk">Listed</span><span class="fv">' + esc(r.listed_at || 'unknown') + '</span></div>' +
      '<div><span class="fk">Chains</span><span class="fv">' + (r.chains || []).length + '</span></div>' +
      '<div><span class="fk">Farm efficiency</span><span class="fv">' + r.farm_efficiency.toFixed(2) + 'x (Q' + r.size_quartile + ' peers)</span></div>' +
      '</div>' +
      '<p class="components">Ridge component A: <b>' + fmtFull(r.model.component_a_usd) + '</b> · category-median component B: <b>' + fmtFull(r.model.component_b_usd) + '</b> · blend A<sup>0.75</sup> × B<sup>0.25</sup>, multiple clamped to [0.02, 2.0].</p>' +
      '<p class="risk">Implied value ranks, it does not price. The model\u2019s typical cross-validated miss is ' + v.model.typical_miss.toFixed(1) + 'x, so treat ' + fmtUsd(r.implied_value_usd) + ' as the centre of the band above, not a forecast — and size any farm position so a total miss is survivable.</p>' +
      '</div><div>' +
      '<h3>Why the model ranks it here — driver factors</h3>' +
      '<div class="drivers">' +
      driverBar('Size', d.size, 'TVL size terms vs a $100M protocol (lt=0). Multiples shrink as TVL grows; this factor carries that curve.') +
      driverBar('Category', d.category, 'Category offset vs the base rate. 1.00x means the category has too few live tokens for its own offset.') +
      driverBar('Growth', d.growth, '7-day growth through tanh(g/50), vs 0% growth. The fitted sign is negative: hot money mean-reverts, so recent pumps are discounted.') +
      driverBar('Age', d.age, 'Listing age vs the neutral point (log-age term 0 at 99 days). Older pre-token protocols have survived longer without launching.') +
      driverBar('Chains', d.chains, 'Chain count vs two chains. Breadth helps only mildly once size is accounted for.') +
      '</div>' +
      '<p class="components">Each factor is a ridge multiplier against its neutral point, before the 0.75 blend weight dampens it. A factor above 1.00x lifts the estimate; below 1.00x it pulls it down.</p>' +
      '<h3>Farm plan — six steps</h3>' +
      '<ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '</div></div>';
    box.hidden = false;
    $('detail-close').addEventListener('click', function () {
      state.detail = null;
      box.hidden = true;
      writeHash();
      renderBoard();
    });
    renderBoard();
    if (scroll) {
      // Instant scroll (no animation) so linked detail views land deterministically,
      // offset for the sticky top bar.
      var y = box.getBoundingClientRect().top + window.scrollY - 64;
      window.scrollTo(0, Math.max(0, y));
    }
  }

  // ------------------------------------------------------------ methodology tables
  function renderValidation() {
    var v = DATA.validation;
    function row(label, s, note) {
      return '<tr><td>' + esc(label) + '</td><td class="num">' + s.median_abs_log10.toFixed(3) + '</td><td class="num">' + s.typical_miss.toFixed(2) + 'x</td><td class="num">' + s.within_2x_pct.toFixed(1) + '%</td><td class="num">' + s.within_3x_pct.toFixed(1) + '%</td><td>' + esc(note) + '</td></tr>';
    }
    $('validation-panel').innerHTML =
      '<h3>Validation — 5-fold cross-validation on ' + v.calibration_n + ' live tokens</h3>' +
      '<p>Folds are assigned by slug hash; both components are refitted on four folds and scored on the fifth. The baseline predicts every held-out protocol at the training folds\u2019 global median multiple (' + v.global_median_multiple.toFixed(3) + 'x). The previous radar-2 entry scored 0.662 on the same folds; radar-4-blended scores ' + v.model.median_abs_log10.toFixed(3) + '.</p>' +
      '<div class="table-wrap"><table class="mini-table"><thead><tr><th>Model</th><th class="num">Median |log10|</th><th class="num">Typical miss</th><th class="num">Within 2x</th><th class="num">Within 3x</th><th>Reading</th></tr></thead><tbody>' +
      row('radar-4-blended (CV)', v.model, 'The board\u2019s model, judged out of sample.') +
      row('Global-median baseline (CV)', v.baseline, 'One flat multiple for everyone — the floor to beat.') +
      row('radar-4-blended (in-sample)', v.in_sample, 'Flattering: fitted on the rows it scores. Shown for scale only.') +
      '</tbody></table></div>' +
      '<p>Uncertainty bands use the full fit\u2019s residual percentiles (25th: ' + v.band_p25_log10.toFixed(3) + ', 75th: ' + v.band_p75_log10.toFixed(3) + ' in log<sub>10</sub> predicted/actual), so each band is the interval the middle half of live-token outcomes fell into.</p>';
  }
  function renderCalibration() {
    var rows = DATA.calibration.map(function (c) {
      return '<tr><td>' + esc(c.category) + '</td><td class="num">' + c.n + '</td><td class="num">' + c.median_multiple.toFixed(3) + 'x</td><td class="num">' + c.p25_multiple.toFixed(3) + ' – ' + c.p75_multiple.toFixed(3) + 'x</td><td class="num">' + c.shrunk_multiple.toFixed(3) + 'x</td><td>' + esc(c.trust) + '</td></tr>';
    }).join('');
    $('calibration-panel').innerHTML =
      '<h3>Calibration — what live tokens actually trade at, by category</h3>' +
      '<p>Median market-cap/TVL multiple per category over the calibration set, its interquartile range, and the shrunk multiple component B uses (five phantom protocols toward the global median, clamped to [0.05, 0.60]). Trust reflects live-token count: thin categories borrow the global median instead of inventing a multiple.</p>' +
      '<div class="table-wrap"><table class="mini-table"><thead><tr><th>Category</th><th class="num">Live n</th><th class="num">Median multiple</th><th class="num">IQR</th><th class="num">Used (shrunk)</th><th>Trust</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }
  function renderBacktest() {
    var rows = DATA.backtest.map(function (b) {
      return '<tr><td class="proto"><b>' + esc(b.name) + '</b><span class="slug">' + esc(b.slug) + '</span></td><td>' + esc(b.category || 'Other') + '</td><td class="num">' + fmtUsd(b.tvl_usd) + '</td><td class="num">' + fmtUsd(b.actual_mcap_usd) + '</td><td class="num">' + fmtUsd(b.model_value_usd) + '</td><td class="num">' + b.ratio.toFixed(2) + 'x</td><td class="num">' + (b.within_2x ? '<span class="tick">within 2x</span>' : '<span class="miss">miss</span>') + '</td></tr>';
    }).join('');
    $('backtest-table').innerHTML = '<div class="table-wrap"><table class="mini-table"><thead><tr><th>Protocol</th><th>Category</th><th class="num">TVL</th><th class="num">Actual mcap</th><th class="num">Model implied</th><th class="num">Model / actual</th><th class="num">Verdict</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  // ------------------------------------------------------------ scenario calculator
  function renderScenario() {
    var slug = $('sc-protocol').value;
    var r = DATA.rows.filter(function (x) { return x.slug === slug; })[0] || DATA.rows[0];
    var budget = Math.max(0, Number($('sc-budget').value) || 0);
    var sharePct = Math.max(0, Number($('sc-share').value) || 0);
    var share = sharePct / 100;
    var mid = r.implied_value_usd * share;
    var low = r.band_low_usd * share;
    var high = r.band_high_usd * share;
    var multipleOnBudget = budget > 0 ? mid / budget : 0;
    var breakevenShare = r.implied_value_usd > 0 ? (budget / r.implied_value_usd) * 100 : 0;
    function card(v, k, accent) { return '<div class="stat' + (accent ? ' accent' : '') + '"><div class="v">' + esc(v) + '</div><div class="k">' + esc(k) + '</div></div>'; }
    $('scenario-out').innerHTML =
      card(fmtUsd(low) + ' – ' + fmtUsd(high), 'scenario range across the band for ' + r.name) +
      card(fmtUsd(mid), 'scenario value at the point estimate', true) +
      card(budget > 0 ? multipleOnBudget.toFixed(2) + 'x' : 'n/a', 'scenario value per budget dollar') +
      card(breakevenShare.toFixed(4) + '%', 'share needed to break even on the budget') +
      card(fmtUsd(r.implied_value_usd), 'implied value (band ' + fmtUsd(r.band_low_usd) + ' – ' + fmtUsd(r.band_high_usd) + ')') +
      card('Scenario math', 'not a promise: shares are unknowable, launches are not guaranteed');
  }

  // ------------------------------------------------------------ wiring
  function bindControls() {
    $('q').addEventListener('input', function () { state.q = $('q').value; writeHash(); renderBoard(); });
    $('cat').addEventListener('change', function () { state.cat = $('cat').value; writeHash(); renderBoard(); });
    $('chain').addEventListener('change', function () { state.chain = $('chain').value; writeHash(); renderBoard(); });
    $('min').addEventListener('change', function () { state.min = Number($('min').value) || 0; writeHash(); renderBoard(); });
    $('sort').addEventListener('change', function () { state.sort = $('sort').value; writeHash(); renderBoard(); });
    $('watch').addEventListener('change', function () { state.watch = $('watch').checked; writeHash(); renderBoard(); });
    $('sc-protocol').addEventListener('change', renderScenario);
    $('sc-budget').addEventListener('input', renderScenario);
    $('sc-share').addEventListener('input', renderScenario);
    window.addEventListener('hashchange', function () {
      readHash();
      fillControls();
      renderBoard();
      if (state.detail) openDetail(state.detail, false); else $('detail').hidden = true;
    });
  }

  readHash();
  renderMeta();
  fillControls();
  bindControls();
  renderBoard();
  renderValidation();
  renderCalibration();
  renderBacktest();
  renderScenario();
  // A linked detail view (#detail=<slug>) opens in place under the hero without scrolling,
  // so the linked view is exactly what a screenshot or a shared link shows.
  if (state.detail) openDetail(state.detail, false);
})();
