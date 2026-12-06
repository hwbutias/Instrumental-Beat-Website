(function () {
  'use strict';
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-confirm]');
    if (btn && !window.confirm(btn.dataset.confirm)) e.preventDefault();
  });
  document.querySelectorAll('button[data-busy-text]').forEach((btn) => {
    btn.form?.addEventListener('submit', () => {
      setTimeout(() => { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = btn.dataset.busyText; }, 0);
    });
  });
  document.querySelector('[data-focus]')?.focus();
})();
