/**
 * AEZ Live - HEADLESS API BACKEND (v4)
 *
 * SHEET ARCHITECTURE (6 tabs total):
 *  1. "Regular Status"        - manual roster: Email | Name | Status | LastUpdate | LeaveEndDate | State(JSON)
 *  2. "Teacher Status"        - manual roster: Email | Name | Status | LastUpdate | LeaveEndDate | State(JSON)
 *  3. "Emp Daily Tracker"     - AUTO. One row per employee per day (fresh row each new day).
 *  4. "Emp Monthly Tracker"   - AUTO. One continuously-updated row per employee, live snapshot.
 *  5. "Teacher Daily Tracker" - AUTO. One row per class session (multiple/day), grouped/boxed by teacher.
 *  6. "Teacher Monthly Tracker" - AUTO. One continuously-updated row per teacher, live snapshot.
 *
 * All 4 auto-tabs are created lazily AND self-heal on every doGet (dashboard fetch), so deleting
 * one by accident just means it reappears within one poll cycle.
 *
 * ============================================================================================
 * READ THIS IF YOU ARE A NEW CLAUDE SESSION PICKING THIS UP (e.g. after switching accounts/tiers)
 * ============================================================================================
 * Emp and Teacher are two INDEPENDENT pipelines that happen to live in one file. They never share
 * state (separate roster sheets, separate state-shape via emptyEmpState()/emptyTeachState(),
 * separate daily/monthly tracker sheets, separate sync functions). If you're asked to fix
 * something in one, resist the urge to "unify" it with the other - keeping them decoupled is
 * intentional so a bug in Teacher logic can never silently corrupt Emp data or vice versa.
 *
 * Key things already fixed that you should NOT regress if refactoring:
 *  - Leave auto-expiry: see expireLeaveIfDue(). Called on every entry point (handleAction,
 *    handleTeacherAction, handleLeave, getLiveDashboard, refreshAllRollovers) so "On Leave" never
 *    gets stuck past its LeaveEndDate, and marking leave twice in a row is blocked.
 *  - Teacher Daily Tracker "one class = one row" rule: a class that goes Active -> Break -> Active
 *    stays on the SAME row (see updateOpenTeacherDailyRow), only closing on true "Offline". Only
 *    Offline->Active (a genuinely new class) creates a new row via appendTeacherDailyRow.
 *  - Teacher Daily Tracker bold-box borders: see applyTeacherBlockFormatting(). This is the actual
 *    segregation mechanism between teachers (NOT the pastel background color, which can repeat
 *    once you have more than 8 teachers). BOTH appendTeacherDailyRow (classes) and
 *    appendTeacherLeaveRow (leave) route through this helper - if you add a third way of writing
 *    a row to that sheet, route it through this helper too or you'll reintroduce a broken box.
 *  - onEdit(): reverts a row's highlight background to white when the person manually clears the
 *    "flag" cell that justified the highlight (REMARKS for Emp, leave-reason for Teacher). This is
 *    two separate, independent branches - see the comment directly above onEdit() for specifics.
 *  - Teacher "resume from leave" bug: currentStatus "On Leave" -> action "Active" MUST be treated
 *    as a fresh class start (same bucket as Offline->Active), not the break-resume branch. It used
 *    to silently no-op (openDailyRow was null) leaving no row AND leaving status stuck on Active,
 *    which then blocked the teacher's real "Start Class" click with "You are already Active".
 *    See the isFreshStart logic in handleTeacherAction, and the REMARKS column it writes to
 *    (Teacher Daily Tracker now has 8 columns, not 7 - keep that in sync if you touch headers).
 * ============================================================================================
 */

var CEO_EMAIL = "ishaanchaturvedi444@gmail.com";
var DAILY_SUMMARY_EMAILS = [CEO_EMAIL];
var DASHBOARD_CACHE_KEY = "aez_live_dashboard_v2";
var DASHBOARD_CACHE_TTL_SEC = 8;
var ADMIN_QUEUE_KEY = "aez_live_admin_queue_v1";
var ADMIN_NOTIF_KEY = "aez_live_admin_notifications_v1";
var UNDO_PREFIX = "aez_live_undo_";
var UNDO_TTL_MS = 15 * 1000;
var ADMIN_NOTIF_LIMIT = 25;
var TZ = "GMT+5:30";

var EMP_DAILY = "Emp Daily Tracker";
var EMP_MONTHLY = "Emp Monthly Tracker";
var TEACH_DAILY = "Teacher Daily Tracker";
var TEACH_MONTHLY = "Teacher Monthly Tracker";
var LEAVE_RECORDS = "Leave Records";
var LEAVE_PROOF_FOLDER = "AEZ Leave Proofs";
var CLASS_SESSIONS = "ClassSessions";

// --- API ENDPOINTS ---

function doGet(e) {
  try {
    cleanupExpiredUndoSnapshots();
    var action = e && e.parameter && e.parameter.action;

    if (action === "checkAuth") {
      var email = ((e.parameter.email || "") + "").toLowerCase().trim();
      var roles = getUserRoles(email);
      return buildJSONResponse({
        status: "success",
        authorized: roles.isEmp || roles.isTeach || roles.isCEO,
        isEmp: roles.isEmp, isTeach: roles.isTeach, isCEO: roles.isCEO
      });
    }

    if (action === "poll") {
      var pollEmail = ((e.parameter.email || "") + "").toLowerCase().trim();
      var roles = getUserRoles(pollEmail);
      var dashboard = getLiveDashboard();
      return buildJSONResponse({
        status: "success",
        dashboard: dashboard,
        data: dashboard,
        approvals: roles.isCEO ? getPendingAdminRequests() : [],
        notifications: roles.isCEO ? getAdminNotifications(parseInt(e.parameter.lastId, 10) || 0) : []
      });
    }
    if (action === "sendDailySummary") {
      var summaryEmail = ((e.parameter.email || "") + "").toLowerCase().trim();
      if (summaryEmail !== CEO_EMAIL.toLowerCase().trim()) {
        return buildJSONResponse({ status: "error", message: "CEO access required." });
      }
      return buildJSONResponse({ status: "success", message: sendDailySummaryEmail() });
    }

    var dashboardData = getLiveDashboard();
    return buildJSONResponse({ status: "success", data: dashboardData });
  } catch (err) {
    return buildJSONResponse({ status: "error", message: "doGet failed: " + err.message, stack: err.stack });
  }
}

function doPost(e) {
  try {
    cleanupExpiredUndoSnapshots();
    var payload = JSON.parse(e.postData.contents);
    var action = payload.action;
    var userEmail = (payload.email || "").toLowerCase().trim();
    var role = payload.role;

    if (!userEmail) return buildJSONResponse({ status: "error", message: "Error: Missing email." });

    var roles = getUserRoles(userEmail);
    if (action === "Admin Resume Decision") {
      if (!roles.isCEO) {
        return buildJSONResponse({ status: "error", message: "Error: CEO access required." });
      }
      var decisionMessage = handleAdminResumeDecision(payload.requestId, payload.decision);
      return buildJSONResponse({
        status: "success",
        message: decisionMessage,
        approvals: getPendingAdminRequests()
      });
    }

    if (action === "Undo Action") {
      var undoMessage = undoRecentAction(payload.undoToken, userEmail);
      return buildJSONResponse({ status: "success", message: undoMessage });
    }

    if (action === "Extend Class Session") {
      if (!roles.isTeach && !roles.isCEO) {
        return buildJSONResponse({ status: "error", message: "Error: Educator access required." });
      }
      return buildJSONResponse({
        status: "success",
        message: extendClassSession(payload.classSessionId, userEmail)
      });
    }

    if (action === "Upload Leave Proof") {
      if (!(roles.isEmp || roles.isTeach || roles.isCEO)) {
        return buildJSONResponse({ status: "error", message: "Error: Unauthorized upload." });
      }
      var proofUrl = uploadLeaveProof(payload.base64Data, payload.fileName, payload.mimeType, userEmail);
      return buildJSONResponse({ status: "success", url: proofUrl });
    }

    if (role === "teach" && !roles.isTeach && !roles.isCEO) {
      return buildJSONResponse({ status: "error", message: "Error: '" + userEmail + "' not found in Teacher Status. Check the email is added there exactly (lowercase, no spaces)." });
    }
    if (role === "emp" && !roles.isEmp && !roles.isCEO) {
      return buildJSONResponse({ status: "error", message: "Error: '" + userEmail + "' not found in Regular Status. Check the email is added there exactly (lowercase, no spaces)." });
    }

    var result = "";
    var undoToken = "";
    if (["Active", "On Break", "Offline", "On Leave", "Weekoff"].indexOf(action) !== -1) {
      undoToken = createUndoSnapshot(role, userEmail, action);
    }
    if (action === "On Leave") {
      result = handleLeave(payload.reason, payload.startDate, payload.resumeDate, role, userEmail, payload.proofUrl || "");
    } else if (action === "Weekoff") {
      result = handleWeekoff(payload.day, userEmail);
    } else if (role === "teach") {
      result = handleTeacherAction(action, payload.subject, payload.student, userEmail);
    } else {
      result = handleAction(action, userEmail);
    }

    return buildJSONResponse({ status: "success", message: result, undoToken: undoToken });
  } catch (err) {
    // Full diagnostics returned to the client - remove `stack` once things are stable if you
    // don't want implementation details visible in the browser network tab.
    return buildJSONResponse({ status: "error", message: "Backend error: " + err.message, stack: err.stack });
  }
}

function buildJSONResponse(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(ContentService.MimeType.JSON);
}

// --- SMALL UTILS ---

function fmt(date, pattern) { return Utilities.formatDate(date, TZ, pattern); }
function todayStr(now) { return fmt(now, "dd/MM/yyyy"); }
function todayLong(now) { return fmt(now, "EEEE, d MMMM yyyy"); }
function monthKey(now) { return fmt(now, "MM-yyyy"); }
function monthLabel(now) { return fmt(now, "MMMM yyyy"); }
function weekKey(now) { return fmt(now, "yyyy-'W'w"); }
function startOfDay(date) {
  var d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}
