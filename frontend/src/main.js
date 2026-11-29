import { marked } from "marked";
import DOMPurify from "dompurify";
import "./style.css";

const thread = document.getElementById("thread");
const form = document.getElementById("composer");
const input = document.getElementById("input");
const send = document.getElementById("send");
const activity = document.getElementById("activity");

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const md = (text) => DOMPurify.sanitize(marked.parse(text || ""));

// Every sandbox path (/files/...) shown on the page opens that file in the side panel:
// in the agent's text, in tool requests and results, in case files and on file chips.
// It reads as the file's name; the full path is in its tooltip. Raw tool output in code
// blocks keeps the path as printed, so it still reads exactly as the tool gave it.
const fileName = (path) => path.replace(/\/$/, "").split("/").pop() || path;
const FILE_PATH = /\/files\/[^\s'"`<>()[\]{},;|]+/g;

function linkFiles(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("a, button, textarea, .file-link") || !node.nodeValue.includes("/files/")
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    const parts = [];
    let last = 0;
    for (const match of text.matchAll(FILE_PATH)) {
      const path = match[0].replace(/[.:!?]+$/, ""); // a path at the end of a sentence
      if (match.index > last) parts.push(document.createTextNode(text.slice(last, match.index)));
      const inRaw = !!node.parentElement?.closest("pre");
      const link = el("span", "file-link", inRaw ? path : fileName(path) + (path.endsWith("/") ? "/" : ""));
      link.dataset.path = path;
      link.tabIndex = 0;
      link.setAttribute("role", "button");
      link.title = `Open ${path}`;
      parts.push(link);
      last = match.index + path.length;
    }
    if (!parts.length) continue;
    if (last < text.length) parts.push(document.createTextNode(text.slice(last)));
    node.replaceWith(...parts);
  }
}

document.addEventListener("click", (event) => {
  const link = event.target.closest?.("[data-path]");
  if (link) openFile(link.dataset.path, link.dataset.doc);
});
document.addEventListener("keydown", (event) => {
  const link = event.target.closest?.("[data-path]");
  if (link && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
    openFile(link.dataset.path, link.dataset.doc);
  }
});
const time = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });


function log(text) {
  if (activity.querySelector(".muted")) activity.innerHTML = "";
  const item = el("li");
  item.append(el("span", "log-time", time()), el("span", "", text));
  activity.prepend(item);
}


// Follow the stream only while the reader is at the bottom. Whether they are is
// decided when they scroll, not after content lands, so a large chunk of output
// does not knock the view off the bottom.
let stick = true;
thread.addEventListener("scroll", () => {
  stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
});
function scrollDown(force) {
  if (force) stick = true;
  if (stick) thread.scrollTop = thread.scrollHeight;
}

function codeBlock(code, lang) {
  const pre = el("pre", `code ${lang || ""}`);
  pre.append(el("code", "", code));
  return pre;
}

// What the call asked for, shown the way an investigator reads it.
// The reason is the step's title, so the request details leave it out.
const reasonOf = (call) => String(call.args?.reason || "").trim();

function renderArgs(name, { reason, ...args } = {}) {
  const box = el("div", "call-args");
  if (name === "python" && args.code) return box.append(codeBlock(args.code, "py")), box;
  if (name === "clickhouse") {
    if (args.file) box.append(el("div", "kv", `file  ${args.file}`));
    if (args.sql) box.append(codeBlock(args.sql, "sql"));
    return box;
  }
  if (name === "rest_api") {
    const line = el("div", "http-line");
    line.append(el("span", `method m-${String(args.method || "").toLowerCase()}`, String(args.method || "").toUpperCase()),
                el("span", "endpoint", args.endpoint || ""));
    box.append(line);
    const rest = Object.fromEntries(Object.entries(args).filter(([k, v]) => k !== "method" && k !== "endpoint" && v != null));
    if (Object.keys(rest).length) box.append(codeBlock(JSON.stringify(rest, null, 2), "json"));
    return box;
  }
  if (name === "search_api" || name === "web") {
    box.append(el("div", "query", `“${args.query || ""}”${args.limit ? `, top ${args.limit}` : ""}`));
    return box;
  }
  if (name === "judge") {
    box.append(el("div", "kv", `file  ${args.input_file || ""}`));
    const list = el("ol", "questions");
    for (const q of args.questions || []) list.append(el("li", "", q));
    box.append(list);
    return box;
  }
  if (name === "subagent") {
    box.append(el("div", "task", args.task || ""));
    return box;
  }
  box.append(codeBlock(JSON.stringify(args, null, 2), "json"));
  return box;
}

function briefOf(name, args = {}) {
  if (name === "rest_api") return `${(args.method || "").toUpperCase()} ${args.endpoint || ""}`;
  if (name === "search_api" || name === "web") return args.query || "";
  if (name === "clickhouse") return (args.sql || "").replace(/\s+/g, " ");
  if (name === "judge") return `${(args.questions || []).length} question${(args.questions || []).length === 1 ? "" : "s"} on ${args.input_file || ""}`;
  if (name === "subagent") return (args.task || "").replace(/\s+/g, " ");
  return (args.code || "").split("\n").find((l) => l.trim()) || "";
}

// clickhouse and rest_api replies start with the HTTP status on its own line.
function statusOf(name, output) {
  if (name !== "clickhouse" && name !== "rest_api") return null;
  const first = output.split("\n", 1)[0].trim();
  return /^\d{3}$/.test(first) ? Number(first) : null;
}

// A ClickHouse reply ("200", then TabSeparatedWithNames rows) as a table, or null when it
// is an error, another format, or not a clean grid. Fields are unescaped as ClickHouse
// escapes them in TSV.
const TSV_ESCAPES = { t: "\t", n: "\n", r: "\r", "\\": "\\", 0: "\0", b: "\b", f: "\f", "'": "'" };
const ROW_LIMIT = 500;

