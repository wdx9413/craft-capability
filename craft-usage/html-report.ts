import fs from "node:fs";
import path from "node:path";

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</gu, "\\u003c").replace(/>/gu, "\\u003e");
}

export interface HtmlFindingItem {
  readonly kind: "bad" | "good" | "info";
  readonly figure: string;
  readonly text: string;
}

/**
 * Render a self-contained single-file HTML report (zero external CDN dependencies)
 * with embedded JSON payload, interactive table rendering, anomaly callouts, and CSV export.
 */
export function renderUsageHtmlReport(options: {
  readonly title: string;
  readonly subtitle: string;
  readonly data: Record<string, unknown>;
  readonly findings?: readonly HtmlFindingItem[];
  readonly csvRows?: readonly (readonly string[])[];
}): string {
  const findings = options.findings ?? [];
  const csvText = (options.csvRows ?? [])
    .map((row) => row.map((cell) => `"${String(cell ?? "").replace(/"/gu, '""')}"`).join(","))
    .join("\n");

  const findingsHtml = findings.length === 0
    ? '<div class="take info"><div class="fig">OK</div><div class="txt">No significant anomalies detected in this window.</div></div>'
    : findings
        .map(
          (f) =>
            `<div class="take ${escapeHtml(f.kind)}"><div class="fig">${escapeHtml(f.figure)}</div><div class="txt">${escapeHtml(f.text)}</div></div>`,
        )
        .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(options.title)}</title>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --fg:#e2e8f0; --muted:#94a3b8; --accent:#38bdf8; --bad:#ef4444; --good:#22c55e; --border:#334155; }
  body { margin:0; padding:24px; font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif; background:var(--bg); color:var(--fg); }
  .wrap { max-width:1080px; margin:0 auto; }
  h1 { margin:0 0 4px; font-size:22px; }
  .sub { color:var(--muted); margin-bottom:20px; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); gap:12px; margin-bottom:20px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  .take { display:flex; align-items:center; gap:12px; padding:10px 12px; border-radius:8px; margin-bottom:8px; border-left:4px solid var(--accent); background:var(--card); }
  .take.bad { border-left-color:var(--bad); }
  .take.good { border-left-color:var(--good); }
  .fig { font-weight:700; min-width:68px; font-size:15px; }
  table { width:100%; border-collapse:collapse; margin-top:12px; background:var(--card); border-radius:8px; overflow:hidden; }
  th, td { padding:8px 10px; border-bottom:1px solid var(--border); text-align:left; font-size:13px; }
  th { color:var(--muted); font-weight:600; }
  pre { background:#020617; padding:12px; border-radius:8px; overflow:auto; max-height:360px; font-size:12px; }
  button { background:var(--accent); color:#0f172a; border:none; border-radius:6px; padding:7px 12px; font-weight:600; cursor:pointer; }
  .toolbar { display:flex; justify-content:space-between; align-items:center; margin:16px 0 8px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>${escapeHtml(options.title)}</h1>
  <div class="sub">${escapeHtml(options.subtitle)}</div>
  <section id="findings">
    ${findingsHtml}
  </section>
  <div class="toolbar">
    <strong>Structured Report Data</strong>
    ${csvText ? '<button id="export-csv" type="button">Export CSV</button>' : ""}
  </div>
  <div id="tables"></div>
  <details style="margin-top:16px"><summary>Raw JSON Payload</summary><pre id="raw-json"></pre></details>
</div>
<script id="report-data" type="application/json">${safeJsonForScript(options.data)}</script>
<script id="report-csv" type="text/plain">${escapeHtml(csvText)}</script>
<script>
(() => {
  const data = JSON.parse(document.getElementById("report-data").textContent || "{}");
  document.getElementById("raw-json").textContent = JSON.stringify(data, null, 2);
  const host = document.getElementById("tables");
  if (Array.isArray(data.by_model) && data.by_model.length > 0) {
    const tbl = document.createElement("table");
    const thead = document.createElement("thead");
    const hrow = document.createElement("tr");
    for (const label of ["Host", "Model", "Requests", "Input", "Output", "Cache Read", "Est USD"]) {
      const th = document.createElement("th");
      th.textContent = label;
      hrow.appendChild(th);
    }
    thead.appendChild(hrow);
    tbl.appendChild(thead);
    const tb = document.createElement("tbody");
    tbl.appendChild(tb);
    for (const r of data.by_model) {
      const tr = document.createElement("tr");
      const t = r.tokens || {};
      const cells = [r.host, r.model, r.requests, t.input_tokens ?? 0, t.output_tokens ?? 0, t.cache_read_tokens ?? 0, r.est_usd === null ? "unpriced" : "$" + Number(r.est_usd).toFixed(4)];
      for (const c of cells) { const td = document.createElement("td"); td.textContent = String(c); tr.appendChild(td); }
      tb.appendChild(tr);
    }
    host.appendChild(tbl);
  }
  const btn = document.getElementById("export-csv");
  if (btn) {
    btn.addEventListener("click", () => {
      const csv = document.getElementById("report-csv").textContent || "";
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "craft-usage-report.csv";
      a.click();
    });
  }
})();
</script>
</body>
</html>
`;
}

export function writeUsageHtmlReport(outPath: string, html: string): string {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, html, "utf8");
  return abs;
}
