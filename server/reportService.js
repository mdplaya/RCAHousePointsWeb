const fs = require("fs/promises");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const XLSX = require("xlsx");

const BASE_URL = "https://app.rcahousepoints.com";
const REPORTS_DIR =
  process.env.RCA_REPORTS_DIR ||
  path.join(os.homedir(), "Documents", "RCA House Points Reports");

const GRADE_OPTIONS = [
  "All Grades",
  "Kindergarten",
  "1st grade",
  "2nd grade",
  "3rd grade",
  "4th grade",
  "5th grade",
];

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const DEBUG_ENABLED = /^1|true|yes$/i.test(process.env.RCA_DEBUG || "");
const FILE_CONFLICT_OPTIONS = ["replace", "rename"];

function delay(milliseconds) {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function debugLog(message, details) {
  if (!DEBUG_ENABLED) {
    return;
  }

  if (details === undefined) {
    console.log(`[RCA DEBUG] ${message}`);
    return;
  }

  console.log(`[RCA DEBUG] ${message}`, details);
}

function reportProgress(onProgress, progress, step, detail) {
  if (typeof onProgress !== "function") {
    return;
  }

  onProgress({
    progress,
    step,
    detail,
  });
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        maxBuffer: 32 * 1024 * 1024,
        ...options,
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }

        resolve({ stdout, stderr });
      },
    );
  });
}

async function runAgentBrowser(session, args, options = {}) {
  return execFileAsync("agent-browser", ["--session", session, ...args], {
    timeout: 120_000,
    ...options,
  });
}

function parseEvalOutput(output) {
  const trimmed = output.trim();

  if (!trimmed) {
    return null;
  }

  try {
    const parsed = JSON.parse(trimmed);

    if (typeof parsed === "string") {
      try {
        return JSON.parse(parsed);
      } catch {
        return parsed;
      }
    }

    return parsed;
  } catch {
    return trimmed;
  }
}

async function browserEval(session, script, options = {}) {
  const { stdout } = await runAgentBrowser(session, ["eval", script], options);
  return parseEvalOutput(stdout);
}

async function getSnapshot(session, { interactive = false } = {}) {
  const args = interactive ? ["snapshot", "-i"] : ["snapshot"];
  const { stdout } = await runAgentBrowser(session, args, {
    timeout: 60_000,
  });

  if (!stdout || !stdout.trim()) {
    throw new Error(
      "The browser returned an empty snapshot. Make sure agent-browser is fully installed by running: agent-browser install",
    );
  }

  return stdout;
}

function extractRefFromLine(line) {
  const match = line.match(/\bref=([^\]\s,]+)/);
  return match ? `@${match[1]}` : null;
}

function findRef(snapshot, predicate) {
  const line = snapshot
    .split(/\r?\n/)
    .find((entry) => predicate(entry));

  if (!line) {
    return null;
  }

  return extractRefFromLine(line);
}

function parseCurrentCalendar(snapshot) {
  const match = snapshot.match(
    /"(January|February|March|April|May|June|July|August|September|October|November|December) (\d{4})"/,
  );

  if (!match) {
    throw new Error("Current calendar month could not be determined.");
  }

  return {
    month: MONTHS.indexOf(match[1]) + 1,
    year: Number(match[2]),
  };
}

async function clickNamedRef(session, snapshot, description, predicate) {
  const ref = findRef(snapshot, predicate);

  if (!ref) {
    if (DEBUG_ENABLED) {
      const dumpPath = path.join(
        os.tmpdir(),
        `rca-snapshot-${Date.now()}.txt`,
      );
      await fs.writeFile(dumpPath, snapshot, "utf8").catch(() => {});
      console.error(`[RCA DEBUG] Snapshot dumped to: ${dumpPath}`);
    }

    throw new Error(
      `A required control could not be located: ${description}. ` +
        `Set RCA_DEBUG=1 and retry for a full snapshot dump.`,
    );
  }

  await runAgentBrowser(session, ["click", ref], {
    timeout: 60_000,
  });
}