function resultTable(output, sql = "") {
  const [status, ...rest] = String(output).split("\n");
  if (status.trim() !== "200") return null;
  if (/\bFORMAT\s+(?!TabSeparatedWithNames\b|TSVWithNames\b)\w+/i.test(sql)) return null; // the agent asked for another format
  const lines = rest.join("\n").replace(/\n+$/, "").split("\n");
  if (!lines[0]) {
    const box = el("div", "result-empty", "No rows returned.");
    return { node: box, label: "Result · no rows" };
  }
  const unescape = (field) => field.replace(/\\(.)/g, (m, c) => TSV_ESCAPES[c] ?? m);
  const header = lines[0].split("\t").map(unescape);
  const rows = lines.slice(1).map((line) => line.split("\t").map(unescape));
  if (rows.some((row) => row.length !== header.length)) return null; // not a clean grid
  const numeric = header.map((_, i) => rows.length > 0 && rows.every((row) => row[i] === "" || row[i] === "\\N" || /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(row[i])));
  const table = el("table", "result-table");
  const head = el("tr");
  header.forEach((name, i) => head.append(el("th", numeric[i] ? "num" : "", name)));
  const thead = el("thead");
  thead.append(head);
  const tbody = el("tbody");
  for (const row of rows.slice(0, ROW_LIMIT)) {
    const tr = el("tr");
    row.forEach((cell, i) => {
      const td = el("td", numeric[i] ? "num" : "", cell === "\\N" ? "NULL" : cell);
      if (cell === "\\N") td.classList.add("null");
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(thead, tbody);
  const wrap = el("div", "result-table-wrap");
  wrap.append(table);
  const n = rows.length;
  if (n > ROW_LIMIT) wrap.append(el("div", "result-more", `Showing the first ${ROW_LIMIT.toLocaleString()} of ${n.toLocaleString()} rows. Raw has the rest.`));
  return { node: wrap, label: `Result · ${n.toLocaleString()} row${n === 1 ? "" : "s"} × ${header.length} column${header.length === 1 ? "" : "s"}` };
}

function prettyOutput(name, output) {
  if (name !== "rest_api") return output;
  const [status, headers, ...body] = output.split("\n");
  try {
    return `${status}\n${headers}\n\n${JSON.stringify(JSON.parse(body.join("\n")), null, 2)}`;
  } catch {
    return output;
  }
}

const ICONS = {
  python: '<path d="m8 9-4 3 4 3M16 9l4 3-4 3M13.5 6l-3 12"/>',
  clickhouse: '<ellipse cx="12" cy="6" rx="7" ry="2.5"/><path d="M5 6v12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V6M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  search_api: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.2-4.2"/>',
  rest_api: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4c2.2 2.3 3.2 5 3.2 8s-1 5.7-3.2 8c-2.2-2.3-3.2-5-3.2-8s1-5.7 3.2-8z"/>',
  web: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16M12 4a12 12 0 0 1 0 16M12 4a12 12 0 0 0 0 16"/>',
  judge: '<path d="M12 4v16M7 20h10M5 8h14M5 8l-2.5 6a3 3 0 0 0 5 0zM19 8l-2.5 6a3 3 0 0 0 5 0z"/>',
  subagent: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
  submit_case: '<path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/>',
};
const icon = (name) => {
  // A subagent is drawn as a detective; he searches while it works (see .detective in the CSS).
  if (name === "subagent") {
    const span = el("span", "t-icon detective");
    span.setAttribute("aria-hidden", "true");
    span.append(el("span", "det-man", "🕵️"), el("span", "det-glass", "🔍"));
    return span;
  }
  const span = el("span", "t-icon");
  span.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ICONS.python}</svg>`;
  return span;
};
const LABELS = { python: "Python", clickhouse: "ClickHouse", search_api: "Search API", rest_api: "REST API", judge: "Judge", web: "Web", subagent: "Subagent", submit_case: "Case file" };
const labelOf = (name) => LABELS[name] || name;

// One tool call: a compact row that expands to show its request and result.
// A subagent's call reads as prose: its task, and the report it sent back.
function toolCard(call, onDone) {
  const isAgent = call.name === "subagent";
  const card = el("details", `tool-card running${isAgent ? " is-subagent" : ""}`);
  const summary = el("summary");
  const badge = el("span", "badge pending", isAgent ? "Working · 0s" : "Running");
  // The agent's stated reason titles the step, with the tool as a small tag. Calls
  // without one (chats saved before reasons existed) show the tool and its arguments.
  const reason = reasonOf(call);
  const main = el("span", "t-main");
  if (reason) main.append(el("span", "t-reason", reason));
  else main.append(el("span", "t-name", labelOf(call.name)), el("span", "brief", briefOf(call.name, call.args)));
  main.title = reason || briefOf(call.name, call.args);
  if (isAgent) summary.append(icon(call.name), main, badge); // a subagent's lane: no tool tag, its own meta
  else summary.append(icon(call.name), main, el("span", "t-tag", reason ? labelOf(call.name) : ""), badge);
  const body = el("div", "tool-body");
  body.append(el("div", "section-label", isAgent ? "Task" : "Request"), renderArgs(call.name, call.args));
  linkFiles(body);
  card.append(summary, body);

  // A subagent is a lane of its own. Its row shows the task, the step it is on (that
  // step's icon and reason), a trail with one dot per step coloured by how it went, and
  // its step count and time. Its own tool calls arrive marked with this call as their
  // parent and are listed, in order, under Steps when the lane is opened.
  const steps = isAgent ? el("div", "tool-list sub-steps") : null;
  const stepsLabel = isAgent ? el("div", "section-label", "Steps") : null;
  const now = isAgent ? el("span", "t-now") : null;
  const nowText = isAgent ? el("span", "t-now-text", "Starting") : null;
  const trail = isAgent ? el("span", "sub-trail") : null;
  const count = isAgent ? el("span", "sub-count", "0 steps") : null;
  const children = new Map();
  const dots = new Map();
  // Panes watching this subagent: each gets every step so far, then the rest live.
  const history = [];
  const watchers = new Set();
  let report = null;
  const tell = (msg) => { for (const fn of watchers) fn(msg); };
  if (isAgent) {
    stepsLabel.hidden = true;
    body.append(stepsLabel, steps);
    now.append(nowText);
    main.append(now, trail);
    summary.insertBefore(count, badge);
    badge.className = "badge pending sub-time";
  }
  const clock = (sec) => (sec < 60 ? `${Math.round(sec)}s` : `${Math.floor(sec / 60)}m ${String(Math.round(sec % 60)).padStart(2, "0")}s`);

  const started = performance.now();
  const elapsed = () => ((performance.now() - started) / 1000).toFixed(isAgent ? 0 : 1);
  // Subagents can run for minutes, so their lane counts up while they work.
  if (isAgent) badge.textContent = "0s";
  const ticker = isAgent ? setInterval(() => { badge.textContent = clock((performance.now() - started) / 1000); }, 1000) : null;
  const handle = {
    card,
    call,
    started,
    // A pane subscribes here: it is told every step so far, then each new one, then the report.
    watch(fn) {
      for (const event of history) fn({ event });
      if (report !== null) fn({ report });
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    child(event) {
      history.push(event);
      tell({ event });
      if (event.type === "tool_call") {
        const entry = toolCard(event);
        children.set(event.id, entry);
        steps.append(entry.card);
        stepsLabel.hidden = false;
        stepsLabel.textContent = `Steps · ${children.size}`;
        count.textContent = plural(children.size, "step");
        // The live line: the step under way, with its tool's icon.
        now.replaceChildren(icon(event.name), nowText);
        nowText.textContent = reasonOf(event) || labelOf(event.name);
        const dot = el("i", "sub-dot running");
        dot.title = reasonOf(event) || labelOf(event.name);
        dots.set(event.id, dot);
        trail.append(dot);
      } else if (event.type === "tool_result") {
        children.get(event.id)?.finish(event.content);
        const code = statusOf(event.name, event.content);
        const dot = dots.get(event.id);
        if (dot) dot.className = `sub-dot ${code === null || code < 300 ? "ok" : code < 500 ? "warn" : "err"}`;
      }
    },
    finish(output) {
      clearInterval(ticker);
      if (isAgent) {
        for (const entry of children.values()) if (entry.card.classList.contains("running")) entry.finish("(no result received)");
        for (const dot of dots.values()) if (dot.classList.contains("running")) dot.className = "sub-dot";
        now.replaceChildren(nowText);
        nowText.textContent = "Report ready";
      }
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const code = statusOf(call.name, output);
      card.classList.remove("running");
      badge.className = `badge ${code === null ? "done" : code < 300 ? "ok" : code < 500 ? "warn" : "err"}`;
      // A replayed chat has no timings, so its rows show only the status code.
      if (isAgent) {
        badge.className = "badge done sub-time";
        badge.textContent = replaying ? "done" : clock(Number(seconds));
      } else if (replaying) badge.textContent = code === null ? "done" : String(code);
      else badge.textContent = code === null ? `${seconds}s` : `${code} · ${seconds}s`;
      if (isAgent) {
        const shown = el("div", "report bubble answer");
        shown.innerHTML = md(output);
        linkFiles(shown);
        body.append(el("div", "section-label", "Report"), shown);
        report = output;
        tell({ report });
      } else {
        const shown = prettyOutput(call.name, output);
        const result = codeBlock(shown.length > 40000 ? shown.slice(0, 40000) + "\n… (truncated in view)" : shown, "out");
        const table = call.name === "clickhouse" ? resultTable(output, call.args?.sql) : null;
        if (table) {
          // Rows as a table, with the reply as the tool gave it one click away.
          const raw = el("button", "result-toggle", "Raw");
          raw.type = "button";
          const label = el("div", "section-label result-label", table.label);
          label.append(raw);
          raw.addEventListener("click", () => {
            const showingRaw = table.node.hidden;
            table.node.hidden = !showingRaw;
            result.hidden = showingRaw;
            raw.textContent = showingRaw ? "Raw" : "Table";
          });
          result.hidden = true;
          body.append(label, table.node, result);
        } else {
          body.append(el("div", "section-label", `Result · ${output.length.toLocaleString()} characters`), result);
        }
        linkFiles(result);
      }
      onDone?.(code);
    },
  };
  if (isAgent) {
    // "Open in a pane": the lane keeps its place in the chat, and a pane follows it live.
    const split = el("button", "lane-split", "");
    split.type = "button";
    split.title = "Open in a pane";
    split.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M13 4.5v15"/></svg>';
    split.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openAgentPane(handle);
    });
    summary.insertBefore(split, count);
  }
  return handle;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What the agent is doing, in an investigator's words. While a tool runs the line
// names it; while the model is quiet between steps it cycles through what that
// stage of the work usually is.
const DOING = {
  python: () => "Running analysis in the sandbox",
  clickhouse: () => "Querying the ledger",
  search_api: (a) => (a.query ? `Searching records for “${a.query}”` : "Searching records endpoints"),
  rest_api: (a) => (a.endpoint ? `Requesting ${a.endpoint}` : "Requesting records"),
  judge: (a) => `Grading ${plural((a.questions || []).length, "question")} across the leads`,
  web: (a) => `Searching the web for “${a.query || ""}”`,
  subagent: () => "A subagent is investigating",
  submit_case: (a) => `Filing the case on ${a.name || "a person"} for the investigator`,
};
const QUIET = {
  start: ["Reading the request", "Planning the investigation", "Deciding where to look first"],
  after: ["Reviewing the evidence", "Cross-checking the figures", "Weighing what was found", "Deciding the next step"],
};

function doingNow(calls) {
  if (calls.length === 1) {
    return reasonOf(calls[0]) || (DOING[calls[0].name] || (() => `Running ${labelOf(calls[0].name)}`))(calls[0].args || {});
  }
  const agents = calls.filter((c) => c.name === "subagent").length;
  return agents === calls.length ? `${agents} subagents investigating in parallel` : `Running ${calls.length} checks in parallel`;
}

// Consecutive tool calls fold into one collapsible group. Its header says what is
// running now, and once all are done, how many ran and of which kinds.
function toolGroup() {
  const group = el("details", "tool-group running");
  const summary = el("summary");
  const label = el("span", "g-label", "Working");
  const meta = el("span", "g-meta");
  const watch = el("span", "g-watch"); // holds "Watch all" once the group has two or more subagents
  summary.append(el("span", "g-state"), scanMark(), label, meta, watch);
  const list = el("div", "tool-list");
  group.append(summary, list);
  const agents = [];

  const counts = new Map();
  const running = new Set();
  let total = 0;
  let failed = 0;
  const refresh = () => {
    group.classList.toggle("running", running.size > 0);
    group.classList.toggle("has-errors", failed > 0);
    const calls = [...running];
    if (calls.length) {
      // While steps run, the header says what is being done, as the working line would.
      label.replaceChildren(el("span", "phrase", `${doingNow(calls)}…`));
      const one = calls.length === 1 ? calls[0] : null;
      // With a reason as the label, the meta shows what the call does (its SQL, endpoint...).
      const showBrief = one && (reasonOf(one) || !["rest_api", "search_api", "judge"].includes(one.name));
      if (one) meta.textContent = showBrief ? briefOf(one.name, one.args) : "";
      else meta.textContent = calls.map((c) => reasonOf(c) || labelOf(c.name)).join(" · ");
    } else {
      const agents = counts.get("subagent") || 0;
      label.textContent = agents === total ? `Delegated ${plural(agents, "task")}` : `Used ${plural(total, "tool")}`;
      meta.textContent = [...counts].map(([n, c]) => (c > 1 ? `${labelOf(n)} ×${c}` : labelOf(n))).join(" · ")
        + (failed ? ` · ${failed} failed` : "");
    }
  };
  return {
    group,
    add(call) {
      total += 1;
      running.add(call);
      counts.set(call.name, (counts.get(call.name) || 0) + 1);
      const entry = toolCard(call, (code) => {
        running.delete(call);
        if (code !== null && code >= 400) failed += 1;
        refresh();
      });
      list.append(entry.card);
      if (call.name === "subagent") {
        agents.push(entry);
        if (agents.length === 2) {
          const all = el("button", "g-watch-all", "Watch all");
          all.type = "button";
          all.title = "Open every subagent here in its own pane";
          all.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            for (const agent of agents) openAgentPane(agent);
          });
          watch.append(all);
        }
      }
      refresh();
      return entry;
    },
  };
}

// ---------- Case files ----------
// The agent's submit_case call, shown as the case file the investigator reviews: the
// person, what it is worth, the evidence table (each document opens from the sandbox),
// the entries, the reasoning, and the hint, look-alike and trap.
function caseCard(call) {
  const a = call.args || {};
  const isSuspect = a.status === "suspect";
  const card = el("article", `case-card running${isSuspect ? " suspect" : ""}`);

  const head = el("header", "case-head");
  const person = el("div", "case-person");
  const initials = (a.name || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  const who = el("div");
  const nameLine = el("div", "case-name", a.name || "Unnamed");
  if (a.employee_id) nameLine.append(el("span", "case-emp", a.employee_id));
  who.append(nameLine, el("div", "case-role", a.role || ""));
  person.append(el("span", "case-avatar", initials), who);
  const badge = el("span", "case-status", "Filing…");
  head.append(person, badge);

  const kicker = el("div", "case-kicker", isSuspect ? "Suspect · for review" : "Case file · for review");
  const summary = el("p", "case-summary", a.summary || "");

  const facts = el("dl", "case-facts");
  for (const [label, value] of [
    ["Worth", a.worth || "—"],
    ["Dataset", a.dataset || "—"],
    ["Entries", String((a.transaction_ids || []).length)],
    ["Documents", String((a.documents || []).length)],
  ]) {
    const item = el("div");
    item.append(el("dt", "", label), el("dd", "", value));
    facts.append(item);
  }

  const section = (title, ...body) => {
    const box = el("section", "case-section");
    box.append(el("h4", "", title), ...body);
    return box;
  };

  // Evidence: one row per document; the document id and the file both open it.
  const docs = a.documents || [];
  const table = el("table", "case-table");
  const thead = el("thead");
  const headRow = el("tr");
  for (const h of ["Document", "Entry", "What it shows", "File"]) headRow.append(el("th", "", h));
  thead.append(headRow);
  const tbody = el("tbody");
  for (const doc of docs) {
    const row = el("tr");
    const idButton = el("button", "doc-link mono", doc.document_id || "—");
    idButton.type = "button";
    idButton.title = `Open ${doc.file_path}`;
    const fileButton = el("button", "doc-file", (doc.file_path || "").split("/").pop());
    fileButton.type = "button";
    fileButton.title = doc.file_path;
    for (const button of [idButton, fileButton]) {
      button.dataset.path = doc.file_path;
      button.dataset.doc = doc.document_id || "";
    }
    const idCell = el("td");
    idCell.append(idButton);
    const fileCell = el("td");
    fileCell.append(fileButton);
    row.append(idCell, el("td", "mono", doc.transaction_id || ""), el("td", "", doc.shows || ""), fileCell);
    tbody.append(row);
  }
  table.append(thead, tbody);
  const tableWrap = el("div", "case-table-wrap");
  tableWrap.append(table);

  const entries = el("div", "case-chips");
  for (const id of a.transaction_ids || []) entries.append(el("span", "case-chip mono", id));

  const reasoning = el("p", "case-prose", a.reasoning || "");
  linkFiles(reasoning);

  // The weighing behind it, folded: hint, look-alike, trap, and for a suspect what would settle it.
  const more = el("details", "case-more");
  more.append(el("summary", "", isSuspect ? "Hint, look-alike, trap and what would settle it" : "Hint, look-alike and trap"));
  const weigh = el("table", "case-weigh");
  for (const [label, value] of [["Hint in the ledger", a.hint], ["Innocent look-alike", a.look_alike], ["The trap", a.trap], ["Would settle it", a.settle]]) {
    if (!value) continue;
    const row = el("tr");
    row.append(el("th", "", label), el("td", "", value));
    weigh.append(row);
  }
  more.append(weigh);

  const note = el("footer", "case-note");
  const review = el("div", "case-review"); // the investigator's decision, filled once the case is saved
  const outcome = el("div", "case-outcome"); // the accusation's result, right under the summary
  card.append(
    head, kicker, summary, outcome, facts,
    section(`Evidence · ${docs.length} document${docs.length === 1 ? "" : "s"}`, docs.length ? tableWrap : el("p", "case-empty", "No documents cited yet.")),
    section(`Ledger entries · ${(a.transaction_ids || []).length}`, entries),
    section("Reasoning", reasoning),
    more, note, review,
  );

  // Shows where the case stands. Once accused, the pill and a strip under the summary say
  // whether the API upheld it; while it is open, the investigator's two choices.
  const showDecision = (saved) => {
    card.classList.toggle("accused", saved.decision === "accused");
    card.classList.toggle("dismissed", saved.decision === "dismissed");
    card.classList.remove("verdict-good", "verdict-bad", "verdict-pending");
    review.replaceChildren();
    outcome.replaceChildren();
    const r = saved.response || {};
    if (saved.decision === "accused") {
      // practice answers true or false at once; final always answers null until after the event
      const kind = r.correct === true ? "good" : r.correct === false ? "bad" : "pending";
      card.classList.add(`verdict-${kind}`);
      badge.textContent = { good: "✓ Correct", bad: "✕ Wrong", pending: "Recorded · result after the event" }[kind];
      const strip = el("div", `case-verdict ${kind}`);
      const lead = el("div", "verdict-lead");
      const headline = { good: "Accusation correct", bad: "Accusation not upheld", pending: "Accusation recorded" }[kind];
      lead.append(el("strong", "", headline));
      const matched = r.entries_matched != null && r.entries_cited != null ? `${r.entries_matched} of ${r.entries_cited} entries matched` : null;
      const facts = [matched, r.found != null && r.culprits != null ? `${r.found} of ${r.culprits} culprits found` : null,
        r.wrong != null ? `${r.wrong} wrong so far` : null, r.remaining != null ? `${r.remaining} accusations left` : null].filter(Boolean);
      for (const fact of facts) lead.append(el("span", "verdict-fact", fact));
      const explain = {
        good: r.message || "The API confirms this person is responsible.",
        bad: `Either this person is not responsible, or none of the cited entries is part of what they did. It counts as a wrong accusation${r.wrong != null ? ` (${r.wrong} so far)` : ""}.`,
        pending: `On the final dataset the API gives no verdict: results are announced after the event. The accusation stands until it is withdrawn.`,
      }[kind];
      strip.append(lead, el("p", "verdict-text", explain));
      strip.append(el("div", "case-verdict-meta mono", [`Accused ${new Date(saved.decided_at).toLocaleString()}`, r.accusation_id ? `accusation ${r.accusation_id}` : null].filter(Boolean).join(" · ")));
      outcome.append(strip);
      review.append(el("div", "case-review-label", "Decided by the investigator: accused"));
      return;
    }
    if (saved.decision === "dismissed") {
      badge.textContent = "Dismissed";
      review.append(el("div", "case-review-label", `Dismissed by the investigator · ${new Date(saved.decided_at).toLocaleString()}`));
      if (saved.decision_note) review.append(el("p", "case-prose", saved.decision_note));
      return;
    }
    // An attempt the API refused (nothing recorded) stays visible, so it can be fixed and sent again.
    if (saved.response && !saved.decision) {
      const why = r.message || r.detail || r.code || "The API did not record it.";
      const refused = el("div", "case-verdict refused");
      const lead = el("div", "verdict-lead");
      lead.append(el("strong", "", "Last accusation not sent through"));
      if (r.code) lead.append(el("span", "verdict-fact", r.code));
      refused.append(lead, el("p", "verdict-text", `${why} Nothing was recorded, and it does not count. Fix it and accuse again.`));
      outcome.append(refused);
    }
    const bar = el("div", "case-actions");
    const say = el("span", "case-actions-text", isSuspect
      ? "The agent holds this person as a suspect. You decide whether to accuse."
      : "Review the evidence above. Only you can accuse; the agent cannot.");
    const dismissButton = el("button", "ghost", "Dismiss");
    dismissButton.type = "button";
    dismissButton.addEventListener("click", () => dismissDialog(saved, decided));
    const accuseButton = el("button", "accuse-button", "Review & accuse");
    accuseButton.type = "button";
    accuseButton.addEventListener("click", () => accuseDialog(saved, decided));
    bar.append(say, dismissButton, accuseButton);
    review.append(bar);
  };

  // A decision made here also updates the Cases list.
  const decided = (saved) => {
    showDecision(saved);
    refreshCases();
  };

  return {
    card,
    async finish(output) {
      card.classList.remove("running");
      const live = !replaying; // a filing seen live opens the Cases list; a replayed one does not
      const rejected = String(output).startsWith("Not filed");
      card.classList.toggle("rejected", rejected);
      badge.textContent = rejected ? "Not filed" : isSuspect ? "Suspect" : "Awaiting review";
      note.textContent = rejected ? output : "";
      const id = String(output).match(/case id ([0-9a-f-]{36})/)?.[1];
      if (rejected || !id) return;
      card.dataset.caseId = id;
      caseCards.set(id, card);
      if (live && casesAutoOpen) openCasesPane();
      else refreshCases();
      const response = await fetch(`/cases/${id}`).catch(() => null);
      if (response?.ok) showDecision(await response.json());
    },
    child() {},
  };
}

// ---------- The investigator's decision ----------
// A dialog over the page. Accusing shows exactly what will be sent, lets the investigator
// drop entries or documents and edit the reasoning, and checks the API's limits first.
function dialog(title, ...content) {
  document.querySelector(".dialog-backdrop")?.remove();
  const backdrop = el("div", "dialog-backdrop");
  const box = el("div", "dialog");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  const head = el("header", "dialog-head");
  const close = el("button", "pane-action", "×");
  close.type = "button";
  close.title = "Close";
  const shut = () => backdrop.remove();
  close.addEventListener("click", shut);
  backdrop.addEventListener("mousedown", (event) => { if (event.target === backdrop) shut(); });
  head.append(el("h3", "", title), close);
  box.append(head, ...content);
  backdrop.append(box);
  document.body.append(backdrop);
  return { box, shut };
}

function checklist(items, label) {
  const list = el("div", "check-list");
  for (const item of items) {
    const row = el("label", "check-row");
    const box = el("input");
    box.type = "checkbox";
    box.checked = true;
    box.value = item.value;
    row.append(box, el("span", "mono", item.value));
    if (item.note) row.append(el("span", "check-note", item.note));
    list.append(row);
  }
  const field = el("div", "field");
  field.append(el("div", "field-label", label), list);
  return { field, chosen: () => [...list.querySelectorAll("input:checked")].map((b) => b.value), list };
}

function accuseDialog(saved, done) {
  const a = saved.data;
  const final = saved.dataset === "final";
  const warn = el("div", `dialog-warn ${final ? "final" : ""}`, final
    ? "Final dataset: this accusation stands until it is withdrawn, and accusing someone the records do not support counts against the team."
    : "Practice dataset: the API answers at once whether this person is responsible.");
  const parts = [warn];
  if (saved.status === "suspect") parts.push(el("div", "dialog-warn", `The agent held this person as a suspect, not a case.${a.settle ? ` Open: ${a.settle}` : ""}`));

  const input = (label, value) => {
    const field = el("label", "field");
    const box = el("input", "field-input");
    box.value = value || "";
    field.append(el("span", "field-label", label), box);
    return { field, box };
  };
  const name = input("Full name, as in the records", a.name);
  const employee = input("Employee number", a.employee_id);
  const pair = el("div", "field-pair");
  pair.append(name.field, employee.field);
  const entries = checklist((a.transaction_ids || []).map((v) => ({ value: v })), "Ledger entries to cite (1 to 100)");
  const documents = checklist((a.documents || []).map((d) => ({ value: d.document_id, note: d.shows })), "Documents to cite (1 to 20)");
  const reasonField = el("label", "field");
  const reasoning = el("textarea", "field-input");
  reasoning.rows = 7;
  reasoning.value = a.reasoning || "";
  const counter = el("span", "field-count");
  reasonField.append(el("span", "field-label", "Reasoning the judges read (50 to 4,000 characters)"), reasoning, counter);

  const problems = el("div", "dialog-problems");
  const cancel = el("button", "ghost", "Cancel");
  cancel.type = "button";
  const send = el("button", "accuse-button", `Accuse ${a.name}`);
  send.type = "button";
  const foot = el("footer", "dialog-foot");
  foot.append(problems, cancel, send);

  const { box, shut } = dialog(`Accuse ${a.name}?`, ...parts, pair, entries.field, documents.field, reasonField, foot);
  cancel.addEventListener("click", shut);
  const check = () => {
    const found = [];
    const n = name.box.value.trim().length;
    if (n < 2 || n > 120) found.push("name 2–120 characters");
    const e = entries.chosen().length;
    if (e < 1 || e > 100) found.push("1–100 entries");
    const d = documents.chosen().length;
    if (d < 1 || d > 20) found.push(`1–20 documents (${d} chosen)`);
    const r = reasoning.value.trim().length;
    counter.textContent = `${r.toLocaleString()} / 4,000`;
    counter.classList.toggle("bad", r < 50 || r > 4000);
    if (r < 50 || r > 4000) found.push("reasoning 50–4,000 characters");
    problems.textContent = found.length ? `Needs: ${found.join(", ")}` : "";
    send.disabled = found.length > 0;
  };
  box.addEventListener("input", check);
  check();

  send.addEventListener("click", async () => {
    send.disabled = true;
    send.textContent = "Sending…";
    problems.textContent = "";
    const response = await fetch(`/cases/${saved.id}/accuse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: name.box.value.trim(),
        employee_id: employee.box.value.trim() || null,
        transaction_ids: entries.chosen(),
        document_ids: documents.chosen(),
        reasoning: reasoning.value.trim(),
      }),
    }).catch(() => null);
    const result = response ? await response.json().catch(() => ({})) : {};
    if (response?.ok && result.ok) {
      shut();
      done(result.case);
      log(`Accused ${result.case.data.name}`);
      return;
    }
    const why = result.detail || result.response?.message || result.response?.code || (response ? `HTTP ${response.status}` : "Could not reach the server.");
    problems.textContent = `Not recorded: ${typeof why === "string" ? why : JSON.stringify(why)}`;
    if (result.case) done(result.case); // the card keeps the refused attempt too
    problems.classList.add("bad");
    send.textContent = `Accuse ${a.name}`;
    send.disabled = false;
  });
}

