// --- TOAST + MODAL ENGINE (replaces native confirm()/prompt()) ---

function showToast(text, type = "info", duration = 3500) {
    const stack = document.getElementById('toastStack');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerText = text;
    stack.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
        el.classList.remove('show');
        setTimeout(() => el.remove(), 200);
    }, duration);
}

function openModal(html) {
    document.getElementById('modalCard').innerHTML = html;
    const overlay = document.getElementById('modalOverlay');
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
}

function closeModal() {
    const overlay = document.getElementById('modalOverlay');
    overlay.classList.add('hidden');
    overlay.classList.remove('flex');
    document.getElementById('modalCard').innerHTML = '';
}

// Confirm dialog: title + message + two labeled buttons, resolves like window.confirm did.
function showConfirmModal({ title, message, okLabel = "OK", cancelLabel = "Cancel", onOk, onCancel }) {
    openModal(`
        <h3 class="font-bold text-base text-[#0b3d4f] mb-2">${title}</h3>
        <p class="text-sm text-slate-600 mb-6 leading-relaxed">${message}</p>
        <div class="flex gap-2 justify-end">
            <button id="modalCancelBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-slate-100 text-[#0b3d4f] hover:bg-slate-200">${cancelLabel}</button>
            <button id="modalOkBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-[#0D9488] text-white hover:bg-[#0b7a70]">${okLabel}</button>
        </div>
    `);
    document.getElementById('modalOkBtn').onclick = () => { closeModal(); onOk && onOk(); };
    document.getElementById('modalCancelBtn').onclick = () => { closeModal(); onCancel && onCancel(); };
}

// Form dialog: title + arbitrary labeled inputs, resolves with a values object like prompt() chains did.
function showFormModal({ title, fields, submitLabel = "Submit", onSubmit }) {
    const fieldsHtml = fields.map(f => `
        <div class="modal-field mb-4">
            <label for="field_${f.id}">${f.label}</label>
            <input id="field_${f.id}" type="${f.type || 'text'}" ${f.value ? `value="${f.value}"` : ''} placeholder="${f.placeholder || ''}" />
        </div>
    `).join('');

    openModal(`
        <h3 class="font-bold text-base text-[#0b3d4f] mb-4">${title}</h3>
        ${fieldsHtml}
        <div class="flex gap-2 justify-end mt-2">
            <button id="modalCancelBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-slate-100 text-[#0b3d4f] hover:bg-slate-200">Cancel</button>
            <button id="modalSubmitBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-[#0D9488] text-white hover:bg-[#0b7a70]">${submitLabel}</button>
        </div>
    `);

    document.getElementById('modalCancelBtn').onclick = closeModal;
    document.getElementById('modalSubmitBtn').onclick = () => {
        const submitBtn = document.getElementById('modalSubmitBtn');
        const values = {};
        for (const f of fields) {
            values[f.id] = document.getElementById(`field_${f.id}`).value.trim();
            if (f.required && !values[f.id]) {
                showToast(`${f.label} is required`, "error");
                return;
            }
        }
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.innerText = "Sending...";
        }
        closeModal();
        onSubmit(values);
    };
    // Focus first field for quick keyboard entry
    const firstInput = document.getElementById(`field_${fields[0].id}`);
    if (firstInput) setTimeout(() => firstInput.focus(), 50);
}

const API_URL = "https://script.google.com/macros/s/AKfycbwFkJq-lLRO3UpbHOjWwPL8hZDty3DS1kw_B1hMCCNJHeW5rLSkHtBYa1VgRf1mNAM/exec";
const GOOGLE_CLIENT_ID = "178807966999-j9p2ub2kimt46avtqsplm7jc20t9b5k4.apps.googleusercontent.com"; // See instructions below
const CEO_EMAIL = "ishaanchaturvedi444@gmail.com";


let currentUser = sessionStorage.getItem('aez_user_email') || null;
let currentRole = 'emp';
let dashboardData = [];
let adminRequests = [];
let lastNotifId = 0;
let resumeRequestPending = false;

