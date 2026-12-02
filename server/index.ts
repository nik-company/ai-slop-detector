import { config } from "dotenv";
import { createServer } from "node:http";
import { createApp, serveProduction } from "./app";

config({ path: [".env.local", ".env"] });

const port = Number(process.env.PORT || 5173);
const app = createApp();

const production = process.env.NODE_ENV === "production" || process.argv.includes("--production");
if (production) {
  serveProduction(app);
} else {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "spa",
  });
  app.use(vite.middlewares);
}

const server = createServer(app);
server.listen(port, "127.0.0.1", () => {
  console.log(`Фактчек запущен: http://127.0.0.1:${port}`);
});