function dismissDialog(saved, done) {
  const noteField = el("label", "field");
  const note = el("textarea", "field-input");
  note.rows = 4;
  note.placeholder = "Why this case is set aside (optional)";
  noteField.append(el("span", "field-label", "Note"), note);
  const cancel = el("button", "ghost", "Cancel");
  cancel.type = "button";
  const confirm = el("button", "accuse-button quiet", "Dismiss case");
  confirm.type = "button";
  const foot = el("footer", "dialog-foot");
  foot.append(el("div", "dialog-problems"), cancel, confirm);
  const { shut } = dialog(`Dismiss the case on ${saved.data.name}?`, el("p", "dialog-text", "Nobody is accused. The case stays in the chat, marked dismissed."), noteField, foot);
  cancel.addEventListener("click", shut);
  confirm.addEventListener("click", async () => {
    confirm.disabled = true;
    const response = await fetch(`/cases/${saved.id}/dismiss`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: note.value.trim() }),
    }).catch(() => null);
    if (response?.ok) {
      shut();
      done(await response.json());
    } else confirm.disabled = false;
  });
}

// ---------- File viewer ----------
// Opens a sandbox file over the page: PDFs and images inline, text and CSV as text or a
// table, anything else as a download.
const TEXT_KINDS = /\.(txt|log|md|json|jsonl|csv|tsv|xml|yaml|yml|eml|sql|py|ini|cfg)$/i;

