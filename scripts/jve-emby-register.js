(() => {
  "use strict";
  const app = document.querySelector("#app");
  if (!app) return;
  let mounted;

  const style = document.createElement("style");
  style.textContent = `
    .jve-register-mode .login-form {
      display:grid; grid-template-columns:repeat(2,minmax(0,1fr));
    }
    .jve-register-mode .login-form > label.login-field { min-width:0; }
    .jve-register-mode .login-form > :not(label.login-field) { grid-column:1 / -1; }
    @media (min-width:601px) {
      .jve-register-mode .login-column {
        --jve-register-card-width:calc(var(--login-card-width) * 1.5);
        min-width:min(100%,var(--jve-register-card-width));
      }
      body.panel-view.entry-view.cinema-login .jve-register-mode .login-card {
        width:var(--jve-register-card-width);
        margin-inline-start:max(0px,calc(var(--title-center,44%) - min(var(--jve-register-card-width),100%) / 2));
      }
    }
    .jve-invite-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px 18px; }
    .jve-invite-group { position:relative; display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:3px; }
    .jve-invite-separator {
      position:absolute; inset-inline-end:-18px; inset-block-start:50%; transform:translateY(-50%);
      width:18px; text-align:center; color:var(--text-secondary); pointer-events:none;
    }
    body .login-form .jve-invite .jve-invite-grid .jve-invite-group input.jve-invite-cell {
      width:100%; min-width:0; min-height:0; box-sizing:border-box; height:40px; padding:0;
      text-align:center; border-radius:6px; font-size:16px; font-variant-numeric:tabular-nums;
    }
    @media (max-width:600px) {
      .jve-invite-grid { grid-template-columns:repeat(2,minmax(0,1fr)); padding-inline-end:18px; }
      body.panel-view.entry-view.cinema-login .jve-register-mode .login-form { column-gap:10px; }
      .jve-register-mode .login-input-wrap > svg { display:none; }
      body.panel-view.entry-view.cinema-login .jve-register-mode .login-form .login-input-wrap > input {
        min-width:0; padding-inline:10px;
      }
      body.panel-view.entry-view.cinema-login .jve-register-mode .login-form .login-input-wrap > [name="pw"] {
        padding-inline-end:43px;
      }
    }
  `;
  document.head.append(style);

  function createInviteField() {
    const invite = document.createElement("div");
    invite.className = "login-field jve-invite";
    invite.setAttribute("role", "group");
    invite.setAttribute("aria-labelledby", "jve-invite-label");
    const label = document.createElement("label");
    label.id = "jve-invite-label";
    label.htmlFor = "jve-invite-1";
    label.textContent = "邀请码";
    const grid = document.createElement("div");
    grid.className = "jve-invite-grid";
    const cells = [];
    const codePattern = /^[0-9A-HJKMNP-TV-Z]+$/;
    for (let groupNumber = 0; groupNumber < 4; groupNumber++) {
      const group = document.createElement("div");
      group.className = "jve-invite-group";
      for (let column = 0; column < 4; column++) {
        const index = cells.length;
        const input = document.createElement("input");
        Object.assign(input, {
          id: `jve-invite-${index + 1}`, className: "jve-invite-cell", autocomplete: "off",
          autocapitalize: "characters", spellcheck: false, maxLength: 1, required: true,
        });
        input.setAttribute("aria-label", `邀请码第 ${index + 1} 位，共 16 位`);
        input.addEventListener("focus", () => input.select());
        input.addEventListener("input", () => {
          const value = input.value.toUpperCase();
          input.value = value.length === 1 && codePattern.test(value) ? value : "";
          if (input.value) cells[index + 1]?.focus();
        });
        input.addEventListener("keydown", (event) => {
          if (event.key === "Backspace" && !input.value && index > 0) {
            event.preventDefault();
            cells[index - 1].value = "";
            cells[index - 1].focus();
          } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            const next = cells[index + (event.key === "ArrowLeft" ? -1 : 1)];
            if (next) {
              event.preventDefault();
              next.focus();
            }
          }
        });
        input.addEventListener("paste", (event) => {
          event.preventDefault();
          const raw = (event.clipboardData?.getData("text") || "").replace(/[\s-]/g, "");
          if (!/^[A-Za-z0-9]{1,16}$/.test(raw)) return;
          const value = raw.toUpperCase();
          if (!codePattern.test(value)) return;
          const start = value.length === cells.length ? 0 : index;
          if (start + value.length > cells.length) return;
          Array.from(value, (char, offset) => { cells[start + offset].value = char; });
          cells[Math.min(start + value.length, cells.length - 1)].focus();
        });
        group.append(input);
        cells.push(input);
      }
      if (groupNumber < 3) {
        const separator = document.createElement("span");
        separator.className = "jve-invite-separator";
        separator.setAttribute("aria-hidden", "true");
        separator.textContent = "-";
        group.append(separator);
      }
      grid.append(group);
    }
    invite.append(label, grid);
    return { invite, cells };
  }

  function sync() {
    const form = app.querySelector("form#login");
    if (!form) {
      mounted = null;
      return;
    }
    if (mounted?.form !== form) {
      const username = form.querySelector('[name="username"]');
      const password = form.querySelector('[name="pw"]');
      const submit = form.querySelector(".login-submit");
      const caption = submit?.querySelector("span");
      const note = form.querySelector(".login-device-note");
      const error = form.querySelector(".login-error");
      if (!username || !password || !caption || !note || !error) return;

      const { invite, cells } = createInviteField();
      // Detach the field in login mode so it cannot affect the existing form layout.
      const link = document.createElement("a");
      link.className = "login-device-note";
      link.href = "#register";
      form.append(link);
      mounted = { form, username, password, submit, caption, note, error, invite, cells, link,
        buttonText: caption.textContent, buttonLabel: submit.getAttribute("aria-label") };
    }
    const state = mounted;
    const register = location.hash === "#register";
    if (register === state.register) return;
    const switching = state.register !== undefined;
    state.register = register;
    if (register) state.form.prepend(state.invite);
    else {
      state.invite.remove();
      state.cells.forEach((cell) => { cell.value = ""; });
    }
    state.password.required = register;
    state.password.autocomplete = register ? "new-password" : "current-password";
    if (switching || register) state.password.value = "";
    state.caption.textContent = register ? "注册账号" : state.buttonText;
    state.submit.setAttribute("aria-label", register ? "注册" : state.buttonLabel);
    const page = app.querySelector(".login-page");
    page?.classList.toggle("jve-register-mode", register);
    page?.setAttribute("aria-label", register ? "注册私人影院账号" : "登录私人影院");
    state.note.style.display = register ? "none" : "";
    state.link.href = register ? "#" : "#register";
    state.link.textContent = register ? "返回登录" : "使用邀请码注册";
    state.error.hidden = true;
  }

  app.addEventListener("submit", async (event) => {
    const state = mounted;
    if (!state?.register || event.target !== state.form) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (state.submit.disabled) return;
    state.submit.disabled = true;
    state.link.hidden = true;
    state.caption.textContent = "正在注册…";
    state.error.hidden = true;
    state.form.setAttribute("aria-busy", "true");
    try {
      const response = await fetch("/_jve/emby/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: state.username.value, password: state.password.value,
          invite: state.cells.map((cell) => cell.value).join("") }),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status !== 201) throw new Error(result.error || "暂时无法注册，请稍后再试");
      if (!state.form.isConnected) return;
      history.replaceState(null, "", location.pathname + location.search);
      sync();
      state.password.value = "";
      state.error.textContent = "注册成功，请使用刚设置的密码登录。";
      state.error.hidden = false;
      state.password.focus();
    } catch (error) {
      if (state.form.isConnected && state.register) {
        state.error.textContent = error.message || "注册失败，请稍后再试";
        state.error.hidden = false;
      }
    } finally {
      state.submit.disabled = false;
      state.link.hidden = false;
      state.caption.textContent = state.register ? "注册账号" : state.buttonText;
      state.form.removeAttribute("aria-busy");
    }
  }, true);

  new MutationObserver(sync).observe(app, { childList: true });
  window.addEventListener("hashchange", sync);
  sync();
})();