function buildReadDateButtonTextScript(labelText) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const label = [...document.querySelectorAll("main label")].find(
    (element) => clean(element.innerText) === ${JSON.stringify(labelText)},
  );

  if (!label) {
    throw new Error("Field label not found: " + ${JSON.stringify(labelText)});
  }

  const container = label.closest(".space-y-2") || label.parentElement || label;
  const trigger = [...container.querySelectorAll("button")].find(
    (button) => /\\d{4}/.test(button.innerText) && button.innerText.includes(","),
  );

  if (!trigger) {
    throw new Error("Date button not found for " + ${JSON.stringify(labelText)});
  }

  return JSON.stringify(clean(trigger.innerText));
})()
`;
}

function buildSelectVisibleOptionScript(targetText) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const normalize = (value) => clean(value).toLowerCase();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);

  const options = [...document.querySelectorAll('[role="option"]')]
    .filter(isVisible)
    .map((element) => ({
      element,
      text: clean(element.innerText || element.textContent || ""),
      normalized: normalize(element.innerText || element.textContent || ""),
    }))
    .filter((entry) => entry.text);

  const target = normalize(${JSON.stringify(targetText)});
  const exact = options.find((entry) => entry.normalized === target);
  const partial = options.find((entry) => entry.normalized.includes(target));
  const chosen = exact || partial;

  if (!chosen) {
    return JSON.stringify({
      ok: false,
      requested: ${JSON.stringify(targetText)},
      options: options.map((entry) => entry.text),
    });
  }

  chosen.element.click();

  return JSON.stringify({
    ok: true,
    selected: chosen.text,
    options: options.map((entry) => entry.text),
  });
})()
`;
}

function buildOpenComboboxByLabelScript(labelText) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const normalize = (value) => clean(value).toLowerCase();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);

  const label = [...document.querySelectorAll("main label, main p, main span, main div")]
    .filter(isVisible)
    .find((element) => normalize(element.innerText) === normalize(${JSON.stringify(labelText)}));

  if (!label) {
    return JSON.stringify({
      ok: false,
      reason: "label-not-found",
      requestedLabel: ${JSON.stringify(labelText)},
    });
  }

  const containers = [
    label.closest(".space-y-2"),
    label.parentElement,
    label.closest("section"),
    label.closest("div"),
  ].filter(Boolean);

  let trigger = null;

  for (const container of containers) {
    trigger = [...container.querySelectorAll('[role="combobox"]')].find(isVisible);

    if (trigger) {
      break;
    }
  }

  if (!trigger) {
    return JSON.stringify({
      ok: false,
      reason: "combobox-not-found",
      requestedLabel: ${JSON.stringify(labelText)},
    });
  }

  trigger.click();

  return JSON.stringify({
    ok: true,
    label: clean(label.innerText),
    triggerText: clean(trigger.innerText || trigger.textContent || ""),
  });
})()
`;
}

function buildClickVisibleButtonScript(labelText) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const normalize = (value) => clean(value).toLowerCase();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);

  const buttons = [...document.querySelectorAll("button")]
    .filter(isVisible)
    .map((element) => ({
      element,
      text: clean(element.innerText || element.textContent || ""),
      normalized: normalize(element.innerText || element.textContent || ""),
    }))
    .filter((entry) => entry.text);

  const target = normalize(${JSON.stringify(labelText)});
  const exact = buttons.find((entry) => entry.normalized === target);
  const partial = buttons.find((entry) => entry.normalized.includes(target));
  const chosen = exact || partial;

  if (!chosen) {
    return JSON.stringify({
      ok: false,
      requestedLabel: ${JSON.stringify(labelText)},
      buttons: buttons.map((entry) => entry.text),
    });
  }

  chosen.element.click();

  return JSON.stringify({
    ok: true,
    clicked: chosen.text,
  });
})()
`;
}