function parseLocalDate(raw) {
  if (!raw) return null;
  var parts = String(raw).split("-");
  if (parts.length !== 3) return null;
  var d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  return isNaN(d.getTime()) ? null : startOfDay(d);
}

function parseState(raw, defaults) {
  if (!raw) return JSON.parse(JSON.stringify(defaults));
  try {
    var s = JSON.parse(raw);
    for (var k in defaults) if (!(k in s)) s[k] = defaults[k];
    return s;
  } catch (e) {
    return JSON.parse(JSON.stringify(defaults));
  }
}

function getOrCreateFolder(name) {
  var folders = DriveApp.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(name);
}

function uploadLeaveProof(base64Data, fileName, mimeType, employeeId) {
  if (!base64Data || !fileName || !mimeType) throw new Error("Missing proof file data.");
  var allowed = {
    "application/pdf": true,
    "image/jpeg": true,
    "image/png": true
  };
  if (!allowed[mimeType]) throw new Error("Only PDF, JPG, JPEG, and PNG files are allowed.");

  var bytes = Utilities.base64Decode(base64Data);
  if (bytes.length > 5 * 1024 * 1024) throw new Error("Proof file must be 5 MB or smaller.");

  var safeName = String(fileName).replace(/[\\/:*?"<>|]+/g, "_");
  var stampedName = fmt(new Date(), "yyyyMMdd_HHmmss") + "_" + employeeId + "_" + safeName;
  var blob = Utilities.newBlob(bytes, mimeType, stampedName);
  var folder = getOrCreateFolder(LEAVE_PROOF_FOLDER);
  var file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return file.getUrl();
}

function getOrCreateLeaveRecordsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(LEAVE_RECORDS);
  var headers = ["CreatedAt", "Role", "Email", "Name", "Reason", "LeaveStartDate", "ResumeWorkDate", "Status", "ProofDocumentURL"];
  if (!sheet) {
    sheet = ss.insertSheet(LEAVE_RECORDS);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight("bold").setBackground("#F1F5F9");
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, headers.length, 150);
  } else {
    var existing = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), headers.length)).getValues()[0];
    for (var i = 0; i < headers.length; i++) {
      if (!existing[i]) sheet.getRange(1, i + 1).setValue(headers[i]).setFontWeight("bold").setBackground("#F1F5F9");
    }
  }
  return sheet;
}

function appendLeaveRecord(role, email, name, reason, startDate, resumeDate, proofUrl) {
  var sheet = getOrCreateLeaveRecordsSheet();
  sheet.appendRow([
    new Date(),
    role === "teach" ? "Educator" : "Employee",
    email,
    name,
    reason || "",
    startDate,
    resumeDate,
    "On Leave",
    proofUrl || ""
  ]);
}

var CLASS_SESSION_HEADERS = ["SessionId", "TeacherEmail", "TeacherName", "Subject", "Student", "StartTime",
  "EndTime", "MaxEndTime", "Extended", "Status", "ActualEndTime", "DailyRow"];

function getOrCreateClassSessionsSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(CLASS_SESSIONS);
  if (!sheet) {
    sheet = ss.insertSheet(CLASS_SESSIONS);
    sheet.getRange(1, 1, 1, CLASS_SESSION_HEADERS.length).setValues([CLASS_SESSION_HEADERS]).setFontWeight("bold").setBackground("#F1F5F9");
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, CLASS_SESSION_HEADERS.length, 145);
  }
  return sheet;
}

function startClassSession(teacherEmail, teacherName, subject, student, dailyRow) {
  var sheet = getOrCreateClassSessionsSheet();
  var now = new Date();
  var end = new Date(now.getTime() + 60 * 60000);
  var maxEnd = new Date(now.getTime() + 90 * 60000);
  var sessionId = Utilities.getUuid();
  sheet.appendRow([sessionId, teacherEmail, teacherName, subject || "", student || "", now, end, maxEnd, false, "ongoing", "", dailyRow || ""]);
  return {
    id: sessionId,
    startTime: now.toISOString(),
    endTime: end.toISOString(),
    maxEndTime: maxEnd.toISOString(),
    extended: false,
    status: "ongoing"
  };
}

function findClassSessionRow(sessionId) {
  if (!sessionId) return null;
  var sheet = getOrCreateClassSessionsSheet();
  if (sheet.getLastRow() < 2) return null;
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, CLASS_SESSION_HEADERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]) === String(sessionId)) {
      return { sheet: sheet, row: i + 2, values: rows[i] };
    }
  }
  return null;
}

function classSessionFromState(state) {
  if (!state || !state.classSessionId) return null;
  var found = findClassSessionRow(state.classSessionId);
  if (!found) return null;
  var v = found.values;
  return {
    id: v[0],
    startTime: v[5] instanceof Date ? v[5].toISOString() : "",
    endTime: v[6] instanceof Date ? v[6].toISOString() : "",
    maxEndTime: v[7] instanceof Date ? v[7].toISOString() : "",
    extended: v[8] === true || String(v[8]).toLowerCase() === "true",
    status: v[9] || "",
    actualEndTime: v[10] instanceof Date ? v[10].toISOString() : ""
  };
}

function extendClassSession(sessionId, teacherEmail) {
  var found = findClassSessionRow(sessionId);
  if (!found) return "Class session not found.";
  var v = found.values;
  if (String(v[1]).toLowerCase().trim() !== teacherEmail && teacherEmail !== CEO_EMAIL.toLowerCase().trim()) {
    return "You can only extend your own class.";
  }
  if (String(v[9]).toLowerCase() !== "ongoing") return "Class session is already ended.";
  if (v[8] === true || String(v[8]).toLowerCase() === "true") return "Class already extended once.";
  found.sheet.getRange(found.row, 7).setValue(v[7]);
  found.sheet.getRange(found.row, 9).setValue(true);
  invalidateDashboardCache();
  return "Class extended by 30 minutes.";
}

function endClassSession(sessionId) {
  var found = findClassSessionRow(sessionId);
  if (!found) return;
  if (String(found.values[9]).toLowerCase() !== "ongoing") return;
  found.sheet.getRange(found.row, 10).setValue("ended");
  found.sheet.getRange(found.row, 11).setValue(new Date());
  invalidateDashboardCache();
}

function checkOverdueClasses() {
  var sheet = getOrCreateClassSessionsSheet();
  if (sheet.getLastRow() < 2) return;
  var now = new Date();
  var graceMs = 3 * 60000;
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, CLASS_SESSION_HEADERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    var status = String(rows[i][9] || "").toLowerCase();
    var extended = rows[i][8] === true || String(rows[i][8]).toLowerCase() === "true";
    var scheduledEndCell = extended ? rows[i][7] : rows[i][6];
    var scheduledEnd = coerceSheetDate_(scheduledEndCell);
    if (status === "ongoing" && scheduledEnd && !isNaN(scheduledEnd.getTime()) && now.getTime() > scheduledEnd.getTime() + graceMs) {
      forceEndTeacherClassSession(rows[i], i + 2, scheduledEnd);
    }
  }
}

function coerceSheetDate_(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  if (!value) return null;

  var text = String(value).trim();
  var direct = new Date(text);
  if (!isNaN(direct.getTime())) return direct;

  var match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!match) return null;

  return new Date(
    Number(match[3]),
    Number(match[2]) - 1,
    Number(match[1]),
    Number(match[4] || 0),
    Number(match[5] || 0),
    Number(match[6] || 0)
  );
}

function forceEndTeacherClassSession(sessionRow, sheetRow, scheduledEnd) {
  var sessionSheet = getOrCreateClassSessionsSheet();
  var sessionId = sessionRow[0];
  var teacherEmail = String(sessionRow[1] || "").toLowerCase().trim();
  var teacherName = sessionRow[2] || "";
  var dailyRow = Number(sessionRow[11] || 0);
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var statusSheet = ss.getSheetByName("Teacher Status");

  sessionSheet.getRange(sheetRow, 10).setValue("ended");
  sessionSheet.getRange(sheetRow, 11).setValue(scheduledEnd);

  if (!statusSheet || statusSheet.getLastRow() < 2) {
    invalidateDashboardCache();
    return;
  }

  var data = statusSheet.getRange(2, 1, statusSheet.getLastRow() - 1, 6).getValues();
  for (var i = 0; i < data.length; i++) {
    var rowEmail = data[i][0] ? data[i][0].toString().toLowerCase().trim() : "";
    if (rowEmail !== teacherEmail) continue;

    var status = data[i][2] || "Offline";
    var state = parseState(data[i][5], emptyTeachState());
    if (state.classSessionId && state.classSessionId !== sessionId) break;

    applyRollover(state, scheduledEnd, true);
    var rowStart = state.rowStartTime ? new Date(state.rowStartTime) : (sessionRow[5] instanceof Date ? sessionRow[5] : scheduledEnd);
    var totalMins = Math.max(0, Math.round((scheduledEnd.getTime() - rowStart.getTime()) / 60000));
    var alreadyCounted = Number(state.sessionAccumMins || 0);
    var additionalMins = Math.max(0, totalMins - alreadyCounted);
    if (status === "Active" || status === "On Break") {
      state.todayClassMins += additionalMins;
      state.weekClassMins += additionalMins;
      state.monthClassMins += additionalMins;
    }

    closeTeacherDailyRow(dailyRow || state.openDailyRow, state.rowStartTime || sessionRow[5], scheduledEnd, totalMins, state);
    state.sessionStart = null;
    state.breakStart = null;
    state.openDailyRow = null;
    state.classSessionId = "";
    state.rowStartTime = null;
    state.sessionAccumMins = 0;
    state.currentClassBreakRanges = [];

    statusSheet.getRange(i + 2, 3).setValue("Offline");
    statusSheet.getRange(i + 2, 4).setValue(scheduledEnd);
    statusSheet.getRange(i + 2, 5).clearContent();
    statusSheet.getRange(i + 2, 6).setValue(JSON.stringify(state));
    syncTeacherMonthly(teacherName || data[i][1], state, scheduledEnd);
    break;
  }

  invalidateDashboardCache();
}

function installClassSessionSafetyTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction && triggers[i].getHandlerFunction() === "checkOverdueClasses") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("checkOverdueClasses").timeBased().everyMinutes(5).create();
  return "Class session safety trigger installed for every 5 minutes.";
}

function emptyEmpState() {
  return { sessionStart: null, breakStart: null, todayDate: "", firstLoginToday: "", lastLogoutToday: "",
           todayWorkedMins: 0, todayBreakMins: 0, todayBreakRanges: [], remarksToday: "",
           onLeaveReason: "", onLeaveStart: null, onLeaveResume: null, onLeaveDays: 0, onLeaveProofUrl: "",
           monthKey: "", monthWorkedMins: 0, monthBreakMins: 0, monthLeaves: 0, monthWeekoffs: 0 };
}
function emptyTeachState() {
  return { sessionStart: null, breakStart: null, currentSubject: "", currentStudent: "", openDailyRow: null,
           rowStartTime: null, sessionAccumMins: 0, currentClassBreakRanges: [], classSessionId: "",
           // Set when leave is marked (handleLeave), read + cleared when the teacher resumes
           // (handleTeacherAction, On Leave -> Active branch) so we can write a "returned from
           // leave" remark instead of silently losing that context.
           onLeaveReason: "", onLeaveDays: 0, onLeaveStart: null, onLeaveResume: null, onLeaveProofUrl: "",
           todayDate: "", todayClassMins: 0, todayClassCount: 0, latestClassInfo: "No Class Today", todayBreakRanges: [],
           weekKey: "", weekClassMins: 0, weekClassCount: 0, monthKey: "", monthClassMins: 0, monthClassCount: 0, monthLeaves: 0 };
}

function applyRollover(state, now, isTeacher) {
  var td = todayStr(now), mk = monthKey(now);
  var monthChanged = state.monthKey !== mk;
  var dayChanged = state.todayDate !== td;

  if (dayChanged) {
    state.todayDate = td;
    state.todayBreakRanges = [];
    if (isTeacher) state.currentClassBreakRanges = [];
    if (isTeacher) { state.todayClassMins = 0; state.todayClassCount = 0; state.latestClassInfo = "No Class Today"; }
    else { state.todayWorkedMins = 0; state.todayBreakMins = 0; state.firstLoginToday = ""; state.lastLogoutToday = ""; state.remarksToday = ""; }
  }
  if (monthChanged) {
    state.monthKey = mk;
    state.monthLeaves = 0;
    if (isTeacher) { state.monthClassMins = 0; state.monthClassCount = 0; }
    else { state.monthWorkedMins = 0; state.monthBreakMins = 0; }
  }
  if (isTeacher) {
    var wk = weekKey(now);
    if (state.weekKey !== wk) { state.weekKey = wk; state.weekClassMins = 0; state.weekClassCount = 0; }
  }
  return monthChanged;
}

// --- ROLES / ROSTER ---

function getUserRoles(userEmail) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var roles = { isEmp: false, isTeach: false, isCEO: false };
  if (!userEmail) return roles;
  roles.isCEO = (userEmail === CEO_EMAIL.toLowerCase().trim());

  var empSheet = ss.getSheetByName("Regular Status");
  if (empSheet) {
    var d = empSheet.getDataRange().getValues();
    validateRosterEmails("Regular Status", d);
    for (var i = 1; i < d.length; i++) {
      if (d[i][0] && d[i][0].toString().toLowerCase().trim() === userEmail) { roles.isEmp = true; break; }
    }
  }
  var teachSheet = ss.getSheetByName("Teacher Status");
  if (teachSheet) {
    var d2 = teachSheet.getDataRange().getValues();
    validateRosterEmails("Teacher Status", d2);
    for (var i = 1; i < d2.length; i++) {
      if (d2[i][0] && d2[i][0].toString().toLowerCase().trim() === userEmail) { roles.isTeach = true; break; }
    }
  }
  return roles;
}

function validateRosterEmails(sheetName, rows) {
  var seen = {};
  for (var i = 1; i < rows.length; i++) {
    var original = rows[i][0] === null || rows[i][0] === undefined ? "" : String(rows[i][0]);
    var name = rows[i][1] || "";
    if (!original && !name) continue;
    var suggested = original.trim().toLowerCase().replace(/\s+/g, "");
    var issues = [];

    if (!original) issues.push("empty email field");
    if (original !== original.trim()) issues.push("leading/trailing spaces");
    if (/[A-Z]/.test(original)) issues.push("uppercase characters");
    if (original && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(original.trim())) issues.push("invalid email format");
    if (suggested) {
      if (seen[suggested]) issues.push("duplicate email entry; first seen on row " + seen[suggested]);
      else seen[suggested] = i + 1;
    }

    if (issues.length) {
      Logger.log([
        "WARNING: Invalid email formatting detected.",
        "Sheet: " + sheetName,
        "Row: " + (i + 1),
        "Name: " + name,
        "Original Email: " + original,
        "Suggested Email: " + suggested,
        "Issues: " + issues.join(", ")
      ].join("\n"));
    }
  }
}

// --- LEAVE EXPIRY (shared by both rosters) ---

// If someone is "On Leave" and their stored LeaveEndDate has passed, flip them back to
// "Offline" so the dashboard doesn't show them on leave forever. Returns true if it changed
// anything (caller uses this to know whether to re-read currentStatus).
function expireLeaveIfDue(sheet, rowIndex, currentStatus, leaveEndCell, now, state) {
  if (currentStatus !== "On Leave") return false;
  if (!leaveEndCell) return false;
  var endDate = (leaveEndCell instanceof Date) ? leaveEndCell : new Date(leaveEndCell);
  if (isNaN(endDate.getTime())) return false;
  if (now.getTime() <= endDate.getTime()) return false;

  sheet.getRange(rowIndex, 3).setValue("Offline");
  sheet.getRange(rowIndex, 5).clearContent();
  if (state) state.leaveCompletedNormally = true;
  return true;
}

// --- EMPLOYEE FLOW ---

function handleAction(action, userEmail) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var statusSheet = ss.getSheetByName("Regular Status");
    if (!statusSheet) return "Error: 'Regular Status' sheet not found.";

    var now = new Date();
    var data = statusSheet.getDataRange().getValues();
    var userRow = -1, userName = "", currentStatus = "", state = emptyEmpState();

    for (var i = 1; i < data.length; i++) {
      if (data[i][0] && data[i][0].toString().toLowerCase().trim() === userEmail) {
        userRow = i + 1;
        userName = data[i][1];
        currentStatus = data[i][2] || "Offline";
        state = parseState(data[i][5], emptyEmpState());

        if (expireLeaveIfDue(statusSheet, userRow, currentStatus, data[i][4], now, state)) {
          currentStatus = "Offline";
        }
        break;
      }
    }
    if (userRow === -1) return "Error: Unauthorized.";
    if (currentStatus === "On Leave" && action === "Active") {
      return createResumeRequest("emp", userEmail, userName, state);
    }
    if (currentStatus === "Offline" && action === "On Break") return "Please Login first.";
    if (currentStatus === action) return "You are already " + action;

    applyRollover(state, now, false);

    if (action === "Active") {
      if (!state.firstLoginToday) state.firstLoginToday = fmt(now, "HH:mm");
      if (state.leaveCompletedNormally) {
        state.remarksToday = "Returned from leave (completed)";
        state.leaveCompletedNormally = false;
      }
      if (currentStatus === "On Break" && state.breakStart) {
        var brStart = new Date(state.breakStart);
        var brMins = Math.round((now - brStart) / 60000);
        state.todayBreakMins += brMins;
        state.monthBreakMins += brMins;
        state.todayBreakRanges.push(fmt(brStart, "HH:mm") + "-" + fmt(now, "HH:mm"));
        state.breakStart = null;
      } else if (currentStatus === "Offline" && state.lastLogoutToday) {
        // Same-day return after a logout: fold into remarks instead of a new row.
        state.remarksToday = (state.remarksToday ? state.remarksToday + " | " : "") +
          "Logged out at " + state.lastLogoutToday + ", logged in again at " + fmt(now, "HH:mm");
        state.lastLogoutToday = "";
      }
      state.sessionStart = now.toISOString();
    } else if (action === "On Break") {
      if (state.sessionStart) {
        var wMins = Math.round((now - new Date(state.sessionStart)) / 60000);
        state.todayWorkedMins += wMins;
        state.monthWorkedMins += wMins;
        state.sessionStart = null;
      }
      state.breakStart = now.toISOString();
    } else if (action === "Offline") {
      if (state.sessionStart) {
        var wMins2 = Math.round((now - new Date(state.sessionStart)) / 60000);
        state.todayWorkedMins += wMins2;
        state.monthWorkedMins += wMins2;
        state.sessionStart = null;
      }
      state.lastLogoutToday = fmt(now, "HH:mm");
    }

    statusSheet.getRange(userRow, 3).setValue(action);
    statusSheet.getRange(userRow, 4).setValue(now);
    statusSheet.getRange(userRow, 5).clearContent();
    statusSheet.getRange(userRow, 6).setValue(JSON.stringify(state));

    syncEmpDaily(userName, state, now);
    syncEmpMonthly(userName, state, now);
    if (action === "Active" && currentStatus === "Offline") {
      pushAdminNotification(userName, "logged in.", "emp", "Login", now);
    } else if (action === "Offline") {
      pushAdminNotification(userName, "logged out.", "emp", "Logout", now);
    }
    invalidateDashboardCache();
    return "Success: " + action;
  } finally {
    lock.releaseLock();
  }
}