function parseCsv(text, sep) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
      if (rows.length > 1000) break;
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// The workspace sits to the right of the chat, like tmux: it holds tiles, each a file or a
// subagent followed live, laid out stacked, side by side or in a grid. It can be widened or
// narrowed by dragging its left edge; width and layout are remembered.
const appEl = document.querySelector(".app");
let viewerUrl = null;
let pane = null; // the workspace
let tiles = null; // its grid of tiles
const openTiles = new Map(); // key -> { tile, cleanup }
let layout = localStorage.getItem("pane-layout") || "auto";
// Whether subagents open in panes by themselves as they start (on unless switched off).
let autoPanes = localStorage.getItem("auto-panes") !== "off";

// Subagent panes belong to the chat they ran in; switching chats closes them.
function closeAgentTiles() {
  for (const key of [...openTiles.keys()]) if (key.startsWith("agent:")) closeTile(key);
}

const LAYOUTS = {
  auto: { title: "Automatic", icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15M3.5 12h17" stroke-dasharray="2 2"/>' },
  rows: { title: "Stacked", icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 12h17"/>' },
  cols: { title: "Side by side", icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15"/>' },
  grid: { title: "Grid", icon: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15M3.5 12h17"/>' },
};

function relayout() {
  if (!tiles) return;
  const n = tiles.children.length;
  if (!n) return closeWorkspace();
  let mode = layout;
  if (mode === "auto") mode = n <= 2 ? "rows" : "grid";
  const cols = mode === "rows" ? 1 : mode === "cols" ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  tiles.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  tiles.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  // A short last row: its last pane stretches across the empty cells.
  const spare = rows * cols - n;
  [...tiles.children].forEach((tile, i) => {
    tile.style.gridColumn = i === n - 1 && spare ? `span ${spare + 1}` : "";
  });
  pane.querySelector(".ws-count").textContent = `${n} pane${n === 1 ? "" : "s"}`;
  for (const button of pane.querySelectorAll(".ws-layout")) button.classList.toggle("on", button.dataset.layout === layout);
}

function closeWorkspace() {
  for (const { cleanup } of openTiles.values()) cleanup?.();
  openTiles.clear();
  pane?.remove();
  pane = null;
  tiles = null;
  appEl.classList.remove("with-pane");
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = null;
  for (const link of document.querySelectorAll("[data-path].open, .lane-split.open")) link.classList.remove("open");
}

function closeTile(key) {
  const open = openTiles.get(key);
  if (!open) return;
  open.cleanup?.();
  open.tile.remove();
  openTiles.delete(key);
  relayout();
}

// The file tile: one at a time; opening another file replaces it.
function closeViewer() {
  closeTile("file");
}

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const open = document.querySelector(".dialog-backdrop");
  if (open) open.remove();
  else if (openTiles.has("file")) closeViewer();
});

function paneWidth(px) {
  const width = Math.max(320, Math.min(px, window.innerWidth - 560));
  appEl.style.setProperty("--pane", `${width}px`);
  localStorage.setItem("pane-width", String(width));
}

function buildPane() {
  const panel = el("aside", "filepane workspace");
  panel.setAttribute("aria-label", "Workspace");
  const grip = el("div", "pane-grip");
  grip.title = "Drag to resize";
  grip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    panel.classList.add("resizing");
    const move = (e) => paneWidth(window.innerWidth - e.clientX);
    const up = () => {
      panel.classList.remove("resizing");
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
  });
  const bar = el("header", "ws-bar");
  const name = el("span", "ws-name", "Workspace");
  const count = el("span", "ws-count");
  const layouts = el("div", "ws-layouts");
  for (const [key, { title, icon: path }] of Object.entries(LAYOUTS)) {
    const button = el("button", "ws-layout pane-action", "");
    button.type = "button";
    button.dataset.layout = key;
    button.title = title;
    button.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round">${path}</svg>`;
    button.addEventListener("click", () => {
      layout = key;
      localStorage.setItem("pane-layout", key);
      relayout();
    });
    layouts.append(button);
  }
  const auto = el("button", `ws-auto${autoPanes ? " on" : ""}`, "Auto-open subagents");
  auto.type = "button";
  auto.title = "Open each subagent in a pane as it starts";
  auto.setAttribute("aria-pressed", String(autoPanes));
  auto.addEventListener("click", () => {
    autoPanes = !autoPanes;
    localStorage.setItem("auto-panes", autoPanes ? "on" : "off");
    auto.classList.toggle("on", autoPanes);
    auto.setAttribute("aria-pressed", String(autoPanes));
  });
  layouts.prepend(auto);
  const closeAll = el("button", "pane-action", "×");
  closeAll.type = "button";
  closeAll.title = "Close every pane";
  closeAll.addEventListener("click", closeWorkspace);
  layouts.append(closeAll);
  bar.append(name, count, layouts);
  tiles = el("div", "ws-tiles");
  panel.append(grip, bar, tiles);
  return panel;
}

function ensureWorkspace() {
  if (pane) return;
  pane = buildPane();
  appEl.append(pane);
  appEl.classList.add("with-pane");
  paneWidth(Number(localStorage.getItem("pane-width")) || Math.round(window.innerWidth * 0.45));
}

// A tile for `key`, made if it is not open yet. New tiles go last.
function tileFor(key, kind) {
  ensureWorkspace();
  if (openTiles.has(key)) return openTiles.get(key).tile;
  const tile = el("section", `ws-tile ${kind}`);
  tiles.append(tile);
  openTiles.set(key, { tile });
  relayout();
  return tile;
}

// ---------- Cases list ----------
// Every case and suspect the agent filed in the open chat, as a list in the workspace:
// counts at the top, one row per person with their status (awaiting review, suspect,
// correct, wrong, recorded, dismissed). A row scrolls the chat to that case's card. The
// list comes from the saved cases, so a person filed twice appears once, as last filed.
const caseCards = new Map(); // case id -> its card in the chat
let casesAutoOpen = true;
let casesTimer = null;
let casesRows = [];

const casesButton = el("button", "ghost cases-toggle", "Cases");
casesButton.type = "button";
casesButton.hidden = true;
casesButton.title = "Show the cases the agent filed in this chat";
casesButton.addEventListener("click", () => (openTiles.has("cases") ? closeTile("cases") : openCasesPane()));
document.getElementById("clear").before(casesButton);

function caseState(row) {
  const r = row.response || {};
  if (row.decision === "accused") {
    if (r.correct === true) return { kind: "good", label: "✓ Correct" };
    if (r.correct === false) return { kind: "bad", label: "✕ Wrong" };
    return { kind: "pending", label: "Recorded" };
  }
  if (row.decision === "dismissed") return { kind: "dismissed", label: "Dismissed" };
  if (row.response) return { kind: "refused", label: "Not sent" };
  if (row.status === "suspect") return { kind: "suspect", label: "Suspect" };
  return { kind: "open", label: "Awaiting review" };
}
const STATE_ORDER = { open: 0, refused: 1, suspect: 2, pending: 3, good: 4, bad: 5, dismissed: 6 };

function refreshCases() {
  clearTimeout(casesTimer);
  casesTimer = setTimeout(loadCases, 150); // a replay finishes many cards at once
}

async function loadCases() {
  const forChat = chatId;
  let rows = [];
  if (forChat) {
    const response = await fetch(`/chats/${forChat}/cases`).catch(() => null);
    if (response?.ok) rows = await response.json();
  }
  if (forChat !== chatId) return; // the chat changed meanwhile
  casesRows = rows;
  casesButton.hidden = rows.length === 0;
  const waiting = rows.filter((row) => ["open", "refused"].includes(caseState(row).kind)).length;
  casesButton.textContent = `Cases · ${rows.length}`;
  casesButton.classList.toggle("has-waiting", waiting > 0);
  casesButton.title = waiting ? `${waiting} awaiting your review` : "Show the cases the agent filed in this chat";
  if (openTiles.has("cases")) drawCases();
}

function openCasesPane() {
  const fresh = !openTiles.has("cases");
  const tile = tileFor("cases", "cases-tile");
  if (fresh) {
    tiles.prepend(tile); // the list sits first in the workspace
    relayout();
    openTiles.get("cases").cleanup = () => casesButton.classList.remove("open");
    casesButton.classList.add("open");
  }
  drawCases();
  refreshCases();
}

function drawCases() {
  const tile = openTiles.get("cases")?.tile;
  if (!tile) return;
  const rows = casesRows;
  const head = el("header", "viewer-bar tile-bar");
  const title = el("div", "viewer-title");
  title.append(el("div", "tile-name", `Cases · ${rows.length}`), el("div", "viewer-path mono", "Filed by the agent in this chat"));
  const close = el("button", "pane-action", "×");
  close.type = "button";
  close.title = "Close the list";
  close.addEventListener("click", () => {
    casesAutoOpen = false; // closed by hand: do not pop it open again in this page
    closeTile("cases");
  });
  const actions = el("div", "viewer-actions");
  actions.append(close);
  head.append(title, actions);

  const body = el("div", "viewer-body tile-body cases-body");
  // the tally across all cases
  const counts = {};
  for (const row of rows) counts[caseState(row).kind] = (counts[caseState(row).kind] || 0) + 1;
  const tally = el("div", "cases-tally");
  for (const [kind, label] of [["open", "awaiting review"], ["refused", "not sent"], ["suspect", "suspect"], ["good", "correct"], ["bad", "wrong"], ["pending", "recorded"], ["dismissed", "dismissed"]]) {
    if (counts[kind]) tally.append(el("span", `tally ${kind}`, `${counts[kind]} ${kind === "suspect" && counts[kind] > 1 ? "suspects" : label}`));
  }
  if (rows.length) body.append(tally);
  else body.append(el("div", "viewer-msg", "No cases yet. They appear here as the agent files them."));

  const list = el("ol", "cases-list");
  const sorted = [...rows].sort((a, b) => STATE_ORDER[caseState(a).kind] - STATE_ORDER[caseState(b).kind] || new Date(b.updated_at) - new Date(a.updated_at));
  for (const row of sorted) {
    const d = row.data || {};
    const state = caseState(row);
    const item = el("li");
    const button = el("button", `case-row ${state.kind}`);
    button.type = "button";
    const initials = (d.name || "?").split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();
    const who = el("div", "case-row-who");
    const name = el("div", "case-row-name", d.name || "Unnamed");
    if (d.employee_id) name.append(el("span", "case-emp", d.employee_id));
    who.append(name, el("div", "case-row-role", [d.role, d.worth].filter(Boolean).join(" · ")));
    const meta = el("div", "case-row-meta mono", `${(d.transaction_ids || []).length} entries · ${(d.documents || []).length} docs · ${row.dataset}`);
    who.append(meta);
    button.append(el("span", "case-row-avatar", initials), who, el("span", `case-row-state ${state.kind}`, state.label));
    button.title = d.summary || "";
    button.addEventListener("click", () => {
      const card = caseCards.get(row.id);
      if (!card) return;
      card.scrollIntoView({ block: "start", behavior: "smooth" });
      card.classList.remove("flash");
      void card.offsetWidth;
      card.classList.add("flash");
    });
    item.append(button);
    list.append(item);
  }
  body.append(list);
  tile.replaceChildren(head, body);
}

// ---------- Subagent panes ----------
// A pane that follows one subagent: its task, its steps as they happen, then its report.
function openAgentPane(handle) {
  const key = `agent:${handle.call.id}`;
  if (openTiles.has(key)) {
    openTiles.get(key).tile.classList.remove("flash");
    void openTiles.get(key).tile.offsetWidth;
    openTiles.get(key).tile.classList.add("flash");
    return;
  }
  const tile = tileFor(key, "agent-tile");
  const args = handle.call.args || {};
  const head = el("header", "viewer-bar tile-bar");
  const avatar = icon("subagent");
  avatar.classList.add("tile-avatar");
  const title = el("div", "viewer-title");
  const name = el("div", "tile-name", reasonOf(handle.call) || "Subagent");
  name.title = name.textContent;
  const status = el("div", "viewer-path mono", "Working");
  title.append(name, status);
  const actions = el("div", "viewer-actions");
  const find = el("button", "pane-action", "");
  find.type = "button";
  find.title = "Show its lane in the chat";
  find.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14 21 3M15 3h6v6M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5"/></svg>';
  find.addEventListener("click", () => {
    const group = handle.card.closest(".tool-group");
    if (group) group.open = true;
    handle.card.scrollIntoView({ block: "center", behavior: "smooth" });
    handle.card.classList.remove("flash");
    void handle.card.offsetWidth;
    handle.card.classList.add("flash");
  });
  const close = el("button", "pane-action", "×");
  close.type = "button";
  close.title = "Close this pane";
  close.addEventListener("click", () => closeTile(key));
  actions.append(find, close);
  head.append(avatar, title, actions);

  const body = el("div", "viewer-body tile-body");
  const task = el("div", "tile-task", args.task || "");
  linkFiles(task);
  const list = el("div", "tool-list tile-steps");
  body.append(task, list);
  tile.replaceChildren(head, body);
  tile.classList.add("running");

  const steps = new Map();
  let done = false;
  const clock = (sec) => (sec < 60 ? `${Math.round(sec)}s` : `${Math.floor(sec / 60)}m ${String(Math.round(sec % 60)).padStart(2, "0")}s`);
  const showStatus = () => {
    const n = plural(steps.size, "step");
    status.textContent = done ? `Report ready · ${n}` : `Working · ${clock((performance.now() - handle.started) / 1000)} · ${n}`;
  };
  // Follow the newest step while the reader is at the bottom of the pane.
  const atBottom = () => body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  const unsubscribe = handle.watch((msg) => {
    const follow = atBottom();
    if (msg.event?.type === "tool_call") {
      const entry = toolCard(msg.event);
      steps.set(msg.event.id, entry);
      list.append(entry.card);
    } else if (msg.event?.type === "tool_result") {
      steps.get(msg.event.id)?.finish(msg.event.content);
    } else if (msg.report !== undefined) {
      done = true;
      tile.classList.remove("running");
      for (const entry of steps.values()) if (entry.card.classList.contains("running")) entry.finish("(no result received)");
      const report = el("div", "report bubble answer");
      report.innerHTML = md(msg.report);
      linkFiles(report);
      body.append(el("div", "section-label", "Report"), report);
    }
    showStatus();
    if (follow) body.scrollTop = body.scrollHeight;
  });
  const ticker = setInterval(() => (done ? clearInterval(ticker) : showStatus()), 1000);
  showStatus();
  openTiles.get(key).cleanup = () => {
    unsubscribe();
    clearInterval(ticker);
    handle.card.querySelector(".lane-split")?.classList.remove("open");
  };
  handle.card.querySelector(".lane-split")?.classList.add("open");
}

async function openFile(path, documentId) {
  if (viewerUrl) URL.revokeObjectURL(viewerUrl);
  viewerUrl = null;
  const tile = tileFor("file", "file-tile");
  openTiles.get("file").cleanup = () => {
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = null;
    for (const link of document.querySelectorAll("[data-path].open")) link.classList.remove("open");
  };
  for (const link of document.querySelectorAll("[data-path]")) link.classList.toggle("open", link.dataset.path === path);
  const mine = Symbol(path);
  tile.current = mine;

  const src = `/files?path=${encodeURIComponent(path)}`;
  const name = path.replace(/\/$/, "").split("/").pop() || path;
  const bar = el("header", "viewer-bar");
  const title = el("div", "viewer-title");
  const folder = path.replace(/\/$/, "").split("/").slice(-2, -1)[0] || "";
  const sub = el("div", "viewer-path mono", documentId || (folder ? `in ${folder}` : ""));
  sub.title = path;
  title.append(el("div", "viewer-name", name), sub);
  const actions = el("div", "viewer-actions");
  const newTab = el("a", "pane-action", "");
  newTab.href = src;
  newTab.target = "_blank";
  newTab.rel = "noopener";
  newTab.title = "Open in a new tab";
  newTab.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
  const download = el("a", "pane-action", "");
  download.href = src;
  download.download = name;
  download.title = "Download";
  download.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';
  const close = el("button", "pane-action", "×");
  close.type = "button";
  close.title = "Close (Esc)";
  close.addEventListener("click", closeViewer);
  actions.append(newTab, download, close);
  bar.append(title, actions);
  const body = el("div", "viewer-body");
  body.append(el("div", "viewer-msg", "Loading from the sandbox…"));
  tile.replaceChildren(bar, body);

  const response = await fetch(`${src}&preview=true`).catch(() => null);
  if (tile.current !== mine || !tile.isConnected) return; // another file was opened, or the tile closed
  if (!response?.ok) {
    let why = "Could not reach the server.";
    if (response) {
      const raw = await response.text();
      try { why = JSON.parse(raw).detail || raw; } catch { why = raw; }
    }
    body.replaceChildren(el("div", "viewer-msg error", `${why}`.slice(0, 300)));
    return;
  }

  // A folder comes back as its listing: each entry opens in turn.
  if (response.headers.get("X-Sandbox-Kind") === "directory") {
    const { entries } = await response.json();
    const base = path.replace(/\/?$/, "/");
    const list = el("ul", "pane-list");
    for (const entry of entries) {
      const item = el("li");
      const link = el("button", `pane-entry${entry.endsWith("/") ? " folder" : ""}`, entry);
      link.type = "button";
      link.dataset.path = base + entry;
      item.append(link);
      list.append(item);
    }
    if (!entries.length) list.append(el("li", "viewer-msg", "This folder is empty."));
    const parent = base.replace(/[^/]+\/$/, "");
    const up = el("button", "pane-up", "↑ Up a folder");
    up.type = "button";
    up.dataset.path = parent;
    body.replaceChildren(...(parent.startsWith("/files/") ? [up] : []), list);
    return;
  }

  const blob = await response.blob();
  const kind = blob.type.split(";")[0];
  if (kind === "application/pdf") {
    viewerUrl = URL.createObjectURL(blob);
    const frame = el("iframe", "viewer-frame");
    frame.src = viewerUrl;
    frame.title = path;
    body.replaceChildren(frame);
  } else if (kind.startsWith("image/")) {
    viewerUrl = URL.createObjectURL(blob);
    const img = el("img", "viewer-img");
    img.src = viewerUrl;
    img.alt = path;
    body.replaceChildren(img);
  } else if (kind.startsWith("text/") || kind.includes("json") || kind.includes("xml") || TEXT_KINDS.test(path)) {
    const full = Number(response.headers.get("X-Full-Size") || 0);
    const cut = full > blob.size ? el("div", "pane-cut", `Showing the first ${(blob.size / 1e6).toFixed(1)} MB of ${(full / 1e6).toFixed(1)} MB. Download for the whole file.`) : null;
    const text = await blob.text();
    if (kind === "text/html") {
      // Rendered in a locked frame: no scripts, no forms, no network of its own.
      const frame = el("iframe", "viewer-frame html");
      frame.setAttribute("sandbox", "");
      frame.setAttribute("csp", "default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      frame.srcdoc = text;
      frame.title = path;
      const source = el("button", "pane-toggle", "Source");
      source.type = "button";
      source.addEventListener("click", () => {
        const showing = body.querySelector(".code");
        body.replaceChildren(...(cut ? [cut] : []), showing ? frame : codeBlock(text, "out"), source);
        source.textContent = showing ? "Source" : "Rendered";
      });
      body.replaceChildren(...(cut ? [cut] : []), frame, source);
    } else if (/\.(csv|tsv)$/i.test(path)) {
      // The separator is whichever the header line uses most: some .csv files are tab-separated.
      const header = text.slice(0, text.indexOf("\n") >>> 0);
      const sep = [",", "\t", ";", "|"].reduce((best, c) => (header.split(c).length > header.split(best).length ? c : best), ",");
      const rows = parseCsv(text, sep);
      const grid = el("table", "viewer-table");
      rows.forEach((cells, i) => {
        const tr = el("tr");
        for (const cell of cells) tr.append(el(i ? "td" : "th", "", cell));
        grid.append(tr);
      });
      const wrap = el("div", "viewer-table-wrap");
      wrap.append(grid);
      if (rows.length > 1000) wrap.append(el("div", "viewer-msg", "Showing the first 1,000 rows. Download for the rest."));
      body.replaceChildren(...(cut ? [cut] : []), wrap);
    } else {
      let shown = text;
      if (/\.json$/i.test(path)) try { shown = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      body.replaceChildren(...(cut ? [cut] : []), codeBlock(shown.length > 400000 ? shown.slice(0, 400000) + "\n… (cut; download for the rest)" : shown, "out"));
    }
  } else {
    body.replaceChildren(el("div", "viewer-msg", `No preview for this kind of file (${kind || "unknown"}). Use the download button to open it.`));
  }
}

function renderUser(text, paths = [], stamp = time()) {
  const row = el("div", "msg user");
  const bubble = el("div", "bubble", text);
  if (paths.length) {
    const files = el("div", "sent-files");
    for (const path of paths) {
      const chip = el("span", "file-chip ready file-chip-link", fileName(path));
      chip.dataset.path = path;
      chip.tabIndex = 0;
      chip.setAttribute("role", "button");
      chip.title = `Open ${path}`;
      files.append(chip);
    }
    bubble.append(files);
  }
  const who = el("div", "who");
  who.append(el("strong", "", "You"), stamp);
  row.append(who, bubble);
  thread.append(row);
}

// Files dropped on the input bar go to the sandbox right away; their paths are
// added to the next message.
const attachmentsEl = document.getElementById("attachments");
const attachments = []; // { name, path, chip, state: "uploading" | "ready" | "failed" }
let dragDepth = 0;

function refreshSend() {
  send.disabled = busy || attachments.some((a) => a.state === "uploading");
  send.hidden = busy;
  stopButton.hidden = !busy;
  if (!busy) {
    stopButton.disabled = false;
    stopButton.lastChild.textContent = " Stop";
  }
}

function addChip(name) {
  const chip = el("span", "file-chip uploading");
  const label = el("span", "", `${name}, uploading`);
  const remove = el("button", "chip-x", "×");
  remove.type = "button";
  chip.append(label, remove);
  attachmentsEl.append(chip);
  const entry = { name, path: null, chip, label, state: "uploading" };
  remove.addEventListener("click", () => {
    attachments.splice(attachments.indexOf(entry), 1);
    chip.remove();
    refreshSend();
  });
  attachments.push(entry);
  return entry;
}

// Every file inside a dropped folder, with its path relative to the drop.
async function filesIn(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ file, path: prefix + entry.name }];
  }
  const reader = entry.createReader();
  const children = [];
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    children.push(...batch);
  }
  const nested = await Promise.all(children.map((child) => filesIn(child, `${prefix}${entry.name}/`)));
  return nested.flat();
}

