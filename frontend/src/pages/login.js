import { api, setToken } from "../api.js";
import { showAuth, brandHeader } from "../shell.js";

export function loginPage(routeFn, message = "") {
  showAuth();

  const root = document.getElementById("authRoot");
  if (!root) return;

  // Friendly note when we bounced here because the session token expired.
  let expiredNote = "";
  try {
    if (sessionStorage.getItem("opi_session_expired")) {
      sessionStorage.removeItem("opi_session_expired");
      expiredNote = "Your session timed out. Please sign in again.";
    }
  } catch (_) {}

  // Friendly note after setting a password via an invite / reset link.
  let setNote = "";
  try {
    if (sessionStorage.getItem("opi_pw_set")) {
      sessionStorage.removeItem("opi_pw_set");
      setNote = "Your password has been set. Please sign in.";
    }
  } catch (_) {}

  // Coming back from Microsoft with a problem (msauth/routes.py).
  const SSO_ERR = {
    no_account: "Your Microsoft account isn't set up in the app yet. Ask an admin to add you on the Users page.",
    domain: "Use your OnPoint Installers Microsoft account.",
    cancelled: "Microsoft sign-in was cancelled.",
    expired: "That sign-in took too long. Try again.",
  };
  const ssoErr = (location.hash.match(/sso_error=([a-z_]+)/) || [])[1];
  if (ssoErr && !message) message = SSO_ERR[ssoErr] || "Microsoft sign-in didn't work. Try again, or use your password.";

  root.innerHTML = `
    <div class="w-full max-w-md relative">
      <a
        href="https://www.onpointinstallers.com/"
        target="_blank"
        rel="noopener noreferrer"
        class="fixed top-4 right-4 z-50 inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold bg-white/10 text-white border border-white/20 hover:bg-white/20 backdrop-blur shadow-soft"
        aria-label="Open onpointinstallers.com"
      >
        onpointinstallers.com
        <span aria-hidden="true" class="inline-flex h-5 w-5 items-center justify-center rounded bg-brand-500">
          <svg viewBox="0 0 20 20" fill="none" class="h-3.5 w-3.5">
            <path d="M7 13L13 7" stroke="white" stroke-width="2" stroke-linecap="round"/>
            <path d="M9 7h4v4" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </span>
      </a>

      <div class="mb-4 flex justify-center">
        ${brandHeader("Staff, customer and crew sign-in")}
      </div>

      <div class="card p-6">
        <div class="text-lg font-extrabold mb-1">Sign in</div>
        <div id="lgSub" class="text-sm text-black/60 mb-5">OnPoint Installers staff, customers and crews: start with your email.</div>
        ${expiredNote ? `<div class="mb-4 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-sm px-3 py-2">${expiredNote}</div>` : ""}
        ${setNote ? `<div class="mb-4 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-sm px-3 py-2">${setNote}</div>` : ""}

        <div id="lgSent" class="hidden"></div>
        <div id="msWrap" class="hidden mb-4">
          <a href="/api/auth/microsoft/start" class="w-full inline-flex items-center justify-center gap-2.5 rounded-xl border border-black/20 bg-white px-4 py-2.5 text-sm font-bold text-ink-900 hover:bg-slate-50">
            <svg width="18" height="18" viewBox="0 0 21 21" aria-hidden="true"><rect x="1" y="1" width="9" height="9" fill="#f25022"/><rect x="11" y="1" width="9" height="9" fill="#7fba00"/><rect x="1" y="11" width="9" height="9" fill="#00a4ef"/><rect x="11" y="11" width="9" height="9" fill="#ffb900"/></svg>
            Sign in with Microsoft
          </a>
          <div class="flex items-center gap-3 my-4 text-xs text-black/40"><span class="flex-1 h-px bg-black/10"></span>or with your password<span class="flex-1 h-px bg-black/10"></span></div>
        </div>
        <form id="loginForm" class="space-y-4">
          <div>
            <div class="label mb-1">Email</div>
            <input id="email" class="input" type="email" autocomplete="username"
              placeholder="you@company.com" required />
          </div>

          <div id="lgPw" class="hidden">
            <div class="label mb-1">Password</div>
            <input id="password" class="input" type="password" autocomplete="current-password"
              placeholder="Your password" />
          </div>

          <label id="lgRem" class="hidden flex items-center gap-2 text-sm text-black/70">
            <input id="remember" type="checkbox" class="h-4 w-4 rounded border-black/20" checked />
            Remember me
          </label>

          <button id="lgBtn" class="btn-primary w-full" type="submit">Continue</button>

          <div id="lgForgot" class="hidden text-center">
            <button type="button" id="forgotLink" class="text-sm font-semibold text-brand-600 hover:underline">Forgot password?</button>
          </div>
          <div id="lgAlt" class="text-center text-xs text-black/50">Crew on a shared device? <a href="#/field" class="font-semibold text-brand-600 hover:underline">Use your crew code</a></div>

          <div class="text-sm text-red-700 min-h-[1.25rem]">${message}</div>
        </form>
      </div>

      <div class="mt-4 text-center text-xs text-white/50">
        © ${new Date().getFullYear()} OnPoint Installers
      </div>
    </div>
  `;

  // 12/15 one login page: the email decides the path. Staff get the password
  // (or Microsoft); customers and crews get a sign-in link by email and land in
  // their own portal. The answer for a customer, a crew or an unknown email is the same.
  let staff = false;
  const showStaff = (ms) => {
    staff = true;
    ["lgPw", "lgRem", "lgForgot"].forEach((id) => document.getElementById(id)?.classList.remove("hidden"));
    document.getElementById("lgAlt")?.classList.add("hidden");
    if (ms) document.getElementById("msWrap")?.classList.remove("hidden");
    document.getElementById("lgBtn").textContent = "Sign in";
    document.getElementById("lgSub").textContent = "Enter your password, or sign in with Microsoft.";
    const pw = document.getElementById("password");
    pw.required = true;
    pw.focus();
    if (emailConfigured === false) document.getElementById("lgForgot")?.classList.add("hidden");
  };
  const showSent = (email, emailed) => {
    const box = document.getElementById("lgSent");
    document.getElementById("loginForm").classList.add("hidden");
    document.getElementById("lgSub").classList.add("hidden");
    box.classList.remove("hidden");
    const safe = String(email).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    box.innerHTML = (emailed
      ? `<div class="text-sm text-black/70 mb-3">If <b>${safe}</b> has access, a sign-in link is on its way. It works for one hour. Nothing in a few minutes? Check your spam folder, or ask your OnPoint Installers contact.</div>`
      : `<div class="text-sm text-black/70 mb-3">Thanks. If <b>${safe}</b> has access, the OnPoint Installers office has your request and will send your sign-in link. Need it sooner? Ask your project manager or the office.</div>`)
      + `<button type="button" id="lgAgain" class="text-sm font-semibold text-brand-600 hover:underline">Use a different email</button>`;
    document.getElementById("lgAgain").onclick = () => loginPage(routeFn);
  };

  document.getElementById("loginForm").onsubmit = async (e) => {
    e.preventDefault();

    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;
    const remember = document.getElementById("remember").checked;

    if (!staff) {
      const btn = document.getElementById("lgBtn");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { document.getElementById("email").focus(); return; }
      btn.disabled = true; btn.textContent = "Checking…";
      try {
        const d = await api("/auth/start", { method: "POST", body: JSON.stringify({ email }) });
        try { if (d.kind === "staff") sessionStorage.setItem("opi_login_email", email); } catch (_) {}
        btn.disabled = false;
        if (d.kind === "staff") return showStaff(d.microsoft);
        return showSent(email, d.emailed);
      } catch (err) {
        btn.disabled = false; btn.textContent = "Continue";
        const m = document.querySelector("#loginForm .text-red-700");
        if (m) m.textContent = (err && err.message) || "Something went wrong. Try again.";
        return;
      }
    }

    try {
      const data = await api("/login", {
        method: "POST",
        body: JSON.stringify({ email, password })
      });

      setToken(data.access_token, remember);
      location.hash = "#/start";
      routeFn();
    } catch (err) {
      console.error("Login error:", err);
      loginPage(routeFn, err && err.status === 429 ? "Too many failed sign-ins. Wait 15 minutes, or reset your password." : "Login failed. Check email/password.");
    }
  };

  document.getElementById("forgotLink").onclick = () => renderForgot(root, routeFn);

  // Forgot-password relies on email delivery — hide it until SMTP is configured.
  let emailConfigured = null;
  api("/config").then((c) => {
    emailConfigured = !!(c && c.email_enabled);
    if (c && !c.email_enabled) document.getElementById("lgForgot")?.classList.add("hidden");
  }).catch(() => {});
  // Back from a failed Microsoft sign-in or a timed-out session: that's staff, so go
  // straight to the password step.
  try { const last = sessionStorage.getItem("opi_login_email"); if (last) document.getElementById("email").value = last; } catch (_) {}
  if (ssoErr || expiredNote || setNote || message) {
    api("/config").then((c) => showStaff(!!(c && c.microsoft_enabled))).catch(() => showStaff(false));
  }
}

