const express = require("express");
const { randomUUID } = require("crypto");
const fs = require("fs");
const path = require("path");
const {
  REPORTS_DIR,
  generateReport,
  listReports,
  openReport,
  planReportOutput,
} = require("./reportService");

const app = express();
const PORT = Number(process.env.PORT || 3001);
const DIST_DIR = path.join(__dirname, "..", "dist");
const reportJobs = new Map();

app.use(express.json({ limit: "1mb" }));

function trimJobHistory(history) {
  if (history.length <= 18) {
    return history;
  }

  return history.slice(history.length - 18);
}

function createJob() {
  const now = new Date().toISOString();
  const job = {
    id: randomUUID(),
    status: "queued",
    progress: 0,
    step: "Queued up",
    detail: "Waiting for the report engine to start.",
    history: [
      {
        timestamp: now,
        step: "Queued up",
        detail: "Waiting for the report engine to start.",
        progress: 0,
      },
    ],
    createdAt: now,
    updatedAt: now,
    result: null,
    error: null,
  };

  reportJobs.set(job.id, job);
  return job;
}

function updateJob(job, update) {
  const timestamp = new Date().toISOString();

  if (update.status) {
    job.status = update.status;
  }

  if (typeof update.progress === "number") {
    job.progress = Math.max(0, Math.min(100, Math.round(update.progress)));
  }

  if (update.step) {
    job.step = update.step;
  }

  if (update.detail) {
    job.detail = update.detail;
  }

  if (update.result !== undefined) {
    job.result = update.result;
  }

  if (update.error !== undefined) {
    job.error = update.error;
  }

  job.updatedAt = timestamp;

  const previousEntry = job.history[job.history.length - 1];
  const shouldAppend =
    !previousEntry ||
    previousEntry.step !== job.step ||
    previousEntry.detail !== job.detail ||
    previousEntry.progress !== job.progress;

  if (shouldAppend) {
    job.history = trimJobHistory([
      ...job.history,
      {
        timestamp,
        step: job.step,
        detail: job.detail,
        progress: job.progress,
      },
    ]);
  }
}

function serializeJob(job) {
  return {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    step: job.step,
    detail: job.detail,
    history: job.history,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    result: job.result,
    error: job.error,
  };
}

function pruneOldJobs() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;

  for (const [jobId, job] of reportJobs.entries()) {
    if (new Date(job.updatedAt).getTime() < cutoff) {
      reportJobs.delete(jobId);
    }
  }
}

app.get("/api/reports", async (_request, response) => {
  try {
    const reports = await listReports();
    response.json({
      reportsDir: REPORTS_DIR,
      reports,
    });
  } catch (error) {
    response.status(500).json({
      error: error.message || "Unable to load report history.",
    });
  }
});

app.post("/api/generate-report", async (request, response) => {
  let outputPlan;

  try {
    outputPlan = await planReportOutput(request.body || {});
  } catch (error) {
    response.status(400).json({
      error: error.message || "Unable to validate the requested report.",
    });
    return;
  }

  if (outputPlan.hasConflict) {
    response.status(409).json({
      error: `A report named ${outputPlan.baseFileName} already exists.`,
      conflict: {
        baseFileName: outputPlan.baseFileName,
        renameFileName: outputPlan.renameFileName,
        options: ["Replace", "Rename", "Cancel"],
      },
    });
    return;
  }

  pruneOldJobs();
  const job = createJob();

  response.status(202).json(serializeJob(job));

  updateJob(job, {
    status: "running",
    progress: 2,
    step: "Checking inputs",
    detail: "Making sure the dates, login, and grade filter are ready.",
  });

  generateReport(request.body, {
    onProgress(update) {
      updateJob(job, {
        status: "running",
        ...update,
      });
    },
  })
    .then((result) => {
      updateJob(job, {
        status: "completed",
        progress: 100,
        step: "Report complete",
        detail: `Saved ${result.fileName} with ${result.rowCount} rows.`,
        result,
        error: null,
      });
    })
    .catch((error) => {
      updateJob(job, {
        status: "failed",
        step: "Report failed",
        detail: error.message || "Report generation failed.",
        error: error.message || "Report generation failed.",
      });
    });
});

app.get("/api/generate-report/:jobId", (request, response) => {
  const job = reportJobs.get(request.params.jobId);

  if (!job) {
    response.status(404).json({
      error: "That report job no longer exists.",
    });
    return;
  }

  response.json(serializeJob(job));
});

app.post("/api/reports/open", async (request, response) => {
  const { fileName } = request.body || {};

  if (!fileName) {
    response.status(400).json({
      error: "A report file name is required.",
    });
    return;
  }

  try {
    await openReport(fileName);
    response.json({ ok: true });
  } catch (error) {
    response.status(400).json({
      error: error.message || "Unable to open the selected report.",
    });
  }
});

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));

  app.get(/^(?!\/api).*/, (_request, response) => {
    response.sendFile(path.join(DIST_DIR, "index.html"));
  });
}

app.listen(PORT, () => {
  console.log(`RCA House Points backend listening on http://localhost:${PORT}`);
});
