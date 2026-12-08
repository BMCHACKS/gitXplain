import { assignLanes } from "./commit-layout.js";
import { CommitGraph3D } from "./commit-graph-3d.js";

const menuButton = document.querySelector(".menu-button");
const menuPanel = document.querySelector(".menu-panel");
const closeMenuButton = document.querySelector(".menu-panel__close");
const repositoryForm = document.querySelector(".repository-form");
const repositoryInput = document.querySelector(".repository-form__input");
const submitButton = document.querySelector(".repository-form__submit");
const formMessage = document.querySelector(".landing__message");
const progressPanel = document.querySelector("#repository-progress");
const progressMessage = document.querySelector("#progress-message");
const progressBar = document.querySelector("#progress-bar");
const landing = document.querySelector(".landing");
const siteHeader = document.querySelector(".site-header");
const dashboard = document.querySelector(".dashboard");
const chatRepositoryName = document.querySelector("#repository-name");
const chatMessages = document.querySelector("#chat-messages");
const chatForm = document.querySelector("#chat-form");
const chatInput = document.querySelector("#chat-input");
const chatSubmit = chatForm.querySelector("button[type='submit']");
const repositorySummary = document.querySelector("#repository-summary");
const syncStatus = document.querySelector("#sync-status");
const refreshButton = document.querySelector("#refresh-repository");
const branchFilter = document.querySelector("#branch-filter");
const commitSearch = document.querySelector("#commit-search");
const commitGraph = document.querySelector("#commit-graph");
const commitGraph3d = document.querySelector("#commit-graph-3d");
const historyView2d = document.querySelector("#history-view-2d");
const historyView3d = document.querySelector("#history-view-3d");
const historyStatus = document.querySelector("#history-status");
const dependencyGraph = document.querySelector("#dependency-graph");
const dependencyStatus = document.querySelector("#dependency-status");
const moduleFilter = document.querySelector("#module-filter");
const historyCard = document.querySelector(".visual-card--timeline");
const dependencyCard = document.querySelector(".visual-card--graph");
const zoomScales = [0.8, 0.9, 1, 1.1, 1.2];
const commitZoomScales = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5];
const graphState = {
  id: null,
  branch: "",
  defaultBranch: "",
  branches: [],
  query: "",
  commits: [],
  total: 0,
  request: null,
  loading: false,
  zoomIndex: 2,
  viewMode: "2d",
};
let cy = null;
let dependencyBaseZoom = 1;
let searchTimer = null;
let graphDrag = null;
let suppressGraphClick = false;
let graphWheelDelta = 0;
const graphPan = { x: 0, y: 0 };
const cursorCanvas = document.querySelector("#canvas");
const cursorContext = cursorCanvas.getContext("2d");
const cursorMedia = window.matchMedia(
  "(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
);
const cursorPoints = [];
const cursorColor = getComputedStyle(document.documentElement)
  .getPropertyValue("--color-orange")
  .trim();
let cursorPosition = null;
let cursorFrame = 0;
let currentRepository = null;
let lastSyncedAt = null;
let chatEnabled = false;
let chatPending = false;
let chatHistory = [];
let selectedCommitHash = null;
let selectedModuleId = null;
const commitExplorer3d = new CommitGraph3D(commitGraph3d, {
  onSelectCommit: (hash) => void showCommitDetails(hash, { focus3d: false }),
  onLoadMore: () => void loadGraphPage(false),
  onClearSelection: () => clearCommitSelection(),
});
commitExplorer3d.setActive(false);

async function checkChatAvailability() {
  try {
    const response = await fetch("/api/health");
    if (!response.ok) return false;
    const health = await response.json();
    chatEnabled = Boolean(health.llmConfigured);
    updateChatControls();
    return chatEnabled;
  } catch {
    chatEnabled = false;
    return false;
  }
}

const chatAvailabilityPromise = checkChatAvailability();

function updateChatControls() {
  const ready = chatEnabled && Boolean(currentRepository) && !chatPending;
  chatInput.disabled = !ready;
  chatSubmit.disabled = !ready;
  if (!chatEnabled) {
    chatInput.placeholder = "Chat is not available yet";
  } else if (!currentRepository) {
    chatInput.placeholder = "Load a repository to start chatting";
  } else {
    chatInput.placeholder = "Ask about commits, diffs, or modules…";
  }
}

function configureMarkdown() {
  if (window.DOMPurify && !window.DOMPurify.__gitxplainConfigured) {
    window.DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") {
        const href = node.getAttribute("href") || "";
        if (!/^https?:\/\//i.test(href) && !href.startsWith("#")) {
          node.removeAttribute("href");
        } else if (/^https?:\/\//i.test(href)) {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
      }
    });
    window.DOMPurify.__gitxplainConfigured = true;
  }
  if (window.marked && !window.marked.__gitxplainConfigured) {
    window.marked.setOptions({
      gfm: true,
      breaks: true,
    });
    window.marked.__gitxplainConfigured = true;
  }
}

function createCommitRefLink(ref) {
  if (!ref?.url || !ref?.shortHash || !/^https:\/\/github\.com\//i.test(ref.url)) {
    return null;
  }
  const link = document.createElement("a");
  link.className = "chat__ref chat__ref--commit";
  link.href = ref.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = ref.subject
    ? `Open commit ${ref.hash.slice(0, 12)} on GitHub: ${ref.subject}`
    : `Open commit ${ref.hash.slice(0, 12)} on GitHub`;
  link.textContent = ref.shortHash;
  return link;
}