// One dropped item (a file or a whole folder) is one chip. Its files go up one
// request each, a few at a time, so one bad file does not fail the rest.
async function uploadItem(name, isFolder, getFiles) {
  const entry = addChip(isFolder ? `${name}/` : name);
  refreshSend();
  try {
    const files = (await getFiles()).filter((f) => !f.path.split("/").pop().startsWith("."));
    let done = 0;
    let failed = 0;
    const queue = [...files];
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const body = new FormData();
        body.append("files", next.file, next.path);
        const response = await fetch("/upload", { method: "POST", body }).catch(() => null);
        if (!response?.ok) failed += 1;
        done += 1;
        if (isFolder) entry.label.textContent = `${name}/, ${done} of ${files.length}`;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    if (!files.length || failed === files.length) throw new Error("nothing uploaded");
    entry.path = `/files/uploads/${name}${isFolder ? "/" : ""}`;
    entry.state = "ready";
    entry.chip.className = "file-chip ready";
    entry.label.textContent = isFolder
      ? `${entry.path} (${files.length - failed} files${failed ? `, ${failed} failed` : ""})`
      : entry.path;
    log(isFolder ? `${name}/ uploaded, ${files.length - failed} files` : `${name} uploaded`);
  } catch {
    entry.state = "failed";
    entry.chip.className = "file-chip failed";
    entry.label.textContent = `${name} did not upload`;
    log(`${name} did not upload`);
  }
  refreshSend();
}