function buildSelectCurrentMonthDayScript(day) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const press = (element) => {
    const options = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
    };
    element.dispatchEvent(
      new PointerEvent("pointerdown", {
        ...options,
        pointerId: 1,
        button: 0,
        buttons: 1,
      }),
    );
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        ...options,
        button: 0,
        buttons: 1,
      }),
    );
    element.dispatchEvent(
      new PointerEvent("pointerup", {
        ...options,
        pointerId: 1,
        button: 0,
        buttons: 0,
      }),
    );
    element.dispatchEvent(
      new MouseEvent("mouseup", {
        ...options,
        button: 0,
        buttons: 0,
      }),
    );
    element.dispatchEvent(
      new MouseEvent("click", {
        ...options,
        button: 0,
        buttons: 0,
      }),
    );
  };

  const dayButton = [...document.querySelectorAll('button[name="day"]')].find(
    (button) =>
      !button.disabled &&
      clean(button.innerText) === ${JSON.stringify(String(day))} &&
      !button.className.includes("day-outside"),
  );

  if (!dayButton) {
    throw new Error("Unable to locate day " + ${JSON.stringify(String(day))} + " in the current month.");
  }

  press(dayButton);
  return JSON.stringify({ ok: true });
})()
`;
}

async function ensureDateRangeMode(session) {
  const snapshot = await getSnapshot(session);

  if (snapshot.includes('combobox "Filter By Date Filter By Category"') && snapshot.includes(": Date range")) {
    return;
  }

  await clickNamedRef(
    session,
    snapshot,
    'date-filter combobox ("Filter By Date Filter By Category")',
    (line) => line.includes('combobox "Filter By Date Filter By Category"'),
  );
  await delay(250);

  const optionsSnapshot = await getSnapshot(session, { interactive: true });
  await clickNamedRef(
    session,
    optionsSnapshot,
    '"Date range" option',
    (line) => line.includes('option "Date range"'),
  );
  await delay(300);
}

async function setDateField(session, labelText, targetDate) {
  const expectedText = `${MONTHS[targetDate.month - 1]} ${targetDate.day}${ordinalSuffix(
    targetDate.day,
  )}, ${targetDate.year}`;
  const snapshot = await getSnapshot(session);
  await clickNamedRef(
    session,
    snapshot,
    `"${labelText}" date-picker button`,
    (line) => line.includes(`button "${labelText}"`),
  );
  await delay(250);

  let targetMonthSnapshot = null;

  for (let attempt = 0; attempt < 36; attempt += 1) {
    const calendarSnapshot = await getSnapshot(session);
    const current = parseCurrentCalendar(calendarSnapshot);

    if (current.month === targetDate.month && current.year === targetDate.year) {
      targetMonthSnapshot = calendarSnapshot;
      break;
    }

    const moveForward =
      current.year < targetDate.year ||
      (current.year === targetDate.year && current.month < targetDate.month);
    const direction = moveForward ? "next" : "previous";
    await clickNamedRef(
      session,
      calendarSnapshot,
      `"Go to ${direction} month" button`,
      (line) => line.includes(`button "Go to ${direction} month"`),
    );
    await delay(150);
  }

  if (!targetMonthSnapshot) {
    throw new Error(`Could not navigate the calendar to ${MONTHS[targetDate.month - 1]} ${targetDate.year}.`);
  }

  const dayStr = String(targetDate.day);
  await clickNamedRef(
    session,
    targetMonthSnapshot,
    `day ${dayStr} in ${MONTHS[targetDate.month - 1]} ${targetDate.year}`,
    (line) => line.includes(`gridcell "${dayStr}"`) && !line.includes("[disabled"),
  );
  await delay(250);

  const selectedText = await browserEval(
    session,
    buildReadDateButtonTextScript(labelText),
    { timeout: 30_000 },
  );

  if (selectedText !== expectedText) {
    throw new Error(
      `${labelText} did not update correctly. Expected ${expectedText}, received ${selectedText}.`,
    );
  }
}

async function setGradeFilter(session, gradeFilter) {
  if (gradeFilter === "All Grades") {
    return;
  }

  const openedGradeFilter = await browserEval(
    session,
    buildOpenComboboxByLabelScript("Filter by Grade"),
    { timeout: 30_000 },
  );

  if (!openedGradeFilter?.ok) {
    throw new Error(
      `Could not open the grade filter control. Reason: ${
        openedGradeFilter?.reason || "unknown"
      }.`,
    );
  }

  await delay(250);

  const selectedOption = await browserEval(
    session,
    buildSelectVisibleOptionScript(gradeFilter),
    { timeout: 30_000 },
  );

  if (!selectedOption?.ok) {
    throw new Error(
      `Could not locate the "${gradeFilter}" grade option. Available options: ${
        selectedOption?.options?.join(", ") || "none"
      }.`,
    );
  }

  debugLog("grade option selected", {
    requested: gradeFilter,
    selected: selectedOption.selected,
  });
  await delay(300);
}

async function configureReportPage(session, filters) {
  const snapshot = await getSnapshot(session);
  const runNewQueryRef = findRef(
    snapshot,
    (line) => line.includes('button "Run new query"'),
  );

  if (runNewQueryRef) {
    await runAgentBrowser(session, ["click", runNewQueryRef], { timeout: 60_000 });
    await delay(350);
  }

  await ensureDateRangeMode(session);
  await setDateField(session, "Start Date", filters.startDate);
  await setDateField(session, "End Date", filters.endDate);
  await setGradeFilter(session, filters.gradeFilter);

  const generateResult = await browserEval(
    session,
    buildClickVisibleButtonScript("Generate Report"),
    { timeout: 30_000 },
  );

  if (!generateResult?.ok) {
    throw new Error(
      `Could not locate the Generate Report button. Visible buttons: ${
        generateResult?.buttons?.join(", ") || "none"
      }.`,
    );
  }
}

function ordinalSuffix(day) {
  if (day >= 11 && day <= 13) {
    return "th";
  }

  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

async function waitForCondition(
  session,
  conditionScript,
  { timeoutMs = 45_000, intervalMs = 500, description = "condition" } = {},
) {
  const startedAt = Date.now();

  while (Date.now() - startedAt <= timeoutMs) {
    try {
      const result = await browserEval(session, conditionScript, {
        timeout: Math.max(10_000, intervalMs * 4),
      });

      if (result === true || result?.ok) {
        return result;
      }
    } catch {
      // Continue polling until timeout.
    }

    await delay(intervalMs);
  }

  throw new Error(`Timed out waiting for ${description}.`);
}

function parseInputDate(rawValue) {
  if (typeof rawValue !== "string" || !rawValue.trim()) {
    throw new Error("A valid start and end date are required.");
  }

  const value = rawValue.trim();
  let year;
  let month;
  let day;

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    [year, month, day] = value.split("-").map(Number);
  } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(value)) {
    [month, day, year] = value.split("/").map(Number);
  } else {
    throw new Error(
      `Invalid date "${value}". Use the date picker or type a date in YYYY-MM-DD format.`,
    );
  }

  const parsed = new Date(year, month - 1, day);

  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${value}".`);
  }

  return {
    year,
    month,
    day,
    display: `${month}/${day}/${year}`,
    safe: `${month}-${day}-${year}`,
  };
}