function handleLeave(reason, startDateRaw, resumeDateRaw, role, userEmail, proofUrl) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var now = new Date();
    var startDate = parseLocalDate(startDateRaw) || startOfDay(now);
    var resumeDate = parseLocalDate(resumeDateRaw);
    if (!resumeDate) return "Choose the date you will resume work.";
    if (resumeDate.getTime() <= startDate.getTime()) return "Resume date must be after the leave start date.";
    var numDays = Math.max(1, Math.round((resumeDate.getTime() - startDate.getTime()) / 86400000));
    var endDate = new Date(resumeDate.getTime() - 1);

    var sheetName = role === 'emp' ? "Regular Status" : "Teacher Status";
    var statusSheet = ss.getSheetByName(sheetName);
    if (!statusSheet) return "Error: '" + sheetName + "' sheet not found.";

    var data = statusSheet.getDataRange().getValues();
    var userRow = -1, userName = "", currentStatus = "", state;

    for (var i = 1; i < data.length; i++) {
      if (data[i][0] && data[i][0].toString().toLowerCase().trim() === userEmail) {
        userRow = i + 1; userName = data[i][1];
        currentStatus = data[i][2] || "Offline";
        state = parseState(data[i][5], role === 'emp' ? emptyEmpState() : emptyTeachState());

        if (expireLeaveIfDue(statusSheet, userRow, currentStatus, data[i][4], now, state)) {
          currentStatus = "Offline";
        }
        break;
      }
    }
    if (userRow === -1) return "Error: Unauthorized.";

    // Gap fix #1: don't let an already-on-leave person re-mark leave and inflate monthLeaves
    // every time they click the button again.
    if (currentStatus === "On Leave") {
      return "Already marked On Leave through " + fmt(new Date(data[userRow - 1][4]), "d MMM, HH:mm") + ".";
    }

    applyRollover(state, now, role === 'teach');
    state.monthLeaves += numDays;
    state.sessionStart = null;
    state.breakStart = null;
    state.onLeaveReason = reason;
    state.onLeaveDays = numDays;
    state.onLeaveStart = startDate.toISOString();
    state.onLeaveResume = resumeDate.toISOString();
    state.onLeaveProofUrl = proofUrl || "";

    statusSheet.getRange(userRow, 3).setValue("On Leave");
    statusSheet.getRange(userRow, 4).setValue(now);
    statusSheet.getRange(userRow, 5).setValue(endDate);
    statusSheet.getRange(userRow, 6).setValue(JSON.stringify(state));

    if (role === 'emp') {
      state.remarksToday = "On Leave: " + reason + " (" + fmt(startDate, "d MMM") + " to " + fmt(resumeDate, "d MMM") + ")";
      syncEmpDaily(userName, state, now);
      syncEmpMonthly(userName, state, now);
    } else {
      appendTeacherLeaveRow(userName, now, reason, numDays, state);
      syncTeacherMonthly(userName, state, now);
    }

    appendLeaveRecord(role, userEmail, userName, reason, startDate, resumeDate, proofUrl || "");
    invalidateDashboardCache();
    return "Leave marked until " + fmt(resumeDate, "d MMM yyyy") + ".";
  } finally {
    lock.releaseLock();
  }
}

function handleWeekoff(day, userEmail) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var statusSheet = ss.getSheetByName("Regular Status");
    if (!statusSheet) return "Error: 'Regular Status' sheet not found.";

    var now = new Date();
    var target = startOfDay(now);
    if (day === "tomorrow") target = new Date(target.getTime() + 86400000);

    var data = statusSheet.getDataRange().getValues();
    var userRow = -1, userName = "", state = emptyEmpState();
    for (var i = 1; i < data.length; i++) {
      if (data[i][0] && data[i][0].toString().toLowerCase().trim() === userEmail) {
        userRow = i + 1;
        userName = data[i][1];
        state = parseState(data[i][5], emptyEmpState());
        break;
      }
    }
    if (userRow === -1) return "Error: Unauthorized.";

    applyRollover(state, now, false);
    state.sessionStart = null;
    state.breakStart = null;
    state.monthWeekoffs = (state.monthWeekoffs || 0) + 1;
    state.remarksToday = "Weekoff marked for " + todayLong(target);

    statusSheet.getRange(userRow, 3).setValue("Weekoff");
    statusSheet.getRange(userRow, 4).setValue(now);
    statusSheet.getRange(userRow, 5).clearContent();
    statusSheet.getRange(userRow, 6).setValue(JSON.stringify(state));

    syncEmpMonthly(userName, state, now);
    invalidateDashboardCache();
    return "Weekoff marked for " + todayLong(target) + ".";
  } finally {
    lock.releaseLock();
  }
}

// --- TEACHER FLOW ---

function handleTeacherAction(action, subject, student, userEmail) {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var statusSheet = ss.getSheetByName("Teacher Status");
    if (!statusSheet) return "Error: 'Teacher Status' sheet not found.";

    var now = new Date();
    var data = statusSheet.getDataRange().getValues();
    var userRow = -1, userName = "", currentStatus = "", state = emptyTeachState();

    for (var i = 1; i < data.length; i++) {
      if (data[i][0] && data[i][0].toString().toLowerCase().trim() === userEmail) {
        userRow = i + 1;
        userName = data[i][1];
        currentStatus = data[i][2] || "Offline";
        state = parseState(data[i][5], emptyTeachState());

        if (expireLeaveIfDue(statusSheet, userRow, currentStatus, data[i][4], now, state)) {
          currentStatus = "Offline";
        }
        break;
      }
    }
    if (userRow === -1) return "Error: Unauthorized Educator.";
    if (currentStatus === "Offline" && action === "On Break") return "Please Start Class first.";
    if (currentStatus === "On Break" && action === "Offline") return "Class Over before logging out.";
    if (currentStatus === "On Leave" && action === "Active") {
      return createResumeRequest("teach", userEmail, userName, state);
    }
    if (currentStatus === "On Leave" && action !== "Active") return "You're on leave - tap Request Resume first.";
    if (currentStatus === action) return "You are already " + action;

    applyRollover(state, now, true);

    if (action === "Active") {
      if (currentStatus === "On Break" && state.breakStart) {
        var brStart = new Date(state.breakStart);
        var breakRange = fmt(brStart, "HH:mm") + "-" + fmt(now, "HH:mm");
        state.todayBreakRanges.push(breakRange);
        state.currentClassBreakRanges = state.currentClassBreakRanges || [];
        state.currentClassBreakRanges.push(breakRange);
        state.breakStart = null;
      }
      state.sessionStart = now.toISOString();
      state.currentSubject = subject || state.currentSubject || "";
      state.currentStudent = student || state.currentStudent || "";
      state.latestClassInfo = (state.currentSubject && state.currentStudent)
        ? ("Class: " + state.currentSubject + " | Student: " + state.currentStudent) : "Class in progress";

      // BUG FIXED HERE: "On Leave" used to fall through to the break-resume branch below, which
      // calls updateOpenTeacherDailyRow(state.openDailyRow, ...) - but openDailyRow is null after
      // leave (there was no open class), so that call silently did nothing. Net effect: resuming
      // from leave flipped the status to Active with no row ever written, and then the teacher's
      // actual "Start Class" click was rejected with "You are already Active" since the status
      // was already Active from the no-op resume. Treating On Leave the same as Offline (both are
      // "fresh start" states) fixes this - AND we attach a remark noting the return from leave.
      var isFreshStart = (currentStatus === "Offline" || currentStatus === "On Leave");

      if (isFreshStart) {
        state.todayClassCount += 1;
        state.weekClassCount += 1;
        state.monthClassCount += 1;
        state.sessionAccumMins = 0;
        state.currentClassBreakRanges = [];
        state.rowStartTime = now.toISOString();

        var returnRemark = "";
        if (state.leaveCompletedNormally) {
          returnRemark = "Returned from leave (completed)";
          state.leaveCompletedNormally = false;
        } else if (currentStatus === "On Leave" && state.onLeaveStart) {
          var leaveStart = new Date(state.onLeaveStart);
          var daysTaken = Math.max(1, Math.round((now - leaveStart) / (24 * 60 * 60 * 1000)));
          var early = daysTaken < state.onLeaveDays;
          returnRemark = "Returned from leave" + (early ? " early" : "") + ": marked " +
            state.onLeaveDays + " Day/s (" + (state.onLeaveReason || "no reason given") + "), back after " +
            daysTaken + " day" + (daysTaken === 1 ? "" : "s") + ".";
        }
        // Leave bookkeeping is done with regardless of outcome - clear it so a future resume
        // doesn't re-attach this same remark to an unrelated later class.
        state.onLeaveReason = ""; state.onLeaveDays = 0; state.onLeaveStart = null;

        state.openDailyRow = appendTeacherDailyRow(userName, state, now, returnRemark);
        var classSession = startClassSession(userEmail, userName, state.currentSubject, state.currentStudent, state.openDailyRow);
        state.classSessionId = classSession.id;
      } else {
        // Resuming the SAME class after a break: keep writing into the row that's already
        // open instead of starting a new one, so one class = one row even with breaks in it.
        updateOpenTeacherDailyRow(state.openDailyRow, state, now, /*stillOpen*/ true);
      }

    } else if (action === "On Break" || action === "Offline") {
      if (state.sessionStart) {
        var mins = Math.round((now - new Date(state.sessionStart)) / 60000);
        state.todayClassMins += mins;
        state.weekClassMins += mins;
        state.monthClassMins += mins;
        state.sessionAccumMins += mins;
        state.sessionStart = null;
      }
      if (action === "Offline") {
        closeTeacherDailyRow(state.openDailyRow, state.rowStartTime, now, state.sessionAccumMins, state);
        endClassSession(state.classSessionId);
        state.openDailyRow = null;
        state.classSessionId = "";
        state.rowStartTime = null;
        state.sessionAccumMins = 0;
        state.currentClassBreakRanges = [];
      } else {
        state.breakStart = now.toISOString();
        // Keep the row open but show progress-so-far, so it never looks like two rows for one class.
        updateOpenTeacherDailyRow(state.openDailyRow, state, now, /*stillOpen*/ true);
      }
    }

    statusSheet.getRange(userRow, 3).setValue(action);
    statusSheet.getRange(userRow, 4).setValue(now);
    statusSheet.getRange(userRow, 5).clearContent();
    statusSheet.getRange(userRow, 6).setValue(JSON.stringify(state));

    syncTeacherMonthly(userName, state, now);
    if (action === "Active" && (currentStatus === "Offline" || currentStatus === "On Leave")) {
      pushAdminNotification(userName, "logged in.", "teach", "Login", now);
    } else if (action === "Offline") {
      pushAdminNotification(userName, "logged out.", "teach", "Logout", now);
    }
    invalidateDashboardCache();
    return "Success: " + action;
  } finally {
    lock.releaseLock();
  }
}

