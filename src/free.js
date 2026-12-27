const mongoose = require("mongoose");
const app = require("./api");
const {
  createDispatchWorker,
  closeDispatchWorker,
} = require("./modules/dispatch/dispatch.worker");
const {
  startOutboxProcessor,
  stopOutboxProcessor,
  recoverReadyDispatchOrders,
} = require("./modules/dispatch/dispatch.service");
const { closeDispatchQueue } = require("./queues/dispatch.queue");
const {
  closeTrackingConnections,
} = require("./modules/tracking/tracking.service");

const HTTP_SHUTDOWN_TIMEOUT_MS = 10000;
let httpServer;
let mongoConnected = false;
let startupInProgress = false;
let shutdownPromise;
let signalHandlersInstalled = false;

function validateEnvironment(env = process.env) {
  const required = [
    "MONGODB_URI",
    "REDIS_URL",
    "JWT_SECRET",
    "PAYMENT_WEBHOOK_SECRET",
    "ENABLE_EVAL_ENDPOINT",
  ];
  const missing = required.filter(
    (name) => typeof env[name] !== "string" || env[name].length === 0,
  );
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }
  if (Buffer.byteLength(env.JWT_SECRET, "utf8") < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 bytes");
  }
  if (!["true", "false"].includes(env.ENABLE_EVAL_ENDPOINT)) {
    throw new Error("ENABLE_EVAL_ENDPOINT must be true or false");
  }

  let mongoUrl;
  let redisUrl;
  try {
    mongoUrl = new URL(env.MONGODB_URI);
    redisUrl = new URL(env.REDIS_URL);
  } catch {
    throw new Error("MONGODB_URI and REDIS_URL must be valid connection URLs");
  }
  if (!["mongodb:", "mongodb+srv:"].includes(mongoUrl.protocol)) {
    throw new Error("MONGODB_URI must use mongodb:// or mongodb+srv://");
  }
  if (
    !["redis:", "rediss:"].includes(redisUrl.protocol) ||
    !redisUrl.hostname
  ) {
    throw new Error("REDIS_URL must use redis:// or rediss://");
  }
  if (
    env.PORT !== undefined &&
    (!/^\d+$/.test(env.PORT) ||
      Number(env.PORT) < 1 ||
      Number(env.PORT) > 65535)
  ) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
}

function waitForListening(server) {
  if (server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
}

function closeHttpServer() {
  if (!httpServer) {
    return Promise.resolve();
  }

  const server = httpServer;
  httpServer = null;
  return new Promise((resolve, reject) => {
    const forceCloseTimer = setTimeout(
      () => server.closeAllConnections(),
      HTTP_SHUTDOWN_TIMEOUT_MS,
    );
    server.close((error) => {
      clearTimeout(forceCloseTimer);
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
    server.closeIdleConnections();
  });
}

async function runShutdown(signal) {
  console.log("Free demo shutdown started", { signal });
  const failures = [];
  const attempt = async (label, action) => {
    try {
      await action();
    } catch (error) {
      failures.push(error);
      console.error("Free demo shutdown step failed", {
        step: label,
        code: error.code || "FREE_SHUTDOWN_FAILED",
      });
    }
  };

  const httpClose = closeHttpServer();
  await attempt("outbox", stopOutboxProcessor);
  await attempt("http", () => httpClose);
  await attempt("dispatch-worker", closeDispatchWorker);
  await attempt("dispatch-queue", closeDispatchQueue);
  await attempt("tracking", closeTrackingConnections);
  await attempt("mongodb", async () => {
    if (mongoose.connection.readyState !== 0 || mongoConnected) {
      mongoConnected = false;
      await mongoose.disconnect();
    }
  });

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "One or more free demo shutdown steps failed",
    );
  }
  console.log("Free demo shutdown complete");
}

function shutdown(signal = "manual") {
  if (!shutdownPromise) {
    shutdownPromise = runShutdown(signal);
  }
  return shutdownPromise;
}

async function startFreeService(env = process.env) {
  if (startupInProgress || httpServer || shutdownPromise) {
    throw new Error(
      "Free demo service has already started or is shutting down",
    );
  }
  validateEnvironment(env);
  startupInProgress = true;

  try {
    await mongoose.connect(env.MONGODB_URI);
    mongoConnected = true;
    if (shutdownPromise) {
      throw new Error("Startup interrupted by shutdown");
    }

    const worker = await createDispatchWorker();
    if (typeof worker?.waitUntilReady !== "function") {
      throw new TypeError("Dispatch worker did not expose waitUntilReady()");
    }
    await worker.waitUntilReady();
    if (shutdownPromise) {
      throw new Error("Startup interrupted by shutdown");
    }

    await recoverReadyDispatchOrders();
    if (shutdownPromise) {
      throw new Error("Startup interrupted by shutdown");
    }

    startOutboxProcessor();
    if (shutdownPromise) {
      throw new Error("Startup interrupted by shutdown");
    }

    const port = Number(env.PORT || 3000);
    httpServer = app.listen(port, "0.0.0.0");
    await waitForListening(httpServer);
    console.log("Free demo API and background services started", {
      host: "0.0.0.0",
      port,
    });
    return { server: httpServer, worker };
  } catch (error) {
    try {
      await shutdown("startup-failure");
    } catch (shutdownError) {
      console.error("Free demo startup cleanup failed", {
        code: shutdownError.code || "FREE_STARTUP_CLEANUP_FAILED",
      });
    }
    throw error;
  } finally {
    startupInProgress = false;
  }
}

function installSignalHandlers() {
  if (signalHandlersInstalled) {
    return;
  }
  signalHandlersInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      shutdown(signal).catch((error) => {
        console.error("Free demo shutdown failed", {
          code: error.code || "FREE_SHUTDOWN_FAILED",
        });
        process.exitCode = 1;
      });
    });
  }
}

async function main() {
  installSignalHandlers();
  return startFreeService();
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Free demo startup failed", {
      code: error.code || "FREE_STARTUP_FAILED",
      message: error.message,
    });
    process.exitCode = 1;
  });
}

module.exports = {
  installSignalHandlers,
  main,
  shutdown,
  startFreeService,
  validateEnvironment,
};