// Initialize App
window.onload = async () => {
    if (currentUser) {
        try {
            const res = await fetch(`${API_URL}?action=checkAuth&email=${encodeURIComponent(currentUser)}`);
            const json = await res.json();
            if (json.status === "success" && json.authorized) {
                currentRole = (json.isEmp || json.isCEO) ? 'emp' : 'teach';
                showApp();
            } else {
                // Was removed from the roster since last login - don't let a stale session
                // email keep granting access.
                sessionStorage.removeItem('aez_user_email');
                currentUser = null;
                renderGoogleButton();
            }
        } catch (err) {
            showApp(); // Network hiccup on load - don't lock a previously-valid user out.
        }
    } else {
        renderGoogleButton();
    }
};

// --- AUTHENTICATION ---
function renderGoogleButton() {
    google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleCredentialResponse
    });
    google.accounts.id.renderButton(
        document.getElementById("googleButtonContainer"),
        { theme: "outline", size: "large", shape: "pill", width: 280 }
    );
}

async function handleCredentialResponse(response) {
    const responsePayload = parseJwt(response.credential);
    const email = responsePayload.email.toLowerCase().trim();

    showToast("Checking access...", "info", 2000);
    try {
        const res = await fetch(`${API_URL}?action=checkAuth&email=${encodeURIComponent(email)}`);
        const json = await res.json();

        if (json.status === "success" && json.authorized) {
            currentUser = email;
            sessionStorage.setItem('aez_user_email', currentUser);
            // Default to whichever role this account actually has, so an Educator-only
            // account doesn't land on the Admin/Emp tab and see "Unauthorized".
            currentRole = (json.isEmp || json.isCEO) ? 'emp' : 'teach';
            showApp();
        } else {
            showToast("This account is not registered in AEZ Live. Contact your admin.", "error", 5000);
            google.accounts.id.disableAutoSelect();
        }
    } catch (err) {
        showToast("Could not verify access. Check your connection and try again.", "error", 5000);
    }
}

function parseJwt(token) {
    var base64Url = token.split('.')[1];
    var base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
    var jsonPayload = decodeURIComponent(atob(base64).split('').map(function (c) {
        return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
    }).join(''));
    return JSON.parse(jsonPayload);
}

function logout() {
    currentUser = null;
    sessionStorage.removeItem('aez_user_email');
    document.getElementById('appScreen').classList.add('hidden');
    document.getElementById('loginScreen').classList.remove('hidden');
    renderGoogleButton();
}

function showApp() {
    document.getElementById('loginScreen').classList.add('hidden');
    document.getElementById('appScreen').classList.remove('hidden');
    document.getElementById('userDisplay').innerText = currentUser;
    renderControls('Offline');

    if (currentUser === CEO_EMAIL) {
        if (Notification.permission !== "granted" && Notification.permission !== "denied") {
            Notification.requestPermission();
        }
        pollBackend(); // Fetch instantly on load
        setInterval(pollBackend, 2000);
    } else {
        fetchDashboard(); // Fetch instantly on load
        setInterval(fetchDashboard, 5000);
    }
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && currentUser) {
        if (currentUser === CEO_EMAIL) pollBackend();
        else fetchDashboard();
    }
});

// --- NATIVE NOTIFICATIONS & DASHBOARD FETCH ---
async function pollBackend() {
    try {
        const res = await fetch(`${API_URL}?action=poll&lastId=${lastNotifId}&email=${currentUser}&t=${Date.now()}`, {
            cache: 'no-store'
        });
        const json = await res.json();

        if (json.status === "success") {
            // Bulletproof parsing: accepts both new API format and old format safely
            dashboardData = json.dashboard || json.data || [];
            if (!Array.isArray(dashboardData)) dashboardData = [];
            adminRequests = Array.isArray(json.approvals) ? json.approvals : [];

            renderDashboard();

            if (json.notifications && json.notifications.length > 0) {
                json.notifications.forEach(notif => {
                    if (notif.id > lastNotifId) {
                        triggerSystemNotification(notif.name, notif.action || notif.message);
                        lastNotifId = notif.id;
                    }
                });
            }
        } else {
            showToast(json.message || "Could not load dashboard", "error");
        }
    } catch (err) {
        console.log("Polling error:", err);
        showToast("Connection issue loading dashboard", "error");
    }
}