function uploadDropped(dataTransfer) {
  // Entries must be read during the drop event; they are gone afterwards.
  const items = [...(dataTransfer.items || [])].filter((item) => item.kind === "file");
  const entries = items.map((item) => item.webkitGetAsEntry?.());
  if (entries.some(Boolean)) {
    for (const entry of entries.filter(Boolean)) uploadItem(entry.name, entry.isDirectory, () => filesIn(entry));
  } else {
    for (const file of dataTransfer.files || []) uploadItem(file.name, false, async () => [{ file, path: file.name }]);
  }
}

form.addEventListener("dragenter", (event) => {
  event.preventDefault();
  dragDepth += 1;
  form.classList.add("dragging");
});
form.addEventListener("dragover", (event) => event.preventDefault());
form.addEventListener("dragleave", () => {
  dragDepth -= 1;
  if (dragDepth <= 0) form.classList.remove("dragging");
});
form.addEventListener("drop", (event) => {
  event.preventDefault();
  dragDepth = 0;
  form.classList.remove("dragging");
  if (event.dataTransfer) uploadDropped(event.dataTransfer);
});
// A file dropped anywhere else would make the browser open it and leave the page.
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());

// A small ledger page with a scan line running down it.
function scanMark() {
  const mark = el("span", "scan");
  mark.setAttribute("aria-hidden", "true");
  mark.append(el("i"), el("i"), el("i"));
  return mark;
}

