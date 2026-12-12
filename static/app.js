(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const state = { user: null, reports: [], requests: [], users: [], activeUsers: 0, csrf: "", outbox: [], activeView: "overview", toastTimer: null };
  const DB_NAME = "relay-coordination";
  const DB_VERSION = 1;
  const SNAPSHOT_KEY = "relay-offline-snapshot";
  const CATEGORY_LABELS = {
    fire: "Fire", flood: "Flood", earthquake: "Earthquake", storm: "Storm",
    medical: "Medical", infrastructure: "Infrastructure", other: "Other",
    food: "Food", water: "Water", shelter: "Shelter"
  };
  const CATEGORY_SYMBOLS = { fire: "♨", flood: "≈", earthquake: "⌁", storm: "☁", medical: "+", infrastructure: "⌂", other: "◎", food: "◉", water: "≈", shelter: "⌂" };

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "client_id" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error("Local storage is unavailable. Check your browser’s storage settings."));
    });
  }

  function registerBackgroundSync() {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.ready.then((registration) => {
      if ("sync" in registration) registration.sync.register("relay-outbox").catch(() => {});
    }).catch(() => {});
  }

  async function outboxAll() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("outbox", "readonly");
      const request = transaction.objectStore("outbox").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error("Could not read locally saved updates."));
      transaction.oncomplete = () => db.close();
    });
  }

  async function outboxPut(item) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("outbox", "readwrite");
      transaction.objectStore("outbox").put(item);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(new Error("Could not save this update on your device.")); };
    });
  }

  async function outboxDelete(clientId) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("outbox", "readwrite");
      transaction.objectStore("outbox").delete(clientId);
      transaction.oncomplete = () => { db.close(); resolve(); };
      transaction.onerror = () => { db.close(); reject(new Error("The update synced, but could not be removed from the local queue.")); };
    });
  }

  async function refreshOutbox() {
    try {
      state.outbox = await outboxAll();
    } catch (error) {
      state.outbox = [];
      if (state.user) showToast(error.message, true);
    }
    render();
  }

  function saveSnapshot() {
    if (!state.user) return;
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({
        user: state.user,
        reports: state.reports,
        requests: state.requests,
        users: state.users,
        activeUsers: state.activeUsers,
      }));
    } catch (_error) {}
  }

  function loadSnapshot() {
    try {
      const raw = localStorage.getItem(SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.user || !Array.isArray(parsed.reports) || !Array.isArray(parsed.requests)) return null;
      return parsed;
    } catch (_error) {
      return null;
    }
  }

  function clearSnapshot() {
    try { localStorage.removeItem(SNAPSHOT_KEY); } catch (_error) {}
  }

  async function refreshCsrf() {
    let response;
    try {
      response = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
    } catch (error) {
      error.networkError = true;
      throw error;
    }
    const body = await response.json();
    if (!response.ok || !body.csrf_token) throw new Error("Could not start a secure session. Please refresh the page.");
    state.csrf = body.csrf_token;
  }

  async function api(path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = new Headers(options.headers || {});
    if (options.body !== undefined) headers.set("Content-Type", "application/json");
    if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      if (!state.csrf) await refreshCsrf();
      headers.set("X-CSRF-Token", state.csrf);
    }
    let response;
    try {
      response = await fetch(path, { ...options, headers, credentials: "same-origin", cache: "no-store" });
    } catch (error) {
      error.networkError = true;
      throw error;
    }
    if (response.status === 403 && !options._csrfRetried && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      const previousCsrf = state.csrf;
      try { await refreshCsrf(); } catch (_error) {}
      if (state.csrf && state.csrf !== previousCsrf) {
        return api(path, { ...options, _csrfRetried: true });
      }
    }
    let body;
    try { body = await response.json(); } catch (_error) { body = {}; }
    if (!response.ok) {
      const error = new Error(body.error || `Request failed (${response.status}).`);
      error.status = response.status;
      throw error;
    }
    return body;
  }

  function showToast(message, isError = false) {
    const toast = $("#toast");
    toast.textContent = message;
    toast.classList.toggle("error", isError);
    toast.classList.add("visible");
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 3900);
  }

  function setInlineError(element, message) {
    element.textContent = message || "";
    element.hidden = !message;
  }

  function setAuthenticated(user) {
    state.user = user;
    $("#auth-screen").hidden = Boolean(user);
    $("#app-shell").hidden = !user;
    if (!user) {
      state.activeUsers = 0;
      $$(".admin-only").forEach((item) => { item.hidden = true; });
      document.body.classList.remove("is-admin");
      $("#sidebar").classList.remove("open");
      return;
    }
    $("#profile-name").textContent = user.name;
    $("#profile-role").textContent = user.role === "admin" ? "Network administrator" : "Community member";
    $("#profile-avatar").textContent = user.name.trim().charAt(0).toUpperCase() || "R";
    $$(".admin-only").forEach((item) => { item.hidden = user.role !== "admin"; });
    document.body.classList.toggle("is-admin", user.role === "admin");
  }

  async function loadData() {
    const body = await api("/api/bootstrap");
    state.user = body.user;
    state.reports = body.reports;
    state.requests = body.requests;
    state.users = body.users;
    state.activeUsers = body.active_users;
    saveSnapshot();
    await refreshOutbox();
    setAuthenticated(state.user);
    render();
    await syncOutbox();
  }

  function switchView(view) {
    if (view === "people" && state.user?.role !== "admin") return;
    state.activeView = view;
    $$(".view-panel").forEach((panel) => panel.classList.toggle("active", panel.id === `view-${view}`));
    $$(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.viewLink === view));
    const labels = { overview: "Overview", reports: "Incident reports", requests: "Assistance requests", people: "People" };
    $("#page-breadcrumb").textContent = labels[view] || "Overview";
    $("#sidebar").classList.remove("open");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function iconFor(category) {
    const icon = element("span", `category-icon ${category || "other"}`, CATEGORY_SYMBOLS[category] || "◎");
    icon.setAttribute("aria-hidden", "true");
    return icon;
  }

  function statusPill(status) {
    return element("span", `pill pill-${status}`, status.replaceAll("_", " "));
  }

  function timestampMs(value) {
    const ms = new Date(value).getTime();
    return Number.isNaN(ms) ? 0 : ms;
  }

  function formatDate(value, includeTime = true) {
    if (!value) return "Time unknown";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "Time unknown";
    const now = Date.now();
    const minutes = Math.max(0, Math.floor((now - date.getTime()) / 60000));
    if (minutes < 1) return "Just now";
    if (minutes < 60) return `${minutes}m ago`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
    if (minutes < 2880) return "Yesterday";
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...(includeTime ? { hour: "numeric", minute: "2-digit" } : {}) }).format(date);
  }

  function safeLocation(item) {
    return item.location_text || (item.latitude != null && item.longitude != null
      ? `${Number(item.latitude).toFixed(4)}, ${Number(item.longitude).toFixed(4)}`
      : "Location not provided");
  }

  function localPendingItems(kind) {
    return state.outbox.filter((item) => item.user_id === state.user.id && item.kind === kind);
  }

  function localReport(item) {
    return {
      ...item.payload,
      id: `local-${item.client_id}`,
      client_id: item.client_id,
      created_at: item.payload.client_created_at,
      status: "new",
      reporter: state.user.name,
      conflict_flag: false,
      pending: true,
    };
  }

  function allReports() {
    const pending = localPendingItems("report").map(localReport);
    const clients = new Set(pending.map((item) => item.client_id));
    return [...pending, ...state.reports.filter((item) => !clients.has(item.client_id))];
  }

  function allRequests() {
    const pending = localPendingItems("request").map((item) => ({
      ...item.payload, id: `local-${item.client_id}`, client_id: item.client_id,
      created_at: item.payload.client_created_at, status: "submitted", requester: state.user.name, pending: true,
    }));
    const clients = new Set(pending.map((item) => item.client_id));
    return [...pending, ...state.requests.filter((item) => !clients.has(item.client_id))];
  }

  function render() {
    if (!state.user) return;
    const reports = allReports();
    const requests = allRequests();
    $("#report-nav-count").textContent = String(reports.filter((item) => item.status !== "resolved").length);
    renderStats(reports, requests);
    renderChart(reports);
    renderPriority(reports);
    renderRecent(reports);
    renderReports(reports);
    renderRequests(requests);
    if (state.user.role === "admin") renderPeople();
    renderSyncBanner();
  }

  function renderStats(reports, requests) {
    const today = new Date();
    $("#stat-open-reports").textContent = String(reports.filter((item) => item.status !== "resolved").length);
    $("#stat-open-requests").textContent = String(requests.filter((item) => ["submitted", "accepted"].includes(item.status)).length);
    $("#stat-today").textContent = String(reports.filter((item) => {
      const date = new Date(item.created_at);
      return !Number.isNaN(date.getTime()) && date.toLocaleDateString() === today.toLocaleDateString();
    }).length);
    $("#stat-responders").textContent = String(state.activeUsers);
    $("#today-label").textContent = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" }).format(today);
  }

  function renderChart(reports) {
    const chart = $("#category-chart");
    const legend = $("#chart-legend");
    chart.replaceChildren();
    legend.replaceChildren();
    const categories = ["fire", "flood", "earthquake", "storm", "medical", "infrastructure", "other"];
    const counts = categories.map((category) => reports.filter((report) => report.category === category).length);
    const max = Math.max(1, ...counts);
    const svgNS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", "0 0 560 150");
    svg.setAttribute("preserveAspectRatio", "none");
    const plotLeft = 104;
    const barMax = 415;
    const rowHeight = 19;
    categories.forEach((category, index) => {
      const y = 12 + index * rowHeight;
      const label = document.createElementNS(svgNS, "text");
      label.setAttribute("x", "0");
      label.setAttribute("y", String(y + 9));
      label.setAttribute("fill", "#839198");
      label.setAttribute("font-size", "9");
      label.setAttribute("font-family", "Segoe UI, sans-serif");
      label.textContent = CATEGORY_LABELS[category];
      svg.appendChild(label);
      const background = document.createElementNS(svgNS, "rect");
      background.setAttribute("x", String(plotLeft));
      background.setAttribute("y", String(y));
      background.setAttribute("width", String(barMax));
      background.setAttribute("height", "10");
      background.setAttribute("rx", "3");
      background.setAttribute("fill", "#f0f3f2");
      svg.appendChild(background);
      if (counts[index] > 0) {
        const bar = document.createElementNS(svgNS, "rect");
        bar.setAttribute("x", String(plotLeft));
        bar.setAttribute("y", String(y));
        bar.setAttribute("width", String(Math.max(5, barMax * counts[index] / max)));
        bar.setAttribute("height", "10");
        bar.setAttribute("rx", "3");
        bar.setAttribute("class", `chart-bar chart-bar-${index}`);
        svg.appendChild(bar);
      }
      const value = document.createElementNS(svgNS, "text");
      value.setAttribute("x", String(plotLeft + barMax + 8));
      value.setAttribute("y", String(y + 9));
      value.setAttribute("fill", "#829097");
      value.setAttribute("font-size", "9");
      value.setAttribute("font-family", "Segoe UI, sans-serif");
      value.textContent = String(counts[index]);
      svg.appendChild(value);
      const item = element("span", "legend-item");
      const swatch = element("i", `legend-swatch chart-swatch-${index}`);
      item.append(swatch, document.createTextNode(CATEGORY_LABELS[category]));
      legend.appendChild(item);
    });
    chart.appendChild(svg);
  }

  function renderPriority(reports) {
    const container = $("#priority-list");
    container.replaceChildren();
    const priority = [...reports].filter((item) => item.status !== "resolved")
      .sort((a, b) => ["critical", "high", "moderate", "low"].indexOf(a.severity) - ["critical", "high", "moderate", "low"].indexOf(b.severity)
        || timestampMs(b.created_at) - timestampMs(a.created_at)).slice(0, 3);
    if (!priority.length) return container.appendChild(emptyState("No open incidents", "New community reports will appear here."));
    priority.forEach((report) => {
      const row = element("div", "priority-item");
      const marker = element("i", `priority-marker ${report.severity}`);
      const copy = element("div", "priority-copy");
      copy.append(element("strong", "", report.description), element("small", "", `${CATEGORY_LABELS[report.category] || "Incident"} · ${safeLocation(report)}`));
      row.append(marker, copy, element("span", "priority-time", report.pending ? "On device" : formatDate(report.created_at)));
      container.appendChild(row);
    });
  }

  function appendReportRow(tbody, report) {
    const row = document.createElement("tr");
    const incident = document.createElement("td");
    incident.append(element("span", "table-title", CATEGORY_LABELS[report.category] || "Incident"));
    const subtitle = element("span", "table-subtitle", report.description);
    incident.appendChild(subtitle);
    const severity = document.createElement("td");
    severity.appendChild(statusPill(report.severity));
    if (report.conflict_flag) severity.appendChild(element("span", "conflict-tag", "CONFLICT"));
    if (report.pending) severity.appendChild(element("span", "offline-tag", "OFFLINE"));
    row.append(incident, severity, element("td", "", safeLocation(report)), element("td", "", report.pending ? "On this device" : formatDate(report.created_at)));
    const status = document.createElement("td");
    status.appendChild(statusPill(report.pending ? "pending" : report.status));
    row.appendChild(status);
    tbody.appendChild(row);
  }

  function renderRecent(reports) {
    const tbody = $("#recent-reports");
    tbody.replaceChildren();
    [...reports].sort((a, b) => timestampMs(b.created_at) - timestampMs(a.created_at)).slice(0, 5).forEach((item) => appendReportRow(tbody, item));
    if (!reports.length) {
      const row = document.createElement("tr");
      const cell = element("td", "empty-state", "No reports yet.");
      cell.colSpan = 5;
      row.appendChild(cell);
      tbody.appendChild(row);
    }
  }

  function renderReports(reports) {
    const search = $("#report-search").value.trim().toLowerCase();
    const category = $("#report-category-filter").value;
    const severity = $("#report-severity-filter").value;
    const status = $("#report-status-filter").value;
    const filtered = reports.filter((item) => (!category || item.category === category)
      && (!severity || item.severity === severity)
      && (!status || (item.pending ? status === "new" : item.status === status))
      && (!search || `${item.category} ${item.severity} ${item.description} ${safeLocation(item)} ${item.reporter}`.toLowerCase().includes(search)))
      .sort((a, b) => timestampMs(b.created_at) - timestampMs(a.created_at));
    $("#report-result-count").textContent = `${filtered.length} ${filtered.length === 1 ? "report" : "reports"}`;
    const list = $("#reports-list");
    list.replaceChildren();
    if (!filtered.length) return list.appendChild(emptyState("No matching reports", "Try changing the filters or submit a new incident report."));
    filtered.forEach((report) => {
      const row = element("article", "report-row");
      const categoryBlock = element("div", "report-category");
      const primary = element("div", "report-primary");
      const title = element("strong", "", CATEGORY_LABELS[report.category] || "Incident");
      if (report.conflict_flag) title.appendChild(element("span", "conflict-tag", "CONFLICT"));
      if (report.pending) title.appendChild(element("span", "offline-tag", "OFFLINE"));
      primary.append(title, element("small", "", `Reported by ${report.reporter || "community member"}`));
      categoryBlock.append(iconFor(report.category), primary);
      row.appendChild(categoryBlock);
      row.appendChild(element("p", "report-desc", report.description));
      const place = element("span", "report-meta report-place", safeLocation(report));
      const date = element("span", "report-meta report-date", report.pending ? "Saved on this device" : formatDate(report.created_at));
      const severity = document.createElement("div");
      severity.className = "report-severity";
      severity.appendChild(statusPill(report.severity));
      row.append(place, date, severity);
      const statusWrap = element("div", "report-status");
      if (state.user.role === "admin" && !report.pending) {
        const select = document.createElement("select");
        select.className = "admin-status-select";
        select.setAttribute("aria-label", `Update ${CATEGORY_LABELS[report.category]} report status`);
        [["new", "New"], ["acknowledged", "Acknowledged"], ["resolved", "Resolved"]].forEach(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          option.selected = report.status === value;
          select.appendChild(option);
        });
        select.addEventListener("change", () => updateReportStatus(report.id, select.value));
        statusWrap.appendChild(select);
      } else {
        statusWrap.appendChild(statusPill(report.pending ? "pending" : report.status));
      }
      row.appendChild(statusWrap);
      list.appendChild(row);
    });
  }

  function renderRequests(requests) {
    const categorySummary = $("#request-category-summary");
    categorySummary.replaceChildren();
    ["food", "water", "shelter", "medical"].forEach((category) => {
      const count = requests.filter((item) => item.category === category && !["fulfilled", "cancelled"].includes(item.status)).length;
      const card = element("div", "request-category-card");
      const copy = element("div");
      copy.append(element("strong", "", CATEGORY_LABELS[category]), element("small", "", `${count} open ${count === 1 ? "request" : "requests"}`));
      card.append(iconFor(category), copy);
      categorySummary.appendChild(card);
    });
    const search = $("#request-search").value.trim().toLowerCase();
    const category = $("#request-category-filter").value;
    const status = $("#request-status-filter").value;
    const filtered = requests.filter((item) => (!category || item.category === category)
      && (!status || item.status === status)
      && (!search || `${item.category} ${item.quantity} ${item.description} ${safeLocation(item)} ${item.requester}`.toLowerCase().includes(search)))
      .sort((a, b) => timestampMs(b.created_at) - timestampMs(a.created_at));
    const list = $("#requests-list");
    list.replaceChildren();
    if (!filtered.length) return list.appendChild(emptyState("No matching requests", "Assistance needs shared by your community will appear here."));
    filtered.forEach((item) => {
      const card = element("article", "assistance-card");
      const top = element("div", "assistance-card-top");
      const title = element("div", "assistance-title");
      const titleCopy = element("div");
      titleCopy.append(element("h3", "", CATEGORY_LABELS[item.category] || "Assistance"), element("small", "", `Requested by ${item.requester || "community member"}`));
      title.append(iconFor(item.category), titleCopy);
      top.append(title, statusPill(item.pending ? "pending" : item.status));
      const quantity = element("div", "assistance-quantity", item.quantity);
      const description = element("p", "", item.description);
      const footer = element("div", "assistance-footer");
      footer.append(element("span", "", safeLocation(item)), element("span", "", item.pending ? "Saved on this device" : formatDate(item.created_at)));
      card.append(top, quantity, description, footer);
      if (state.user.role === "admin" && !item.pending) {
        const select = document.createElement("select");
        select.className = "admin-status-select";
        select.setAttribute("aria-label", "Update assistance request status");
        [["submitted", "Submitted"], ["accepted", "Accepted"], ["fulfilled", "Fulfilled"], ["cancelled", "Cancelled"]].forEach(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          option.selected = item.status === value;
          select.appendChild(option);
        });
        select.addEventListener("change", () => updateRequestStatus(item.id, select.value));
        card.appendChild(select);
      }
      list.appendChild(card);
    });
  }

  function renderPeople() {
    const tbody = $("#people-list");
    tbody.replaceChildren();
    $("#people-count").textContent = `${state.users.length} members`;
    state.users.forEach((user) => {
      const row = document.createElement("tr");
      row.appendChild(element("td", "table-title", user.name));
      row.appendChild(element("td", "", user.email));
      const roleCell = document.createElement("td");
      if (user.id === state.user.id) {
        roleCell.appendChild(statusPill(user.role));
      } else {
        const select = document.createElement("select");
        select.className = "role-select";
        select.setAttribute("aria-label", `Role for ${user.name}`);
        [["user", "Member"], ["admin", "Admin"]].forEach(([value, label]) => {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = label;
          option.selected = user.role === value;
          select.appendChild(option);
        });
        select.addEventListener("change", () => updateUser(user, { role: select.value, is_active: Boolean(user.is_active) }));
        roleCell.appendChild(select);
      }
      const accessCell = document.createElement("td");
      if (user.id === state.user.id) {
        accessCell.appendChild(element("span", "pill pill-fulfilled", "Your account"));
      } else {
        const toggle = element("button", `access-toggle ${user.is_active ? "deactivate" : "activate"}`, user.is_active ? "Deactivate" : "Reactivate");
        toggle.type = "button";
        toggle.addEventListener("click", () => updateUser(user, { role: user.role, is_active: !Boolean(user.is_active) }));
        accessCell.appendChild(toggle);
      }
      row.append(roleCell, element("td", "", formatDate(user.created_at, false)), accessCell);
      tbody.appendChild(row);
    });
  }

  function renderSyncBanner() {
    const pending = localPendingItems("report").length + localPendingItems("request").length;
    const banner = $("#sync-banner");
    banner.hidden = pending === 0;
    if (pending) {
      $("#sync-message").textContent = `${pending} update${pending === 1 ? "" : "s"} waiting to sync`;
      $("#sync-detail").textContent = navigator.onLine
        ? "Your updates are saved on this device and will sync now."
        : "Your updates are safe on this device and will sync when you reconnect.";
    }
  }

  function emptyState(title, message) {
    const box = element("div", "empty-state");
    box.append(element("strong", "", title), element("span", "", message));
    return box;
  }

  async function reloadData() {
    const body = await api("/api/bootstrap");
    state.user = body.user;
    state.reports = body.reports;
    state.requests = body.requests;
    state.users = body.users;
    state.activeUsers = body.active_users;
    saveSnapshot();
    await refreshOutbox();
    render();
  }

  async function syncOutbox() {
    if (!state.user || !navigator.onLine || state.syncing) return;
    const pending = (await outboxAll()).filter((item) => item.user_id === state.user.id);
    if (!pending.length) { state.outbox = await outboxAll(); render(); return; }
    state.syncing = true;
    $("#network-label").textContent = "Syncing updates";
    try {
      for (const item of pending) {
        try {
          const endpoint = item.kind === "report" ? "/api/reports" : "/api/requests";
          await api(endpoint, { method: "POST", body: JSON.stringify(item.payload) });
          await outboxDelete(item.client_id);
        } catch (error) {
          if (error.networkError || error.status >= 500 || error.status === 408 || error.status === 429) break;
          if (error.status === 401 || error.status === 403) {
            showToast(error.message, true);
            break;
          }
          await outboxDelete(item.client_id);
          showToast(`Could not sync an offline ${item.kind}: ${error.message}`, true);
        }
      }
      await reloadData();
    } catch (error) {
      showToast(error.message, true);
    } finally {
      state.syncing = false;
      updateNetworkStatus();
      render();
    }
  }

  async function submitUpdate(kind, payload) {
    const clientId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    payload.client_id = clientId;
    payload.client_created_at = new Date().toISOString();
    if (!navigator.onLine) {
      await outboxPut({ client_id: clientId, user_id: state.user.id, kind, payload, queued_at: new Date().toISOString() });
      registerBackgroundSync();
      await refreshOutbox();
      showToast(kind === "report" ? "Report saved on this device. It will sync when you reconnect." : "Request saved on this device. It will sync when you reconnect.");
      return { queued: true };
    }
    try {
      await api(kind === "report" ? "/api/reports" : "/api/requests", { method: "POST", body: JSON.stringify(payload) });
      await reloadData();
      showToast(kind === "report" ? "Incident report submitted to your response network." : "Assistance request shared with your response network.");
      return { queued: false };
    } catch (error) {
      if (error.networkError) {
        await outboxPut({ client_id: clientId, user_id: state.user.id, kind, payload, queued_at: new Date().toISOString() });
        registerBackgroundSync();
        await refreshOutbox();
        showToast("Connection lost. Your update is saved and will sync automatically.");
        return { queued: true };
      }
      throw error;
    }
  }

  async function updateReportStatus(id, status) {
    try {
      await api(`/api/reports/${id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      await reloadData();
      showToast("Incident status updated.");
    } catch (error) { showToast(error.message, true); await reloadData().catch(() => {}); }
  }

  async function updateRequestStatus(id, status) {
    try {
      await api(`/api/requests/${id}`, { method: "PATCH", body: JSON.stringify({ status }) });
      await reloadData();
      showToast("Assistance request status updated.");
    } catch (error) { showToast(error.message, true); await reloadData().catch(() => {}); }
  }

  async function updateUser(user, patch) {
    try {
      await api(`/api/admin/users/${user.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      await reloadData();
      showToast("Member access updated.");
    } catch (error) { showToast(error.message, true); await reloadData().catch(() => {}); }
  }

  function openModal(kind) {
    const isReport = kind === "report";
    $("#report-form").hidden = !isReport;
    $("#request-form").hidden = isReport;
    $("#modal-eyebrow").textContent = isReport ? "COMMUNITY UPDATE" : "ESSENTIALS & SUPPORT";
    $("#modal-title").textContent = isReport ? "Report an incident" : "Request assistance";
    $("#modal-description").textContent = isReport
      ? "Share what’s happening so responders can coordinate. Your report is saved on this device if you’re offline."
      : "Tell your network what is needed and where. Requests created offline sync when you reconnect.";
    setInlineError($("#modal-error"), "");
    $("#modal-backdrop").hidden = false;
    document.body.classList.add("modal-open");
    const form = isReport ? $("#report-form") : $("#request-form");
    form.reset();
    form.elements.latitude.value = "";
    form.elements.longitude.value = "";
    $("#location-status").textContent = "Location is optional. You can enter a landmark instead.";
    $("#request-location-status").textContent = "Location is optional. You can enter a landmark instead.";
    (form.querySelector("select") || form.querySelector("textarea")).focus();
  }

  function closeModal() {
    $("#modal-backdrop").hidden = true;
    document.body.classList.remove("modal-open");
  }

  function useLocation(form, statusElement) {
    if (!navigator.geolocation) {
      statusElement.textContent = "This browser does not support location. Enter a landmark instead.";
      return;
    }
    statusElement.textContent = "Getting your location…";
    navigator.geolocation.getCurrentPosition((position) => {
      form.elements.latitude.value = position.coords.latitude;
      form.elements.longitude.value = position.coords.longitude;
      statusElement.textContent = `Location attached (±${Math.round(position.coords.accuracy)}m accuracy).`;
    }, (error) => {
      const messages = {
        1: "Location permission was denied. Enter a landmark instead.",
        2: "Your location is unavailable right now. Enter a landmark instead.",
        3: "Location request timed out. Try again or enter a landmark."
      };
      statusElement.textContent = messages[error.code] || "Could not get your location. Enter a landmark instead.";
    }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  }

  async function onReportSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = $("#report-submit");
    submit.disabled = true;
    submit.textContent = "Submitting…";
    setInlineError($("#modal-error"), "");
    const data = new FormData(form);
    const payload = {
      category: data.get("category"), severity: data.get("severity"), description: data.get("description").trim(),
      location_text: data.get("location_text").trim(),
      latitude: data.get("latitude") || null, longitude: data.get("longitude") || null,
    };
    try {
      await submitUpdate("report", payload);
      closeModal();
      switchView("reports");
    } catch (error) {
      setInlineError($("#modal-error"), error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = "Submit report →";
    }
  }

  async function onRequestSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = $("#request-submit");
    submit.disabled = true;
    submit.textContent = "Sending…";
    setInlineError($("#modal-error"), "");
    const data = new FormData(form);
    const payload = {
      category: data.get("category"), quantity: data.get("quantity").trim(), description: data.get("description").trim(),
      location_text: data.get("location_text").trim(),
      latitude: data.get("latitude") || null, longitude: data.get("longitude") || null,
    };
    try {
      await submitUpdate("request", payload);
      closeModal();
      switchView("requests");
    } catch (error) {
      setInlineError($("#modal-error"), error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = "Send request →";
    }
  }

  async function handleAuth(event, action) {
    event.preventDefault();
    const form = event.currentTarget;
    const errorBox = $("#auth-error");
    setInlineError(errorBox, "");
    const submit = form.querySelector('button[type="submit"]');
    const original = submit.textContent;
    submit.disabled = true;
    submit.textContent = "Please wait…";
    try {
      const data = new FormData(form);
      const payload = Object.fromEntries(data.entries());
      const result = await api(`/api/auth/${action}`, { method: "POST", body: JSON.stringify(payload) });
      state.user = result.user;
      await refreshCsrf();
      await loadData();
      switchView("overview");
    } catch (error) {
      setInlineError(errorBox, error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = original;
    }
  }

  async function signOut() {
    try { await api("/api/auth/logout", { method: "POST", body: "{}" }); } catch (error) {
      if (!error.networkError) showToast(error.message, true);
    }
    clearSnapshot();
    state.csrf = "";
    state.reports = [];
    state.requests = [];
    state.users = [];
    $("#login-form").reset();
    $("#register-form").reset();
    setAuthenticated(null);
    await refreshCsrf().catch(() => {});
  }

  function updateNetworkStatus() {
    const online = navigator.onLine;
    const status = $(".network-status");
    status.classList.toggle("offline", !online);
    $("#network-label").textContent = online ? (state.syncing ? "Syncing updates" : "Network connected") : "Working offline";
    const chip = $(".user-chip");
    chip.replaceChildren(element("i"), document.createTextNode(online ? " Network active" : " Offline mode"));
    chip.classList.toggle("offline-state", !online);
    if (state.user) renderSyncBanner();
  }

  function showAuthTab(tab) {
    const loginActive = tab === "login";
    $("#login-form").hidden = !loginActive;
    $("#register-form").hidden = loginActive;
    $("#login-tab").classList.toggle("active", loginActive);
    $("#register-tab").classList.toggle("active", !loginActive);
    $("#login-tab").setAttribute("aria-selected", String(loginActive));
    $("#register-tab").setAttribute("aria-selected", String(!loginActive));
    $("#auth-heading").textContent = loginActive ? "Welcome back" : "Create your account";
    setInlineError($("#auth-error"), "");
  }

  function wireEvents() {
    $("#login-tab").addEventListener("click", () => showAuthTab("login"));
    $("#register-tab").addEventListener("click", () => showAuthTab("register"));
    $("#login-form").addEventListener("submit", (event) => handleAuth(event, "login"));
    $("#register-form").addEventListener("submit", (event) => handleAuth(event, "register"));
    $("#signout-button").addEventListener("click", signOut);
    $("#report-form").addEventListener("submit", onReportSubmit);
    $("#request-form").addEventListener("submit", onRequestSubmit);
    $("#locate-button").addEventListener("click", () => useLocation($("#report-form"), $("#location-status")));
    $("#request-locate-button").addEventListener("click", () => useLocation($("#request-form"), $("#request-location-status")));
    $("#modal-close").addEventListener("click", closeModal);
    $$("[data-close-modal]").forEach((button) => button.addEventListener("click", closeModal));
    $("#modal-backdrop").addEventListener("click", (event) => { if (event.target === $("#modal-backdrop")) closeModal(); });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!$("#modal-backdrop").hidden) closeModal();
      if ($("#sidebar").classList.contains("open")) $("#sidebar").classList.remove("open");
    });
    document.addEventListener("click", (event) => {
      const sidebar = $("#sidebar");
      if (sidebar.classList.contains("open") && !sidebar.contains(event.target) && !$("#mobile-menu").contains(event.target)) {
        sidebar.classList.remove("open");
      }
    });
    $$("[data-view-link]").forEach((button) => button.addEventListener("click", (event) => {
      event.preventDefault();
      switchView(button.dataset.viewLink);
    }));
    $$("[data-action='new-report']").forEach((button) => button.addEventListener("click", () => openModal("report")));
    $$("[data-action='new-request']").forEach((button) => button.addEventListener("click", () => openModal("request")));
    ["#report-search", "#report-category-filter", "#report-severity-filter", "#report-status-filter"].forEach((selector) => {
      $(selector).addEventListener("input", () => renderReports(allReports()));
      $(selector).addEventListener("change", () => renderReports(allReports()));
    });
    ["#request-search", "#request-category-filter", "#request-status-filter"].forEach((selector) => {
      $(selector).addEventListener("input", () => renderRequests(allRequests()));
      $(selector).addEventListener("change", () => renderRequests(allRequests()));
    });
    $("#mobile-menu").addEventListener("click", () => $("#sidebar").classList.toggle("open"));
    $("#sync-now").addEventListener("click", syncOutbox);
    window.addEventListener("online", () => { updateNetworkStatus(); syncOutbox(); });
    window.addEventListener("offline", updateNetworkStatus);
  }

  async function start() {
    wireEvents();
    updateNetworkStatus();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").then(() => registerBackgroundSync()).catch(() => {});
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data?.type === "OUTBOX_SYNCED" && state.user) reloadData().catch(() => {});
      });
    }
    try {
      await refreshCsrf();
      const result = await api("/api/auth/me");
      if (result.user) {
        state.user = result.user;
        await loadData();
      } else {
        clearSnapshot();
        setAuthenticated(null);
      }
    } catch (error) {
      const snapshot = (error.networkError || !navigator.onLine) ? loadSnapshot() : null;
      if (snapshot) {
        state.user = snapshot.user;
        state.reports = snapshot.reports;
        state.requests = snapshot.requests;
        state.users = snapshot.users || [];
        state.activeUsers = snapshot.activeUsers || 0;
        await refreshOutbox();
        setAuthenticated(state.user);
        render();
        showToast("Working offline. Showing cached updates.");
      } else {
        setAuthenticated(null);
        setInlineError($("#auth-error"), error.message);
      }
    }
    if (navigator.onLine && state.user) syncOutbox();
  }

  start();
})();