async function fetchDashboard() {
    try {
        const res = await fetch(`${API_URL}?action=dashboard&t=${Date.now()}`, { cache: 'no-store' });
        const json = await res.json();
        if (json.status === "success") {
            dashboardData = json.data || [];
            if (!Array.isArray(dashboardData)) dashboardData = [];
            adminRequests = [];
            renderDashboard();
        } else {
            showToast(json.message || "Could not load dashboard", "error");
        }
    } catch (err) {
        console.log("Fetch error:", err);
        showToast("Connection issue loading dashboard", "error");
    }
}

function triggerSystemNotification(name, action) {
    if (Notification.permission === "granted") {
        playBeep();
        new Notification("Resume approval needed", {
            body: `${name} ${action}`,
            icon: "https://cdn-icons-png.flaticon.com/512/1828/1828506.png",
            requireInteraction: true
        });
    }
}

function playBeep() {
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, ctx.currentTime);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);
        osc.start();
        osc.stop(ctx.currentTime + 0.5);
    } catch (e) { }
}

// --- ACTIONS & UI ---
function updateMyStatusLocal(status, extras = {}) {
    let touched = false;
    dashboardData = dashboardData.map(user => {
        if (user.email === currentUser && user.role === currentRole) {
            touched = true;
            return { ...user, status, ...extras };
        }
        return user;
    });
    if (touched) renderDashboard();
}

function resyncSoon(delay = 250) {
    setTimeout(() => {
        if (currentUser === CEO_EMAIL) pollBackend();
        else fetchDashboard();
    }, delay);
}

async function sendAction(action, extraParams = {}, options = {}) {
    try {
        setControlsDisabled(true);

        const payload = { action, email: currentUser, role: currentRole, ...extraParams };

        const res = await fetch(API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify(payload)
        });

        const json = await res.json();
        if (json.status === "success") {
            showToast(json.message, "success");
            if (options.localStatus) updateMyStatusLocal(options.localStatus);
        } else {
            showToast(json.message, "error");
        }
        // Always resync after any response - a rejected action almost always means the UI's
        // idea of "my current status" is already stale, and without this the next click just
        // fails again against the same wrong button set.
        if (options.fast === false) {
            if (currentUser === CEO_EMAIL) await pollBackend();
            else await fetchDashboard();
        } else {
            resyncSoon();
        }

        setControlsDisabled(false);
        return json;
    } catch (err) {
        showToast("Failed to send action", "error");
        setControlsDisabled(false);
        return { status: "error", message: "Failed to send action" };
    }
}

function switchTab(tab) {
    currentRole = tab;
    const tabEmp = document.getElementById('tabEmp');
    const tabTeach = document.getElementById('tabTeach');

    if (tab === 'emp') {
        tabEmp.className = "flex-1 py-2 rounded-lg text-sm font-semibold bg-white text-[#0D9488] shadow-sm transition-all";
        tabTeach.className = "flex-1 py-2 rounded-lg text-sm font-semibold text-slate-500 hover:text-slate-700 transition-all";
    } else {
        tabTeach.className = "flex-1 py-2 rounded-lg text-sm font-semibold bg-white text-[#0D9488] shadow-sm transition-all";
        tabEmp.className = "flex-1 py-2 rounded-lg text-sm font-semibold text-slate-500 hover:text-slate-700 transition-all";
    }
    renderDashboard();
}