// The live line under the agent's work while it is between steps: the scan mark and a phrase.
function workingLine() {
  const line = el("div", "working");
  const mark = scanMark();
  const label = el("span", "working-text");
  line.setAttribute("role", "status");
  line.append(mark, label);
  let current = "";
  return {
    line,
    say(phrase) {
      if (phrase === current) return;
      current = phrase;
      const next = el("span", "phrase", `${phrase}…`);
      label.replaceChildren(next);
    },
    show(on) {
      line.classList.toggle("hidden", !on);
    },
  };
}

// One agent turn: text and tool calls in the order they happen.
function agentTurn(replay = false) {
  const row = el("div", `msg agent${replay ? "" : " is-working"}`); // "is-working" rings the agent's mark until the turn ends
  const who = el("div", "who");
  const whoText = el("span", "", "Working");
  who.append(el("strong", "", "Agent"), whoText);
  const timeline = el("div", "timeline");
  row.append(who, timeline);
  thread.append(row);

  const cards = new Map();
  const running = new Map(); // tool call id -> call, while it runs
  let lastReason = ""; // the reason of the step that returned last, for the quiet phrase
  let group = null; // the tool group that the next call joins, until text breaks it
  let text = null;
  let raw = "";
  let tools = 0;
  const started = performance.now();

  // The working line always sits last in the turn. It names the running tool; when
  // nothing runs and no text has arrived for a moment, it cycles quiet-stage phrases.
  const working = replay ? null : workingLine();
  let lastEvent = performance.now();
  let quietStep = 0;
  let quietSince = 0;
  const place = () => working && timeline.append(working.line);
  const refreshWorking = () => {
    if (!working) return;
    const now = performance.now();
    if (running.size) {
      working.show(false); // the running tool group's header narrates this part
      quietSince = 0;
    } else if (now - lastEvent > 1200) {
      working.show(true);
      const phrases = !tools ? QUIET.start : lastReason ? [`Reviewing what came back: ${lastReason}`, ...QUIET.after.slice(1)] : QUIET.after;
      if (!quietSince) quietSince = now;
      quietStep = Math.floor((now - quietSince) / 3200) % phrases.length;
      working.say(phrases[quietStep]);
    } else if (text) {
      working.show(false); // text is streaming: its caret is the cue
    }
  };
  if (working) {
    working.say(QUIET.start[0]);
    place();
  }
  const ticker = replay ? null : setInterval(() => {
    whoText.textContent = `Working, ${((performance.now() - started) / 1000).toFixed(0)}s`;
    refreshWorking();
  }, 400);

  return {
    handle(event) {
      lastEvent = performance.now();
      quietSince = 0;
      if (event.parent) {
        // A subagent's own step: it belongs inside that subagent's row.
        cards.get(event.parent)?.child(event);
        if (!replay) scrollDown();
        return;
      }
      if (event.type === "text") {
        if (!text) {
          group = null;
          text = el("div", "bubble answer streaming");
          raw = "";
          timeline.append(text);
        }
        raw += event.text;
        text.innerHTML = md(raw);
        linkFiles(text);
      } else if (event.type === "tool_call" && event.name === "submit_case") {
        if (text) text.classList.remove("streaming");
        text = null;
        group = null; // a case file stands on its own in the turn
        const entry = caseCard(event);
        timeline.append(entry.card);
        cards.set(event.id, entry);
        running.set(event.id, event);
        tools += 1;
        if (!replay) log(`Case filed: ${event.args?.name || "?"}`);
      } else if (event.type === "tool_call") {
        if (text) text.classList.remove("streaming");
        text = null; // text after this call starts a new block
        if (!group) {
          group = toolGroup();
          timeline.append(group.group);
        }
        const entry = group.add(event);
        cards.set(event.id, entry);
        // A subagent starting in a live run opens in its own pane, unless that is switched off.
        if (!replay && event.name === "subagent" && autoPanes) openAgentPane(entry);
        running.set(event.id, event);
        tools += 1;
        if (!replay) {
          log(`${event.name} called`);
        }
      } else if (event.type === "tool_result") {
        cards.get(event.id)?.finish(event.content);
        if (running.has(event.id)) lastReason = reasonOf(running.get(event.id));
        running.delete(event.id);
        if (!replay) log(`${event.name} returned`);
      }
      place();
      refreshWorking();
      if (!replay) scrollDown();
    },
    // Which model and effort ran this turn, beside the agent's name.
    model(label) {
      who.insertBefore(el("span", "model-chip", label), whoText);
    },
    end(error, stopped = false) {
      clearInterval(ticker);
      row.classList.remove("is-working");
      working?.line.remove();
      if (text) text.classList.remove("streaming");
      for (const entry of cards.values()) if (entry.card.classList.contains("running")) entry.finish("(no result received)");
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const count = tools ? `${tools} tool call${tools > 1 ? "s" : ""}` : "";
      whoText.textContent = replay ? count : `${seconds}s${count ? `, ${count}` : ""}`;
      if (stopped) timeline.append(el("div", "stopped", "Stopped. Send a message to carry on from here."));
      else if (error) timeline.append(el("div", "bubble error", error));
      if (!replay) scrollDown();
    },
  };
}

let busy = false; // the open chat has a run going

// Stop asks the backend to stop the open chat's run; it stops at its next step and the
// run's stream ends with "stopped". Leaving the page or switching chats does not stop it.
const stopButton = document.getElementById("stop");
// A step already under way (a long query, a subagent) finishes first, so until the run
// ends the button says it is stopping.
stopButton.addEventListener("click", () => {
  if (!chatId) return;
  fetch(`/chats/${chatId}/stop`, { method: "POST" });
  stopButton.disabled = true;
  stopButton.lastChild.textContent = " Stopping…";
});

// ---------- Model and effort ----------
// Filled from /models. The choice is remembered in this browser and sent with every message.
const modelSelect = document.getElementById("model");
const effortSelect = document.getElementById("effort");
let models = [];
const modelName = (id) => models.find((m) => m.id === id)?.name || id;

function fillEfforts(preferred) {
  const model = models.find((m) => m.id === modelSelect.value);
  const efforts = model?.efforts || [];
  effortSelect.replaceChildren(...efforts.map((e) => {
    const option = el("option", "", e);
    option.value = e;
    return option;
  }));
  effortSelect.value = efforts.includes(preferred) ? preferred : model?.default_effort || efforts[0] || "";
}

async function loadModels() {
  const response = await fetch("/models").catch(() => null);
  if (!response?.ok) {
    document.querySelector(".pickers").classList.add("no-models"); // the backend's defaults apply
    return;
  }
  const data = await response.json();
  models = data.models;
  modelSelect.replaceChildren(...models.map((m) => {
    const option = el("option", "", m.name);
    option.value = m.id;
    return option;
  }));
  const saved = JSON.parse(localStorage.getItem("model-choice") || "{}");
  modelSelect.value = models.some((m) => m.id === saved.model) ? saved.model : data.default_model;
  fillEfforts(saved.model === modelSelect.value ? saved.effort : data.default_effort);
}

function saveChoice() {
  localStorage.setItem("model-choice", JSON.stringify({ model: modelSelect.value, effort: effortSelect.value }));
}
modelSelect.addEventListener("change", () => {
  fillEfforts(effortSelect.value);
  saveChoice();
});
effortSelect.addEventListener("change", saveChoice);

// ---------- Saved chats ----------
// The sidebar lists the chats the backend keeps. Sending a message continues the open
// chat (the agent remembers its earlier turns); with none open, it starts a new one.
const chatList = document.getElementById("chat-list");
const caseTitle = document.getElementById("case-title");
let chatId = null;
let replaying = false;

