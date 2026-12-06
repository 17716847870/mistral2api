import cluster from "node:cluster";
import { createGatewayApp } from "./app.js";
import { runClusterPrimary, runClusterWorker } from "./cluster.js";
import { APP_NAME, APP_VERSION, loadConfig, loadDotEnv } from "./config.js";

loadDotEnv();
const config = loadConfig();

if (cluster.isWorker) {
  await runClusterWorker(config);
} else if (config.workers > 1) {
  const primary = await runClusterPrimary(config);
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down cluster gracefully...`);
    try {
      await primary.stop();
    } finally {
      process.exit(0);
    }
  }
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
} else {
  const app = createGatewayApp(config);
  const address = await app.start();
  const hostDisplay = address.address === "0.0.0.0" || address.address === "::" ? "localhost" : address.address;
  const baseUrl = `http://${hostDisplay}:${address.port}`;
  const poolSummary = app.pool.getPoolSummary();

  console.log(`\n${APP_NAME} v${APP_VERSION} listening on ${address.address}:${address.port}`);
  console.log(`  Cluster Mode  : 1 worker (single process)`);
  console.log(`  Web Dashboard : ${baseUrl}/`);
  console.log(`  OpenAI Base   : ${baseUrl}/v1`);
  console.log(`  Health Check  : ${baseUrl}/health`);
  console.log(`  SQLite DB     : ${config.dbPath}`);
  console.log(`  Account Pool  : ${poolSummary.counts.enabled} enabled / ${poolSummary.counts.total} total`);

  if (app.auth.generatedAdminToken) {
    console.log("");
    console.log("  ==================================================================");
    console.log("  FIRST BOOT — GENERATED ADMIN TOKEN (save this or set ADMIN_TOKEN):");
    console.log(`  ${app.auth.generatedAdminToken}`);
    console.log("  ==================================================================");
  }
  console.log("");

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down gracefully...`);
    try {
      await app.stop();
    } finally {
      process.exit(0);
    }
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