// --- LIVE DASHBOARD (cached, self-healing) ---

function getLiveDashboard() {
  try {
    getOrCreateTrackerSheet(EMP_DAILY, EMP_DAILY_HEADERS);
    getOrCreateTrackerSheet(EMP_MONTHLY, EMP_MONTHLY_HEADERS);
    getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS);
    getOrCreateTrackerSheet(TEACH_MONTHLY, TEACH_MONTHLY_HEADERS);
  } catch (err) {
    Logger.log("Tracker self-heal non-fatal error: " + err.message);
  }

  var cache = CacheService.getScriptCache();
  var cached = cache.get(DASHBOARD_CACHE_KEY);
  if (cached) return annotateDashboardWithPending(JSON.parse(cached));

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var dashboard = [];
  var now = new Date();

  var sheetEmp = ss.getSheetByName("Regular Status");
  if (sheetEmp && sheetEmp.getLastRow() >= 2) {
    var dataEmp = sheetEmp.getRange(2, 1, sheetEmp.getLastRow() - 1, 6).getValues();
    validateRosterEmails("Regular Status", [["Email", "Name"]].concat(dataEmp));
    for (var i = 0; i < dataEmp.length; i++) {
      if (dataEmp[i][1]) {
        var status = dataEmp[i][2] || "Offline";
        var empState = parseState(dataEmp[i][5], emptyEmpState());
        if (expireLeaveIfDue(sheetEmp, i + 2, status, dataEmp[i][4], now, empState)) {
          status = "Offline";
          sheetEmp.getRange(i + 2, 6).setValue(JSON.stringify(empState));
        }
        dashboard.push({
          name: dataEmp[i][1],
          status: status,
          email: dataEmp[i][0].toString().toLowerCase().trim(),
          role: 'emp',
          leaveReason: empState.onLeaveReason || "",
          leaveStart: empState.onLeaveStart || "",
          leaveResume: empState.onLeaveResume || "",
          leaveEnd: dataEmp[i][4] ? new Date(dataEmp[i][4]).toISOString() : "",
          proofUrl: empState.onLeaveProofUrl || ""
        });
      }
    }
  }
  var sheetTeach = ss.getSheetByName("Teacher Status");
  if (sheetTeach && sheetTeach.getLastRow() >= 2) {
    var dataTeach = sheetTeach.getRange(2, 1, sheetTeach.getLastRow() - 1, 6).getValues();
    validateRosterEmails("Teacher Status", [["Email", "Name"]].concat(dataTeach));
    for (var i = 0; i < dataTeach.length; i++) {
      if (dataTeach[i][1]) {
        var statusT = dataTeach[i][2] || "Offline";
        var teachState = parseState(dataTeach[i][5], emptyTeachState());
        if (expireLeaveIfDue(sheetTeach, i + 2, statusT, dataTeach[i][4], now, teachState)) {
          statusT = "Offline";
          sheetTeach.getRange(i + 2, 6).setValue(JSON.stringify(teachState));
        }
        dashboard.push({
          name: dataTeach[i][1],
          status: statusT,
          email: dataTeach[i][0].toString().toLowerCase().trim(),
          role: 'teach',
          leaveReason: teachState.onLeaveReason || "",
          leaveStart: teachState.onLeaveStart || "",
          leaveResume: teachState.onLeaveResume || "",
          leaveEnd: dataTeach[i][4] ? new Date(dataTeach[i][4]).toISOString() : "",
          proofUrl: teachState.onLeaveProofUrl || "",
          classSession: classSessionFromState(teachState)
        });
      }
    }
  }

  cache.put(DASHBOARD_CACHE_KEY, JSON.stringify(dashboard), DASHBOARD_CACHE_TTL_SEC);
  return annotateDashboardWithPending(dashboard);
}
function invalidateDashboardCache() { CacheService.getScriptCache().remove(DASHBOARD_CACHE_KEY); }

// --- UNDO + DAILY SUMMARY ---

function createUndoSnapshot(role, userEmail, action) {
  cleanupExpiredUndoSnapshots();

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = role === "teach" ? "Teacher Status" : "Regular Status";
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return "";

  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
  for (var i = 0; i < data.length; i++) {
    if (data[i][0] && data[i][0].toString().toLowerCase().trim() === userEmail) {
      var token = Utilities.getUuid();
      var snapshot = {
        email: userEmail,
        role: role,
        action: action,
        sheetName: sheetName,
        row: i + 2,
        values: data[i],
        createdAt: new Date().getTime()
      };
      try {
        PropertiesService.getScriptProperties().setProperty(UNDO_PREFIX + token, JSON.stringify(snapshot));
        return token;
      } catch (err) {
        console.warn("Undo snapshot skipped because property storage is full: " + err.message);
        cleanupExpiredUndoSnapshots(true);
        return "";
      }
    }
  }
  return "";
}

function cleanupExpiredUndoSnapshots(forceAll) {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var now = new Date().getTime();
  var keysToDelete = [];

  Object.keys(all).forEach(function (key) {
    if (key.indexOf(UNDO_PREFIX) !== 0) return;
    if (forceAll) {
      keysToDelete.push(key);
      return;
    }

    try {
      var snapshot = JSON.parse(all[key]);
      var age = now - Number(snapshot.createdAt || 0);
      if (age > UNDO_TTL_MS) keysToDelete.push(key);
    } catch (err) {
      keysToDelete.push(key);
    }
  });

  keysToDelete.forEach(function (key) {
    props.deleteProperty(key);
  });

  return keysToDelete.length;
}

function cleanupAezLiveProperties() {
  var removed = cleanupExpiredUndoSnapshots(true);
  var props = PropertiesService.getScriptProperties();
  var notifications = getQueueObject(ADMIN_NOTIF_KEY);
  if (notifications.length > ADMIN_NOTIF_LIMIT) {
    setQueueObject(ADMIN_NOTIF_KEY, notifications.slice(notifications.length - ADMIN_NOTIF_LIMIT));
  }
  return "Cleanup complete. Removed " + removed + " undo snapshots. Script properties now: " + Object.keys(props.getProperties()).length;
}

function undoRecentAction(token, userEmail) {
  if (!token) return "Undo window expired.";
  var props = PropertiesService.getScriptProperties();
  var key = UNDO_PREFIX + token;
  var raw = props.getProperty(key);
  if (!raw) return "Undo window expired.";

  var snapshot = JSON.parse(raw);
  props.deleteProperty(key);
  if (snapshot.email !== userEmail) return "Undo is not available for this action.";
  if (new Date().getTime() - Number(snapshot.createdAt || 0) > 10000) return "Undo window expired.";

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(snapshot.sheetName);
  if (!sheet) return "Undo failed: roster sheet not found.";
  sheet.getRange(snapshot.row, 1, 1, 6).setValues([snapshot.values]);

  var name = snapshot.values[1];
  var state = parseState(snapshot.values[5], snapshot.role === "teach" ? emptyTeachState() : emptyEmpState());
  var now = new Date();
  if (snapshot.role === "teach") {
    syncTeacherMonthly(name, state, now);
  } else {
    syncEmpDaily(name, state, now);
    syncEmpMonthly(name, state, now);
  }
  invalidateDashboardCache();
  return "Action undone.";
}

function buildDashboardStats(dashboard) {
  var stats = {
    emp: { total: 0, active: 0, breakCount: 0, leave: 0, offline: 0 },
    teach: { total: 0, active: 0, breakCount: 0, leave: 0, offline: 0 },
    empLeaveNames: [],
    teachLeaveNames: []
  };
  dashboard.forEach(function (u) {
    var bucket = u.role === "teach" ? stats.teach : stats.emp;
    bucket.total++;
    if (u.status === "Active") bucket.active++;
    else if (u.status === "On Break") bucket.breakCount++;
    else if (u.status === "On Leave") {
      bucket.leave++;
      if (u.role === "teach") stats.teachLeaveNames.push(u.name);
      else stats.empLeaveNames.push(u.name);
    } else bucket.offline++;
  });
  return stats;
}

function getTodayLoginLogoutCounts() {
  var notes = getQueueObject(ADMIN_NOTIF_KEY);
  var today = todayStr(new Date());
  var counts = { login: 0, logout: 0 };
  notes.forEach(function (n) {
    if (!n.createdAt) return;
    if (todayStr(new Date(n.createdAt)) !== today) return;
    if (n.eventType === "Login") counts.login++;
    if (n.eventType === "Logout") counts.logout++;
  });
  return counts;
}

function getTeacherTodayTotals() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(TEACH_MONTHLY);
  var totals = { classes: 0, mins: 0 };
  if (!sheet || sheet.getLastRow() < 3) return totals;
  var today = todayLong(new Date());
  var rows = sheet.getRange(3, 1, sheet.getLastRow() - 2, TEACH_MONTHLY_HEADERS.length).getValues();
  rows.forEach(function (r) {
    if (cellToLongDateLabel(r[1]) !== today) return;
    totals.classes += Number(r[2] || 0);
    totals.mins += Number(r[3] || 0);
  });
  return totals;
}

function getDailySummaryRecipients() {
  var seen = {};
  return (DAILY_SUMMARY_EMAILS || [CEO_EMAIL]).map(function (email) {
    return String(email || "").toLowerCase().trim();
  }).filter(function (email) {
    if (!email || seen[email]) return false;
    seen[email] = true;
    return true;
  });
}