function sanitizeFilenamePart(value) {
  return value.replace(/[<>:"/\\|?*]+/g, "-").trim();
}

async function ensureReportsDirectory() {
  await fs.mkdir(REPORTS_DIR, { recursive: true });
}

async function pathExists(fullPath) {
  try {
    await fs.access(fullPath);
    return true;
  } catch {
    return false;
  }
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildBaseReportFileName(startDate, endDate, gradeFilter) {
  return `house_points_report_${startDate.safe}_${endDate.safe}_${sanitizeFilenamePart(
    gradeFilter,
  )}.xlsx`;
}

async function getNextRenamedFileName(baseFileName) {
  await ensureReportsDirectory();
  const entries = await fs.readdir(REPORTS_DIR, { withFileTypes: true });
  const stem = baseFileName.replace(/\.xlsx$/i, "");
  const renamePattern = new RegExp(`^${escapeRegex(stem)} (\\d{2,})\\.xlsx$`, "i");

  let highestCounter = 0;

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }

    const match = entry.name.match(renamePattern);

    if (!match) {
      continue;
    }

    highestCounter = Math.max(highestCounter, Number(match[1]));
  }

  const nextCounter = String(highestCounter + 1).padStart(2, "0");
  return `${stem} ${nextCounter}.xlsx`;
}

async function planReportOutput({
  startDate: startDateInput,
  endDate: endDateInput,
  gradeFilter,
  conflictResolution,
}) {
  if (!GRADE_OPTIONS.includes(gradeFilter)) {
    throw new Error("Select a supported grade filter.");
  }

  if (
    conflictResolution &&
    !FILE_CONFLICT_OPTIONS.includes(conflictResolution)
  ) {
    throw new Error("Select Replace, Rename, or Cancel for the existing report.");
  }

  const startDate = parseInputDate(startDateInput);
  const endDate = parseInputDate(endDateInput);

  if (
    new Date(startDate.year, startDate.month - 1, startDate.day) >
    new Date(endDate.year, endDate.month - 1, endDate.day)
  ) {
    throw new Error("Start date must be before or equal to end date.");
  }

  await ensureReportsDirectory();

  const baseFileName = buildBaseReportFileName(startDate, endDate, gradeFilter);
  const baseFullPath = path.join(REPORTS_DIR, baseFileName);
  const exactExists = await pathExists(baseFullPath);

  if (!exactExists) {
    return {
      hasConflict: false,
      startDate,
      endDate,
      baseFileName,
      fileName: baseFileName,
      fullPath: baseFullPath,
      renameFileName: null,
    };
  }

  const renameFileName = await getNextRenamedFileName(baseFileName);

  if (!conflictResolution) {
    return {
      hasConflict: true,
      startDate,
      endDate,
      baseFileName,
      renameFileName,
    };
  }

  const fileName =
    conflictResolution === "replace" ? baseFileName : renameFileName;

  return {
    hasConflict: false,
    startDate,
    endDate,
    baseFileName,
    fileName,
    fullPath: path.join(REPORTS_DIR, fileName),
    renameFileName,
  };
}

async function listReports() {
  await ensureReportsDirectory();
  const entries = await fs.readdir(REPORTS_DIR, { withFileTypes: true });

  const reports = await Promise.all(
    entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".xlsx") &&
          !entry.name.startsWith("~$"),
      )
      .map(async (entry) => {
        const fullPath = path.join(REPORTS_DIR, entry.name);
        const stats = await fs.stat(fullPath);

        return {
          fileName: entry.name,
          fullPath,
          sizeBytes: stats.size,
          modifiedAt: stats.mtime.toISOString(),
        };
      }),
  );

  return reports.sort(
    (left, right) =>
      new Date(right.modifiedAt).getTime() - new Date(left.modifiedAt).getTime(),
  );
}

