/* Beat store front end: persistent preview player, in-place navigation, catalog helpers. */
(function () {
  'use strict';

  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  const live = (msg) => { const el = document.getElementById('live'); if (el) { el.textContent = ''; setTimeout(() => { el.textContent = msg; }, 50); } };
  const fmt = (s) => { if (!isFinite(s) || s < 0) s = 0; s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  /* ---------------- Player ---------------- */
  const audio = new Audio();
  audio.preload = 'none';
  let current = null; // { id, src, title, producer, art, url }
  const player = document.getElementById('player');
  const $ = (sel) => player.querySelector(sel);
  const ui = {
    art: $('.player-art'), title: $('.player-title'), producer: $('.player-producer'), toggle: $('.player-toggle'),
    seek: $('.player-seek'), time: $('.player-time'), duration: $('.player-duration'), volume: $('.player-volume input'), license: $('.player-license'),
  };
  const savedVol = parseFloat(localStorage.getItem('beat-volume'));
  audio.volume = isFinite(savedVol) ? savedVol : 0.9;
  ui.volume.value = audio.volume;

  function dataFrom(btn) {
    return { id: btn.dataset.id, src: btn.dataset.src, title: btn.dataset.title, producer: btn.dataset.producer, art: btn.dataset.art, url: btn.dataset.url };
  }

  function play(track, startAt) {
    if (!current || current.id !== track.id) {
      current = track;
      audio.src = track.src;
      ui.title.textContent = track.title;
      ui.title.href = track.url;
      ui.license.href = track.url + '#licensing-h';
      ui.license.setAttribute('aria-label', 'License ' + track.title);
      ui.producer.textContent = track.producer;
      if (track.art) { ui.art.src = track.art; ui.art.hidden = false; } else { ui.art.hidden = true; }
      player.hidden = false;
      document.body.classList.add('has-player');
      fetch('/api/events', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() }, body: JSON.stringify({ type: 'preview_start', beat_id: track.id }), keepalive: true }).catch(() => {});
      live('Playing preview: ' + track.title + ' by ' + track.producer);
    }
    if (typeof startAt === 'number' && isFinite(startAt)) {
      if (audio.readyState >= 1) audio.currentTime = startAt;
      else audio.addEventListener('loadedmetadata', () => { audio.currentTime = startAt; }, { once: true });
    }
    markLoading(true);
    audio.play().catch((err) => {
      markLoading(false);
      if (err.name !== 'AbortError') live('Sorry, the preview could not be played.');
    });
  }

  function toggle(track) {
    if (current && current.id === track.id && !audio.paused) audio.pause();
    else play(track);
  }

  function markLoading(on) {
    document.querySelectorAll('[data-play]').forEach((b) => b.classList.toggle('is-loading', on && current && b.dataset.id === current.id));
  }

  function syncButtons() {
    const playing = current && !audio.paused;
    document.querySelectorAll('[data-play]').forEach((b) => {
      const isCur = current && b.dataset.id === current.id;
      const on = !!(isCur && playing);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.setAttribute('aria-label', (on ? 'Pause preview of ' : 'Play preview of ') + b.dataset.title);
    });
    player.classList.toggle('is-paused', !playing);
    ui.toggle.setAttribute('aria-label', playing ? 'Pause preview' : 'Play preview');
  }

  function syncProgress() {
    const d = audio.duration;
    const t = audio.currentTime;
    if (isFinite(d) && d > 0) {
      ui.seek.max = d;
      ui.seek.value = t;
      ui.duration.textContent = fmt(d);
    }
    ui.time.textContent = fmt(t);
    ui.seek.setAttribute('aria-valuetext', fmt(t) + ' of ' + fmt(d));
    document.querySelectorAll('[data-waveform-for]').forEach((w) => {
      const bars = w.children;
      const isCur = current && w.dataset.waveformFor === current.id;
      const upto = isCur && d ? Math.floor((t / d) * bars.length) : -1;
      for (let i = 0; i < bars.length; i++) bars[i].classList.toggle('played', i < upto);
    });
  }

  audio.addEventListener('playing', () => { markLoading(false); syncButtons(); });
  audio.addEventListener('pause', syncButtons);
  audio.addEventListener('ended', () => { syncButtons(); syncProgress(); });
  audio.addEventListener('timeupdate', syncProgress);
  audio.addEventListener('loadedmetadata', syncProgress);
  audio.addEventListener('error', () => { markLoading(false); syncButtons(); if (current) live('Sorry, this preview could not be loaded.'); });

  ui.toggle.addEventListener('click', () => { if (current) toggle(current); });
  ui.seek.addEventListener('input', () => { audio.currentTime = Number(ui.seek.value); });
  ui.volume.addEventListener('input', () => { audio.volume = Number(ui.volume.value); localStorage.setItem('beat-volume', audio.volume); });

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-print]')) { window.print(); return; }
    const btn = e.target.closest('[data-play]');
    if (btn) { e.preventDefault(); toggle(dataFrom(btn)); return; }
    const wave = e.target.closest('[data-waveform-for]');
    if (wave) {
      const rect = wave.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const trigger = document.querySelector('[data-play][data-id="' + wave.dataset.waveformFor + '"]');
      if (!trigger) return;
      const track = dataFrom(trigger);
      if (current && current.id === track.id && isFinite(audio.duration)) { audio.currentTime = frac * audio.duration; if (audio.paused) play(track); }
      else {
        audio.addEventListener('loadedmetadata', () => { audio.currentTime = frac * audio.duration; }, { once: true });
        play(track);
      }
    }
  });

  // Space toggles playback when focus isn't in a form control or button.
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || !current) return;
    const t = e.target;
    if (t.closest('input, textarea, select, button, a, summary, [contenteditable]')) return;
    e.preventDefault();
    toggle(current);
  });

  /* ---------------- In-place navigation (keeps the player going) ---------------- */
  const canPjax = 'fetch' in window && 'DOMParser' in window && history.pushState;
  const skip = /^\/(admin|download|orders|checkout\/demo|webhooks)/;

  function eligible(url) {
    return url.origin === location.origin && !skip.test(url.pathname) && !/\.(xml|txt|mp3|wav|zip|webp)$/.test(url.pathname);
  }

  async function navigate(url, { push = true, partialOf = null } = {}) {
    const main = document.getElementById('main');
    const results = partialOf ? document.querySelector('section[aria-label="Results"]') : null;
    (results || main).classList.add('is-loading-results');
    try {
      const res = await fetch(url, { headers: { Accept: 'text/html' }, credentials: 'same-origin' });
      const type = res.headers.get('content-type') || '';
      if (!type.includes('text/html') || res.redirected && !eligible(new URL(res.url))) { location.href = url; return; }
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      const nextMain = doc.getElementById('main');
      if (!nextMain) { location.href = url; return; }
      const finalUrl = res.redirected ? res.url : url;
      if (push) history.pushState({}, '', finalUrl);
      document.title = doc.title;
      if (partialOf && results) {
        const newResults = doc.querySelector('section[aria-label="Results"]');
        const newHead = doc.querySelector('.page-head');
        if (newResults) results.replaceWith(newResults);
        if (newHead) document.querySelector('.page-head')?.replaceWith(newHead);
        live(newHead ? newHead.querySelector('[role=status]')?.textContent || '' : '');
      } else {
        main.replaceWith(nextMain);
        const nav = doc.getElementById('site-nav');
        if (nav) document.getElementById('site-nav').replaceWith(nav);
        window.scrollTo(0, 0);
        nextMain.focus({ preventScroll: true });
        live(doc.title);
      }
      initPage();
      window.dispatchEvent(new Event('beat:navigated'));
    } catch (err) {
      location.href = url;
    } finally {
      document.querySelector('.is-loading-results')?.classList.remove('is-loading-results');
    }
  }

  if (canPjax) {
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target.closest('a[href]');
      if (!a || a.target || a.hasAttribute('download') || a.dataset.loadMore || a.getAttribute('href').startsWith('#') || a.getAttribute('href').startsWith('mailto:')) return;
      const url = new URL(a.href, location.href);
      if (!eligible(url)) return;
      if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
      e.preventDefault();
      closeNav();
      navigate(url.href);
    });

    document.addEventListener('submit', (e) => {
      const form = e.target;
      if (e.defaultPrevented || (form.method || 'get').toLowerCase() !== 'get' || form.target) return;
      const url = new URL(form.action, location.href);
      if (!eligible(url)) return;
      e.preventDefault();
      const params = new URLSearchParams(new FormData(form));
      for (const [k, v] of [...params]) if (v === '') params.delete(k);
      url.search = params.toString();
      navigate(url.href, { partialOf: form.hasAttribute('data-autosubmit') && location.pathname === url.pathname ? form : null });
    });

    let lastPage = location.pathname + location.search;
    window.addEventListener('popstate', () => {
      const page = location.pathname + location.search;
      if (page === lastPage) return; // hash-only change
      lastPage = page;
      navigate(location.href, { push: false });
    });
    window.addEventListener('beat:navigated', () => { lastPage = location.pathname + location.search; });
  }

  /* ---------------- Page behaviours (re-run after each navigation) ---------------- */
  function closeNav() {
    const nav = document.getElementById('site-nav');
    const btn = document.querySelector('.nav-toggle');
    nav?.classList.remove('is-open');
    btn?.setAttribute('aria-expanded', 'false');
  }

  document.querySelector('.nav-toggle')?.addEventListener('click', (e) => {
    const nav = document.getElementById('site-nav');
    const open = !nav.classList.contains('is-open');
    nav.classList.toggle('is-open', open);
    e.currentTarget.setAttribute('aria-expanded', String(open));
  });

  function initPage() {
    // Bar heights come from data attributes (inline styles are blocked by the CSP).
    document.querySelectorAll('.waveform span[data-h]').forEach((s) => { s.style.height = s.dataset.h + '%'; s.removeAttribute('data-h'); });
    syncButtons();
    syncProgress();

    document.querySelector('[data-focus]')?.focus();

    // Catalog: collapse the filter panel on small screens.
    const panel = document.querySelector('[data-collapse-mobile]');
    if (panel && !panel.dataset.bound) {
      panel.dataset.bound = '1';
      if (window.matchMedia('(max-width: 960px)').matches && !panel.contains(document.activeElement)) panel.open = false;
    }

    // Catalog: apply filters automatically.
    const form = document.querySelector('form[data-autosubmit]');
    if (form && !form.dataset.bound) {
      form.dataset.bound = '1';
      let timer;
      const submit = () => form.requestSubmit ? form.requestSubmit() : form.submit();
      form.addEventListener('change', (e) => { if (e.target.matches('select')) submit(); });
      form.addEventListener('input', (e) => {
        if (!e.target.matches('input')) return;
        clearTimeout(timer);
        timer = setTimeout(submit, 600);
      });
    }

    // Catalog: incremental loading.
    const more = document.querySelector('[data-load-more]');
    if (more && !more.dataset.bound) {
      more.dataset.bound = '1';
      more.addEventListener('click', async (e) => {
        e.preventDefault();
        if (more.getAttribute('aria-busy') === 'true') return;
        more.setAttribute('aria-busy', 'true');
        const label = more.textContent;
        more.textContent = 'Loading…';
        try {
          const res = await fetch(more.dataset.loadMore, { credentials: 'same-origin' });
          if (!res.ok) throw new Error('bad response');
          const tpl = document.createElement('template');
          tpl.innerHTML = (await res.text()).trim();
          const items = [...tpl.content.querySelectorAll(':scope > li')];
          const list = document.getElementById('results');
          items.forEach((li) => list.appendChild(li));
          const page = Number(more.dataset.page) + 1;
          const pages = Number(more.dataset.pages);
          const pagerLabel = more.parentElement.querySelector('span');
          if (pagerLabel) pagerLabel.textContent = 'Showing ' + list.children.length + ' beats';
          more.parentElement.querySelector('a.btn-ghost')?.remove();
          if (page >= pages) more.remove();
          else {
            more.dataset.page = page;
            more.dataset.loadMore = more.dataset.loadMore.replace(/page=\d+/, 'page=' + (page + 1));
            more.href = more.href.replace(/page=\d+/, 'page=' + (page + 1));
            more.textContent = label;
            more.removeAttribute('aria-busy');
          }
          live('Loaded ' + items.length + ' more beats');
          items[0]?.querySelector('.beat-title a')?.focus();
          syncButtons();
        } catch (err) {
          location.href = more.href;
        }
      });
    }

    // Show a busy state on submit buttons that ask for it.
    document.querySelectorAll('button[data-busy-text]').forEach((btn) => {
      if (btn.dataset.bound) return;
      btn.dataset.bound = '1';
      btn.form?.addEventListener('submit', () => {
        setTimeout(() => { btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = btn.dataset.busyText; }, 0);
      });
    });
  }

  // Restore enabled state if the page is shown from the back/forward cache.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    document.querySelectorAll('button[aria-busy="true"]').forEach((b) => { b.disabled = false; b.removeAttribute('aria-busy'); });
  });

  initPage();
})();