function linkifyRepositoryReferences(container, references = {}) {
  const commitRefs = references?.commits;
  if (!commitRefs || typeof commitRefs !== "object" || Object.keys(commitRefs).length === 0) {
    return;
  }

  for (const code of [...container.querySelectorAll("code")]) {
    if (code.closest("pre") || code.closest("a")) continue;
    const key = code.textContent.trim().toLowerCase();
    const ref = commitRefs[key];
    const link = ref ? createCommitRefLink(ref) : null;
    if (link) code.replaceWith(link);
  }

  for (const anchor of [...container.querySelectorAll("a")]) {
    const key = anchor.textContent.trim().toLowerCase();
    const ref = commitRefs[key];
    if (!ref || !/^https:\/\/github\.com\//i.test(ref.url)) continue;
    anchor.href = ref.url;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.classList.add("chat__ref", "chat__ref--commit");
    anchor.textContent = ref.shortHash;
  }

  const textNodes = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    if (!current.parentElement?.closest("a, code, pre, button, script, style")) {
      textNodes.push(current);
    }
    current = walker.nextNode();
  }

  const hashPattern = /\b([a-f0-9]{7,40})\b/gi;
  for (const node of textNodes) {
    const text = node.nodeValue;
    if (!text) continue;
    hashPattern.lastIndex = 0;
    let lastIndex = 0;
    let changed = false;
    const fragment = document.createDocumentFragment();
    for (const match of text.matchAll(hashPattern)) {
      const token = match[1];
      const ref = commitRefs[token.toLowerCase()];
      const link = ref ? createCommitRefLink(ref) : null;
      if (!link) continue;
      changed = true;
      if (match.index > lastIndex) {
        fragment.append(text.slice(lastIndex, match.index));
      }
      fragment.append(link);
      lastIndex = match.index + token.length;
    }
    if (changed) {
      if (lastIndex < text.length) {
        fragment.append(text.slice(lastIndex));
      }
      node.replaceWith(fragment);
    }
  }
}

function renderMarkdownInto(container, markdownText, references = {}) {
  configureMarkdown();
  if (!window.marked || !window.DOMPurify) {
    container.textContent = markdownText;
    return;
  }

  const rawHtml = window.marked.parse(markdownText || "");
  const cleanHtml = window.DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ["target", "rel"],
  });
  container.innerHTML = cleanHtml;

  // Wrap tables for horizontal scrolling.
  for (const table of container.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "chat__table-wrap";
    table.parentNode.insertBefore(wrapper, table);
    wrapper.append(table);
  }

  // Highlight fenced code blocks and add copy buttons.
  for (const pre of container.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;

    const langClass = [...code.classList].find((cls) => cls.startsWith("language-"));
    const lang = langClass ? langClass.slice("language-".length) : "";
    if (window.hljs) {
      if (lang && window.hljs.getLanguage(lang)) {
        code.innerHTML = window.hljs.highlight(code.textContent, { language: lang }).value;
      } else {
        code.innerHTML = window.hljs.highlightAuto(code.textContent).value;
      }
      code.classList.add("hljs");
    }

    const wrapper = document.createElement("div");
    wrapper.className = "chat__code-block";
    const header = document.createElement("div");
    header.className = "chat__code-header";
    const langLabel = document.createElement("span");
    langLabel.textContent = lang || "code";
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "chat__code-copy";
    copyButton.textContent = "Copy";
    copyButton.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        copyButton.textContent = "Copied!";
        setTimeout(() => { copyButton.textContent = "Copy"; }, 1500);
      } catch {
        copyButton.textContent = "Failed";
        setTimeout(() => { copyButton.textContent = "Copy"; }, 1500);
      }
    });
    header.append(langLabel, copyButton);
    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.append(header, pre);
  }

  linkifyRepositoryReferences(container, references);
}

