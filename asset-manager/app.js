import { $, $$, fail, sb, state, toast } from './core.js';

import { bindSyncBar, refresh, refreshPrices } from './data.js';

import { DISCLAIMER_ONE_LINE } from './legal.js';

import { GUEST_TABS, switchTab } from './render.js';

import { loadTwStocks } from './symbols.js';

function bindFakeButtonKeys() {
  const fake = e => {
    const el = e.target.closest?.('[role="button"]');
    if (!el || el.tagName === 'BUTTON' || el.getAttribute('aria-disabled') === 'true') return null;
    if (e.target.closest('input, textarea, select, [contenteditable="true"]')) return null;
    return el;
  };
  document.addEventListener('keydown', e => {
    const el = fake(e);
    if (!el) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      el.click();
    } else if (e.key === ' ' || e.key === 'Spacebar') e.preventDefault();
  });
  document.addEventListener('keyup', e => {
    const el = fake(e);
    if (el && (e.key === ' ' || e.key === 'Spacebar')) {
      e.preventDefault();
      el.click();
    }
  });
}

function bindNav() {
  $$('.bottom-nav button').forEach(b => {
    b.onclick = () => {
      switchTab(b.dataset.tab);
      window.scrollTo({
        top: 0
      });
    };
  });
  $('#refresh-btn').onclick = () => refreshPrices();
  $('#login-btn').onclick = () => {
    state.guest = false;
    $('#app-view').hidden = true;
    $('#auth-view').hidden = false;
  };
}

const AUTH_ERRORS = [ [ /invalid login credentials/i, 'Email 或密碼錯誤' ], [ /signups? not allowed|signup is disabled/i, '這個站台目前沒有開放註冊。若這是你自己的專案，到 Supabase 後台的 Authentication → Sign In / Providers 打開 Allow new users to sign up。' ], [ /user already registered|already been registered/i, '這個 Email 已經註冊過了，直接登入即可。' ], [ /password should be at least (\d+)/i, '密碼至少要 $1 碼' ], [ /email address .* is invalid|unable to validate email/i, 'Email 格式不正確' ], [ /email rate limit exceeded|over_email_send_rate_limit/i, '寄信次數達到上限（內建信箱一小時只有兩封），請稍後再試。' ], [ /for security purposes.*(\d+) seconds/i, '動作太頻繁，請等 $1 秒再試。' ], [ /email not confirmed/i, '這個帳號還沒有完成 Email 確認。' ], [ /network|failed to fetch/i, '連不上伺服器，檢查一下網路。' ] ];

function authError(err) {
  const m = String(err?.message || err || '');
  for (const [re, out] of AUTH_ERRORS) {
    const hit = m.match(re);
    if (hit) return out.replace('$1', hit[1] ?? '');
  }
  return m;
}

function bindAuth() {
  const form = $('#auth-form');
  const submit = $('#auth-submit');
  const toggle = $('#auth-toggle');
  const switchText = $('#auth-switch-text');
  const msg = $('#auth-msg');
  toggle.onclick = () => {
    state.authMode = state.authMode === 'login' ? 'signup' : 'login';
    const login = state.authMode === 'login';
    submit.textContent = login ? '登入' : '註冊';
    toggle.textContent = login ? '註冊' : '登入';
    switchText.textContent = login ? '還沒有帳號？' : '已經有帳號？';
    form.password.autocomplete = login ? 'current-password' : 'new-password';
    msg.textContent = '';
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (!sb) return;
    const email = form.email.value.trim();
    const password = form.password.value;
    submit.disabled = true;
    msg.textContent = '';
    try {
      if (state.authMode === 'signup') {
        const {data: data, error: error} = await sb.auth.signUp({
          email: email,
          password: password
        });
        if (error) throw error;
        if (!data.session) {
          msg.textContent = '註冊成功，但這個站台要求 Email 確認。' + '若沒收到信，請站台管理者到 Supabase 後台把 Confirm email 關掉。';
        }
      } else {
        const {error: error} = await sb.auth.signInWithPassword({
          email: email,
          password: password
        });
        if (error) throw error;
      }
    } catch (err) {
      msg.textContent = authError(err);
    } finally {
      submit.disabled = false;
    }
  };
  $('#auth-forgot').onclick = async () => {
    if (!sb) return;
    const email = form.email.value.trim();
    if (!email) return msg.textContent = '請先輸入 Email';
    const {error: error} = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: location.href.split('#')[0]
    });
    msg.textContent = error ? authError(error) : '已寄出重設密碼信。（提醒：內建信箱一小時只寄得出兩封，沒收到就是被限流了。）';
  };
}

const GO_TAB = {
  trade: 'holdings',
  themes: 'themes',
  journal: 'journal'
};

const goParam = () => {
  try {
    return new URL(location.href).searchParams.get('go') || '';
  } catch {
    return '';
  }
};

const startTab = () => GO_TAB[goParam()] || 'overview';

async function runStartAction() {
  if (goParam() !== 'trade' || !state.user) return;
  history.replaceState(null, '', location.pathname + location.hash);
  const {logTrade: logTrade} = await (import('./forms.js'));
  logTrade();
}

async function setUser(user) {
  const changedUser = (user?.id ?? null) !== (state.user?.id ?? null);
  state.user = user;
  if (user) state.guest = false;
  $('#auth-view').hidden = !!user || state.guest;
  $('#app-view').hidden = !user && !state.guest;
  if (user && changedUser) {
    state.tab = startTab();
    await refresh();
    if (!state.rules.length) {
      try {
        const {error: error} = await sb.rpc('bootstrap_me', {});
        if (!error) await refresh();
      } catch {}
    }
  }
}

async function enterGuest() {
  state.guest = true;
  state.user = null;
  state.tab = GUEST_TABS[0];
  $('#auth-view').hidden = true;
  $('#app-view').hidden = false;
  await refresh();
}

async function init() {
  bindAuth();
  bindNav();
  bindFakeButtonKeys();
  bindSyncBar();
  $('#guest-btn').onclick = () => enterGuest().catch(fail);
  const legal = $('#auth-legal');
  if (legal) legal.textContent = DISCLAIMER_ONE_LINE;
  await loadTwStocks();
  if (!sb) {
    $('#config-warning').hidden = false;
    $('#auth-view').hidden = false;
    return;
  }
  const {data: {session: session}} = await sb.auth.getSession();
  await setUser(session?.user ?? null);
  if (!session?.user) $('#auth-view').hidden = false;
  await runStartAction();
  sb.auth.onAuthStateChange((event, session) => {
    setTimeout(async () => {
      if (event === 'PASSWORD_RECOVERY') {
        const pw = prompt('請輸入新密碼（至少 6 碼）');
        if (pw) {
          const {error: error} = await sb.auth.updateUser({
            password: pw
          });
          toast(error ? error.message : '密碼已更新');
        }
      }
      if (!session?.user) state.guest = false;
      setUser(session?.user ?? null);
      if (!session?.user) $('#auth-view').hidden = false;
    }, 0);
  });
}

function registerSw() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  let hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) toast('程式已更新，重新整理一次就是新版', 6e3);
    hadController = true;
  });
  navigator.serviceWorker.register('./sw.js').catch(e => console.warn('sw 註冊失敗', e));
}

init();

registerSw();