function sendDailySummaryEmail() {
  var dashboard = getLiveDashboard();
  var stats = buildDashboardStats(dashboard);
  var attendance = getTodayLoginLogoutCounts();
  var teaching = getTeacherTodayTotals();
  var leaveNames = stats.empLeaveNames.concat(stats.teachLeaveNames);
  var body = [
    "Daily Operations Summary",
    "",
    "Date: " + todayLong(new Date()),
    "",
    "Employees",
    "Total: " + stats.emp.total,
    "Active: " + stats.emp.active,
    "Break: " + stats.emp.breakCount,
    "Leave: " + stats.emp.leave,
    "Offline: " + stats.emp.offline,
    "",
    "Teachers",
    "Total: " + stats.teach.total,
    "Active: " + stats.teach.active,
    "Break: " + stats.teach.breakCount,
    "Leave: " + stats.teach.leave,
    "Offline: " + stats.teach.offline,
    "Classes Conducted: " + teaching.classes,
    "Teaching Hours: " + round2(teaching.mins / 60),
    "",
    "Attendance",
    "Total Login Count: " + attendance.login,
    "Total Logout Count: " + attendance.logout,
    "",
    "People on Leave",
    leaveNames.length ? leaveNames.join("\n") : "None",
    "",
    "Generated Automatically by AEZ Live"
  ].join("\n");

  var recipients = getDailySummaryRecipients();
  MailApp.sendEmail(recipients.join(","), "AEZ Live Daily Operations Summary - " + todayStr(new Date()), body);
  Logger.log("Daily summary sent to: " + recipients.join(", "));
  return "Daily summary sent to " + recipients.join(", ") + ".";
}

function installDailySummaryTrigger() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction && triggers[i].getHandlerFunction() === "sendDailySummaryEmail") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("sendDailySummaryEmail").timeBased().everyDays(1).atHour(23).nearMinute(50).create();
  return "Daily summary trigger installed for around 11:50 PM.";
}

function debugDailySummarySetup() {
  var triggers = ScriptApp.getProjectTriggers();
  var dailyTriggers = [];
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction && triggers[i].getHandlerFunction() === "sendDailySummaryEmail") {
      dailyTriggers.push({
        handler: triggers[i].getHandlerFunction(),
        eventType: String(triggers[i].getEventType && triggers[i].getEventType()),
        source: String(triggers[i].getTriggerSource && triggers[i].getTriggerSource())
      });
    }
  }
  var message = [
    "Daily summary recipients: " + getDailySummaryRecipients().join(", "),
    "Daily summary trigger count: " + dailyTriggers.length,
    dailyTriggers.length ? JSON.stringify(dailyTriggers) : "No daily summary trigger installed. Run installDailySummaryTrigger()."
  ].join("\n");
  Logger.log(message);
  return message;
}

// --- ADMIN APPROVAL QUEUE ---

function annotateDashboardWithPending(dashboard) {
  var queue = getPendingAdminRequests();
  var pending = {};
  queue.forEach(function (req) {
    pending[req.role + "|" + req.email] = true;
  });
  return dashboard.map(function (user) {
    user.pendingResume = !!pending[user.role + "|" + user.email];
    return user;
  });
}

function getQueueObject(key) {
  var raw = PropertiesService.getScriptProperties().getProperty(key);
  if (!raw) return [];
  try {
    var parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function setQueueObject(key, value) {
  try {
    PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(value || []));
  } catch (err) {
    cleanupExpiredUndoSnapshots(true);
    var compact = Array.isArray(value) ? value.slice(Math.max(0, value.length - 10)) : [];
    PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(compact));
  }
}

function getPendingAdminRequests() {
  return getQueueObject(ADMIN_QUEUE_KEY);
}

function getAdminNotifications(lastId) {
  var notifications = getQueueObject(ADMIN_NOTIF_KEY);
  return notifications.filter(function (n) { return Number(n.id || 0) > lastId; });
}

function pushAdminNotification(name, message, role, eventType, when) {
  var notifications = getQueueObject(ADMIN_NOTIF_KEY);
  var nextId = notifications.length ? Number(notifications[notifications.length - 1].id || 0) + 1 : 1;
  var createdAt = when || new Date();
  notifications.push({
    id: nextId,
    name: name,
    role: role || "",
    eventType: eventType || "",
    action: message,
    message: message,
    createdAt: createdAt.toISOString(),
    timestamp: fmt(createdAt, "hh:mm a")
  });
  if (notifications.length > ADMIN_NOTIF_LIMIT) notifications = notifications.slice(notifications.length - ADMIN_NOTIF_LIMIT);
  setQueueObject(ADMIN_NOTIF_KEY, notifications);
}

function createResumeRequest(role, userEmail, userName, state) {
  var queue = getPendingAdminRequests();
  var existing = queue.some(function (req) {
    return req.email === userEmail && req.role === role;
  });
  if (existing) return "Resume request already sent. Please wait for admin approval.";

  var req = {
    id: Utilities.getUuid(),
    role: role,
    email: userEmail,
    name: userName,
    reason: state.onLeaveReason || "",
    leaveStart: state.onLeaveStart || "",
    resumeDate: state.onLeaveResume || "",
    requestedAt: new Date().toISOString()
  };
  queue.push(req);
  setQueueObject(ADMIN_QUEUE_KEY, queue);
  pushAdminNotification(userName, "requested early resume approval");
  invalidateDashboardCache();
  return "Resume request sent. Admin will allow or deny it.";
}

function handleAdminResumeDecision(requestId, decision) {
  var queue = getPendingAdminRequests();
  var found = null;
  var remaining = [];
  for (var i = 0; i < queue.length; i++) {
    if (queue[i].id === requestId) found = queue[i];
    else remaining.push(queue[i]);
  }
  if (!found) return "This request is no longer pending.";
  setQueueObject(ADMIN_QUEUE_KEY, remaining);

  if (decision !== "approve") {
    pushAdminNotification(found.name, "resume request denied");
    invalidateDashboardCache();
    return "Resume request denied. They can request again if needed.";
  }

  var result = approveEarlyResume(found);
  pushAdminNotification(found.name, "resume request approved");
  invalidateDashboardCache();
  return result;
}

function approveEarlyResume(req) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheetName = req.role === "teach" ? "Teacher Status" : "Regular Status";
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return "Roster sheet not found.";

  var now = new Date();
  var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
  for (var i = 0; i < data.length; i++) {
    if (data[i][0] && data[i][0].toString().toLowerCase().trim() === req.email) {
      var row = i + 2;
      var name = data[i][1];
      var state = parseState(data[i][5], req.role === "teach" ? emptyTeachState() : emptyEmpState());
      var remark = "Returned from leave (admin-approved early return)";

      if (req.role === "teach") {
        state.onLeaveReason = ""; state.onLeaveDays = 0; state.onLeaveStart = null; state.onLeaveResume = null;
        sheet.getRange(row, 3).setValue("Offline");
        sheet.getRange(row, 4).setValue(now);
        sheet.getRange(row, 5).clearContent();
        sheet.getRange(row, 6).setValue(JSON.stringify(state));
        appendTeacherLeaveRow(name, now, "Returned from leave (admin-approved early return)", 0, state);
        syncTeacherMonthly(name, state, now);
        return "Teacher resume approved. They can start class now.";
      }

      applyRollover(state, now, false);
      state.firstLoginToday = state.firstLoginToday || fmt(now, "HH:mm");
      state.sessionStart = now.toISOString();
      state.breakStart = null;
      state.remarksToday = remark;
      state.onLeaveReason = ""; state.onLeaveDays = 0; state.onLeaveStart = null; state.onLeaveResume = null;
      sheet.getRange(row, 3).setValue("Active");
      sheet.getRange(row, 4).setValue(now);
      sheet.getRange(row, 5).clearContent();
      sheet.getRange(row, 6).setValue(JSON.stringify(state));
      syncEmpDaily(name, state, now);
      syncEmpMonthly(name, state, now);
      return "Employee resume approved and marked Active.";
    }
  }
  return "User not found.";
}

// --- TRACKER SHEETS ---

var EMP_DAILY_HEADERS = ["DATE / DAY", "EMPLOYEE", "LOGGED IN", "LOGGED OUT", "WORKING MINS (TODAY)",
                          "BREAK MINS (TODAY)", "BREAK TIMES (TODAY)", "REMARKS"];
var EMP_MONTHLY_HEADERS = ["EMPLOYEE", "TTL BREAK (MONTH) in hrs", "TTL BREAK (TODAY) in mins", "DATE / DAY",
                            "WORKING MINS (TODAY)", "WORKING HRS (MONTH)", "TOTAL LEAVES (MONTH)", "WEEKOFFS (MONTH)",
                            "BREAK TIMES (TODAY)"];

// Daily = the raw session-by-session log: what class, with whom, when, for how long.
var TEACH_DAILY_HEADERS = ["DATE / DAY", "TEACHER", "SUBJECT", "STUDENT", "SESSION TIME",
                           "CLASS DURATION (MINS)", "BREAK TIMES (THIS CLASS)", "REMARKS"];
// Monthly = one continuously-updated summary row per teacher: counts + totals at day/week/month level.
var TEACH_MONTHLY_HEADERS = ["TEACHER", "DATE / DAY", "CLASSES TODAY", "CLASS MINS TODAY",
                             "CLASSES THIS WEEK", "CLASS MINS THIS WEEK", "CLASSES THIS MONTH",
                             "CLASS MINS THIS MONTH", "TOTAL LEAVES (MONTH)"];

function getOrCreateTrackerSheet(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (sheet) { ensureBanner(sheet, headers); return sheet; }

  sheet = ss.insertSheet(name);
  try {
    sheet.getRange(1, 1, 1, headers.length).merge().setFontWeight("bold").setBackground("#0D9488")
      .setFontColor("#FFFFFF").setHorizontalAlignment("center").setValue(monthLabel(new Date()));
    sheet.getRange(2, 1, 1, headers.length).setValues([headers]).setFontWeight("bold").setBackground("#F1F5F9");
    sheet.setFrozenRows(2);
    sheet.setColumnWidths(1, headers.length, 140);
  } catch (err) {
    Logger.log("getOrCreateTrackerSheet formatting non-fatal error: " + err.message);
  }
  return sheet;
}

