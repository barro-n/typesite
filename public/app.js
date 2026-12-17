(() => {
  "use strict";

  const WORD_COUNT = 50;
  const MAX_EXTRA_CHARS = 12;

  // --- App State ---
  const state = {
    user: null,
    view: "test",
    lbScope: "all",
    authMode: "login",

    // Typing test state
    testToken: null,
    words: [],
    typedWords: [],
    wordIdx: 0,
    startedAt: null,
    finished: false,
    timerId: null,
    samples: [], // { sec, wpm, raw }
    totalKeystrokes: 0,
    correctKeystrokes: 0,
    scrollLine: 0,

    // Pending guest submission (if user finishes before signing in)
    pendingSubmission: null,
  };

  // --- DOM Refs ---
  const $ = (id) => document.getElementById(id);

  const els = {
    brandBtn: $("brand-btn"),
    navBtns: document.querySelectorAll(".nav-btn"),
    navProfileBtn: $("nav-profile-btn"),
    authBar: $("auth-bar"),

    // Test view
    typingArena: $("typing-arena"),
    personalTarget: $("personal-target"),
    hudProgress: $("hud-progress"),
    hudWpm: $("hud-wpm"),
    hudTime: $("hud-time"),
    wordsStage: $("words-stage"),
    wordsViewport: $("words-viewport"),
    wordsList: $("words-list"),
    caret: $("caret"),
    typingInput: $("typing-input"),
    focusOverlay: $("focus-overlay"),
    restartBtn: $("restart-btn"),

    // Results
    resultPanel: $("result-panel"),
    resultBanner: $("result-banner"),
    resWpm: $("res-wpm"),
    resAcc: $("res-acc"),
    resRaw: $("res-raw"),
    resTime: $("res-time"),
    resChars: $("res-chars"),
    wpmChart: $("wpm-chart"),
    guestSaveCta: $("guest-save-cta"),
    guestSaveWpm: $("guest-save-wpm"),
    guestSaveBtn: $("guest-save-btn"),
    nextTestBtn: $("next-test-btn"),
    resLeaderboardBtn: $("res-leaderboard-btn"),

    // Leaderboard
    lbSummary: $("lb-summary"),
    lbSubtabs: document.querySelectorAll(".subtab"),
    lbPodium: $("lb-podium"),
    lbEmpty: $("lb-empty"),
    lbStartBtn: $("lb-start-btn"),
    lbTable: $("lb-table"),
    lbTbody: $("lb-tbody"),
    recentTable: $("recent-table"),
    recentTbody: $("recent-tbody"),

    // Profile
    profileBackBtn: $("profile-back-btn"),
    profileAvatar: $("profile-avatar"),
    profileDisplayName: $("profile-display-name"),
    profileUsername: $("profile-username"),
    profileRankBadge: $("profile-rank-badge"),
    profileStats: $("profile-stats"),
    profileEmpty: $("profile-empty"),
    profileTable: $("profile-table"),
    profileTbody: $("profile-tbody"),

    // Auth Modal
    authModal: $("auth-modal"),
    authModalTitle: $("auth-modal-title"),
    closeAuthBtn: $("close-auth-btn"),
    authTabs: document.querySelectorAll(".auth-tab"),
    authForm: $("auth-form"),
    authUsername: $("auth-username"),
    fieldDisplayName: $("field-display-name"),
    authDisplayName: $("auth-display-name"),
    authPassword: $("auth-password"),
    authError: $("auth-error"),
    authSubmitBtn: $("auth-submit-btn"),

    toast: $("toast"),
  };

  // --- Utilities ---
  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.add("hidden"), 3000);
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function initials(name) {
    const clean = (name || "?").trim();
    const parts = clean.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase();
  }

  function timeAgo(isoStr) {
    const dt = new Date(isoStr);
    const diffSec = Math.max(0, Math.floor((Date.now() - dt.getTime()) / 1000));
    if (diffSec < 60) return "just now";
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
    return dt.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  // --- Navigation ---
  function setView(viewName, profileUsername = null) {
    state.view = viewName;
    document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
    const target = $(`view-${viewName}`);
    if (target) target.classList.add("active");

    els.navBtns.forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.view === viewName);
    });

    if (viewName === "test") {
      if (!state.finished) {
        focusTypingInput();
        requestAnimationFrame(updateCaretPosition);
      }
    } else if (viewName === "leaderboard") {
      loadLeaderboard(state.lbScope);
    } else if (viewName === "profile") {
      const uname = profileUsername || (state.user && state.user.username);
      if (uname) loadProfile(uname, Boolean(profileUsername && (!state.user || profileUsername !== state.user.username)));
    }
  }

  // --- Auth UI ---
  function renderAuthBar() {
    if (!state.user) {
      els.navProfileBtn.classList.add("hidden");
      els.personalTarget.classList.add("hidden");
      els.authBar.innerHTML = `<button class="btn btn-ghost" id="open-auth-btn" type="button">sign in</button>`;
      $("open-auth-btn").addEventListener("click", () => openAuthModal("login"));
      return;
    }

    els.navProfileBtn.classList.remove("hidden");
    const pbText = state.user.best_wpm ? `${state.user.best_wpm} wpm` : "no pb";
    els.authBar.innerHTML = `
      <button class="user-pill" id="user-pill-btn" type="button" title="View your stats">
        <span class="user-avatar">${escapeHtml(initials(state.user.display_name))}</span>
        <span>${escapeHtml(state.user.display_name)}</span>
        <span class="user-pb-tag">${escapeHtml(pbText)}</span>
      </button>
      <button class="logout-btn" id="logout-btn" type="button" title="Sign out" aria-label="Sign out">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
      </button>
    `;

    $("user-pill-btn").addEventListener("click", () => setView("profile", state.user.username));
    $("logout-btn").addEventListener("click", handleLogout);

    // Show target to beat right above the typing arena
    if (state.user.next_ahead) {
      const ahead = state.user.next_ahead;
      els.personalTarget.innerHTML = `rank <strong>#${state.user.rank}</strong> · <strong>+${ahead.gap} wpm</strong> to pass ${escapeHtml(ahead.display_name)}`;
      els.personalTarget.classList.remove("hidden");
    } else if (state.user.rank === 1 && state.user.best_wpm) {
      els.personalTarget.innerHTML = `rank <strong>#1</strong> · current leader (${state.user.best_wpm} wpm)`;
      els.personalTarget.classList.remove("hidden");
    } else if (state.user.best_wpm) {
      els.personalTarget.innerHTML = `pb <strong>${state.user.best_wpm} wpm</strong>`;
      els.personalTarget.classList.remove("hidden");
    } else {
      els.personalTarget.classList.add("hidden");
    }
  }

  async function refreshMe() {
    try {
      const data = await api("/api/auth/me");
      state.user = data.user;
    } catch {
      state.user = null;
    }
    renderAuthBar();
  }

  function openAuthModal(mode = "login") {
    state.authMode = mode;
    els.authError.classList.add("hidden");
    els.authModal.classList.remove("hidden");
    updateAuthModalMode();
    els.authUsername.focus();
  }

  function closeAuthModal() {
    els.authModal.classList.add("hidden");
    els.authForm.reset();
    els.authError.classList.add("hidden");
    if (state.view === "test" && !state.finished) {
      focusTypingInput();
    }
  }

  function updateAuthModalMode() {
    const isReg = state.authMode === "register";
    els.authModalTitle.textContent = isReg ? "create account" : "sign in";
    els.authSubmitBtn.textContent = isReg ? "create account" : "sign in";
    els.fieldDisplayName.classList.toggle("hidden", !isReg);
    els.authPassword.setAttribute("autocomplete", isReg ? "new-password" : "current-password");
    els.authTabs.forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.authMode === state.authMode);
    });
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    els.authError.classList.add("hidden");
    const username = els.authUsername.value.trim();
    const display_name = els.authDisplayName.value.trim();
    const password = els.authPassword.value;

    els.authSubmitBtn.disabled = true;
    try {
      const endpoint = state.authMode === "register" ? "/api/auth/register" : "/api/auth/login";
      const payload =
        state.authMode === "register"
          ? { username, display_name, password }
          : { username, password };
      await api(endpoint, { method: "POST", body: JSON.stringify(payload) });
      await refreshMe();
      closeAuthModal();
      showToast(state.authMode === "register" ? `Welcome, ${state.user.display_name}!` : `Signed in as ${state.user.display_name}`);

      // Retroactively submit pending guest run if one exists!
      if (state.pendingSubmission) {
        const pending = state.pendingSubmission;
        state.pendingSubmission = null;
        await submitCompletedTest(pending.testToken, pending.typedWords, pending.elapsedSec);
      }
    } catch (err) {
      els.authError.textContent = err.message;
      els.authError.classList.remove("hidden");
    } finally {
      els.authSubmitBtn.disabled = false;
    }
  }

  async function handleLogout() {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      // ignore
    }
    state.user = null;
    renderAuthBar();
    showToast("Signed out");
    if (state.view === "profile") setView("test");
  }

  // --- Typing Engine ---
  async function startNewTest() {
    clearInterval(state.timerId);
    state.timerId = null;
    state.startedAt = null;
    state.finished = false;
    state.wordIdx = 0;
    state.samples = [];
    state.totalKeystrokes = 0;
    state.correctKeystrokes = 0;
    state.scrollLine = 0;
    state.pendingSubmission = null;

    els.typingArena.classList.remove("hidden", "is-typing");
    els.resultPanel.classList.add("hidden");
    els.hudProgress.textContent = `0/${WORD_COUNT}`;
    els.hudWpm.textContent = "0";
    els.hudTime.textContent = "0.0s";
    els.wordsList.style.transform = "translateY(0px)";
    els.typingInput.value = "";

    try {
      const data = await api("/api/tests/start", { method: "POST" });
      state.testToken = data.test_token;
      state.words = data.words;
    } catch (err) {
      showToast("Could not load new test from server.");
      return;
    }

    state.typedWords = state.words.map(() => "");
    renderAllWords();
    focusTypingInput();
    requestAnimationFrame(updateCaretPosition);
  }

  function renderAllWords() {
    const frag = document.createDocumentFragment();
    state.words.forEach((word, idx) => {
      const wordEl = document.createElement("div");
      wordEl.className = "word";
      wordEl.dataset.index = String(idx);
      for (let i = 0; i < word.length; i++) {
        const span = document.createElement("span");
        span.className = "letter";
        span.textContent = word[i];
        wordEl.appendChild(span);
      }
      frag.appendChild(wordEl);
    });
    els.wordsList.innerHTML = "";
    els.wordsList.appendChild(frag);
  }

  function renderWord(idx) {
    const wordEl = els.wordsList.children[idx];
    if (!wordEl) return;
    const target = state.words[idx];
    const typed = state.typedWords[idx] || "";
    const isPast = idx < state.wordIdx;

    wordEl.innerHTML = "";
    let hasError = false;

    for (let i = 0; i < target.length; i++) {
      const span = document.createElement("span");
      span.className = "letter";
      span.textContent = target[i];
      if (i < typed.length) {
        if (typed[i] === target[i]) {
          span.classList.add("correct");
        } else {
          span.classList.add("incorrect");
          hasError = true;
        }
      } else if (isPast) {
        hasError = true;
      }
      wordEl.appendChild(span);
    }

    if (typed.length > target.length) {
      hasError = true;
      const extra = typed.slice(target.length, target.length + MAX_EXTRA_CHARS);
      for (let i = 0; i < extra.length; i++) {
        const span = document.createElement("span");
        span.className = "letter extra";
        span.textContent = extra[i];
        wordEl.appendChild(span);
      }
    }

    wordEl.classList.toggle("has-error", isPast && hasError);
  }

  function getLineHeight() {
    const firstWord = els.wordsList.children[0];
    return firstWord ? firstWord.offsetHeight : 48;
  }

  function updateCaretPosition() {
    const wordEl = els.wordsList.children[state.wordIdx];
    if (!wordEl) return;

    const lineH = getLineHeight();
    const currentLine = Math.round(wordEl.offsetTop / lineH);

    // Keep active line on row 0 or 1 (smooth Monkeytype 3-line scrolling)
    const desiredScroll = Math.max(0, currentLine - 1);
    if (desiredScroll !== state.scrollLine) {
      state.scrollLine = desiredScroll;
      els.wordsList.style.transform = `translateY(${-state.scrollLine * lineH}px)`;
    }

    const typedLen = (state.typedWords[state.wordIdx] || "").length;
    const letters = wordEl.children;

    let left = wordEl.offsetLeft;
    if (typedLen > 0) {
      const refIdx = Math.min(typedLen - 1, letters.length - 1);
      const refEl = letters[refIdx];
      if (refEl) {
        left = wordEl.offsetLeft + refEl.offsetLeft + refEl.offsetWidth;
      }
    }

    const top = wordEl.offsetTop - state.scrollLine * lineH;
    els.caret.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  function computeLiveMetrics() {
    if (!state.startedAt) return { wpm: 0, raw: 0, elapsed: 0 };
    const elapsed = (performance.now() - state.startedAt) / 1000;
    if (elapsed <= 0.1) return { wpm: 0, raw: 0, elapsed };

    let correctChars = 0;
    let totalTyped = 0;

    for (let i = 0; i <= state.wordIdx && i < state.words.length; i++) {
      const target = state.words[i];
      const typed = state.typedWords[i] || "";
      totalTyped += typed.length;
      const minLen = Math.min(target.length, typed.length);
      for (let j = 0; j < minLen; j++) {
        if (typed[j] === target[j]) correctChars++;
      }
      if (i < state.wordIdx) {
        totalTyped += 1;
        if (typed === target) correctChars += 1;
      }
    }

    const minutes = elapsed / 60;
    return {
      wpm: Math.round((correctChars / 5) / minutes),
      raw: Math.round((totalTyped / 5) / minutes),
      elapsed,
    };
  }

  function ensureTimerStarted() {
    if (state.startedAt !== null) return;
    state.startedAt = performance.now();
    els.typingArena.classList.add("is-typing");

    state.timerId = setInterval(() => {
      if (state.finished) return;
      const { wpm, raw, elapsed } = computeLiveMetrics();
      els.hudWpm.textContent = String(wpm);
      els.hudTime.textContent = `${elapsed.toFixed(1)}s`;

      const sec = Math.floor(elapsed);
      if (sec >= 1 && (state.samples.length === 0 || state.samples[state.samples.length - 1].sec < sec)) {
        state.samples.push({ sec, wpm, raw });
      }
    }, 200);
  }

  function focusTypingInput() {
    els.focusOverlay.classList.add("hidden");
    els.typingInput.focus({ preventScroll: true });
  }

  function handleTypingKeydown(e) {
    if (state.view !== "test" || !els.authModal.classList.contains("hidden")) return;

    if (e.key === "Tab") {
      e.preventDefault();
      startNewTest();
      return;
    }

    if (state.finished) return;

    // Ignore modifier combos (Cmd+R, Ctrl+C, etc.)
    if (e.ctrlKey || e.metaKey || e.altKey) return;

    if (e.key === "Backspace") {
      e.preventDefault();
      const cur = state.typedWords[state.wordIdx] || "";
      if (cur.length > 0) {
        state.typedWords[state.wordIdx] = cur.slice(0, -1);
        renderWord(state.wordIdx);
      } else if (state.wordIdx > 0) {
        // Monkeytype behavior: allow backspacing into previous word if it was incorrect
        const prevTarget = state.words[state.wordIdx - 1];
        const prevTyped = state.typedWords[state.wordIdx - 1];
        if (prevTyped !== prevTarget) {
          state.wordIdx -= 1;
          renderWord(state.wordIdx);
          els.hudProgress.textContent = `${state.wordIdx}/${WORD_COUNT}`;
        }
      }
      updateCaretPosition();
      return;
    }

    if (e.key === " ") {
      e.preventDefault();
      const cur = state.typedWords[state.wordIdx] || "";
      // Prevent skipping empty word on accidental double space
      if (cur.length === 0) return;

      ensureTimerStarted();
      const prevIdx = state.wordIdx;
      state.wordIdx += 1;
      renderWord(prevIdx);
      els.hudProgress.textContent = `${Math.min(state.wordIdx, WORD_COUNT)}/${WORD_COUNT}`;

      if (state.wordIdx >= WORD_COUNT) {
        finishTest();
      } else {
        updateCaretPosition();
      }
      return;
    }

    // Printable single character (letters only in lowercase mode, still allow typing any printable char so errors register cleanly)
    if (e.key.length === 1) {
      e.preventDefault();
      const ch = e.key.toLowerCase();
      const target = state.words[state.wordIdx];
      const cur = state.typedWords[state.wordIdx] || "";

      if (cur.length >= target.length + MAX_EXTRA_CHARS) return;

      ensureTimerStarted();
      state.totalKeystrokes += 1;
      if (cur.length < target.length && ch === target[cur.length]) {
        state.correctKeystrokes += 1;
      }

      state.typedWords[state.wordIdx] = cur + ch;
      renderWord(state.wordIdx);
      updateCaretPosition();

      // Auto-complete immediately when the 50th word is typed accurately!
      if (state.wordIdx === WORD_COUNT - 1 && state.typedWords[state.wordIdx] === target) {
        els.hudProgress.textContent = `${WORD_COUNT}/${WORD_COUNT}`;
        finishTest();
      }
    }
  }

  async function finishTest() {
    if (state.finished) return;
    state.finished = true;
    clearInterval(state.timerId);
    state.timerId = null;

    const elapsedSec = Math.max(0.5, (performance.now() - state.startedAt) / 1000);
    const { wpm, raw } = computeLiveMetrics();
    state.samples.push({ sec: Number(elapsedSec.toFixed(1)), wpm, raw });

    els.typingArena.classList.add("hidden");
    els.resultPanel.classList.remove("hidden");

    await submitCompletedTest(state.testToken, state.typedWords, elapsedSec);
  }

  async function submitCompletedTest(testToken, typedWords, elapsedSec) {
    try {
      const data = await api("/api/tests/submit", {
        method: "POST",
        body: JSON.stringify({
          test_token: testToken,
          typed_words: typedWords,
          elapsed_sec: elapsedSec,
        }),
      });

      const r = data.result;
      els.resWpm.textContent = String(r.wpm);
      els.resAcc.textContent = `${r.accuracy}%`;
      els.resRaw.textContent = String(r.raw_wpm);
      els.resTime.textContent = `${r.elapsed_sec}s`;
      els.resChars.textContent = `${r.correct_chars}/${r.incorrect_chars}/${r.extra_chars}/${r.missed_chars}`;

      drawWpmChart(state.samples, r.wpm);

      if (!data.saved) {
        // Guest user
        state.pendingSubmission = { testToken, typedWords, elapsedSec };
        els.resultBanner.classList.add("hidden");
        els.guestSaveWpm.textContent = String(r.wpm);
        els.guestSaveCta.classList.remove("hidden");
      } else {
        els.guestSaveCta.classList.add("hidden");
        renderSavedBanner(data);
        await refreshMe();
      }
    } catch (err) {
      showToast(err.message || "Could not submit score.");
    }
  }

  function renderSavedBanner(data) {
    const r = data.result;
    els.resultBanner.className = "result-banner";

    if (!r.qualified) {
      els.resultBanner.classList.add("unqualified");
      els.resultBanner.innerHTML = `
        <span><strong>not ranked</strong> — accuracy was ${r.accuracy}% (need at least 75% to count on the leaderboard).</span>
      `;
      els.resultBanner.classList.remove("hidden");
      return;
    }

    let leftHtml = "";
    if (data.is_pb) {
      els.resultBanner.classList.add("pb");
      const diff = data.previous_best != null ? ` (+${(r.wpm - data.previous_best).toFixed(1)} wpm)` : "";
      leftHtml = `<span><span class="pb-badge">new personal best</span> <strong>${r.wpm} wpm</strong>${diff}</span>`;
    } else {
      leftHtml = `<span>run logged · personal best stays <strong>${data.previous_best} wpm</strong></span>`;
    }

    let rightHtml = "";
    if (data.rank != null) {
      let deltaTxt = "";
      if (data.rank_delta && data.rank_delta > 0) {
        deltaTxt = ` <span class="accent">↑${data.rank_delta}</span>`;
      }
      const nextTxt = data.next_ahead
        ? ` · ${data.next_ahead.gap} wpm behind ${escapeHtml(data.next_ahead.display_name)}`
        : " · #1 on the leaderboard!";
      rightHtml = `<span class="muted">rank <strong class="accent">#${data.rank}</strong> of ${data.total_ranked}${deltaTxt}${nextTxt}</span>`;
    }

    els.resultBanner.innerHTML = `${leftHtml}${rightHtml}`;
    els.resultBanner.classList.remove("hidden");
  }

  function drawWpmChart(samples, finalWpm) {
    const canvas = els.wpmChart;
    const ctx = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, rect.width || 600);
    const h = 170;

    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const pts = samples.length >= 2 ? samples : [
      { sec: 0, wpm: finalWpm, raw: finalWpm },
      { sec: 1, wpm: finalWpm, raw: finalWpm },
    ];

    const pad = { top: 18, right: 16, bottom: 26, left: 38 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;

    const maxVal = Math.max(
      40,
      ...pts.map((p) => Math.max(p.wpm, p.raw))
    );
    const yMax = Math.ceil(maxVal / 20) * 20;
    const maxSec = Math.max(1, pts[pts.length - 1].sec);

    const xOf = (sec) => pad.left + (sec / maxSec) * plotW;
    const yOf = (val) => pad.top + plotH - (val / yMax) * plotH;

    // Grid lines
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.fillStyle = "#646669";
    ctx.font = "11px 'JetBrains Mono', monospace";
    ctx.lineWidth = 1;

    const steps = 4;
    for (let i = 0; i <= steps; i++) {
      const val = Math.round((yMax / steps) * i);
      const y = yOf(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      ctx.fillText(String(val), 4, y + 4);
    }

    // Raw WPM line (subtle dashed)
    ctx.save();
    ctx.strokeStyle = "rgba(139, 141, 145, 0.5)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = xOf(p.sec);
      const y = yOf(p.raw);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    // Net WPM area fill (NU Scarlet)
    const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    grad.addColorStop(0, "rgba(229, 25, 35, 0.26)");
    grad.addColorStop(1, "rgba(229, 25, 35, 0.0)");

    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = xOf(p.sec);
      const y = yOf(p.wpm);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(xOf(pts[pts.length - 1].sec), pad.top + plotH);
    ctx.lineTo(xOf(pts[0].sec), pad.top + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Net WPM line (NU Scarlet)
    ctx.strokeStyle = "#e51923";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = xOf(p.sec);
      const y = yOf(p.wpm);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // X-axis end label
    ctx.fillStyle = "#646669";
    ctx.fillText(`${maxSec.toFixed(0)}s`, w - pad.right - 22, h - 6);
    ctx.fillText("wpm", pad.left, h - 6);
  }

  // --- Leaderboard ---
  async function loadLeaderboard(scope) {
    state.lbScope = scope;
    els.lbSubtabs.forEach((t) => t.classList.toggle("active", t.dataset.scope === scope));

    if (scope === "recent") {
      els.lbPodium.classList.add("hidden");
      els.lbTable.classList.add("hidden");
      try {
        const data = await api("/api/recent");
        renderRecentRuns(data.runs || []);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }

    els.recentTable.classList.add("hidden");
    try {
      const data = await api(`/api/leaderboard?scope=${encodeURIComponent(scope)}`);
      renderLeaderboard(data);
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderLeaderboard(data) {
    const s = data.summary || {};
    els.lbSummary.innerHTML = `
      <div class="summary-pill"><strong>${s.players || 0}</strong>typists</div>
      <div class="summary-pill"><strong>${s.total_runs || 0}</strong>runs</div>
      <div class="summary-pill"><strong>${s.top_wpm != null ? s.top_wpm + " wpm" : "—"}</strong>record</div>
    `;

    const entries = data.entries || [];
    if (entries.length === 0) {
      els.lbPodium.classList.add("hidden");
      els.lbTable.classList.add("hidden");
      els.lbEmpty.classList.remove("hidden");
      return;
    }

    els.lbEmpty.classList.add("hidden");

    // Top 3 podium
    const top3 = entries.slice(0, 3);
    els.lbPodium.innerHTML = top3
      .map((e) => {
        const medal = e.rank === 1 ? "#1 · fastest" : e.rank === 2 ? "#2 · runner-up" : "#3 · bronze";
        return `
          <div class="podium-card rank-${e.rank}" data-username="${escapeHtml(e.username)}">
            <div class="podium-rank">${medal}</div>
            <div class="podium-name">${escapeHtml(e.display_name)}</div>
            <div class="podium-handle">@${escapeHtml(e.username)}</div>
            <div class="podium-wpm">${e.best_wpm} <span style="font-size:0.85rem;font-weight:500;color:var(--text-subtle)">wpm</span></div>
            <div class="podium-sub">${e.best_accuracy}% acc · ${e.attempts_count} ${e.attempts_count === 1 ? "run" : "runs"}</div>
          </div>
        `;
      })
      .join("");
    els.lbPodium.classList.remove("hidden");

    els.lbPodium.querySelectorAll(".podium-card").forEach((card) => {
      card.addEventListener("click", () => setView("profile", card.dataset.username));
    });

    // Full table
    const myId = state.user ? state.user.id : null;
    els.lbTbody.innerHTML = entries
      .map((e) => {
        const isMe = myId === e.user_id;
        return `
          <tr class="clickable ${isMe ? "is-me" : ""}" data-username="${escapeHtml(e.username)}">
            <td class="col-rank">${e.rank}</td>
            <td>
              <span class="typist-cell">
                <span class="user-avatar">${escapeHtml(initials(e.display_name))}</span>
                <span>
                  <span class="typist-name">${escapeHtml(e.display_name)}</span>
                  <span class="typist-handle">@${escapeHtml(e.username)}</span>
                  ${isMe ? '<span class="me-tag">you</span>' : ""}
                </span>
              </span>
            </td>
            <td class="num wpm-strong">${e.best_wpm}</td>
            <td class="num">${e.best_accuracy}%</td>
            <td class="num hide-sm">${e.avg_wpm}</td>
            <td class="num hide-sm">${e.attempts_count}</td>
            <td class="num hide-md muted">${timeAgo(e.best_at)}</td>
          </tr>
        `;
      })
      .join("");

    els.lbTbody.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => setView("profile", tr.dataset.username));
    });

    els.lbTable.classList.remove("hidden");
  }

  function renderRecentRuns(runs) {
    if (runs.length === 0) {
      els.recentTable.classList.add("hidden");
      els.lbEmpty.classList.remove("hidden");
      return;
    }

    els.lbEmpty.classList.add("hidden");
    els.recentTbody.innerHTML = runs
      .map((r) => `
        <tr class="clickable" data-username="${escapeHtml(r.username)}">
          <td>
            <span class="typist-cell">
              <span class="user-avatar">${escapeHtml(initials(r.display_name))}</span>
              <span>
                <span class="typist-name">${escapeHtml(r.display_name)}</span>
                <span class="typist-handle">@${escapeHtml(r.username)}</span>
              </span>
            </span>
          </td>
          <td class="num ${r.qualified ? "wpm-strong" : "muted"}">${r.wpm}</td>
          <td class="num muted">${r.raw_wpm}</td>
          <td class="num ${r.qualified ? "" : "badge-low"}">${r.accuracy}%</td>
          <td class="num hide-sm muted">${r.elapsed_sec}s</td>
          <td class="num muted">${timeAgo(r.created_at)}</td>
        </tr>
      `)
      .join("");

    els.recentTbody.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => setView("profile", tr.dataset.username));
    });

    els.recentTable.classList.remove("hidden");
  }

  // --- Profile ---
  async function loadProfile(username, showBack) {
    els.profileBackBtn.classList.toggle("hidden", !showBack);
    try {
      const data = await api(`/api/users/${encodeURIComponent(username)}`);
      const p = data.profile;
      els.profileAvatar.textContent = initials(p.display_name);
      els.profileDisplayName.textContent = p.display_name;
      els.profileUsername.textContent = `@${p.username}`;
      els.profileRankBadge.textContent = p.rank ? `rank #${p.rank} of ${p.total_ranked}` : "unranked";

      els.profileStats.innerHTML = `
        <div class="stat-card">
          <div class="stat-card-label">best wpm</div>
          <div class="stat-card-value accent">${p.best_wpm != null ? p.best_wpm : "—"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-card-label">average wpm</div>
          <div class="stat-card-value">${p.avg_wpm != null ? p.avg_wpm : "—"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-card-label">avg accuracy</div>
          <div class="stat-card-value">${p.avg_accuracy != null ? p.avg_accuracy + "%" : "—"}</div>
        </div>
        <div class="stat-card">
          <div class="stat-card-label">total runs</div>
          <div class="stat-card-value">${p.total_attempts}</div>
        </div>
      `;

      const history = data.history || [];
      if (history.length === 0) {
        els.profileTable.classList.add("hidden");
        els.profileEmpty.classList.remove("hidden");
      } else {
        els.profileEmpty.classList.add("hidden");
        els.profileTbody.innerHTML = history
          .map((h) => `
            <tr>
              <td class="num ${h.qualified ? "wpm-strong" : "muted"}">${h.wpm}</td>
              <td class="num muted">${h.raw_wpm}</td>
              <td class="num">${h.accuracy}%</td>
              <td class="num muted">${h.elapsed_sec}s</td>
              <td>${h.qualified ? '<span class="badge-ok">ranked</span>' : '<span class="badge-low">low acc</span>'}</td>
              <td class="num muted">${timeAgo(h.created_at)}</td>
            </tr>
          `)
          .join("");
        els.profileTable.classList.remove("hidden");
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // --- Event Wiring ---
  function bindEvents() {
    els.brandBtn.addEventListener("click", () => setView("test"));

    els.navBtns.forEach((btn) => {
      btn.addEventListener("click", () => setView(btn.dataset.view));
    });

    els.wordsStage.addEventListener("click", focusTypingInput);
    els.typingInput.addEventListener("focus", () => els.focusOverlay.classList.add("hidden"));
    els.typingInput.addEventListener("blur", () => {
      if (state.view === "test" && !state.finished && els.authModal.classList.contains("hidden")) {
        els.focusOverlay.classList.remove("hidden");
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !els.authModal.classList.contains("hidden")) {
        closeAuthModal();
        return;
      }

      if (state.view === "test" && els.authModal.classList.contains("hidden")) {
        if (e.key === "Tab") {
          e.preventDefault();
          startNewTest();
          return;
        }
        // If user starts typing while arena isn't focused, focus & process immediately
        if (!state.finished && document.activeElement !== els.typingInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
          if (e.key.length === 1 || e.key === "Backspace") {
            focusTypingInput();
            handleTypingKeydown(e);
            return;
          }
        }
      }
    });

    els.typingInput.addEventListener("keydown", handleTypingKeydown);

    els.restartBtn.addEventListener("click", startNewTest);
    els.nextTestBtn.addEventListener("click", startNewTest);
    els.resLeaderboardBtn.addEventListener("click", () => setView("leaderboard"));
    els.guestSaveBtn.addEventListener("click", () => openAuthModal("register"));
    els.lbStartBtn.addEventListener("click", () => {
      setView("test");
      startNewTest();
    });

    els.lbSubtabs.forEach((tab) => {
      tab.addEventListener("click", () => loadLeaderboard(tab.dataset.scope));
    });

    els.profileBackBtn.addEventListener("click", () => setView("leaderboard"));

    // Auth modal events
    els.closeAuthBtn.addEventListener("click", closeAuthModal);
    els.authModal.addEventListener("click", (e) => {
      if (e.target === els.authModal) closeAuthModal();
    });
    els.authTabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        state.authMode = tab.dataset.authMode;
        updateAuthModalMode();
      });
    });
    els.authForm.addEventListener("submit", handleAuthSubmit);

    window.addEventListener("resize", () => {
      if (state.view === "test" && !state.finished) {
        updateCaretPosition();
      }
    });
  }

  // --- Boot ---
  async function init() {
    bindEvents();
    await refreshMe();
    await startNewTest();
  }

  init();
})();