function appendChatBubble(role, text, { markdown = false, pending = false } = {}) {
  const bubble = document.createElement("div");
  bubble.className = `chat__bubble chat__bubble--${role}${pending ? " chat__bubble--pending" : ""}`;
  if (role === "ai") {
    const mark = document.createElement("img");
    mark.className = "brand__chat-mark";
    mark.src = "assets/chat_icon.png";
    mark.alt = "";
    mark.setAttribute("aria-hidden", "true");
    bubble.append(mark);
  }
  const body = document.createElement("div");
  body.className = "chat__content";
  if (markdown) {
    renderMarkdownInto(body, text);
  } else {
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    body.append(paragraph);
  }
  bubble.append(body);
  chatMessages.append(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return { bubble, body };
}

async function resetChat(repository) {
  chatHistory = [];
  chatPending = false;
  selectedCommitHash = null;
  selectedModuleId = null;
  commitExplorer3d.setSelected(null);
  await chatAvailabilityPromise;
  chatMessages.replaceChildren();
  const welcome = chatEnabled
    ? `Ready to explain ${repository.owner}/${repository.name}. Ask about commits, diffs, modules, or select a node to focus.`
    : "Repository chat will be available when an AI provider is configured.";
  appendChatBubble("ai", welcome);
  updateChatControls();
}

function resizeCursorCanvas() {
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  const width = window.innerWidth;
  const height = window.innerHeight;
  if (
    cursorCanvas.width === Math.round(width * pixelRatio)
    && cursorCanvas.height === Math.round(height * pixelRatio)
  ) return;
  cursorCanvas.width = Math.round(width * pixelRatio);
  cursorCanvas.height = Math.round(height * pixelRatio);
  cursorContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  if (cursorPosition && !cursorFrame) {
    cursorFrame = requestAnimationFrame(drawCursorTrail);
  }
}

function drawCursorTrail() {
  cursorFrame = 0;
  cursorContext.clearRect(0, 0, window.innerWidth, window.innerHeight);
  if (!cursorPosition) return;
  if (cursorPoints.length === 0) {
    for (let index = 0; index < 16; index += 1) {
      cursorPoints.push({ x: cursorPosition.x, y: cursorPosition.y });
    }
  }

  cursorPoints[0].x = cursorPosition.x;
  cursorPoints[0].y = cursorPosition.y;
  let hasTrail = false;
  for (let index = 1; index < cursorPoints.length; index += 1) {
    const point = cursorPoints[index];
    const previous = cursorPoints[index - 1];
    const deltaX = previous.x - point.x;
    const deltaY = previous.y - point.y;
    if (Math.hypot(deltaX, deltaY) > 0.4) {
      point.x += deltaX * 0.3;
      point.y += deltaY * 0.3;
      hasTrail = true;
    } else {
      point.x = previous.x;
      point.y = previous.y;
    }
  }

  cursorContext.lineCap = "round";
  cursorContext.strokeStyle = cursorColor;
  for (let index = 0; index < cursorPoints.length - 1; index += 1) {
    const point = cursorPoints[index];
    const nextPoint = cursorPoints[index + 1];
    const fade = 1 - index / cursorPoints.length;
    if (Math.hypot(point.x - nextPoint.x, point.y - nextPoint.y) < 0.15) continue;
    cursorContext.globalAlpha = fade;
    cursorContext.lineWidth = 1 + fade * 5;
    cursorContext.beginPath();
    cursorContext.moveTo(point.x, point.y);
    cursorContext.lineTo(nextPoint.x, nextPoint.y);
    cursorContext.stroke();
  }
  cursorContext.globalAlpha = 1;
  if (hasTrail) cursorFrame = requestAnimationFrame(drawCursorTrail);
}

document.addEventListener("pointermove", (event) => {
  if (!cursorMedia.matches || event.pointerType !== "mouse") return;
  cursorPosition = { x: event.clientX, y: event.clientY };
  if (!cursorFrame) cursorFrame = requestAnimationFrame(drawCursorTrail);
});

window.addEventListener("resize", resizeCursorCanvas);
resizeCursorCanvas();

document.addEventListener("pointerdown", () => {
  document.documentElement.classList.add("pointer-focus");
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Tab" || event.key.startsWith("Arrow") || event.key === "Enter" || event.key === " ") {
    document.documentElement.classList.remove("pointer-focus");
  }
});

function setMenuOpen(isOpen) {
  menuPanel.hidden = !isOpen;
  menuButton.setAttribute("aria-expanded", String(isOpen));
  menuButton.setAttribute("aria-label", isOpen ? "Close menu" : "Open menu");
  if (isOpen) closeMenuButton.focus();
  else menuButton.focus();
}

menuButton.addEventListener("click", () => setMenuOpen(menuPanel.hidden));
closeMenuButton.addEventListener("click", () => setMenuOpen(false));
menuPanel.addEventListener("click", (event) => {
  if (event.target === menuPanel) setMenuOpen(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !menuPanel.hidden) setMenuOpen(false);
});

function setProgress(message, percent) {
  progressMessage.textContent = message;
  progressBar.value = percent;
}

function showLoadError(message) {
  progressPanel.hidden = true;
  formMessage.textContent = message;
  submitButton.disabled = false;
  repositoryInput.disabled = false;
}

function closeDetails(panel) {
  panel.hidden = true;
  if (panel.id === "commit-details") clearCommitSelection({ closePanel: false });
  if (panel.id === "module-details") selectedModuleId = null;
}

function clearCommitSelection({ closePanel = true } = {}) {
  selectedCommitHash = null;
  commitExplorer3d.setSelected(null);
  applyCommitSelectionStyles();
  if (closePanel) {
    const panel = document.querySelector("#commit-details");
    if (panel) panel.hidden = true;
  }
}

function getRelatedCommitHashes(hash) {
  const related = new Set([hash]);
  const commit = graphState.commits.find((item) => item.hash === hash);
  if (!commit) return related;
  for (const parent of commit.parents) related.add(parent);
  for (const item of graphState.commits) {
    if (item.parents.includes(hash)) related.add(item.hash);
  }
  return related;
}

function applyCommitSelectionStyles() {
  const related = selectedCommitHash ? getRelatedCommitHashes(selectedCommitHash) : new Set();
  for (const node of commitGraph.querySelectorAll(".commit-node")) {
    const hash = node.dataset.hash;
    node.classList.toggle("is-selected", hash === selectedCommitHash);
    node.classList.toggle("is-related", related.has(hash) && hash !== selectedCommitHash);
  }
  for (const edge of commitGraph.querySelectorAll(".commit-edge")) {
    const from = edge.dataset.from;
    const to = edge.dataset.to;
    const active = Boolean(
      selectedCommitHash
      && (
        (from === selectedCommitHash && related.has(to))
        || (to === selectedCommitHash && related.has(from))
      ),
    );
    edge.classList.toggle("is-related", active);
  }
}