function resolveReportPath(fileName) {
  const safeName = path.basename(fileName);
  const fullPath = path.join(REPORTS_DIR, safeName);

  if (!safeName.endsWith(".xlsx")) {
    throw new Error("Only Excel reports can be opened.");
  }

  return fullPath;
}

async function openReport(fileName) {
  const fullPath = resolveReportPath(fileName);

  try {
    await fs.access(fullPath);
  } catch {
    throw new Error("That report no longer exists in the reports directory.");
  }

  if (process.platform === "darwin") {
    try {
      await execFileAsync("open", ["-a", "Microsoft Excel", fullPath]);
      return;
    } catch {
      await execFileAsync("open", [fullPath]);
      return;
    }
  }

  if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", fullPath]);
    return;
  }

  await execFileAsync("xdg-open", [fullPath]);
}

function buildLoginScript(username, password) {
  return `
(async () => {
  const setInput = (selector, value) => {
    const element = document.querySelector(selector);

    if (!element) {
      throw new Error("Missing input: " + selector);
    }

    const prototype =
      element.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value").set;
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };

  setInput('input[placeholder="email@domain.com"]', ${JSON.stringify(username)});
  setInput('input[placeholder="Password"]', ${JSON.stringify(password)});

  const loginButton = [...document.querySelectorAll("button")].find(
    (button) => button.innerText.trim() === "Log In",
  );

  if (!loginButton) {
    throw new Error("Could not find the Log In button.");
  }

  loginButton.click();
  return JSON.stringify({ ok: true });
})()
`;
}

function buildSetRowsPerPageScript(target) {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);
  const elementLabel = (element) =>
    clean(
      element.innerText ||
        element.getAttribute("aria-label") ||
        element.getAttribute("title") ||
        "",
    );

  const trigger = [...document.querySelectorAll("[role='combobox'], button")].find(
    (element) =>
      isVisible(element) && /^(10|20|30|40|50|100)$/.test(elementLabel(element)),
  );

  if (!trigger) {
    return JSON.stringify({ ok: true, changed: false, reason: "rows-per-page-control-not-found" });
  }

  if (elementLabel(trigger) === ${JSON.stringify(String(target))}) {
    return JSON.stringify({ ok: true, changed: false, reason: "already-set" });
  }

  trigger.click();
  await new Promise((resolve) => setTimeout(resolve, 180));

  const option = [...document.querySelectorAll("[role='option'], button, div")].find(
    (element) =>
      isVisible(element) && elementLabel(element) === ${JSON.stringify(String(target))},
  );

  if (!option) {
    return JSON.stringify({ ok: true, changed: false, reason: "rows-per-page-option-not-found" });
  }

  option.click();
  await new Promise((resolve) => setTimeout(resolve, 300));

  return JSON.stringify({ ok: true, changed: true });
})()
`;
}

function buildReadCurrentTablePageScript() {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);
  const elementLabel = (element) =>
    clean(
      element.innerText ||
        element.getAttribute("aria-label") ||
        element.getAttribute("title") ||
        "",
    );

  const reportTable = () => {
    const tables = [...document.querySelectorAll("table")]
      .filter(isVisible)
      .map((table) => ({
        table,
        headerCount: table.querySelectorAll("thead th").length,
        cellCount: table.querySelectorAll("tbody td").length,
      }))
      .filter((entry) => entry.headerCount > 0 && entry.cellCount > 0)
      .sort((left, right) => right.cellCount - left.cellCount);

    if (!tables.length) {
      throw new Error("The report table was not found.");
    }

    return tables[0].table;
  };

  const table = reportTable();
  const headers = [...table.querySelectorAll("thead th")].map((header) =>
    clean(header.innerText),
  );
  const rows = [...table.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => clean(cell.innerText)),
  );

  const nextButton = [...document.querySelectorAll("button")].find((element) =>
    isVisible(element) && /next page/i.test(elementLabel(element)),
  );

  return JSON.stringify({
    headers,
    rows,
    nextPageEnabled: Boolean(nextButton) && !nextButton.disabled,
    nextPageLabel: nextButton ? elementLabel(nextButton) : null,
  });
})()
`;
}

function buildAdvanceTablePageScript() {
  return `
(async () => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);
  const elementLabel = (element) =>
    clean(
      element.innerText ||
        element.getAttribute("aria-label") ||
        element.getAttribute("title") ||
        "",
    );

  const nextButton = [...document.querySelectorAll("button")].find((element) =>
    isVisible(element) && /next page/i.test(elementLabel(element)),
  );

  if (!nextButton || nextButton.disabled) {
    return JSON.stringify({ ok: false });
  }

  nextButton.click();
  return JSON.stringify({ ok: true });
})()
`;
}