function renderDashboard() {
    const list = document.getElementById('dashboardList');
    let html = '';
    let myCurrentStatus = 'Offline';
    let amIInThisRole = false;

    dashboardData.forEach(user => {
        if (user.email === currentUser && user.role === currentRole) {
            myCurrentStatus = user.status;
            amIInThisRole = true;
            resumeRequestPending = user.status === "On Leave" ? !!user.pendingResume : false;
        }

        if (user.role === currentRole) {
            let badgeColor = "bg-slate-100 text-slate-600";
            if (user.status === "Active") badgeColor = "bg-emerald-100 text-emerald-700";
            else if (user.status === "On Break") badgeColor = "bg-amber-100 text-amber-700";
            else if (user.status === "On Leave") badgeColor = "bg-red-100 text-red-700";
            else if (user.status === "Weekoff") badgeColor = "bg-sky-100 text-sky-700";

            html += `
            <div class="flex justify-between items-center py-2 border-b border-slate-100 last:border-0">
                <span class="font-medium text-sm text-slate-700">${user.name}</span>
                <span class="px-3 py-1 rounded-full text-[10px] font-bold uppercase tracking-wide ${badgeColor}">${user.status}</span>
            </div>`;
        }
    });

    list.innerHTML = html || `<p class="text-xs text-slate-400 text-center py-4">No data found</p>`;

    if (!amIInThisRole && dashboardData.length > 0) renderControls('UNAUTHORIZED');
    else renderControls(myCurrentStatus);
}

function renderControls(status) {
    const container = document.getElementById('controls');
    if (status === 'UNAUTHORIZED') {
        container.innerHTML = `<button disabled class="w-full bg-slate-100 text-slate-400 py-3 rounded-xl font-semibold text-sm border border-slate-200">🚫 Unauthorized for this tab</button>`;
        return;
    }

    const isTeach = currentRole === 'teach';
    const activeLabel = isTeach ? "📚 Start Class" : "🚀 Login / Resume";
    const activeFn = isTeach ? "triggerTeacherStart()" : "sendAction('Active')";

    let html = '';
    if (status === "Offline") {
        html = `<button onclick="${activeFn}" class="w-full bg-[#0D9488] hover:bg-[#0b7a70] text-white py-3 rounded-lg font-semibold text-sm">${activeLabel}</button>`;
    } else if (status === "On Break" || status === "On Leave") {
        html = `<button onclick="${activeFn}" class="w-full bg-[#0D9488] hover:bg-[#0b7a70] text-white py-3 rounded-lg font-semibold text-sm">🚀 Resume Work</button>`;
    } else {
        // Employees get the confirm-dialog logout (Final vs Break); teachers get a plain
        // "Class Over" since there's no ambiguity about returning later in the same session.
        var logoutFn = isTeach ? "sendAction('Offline')" : "triggerEmpLogout()";
        var logoutLabel = isTeach ? "🚪 Class Over / Logout" : "🚪 Logout";
        html = `
        <button onclick="sendAction('On Break')" class="w-full bg-slate-100 text-[#0b3d4f] hover:bg-slate-200 py-3 rounded-lg font-semibold text-sm">☕ Take a Break</button>
        <button onclick="${logoutFn}" class="w-full bg-red-50 text-red-600 hover:bg-red-100 py-3 rounded-lg font-semibold text-sm">${logoutLabel}</button>
        `;
    }

    html += `<button onclick="triggerLeave()" class="w-full bg-white border border-slate-200 text-slate-500 hover:bg-slate-50 py-2.5 rounded-lg font-medium text-sm">📢 Mark Leave</button>`;
    container.innerHTML = html;
}

// Employee Logout Breaker
function triggerEmpLogout() {
    showConfirmModal({
        title: "Time to leave for the day?",
        message: "Choose <strong>Final Logout</strong> if you're done for today, or <strong>Still Working</strong> if you'll be back — this puts you on a break instead so your work time stops counting.",
        okLabel: "Final Logout",
        cancelLabel: "Still Working",
        onOk: () => sendAction('Offline'),
        onCancel: () => sendAction('On Break')
    });
}

function triggerTeacherStart() {
    showFormModal({
        title: "Start Class",
        fields: [
            { id: "subject", label: "Subject", placeholder: "e.g. Mathematics", required: true },
            { id: "student", label: "Student Name", placeholder: "e.g. Rohan", required: true }
        ],
        submitLabel: "Start Class",
        onSubmit: (values) => sendAction("Active", { subject: values.subject, student: values.student })
    });
}