function focusCommitInActiveView(hash) {
  if (!hash) return;
  if (graphState.viewMode === "3d") {
    commitExplorer3d.setSelected(hash, { focus: true });
    return;
  }
  const node = commitGraph.querySelector(`[data-hash="${hash}"]`);
  if (!node) return;
  const graphBounds = commitGraph.getBoundingClientRect();
  const dotBounds = node.querySelector(".commit-node__dot")?.getBoundingClientRect();
  if (!dotBounds) return;
  graphPan.x += graphBounds.left + commitGraph.clientWidth / 2 - dotBounds.left - dotBounds.width / 2;
  graphPan.y += graphBounds.top + commitGraph.clientHeight / 2 - dotBounds.top - dotBounds.height / 2;
  applyGraphPan();
  node.focus({ preventScroll: true });
}

function setDetails(panel, heading, metadata, body) {
  panel.hidden = true;
  const content = panel.querySelector(".graph-details__content");
  content.replaceChildren();
  const title = document.createElement("h3");
  title.textContent = heading;
  content.append(title);
  for (const text of metadata) {
    const item = document.createElement("p");
    item.textContent = text;
    content.append(item);
  }
  if (body) {
    const message = document.createElement("pre");
    message.textContent = body;
    content.append(message);
  }
  panel.hidden = false;
  panel.classList.remove("graph-details--entering");
  void panel.offsetWidth;
  panel.classList.add("graph-details--entering");
}

function showRepository(repository, summary) {
  currentRepository = repository;
  lastSyncedAt = summary.lastSyncedAt || summary.indexedAt || null;
  graphState.id = repository.id;
  graphState.branch = "";
  graphState.defaultBranch = summary.defaultBranch;
  graphState.query = "";
  graphState.commits = [];
  graphState.total = 0;
  commitSearch.value = "";
  branchFilter.replaceChildren(new Option("All branches", ""));
  for (const branch of summary.branches) {
    branchFilter.add(new Option(branch.name, branch.name));
  }

  const repositoryPath = `${repository.owner}/${repository.name}`;
  chatRepositoryName.textContent = `github.com/${repositoryPath}`;
  void resetChat(repository);
  const defaultBranchData = summary.branches.find(
    (branch) => branch.name === summary.defaultBranch,
  );
  const commitCount = defaultBranchData?.commitCount ?? 0;
  const sizeInMb = (summary.repositoryBytes / (1024 * 1024)).toFixed(1);
  repositorySummary.textContent =
    `Default branch: ${summary.defaultBranch} · ${summary.branches.length} branches · ` +
    `${commitCount} commits on the default branch · ${sizeInMb} MB`;
  const syncedDate = lastSyncedAt
    ? new Date(lastSyncedAt).toLocaleString()
    : "unknown";
  syncStatus.textContent = `Last synced: ${syncedDate}${summary.syncWarning ? ` · ${summary.syncWarning}` : ""}`;
  refreshButton.disabled = false;

  formMessage.textContent = "";
  progressPanel.hidden = true;
  landing.hidden = true;
  siteHeader.hidden = true;
  dashboard.hidden = false;
  historyStatus.textContent = "Loading commit history…";
  dependencyStatus.textContent = "Loading module relationships…";
  void loadGraphPage(true);
  void loadModules();
}

async function requestRepositoryLoad(url, { onProgress, onComplete, onError }) {
  try {
    const response = await fetch("/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Repository could not be loaded.");

    const eventSource = new EventSource(`/api/repos/${encodeURIComponent(result.id)}/progress`);
    eventSource.addEventListener("progress", (progressEvent) => {
      onProgress?.(JSON.parse(progressEvent.data));
    });
    eventSource.addEventListener("complete", (completeEvent) => {
      eventSource.close();
      onComplete(JSON.parse(completeEvent.data));
    });
    eventSource.addEventListener("error", (errorEvent) => {
      eventSource.close();
      if (errorEvent.data) {
        onError(JSON.parse(errorEvent.data).message);
      } else {
        onError("Connection to the server was lost while loading the repository. Try again.");
      }
    });
  } catch (error) {
    onError(error.message || "Could not connect to GitXplain. Start it with npm start and try again.");
  }
}

function svgElement(name, attributes = {}) {
  const element = document.createElementNS("http://www.w3.org/2000/svg", name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  return element;
}

function syncCommitExplorer3d() {
  commitExplorer3d.setData({
    commits: graphState.commits,
    branches: graphState.branches,
    total: graphState.total,
    loading: graphState.loading,
    query: graphState.query,
  });
  if (selectedCommitHash) commitExplorer3d.setSelected(selectedCommitHash);
}

function setHistoryViewMode(mode) {
  graphState.viewMode = mode === "3d" ? "3d" : "2d";
  const is3d = graphState.viewMode === "3d";
  historyView2d.classList.toggle("is-active", !is3d);
  historyView3d.classList.toggle("is-active", is3d);
  historyView2d.setAttribute("aria-pressed", String(!is3d));
  historyView3d.setAttribute("aria-pressed", String(is3d));
  commitGraph.hidden = is3d;
  commitExplorer3d.setActive(is3d);
  if (is3d) {
    syncCommitExplorer3d();
    if (selectedCommitHash) {
      commitExplorer3d.setSelected(selectedCommitHash, { focus: true });
    }
  } else {
    renderCommitGraph();
    if (selectedCommitHash) focusCommitInActiveView(selectedCommitHash);
  }
}

function createMoreButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "graph-more";
  button.textContent = "Load older commits";
  button.hidden = graphState.commits.length >= graphState.total;
  button.disabled = graphState.loading;
  button.addEventListener("click", () => void loadGraphPage(false));
  return button;
}

