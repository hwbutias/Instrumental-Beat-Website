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

  // Cover-art generation: poll running jobs and reload when they finish.
  const pending = [...document.querySelectorAll('[data-gen][data-status="queued"], [data-gen][data-status="running"]')];
  if (pending.length) {
    const started = Date.now();
    const tick = async () => {
      for (const el of pending) {
        try {
          const r = await fetch(el.dataset.statusUrl, { credentials: 'same-origin' });
          const s = await r.json();
          if (!['queued', 'running'].includes(s.status)) { location.reload(); return; }
        } catch { /* network blip: keep polling */ }
      }
      const secs = Math.round((Date.now() - started) / 1000);
      pending.forEach((el) => { const e = el.querySelector('.elapsed'); if (e) e.textContent = secs + 's'; });
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 1500);
  }
})();
