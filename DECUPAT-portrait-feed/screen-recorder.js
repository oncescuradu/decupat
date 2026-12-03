/* Explicit user-initiated, local screen recording. */
(() => {
  const byId = id => document.getElementById(id);
  const start = byId('screen-record-start'), stop = byId('screen-record-stop');
  const audio = byId('screen-record-audio'), status = byId('screen-record-status');
  const clock = byId('screen-record-clock');
  let recorder = null, stream = null, chunks = [], timer = null, started = 0;
  function timeText(seconds) {
    const value = Math.max(0, Math.floor(seconds));
    return [Math.floor(value / 3600), Math.floor(value / 60) % 60, value % 60].map(n => String(n).padStart(2, '0')).join(':');
  }
  function release() {
    clearInterval(timer); timer = null;
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null; recorder = null;
    start.disabled = false; start.hidden = false; stop.hidden = true; stop.disabled = false; audio.disabled = false; clock.hidden = true;
  }
  function stopRecording() {
    if (recorder && recorder.state !== 'inactive') { stop.disabled = true; status.textContent = 'Finishing the recording…'; recorder.stop(); }
  }
  stop.addEventListener('click', stopRecording);
  start.addEventListener('click', async () => {
    if (recorder || start.disabled) return;
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined') { status.textContent = 'Screen recording is unavailable in this browser.'; return; }
    start.disabled = true;
    let errorMessage = '';
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: audio.checked });
      const track = stream.getVideoTracks()[0];
      if (!track) throw Error('No screen was selected.');
      const formats = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
      const selected = formats.find(format => MediaRecorder.isTypeSupported(format));
      recorder = new MediaRecorder(stream, selected ? { mimeType: selected } : undefined);
      chunks = [];
      recorder.addEventListener('dataavailable', event => { if (event.data?.size) chunks.push(event.data); });
      recorder.addEventListener('error', event => { errorMessage = event.error?.message || 'Recording failed.'; });
      recorder.addEventListener('stop', () => {
        const type = recorder?.mimeType || selected || 'video/webm';
        const blob = new Blob(chunks, { type }); chunks = [];
        if (blob.size) {
          const extension = type.startsWith('video/mp4') ? 'mp4' : 'webm';
          const url = URL.createObjectURL(blob), link = document.createElement('a');
          link.href = url; link.download = `DECUPAT-screen-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`;
          link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
          status.textContent = errorMessage ? `Recording saved partially: ${errorMessage}` : `Recording saved as ${extension.toUpperCase()}.`;
        } else status.textContent = errorMessage || 'No recording data was produced.';
        release();
      }, { once: true });
      track.addEventListener('ended', stopRecording, { once: true });
      const hasAudio = stream.getAudioTracks().length > 0;
      recorder.start(1000); started = Date.now();
      start.hidden = true; stop.hidden = false; audio.disabled = true; clock.hidden = false; clock.textContent = '00:00:00';
      status.textContent = audio.checked && !hasAudio ? 'Recording screen · no shared audio was provided.' : hasAudio ? 'Recording screen and shared audio…' : 'Recording screen without audio…';
      timer = setInterval(() => { clock.textContent = timeText((Date.now() - started) / 1000); }, 1000);
    } catch (error) {
      status.textContent = error.name === 'NotAllowedError' ? 'Screen sharing was cancelled or not allowed.' : `Could not start screen recording: ${error.message}`;
      release();
    }
  });
})();