function renderCommitGraph(centerBranch = false) {
  commitGraph.replaceChildren();
  if (graphState.commits.length === 0) {
    const message = document.createElement("p");
    message.className = "graph-empty";
    message.textContent = graphState.query
      ? "No commits match this search."
      : "This repository has no commits to display.";
    commitGraph.append(message);
    return;
  }

  const positions = assignLanes(graphState.commits);
  const branchHeads = new Map();
  for (const branch of graphState.branches) {
    if (!branchHeads.has(branch.headHash)) branchHeads.set(branch.headHash, []);
    branchHeads.get(branch.headHash).push(branch.name);
  }
  const colorForLane = (lane) => lane % 10;
  const maxLane = Math.max(...[...positions.values()].map(({ lane }) => lane));
  const rootStyle = getComputedStyle(document.documentElement);
  const metric = (name) => Number.parseFloat(rootStyle.getPropertyValue(name));
  const laneGap = metric("--commit-lane-gap");
  const graphColumnWidth = (maxLane + 1) * laneGap;
  const firstX = 24;
  const hashX = firstX + graphColumnWidth + 8;
  const subjectX = hashX + 56;
  const rowHeight = 30;
  const scale = commitZoomScales[graphState.zoomIndex];
  const firstY = Math.max(18, commitGraph.clientHeight / (2 * scale));
  const laneX = (lane) => firstX + lane * laneGap;
  const rowY = (row) => firstY + row * rowHeight;
  const visibleWidth = commitGraph.clientWidth / scale;
  const width = Math.max(720, visibleWidth, subjectX + 200);
  const height = firstY * 2 + (graphState.commits.length - 1) * rowHeight;
  const fontSize = Number.parseFloat(rootStyle.fontSize);
  const subjectLimit = Math.max(
    0,
    Math.floor((visibleWidth - subjectX - 16) / (fontSize * 0.5)),
  );
  const svg = svgElement("svg", {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
    viewBox: `0 0 ${width} ${height}`,
    role: "img",
    "aria-label": "Commit history and parent relationships",
  });

  for (const commit of graphState.commits) {
    const current = positions.get(commit.hash);
    for (const parentHash of commit.parents) {
      const parent = positions.get(parentHash);
      if (!parent) continue;
      const x1 = laneX(current.lane);
      const y1 = rowY(current.row);
      const x2 = laneX(parent.lane);
      const y2 = rowY(parent.row);
      const midpoint = (y1 + y2) / 2;
      const branchIndex = colorForLane(current.lane);
      const path = svgElement("path", {
        class: `commit-edge commit-edge--lane-${branchIndex}`,
        d: `M ${x1} ${y1} C ${x1} ${midpoint}, ${x2} ${midpoint}, ${x2} ${y2}`,
        "data-from": commit.hash,
        "data-to": parentHash,
      });
      svg.append(path);
    }
  }

  for (const commit of graphState.commits) {
    const { lane, row } = positions.get(commit.hash);
    const branchIndex = colorForLane(lane);
    const x = laneX(lane);
    const y = rowY(row);
    const node = svgElement("g", {
      class: `commit-node commit-node--lane-${branchIndex}`,
      tabindex: "0",
      role: "button",
      "aria-label": `${commit.hash.slice(0, 7)}: ${commit.subject || "Commit"} by ${commit.author || "Unknown author"}`,
      "data-hash": commit.hash,
    });
    const title = svgElement("title");
    title.textContent = `${commit.subject || "(no subject)"} · ${commit.hash.slice(0, 12)}`;
    node.append(title);
    node.append(svgElement("circle", {
      class: "commit-node__dot",
      cx: x,
      cy: y,
      r: 6,
    }));
    const hashLabel = svgElement("text", {
      class: "commit-node__hash",
      x: hashX,
      y: y + 4,
    });
    hashLabel.textContent = commit.hash.slice(0, 7);
    node.append(hashLabel);
    const subjectLabel = svgElement("text", {
      class: "commit-node__subject",
      x: subjectX,
      y: y + 4,
    });
    const subject = commit.subject || "(no subject)";
    subjectLabel.textContent = subject.length > subjectLimit
      ? `${subject.slice(0, Math.max(0, subjectLimit - 1))}…`.slice(0, subjectLimit)
      : subject;
    node.append(subjectLabel);
    const branchNames = branchHeads.get(commit.hash);
    if (branchNames?.length) {
      const branchLabel = svgElement("text", {
        class: "commit-node__branch",
        x,
        y: y - 12,
        "text-anchor": "middle",
      });
      const label = branchNames.join(", ");
      branchLabel.textContent = label.length > 16 ? `${label.slice(0, 13)}…` : label;
      node.append(branchLabel);
    }
    node.addEventListener("click", () => void showCommitDetails(commit.hash));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        void showCommitDetails(commit.hash);
      }
    });
    svg.append(node);
  }

  commitGraph.append(svg, createMoreButton());
  applyGraphPan();
  applyCommitSelectionStyles();
  if (centerBranch) centerCommitGraph();
  else if (selectedCommitHash) focusCommitInActiveView(selectedCommitHash);
}

function applyGraphPan() {
  const svg = commitGraph.querySelector("svg");
  if (svg) svg.style.transform = `translate3d(${graphPan.x}px, ${graphPan.y}px, 0)`;
}

function centerCommitGraph() {
  const branchName = graphState.branch || graphState.defaultBranch;
  const branch = graphState.branches.find((item) => item.name === branchName);
  const commit = graphState.commits.find((item) => item.hash === branch?.headHash)
    || graphState.commits.find((item) => item.branches.includes(branchName))
    || graphState.commits[0];
  if (!commit) return;
  const node = commitGraph.querySelector(`[data-hash="${commit.hash}"]`);
  if (!node) return;

  const graphBounds = commitGraph.getBoundingClientRect();
  const dotBounds = node.querySelector(".commit-node__dot").getBoundingClientRect();
  graphPan.x += graphBounds.left + commitGraph.clientWidth / 2 - dotBounds.left - dotBounds.width / 2;
  graphPan.y += graphBounds.top + commitGraph.clientHeight / 2 - dotBounds.top - dotBounds.height / 2;
  applyGraphPan();
}