// FOR FUTURE CLAUDE SESSIONS: if you ever add another column to EMP_DAILY_HEADERS or
// TEACH_DAILY_HEADERS (like REMARKS was just added to Teacher), sheets created BEFORE that
// change still have the old, narrower header row and a banner merged only across the old width.
// Without this migration step, ensureBanner's merge() fights with that stale merge and you get
// exactly the bug from the screenshot: a second orphaned "July 2026" label appearing in the new
// column, separate from the main banner. This runs every time ensureBanner runs, so it's a no-op
// once a sheet is already at the current width.
function migrateHeaderWidth(sheet, headers) {
  var existingHeaderRow = sheet.getRange(2, 1, 1, headers.length).getValues()[0];
  for (var i = 0; i < headers.length; i++) {
    if (!existingHeaderRow[i] || existingHeaderRow[i].toString().trim() !== headers[i]) {
      sheet.getRange(2, i + 1).setValue(headers[i]).setFontWeight("bold").setBackground("#F1F5F9");
    }
  }
}

function ensureBanner(sheet, headers) {
  try {
    migrateHeaderWidth(sheet, headers);

    var label = monthLabel(new Date());
    var bannerRange = sheet.getRange(1, 1, 1, headers.length);
    var merges = bannerRange.getMergedRanges();
    var alreadyCorrect = merges.length === 1 &&
      merges[0].getColumn() === 1 &&
      merges[0].getNumColumns() === headers.length;

    if (!alreadyCorrect) {
      // Break any stale/partial merge across the whole row first, then remerge at the full
      // current width - this is what actually fixes the orphaned second banner.
      sheet.getRange(1, 1, 1, Math.max(headers.length, sheet.getMaxColumns())).breakApart();
      bannerRange.merge();
    }
    bannerRange.setFontWeight("bold").setBackground("#0D9488").setFontColor("#FFFFFF")
      .setHorizontalAlignment("center").setValue(label);
  } catch (err) {
    // Banner formatting is purely cosmetic - a transient merge race (e.g. two concurrent
    // dashboard fetches touching the same cell) must never break the actual data return below.
    Logger.log("ensureBanner non-fatal error: " + err.message);
  }
}

// --- Employee: daily (one row/day, recreated fresh each new day) + monthly (one live row) ---

// Sheets can silently auto-convert a long date string like "Monday, 6 July 2026" into a real
// Date value on save. Comparing that against the original string then always fails, so this
// normalizes either shape (Date object or text) back to the same comparable label.
function cellToLongDateLabel(cellValue) {
  if (cellValue instanceof Date) return todayLong(cellValue);
  return String(cellValue).trim();
}

function syncEmpDaily(name, state, now) {
  var sheet = getOrCreateTrackerSheet(EMP_DAILY, EMP_DAILY_HEADERS);
  var todayLbl = todayLong(now);
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var rowIndex = -1;

  if (lastRow >= 3) {
    var range = sheet.getRange(3, 1, lastRow - 2, 2).getValues();
    for (var i = 0; i < range.length; i++) {
      if (cellToLongDateLabel(range[i][0]) === todayLbl && String(range[i][1]).trim() === name) { rowIndex = i + 3; break; }
    }
  }
  if (rowIndex === -1) rowIndex = lastRow + 1;

  sheet.getRange(rowIndex, 1, 1, EMP_DAILY_HEADERS.length).setValues([[
    todayLbl, name, state.firstLoginToday, state.lastLogoutToday,
    state.todayWorkedMins, state.todayBreakMins, state.todayBreakRanges.join(", "), friendlyRemark(state.remarksToday)
  ]]);
  sheet.getRange(rowIndex, 1).setNumberFormat("@"); // lock the date cell as plain text so it can't get re-auto-converted

  if (state.remarksToday) sheet.getRange(rowIndex, 1, 1, EMP_DAILY_HEADERS.length).setBackground("#E3F2FD");
  else sheet.getRange(rowIndex, 1, 1, EMP_DAILY_HEADERS.length).setBackground(null);
}

// Plain-language version of the internal remark, for people who don't read the raw log format.
function friendlyRemark(raw) {
  if (!raw) return "";
  return raw.replace(/Logged out at (\d{2}:\d{2}), logged in again at (\d{2}:\d{2})/g,
    "Stepped away $1 \u2192 back $2");
}

function syncEmpMonthly(name, state, now) {
  var sheet = getOrCreateTrackerSheet(EMP_MONTHLY, EMP_MONTHLY_HEADERS);
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var rowIndex = -1;

  if (lastRow >= 3) {
    var names = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
    for (var i = 0; i < names.length; i++) {
      if (String(names[i][0]).trim() === name) { rowIndex = i + 3; break; }
    }
  }
  if (rowIndex === -1) rowIndex = lastRow + 1;

  sheet.getRange(rowIndex, 1, 1, EMP_MONTHLY_HEADERS.length).setValues([[
    name, round2(state.monthBreakMins / 60), state.todayBreakMins, todayLong(now),
    state.todayWorkedMins, round2(state.monthWorkedMins / 60), state.monthLeaves, state.monthWeekoffs || 0,
    state.todayBreakRanges.join(", ")
  ]]);
}

// Leave rows go through applyTeacherBlockFormatting too (see comment above that function) - this
// is exactly what was missing before: a leave marked mid-day between two classes used to leave a
// gap in the teacher's bold box. Now it's just another row in the same block, colored red instead
// of the teacher's pastel, but bordered identically.
function appendTeacherLeaveRow(name, now, reason, numDays, state) {
  var sheet = getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS);
  var rowIndex = sheet.getLastRow() + 1;
  var rowRange = sheet.getRange(rowIndex, 1, 1, TEACH_DAILY_HEADERS.length);

  applyTeacherBlockFormatting(sheet, rowIndex, name, "#FEE2E2");

  rowRange.setValues([[
    todayLong(now), name, "", "", "-", 0,
    "", reason + " (" + numDays + " Day/s)"
  ]]);
  sheet.getRange(rowIndex, 1).setNumberFormat("@");
}

// Assigns a stable pastel color per teacher name (same input always -> same color), so all of
// a teacher's session rows read as one group even when another teacher's rows sit between them
// (e.g. 4-5 / 4-5 / 7-9 interleaved) - a border alone can't do that since it only separates rows
// that happen to be adjacent.
var TEACHER_COLOR_PALETTE = ["#E0F2F1", "#E8F5E9", "#FFF3E0", "#EDE7F6", "#E3F2FD", "#FCE4EC", "#F1F8E9", "#FFF9C4"];
function teacherColor(name) {
  var hash = 0;
  for (var i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return TEACHER_COLOR_PALETTE[hash % TEACHER_COLOR_PALETTE.length];
}

// --- Teacher Daily Tracker: shared "bold box per teacher" formatting ---
// IMPORTANT FOR FUTURE CLAUDE SESSIONS: this one helper is what makes a teacher's rows read as
// one enclosed box, and it is used by BOTH appendTeacherDailyRow (new class) and
// appendTeacherLeaveRow (leave marked mid-day). If you ever add a third way of appending a row
// to Teacher Daily Tracker, route it through this helper too, or that new row type will silently
// break the box the same way leave rows used to before this fix.
//
// How it works: every row gets thin gray left/right sides. When the teacher name in this row
// differs from the teacher name in the row directly above (or this is the first data row), we
// draw a bold teal line on TOP of this row AND a bold teal line on the BOTTOM of the previous
// row - closing off the previous teacher's box and opening this one. Background color is passed
// in separately (teacher pastel for classes, red for leave) since color is just decoration here;
// the actual segregation is the border, so two teachers sharing a pastel by coincidence still
// get a clean visual break between their blocks.
var BLOCK_SIDE_COLOR = "#94A3B8";
var BLOCK_EDGE_COLOR = "#0D9488";

function applyTeacherBlockFormatting(sheet, rowIndex, name, bgColor, isContinuation) {
  var rowRange = sheet.getRange(rowIndex, 1, 1, TEACH_DAILY_HEADERS.length);
  var prevName = rowIndex > 3 ? sheet.getRange(rowIndex - 1, 2).getValue() : null;
  var isNewBlock = !isContinuation && (prevName === null || prevName !== name);

  rowRange.setBorder(isNewBlock, true, null, true, null, null, BLOCK_EDGE_COLOR, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  rowRange.setBorder(null, null, null, null, null, null, BLOCK_SIDE_COLOR, SpreadsheetApp.BorderStyle.SOLID); // thin sides layered under
  if (isNewBlock && rowIndex > 3) {
    // Close off the previous teacher's block with a bold bottom rule.
    sheet.getRange(rowIndex - 1, 1, 1, TEACH_DAILY_HEADERS.length)
      .setBorder(null, null, true, null, null, null, BLOCK_EDGE_COLOR, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  }
  rowRange.setBackground(bgColor);
}

function appendTeacherDailyRow(name, state, now, remark) {
  var sheet = getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS);
  var todayLbl = todayLong(now);
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var rowIndex = lastRow + 1;
  var isContinuation = false;

  if (lastRow >= 3) {
    var rows = sheet.getRange(3, 1, lastRow - 2, TEACH_DAILY_HEADERS.length).getValues();
    var activeDate = "";
    var activeTeacher = "";
    var insertAfter = -1;

    for (var i = 0; i < rows.length; i++) {
      var rowDate = cellToLongDateLabel(rows[i][0]);
      var rowTeacher = String(rows[i][1]).trim();

      if (rowDate) activeDate = rowDate;
      if (rowTeacher) activeTeacher = rowTeacher;

      if (activeDate === todayLbl && activeTeacher === name) {
        insertAfter = i + 3;
      }
    }

    if (insertAfter !== -1) {
      rowIndex = insertAfter + 1;
      sheet.insertRowBefore(rowIndex);
      isContinuation = true;

      var statusSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName("Teacher Status");
      if (statusSheet && statusSheet.getLastRow() >= 2) {
        var statusRows = statusSheet.getRange(2, 1, statusSheet.getLastRow() - 1, 6).getValues();
        for (var s = 0; s < statusRows.length; s++) {
          var teacherState = parseState(statusRows[s][5], emptyTeachState());
          if (teacherState.openDailyRow && teacherState.openDailyRow >= rowIndex) {
            teacherState.openDailyRow += 1;
            statusSheet.getRange(s + 2, 6).setValue(JSON.stringify(teacherState));
          }
        }
      }
    }
  }

  var rowRange = sheet.getRange(rowIndex, 1, 1, TEACH_DAILY_HEADERS.length);
  applyTeacherBlockFormatting(sheet, rowIndex, name, teacherColor(name), isContinuation);

  rowRange.setValues([[
    isContinuation ? "" : todayLbl,
    isContinuation ? "" : name,
    state.currentSubject || "-", state.currentStudent || "-",
    fmt(now, "HH:mm") + " - ...", 0, (state.currentClassBreakRanges || []).join(", "), remark || ""
  ]]);
  sheet.getRange(rowIndex, 1).setNumberFormat("@");
  return rowIndex;
}

// Rewrites the SAME still-open row in place (used when a class resumes from a break, or just to
// refresh the running duration/break info) so one class always stays one row.
function updateOpenTeacherDailyRow(rowIndex, state, now, stillOpen) {
  if (!rowIndex) return;
  var sheet = getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS);
  var startTime = state.rowStartTime ? new Date(state.rowStartTime) : now;
  var sessionLabel = fmt(startTime, "HH:mm") + " - " + (stillOpen ? "..." : fmt(now, "HH:mm"));
  sheet.getRange(rowIndex, 3).setValue(state.currentSubject || "-");
  sheet.getRange(rowIndex, 4).setValue(state.currentStudent || "-");
  sheet.getRange(rowIndex, 5).setValue(sessionLabel);
  sheet.getRange(rowIndex, 6).setValue(state.sessionAccumMins || 0);
  sheet.getRange(rowIndex, 7).setValue((state.currentClassBreakRanges || []).join(", "));
}

function closeTeacherDailyRow(rowIndex, rowStartIso, now, totalMins, state) {
  if (!rowIndex) return;
  var sheet = getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS);
  var startTime = rowStartIso ? new Date(rowStartIso) : now;
  sheet.getRange(rowIndex, 5).setValue(fmt(startTime, "HH:mm") + " - " + fmt(now, "HH:mm")); // SESSION TIME
  sheet.getRange(rowIndex, 6).setValue(totalMins);                                            // CLASS DURATION (MINS), full class incl. breaks
  sheet.getRange(rowIndex, 7).setValue((state.currentClassBreakRanges || []).join(", "));        // BREAK TIMES FOR THIS CLASS
}

