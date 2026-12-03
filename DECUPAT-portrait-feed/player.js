// Injected only into the tab explicitly selected by the user.
async function inspectPlayer(action, options = {}) {
  try {
    const host = location.hostname;
    const known = [
      ['youtube.com','YouTube'], ['instagram.com','Instagram'], ['tiktok.com','TikTok'],
      ['twitch.tv','Twitch'], ['facebook.com','Facebook'], ['linkedin.com','LinkedIn'],
      ['x.com','X'], ['twitter.com','X'], ['threads.net','Threads'],
      ['reddit.com','Reddit'], ['ispot.tv','iSpot.tv']
    ];
    const matched = known.find(([domain]) => host === domain || host.endsWith('.' + domain))?.[1];
    const platform = matched || host.replace(/^www\./, '') || 'Web';

    const visible = v => {
      const r = v.getBoundingClientRect(), style = getComputedStyle(v);
      const area = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) *
                   Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0 && area > 0 ? area : 0;
    };

    let pinned = globalThis.__decupatCapture;
    let v;
    if (['inspect','play','release'].includes(action)) {
      if (!pinned || pinned.token !== options.token) throw Error('The recorded player is no longer available.');
      v = pinned.video;
      if (action === 'release') {
        if (v.isConnected && v.currentSrc === pinned.src) { if (pinned.mode === 'range' || pinned.wasPaused) v.pause(); v.loop = pinned.loop; v.playbackRate = pinned.rate; }
        delete globalThis.__decupatCapture;
        return { ok: true };
      }
      if (!v.isConnected || v.currentSrc !== pinned.src || location.href !== pinned.url) {
        throw Error('The video changed. The partial clip has been saved.');
      }
    } else {
      v = [...document.querySelectorAll('video')]
        .filter(v => visible(v) > 0 && v.videoWidth > 0)
        .sort((a, b) => (visible(b) * (b.paused ? 1 : 2)) - (visible(a) * (a.paused ? 1 : 2)))[0];
    }

    if (!v) throw Error('No visible video found. Open a video, press Play and try again.');
    if (v.mediaKeys) throw Error('DRM-protected video detected. DECUPAT does not circumvent DRM.');

    const ad = !!document.querySelector('.ad-showing, [data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]');
    if (action === 'prepare') {
      if (ad) throw Error('Wait for the ad to finish before recording.');
      if (v.muted || v.volume === 0) throw Error('The video is muted. Turn on sound in the player before recording.');
      if (!(v.videoWidth > 0 && v.videoHeight > 0)) throw Error('Wait for the video to load.');
      if (options.mode === 'range') {
        if (!Number.isFinite(v.duration) || options.end > v.duration) {
          throw Error('This interval is unavailable. For live video, use Record from now.');
        }
        if (!Array.from({ length: v.seekable.length }, (_, i) => i).some(i => options.start >= v.seekable.start(i) && options.start <= v.seekable.end(i))) {
          throw Error('This player cannot seek to that time. Use Record from now.');
        }
      }
      globalThis.__decupatCapture = pinned = { video: v, src: v.currentSrc, url: location.href, token: options.token, loop: v.loop, rate: v.playbackRate, mode: options.mode, wasPaused: v.paused };
      if (options.mode === 'range') v.pause();
      v.loop = false; v.playbackRate = 1;
      if (options.mode === 'range' && Math.abs(v.currentTime - options.start) > 0.05) {
        await new Promise((resolve, reject) => {
          const done = () => { clearTimeout(timer); v.removeEventListener('seeked', done); resolve(); };
          const timer = setTimeout(() => { v.removeEventListener('seeked', done); reject(Error('Seeking timed out. Use Record from now.')); }, 15000);
          v.addEventListener('seeked', done);
          v.currentTime = options.start;
        });
        if (Math.abs(v.currentTime - options.start) > 1) throw Error('The player did not reach the selected start time. Use Record from now.');
      }
    }
    if (action === 'play') await v.play();
    if (action === 'inspect' && document.visibilityState === 'hidden') throw Error('The video tab is hidden. The partial clip has been saved.');

    const r = v.getBoundingClientRect();
    if (visible(v) === 0) throw Error('The player is no longer visible.');
    if (!(r.width > 0 && r.height > 0)) throw Error('The player has no visible dimensions.');
    const style = getComputedStyle(v);
    return {
      platform,
      time: v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : 0,
      paused: v.paused,
      ended: v.ended,
      ad,
      title: document.title,
      url: location.href,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height, vw: innerWidth, vh: innerHeight },
      width: v.videoWidth,
      height: v.videoHeight,
      orientation: v.videoHeight > v.videoWidth ? 'portrait' : v.videoHeight === v.videoWidth ? 'square' : 'landscape',
      fit: style.objectFit,
      position: style.objectPosition,
      live: !Number.isFinite(v.duration)
    };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}
