// Runs the Worker on your own machine with Node and SQLite, for trying it out.
// Not for production. Needs OWNER_PASSWORD and ENCRYPTION_KEY in the environment.
import { createServer } from "node:http";
import worker from "../src/index.js";
import { createD1 } from "../tests/d1.mjs";

const port = Number(process.env.PORT || 8787);
const env = { ...process.env, DB: createD1(process.env.DB_PATH || ":memory:") };

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks),
  });
  const response = await worker.fetch(request, env);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
