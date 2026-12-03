// Local video only. The canvas and audio stream stay on the user's device.
async function recordLocalWatermarkedVideo(video, options) {
  const { start, end, watermarkStart, watermarkEnd, layers, includeAudio, onProgress = () => {} } = options;
  if (!video.videoWidth || !video.videoHeight) throw Error('Wait for the local video to finish loading.');
  if (!Number.isFinite(video.duration) || start < 0 || end > video.duration || end <= start) throw Error('Choose a valid interval within the local video.');
  if (!layers?.layers?.some(layer => layer.type === 'image' ? layer.image : layer.text)) throw Error('Add a visible watermark in Watermark Studio first.');
  if (typeof video.captureStream !== 'function') throw Error('This browser cannot capture a local video stream.');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth; canvas.height = video.videoHeight;
  const context = canvas.getContext('2d');
  if (!context || typeof canvas.captureStream !== 'function') throw Error('Watermarked video capture is unavailable in this browser.');
  const mime = ['video/mp4;codecs=avc1.42001E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
  if (!mime) throw Error('This browser has no supported video recording format.');
  let sourceStream, outputStream, recorder, frameId, intervalId, recStarted = false, failure = null;
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden' && recorder?.state === 'recording') {
      failure = Error('Studio was hidden during capture. Keep it visible and retry.');
      recorder.stop();
    }
  };
  const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());
  const drawFrame = () => {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    if (video.currentTime >= watermarkStart && video.currentTime <= watermarkEnd) drawWatermarkOverlay(context, canvas.width, canvas.height, layers);
  };
  try {
    video.pause();
    if (Math.abs(video.currentTime - start) > 0.05) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { video.removeEventListener('seeked', done); reject(Error('Seeking timed out.')); }, 15000);
        function done() { clearTimeout(timer); video.removeEventListener('seeked', done); resolve(); }
        video.addEventListener('seeked', done);
        video.currentTime = start;
      });
    }
    drawFrame();
    // Reject cross-origin or protected content before starting an export.
    context.getImageData(0, 0, 1, 1);
    outputStream = canvas.captureStream(30);
    await video.play();
    sourceStream = video.captureStream();
    const audioTracks = includeAudio ? sourceStream.getAudioTracks().filter(track => track.readyState === 'live') : [];
    audioTracks.forEach(track => outputStream.addTrack(track));
    recorder = new MediaRecorder(outputStream, { mimeType: mime });
    const chunks = [];
    const done = new Promise((resolve, reject) => {
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = event => reject(Error(event.error?.message || 'Video encoding failed.'));
      recorder.onstop = () => resolve();
    });
    recorder.start(500); recStarted = true;
    document.addEventListener('visibilitychange', onVisibilityChange);
    let lastTime = video.currentTime, lastAdvance = Date.now();
    const paint = () => {
      if (recorder.state === 'inactive') return;
      try { drawFrame(); frameId = requestAnimationFrame(paint); }
      catch (error) { failure = error; recorder.stop(); }
    };
    paint();
    intervalId = setInterval(() => {
      const now = video.currentTime;
      onProgress(Math.min(1, Math.max(0, (now - start) / (end - start))));
      if (now > lastTime + .01) { lastAdvance = Date.now(); lastTime = now; }
      if (video.ended || now >= end) { if (recorder.state !== 'inactive') recorder.stop(); }
      else if (Date.now() - lastAdvance > 10000) { failure = Error('Playback stalled. Retry while keeping Studio visible.'); if (recorder.state !== 'inactive') recorder.stop(); }
    }, 120);
    await done;
    if (failure) throw failure;
    const blob = new Blob(chunks, { type: mime });
    if (!blob.size) throw Error('The video recording was empty.');
    return { blob, mime, audioCaptured: audioTracks.length > 0 };
  } finally {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    if (intervalId) clearInterval(intervalId);
    if (frameId) cancelAnimationFrame(frameId);
    if (recStarted && recorder?.state !== 'inactive') { try { recorder.stop(); } catch {} }
    video.pause(); stopTracks(outputStream); stopTracks(sourceStream);
    canvas.width = 1; canvas.height = 1;
  }
}