commitGraph.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || event.target.closest(".graph-more")) return;
  graphDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    panX: graphPan.x,
    panY: graphPan.y,
    isDragging: false,
  };
});

document.addEventListener("pointermove", (event) => {
  if (!graphDrag || event.pointerId !== graphDrag.pointerId) return;
  const deltaX = event.clientX - graphDrag.startX;
  const deltaY = event.clientY - graphDrag.startY;
  if (!graphDrag.isDragging && Math.hypot(deltaX, deltaY) < 5) return;
  graphDrag.isDragging = true;
  commitGraph.classList.add("is-panning");
  graphPan.x = graphDrag.panX + deltaX;
  graphPan.y = graphDrag.panY + deltaY;
  applyGraphPan();
  event.preventDefault();
});

function finishGraphDrag(event) {
  if (!graphDrag || event.pointerId !== graphDrag.pointerId) return;
  if (graphDrag.isDragging) {
    suppressGraphClick = true;
    setTimeout(() => { suppressGraphClick = false; }, 0);
  }
  graphDrag = null;
  commitGraph.classList.remove("is-panning");
}

document.addEventListener("pointerup", finishGraphDrag);
document.addEventListener("pointercancel", finishGraphDrag);
commitGraph.addEventListener("click", (event) => {
  if (!suppressGraphClick) return;
  suppressGraphClick = false;
  event.preventDefault();
  event.stopImmediatePropagation();
}, true);

commitGraph.addEventListener("wheel", (event) => {
  event.preventDefault();
  const deltaScale = event.deltaMode === 1
    ? 40
    : event.deltaMode === 2
      ? commitGraph.clientHeight
      : 1;
  graphWheelDelta += event.deltaY * deltaScale;
  const steps = Math.trunc(graphWheelDelta / 100);
  if (!steps) return;
  graphWheelDelta -= steps * 100;
  setCardZoom(historyCard, graphState.zoomIndex - steps);
}, { passive: false });

async function loadGraphPage(reset) {
  if (!graphState.id || (!reset && graphState.loading)) return;
  if (reset) {
    graphState.request?.abort();
    graphState.loading = false;
    graphState.commits = [];
    graphState.total = 0;
  }
  const controller = new AbortController();
  graphState.request = controller;
  graphState.loading = true;
  historyStatus.textContent = "Loading commit history…";
  try {
    const params = new URLSearchParams({ limit: "250" });
    if (graphState.branch) params.set("branch", graphState.branch);
    if (graphState.query) params.set("q", graphState.query);
    const offset = reset ? 0 : graphState.commits.length;
    params.set("offset", String(offset));
    const response = await fetch(
      `/api/repos/${encodeURIComponent(graphState.id)}/graph?${params}`,
      { signal: controller.signal },
    );
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load commit history.");
    if (controller !== graphState.request) return;
    graphState.total = result.total;
    graphState.branches = result.branches;
    graphState.defaultBranch = result.defaultBranch;
    graphState.commits = reset
      ? result.commits
      : [...graphState.commits, ...result.commits];
    if (graphState.viewMode === "3d") {
      syncCommitExplorer3d();
    } else {
      renderCommitGraph(reset);
    }
    historyStatus.textContent =
      `Showing ${graphState.commits.length} of ${graphState.total} commits`;
  } catch (error) {
    if (error.name !== "AbortError") {
      historyStatus.textContent = `Commit history could not be loaded: ${error.message}`;
    }
  } finally {
    if (controller === graphState.request) graphState.loading = false;
    const moreButton = commitGraph.querySelector(".graph-more");
    if (moreButton) {
      moreButton.disabled = graphState.loading;
      moreButton.hidden = graphState.commits.length >= graphState.total;
    }
  }
}

async function showCommitDetails(hash, { focus3d = graphState.viewMode === "3d" } = {}) {
  const panel = document.querySelector("#commit-details");
  selectedCommitHash = hash;
  commitExplorer3d.setSelected(hash, { focus: focus3d });
  applyCommitSelectionStyles();
  if (graphState.viewMode === "2d") focusCommitInActiveView(hash);
  try {
    const response = await fetch(
      `/api/repos/${encodeURIComponent(graphState.id)}/commits/${encodeURIComponent(hash)}`,
    );
    const commit = await response.json();
    if (!response.ok) throw new Error(commit.error || "Could not load commit details.");
    const date = new Date(commit.committedAt * 1000).toLocaleString();
    const metadata = [
      commit.hash,
      `${commit.author || "Unknown author"} · ${date}`,
      `Branches: ${commit.branches.length ? commit.branches.join(", ") : "none"}`,
    ];
    setDetails(panel, commit.subject || "(no subject)", metadata, commit.message);
    const parentsRow = document.createElement("p");
    parentsRow.className = "graph-details__parents";
    parentsRow.append("Parents: ");
    if (!commit.parents.length) {
      parentsRow.append("none");
    } else {
      commit.parents.forEach((parent, index) => {
        if (index) parentsRow.append(", ");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "graph-details__parent-link";
        button.textContent = parent.slice(0, 12);
        button.title = `Select parent ${parent.slice(0, 12)}`;
        button.addEventListener("click", () => {
          void showCommitDetails(parent, { focus3d: true });
        });
        parentsRow.append(button);
      });
    }
    panel.querySelector(".graph-details__content")?.append(parentsRow);
  } catch (error) {
    setDetails(panel, "Commit details unavailable", [error.message], "");
  }
}

