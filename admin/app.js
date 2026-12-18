// Kinari staff console. No framework, no build step, no innerHTML: every value from the server is untrusted and goes through textContent.
const cfg = window.KINARI_ADMIN_CONFIG || {};
const state = { token: null, roles: [], email: "", tab: null };   // the token lives in memory only: closing the tab signs out
const $ = (sel, el = document) => el.querySelector(sel);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v; else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, ""); else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
const mount = (...nodes) => { const app = $("#app"); app.replaceChildren(...nodes); };
const fmt = (d) => (d ? new Date(d).toLocaleString() : "");
const safeUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" || (x.protocol === "http:" && x.hostname === "localhost") ? x.href : ""; } catch { return ""; } };

async function api(method, path, body) {
  const res = await fetch(cfg.apiUrl + path, {
    method, headers: { Authorization: `Bearer ${state.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined, credentials: "omit", cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { signOut(); throw new Error("Session expired. Sign in again."); }
  if (!res.ok) throw new Error(data?.error?.code ? `${data.error.code}: ${data.error.message ?? ""}` : `HTTP ${res.status}`);
  return data;
}
async function gotrue(path, body) {
  const res = await fetch(`${cfg.supabaseUrl}/auth/v1/${path}`, { method: "POST", headers: { "Content-Type": "application/json", apikey: cfg.supabaseAnonKey }, body: JSON.stringify(body), credentials: "omit" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Sign-in failed");
  return data;
}

function signOut() { state.token = null; state.roles = []; $("#signout").hidden = true; $("#who").textContent = ""; renderLogin(); }
$("#signout").addEventListener("click", signOut);

// ------------------------------------------------------------------ login (email one-time code via Supabase Auth)
function renderLogin(stage = "email", email = "", error = "") {
  const msg = h("p", { class: "err", role: "alert" }, error);
  if (stage === "email") {
    const input = h("input", { type: "email", autocomplete: "username", required: true, "aria-label": "Staff email" });
    mount(h("div", { class: "card" }, h("h1", {}, "Sign in"), h("p", { class: "muted" }, "Staff accounts only. A one-time code is emailed to you."),
      h("form", { onsubmit: async (e) => { e.preventDefault(); try { await gotrue("otp", { email: input.value.trim(), create_user: false }); renderLogin("code", input.value.trim()); } catch (x) { renderLogin("email", "", x.message); } } },
        input, " ", h("button", { class: "primary" }, "Send code")), msg));
  } else {
    const input = h("input", { inputmode: "numeric", autocomplete: "one-time-code", required: true, "aria-label": "One-time code" });
    mount(h("div", { class: "card" }, h("h1", {}, "Enter your code"),
      h("form", { onsubmit: async (e) => { e.preventDefault(); try { const d = await gotrue("verify", { email, token: input.value.trim(), type: "email" }); await start(d.access_token, email); } catch (x) { renderLogin("code", email, x.message); } } },
        input, " ", h("button", { class: "primary" }, "Verify")), msg));
  }
}

async function start(token, email) {
  state.token = token; state.email = email;
  try { state.roles = (await api("GET", "/v1/staff/me")).roles; } catch { state.token = null; return renderLogin("email", "", "This account has no staff role."); }
  $("#who").textContent = `${email} · ${state.roles.join(", ")}`; $("#signout").hidden = false;
  const first = tabs().find((t) => t.allowed());
  navigate(first.id);
}

// ------------------------------------------------------------------ tabs (UI hides what a role cannot use; the SERVER enforces it)
const has = (...r) => r.some((x) => state.roles.includes(x));
const tabs = () => [
  { id: "cases", label: "Cases", allowed: () => has("administrator", "moderator"), render: renderCases },
  { id: "appeals", label: "Appeals", allowed: () => has("administrator", "moderator"), render: renderAppeals },
  { id: "photos", label: "Photos", allowed: () => has("administrator", "moderator"), render: renderPhotos },
  { id: "videos", label: "Videos", allowed: () => has("administrator", "moderator"), render: renderVideos },
  { id: "verification", label: "Verification", allowed: () => has("administrator", "moderator"), render: renderVerification },
  { id: "support", label: "Support", allowed: () => has("administrator", "support_agent"), render: renderSupport },
  { id: "metrics", label: "Metrics", allowed: () => has("administrator", "analyst"), render: renderMetrics },
  { id: "flags", label: "Feature flags", allowed: () => has("administrator", "analyst"), render: renderFlags },
  { id: "audit", label: "Audit log", allowed: () => has("administrator"), render: renderAudit },
];
function navigate(id) {
  state.tab = id; const t = tabs().find((x) => x.id === id);
  const nav = h("nav", { "aria-label": "Sections" }, tabs().filter((x) => x.allowed()).map((x) => h("button", { ...(x.id === id ? { "aria-current": "page" } : {}), onclick: () => navigate(x.id) }, x.label)));
  const body = h("section", {}); mount(nav, body);
  t.render(body).catch((e) => body.replaceChildren(h("p", { class: "err", role: "alert" }, e.message)));
}
const note = (text, cls = "muted") => h("p", { class: cls, role: "status" }, text);
const reasonBox = (label, min = 5) => h("textarea", { rows: 2, minlength: min, required: true, "aria-label": label, placeholder: label });

// ------------------------------------------------------------------ cases
async function renderCases(root) {
  const status = h("select", { "aria-label": "Status" }, ["open", "in_review", "escalated", "resolved", "appealed"].map((s) => h("option", { value: s }, s)));
  const list = h("div", {});
  const load = async () => {
    const { cases } = await api("GET", `/v1/staff/cases?status=${encodeURIComponent(status.value)}`);
    list.replaceChildren(...(cases.length ? cases.map((c) => h("div", { class: "card" },
      h("div", { class: "row" }, h("strong", {}, `P${c.priority} · ${c.source} · ${c.category ?? "no category"}`), h("span", { class: "muted" }, fmt(c.created_at)),
        h("button", { onclick: () => openCase(c.id) }, "Open")),
      c.details ? h("p", {}, c.details) : null, h("code", { class: "muted" }, c.subject_user_id))) : [note("Queue is empty.")]));
  };
  const openCase = async (id) => {
    const { case: c, priorDecisions } = await api("GET", `/v1/staff/cases/${encodeURIComponent(id)}`);
    const decision = h("select", { "aria-label": "Decision" }, ["no_action", "warning", "content_removed", "suspended", "banned"].filter((d) => d !== "banned" || has("administrator")).map((d) => h("option", { value: d }, d)));
    const reason = reasonBox("Written reason (required, at least 5 characters)");
    const out = h("p", { role: "status" });
    const evidence = Array.isArray(c.evidence) ? c.evidence : [];
    root.replaceChildren(h("button", { onclick: () => navigate("cases") }, "← Back"),
      h("div", { class: "card" }, h("h2", {}, `Case ${c.category ?? c.source}`), h("p", { class: "muted" }, `Subject: ${c.subject_user_id} · status ${c.status} · priority ${c.priority}`),
        c.details ? h("p", {}, c.details) : null,
        c.ai_signals && Object.keys(c.ai_signals).length ? h("p", { class: "muted" }, "Automated signals are assistive only: ", h("code", {}, JSON.stringify(c.ai_signals))) : null,
        priorDecisions.length ? h("p", { class: "muted" }, `Prior decisions on this user: ${priorDecisions.map((p) => p.decision).join(", ")}`) : null),
      h("div", { class: "card" }, h("h3", {}, `Frozen evidence (${evidence.length} messages)`), ...evidence.map((m) => h("div", { class: "msg" }, h("small", { class: "muted" }, `${m.sender_id ?? m.senderId ?? ""} · ${fmt(m.created_at ?? m.createdAt)}`), h("br"), m.body ?? "(deleted)"))),
      h("form", { class: "card", onsubmit: async (e) => { e.preventDefault(); try { await api("POST", `/v1/staff/cases/${encodeURIComponent(id)}/decision`, { decision: decision.value, reason: reason.value.trim() }); navigate("cases"); } catch (x) { out.className = "err"; out.textContent = x.message; } } },
        h("h3", {}, "Human decision"), h("p", { class: "muted" }, "Decisions are always made by a person and are recorded in the audit log."), decision, reason, h("button", { class: "primary" }, "Record decision"), out));
  };
  status.addEventListener("change", () => load().catch((e) => list.replaceChildren(note(e.message, "err"))));
  root.replaceChildren(h("div", { class: "row" }, h("h1", {}, "Cases"), status), list); await load();
}

// ------------------------------------------------------------------ appeals
async function renderAppeals(root) {
  const { appeals } = await api("GET", "/v1/staff/appeals");
  root.replaceChildren(h("h1", {}, "Appeals"), ...(appeals.length ? appeals.map((a) => {
    const outcome = h("select", { "aria-label": "Outcome" }, ["upheld", "overturned"].map((o) => h("option", { value: o }, o)));
    const n = reasonBox("Note for the record"); const out = h("p", { role: "status" });
    return h("form", { class: "card", onsubmit: async (e) => { e.preventDefault(); try { await api("POST", `/v1/staff/appeals/${encodeURIComponent(a.id)}/decision`, { outcome: outcome.value, note: n.value.trim() }); navigate("appeals"); } catch (x) { out.className = "err"; out.textContent = x.message; } } },
      h("strong", {}, `Appeal · ${fmt(a.created_at)}`), h("p", {}, a.statement), h("p", { class: "muted" }, "A different staff member than the original decider must review this; the server enforces it."),
      outcome, n, h("button", { class: "primary" }, "Decide"), out);
  }) : [note("No open appeals.")]));
}

// ------------------------------------------------------------------ photos & videos
async function renderPhotos(root) {
  const { photos } = await api("GET", "/v1/staff/photos/pending");
  const decide = async (id, decision, reason) => { await api("POST", `/v1/staff/photos/${encodeURIComponent(id)}/decision`, { decision, reason }); navigate("photos"); };
  root.replaceChildren(h("h1", {}, "Photos awaiting review"), h("div", { class: "grid" }, photos.length ? photos.map((p) => h("div", { class: "card" },
    h("img", { src: safeUrl(p.url), alt: "Profile photo awaiting review", referrerpolicy: "no-referrer" }),
    h("div", { class: "row" }, h("button", { class: "primary", onclick: () => decide(p.id, "approve") }, "Approve"),
      h("button", { class: "danger", onclick: () => { const r = prompt("Reason for rejection"); if (r) decide(p.id, "reject", r); } }, "Reject")))) : [note("Nothing to review.")]));
}
async function renderVideos(root) {
  const { videos } = await api("GET", "/v1/staff/videos/pending");
  root.replaceChildren(h("h1", {}, "Videos awaiting review"), ...(videos.length ? videos.map((v) => {
    const player = h("div", {});
    return h("div", { class: "card" }, h("div", { class: "row" }, h("strong", {}, v.caption || "(no caption)"), h("span", { class: "muted" }, `${Math.round((v.duration_ms || 0) / 1000)} s · ${fmt(v.created_at)}`)),
      player,
      h("div", { class: "row" },
        h("button", { onclick: async () => { const r = await api("GET", `/v1/staff/videos/${encodeURIComponent(v.id)}/review`); player.replaceChildren(h("video", { controls: true, preload: "metadata", poster: safeUrl(r.posterUrl), src: safeUrl(r.sources[0].url), playsinline: true })); } }, "Load video (viewing is audited)"),
        h("button", { class: "primary", onclick: async () => { await api("POST", `/v1/staff/videos/${encodeURIComponent(v.id)}/decision`, { decision: "approve" }); navigate("videos"); } }, "Approve"),
        h("button", { class: "danger", onclick: async () => { const r = prompt("Reason for rejection"); if (r) { await api("POST", `/v1/staff/videos/${encodeURIComponent(v.id)}/decision`, { decision: "reject", reason: r }); navigate("videos"); } } }, "Reject")));
  }) : [note("Nothing to review.")]));
}

// ------------------------------------------------------------------ verification review (outcome + risk only; no documents or biometrics are ever shown)
async function renderVerification(root) {
  const { pending } = await api("GET", "/v1/staff/verification/pending");
  root.replaceChildren(h("h1", {}, "Verification needing a human decision"), ...(pending.length ? pending.map((p) => {
    const decision = h("select", { "aria-label": "Decision" }, ["verified", "failed"].map((d) => h("option", { value: d }, d)));
    const n = reasonBox("Note for the record", 5); const out = h("p", { role: "status" });
    return h("form", { class: "card", onsubmit: async (e) => { e.preventDefault(); try { await api("POST", `/v1/staff/verification/${encodeURIComponent(p.user_id)}/decision`, { decision: decision.value, note: n.value.trim() }); navigate("verification"); } catch (x) { out.className = "err"; out.textContent = x.message; } } },
      h("code", {}, p.user_id), h("p", { class: "muted" }, `Risk: ${p.risk_level} · updated ${fmt(p.updated_at)}`), decision, n, h("button", { class: "primary" }, "Record"), out);
  }) : [note("Queue is empty.")]));
}

// ------------------------------------------------------------------ support (status + subscription only; never messages, evidence or identity data)
async function renderSupport(root) {
  const input = h("input", { "aria-label": "User ID", placeholder: "User ID (UUID)", pattern: "[0-9a-fA-F-]{36}", required: true }); const out = h("div", {});
  root.replaceChildren(h("h1", {}, "Account lookup"), h("form", { class: "row", onsubmit: async (e) => { e.preventDefault(); try {
      const d = await api("GET", `/v1/staff/support/users/${encodeURIComponent(input.value.trim())}`);
      out.replaceChildren(h("div", { class: "card" }, h("table", {}, ...[["Status", d.user.status], ["Reason", d.user.status_reason], ["Created", fmt(d.user.created_at)], ["Last active", fmt(d.user.last_active_at)], ["Language", d.user.preferred_language], ["Country", d.user.country_code],
        ["Deletion requested", fmt(d.user.deletion_requested_at)], ["Plan", d.entitlements.tier], ["Plan ends/renews", fmt(d.entitlements.renewsOrEndsAt)], ["Verification", d.verification.state]].map(([k, v]) => h("tr", {}, h("th", {}, k), h("td", {}, v ?? "")))))); } catch (x) { out.replaceChildren(note(x.message, "err")); } } },
    input, h("button", { class: "primary" }, "Look up")), note("Each lookup is written to the audit log."), out);
}

// ------------------------------------------------------------------ metrics, AI usage, flags
async function renderMetrics(root) {
  const [m, u] = await Promise.all([api("GET", "/v1/staff/metrics"), api("GET", "/v1/staff/ai/usage")]);
  const labels = { active_users: "Active users", signups_7d: "Signups (7 d)", matches_7d: "Matches (7 d)", open_cases: "Open cases", paying: "Paying subscribers" };
  root.replaceChildren(h("h1", {}, "Metrics"), h("div", { class: "grid" }, Object.entries(m).map(([k, v]) => h("div", { class: "card tile" }, h("b", {}, v), h("span", { class: "muted" }, labels[k] ?? k)))),
    h("h2", {}, "AI usage (30 days)"), h("div", { class: "card" }, h("table", {}, h("thead", {}, h("tr", {}, ["Day", "Provider", "Feature", "Calls", "Tokens in", "Tokens out", "Cost (USD)"].map((x) => h("th", {}, x)))),
      h("tbody", {}, u.usage.map((r) => h("tr", {}, h("td", {}, String(r.day).slice(0, 10)), h("td", {}, r.provider), h("td", {}, r.feature), h("td", {}, r.calls), h("td", {}, r.input_tokens), h("td", {}, r.output_tokens), h("td", {}, (Number(r.cost_micros) / 1e6).toFixed(4))))))),
    note("Aggregate figures only. Cost is the provider-reported estimate, not an invoice."));
}
async function renderFlags(root) {
  const { flags } = await api("GET", "/v1/staff/flags"); const canEdit = has("administrator");
  root.replaceChildren(h("h1", {}, "Feature flags"), ...flags.map((f) => {
    const on = h("input", { type: "checkbox", ...(f.enabled ? { checked: true } : {}), ...(canEdit ? {} : { disabled: true }), "aria-label": `${f.key} enabled` });
    const pct = h("input", { type: "number", min: 0, max: 100, value: f.rollout_pct, ...(canEdit ? {} : { disabled: true }), "aria-label": `${f.key} rollout percent`, class: "pct" }); const out = h("span", { role: "status" });
    return h("div", { class: "card row" }, h("strong", {}, f.key), h("span", { class: "muted" }, f.description ?? ""), on, pct,
      canEdit ? h("button", { onclick: async () => { try { await api("PUT", `/v1/staff/flags/${encodeURIComponent(f.key)}`, { enabled: on.checked, rolloutPct: Number(pct.value) }); out.className = "ok"; out.textContent = "Saved"; } catch (x) { out.className = "err"; out.textContent = x.message; } } }, "Save") : null, out);
  }));
}

// ------------------------------------------------------------------ audit log + hash-chain verification
async function renderAudit(root) {
  const type = h("input", { "aria-label": "Filter by target type", placeholder: "target type, e.g. user" }); const out = h("div", {}); const chain = h("span", { role: "status" });
  const load = async () => {
    const { entries } = await api("GET", `/v1/staff/audit?limit=100${type.value ? `&targetType=${encodeURIComponent(type.value.trim())}` : ""}`);
    const rows = entries.map((e) => h("tr", {},
      h("td", {}, fmt(e.created_at)), h("td", {}, h("code", {}, e.actor_id ?? "system")), h("td", {}, e.actor_role), h("td", {}, e.action),
      h("td", {}, `${e.target_type ?? ""} ${e.target_id ?? ""}`), h("td", {}, h("code", {}, JSON.stringify(e.metadata ?? {})))));
    const head = h("thead", {}, h("tr", {}, ["When", "Actor", "Role", "Action", "Target", "Metadata"].map((x) => h("th", {}, x))));
    out.replaceChildren(h("div", { class: "card" }, h("table", {}, head, h("tbody", {}, rows))));
  };
  root.replaceChildren(h("h1", {}, "Audit log"), h("div", { class: "row" }, type, h("button", { onclick: () => load().catch((e) => out.replaceChildren(note(e.message, "err"))) }, "Filter"),
    h("button", { onclick: async () => { const r = await api("GET", "/v1/staff/audit/verify"); chain.className = r.intact ? "ok" : "err"; chain.textContent = r.intact ? "Hash chain intact" : "HASH CHAIN BROKEN: escalate immediately"; } }, "Verify chain integrity"), chain), out);
  await load();
}

renderLogin();