function syncTeacherMonthly(name, state, now) {
  var sheet = getOrCreateTrackerSheet(TEACH_MONTHLY, TEACH_MONTHLY_HEADERS);
  var lastRow = Math.max(sheet.getLastRow(), 2);
  var rowIndex = -1;

  if (lastRow >= 3) {
    var names = sheet.getRange(3, 1, lastRow - 2, 1).getValues();
    for (var i = 0; i < names.length; i++) {
      if (String(names[i][0]).trim() === name) { rowIndex = i + 3; break; }
    }
  }
  if (rowIndex === -1) rowIndex = lastRow + 1;

  sheet.getRange(rowIndex, 1, 1, TEACH_MONTHLY_HEADERS.length).setValues([[
    name, todayLong(now), state.todayClassCount, state.todayClassMins,
    state.weekClassCount, state.weekClassMins, state.monthClassCount, state.monthClassMins,
    state.monthLeaves
  ]]);
}

function round2(n) { return Math.round(n * 100) / 100; }

/**
 * Simple trigger - fires automatically on any manual edit to the spreadsheet, no installation
 * needed. Specifically handles: if someone manually clears the REMARKS cell in "Emp Daily
 * Tracker" (last column), the blue exception-highlight on that row should revert to white/none,
 * since the tint exists to flag remarks and shouldn't linger once the remark is gone.
 */
/**
 * Simple trigger - fires automatically on any manual edit to the spreadsheet, no installation
 * needed.
 *
 * FOR FUTURE CLAUDE SESSIONS: this function handles TWO completely independent sheets. The Emp
 * flow and the Teacher flow never share state, never touch each other's rows, and one being
 * broken should never affect the other - that's intentional, keep it that way.
 *
 * BUG FIXED HERE (previous version): the old code only reacted when `e.range.getColumn()` was
 * EXACTLY the one flag column (REMARKS for Emp, leave-reason for Teacher). That only covers
 * editing a single cell. The instant someone selects a whole row (or several rows/columns) and
 * hits Delete - which is the normal way people actually clear a row - `e.range` spans multiple
 * columns/rows, `getColumn()` returns just the first one, and the check silently failed, leaving
 * the colored background stuck forever even though the row is empty. Screenshot proof: rows
 * showing solid pink/teal backgrounds with literally nothing in any cell.
 *
 * Fix: loop over EVERY row touched by the edit (not just row 1 of the edit), and for each row
 * apply TWO independent checks:
 *   1) GENERAL FALLBACK (covers bulk/whole-row deletes): if every data cell in that row (columns
 *      2 onward - column 1 is DATE/DAY and can be ignored) is now blank, the row is empty and its
 *      background is cleared, full stop, regardless of what colored it in the first place.
 *   2) FLAG-SPECIFIC (covers clearing just the one flag cell while other row data stays, e.g.
 *      someone clears only the REMARKS note but leaves the employee's hours in place): same
 *      per-sheet logic as before - EMP checks REMARKS, TEACH checks the leave-reason cell on an
 *      "On Leave" row.
 * Both checks are independent per sheet, matching the "keep Emp and Teacher fully separate" rule.
 */
function onEdit(e) {
  try {
    var sheet = e.range.getSheet();
    var sheetName = sheet.getName();
    if (sheetName !== EMP_DAILY && sheetName !== TEACH_DAILY) return;

    var startRow = e.range.getRow();
    var numRows = e.range.getNumRows();
    var lastRow = sheet.getLastRow();
    var headers = sheetName === EMP_DAILY ? EMP_DAILY_HEADERS : TEACH_DAILY_HEADERS;

    for (var r = startRow; r < startRow + numRows; r++) {
      if (r <= 2) continue;        // banner/header rows
      if (r > lastRow) continue;   // edit range can overshoot actual data (e.g. selecting extra blank rows)

      // Check 1: general fallback - is the whole row blank now?
      var rowVals = sheet.getRange(r, 2, 1, headers.length - 1).getValues()[0]; // skip col 1 (date)
      var allBlank = rowVals.every(function (v) { return v === "" || v === null || v === undefined; });
      if (allBlank) {
        sheet.getRange(r, 1, 1, headers.length).setBackground(null);
        continue; // row is fully empty, nothing more to check for it
      }

      // Check 2: sheet-specific flag cell, for partial edits that don't blank the whole row.
      if (sheetName === EMP_DAILY) {
        var remarksVal = sheet.getRange(r, headers.length).getValue(); // last column
        if (!remarksVal || remarksVal.toString().trim() === "") {
          sheet.getRange(r, 1, 1, headers.length).setBackground(null);
        }
      } else if (sheetName === TEACH_DAILY) {
        var subjectVal = sheet.getRange(r, 3).getValue();
        var studentVal = sheet.getRange(r, 4).getValue();
        var sessionVal = sheet.getRange(r, 5).getValue();
        var remarksVal = sheet.getRange(r, headers.length).getValue();
        var isLeaveRow = !subjectVal && !studentVal && String(sessionVal).trim() === "-";
        var reasonCleared = !remarksVal || remarksVal.toString().trim() === "";
        if (isLeaveRow && reasonCleared) {
          sheet.getRange(r, 1, 1, headers.length).setBackground(null);
        }
      }
    }
  } catch (err) {
    // Simple triggers should never throw back at the user for a formatting nicety.
  }
}

/**
 * Attach to a daily time-driven trigger (midnight-1am) so "today" fields reset even for people
 * who take no action that day.
 */
function refreshAllRollovers() {
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var now = new Date();

    ["Regular Status", "Teacher Status"].forEach(function (sheetName) {
      var isTeacher = sheetName === "Teacher Status";
      var sheet = ss.getSheetByName(sheetName);
      if (!sheet || sheet.getLastRow() < 2) return;
      var data = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
      for (var i = 0; i < data.length; i++) {
        var status = data[i][2] || "Offline";
        var state = parseState(data[i][5], isTeacher ? emptyTeachState() : emptyEmpState());
        if (expireLeaveIfDue(sheet, i + 2, status, data[i][4], now, state)) status = "Offline";
        applyRollover(state, now, isTeacher);
        sheet.getRange(i + 2, 6).setValue(JSON.stringify(state));
        if (!isTeacher) { syncEmpDaily(data[i][1], state, now); syncEmpMonthly(data[i][1], state, now); }
        else syncTeacherMonthly(data[i][1], state, now);
      }
    });

    ensureBanner(getOrCreateTrackerSheet(EMP_DAILY, EMP_DAILY_HEADERS), EMP_DAILY_HEADERS);
    ensureBanner(getOrCreateTrackerSheet(EMP_MONTHLY, EMP_MONTHLY_HEADERS), EMP_MONTHLY_HEADERS);
    ensureBanner(getOrCreateTrackerSheet(TEACH_DAILY, TEACH_DAILY_HEADERS), TEACH_DAILY_HEADERS);
    ensureBanner(getOrCreateTrackerSheet(TEACH_MONTHLY, TEACH_MONTHLY_HEADERS), TEACH_MONTHLY_HEADERS);
  } finally {
    lock.releaseLock();
  }
}

/**
 * DIAGNOSTIC HELPER - run this manually from the Apps Script editor (select function from the
 * dropdown, click Run) to check the Teacher flow works server-side, independent of the frontend.
 * Check View > Logs (or View > Executions) afterward for the printed result.
 */
function debugTeacherAction() {
  var testEmail = "PUT_A_REAL_TEACHER_EMAIL_HERE@gmail.com";
  Logger.log(handleTeacherAction("Active", "Test Subject", "Test Student", testEmail));
}