async function extractTableData(
  session,
  slug,
  { onProgress, label, progressStart, progressEnd } = {},
) {
  await browserEval(session, buildSetRowsPerPageScript(100), {
    timeout: 45_000,
  });
  await delay(500);
  reportProgress(
    onProgress,
    progressStart,
    `Reading ${label}`,
    `${label} is on screen. Pulling table rows a page at a time.`,
  );

  const headers = [];
  const rows = [];
  const seenPageSignatures = new Set();

  for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
    const pageData = await browserEval(session, buildReadCurrentTablePageScript(), {
      timeout: 60_000,
    });

    if (!pageData?.rows?.length) {
      throw new Error(`The ${slug} report page loaded, but no rows were extracted.`);
    }

    const currentSignature = JSON.stringify({
      first: pageData.rows[0] || [],
      last: pageData.rows[pageData.rows.length - 1] || [],
      count: pageData.rows.length,
    });

    if (seenPageSignatures.has(currentSignature)) {
      debugLog(`${slug}: repeated page signature detected`, {
        pageNumber,
        rowCount: pageData.rows.length,
      });
      break;
    }

    seenPageSignatures.add(currentSignature);

    if (!headers.length) {
      headers.push(...pageData.headers);
    }

    rows.push(...pageData.rows);
    const pageProgress = pageData.nextPageEnabled
      ? Math.min(progressEnd - 1, progressStart + pageNumber * 3)
      : progressEnd;

    reportProgress(
      onProgress,
      pageProgress,
      `Reading ${label}`,
      `Captured page ${pageNumber} from ${label}. ${rows.length} rows collected so far.`,
    );
    debugLog(`${slug}: extracted page`, {
      pageNumber,
      pageRows: pageData.rows.length,
      totalRows: rows.length,
      nextPageEnabled: pageData.nextPageEnabled,
    });

    if (!pageData.nextPageEnabled) {
      break;
    }

    const advanced = await browserEval(session, buildAdvanceTablePageScript(), {
      timeout: 30_000,
    });

    if (!advanced?.ok) {
      break;
    }

    await waitForCondition(
      session,
      `
(() => {
  const clean = (value) => (value || "").replace(/\\s+/g, " ").trim();
  const isVisible = (element) =>
    Boolean(element) &&
    (element.offsetParent !== null || element.getClientRects().length > 0);
  const tables = [...document.querySelectorAll("table")]
    .filter(isVisible)
    .map((table) => ({
      table,
      headerCount: table.querySelectorAll("thead th").length,
      cellCount: table.querySelectorAll("tbody td").length,
    }))
    .filter((entry) => entry.headerCount > 0 && entry.cellCount > 0)
    .sort((left, right) => right.cellCount - left.cellCount);

  if (!tables.length) {
    return false;
  }

  const table = tables[0].table;
  const rows = [...table.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => clean(cell.innerText)),
  );
  const signature = JSON.stringify({
    first: rows[0] || [],
    last: rows[rows.length - 1] || [],
    count: rows.length,
  });

  return signature !== ${JSON.stringify(currentSignature)};
})()
      `,
      {
        timeoutMs: 45_000,
        intervalMs: 300,
        description: `${slug} page ${pageNumber + 1}`,
      },
    );
  }

  return {
    headers,
    rows,
    count: rows.length,
  };
}

async function login(session, username, password) {
  await runAgentBrowser(session, ["open", `${BASE_URL}/auth/staff`], {
    timeout: 60_000,
  });

  await waitForCondition(
    session,
    `(() => document.readyState === "complete")()`,
    { description: "the Staff login page" },
  );

  const state = await browserEval(
    session,
    `(() => JSON.stringify({
      hasLoginForm: !!document.querySelector('input[placeholder="email@domain.com"]'),
      isAdminPage: location.pathname.startsWith('/admin')
    }))()`,
  );

  if (state?.isAdminPage) {
    return;
  }

  if (!state?.hasLoginForm) {
    throw new Error("The Staff login form was not found.");
  }

  await browserEval(session, buildLoginScript(username, password), {
    timeout: 60_000,
  });

  await waitForCondition(
    session,
    `(() => location.pathname.startsWith('/admin') && document.body.innerText.includes('Reports'))()`,
    {
      timeoutMs: 75_000,
      intervalMs: 750,
      description: "a successful Staff login",
    },
  );
}