const EMPTY = '<div class="empty"><div class="empty-icon" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></div><h2 class="empty-title">Start an investigation</h2><p>Tell the agent what to examine, or drop the ledger and records here. Every query, script and records request it makes is kept in the trail under its answer.</p></div>';

function ago(iso) {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 86400 * 7) return `${Math.floor(seconds / 86400)}d`;
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
}

let pollChats = null;

async function loadChats() {
  const response = await fetch("/chats").catch(() => null);
  if (!response?.ok) {
    chatList.replaceChildren(el("li", "muted", "Could not load chats."));
    return;
  }
  const items = await response.json();
  // While any chat is running, keep the list fresh so its marker clears when it ends.
  clearTimeout(pollChats);
  if (items.some((chat) => chat.running)) pollChats = setTimeout(loadChats, 4000);
  if (!items.length) {
    chatList.replaceChildren(el("li", "muted", "No chats yet."));
    return;
  }
  chatList.replaceChildren(...items.map((chat) => {
    const item = el("li");
    const button = el("button", `chat-item${chat.id === chatId ? " active" : ""}${chat.running ? " running" : ""}`);
    button.type = "button";
    button.title = chat.running ? `${chat.title} (running)` : chat.title;
    button.append(el("span", "chat-title", chat.title), el("span", "chat-time", chat.running ? "" : ago(chat.updated_at)));
    button.addEventListener("click", () => openChat(chat.id));
    item.append(button);
    return item;
  }));
}

function markActive() {
  for (const button of chatList.querySelectorAll(".chat-item")) button.classList.remove("active");
  loadChats();
}

// The open chat is kept in the address, so a reload comes back to it.
function remember(id) {
  history.replaceState(null, "", id ? `#chat=${id}` : location.pathname);
}

function setBusy(on) {
  busy = on;
  refreshSend();
}

function newChat() {
  detach();
  closeAgentTiles();
  caseCards.clear();
  chatId = null;
  remember(null);
  caseTitle.textContent = "New investigation";
  thread.innerHTML = EMPTY;
  stick = true;
  setBusy(false);
  markActive();
  input.focus();
}

const splitMessage = (message) => {
  const [text, files = ""] = message.split("\n\nAttached files:\n");
  const paths = files.split("\n").filter(Boolean).map((line) => line.replace(/^- /, ""));
  return [text.startsWith("Attached files:\n") ? "" : text, paths];
};

// Replays a saved chat from the events the backend returns: each user message
// starts a turn, and the agent's text and tool calls render as they did live. If the
// chat has a run going, the page then follows it, picking up that turn from its start.
async function openChat(id) {
  if (id !== chatId) {
    closeAgentTiles();
    caseCards.clear();
  }
  if (id === chatId && (busy || thread.querySelector(".msg"))) return;
  detach();
  const response = await fetch(`/chats/${id}`).catch(() => null);
  if (!response?.ok) {
    remember(null);
    return log("Could not open chat");
  }
  const chat = await response.json();
  chatId = chat.id;
  remember(chat.id);
  caseTitle.textContent = chat.title;
  thread.replaceChildren();
  replaying = true;
  let turn = null;
  for (const event of chat.events) {
    if (event.type === "user") {
      turn?.end();
      renderUser(...splitMessage(event.text), "");
      turn = agentTurn(true);
    } else {
      turn?.handle(event);
    }
  }
  turn?.end();
  replaying = false;
  if (!chat.events.length && !chat.running) thread.innerHTML = EMPTY;
  scrollDown(true);
  markActive();
  refreshCases();
  setBusy(chat.running);
  if (chat.running) follow(chat.id);
}

// ---------- Following a run ----------
// A run's stream gives every event from the start of the run, then the rest live. The
// page follows at most one run, the open chat's; detaching just stops reading it.
let follower = null;

function detach() {
  follower?.abort();
  follower = null;
}

async function follow(id) {
  detach();
  const mine = new AbortController();
  follower = mine;
  setBusy(true);
  let turn = null;
  let ended = false;
  const end = (...args) => {
    ended = true;
    turn?.end(...args);
  };
  try {
    const response = await fetch(`/chats/${id}/stream`, { signal: mine.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 600)}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === "ping") continue;
        if (event.type === "user") {
          thread.querySelector(".empty")?.remove();
          renderUser(...splitMessage(event.text));
          turn = agentTurn();
          scrollDown(true);
        } else if (event.type === "chat") {
          caseTitle.textContent = event.title;
          if (event.model) turn?.model(`${modelName(event.model)} · ${event.effort}`);
        } else if (event.type === "done") {
          end();
          log("Answer complete");
        } else if (event.type === "stopped") {
          end(null, true);
          log("Stopped");
        } else if (event.type === "error") {
          end(event.message);
          log("Run failed");
        } else {
          turn?.handle(event);
        }
      }
    }
    if (!ended) throw new Error("Lost the connection to this run. Open the chat again to pick it back up.");
  } catch (error) {
    if (mine.signal.aborted) return; // detached on purpose: the run carries on
    if (turn) end(String(error.message || error));
    else thread.append(el("div", "bubble error", String(error.message || error)));
    log("Lost the run");
  }
  if (follower !== mine) return;
  follower = null;
  setBusy(false);
  input.focus();
  loadChats();
}

async function ask(text, paths) {
  const message = paths.length ? `${text}\n\nAttached files:\n${paths.map((p) => `- ${p}`).join("\n")}`.trim() : text;
  setBusy(true);
  log("Request sent");
  const response = await fetch("/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, chat_id: chatId, ...(modelSelect.value && { model: modelSelect.value, effort: effortSelect.value }) }),
  }).catch((error) => ({ ok: false, status: 0, text: async () => String(error) }));
  if (!response.ok) {
    thread.querySelector(".empty")?.remove();
    renderUser(text, paths);
    thread.append(el("div", "bubble error", `Could not start the run. HTTP ${response.status}: ${(await response.text()).slice(0, 600)}`));
    setBusy(false);
    return;
  }
  const started = await response.json();
  if (chatId !== started.chat_id) {
    chatId = started.chat_id;
    remember(chatId);
  }
  caseTitle.textContent = started.title;
  loadChats();
  follow(chatId);
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  const ready = attachments.filter((a) => a.state === "ready");
  if ((!text && !ready.length) || send.disabled) return;
  input.value = "";
  fitInput();
  for (const a of [...attachments]) a.chip.remove();
  attachments.length = 0;
  ask(text, ready.map((a) => a.path));
});

// The input grows with its text up to a cap, then scrolls inside itself.
function fitInput() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}
input.addEventListener("input", fitInput);

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  }
});

document.getElementById("clear").addEventListener("click", newChat);
document.getElementById("new-chat").addEventListener("click", newChat);

// ---------- Sidebar ----------
// The menu button (and the sidebar's own collapse button, and ⌘B / Ctrl+B) hides or shows the
// sidebar. On a wide screen it folds away and the chat takes the room; the choice is kept.
// On a narrow screen, where the sidebar is hidden, the menu button opens it over the page.
const navToggle = document.getElementById("nav-toggle");
const narrow = () => window.matchMedia("(max-width: 860px)").matches || (appEl.classList.contains("with-pane") && window.matchMedia("(max-width: 1100px)").matches);

function setNav(open) {
  if (narrow()) {
    appEl.classList.toggle("nav-open", open);
  } else {
    appEl.classList.toggle("nav-collapsed", !open);
    try { localStorage.setItem("nav-collapsed", open ? "no" : "yes"); } catch {}
  }
  navToggle.setAttribute("aria-expanded", String(open));
}
const navShown = () => (narrow() ? appEl.classList.contains("nav-open") : !appEl.classList.contains("nav-collapsed"));
navToggle.addEventListener("click", () => setNav(!navShown()));
document.getElementById("nav-collapse").addEventListener("click", () => setNav(false));
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
    event.preventDefault();
    setNav(!navShown());
  } else if (event.key === "Escape" && appEl.classList.contains("nav-open")) {
    setNav(false);
  }
});
// On a narrow screen, picking a chat or clicking past the drawer closes it.
document.addEventListener("click", (event) => {
  if (!appEl.classList.contains("nav-open")) return;
  if (event.target.closest(".chat-item, #new-chat") || !event.target.closest(".sidebar, #nav-toggle")) setNav(false);
});
try { if (localStorage.getItem("nav-collapsed") === "yes") appEl.classList.add("nav-collapsed"); } catch {}
navToggle.setAttribute("aria-expanded", String(navShown()));

loadModels();
loadChats();
const opened = location.hash.match(/^#chat=(.+)$/);
if (opened) openChat(decodeURIComponent(opened[1]));
input.focus();

// Login. The API asks for one only when LOGIN_REQUIRED is on; otherwise /auth/me says
// logged in and the form stays hidden. It takes the phone number first, then the code
// texted to it, and reloads the page once the code is right.
const login = document.getElementById("login");
const loginField = document.getElementById("login-field");
const loginError = document.getElementById("login-error");
let codeSent = false;

fetch("/auth/me")
  .then((response) => response.json())
  .then(({ logged_in }) => {
    // Only a plain "no" shows the form: an API started before the login existed answers 404 here.
    if (logged_in !== false) return;
    login.hidden = false;
    loginField.focus();
  });

document.getElementById("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const response = await fetch(codeSent ? "/auth/check" : "/auth/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(codeSent ? { code: loginField.value } : { phone: loginField.value }),
  });
  if (!response.ok) {
    loginError.textContent = (await response.json().catch(() => ({}))).detail || "Could not log in";
    return;
  }
  if (codeSent) {
    location.reload();
    return;
  }
  codeSent = true;
  loginError.textContent = "";
  loginField.value = "";
  loginField.autocomplete = "one-time-code";
  loginField.inputMode = "numeric";
  loginField.placeholder = "Code";
  document.getElementById("login-hint").textContent = "Enter the code we texted you.";
  document.getElementById("login-submit").textContent = "Log in";
});