async function loadModules() {
  if (!window.cytoscape) {
    dependencyStatus.textContent = "The local dependency-graph library did not load.";
    return;
  }
  try {
    const response = await fetch(`/api/repos/${encodeURIComponent(graphState.id)}/modules`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not load module relationships.");
    dependencyGraph.replaceChildren();
    moduleFilter.replaceChildren(new Option("Select a module…", ""));
    if (cy) {
      cy.destroy();
      cy = null;
    }
    if (!result.modules.length) {
      moduleFilter.disabled = true;
      dependencyStatus.textContent = "No supported source modules were found on the default branch.";
      return;
    }

    moduleFilter.disabled = false;
    for (const module of result.modules) {
      moduleFilter.add(new Option(module.label, module.id));
    }
    dependencyStatus.textContent =
      `${result.modules.length} modules · ${result.edges.length} dependency relationships`;
    const elements = [
      ...result.modules.map((module) => ({
        data: {
          id: module.id,
          label: module.label,
          fileCount: module.fileCount,
          languages: module.languages.join(", "),
        },
      })),
      ...result.edges.map((edge, index) => ({
        data: {
          id: `dependency-${index}`,
          source: edge.source,
          target: edge.target,
          viaFileCount: edge.viaFileCount,
        },
      })),
    ];
    cy = window.cytoscape({
      container: dependencyGraph,
      elements,
      minZoom: 0.15,
      maxZoom: 3,
      style: [
        {
          selector: "node",
          style: {
            label: "data(label)",
            width: 140,
            height: 54,
            padding: "8px",
            "background-color": "#fff3ef",
            "border-color": "#fa4b2b",
            "border-width": 2,
            color: "#30251d",
            "font-size": 11,
            "text-wrap": "wrap",
            "text-max-width": 120,
            "text-valign": "center",
            "text-halign": "center",
          },
        },
        {
          selector: "edge",
          style: {
            width: 1.5,
            "line-color": "#e68b78",
            "target-arrow-color": "#e68b78",
            "target-arrow-shape": "triangle",
            "curve-style": "bezier",
            label: "data(viaFileCount)",
            "font-size": 9,
            color: "#6d625b",
            "text-background-color": "#ffffff",
            "text-background-opacity": 0.9,
            "text-background-padding": 2,
          },
        },
        {
          selector: "node:selected",
          style: {
            "background-color": "#fa4b2b",
            color: "#ffffff",
          },
        },
      ],
      layout: {
        name: result.modules.length > 100
          ? "grid"
          : result.edges.length === 0
            ? "circle"
            : "cose",
        animate: false,
        padding: 32,
        nodeRepulsion: 6000,
        idealEdgeLength: 100,
      },
    });
    cy.one("layoutstop", () => {
      cy.fit(undefined, 32);
      dependencyBaseZoom = cy.zoom();
    });
    cy.on("tap", "node", (event) => {
      const moduleId = event.target.id();
      moduleFilter.value = moduleId;
      void showModuleDetails(moduleId);
    });
  } catch (error) {
    dependencyStatus.textContent = `Module relationships could not be loaded: ${error.message}`;
  }
}

async function showModuleDetails(moduleId) {
  const panel = document.querySelector("#module-details");
  selectedModuleId = moduleId;
  try {
    const response = await fetch(
      `/api/repos/${encodeURIComponent(graphState.id)}/modules/${encodeURIComponent(moduleId)}`,
    );
    const module = await response.json();
    if (!response.ok) throw new Error(module.error || "Could not load module details.");
    const evidence = module.dependencies.map((edge) => {
      const direction = edge.source === module.id ? "depends on" : "is imported by";
      const related = edge.source === module.id ? edge.target : edge.source;
      return `${direction} ${related}: ${edge.viaFiles.join(", ")}`;
    });
    setDetails(
      panel,
      module.label,
      [
        `${module.fileCount} source files`,
        `Languages: ${module.languages.join(", ") || "unknown"}`,
        ...(evidence.length ? evidence : ["No cross-module import evidence found."]),
      ],
      "",
    );
  } catch (error) {
    setDetails(panel, "Module details unavailable", [error.message], "");
  }
}

moduleFilter.addEventListener("change", () => {
  if (!moduleFilter.value) return;
  cy?.getElementById(moduleFilter.value).select();
  void showModuleDetails(moduleFilter.value);
});

async function setCardFullscreen(card, isFullscreen) {
  try {
    if (isFullscreen) {
      await card.requestFullscreen();
      if (cy && card === dependencyCard) cy.resize();
      if (card === historyCard && graphState.viewMode === "3d") commitExplorer3d.resize();
    } else if (document.fullscreenElement === card) {
      await document.exitFullscreen();
    }
  } catch (error) {
    const status = card.querySelector(".visual-card__status");
    if (status) status.textContent = "Fullscreen is unavailable in this browser.";
    console.error("Could not change fullscreen mode:", error.message);
  }
}

function setCardZoom(card, nextIndex) {
  const zoomLevels = card === historyCard ? commitZoomScales : zoomScales;
  const index = Math.max(0, Math.min(zoomLevels.length - 1, nextIndex));
  card.dataset.zoomIndex = String(index);
  if (card === historyCard) {
    if (graphState.viewMode === "3d") {
      if (nextIndex > graphState.zoomIndex) commitExplorer3d.zoomIn();
      else if (nextIndex < graphState.zoomIndex) commitExplorer3d.zoomOut();
      graphState.zoomIndex = index;
      return;
    }
    graphState.zoomIndex = index;
    renderCommitGraph();
    return;
  }
  if (cy) {
    cy.zoom({
      level: dependencyBaseZoom * zoomLevels[index],
      renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 },
    });
  }
}