async function runReport(
  session,
  slug,
  filters,
  { onProgress, label, openProgress, filterProgress, extractStart, extractEnd } = {},
) {
  reportProgress(
    onProgress,
    openProgress,
    `Opening ${label}`,
    `Loading the ${label} report inside the RCA Staff portal.`,
  );

  await runAgentBrowser(session, ["open", `${BASE_URL}/admin/reports/${slug}`], {
    timeout: 60_000,
  });

  await waitForCondition(
    session,
    `(() => document.body.innerText.includes('Filter By Date') || document.body.innerText.includes('Run new query'))()`,
    {
      description: `${slug} report page`,
    },
  );

  reportProgress(
    onProgress,
    filterProgress,
    `Filtering ${label}`,
    `Applying ${filters.startDate.display} through ${filters.endDate.display} for ${filters.gradeFilter}.`,
  );
  await configureReportPage(session, filters);

  await waitForCondition(
    session,
    `(() => document.querySelectorAll('table tbody tr').length > 0 && document.body.innerText.includes('Run new query'))()`,
    {
      timeoutMs: 90_000,
      intervalMs: 1_000,
      description: `${slug} report results`,
    },
  );

  const data = await extractTableData(session, slug, {
    onProgress,
    label,
    progressStart: extractStart,
    progressEnd: extractEnd,
  });

  if (!data?.rows?.length) {
    throw new Error(`The ${slug} report loaded, but no rows were extracted.`);
  }

  return data;
}

function ensureExpectedHeaders(actualHeaders, expectedHeaders, reportName) {
  const normalizedActual = actualHeaders.map((value) => value.trim());
  const normalizedExpected = expectedHeaders.map((value) => value.trim());

  if (
    normalizedActual.length !== normalizedExpected.length ||
    normalizedActual.some((value, index) => value !== normalizedExpected[index])
  ) {
    throw new Error(
      `${reportName} columns changed. Expected ${normalizedExpected.join(
        ", ",
      )}, received ${normalizedActual.join(", ")}.`,
    );
  }
}

function buildWorkbookRows(pointsRows, infractionsRows) {
  const infractionsByIdentifier = new Map(
    infractionsRows.map((row) => [row[1], Number(row[5])]),
  );

  const warnings = [];
  const blankHomeroomCount = pointsRows.filter((row) => !row[4]).length;
  const unmatchedPointsCount = pointsRows.filter(
    (row) => !infractionsByIdentifier.has(row[1]),
  ).length;

  if (blankHomeroomCount > 0) {
    warnings.push(
      `${blankHomeroomCount} Student Points row(s) had a blank Homeroom value.`,
    );
  }

  if (unmatchedPointsCount > 0) {
    warnings.push(
      `${unmatchedPointsCount} student(s) were not present in Student Infractions and were treated as 0 infractions.`,
    );
  }

  const worksheetRows = pointsRows.map((row) => {
    const [
      timePeriod,
      studentIdentifier,
      firstName,
      lastName,
      homeroom,
      house,
      grade,
      totalPointsRaw,
    ] = row;
    const totalPoints = Number(totalPointsRaw);

    if (totalPoints === 0) {
      throw new Error(
        `Student ${studentIdentifier} has 0 Student Points. Percentage handling is undefined.`,
      );
    }

    const totalInfractions = infractionsByIdentifier.get(studentIdentifier) || 0;
    const percentage = (totalPoints - totalInfractions) / totalPoints;

    return {
      "Time Period": timePeriod,
      "Student Identifier": studentIdentifier,
      "First Name": firstName,
      "Last Name": lastName,
      Homeroom: homeroom,
      House: house,
      Grade: grade,
      "Total Points": totalPoints,
      Percentage: percentage,
    };
  });

  const negativePercentages = worksheetRows.filter(
    (row) => row.Percentage < 0,
  ).length;

  if (negativePercentages > 0) {
    warnings.push(
      `${negativePercentages} student(s) have a negative Percentage because infractions exceeded points.`,
    );
  }

  return {
    worksheetRows,
    warnings,
  };
}

