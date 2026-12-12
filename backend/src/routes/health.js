import { Router } from "express";
import { config } from "../config.js";
import { ensureDb, mongoStartupHelp } from "../db.js";

export const healthRouter = Router();

// Liveness: process is running and can respond. No dependency checks.
healthRouter.get("/", (req, res) => {
  res.json({
    ok: true,
    service: "vertexa-cpmis-api",
    apiVersion: config.apiVersion,
    status: "alive",
    requestId: req.requestId,
  });
});

// Readiness: safe to accept traffic/work that depends on MongoDB.
healthRouter.get("/ready", async (req, res) => {
  try {
    const database = await ensureDb();
    await database.command({ ping: 1 });
    res.json({
      ok: true,
      service: "vertexa-cpmis-api",
      apiVersion: config.apiVersion,
      status: "ready",
      dependencies: { mongodb: "connected" },
      database: config.mongoDb,
      requestId: req.requestId,
    });
  } catch {
    res.status(503).json({
      ok: false,
      error: "mongodb_unavailable",
      service: "vertexa-cpmis-api",
      apiVersion: config.apiVersion,
      status: "not-ready",
      dependencies: { mongodb: "disconnected" },
      ...(config.isProduction ? {} : { help: mongoStartupHelp }),
      requestId: req.requestId,
    });
  }
});