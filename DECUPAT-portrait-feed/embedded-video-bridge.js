// Runs only in a permitted YouTube embed. Studio sends commands through the worker.
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.target !== 'decupat-embedded-video') return;
  (async () => {
    const { action, options = {} } = message;
    if (['preview', 'prepare', 'play', 'release'].includes(action)) {
      return inspectPlayer(action, options);
    }
    if (['start', 'status', 'stop', 'cancel', 'revoke'].includes(action)) {
      return nativeRecorder(action, options);
    }
    const video = [...document.querySelectorAll('video')].find(v => v.videoWidth > 0 && v.videoHeight > 0);
    if (!video) throw Error('Play the YouTube video, then try again.');
    if (action === 'time') return { time: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : 0 };
    if (action === 'step') {
      video.pause();
      video.currentTime = Math.max(0, Math.min(Number.isFinite(video.duration) ? video.duration : Infinity,
        video.currentTime + (options.direction < 0 ? -1 : 1) / 30));
      return { time: video.currentTime };
    }
    if (action === 'audio') {
      video.muted = !!options.muted;
      video.volume = Math.max(0, Math.min(1, Number(options.volume) || 0));
      return { muted: video.muted, volume: video.volume };
    }
    if (action === 'thumbnail') {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0);
      try { return { dataUrl: canvas.toDataURL('image/png') }; }
      catch { throw Error('This player does not allow a direct frame image. Open the source video to capture a thumbnail.'); }
    }
    throw Error('Unknown video command.');
  })().then(reply, error => reply({ error: error.message || String(error) }));
  return true;
});
