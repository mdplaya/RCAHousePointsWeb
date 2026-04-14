import { useEffect, useMemo, useState } from "react";

const GRADE_OPTIONS = [
  "All Grades",
  "Kindergarten",
  "1st grade",
  "2nd grade",
  "3rd grade",
  "4th grade",
  "5th grade",
];

const INITIAL_FORM = {
  username: "",
  password: "",
  startDate: "",
  endDate: "",
  gradeFilter: "All Grades",
};

const LOADER_CREW = [
  {
    name: "Tap",
    role: "button pusher",
  },
  {
    name: "Sort",
    role: "row wrangler",
  },
  {
    name: "XLSX",
    role: "sheet polisher",
  },
];

function formatTimestamp(value) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatStatusTime(value) {
  return new Intl.DateTimeFormat(undefined, {
    timeStyle: "short",
  }).format(new Date(value));
}

function formatFileSize(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getMissingFields(form) {
  const missing = [];

  if (!form.username.trim()) {
    missing.push({
      key: "username",
      label: "Username",
    });
  }

  if (!form.password.trim()) {
    missing.push({
      key: "password",
      label: "Password",
    });
  }

  if (!form.startDate) {
    missing.push({
      key: "startDate",
      label: "Start date",
    });
  }

  if (!form.endDate) {
    missing.push({
      key: "endDate",
      label: "End date",
    });
  }

  if (!form.gradeFilter) {
    missing.push({
      key: "gradeFilter",
      label: "Grade filter",
    });
  }

  return missing;
}

function getSillyStatusLine(step) {
  const value = (step || "").toLowerCase();

  if (value.includes("validating")) {
    return "The clipboard chickens are counting boxes before takeoff.";
  }

  if (value.includes("logging")) {
    return "The keyboard squirrels are tapping politely at the Staff door.";
  }

  if (value.includes("points")) {
    return "Tiny calculators are doing jazz hands over the points table.";
  }

  if (value.includes("infractions")) {
    return "The demerit possums are rummaging through the infraction drawer.";
  }

  if (value.includes("combining")) {
    return "A spreadsheet octopus is matching rows with dramatic confidence.";
  }

  if (value.includes("writing") || value.includes("complete")) {
    return "The Excel accordion is wheezing the final tune into place.";
  }

  return "The report hamsters are sprinting in extremely small business shoes.";
}

function createLocalPendingJob() {
  const timestamp = new Date().toISOString();

  return {
    jobId: "",
    status: "queued",
    progress: 1,
    step: "Packing the request",
    detail: "Bundling your inputs and waking up the report goblins.",
    history: [
      {
        timestamp,
        step: "Packing the request",
        detail: "Bundling your inputs and waking up the report goblins.",
        progress: 1,
      },
    ],
    result: null,
    error: null,
  };
}

export default function App() {
  const [form, setForm] = useState(INITIAL_FORM);
  const [reports, setReports] = useState([]);
  const [reportsDir, setReportsDir] = useState("");
  const [loadingReports, setLoadingReports] = useState(true);
  const [job, setJob] = useState(null);
  const [fileConflict, setFileConflict] = useState(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState(null);

  async function loadReports() {
    setLoadingReports(true);

    try {
      const response = await fetch("/api/reports");
      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error || "Unable to load reports.");
      }

      setReports(payload.reports);
      setReportsDir(payload.reportsDir);
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoadingReports(false);
    }
  }

  useEffect(() => {
    loadReports();
  }, []);

  const missingFields = useMemo(() => getMissingFields(form), [form]);
  const missingFieldKeys = useMemo(
    () => new Set(missingFields.map((field) => field.key)),
    [missingFields],
  );
  const formIsComplete = missingFields.length === 0;
  const isGenerating =
    job?.status === "queued" || job?.status === "running";
  const activeJobId = isGenerating && job?.jobId ? job.jobId : "";
  const recentHistory = useMemo(() => {
    if (!job?.history?.length) {
      return [];
    }

    return [...job.history].slice(-6).reverse();
  }, [job]);
  const sillyStatusLine = useMemo(
    () => getSillyStatusLine(job?.step),
    [job?.step],
  );

  useEffect(() => {
    if (!activeJobId) {
      return undefined;
    }

    let cancelled = false;
    let timeoutId;

    async function pollJob() {
      try {
        const response = await fetch(`/api/generate-report/${activeJobId}`);
        const payload = await response.json();

        if (cancelled) {
          return;
        }

        if (!response.ok) {
          throw new Error(payload.error || "Unable to read report status.");
        }

        setJob(payload);

        if (payload.status === "completed") {
          setFileConflict(null);
          setSuccess(payload.result);
          await loadReports();
          return;
        }

        if (payload.status === "failed") {
          setError(payload.error || payload.detail || "Report generation failed.");
          return;
        }

        timeoutId = window.setTimeout(pollJob, 1100);
      } catch (pollError) {
        if (cancelled) {
          return;
        }

        setError(pollError.message);
        setJob((current) =>
          current
            ? {
                ...current,
                status: "failed",
                detail: pollError.message,
                error: pollError.message,
              }
            : current,
        );
      }
    }

    timeoutId = window.setTimeout(pollJob, 800);

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [activeJobId]);

  function updateField(field, value) {
    setFileConflict(null);
    setForm((current) => ({
      ...current,
      [field]: value,
    }));
  }

  async function startGeneration(conflictResolution) {
    setError("");
    setSuccess(null);
    setFileConflict(null);

    if (!formIsComplete) {
      setError("Fill in every required field before generating the report.");
      return;
    }

    if (form.startDate > form.endDate) {
      setError("Start date must be before or equal to end date.");
      return;
    }

    setJob(createLocalPendingJob());

    try {
      const response = await fetch("/api/generate-report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ...form,
          ...(conflictResolution ? { conflictResolution } : {}),
        }),
      });

      const payload = await response.json();

      if (response.status === 409 && payload.conflict) {
        setJob(null);
        setFileConflict(payload.conflict);
        return;
      }

      if (!response.ok) {
        throw new Error(payload.error || "Report generation failed.");
      }

      setJob(payload);
    } catch (submitError) {
      setJob(null);
      setError(submitError.message);
    }
  }

  async function handleSubmit(event) {
    event.preventDefault();
    await startGeneration();
  }

  async function handleOpenReport(fileName) {
    setError("");

    try {
      const response = await fetch("/api/reports/open", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ fileName }),
      });

      const payload = await response.json();

      if (!response.ok) {
        throw new Error(payload.error || "Unable to open report.");
      }
    } catch (openError) {
      setError(openError.message);
    }
  }

  function fieldInputClass(fieldName) {
    return missingFieldKeys.has(fieldName) ? "field-error" : "";
  }

  return (
    <div className="app-shell">
      <div className="backdrop backdrop-left" />
      <div className="backdrop backdrop-right" />

      <main className="layout">
        <section className="hero-card">
          <p className="eyebrow">RCA House Points</p>
          <h1>Report Runner</h1>
          <p className="hero-copy">
            Generate the combined House Points workbook from the Staff portal,
            store each workbook in a shared reports directory, and reopen any
            previous report with a click.
          </p>
          <div className="report-dir">
            <span>Report directory</span>
            <strong>{reportsDir || "Loading..."}</strong>
          </div>
        </section>

        <section className="panel form-panel">
          <div className="panel-header">
            <p className="eyebrow">Inputs</p>
            <h2>Generate a report</h2>
          </div>

          <form onSubmit={handleSubmit} className="report-form">
            <label className="field">
              <span>Username</span>
              <input
                type="text"
                value={form.username}
                onChange={(event) => updateField("username", event.target.value)}
                placeholder="tspain@aacps.org"
                autoComplete="username"
                className={fieldInputClass("username")}
                aria-invalid={missingFieldKeys.has("username")}
              />
            </label>

            <label className="field">
              <span>Password</span>
              <input
                type="password"
                value={form.password}
                onChange={(event) => updateField("password", event.target.value)}
                placeholder="Enter Staff password"
                autoComplete="current-password"
                className={fieldInputClass("password")}
                aria-invalid={missingFieldKeys.has("password")}
              />
            </label>

            <div className="field-row">
              <label className="field">
                <span>Start date</span>
                <input
                  type="date"
                  value={form.startDate}
                  onChange={(event) =>
                    updateField("startDate", event.target.value)
                  }
                  className={fieldInputClass("startDate")}
                  aria-invalid={missingFieldKeys.has("startDate")}
                />
                <small>Pick a date or type it directly.</small>
              </label>

              <label className="field">
                <span>End date</span>
                <input
                  type="date"
                  value={form.endDate}
                  onChange={(event) => updateField("endDate", event.target.value)}
                  className={fieldInputClass("endDate")}
                  aria-invalid={missingFieldKeys.has("endDate")}
                />
                <small>Pick a date or type it directly.</small>
              </label>
            </div>

            <label className="field">
              <span>Grade filter</span>
              <select
                value={form.gradeFilter}
                onChange={(event) =>
                  updateField("gradeFilter", event.target.value)
                }
                className={fieldInputClass("gradeFilter")}
                aria-invalid={missingFieldKeys.has("gradeFilter")}
              >
                {GRADE_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="submit"
              className="primary-button"
              disabled={isGenerating || !formIsComplete}
            >
              {isGenerating ? "Generating report..." : "Generate Report"}
            </button>

            {missingFields.length ? (
              <div className="validation-banner">
                <strong>Still needed before you can generate:</strong>
                <ul className="validation-list">
                  {missingFields.map((field) => (
                    <li key={field.key} className="validation-chip">
                      {field.label}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {fileConflict ? (
              <div className="conflict-banner">
                <strong>A report of the same name has already been created.</strong>
                <p>{fileConflict.baseFileName}</p>
                <p>
                  Replace the existing file, save a renamed copy as{" "}
                  <span className="conflict-file">{fileConflict.renameFileName}</span>,
                  or cancel.
                </p>
                <div className="conflict-actions">
                  <button
                    type="button"
                    className="secondary-button danger-button"
                    onClick={() => startGeneration("replace")}
                  >
                    Replace
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => startGeneration("rename")}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    className="secondary-button ghost-button"
                    onClick={() => setFileConflict(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </form>

          {isGenerating ? (
            <section className="generator-panel">
              <div className="generator-header">
                <div>
                  <p className="eyebrow">Live Status</p>
                  <h3>Report machine in motion</h3>
                </div>
                <span className="status-pill">{job.progress}%</span>
              </div>

              <div className="crew-row" aria-hidden="true">
                {LOADER_CREW.map((crew) => (
                  <div key={crew.name} className="crew-card">
                    <div className="crew-face">
                      <span className="crew-eye" />
                      <span className="crew-eye" />
                    </div>
                    <span className="crew-name">{crew.name}</span>
                    <span className="crew-role">{crew.role}</span>
                  </div>
                ))}
              </div>

              <div className="progress-track">
                <span
                  className="progress-fill"
                  style={{ width: `${Math.max(job.progress || 1, 4)}%` }}
                />
              </div>

              <p className="generator-step">{job.step}</p>
              <p className="generator-detail">{job.detail}</p>
              <p className="generator-fun">{sillyStatusLine}</p>

              <div className="activity-log">
                {recentHistory.map((entry) => (
                  <div key={`${entry.timestamp}-${entry.step}`} className="activity-item">
                    <span className="activity-dot" />
                    <div className="activity-copy">
                      <strong>{entry.step}</strong>
                      <span>{entry.detail}</span>
                      <small>{formatStatusTime(entry.timestamp)}</small>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {error ? (
            <div className="message error-message">
              <strong>Error</strong>
              <p>{error}</p>
            </div>
          ) : null}

          {success ? (
            <div className="message success-message">
              <strong>Latest report</strong>
              <p>{success.fileName}</p>
              <p>{success.rowCount} rows</p>
              {success.warnings?.length ? (
                <ul className="message-list">
                  {success.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              ) : (
                <p>No warnings.</p>
              )}
            </div>
          ) : null}
        </section>

        <section className="panel list-panel">
          <div className="panel-header">
            <p className="eyebrow">History</p>
            <h2>Previous reports</h2>
          </div>

          {loadingReports ? <p className="muted">Loading reports...</p> : null}

          {!loadingReports && reports.length === 0 ? (
            <p className="muted">No reports have been generated yet.</p>
          ) : null}

          <div className="report-list">
            {reports.map((report) => (
              <button
                type="button"
                key={report.fileName}
                className="report-item"
                onClick={() => handleOpenReport(report.fileName)}
              >
                <span className="report-name">{report.fileName}</span>
                <span className="report-meta">
                  {formatTimestamp(report.modifiedAt)} •{" "}
                  {formatFileSize(report.sizeBytes)}
                </span>
              </button>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
