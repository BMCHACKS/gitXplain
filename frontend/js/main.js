const menuButton = document.querySelector(".menu-button");
const menuPanel = document.querySelector(".menu-panel");
const closeMenuButton = document.querySelector(".menu-panel__close");
const repositoryForm = document.querySelector(".repository-form");
const repositoryInput = document.querySelector(".repository-form__input");
const formMessage = document.querySelector(".landing__message");
const landing = document.querySelector(".landing");
const siteHeader = document.querySelector(".site-header");
const dashboard = document.querySelector(".dashboard");
const detailView = document.querySelector(".detail-view");
const dashboardRepositoryName = document.querySelector("#dashboard-repository-name");
const chatRepositoryName = document.querySelector("#repository-name");
const chatForm = document.querySelector("#chat-form");
const chatInput = document.querySelector("#chat-input");
const chatMessages = document.querySelector("#chat-messages");
const timelineCard = document.querySelector(".visual-card--timeline");
const detailTimeline = document.querySelector("#detail-timeline");
const detailBack = document.querySelector("#detail-back");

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

function getRepositoryName(repositoryUrl) {
  const url = new URL(repositoryUrl);
  const parts = url.pathname.split("/").filter(Boolean);
  return parts.length >= 2
    ? `${parts[0]}/${parts[1].replace(/\.git$/, "")}`
    : repositoryUrl;
}

repositoryForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const repositoryUrl = repositoryInput.value.trim();

  if (!repositoryUrl) {
    formMessage.textContent = "Enter a GitHub repository URL to continue.";
    repositoryInput.focus();
    return;
  }

  try {
    const parsedUrl = new URL(repositoryUrl);
    const parts = parsedUrl.pathname.split("/").filter(Boolean);
    const isGitHubRepository =
      parsedUrl.hostname === "github.com" && parts.length >= 2;

    if (!isGitHubRepository) {
      formMessage.textContent = "Please enter a public GitHub repository URL.";
      return;
    }

    const repositoryName = getRepositoryName(repositoryUrl);
    landing.hidden = true;
    siteHeader.hidden = true;
    dashboard.hidden = false;
    detailView.hidden = true;
    dashboardRepositoryName.textContent = `github.com/${repositoryName}`;
    chatRepositoryName.textContent = `github.com/${repositoryName}`;
  } catch {
    formMessage.textContent = "Please enter a valid GitHub repository URL.";
  }
});

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const message = chatInput.value.trim();
  if (!message) return;

  const bubble = document.createElement("div");
  bubble.className = "chat__bubble chat__bubble--user";
  const paragraph = document.createElement("p");
  paragraph.textContent = message;
  bubble.append(paragraph);
  chatMessages.append(bubble);
  chatInput.value = "";
  chatMessages.scrollTop = chatMessages.scrollHeight;
});

function setZoom(target, action) {
  const current = Number(target.dataset.zoomLevel || 1);
  let next = current;
  if (action === "in") next = Math.min(current + 0.15, 1.75);
  if (action === "out") next = Math.max(current - 0.15, 0.65);
  if (action === "reset") next = 1;
  target.dataset.zoomLevel = String(next);
  target.style.transform = `scale(${next})`;
}

document.querySelectorAll("[data-zoom]").forEach((button) => {
  button.addEventListener("click", () => {
    const card = button.closest(".visual-card");
    const target = card.querySelector("svg");
    setZoom(target, button.dataset.zoom);
  });
});

timelineCard.addEventListener("dblclick", () => {
  dashboard.hidden = true;
  detailView.hidden = false;
  detailTimeline.dataset.zoomLevel = "1";
  detailTimeline.style.transform = "scale(1)";
});

document.querySelectorAll("[data-detail-zoom]").forEach((button) => {
  button.addEventListener("click", () => {
    const action = button.dataset.detailZoom;
    if (action === "expand") {
      detailTimeline.dataset.zoomLevel = "1";
      detailTimeline.style.transform = "scale(1)";
      return;
    }
    setZoom(detailTimeline, action);
  });
});

detailBack.addEventListener("click", () => {
  detailView.hidden = true;
  dashboard.hidden = false;
});
