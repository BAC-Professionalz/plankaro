(function () {
  'use strict';
  const KEY = 'planka-theme';
  function apply(theme) {
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
  }
  function current() {
    return localStorage.getItem(KEY) === 'dark' ? 'dark' : 'light';
  }
  function set(theme) {
    localStorage.setItem(KEY, theme);
    apply(theme);
    const btn = document.getElementById('planka-theme-toggle');
    if (btn) {
      btn.textContent = theme === 'dark' ? '☀ Light' : '🌙 Dark';
      btn.title = 'Switch to ' + (theme === 'dark' ? 'light' : 'dark') + ' theme';
    }
  }
  apply(current());
  function mount() {
    if (document.getElementById('planka-theme-toggle')) return;
    const btn = document.createElement('button');
    btn.id = 'planka-theme-toggle';
    btn.type = 'button';
    btn.addEventListener('click', function () { set(current() === 'dark' ? 'light' : 'dark'); });
    document.body.appendChild(btn);
    set(current());
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
