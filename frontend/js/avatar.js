const warmPalette = [
  ["#f5d6c6", "#603d2e"],
  ["#f4dfb8", "#5b4829"],
  ["#f1c8b8", "#633c32"],
  ["#f4e3c9", "#5d4a36"],
  ["#eecfc1", "#5b3e36"],
  ["#f3d9aa", "#594323"],
  ["#f2d2c8", "#613d37"],
  ["#ead8bd", "#514331"],
];

function initialsFor(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toLocaleUpperCase();
  return `${words[0][0]}${words[words.length - 1][0]}`.toLocaleUpperCase();
}

function paletteFor(value) {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return warmPalette[(hash >>> 0) % warmPalette.length];
}

async function avatarUrlFor(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) return null;

  const githubEmail = normalizedEmail.match(
    /^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$/,
  );
  if (githubEmail) {
    return `https://github.com/${encodeURIComponent(githubEmail[1])}.png?size=64`;
  }

  if (!globalThis.crypto?.subtle) return null;
  const bytes = new TextEncoder().encode(normalizedEmail);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `https://www.gravatar.com/avatar/${hash}?d=404`;
}

export function createAuthorAvatar({ name = "", email = "", className = "" } = {}) {
  const displayName = String(name || "Unknown author");
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const avatar = document.createElement("span");
  avatar.className = `author-avatar${className ? ` ${className}` : ""}`;
  avatar.setAttribute("role", "img");
  avatar.setAttribute("aria-label", `Avatar for ${displayName}`);

  const [background, foreground] = paletteFor(normalizedEmail || displayName.toLocaleLowerCase());
  avatar.style.backgroundColor = background;
  avatar.style.color = foreground;

  const initials = document.createElement("span");
  initials.className = "author-avatar__initials";
  initials.textContent = initialsFor(displayName);
  avatar.append(initials);

  const image = document.createElement("img");
  image.className = "author-avatar__image";
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.setAttribute("aria-hidden", "true");
  image.addEventListener("load", () => {
    avatar.classList.add("author-avatar--loaded");
  }, { once: true });
  image.addEventListener("error", () => image.remove(), { once: true });
  avatar.append(image);

  void avatarUrlFor(normalizedEmail)
    .then((url) => {
      if (url) image.src = url;
    })
    .catch((error) => {
      console.warn("Could not prepare an author avatar URL:", error.message);
    });

  return avatar;
}
