import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "./src/db/database.js";
import { isLlmConfigured } from "./src/llm/client.js";
import { createRepositoryRouter } from "./src/routes/repos.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
try {
  process.loadEnvFile?.(path.join(projectRoot, ".env"));
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

const app = express();
const port = Number(process.env.PORT || 8000);
const dataDirectory = path.join(projectRoot, "data");
const database = createDatabase(path.join(dataDirectory, "gitxplain.sqlite"));

app.disable("x-powered-by");
app.use("/api", (_request, response, next) => {
  response.set("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "64kb" }));
app.get("/api/health", (_request, response) => {
  response.json({ status: "ok", llmConfigured: isLlmConfigured() });
});
app.use("/api/repos", createRepositoryRouter(path.join(dataDirectory, "repos"), database));
app.use(
  "/vendor/three",
  express.static(path.join(projectRoot, "node_modules/three"), {
    fallthrough: false,
    maxAge: "1d",
  }),
);
app.use(express.static(path.join(projectRoot, "frontend")));

app.use((error, _request, response, _next) => {
  if (error.type === "entity.parse.failed") {
    response.status(400).json({ error: "Request body must contain valid JSON." });
    return;
  }

  console.error("Request failed:", error.message);
  response.status(error.status || 500).json({
    error: error.publicMessage || "The server could not complete the request.",
  });
});

app.listen(port, "127.0.0.1", () => {
  console.log(`GitXplain is running at http://127.0.0.1:${port}`);
});