function renderForgot(root, routeFn) {
  root.innerHTML = `
    <div class="w-full max-w-md">
      <div class="mb-4 flex justify-center">${brandHeader()}</div>
      <div class="card p-6">
        <div class="text-lg font-extrabold mb-1">Reset your password</div>
        <div class="text-sm text-black/60 mb-5">Enter your email and we'll send you a link to set a new password.</div>
        <form id="forgotForm" class="space-y-4">
          <div><div class="label mb-1">Email</div><input id="fpEmail" class="input" type="email" autocomplete="username" required /></div>
          <button class="btn-primary w-full" type="submit">Send reset link</button>
          <div id="fpMsg" class="text-sm min-h-[1.25rem]"></div>
        </form>
        <button type="button" id="backToLogin" class="mt-3 text-sm font-semibold text-brand-600 hover:underline">← Back to sign in</button>
      </div>
      <div class="mt-4 text-center text-xs text-white/50">© ${new Date().getFullYear()} OnPoint Installers</div>
    </div>`;
  document.getElementById("backToLogin").onclick = () => loginPage(routeFn);
  document.getElementById("forgotForm").onsubmit = async (e) => {
    e.preventDefault();
    const msg = document.getElementById("fpMsg");
    const email = document.getElementById("fpEmail").value.trim();
    msg.className = "text-sm min-h-[1.25rem] text-black/60";
    msg.textContent = "Sending…";
    try { await api("/auth/forgot-password", { method: "POST", body: JSON.stringify({ email }) }); } catch (_) {}
    msg.className = "text-sm min-h-[1.25rem] text-emerald-700";
    msg.textContent = "If that email is registered, a reset link is on its way — check your inbox.";
  };
}