function triggerLeave() {
    showFormModal({
        title: "Mark Leave",
        fields: [
            { id: "reason", label: "Reason", placeholder: "e.g. Not feeling well", required: true },
            { id: "days", label: "Number of Days", type: "number", value: "1", required: true }
        ],
        submitLabel: "Mark Leave",
        onSubmit: (values) => sendAction("On Leave", { reason: values.reason, days: values.days || 1 })
    });
}

// Final control renderer. Kept below the older functions so this clean version wins.
function renderControls(status) {
    const container = document.getElementById('controls');
    if (status === 'UNAUTHORIZED') {
        container.innerHTML = `<button disabled class="w-full bg-slate-100 text-slate-400 py-3 rounded-xl font-semibold text-sm border border-slate-200">Unauthorized for this tab</button>`;
        return;
    }

    const isTeach = currentRole === 'teach';
    const activeLabel = isTeach ? "Start Class" : "Login / Resume";
    const activeFn = isTeach ? "triggerTeacherStart()" : "sendAction('Active')";

    let html = currentUser === CEO_EMAIL ? renderAdminApprovals() : '';
    if (status === "Offline") {
        html += `<button onclick="${activeFn}" class="w-full bg-[#0D9488] hover:bg-[#0b7a70] text-white py-3 rounded-lg font-semibold text-sm">${activeLabel}</button>`;
        if (!isTeach) html += `<button onclick="triggerWeekoff()" class="w-full bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 py-2.5 rounded-lg font-medium text-sm">Weekoff</button>`;
    } else if (status === "On Leave") {
        if (resumeRequestPending) {
            html += `<button disabled class="w-full bg-slate-100 text-slate-400 py-3 rounded-lg font-semibold text-sm border border-slate-200">Resume Request Sent</button>`;
        } else {
            html += `<button onclick="requestResume()" class="w-full bg-[#0D9488] hover:bg-[#0b7a70] text-white py-3 rounded-lg font-semibold text-sm">Request Resume</button>`;
        }
    } else if (status === "On Break") {
        html += `<button onclick="${activeFn}" class="w-full bg-[#0D9488] hover:bg-[#0b7a70] text-white py-3 rounded-lg font-semibold text-sm">Resume Work</button>`;
    } else {
        const logoutFn = isTeach ? "sendAction('Offline')" : "triggerEmpLogout()";
        const logoutLabel = isTeach ? "Class Over / Logout" : "Logout";
        html += `
        <button onclick="sendAction('On Break')" class="w-full bg-slate-100 text-[#0b3d4f] hover:bg-slate-200 py-3 rounded-lg font-semibold text-sm">Take a Break</button>
        <button onclick="${logoutFn}" class="w-full bg-red-50 text-red-600 hover:bg-red-100 py-3 rounded-lg font-semibold text-sm">${logoutLabel}</button>
        `;
        if (!isTeach) html += `<button onclick="triggerWeekoff()" class="w-full bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 py-2.5 rounded-lg font-medium text-sm">Weekoff</button>`;
    }

    html += `<button onclick="triggerLeave()" class="w-full bg-white border border-slate-200 text-slate-500 hover:bg-slate-50 py-2.5 rounded-lg font-medium text-sm">Mark Leave</button>`;
    container.innerHTML = html;
}

function renderAdminApprovals() {
    if (!adminRequests.length) return '';
    return `
    <div class="admin-approvals mb-2 p-3 rounded-lg border border-amber-200 bg-amber-50">
        <p class="text-[11px] font-bold uppercase tracking-wide text-amber-700 mb-2">Resume approvals</p>
        ${adminRequests.map(req => `
            <div class="approval-item bg-white rounded-lg border border-amber-100 p-2 mb-2 last:mb-0">
                <p class="text-sm font-semibold text-[#0b3d4f]">${req.name}</p>
                <p class="text-xs text-slate-500">${req.role === 'teach' ? 'Educator' : 'Employee'} asked to return early from leave.</p>
                <div class="grid grid-cols-2 gap-2 mt-2">
                    <button onclick="sendAdminDecision('${req.id}', 'approve')" class="bg-emerald-600 text-white hover:bg-emerald-700 py-2 rounded-lg text-sm font-semibold">Allow</button>
                    <button onclick="sendAdminDecision('${req.id}', 'deny')" class="bg-red-50 text-red-600 hover:bg-red-100 py-2 rounded-lg text-sm font-semibold">Deny</button>
                </div>
            </div>
        `).join('')}
    </div>`;
}

