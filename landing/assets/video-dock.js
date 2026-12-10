// SiliconSuite video dock: attaches media only after load + visibility. No network before `load`.
(() => {
  const docks = [...document.querySelectorAll('[data-vd]')];
  const modal = document.querySelector('.vd-modal');
  if (!docks.length) return;
  const mqReduce = matchMedia('(prefers-reduced-motion: reduce)');
  const saveData = navigator.connection && navigator.connection.saveData;
  const full = modal && modal.querySelector('.vd-full');
  let opener = null;

  const arm = dock => {
    if (dock.dataset.armed) return;
    dock.dataset.armed = '1';
    const v = dock.querySelector('.vd-loop');
    v.poster = dock.dataset.poster;
    if (mqReduce.matches || saveData) {
      dock.classList.add('is-ready');
      return;
    }
    for (const [src, type] of [[dock.dataset.loopWebm, 'video/webm'], [dock.dataset.loopMp4, 'video/mp4']]) {
      if (!src) continue;
      const s = document.createElement('source'); s.src = src; s.type = type; v.append(s);
    }
    v.preload = 'auto';
    v.addEventListener('playing', () => dock.classList.add('is-ready'), { once: true });
    v.addEventListener('loadeddata', () => dock.classList.add('is-ready'), { once: true });
  };

  const io = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
    for (const e of entries) {
      const v = e.target.querySelector('.vd-loop');
      if (e.isIntersecting) {
        arm(e.target);
        if (!mqReduce.matches && !saveData && v.querySelector('source')) v.play().catch(() => {});
      } else if (!v.paused) v.pause();
    }
  }, { rootMargin: '120px 0px', threshold: 0.25 }) : null;

  const start = () => docks.forEach(d => io ? io.observe(d) : arm(d));
  if (document.readyState === 'complete') start();
  else addEventListener('load', start, { once: true });

  mqReduce.addEventListener?.('change', () => {
    if (mqReduce.matches) docks.forEach(d => { const v = d.querySelector('.vd-loop'); v.pause(); });
  });

  if (!modal || !full) return;
  for (const dock of docks) {
    dock.querySelector('.vd-play').addEventListener('click', () => {
      opener = dock.querySelector('.vd-play');
      dock.querySelector('.vd-loop').pause();
      full.textContent = '';
      full.src = dock.dataset.full;
      full.poster = dock.dataset.poster;
      full.muted = false;
      if (dock.dataset.vtt) {
        const t = document.createElement('track');
        t.kind = 'captions'; t.srclang = 'en'; t.label = 'English'; t.src = dock.dataset.vtt; t.default = true;
        full.append(t);
      }
      modal.showModal();
      full.play().catch(() => {});
    });
  }
  modal.addEventListener('click', e => { if (e.target === modal) modal.close(); });
  modal.addEventListener('close', () => {
    full.pause(); full.removeAttribute('src'); full.textContent = ''; full.load();
    opener?.focus();
  });
})();