async function generateReport(
  {
    username,
    password,
    startDate: startDateInput,
    endDate: endDateInput,
    gradeFilter,
    conflictResolution,
  },
  { onProgress } = {},
) {
  reportProgress(
    onProgress,
    4,
    "Validating your request",
    "Checking the login, date range, and grade filter before opening RCA.",
  );

  if (!username?.trim() || !password?.trim()) {
    throw new Error("Username and password are required.");
  }

  const outputPlan = await planReportOutput({
    startDate: startDateInput,
    endDate: endDateInput,
    gradeFilter,
    conflictResolution,
  });

  if (outputPlan.hasConflict) {
    throw new Error(
      `A report named ${outputPlan.baseFileName} already exists. Choose Replace, Rename, or Cancel.`,
    );
  }

  const { startDate, endDate, fileName, fullPath } = outputPlan;

  const session = `rca-report-${Date.now()}-${Math.round(Math.random() * 10_000)}`;

  try {
    debugLog("starting report generation", {
      startDate: startDate.display,
      endDate: endDate.display,
      gradeFilter,
      reportsDir: REPORTS_DIR,
    });
    reportProgress(
      onProgress,
      12,
      "Logging into Staff",
      "Signing into the RCA Staff portal with the credentials you provided.",
    );
    await login(session, username.trim(), password);
    debugLog("login complete");
    reportProgress(
      onProgress,
      20,
      "Login complete",
      "The Staff portal is open. Moving to the reporting area.",
    );

    const filters = {
      startDate,
      endDate,
      gradeFilter,
    };

    const studentPoints = await runReport(session, "student-points", filters, {
      onProgress,
      label: "Student Points",
      openProgress: 28,
      filterProgress: 36,
      extractStart: 44,
      extractEnd: 58,
    });
    debugLog("student-points complete", { rows: studentPoints.rows.length });
    reportProgress(
      onProgress,
      60,
      "Student Points captured",
      `Collected ${studentPoints.rows.length} rows from Student Points.`,
    );
    const studentInfractions = await runReport(
      session,
      "student-infractions",
      filters,
      {
        onProgress,
        label: "Student Infractions",
        openProgress: 64,
        filterProgress: 70,
        extractStart: 76,
        extractEnd: 88,
      },
    );
    debugLog("student-infractions complete", {
      rows: studentInfractions.rows.length,
    });
    reportProgress(
      onProgress,
      90,
      "Student Infractions captured",
      `Collected ${studentInfractions.rows.length} rows from Student Infractions.`,
    );

    ensureExpectedHeaders(
      studentPoints.headers,
      [
        "Time period",
        "Student Identifier",
        "First Name",
        "Last Name",
        "Homeroom",
        "House",
        "Grade",
        "Total Points",
      ],
      "Student Points report",
    );

    ensureExpectedHeaders(
      studentInfractions.headers,
      [
        "Time period",
        "Identifier",
        "Student Name",
        "House",
        "Grade",
        "Total Infractions",
      ],
      "Student Infractions report",
    );

    const expectedTimePeriod = `${startDate.display} - ${endDate.display}`;
    const actualPointsPeriod = studentPoints.rows[0]?.[0];
    const actualInfractionsPeriod = studentInfractions.rows[0]?.[0];

    if (
      actualPointsPeriod !== expectedTimePeriod ||
      actualInfractionsPeriod !== expectedTimePeriod
    ) {
      throw new Error(
        `The generated report time period did not match the requested dates. Expected ${expectedTimePeriod}, received Student Points=${actualPointsPeriod || "unknown"} and Student Infractions=${actualInfractionsPeriod || "unknown"}.`,
      );
    }

    const { worksheetRows, warnings } = buildWorkbookRows(
      studentPoints.rows,
      studentInfractions.rows,
    );
    reportProgress(
      onProgress,
      94,
      "Combining report data",
      "Matching students by identifier and calculating the final percentage column.",
    );
    debugLog("workbook rows built", {
      rows: worksheetRows.length,
      warnings: warnings.length,
    });

    const worksheet = XLSX.utils.json_to_sheet(worksheetRows, {
      header: [
        "Time Period",
        "Student Identifier",
        "First Name",
        "Last Name",
        "Homeroom",
        "House",
        "Grade",
        "Total Points",
        "Percentage",
      ],
    });

    worksheet["!cols"] = [
      { wch: 20 },
      { wch: 20 },
      { wch: 18 },
      { wch: 22 },
      { wch: 14 },
      { wch: 14 },
      { wch: 14 },
      { wch: 12 },
      { wch: 12 },
    ];
    worksheet["!autofilter"] = {
      ref: `A1:I${worksheetRows.length + 1}`,
    };

    for (let rowIndex = 2; rowIndex <= worksheetRows.length + 1; rowIndex += 1) {
      const percentageCell = worksheet[`I${rowIndex}`];

      if (percentageCell) {
        percentageCell.t = "n";
        percentageCell.z = "0.00%";
      }
    }

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "House Points Report");

    reportProgress(
      onProgress,
      98,
      "Writing the Excel file",
      `Saving ${fileName} into the shared reports directory.`,
    );
    XLSX.writeFile(workbook, fullPath);
    debugLog("workbook written", { fullPath });

    return {
      fileName: path.basename(fullPath),
      fullPath,
      rowCount: worksheetRows.length,
      warnings,
    };
  } finally {
    try {
      await runAgentBrowser(session, ["close"], { timeout: 15_000 });
    } catch {
      // Ignore cleanup failures.
    }
  }
}

module.exports = {
  FILE_CONFLICT_OPTIONS,
  GRADE_OPTIONS,
  REPORTS_DIR,
  generateReport,
  listReports,
  openReport,
  planReportOutput,
};