async function sendAdminDecision(requestId, decision) {
    adminRequests = adminRequests.filter(req => req.id !== requestId);
    renderDashboard();
    const result = await sendAction("Admin Resume Decision", { requestId, decision }, { fast: true });
    if (result && Array.isArray(result.approvals)) {
        adminRequests = result.approvals;
        renderDashboard();
    }
    if (currentUser === CEO_EMAIL) {
        setTimeout(pollBackend, 600);
    }
}

async function requestResume() {
    resumeRequestPending = true;
    updateMyStatusLocal("On Leave", { pendingResume: true });
    const result = await sendAction("Active", {}, { fast: true });
    if (!result || result.status !== "success") {
        resumeRequestPending = false;
        updateMyStatusLocal("On Leave", { pendingResume: false });
    }
}

function triggerLeave() {
    openModal(`
        <h3 class="font-bold text-base text-[#0b3d4f] mb-3">Before marking leave</h3>
        <div class="space-y-3 text-sm text-slate-600 leading-relaxed mb-6">
            <p><strong>1.</strong> Mark leave on the day your leave actually starts, and select the date you will resume work.</p>
            <p><strong>2.</strong> Do not add today's attendance as a remark. Once submitted, your status will become On Leave.</p>
            <p><strong>3.</strong> You cannot resume early unless admin approves your resume request.</p>
        </div>
        <div class="flex justify-end">
            <button id="leaveUnderstandBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-[#0D9488] text-white hover:bg-[#0b7a70]">I Understand</button>
        </div>
    `);
    document.getElementById('leaveUnderstandBtn').onclick = () => {
        closeModal();
        openLeaveForm();
    };
}

function openLeaveForm() {
    const today = new Date().toISOString().slice(0, 10);
    showFormModal({
        title: "Mark Leave",
        fields: [
            { id: "reason", label: "Reason", placeholder: "e.g. Not feeling well", required: true },
            { id: "startDate", label: "Leave starts on", type: "date", value: today, required: true },
            { id: "resumeDate", label: "Resume work on", type: "date", required: true }
        ],
        submitLabel: "Mark Leave",
        onSubmit: async (values) => {
            const result = await sendAction("On Leave", {
                reason: values.reason,
                startDate: values.startDate,
                resumeDate: values.resumeDate
            }, { localStatus: "On Leave", fast: true });
            if (result && result.status === "success") resumeRequestPending = false;
        }
    });
}

function triggerWeekoff() {
    const todayLabel = new Date().toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowLabel = tomorrow.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

    openModal(`
        <h3 class="font-bold text-base text-[#0b3d4f] mb-2">Mark Weekoff</h3>
        <p class="text-sm text-slate-600 mb-4">Choose the company weekoff day you are marking.</p>
        <div class="space-y-2 mb-5">
            <label class="choice-row"><input type="radio" name="weekoffDay" value="today" checked><span>Today - ${todayLabel}</span></label>
            <label class="choice-row"><input type="radio" name="weekoffDay" value="tomorrow"><span>Tomorrow - ${tomorrowLabel}</span></label>
        </div>
        <div class="flex gap-2 justify-end">
            <button id="modalCancelBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-slate-100 text-[#0b3d4f] hover:bg-slate-200">Cancel</button>
            <button id="weekoffSubmitBtn" class="px-4 py-2 rounded-lg text-sm font-semibold bg-[#0D9488] text-white hover:bg-[#0b7a70]">Okay</button>
        </div>
    `);
    document.getElementById('modalCancelBtn').onclick = closeModal;
    document.getElementById('weekoffSubmitBtn').onclick = () => {
        const day = document.querySelector('input[name="weekoffDay"]:checked').value;
        closeModal();
        sendAction("Weekoff", { day }, { localStatus: "Weekoff", fast: true });
    };
}

function setControlsDisabled(disabled) {
    document.querySelectorAll('#controls button').forEach(b => b.disabled = disabled);
}