historyView2d.addEventListener("click", () => setHistoryViewMode("2d"));
historyView3d.addEventListener("click", () => setHistoryViewMode("3d"));

document.querySelectorAll(".graph-tools").forEach((toolbar) => {
  const card = toolbar.closest(".visual-card");
  toolbar.addEventListener("click", async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const currentIndex = card.dataset.zoomIndex === undefined
      ? 2
      : Number(card.dataset.zoomIndex);
    const action = button.dataset.graphAction;
    if (action === "zoom-in") {
      setCardZoom(card, currentIndex + 1);
    } else if (action === "zoom-out") {
      setCardZoom(card, currentIndex - 1);
    } else if (action === "reset") {
      if (card === historyCard && graphState.viewMode === "3d") {
        graphState.zoomIndex = 2;
        card.dataset.zoomIndex = "2";
        commitExplorer3d.resetView();
      } else {
        setCardZoom(card, 2);
        if (card === historyCard) centerCommitGraph();
      }
      if (card === dependencyCard && cy) cy.fit(undefined, 32);
      await setCardFullscreen(card, false);
    } else if (action === "fullscreen") {
      await setCardFullscreen(card, document.fullscreenElement !== card);
    }
  });
});

document.querySelectorAll(".graph-details__close").forEach((button) => {
  button.addEventListener("click", () => closeDetails(button.closest(".graph-details")));
});

branchFilter.addEventListener("change", () => {
  graphState.branch = branchFilter.value;
  void loadGraphPage(true);
});

commitSearch.addEventListener("input", () => {
  graphState.query = commitSearch.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void loadGraphPage(true), 250);
});

document.addEventListener("fullscreenchange", () => {
  document.querySelectorAll(".graph-tools [data-graph-action='fullscreen']").forEach((button) => {
    const card = button.closest(".visual-card");
    const isFullscreen = document.fullscreenElement === card;
    button.setAttribute("aria-label", isFullscreen ? "Exit fullscreen" : "Enter fullscreen");
    if (isFullscreen) {
      const status = card.querySelector(".visual-card__status");
      if (status) status.textContent = "";
      if (card === dependencyCard && cy) cy.resize();
      if (card === historyCard && graphState.viewMode === "3d") commitExplorer3d.resize();
    } else if (card === historyCard && graphState.viewMode === "3d") {
      commitExplorer3d.resize();
    }
  });
});

repositoryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = repositoryInput.value.trim();
  if (!url) {
    formMessage.textContent = "Enter a GitHub repository URL to continue.";
    repositoryInput.focus();
    return;
  }

  formMessage.textContent = "";
  progressPanel.hidden = false;
  setProgress("Starting repository check...", 0);
  submitButton.disabled = true;
  repositoryInput.disabled = true;

  await requestRepositoryLoad(url, {
    onProgress: (progress) => setProgress(progress.message, progress.percent || 0),
    onComplete: (complete) => showRepository(complete.repository, complete),
    onError: (message) => showLoadError(message),
  });
});

refreshButton.addEventListener("click", async () => {
  if (!currentRepository) return;
  refreshButton.disabled = true;
  syncStatus.textContent = "Checking for repository updates…";
  await requestRepositoryLoad(currentRepository.url, {
    onProgress: (progress) => {
      syncStatus.textContent = progress.message;
    },
    onComplete: (complete) => showRepository(complete.repository, complete),
    onError: (message) => {
      const syncedDate = lastSyncedAt ? new Date(lastSyncedAt).toLocaleString() : "unknown";
      syncStatus.textContent = `Refresh failed. Last synced: ${syncedDate} · ${message}`;
      refreshButton.disabled = false;
    },
  });
});

chatForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!currentRepository || !chatEnabled || chatPending) return;
  const message = chatInput.value.trim();
  if (!message) return;

  chatInput.value = "";
  appendChatBubble("user", message);
  const { bubble: replyBubble, body: replyBody } = appendChatBubble("ai", "Thinking…", { pending: true });
  chatPending = true;
  updateChatControls();

  try {
    const response = await fetch(`/api/repos/${encodeURIComponent(currentRepository.id)}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        history: chatHistory,
        selection: {
          ...(selectedCommitHash ? { commitHash: selectedCommitHash } : {}),
          ...(selectedModuleId ? { moduleId: selectedModuleId } : {}),
          ...(graphState.branch ? { branch: graphState.branch } : {}),
        },
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Could not get a response.");
    replyBubble.classList.remove("chat__bubble--pending");
    renderMarkdownInto(replyBody, result.reply, result.references);
    chatHistory.push(
      { role: "user", content: message },
      { role: "assistant", content: result.reply },
    );
  } catch (error) {
    replyBubble.classList.remove("chat__bubble--pending");
    const errParagraph = document.createElement("p");
    errParagraph.textContent = `Unable to answer right now: ${error.message}`;
    replyBody.replaceChildren(errParagraph);
  } finally {
    chatPending = false;
    updateChatControls();
    chatMessages.scrollTop = chatMessages.scrollHeight;
    chatInput.focus();
  }
});
