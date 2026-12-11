// Igris dashboard. Plain browser JavaScript: no build step, no framework.
// All text from the API (token names come from CoinGecko) is set with textContent, never innerHTML.

const $ = (id) => document.getElementById(id);

/** Creates an element: h("li", { class: "x" }, "text", childNode). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const usd = (n, digits) => {
  if (!Number.isFinite(n)) return "–";
  const abs = Math.abs(n);
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  // Prices under $1 (memecoins trade at fractions of a cent) keep 4 significant digits.
  if (digits === undefined && abs < 1 && abs > 0) return `$${n.toLocaleString("en-US", { maximumSignificantDigits: 4 })}`;
  if (digits === undefined) digits = abs >= 1000 ? 0 : 2;
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits })}`;
};
const usdShort = (n) => (n >= 1e6 ? `$${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : `$${n.toFixed(0)}`);
const pct = (f, d = 2) => (Number.isFinite(f) ? `${(f * 100).toFixed(d)}%` : "–");
const num = (n, d = 2) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: d }) : "–");
const duration = (min) => (min < 1 ? "at once" : min < 90 ? `${Math.round(min)} min` : `${(min / 60).toFixed(1)} h`);

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- state ----------

const state = { status: null, analysis: null, input: null, run: null, source: null, wallet: null };

const EXAMPLES = [
  { label: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", amount: 5_000_000 },
  { label: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", amount: 40_000_000_000 },
  { label: "WIF", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", amount: 1_000_000 },
];

// ---------- status ----------

async function loadStatus() {
  try {
    state.status = await api("/api/status");
    const s = state.status;
    const el = $("status");
    el.textContent = s.liveEnabled ? "Live swaps enabled" : "Dry run mode";
    el.classList.toggle("live", s.liveEnabled);
    $("live-wrap").hidden = !s.liveEnabled;
    if (s.agentWallet) {
      $("fund").hidden = false;
      $("agent-addr").textContent = s.agentWallet;
    }
  } catch (e) {
    $("status").textContent = "Server unreachable";
  }
}

// ---------- plan ----------

const form = $("plan-form");
for (const ex of EXAMPLES) {
  $("quick").append(
    h("button", { type: "button", title: `${num(ex.amount, 0)} ${ex.label}` }, ex.label),
  );
  $("quick").lastChild.addEventListener("click", () => {
    form.mint.value = ex.mint;
    form.amount.value = ex.amount;
  });
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const fd = new FormData(form);
  const input = {
    mint: String(fd.get("mint")).trim(),
    amount: Number(fd.get("amount")),
    mode: fd.get("mode"),
    interval: Number(fd.get("interval") || 5),
  };
  const btn = $("plan-btn");
  btn.disabled = true;
  btn.textContent = "Reading the market…";
  $("results").setAttribute("aria-busy", "true");
  $("empty").hidden = false;
  $("empty").replaceChildren(h("p", {}, "Fetching CoinGecko pool data and quoting the sale on Jupiter at ten sizes…"));
  try {
    const a = await api("/api/analyze", input);
    state.analysis = a;
    state.input = input;
    renderAnalysis(a);
    refreshAgentBalance();
  } catch (e) {
    $("analysis").hidden = true;
    $("empty").hidden = false;
    $("empty").replaceChildren(h("p", { class: "error", role: "alert" }, e.message));
  } finally {
    btn.disabled = false;
    btn.textContent = "Plan exit";
    $("results").removeAttribute("aria-busy");
  }
});

function renderAnalysis(a) {
  const { snapshot: s, plan: p } = a;
  $("empty").hidden = true;
  $("analysis").hidden = false;

  $("token-head").replaceChildren(
    h("h2", {}, `${num(p.positionTokens, p.positionTokens >= 1000 ? 0 : 4)} ${s.token.symbol}`),
    h("span", {}, `${s.token.name} · ${usd(s.priceUsd)} · position ${usd(p.positionUsd)}`),
  );

  $("c-once").textContent = usd(a.allAtOnce.receivedUsdc);
  $("c-once-sub").textContent = `${pct(a.allAtOnce.impact)} price impact in one swap`;
  if (a.fitsAtOnce) {
    $("c-plan").textContent = "1 swap";
    $("c-plan-sub").textContent = `Within the ${pct(p.limits.maxImpact, 1)} limit: no need to split`;
    $("c-save").textContent = usd(0);
    $("c-save-sub").textContent = "This size is already safe to sell at once";
  } else {
    $("c-plan").textContent = `${num(p.tranches, 0)} tranches`;
    const measured = a.options.find((o) => o.id === p.mode)?.impact ?? p.estImpactPerTranche;
    $("c-plan-sub").textContent = `${usd(p.trancheUsd)} every ${p.intervalMin} min · ${duration(p.etaMin)} · ${pct(measured)} impact each (live quote)`;
    $("c-save").textContent = `${usdShort(a.estSavedLowUsd)}–${usdShort(a.estSavedUsd)}`;
    $("c-save-sub").textContent =
      a.priceRiskUsd > 0
        ? `more than selling at once · ±${usdShort(a.priceRiskUsd)} price risk while it sells`
        : "more than selling it all at once (live quotes)";
  }

  const reasons = $("reasons");
  reasons.replaceChildren(
    ...p.reasoning.map((r) => h("li", {}, r)),
    ...p.warnings.map((w) => h("li", { class: "warn" }, w)),
    h("li", {}, `Before every tranche Igris refreshes this data and re-quotes the sale on Jupiter. If the live impact is over the limit it halves the tranche, and if it is still too high it waits.`),
  );

  const rows = [
    ["Price", usd(s.priceUsd)],
    ["Liquidity (all pools)", usd(s.liquidityUsd)],
    ["Volume, last hour", usd(s.volumeUsd.h1)],
    ["Volume, 24h", usd(s.volumeUsd.h24)],
    ["Buys / sells, last hour", `${num(s.txH1.buys, 0)} / ${num(s.txH1.sells, 0)}`],
    ["Price change, 1h", s.priceChangePct.h1 === undefined ? "–" : `${num(s.priceChangePct.h1)}%`],
    ["Hourly volatility", s.hourlyVolatilityPct === undefined ? "–" : `${num(s.hourlyVolatilityPct)}%`],
    ["Deepest pool", s.topPools[0] ? `${s.topPools[0].dex} · ${usd(s.topPools[0].reserveUsd)}` : "–"],
  ];
  $("market").replaceChildren(...rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));

  drawChart(a);
  renderOptions(a);
  renderSafety(a.safety);
  resetRun();
}

const OPTION_NAMES = { at_once: "All at once", urgent: "Urgent", normal: "Normal", patient: "Patient" };

function renderOptions(a) {
  const selected = state.input?.mode;
  const head = h("tr", {}, ...["", "Sales", "Time", "Impact cost", "Price risk (1σ)", "Total"].map((t) => h("th", {}, t)));
  const rows = a.options.map((o) => {
    const tr = h(
      "tr",
      { class: [o.id === a.recommended ? "best" : "", o.id === selected ? "selected" : "", o.id !== "at_once" ? "pick" : ""].join(" ").trim() || undefined, title: o.id !== "at_once" ? `Plan with ${OPTION_NAMES[o.id]} mode` : undefined },
      h("td", {}, o.id !== "at_once" ? h("button", { type: "button", class: "row-pick", "aria-label": `Plan with ${OPTION_NAMES[o.id]} mode`, "aria-pressed": o.id === selected ? "true" : "false" }, OPTION_NAMES[o.id]) : OPTION_NAMES[o.id], o.id === a.recommended ? h("span", { class: "badge" }, "best") : null),
      h("td", {}, num(o.tranches, 0)),
      h("td", {}, duration(o.etaMin)),
      h("td", {}, usd(o.impactCostUsd, 0), h("small", {}, ` ${pct(o.impact)}/sale`)),
      h("td", {}, o.priceRiskUsd > 0 ? `±${usd(o.priceRiskUsd, 0)}` : "–"),
      h("td", {}, usd(o.totalUsd, 0)),
    );
    if (o.id !== "at_once") {
      tr.addEventListener("click", () => {
        const radio = form.querySelector(`input[name="mode"][value="${o.id}"]`);
        if (radio && !radio.checked && !$("plan-btn").disabled) {
          radio.checked = true;
          form.requestSubmit();
        }
      });
    }
    return tr;
  });
  $("options").replaceChildren(h("thead", {}, head), h("tbody", {}, ...rows));
  $("options-note").textContent =
    `${a.recommendedWhy} Impact cost counts the pessimistic case where half of each sale's price drop is still there at the next sale. Click a mode to plan with it.`;
}

function renderSafety(r) {
  const el = $("safety");
  if (!r) {
    el.replaceChildren(h("p", { class: "fine" }, "CoinGecko token info could not be read; the exit does not depend on it."));
    return;
  }
  const i = r.info;
  const yes = (v, on, off) => (v === undefined ? "unknown" : v ? on : off);
  const rows = [
    ["Mint authority", yes(i.mintAuthority, "active", "revoked")],
    ["Freeze authority", yes(i.freezeAuthority, "active", "revoked")],
    ["Holders", i.holders === undefined ? "unknown" : num(i.holders, 0)],
    ["Top 10 wallets hold", i.top10Pct === undefined ? "unknown" : `${num(i.top10Pct, 1)}%`],
    ["Honeypot", yes(i.honeypot, "yes", "no")],
    ["GeckoTerminal score", i.gtScore === undefined ? "unknown" : `${num(i.gtScore, 0)} / 100`],
  ];
  el.replaceChildren(
    ...[
    h("div", { class: `level ${r.level}` }, r.level === "ok" ? "No warning signs" : r.level === "watch" ? "Worth knowing" : "Danger"),
    h("dl", { class: "market" }, ...rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    r.flags.length ? h("ul", { class: "reasons flags" }, ...r.flags.map((f) => h("li", { class: f.level === "danger" ? "bad" : "warn" }, f.message))) : null,
    ].filter(Boolean),
  );
}

// ---------- chart ----------

const SVG = "http://www.w3.org/2000/svg";
function s(tag, attrs = {}, text) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

function drawChart(a) {
  const pts = a.curve.filter((c) => c.sellUsd > 0);
  const W = 800, H = 300, L = 56, R = 20, T = 16, B = 40;
  const limit = a.plan.limits.maxImpact;
  const xs = pts.map((c) => c.sellUsd);
  const x0 = Math.min(...xs, a.plan.trancheUsd), x1 = Math.max(...xs);
  const yMaxData = Math.max(limit * 1.5, ...pts.map((c) => Math.max(c.measured ?? 0, c.model)));
  const y1 = Math.min(yMaxData * 1.1, 1);
  const lx = (v) => (x1 === x0 ? L : L + ((Math.log(v) - Math.log(x0)) / (Math.log(x1) - Math.log(x0))) * (W - L - R));
  const ly = (v) => T + (1 - Math.min(v, y1) / y1) * (H - T - B);

  const svg = s("svg", { viewBox: `0 0 ${W} ${H}` });
  const grid = s("g", { class: "grid" });
  for (let i = 0; i <= 4; i++) {
    const v = (y1 * i) / 4;
    grid.append(s("line", { x1: L, x2: W - R, y1: ly(v), y2: ly(v) }), s("text", { x: L - 8, y: ly(v) + 4, "text-anchor": "end" }, pct(v, v < 0.1 ? 1 : 0)));
  }
  const ticks = x1 === x0 ? [x0] : [0, 0.25, 0.5, 0.75, 1].map((t) => Math.exp(Math.log(x0) + t * (Math.log(x1) - Math.log(x0))));
  ticks.forEach((v, i) =>
    grid.append(s("text", { x: lx(v), y: H - 14, "text-anchor": i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle" }, usdShort(v))),
  );
  grid.append(s("text", { x: W - R, y: H - 1, "text-anchor": "end" }, "sale size (log scale)"));
  svg.append(grid);

  const path = (key) =>
    pts.filter((c) => Number.isFinite(c[key])).map((c, i) => `${i ? "L" : "M"}${lx(c.sellUsd).toFixed(1)},${ly(c[key]).toFixed(1)}`).join("");
  svg.append(s("path", { class: "model", d: path("model") }), s("path", { class: "measured", d: path("measured") }));
  svg.append(s("line", { class: "limit", x1: L, x2: W - R, y1: ly(limit), y2: ly(limit) }));
  for (const c of pts) if (Number.isFinite(c.measured)) svg.append(s("circle", { class: "pt", cx: lx(c.sellUsd), cy: ly(c.measured), r: 3 }));

  // Markers: one Igris tranche, and the whole position at once.
  const near = (usdV) => pts.reduce((b, c) => (Math.abs(Math.log(c.sellUsd / usdV)) < Math.abs(Math.log(b.sellUsd / usdV)) ? c : b), pts[0]);
  if (!a.fitsAtOnce) {
    const tx = lx(a.plan.trancheUsd), ty = ly(near(a.plan.trancheUsd).measured ?? a.plan.estImpactPerTranche);
    const right = tx > W * 0.7; // near the right edge, put the label on the left so it is not cut off
    svg.append(s("circle", { class: "tranche", cx: tx, cy: ty, r: 6 }), s("text", { class: "tag", x: right ? tx - 10 : tx + 10, y: ty - 10, "text-anchor": right ? "end" : "start" }, `Igris tranche ${usd(a.plan.trancheUsd)}`));
  }
  const wx = lx(a.plan.positionUsd), wy = ly(a.allAtOnce.impact);
  svg.append(s("circle", { class: "whole", cx: wx, cy: wy, r: 6 }), s("text", { class: "tag", x: wx - 10, y: wy - 12, "text-anchor": "end" }, `All at once: ${pct(a.allAtOnce.impact)}`));

  $("chart").replaceChildren(svg);
  $("chart").setAttribute("aria-label", a.fitsAtOnce
    ? `Price impact by sale size. Selling it all at once moves the price ${pct(a.allAtOnce.impact)}, within the mode limit of ${pct(limit)}.`
    : `Price impact by sale size. Selling it all at once moves the price ${pct(a.allAtOnce.impact)}; each Igris tranche of ${usd(a.plan.trancheUsd)} stays under the mode limit of ${pct(limit)}.`);
}

// ---------- run ----------

function resetRun() {
  if (state.source) state.source.close();
  state.source = null;
  state.run = null;
  $("feed").replaceChildren();
  $("progress").hidden = true;
  setRunning(false);
}

const guarding = () => $("run-kind").value === "guard";

function setRunning(on) {
  $("run-btn").disabled = on;
  $("stop-btn").hidden = !on;
  $("plan-btn").disabled = on;
  $("run-kind").disabled = on;
  $("run-btn").textContent = guarding()
    ? $("live").checked ? "Start live guard" : "Start dry-run guard"
    : $("live").checked ? "Start live exit" : "Start dry run";
}

const RUN_NOTES = {
  exit: {
    dry: "Dry run: the agent reads the live market and quotes every tranche, but sends nothing. Tranches are 3 seconds apart so you can watch it work.",
    live: "LIVE: the agent will sign and send real swaps from its wallet, one tranche every interval, until the amount is sold or you stop it.",
  },
  guard: {
    dry: "Guard (dry run): the agent re-reads the CoinGecko market every 5 seconds and runs the rug check. On two danger readings in a row, or a price under your stop-loss, it starts an urgent exit (simulated). Set a stop-loss just above the price to see it fire.",
    live: "LIVE guard: the agent checks the market every 2 minutes and, on a confirmed rug signal or your stop-loss, sells with real swaps from its wallet.",
  },
};

function updateRunNote() {
  setRunning(false);
  $("stop-loss").hidden = !guarding();
  $("run-note").textContent = RUN_NOTES[guarding() ? "guard" : "exit"][$("live").checked ? "live" : "dry"];
}
$("live").addEventListener("change", updateRunNote);
$("run-kind").addEventListener("change", updateRunNote);

$("run-btn").addEventListener("click", async () => {
  if (!state.input) return;
  const live = $("live").checked;
  const guard = guarding();
  const stopLoss = $("stop-loss").value ? Number($("stop-loss").value) : undefined;
  const what = guard ? "If the guard fires, sell" : "Sell";
  if (live && !confirm(`${what} ${num(state.input.amount, 4)} tokens for USDC with real swaps from the agent wallet?`)) return;
  resetRun();
  setRunning(true);
  try {
    const run = await api("/api/runs", { ...state.input, live, guard, stopLoss });
    state.run = { id: run.id, total: undefined, sold: 0 };
    follow(run.id);
  } catch (e) {
    $("feed").append(h("li", { class: "error", role: "alert" }, h("time", {}, ""), h("span", { class: "kind" }, "error"), h("div", { class: "body" }, e.message)));
    setRunning(false);
  }
});

$("stop-btn").addEventListener("click", async () => {
  if (state.run) await api(`/api/runs/${state.run.id}/stop`, {}).catch(() => {});
});

function follow(id) {
  const src = new EventSource(`/api/runs/${id}/events`);
  state.source = src;
  src.addEventListener("entry", (ev) => addEntry(JSON.parse(ev.data)));
  src.addEventListener("end", () => {
    src.close();
    setRunning(false);
    refreshAgentBalance();
  });
  src.onerror = () => {
    if (src.readyState === EventSource.CLOSED) setRunning(false);
  };
}

function addEntry(e) {
  const d = e.data || {};
  const meta = [];
  if (e.kind === "sell") {
    meta.push(`route: ${(d.route || []).join(" › ")}`);
    if (d.explorer) meta.push(h("a", { href: d.explorer, target: "_blank", rel: "noopener" }, "View on Solscan"));
    updateProgress(d);
  }
  if (e.kind === "safety") meta.push((d.flags || []).map((x) => `${x.level}: ${x.id.replace("_", " ")}`).join(" · "));
  if (e.kind === "risk") meta.push((d.signals || []).map((x) => `${x.level}: ${x.id.replace("_", " ")}`).join(" · "));
  const cites = (e.citations || []).length
    ? h(
        "details",
        { class: "cite" },
        h("summary", {}, "CoinGecko data behind this"),
        h("ul", {}, ...e.citations.map((c) => h("li", {}, `${c.label} = ${num(c.value, 6)}  (${c.source})`))),
      )
    : null;
  const li = h(
    "li",
    { class: e.kind },
    h("time", {}, e.t.slice(11, 19)),
    h("span", { class: "kind" }, e.kind),
    h("div", { class: "body" }, h("span", {}, e.summary), meta.length ? h("div", { class: "meta" }, ...meta.map((m) => (typeof m === "string" ? h("span", {}, m + " ") : m))) : null, cites),
  );
  $("feed").prepend(li);
}

function updateProgress(d) {
  const r = state.run;
  if (!r) return;
  r.sold += d.soldTokens || 0;
  if (r.total === undefined) r.total = r.sold + (d.remainingTokens || 0);
  const f = r.total > 0 ? Math.min(1, r.sold / r.total) : 0;
  $("progress").hidden = false;
  $("progress-bar").style.width = `${(f * 100).toFixed(1)}%`;
  $("progress-text").textContent = `${num(r.sold, 2)} of ${num(r.total, 2)} sold (${pct(f, 0)})`;
}

// ---------- agent wallet funding (Phantom) ----------

const phantom = () => window.phantom?.solana ?? (window.solana?.isPhantom ? window.solana : undefined);

$("connect-btn").addEventListener("click", async () => {
  const p = phantom();
  if (!p) {
    $("fund-msg").replaceChildren("Phantom is not installed. ", h("a", { href: "https://phantom.com/download", target: "_blank", rel: "noopener" }, "Get Phantom"));
    return;
  }
  try {
    const { publicKey } = await p.connect();
    state.wallet = publicKey.toString();
    $("connect-btn").textContent = `${state.wallet.slice(0, 4)}…${state.wallet.slice(-4)}`;
    $("fund-btn").hidden = false;
    $("fund-msg").textContent = "Plan an exit first, then send that amount to the agent.";
  } catch (e) {
    $("fund-msg").textContent = e.message || "Connection was rejected.";
  }
});

$("fund-btn").addEventListener("click", async () => {
  const p = phantom();
  if (!p || !state.wallet) return;
  if (!state.input) {
    $("fund-msg").textContent = "Plan an exit first: Igris sends the planned amount of that token.";
    return;
  }
  const { mint, amount } = state.input;
  $("fund-btn").disabled = true;
  $("fund-msg").textContent = "Building the transfer…";
  try {
    const tx = await api("/api/fund", { owner: state.wallet, mint, amount });
    $("fund-msg").textContent = `Approve in Phantom: ${num(amount, 4)} tokens${tx.includesSolTopUp ? " + 0.01 SOL for swap fees" : ""} to the agent.`;
    const { signature } = await p.request({ method: "signAndSendTransaction", params: { message: tx.message } });
    $("fund-msg").replaceChildren("Sent. ", h("a", { href: `https://solscan.io/tx/${signature}`, target: "_blank", rel: "noopener" }, "View on Solscan"));
    setTimeout(refreshAgentBalance, 4000);
  } catch (e) {
    $("fund-msg").textContent = e.message || "The transfer was not sent.";
  } finally {
    $("fund-btn").disabled = false;
  }
});

async function refreshAgentBalance() {
  if (!state.status?.agentWallet || !state.input) return;
  try {
    const b = await api(`/api/agent/balance?mint=${encodeURIComponent(state.input.mint)}`);
    const tokens = b.decimals >= 0 ? Number(b.tokenRaw) / 10 ** b.decimals : 0;
    const sym = state.analysis?.snapshot.token.symbol ?? "tokens";
    $("agent-bal").textContent = `Holds ${num(tokens, 4)} ${sym} and ${num(b.sol, 4)} SOL`;
  } catch {
    /* balance is informational */
  }
}

// Plan links: /?mint=<mint>&amount=<tokens>[&mode=urgent] fills the form and plans straight away.
function planFromUrl() {
  const q = new URLSearchParams(location.search);
  if (!q.get("mint") || !q.get("amount")) return;
  form.mint.value = q.get("mint");
  form.amount.value = q.get("amount");
  const mode = form.querySelector(`input[name="mode"][value="${CSS.escape(q.get("mode") || "normal")}"]`);
  if (mode) mode.checked = true;
  // &guard=1 (and &stopLoss=<usd>) selects guard mode.
  if (q.get("guard") === "1") {
    $("run-kind").value = "guard";
    if (q.get("stopLoss")) $("stop-loss").value = q.get("stopLoss");
    updateRunNote();
  }
  form.requestSubmit();
  // &autorun=1 also starts a dry run once the plan is ready (for demos and screenshots).
  if (q.get("autorun") === "1") {
    const wait = setInterval(() => {
      if (state.analysis && !$("run-btn").disabled) {
        clearInterval(wait);
        $("run-btn").click();
      }
    }, 200);
  }
}

loadStatus().then(planFromUrl);
