// Runs in the selected page's isolated extension world. No page UI is recorded.
async function nativeRecorder(action,options={}) {
 try {
  const current=globalThis.__decupatNative;
  if(action==='status')return {busy:!!current,phase:current?.stopped?'saving':'recording',elapsed:current?Math.min(current.duration,Math.max(0,current.mode==='range'?current.video.currentTime-current.start:(Date.now()-current.startedAt)/1000)):0};
  if(action==='stop'){current?.stop('Stopped manually. Your clip is ready to save.');return {ok:true};}
  if(action==='cancel'){if(current?.token===options.token)current.stop(null,true);return {ok:true};}
  if(action==='revoke'){URL.revokeObjectURL(options.url);return {ok:true};}
  if(action!=='start')throw Error('Unknown recorder action.');
  if(current)throw Error('A recording is already active.');
  const pinned=globalThis.__decupatCapture,v=pinned?.video;
  if(!v || pinned.token!==options.token)throw Error('The selected video is no longer available.');
  if(typeof v.captureStream!=='function')throw Error('Direct video capture is unavailable in this browser.');
  const mime=['video/mp4;codecs=avc1.42001E,mp4a.40.2','video/mp4'].find(t=>MediaRecorder.isTypeSupported(t));
  if(!mime)throw Error('MP4 recording is unavailable. Update your browser.');
  let stream;
  try{stream=v.captureStream();}catch{throw Error('This platform blocks direct video capture. No screen recording was made.');}
  const tracks=stream.getTracks(),vt=stream.getVideoTracks()[0],at=stream.getAudioTracks()[0];
  if(!vt || !at || tracks.some(t=>t.readyState!=='live')){tracks.forEach(t=>t.stop());throw Error('The player did not provide live video and audio tracks. Start playback with sound and retry.');}
  const settings=vt.getSettings();
  const width=settings.width || v.videoWidth,height=settings.height || v.videoHeight;
  const state={token:options.token,chunks:[],stopped:false,saving:false,stream,video:v,mode:options.mode,start:options.start,duration:options.duration,startedAt:Date.now()};
  const send=m=>chrome.runtime.sendMessage({...m,target:'worker',token:options.token}).catch(()=>null);
  const cleanup=()=>{
   clearInterval(state.timer);clearTimeout(state.limit);
   tracks.forEach(t=>t.stop());
   if(v.isConnected && v.currentSrc===pinned.src){if(pinned.mode==='range' || pinned.wasPaused)v.pause();v.loop=pinned.loop;v.playbackRate=pinned.rate;}
   if(globalThis.__decupatCapture===pinned)delete globalThis.__decupatCapture;
  };
  let rec;
  const quality=options.quality==='balanced'?'balanced':options.quality==='maximum'?'maximum':'high';
  const rates={balanced:{video:2.5,audio:128000},high:{video:6,audio:192000},maximum:{video:10,audio:256000}};
  const rate=rates[quality];
  try{rec=new MediaRecorder(stream,{mimeType:mime,videoBitsPerSecond:Math.min(50000000,Math.max(2500000,Math.round(width*height*rate.video))),audioBitsPerSecond:rate.audio});}
  catch(e){tracks.forEach(t=>t.stop());throw Error('Could not encode this video: '+e.message);}
  state.stop=(note,cancel=false)=>{
   if(state.stopped)return;state.stopped=true;state.cancel=cancel;state.note=note;
   if(!cancel)send({type:'saving'});
   if(rec.state!=='inactive')rec.stop();else{cleanup();globalThis.__decupatNative=null;}
  };
  rec.ondataavailable=e=>{if(e.data.size)state.chunks.push(e.data);};
  rec.onerror=()=>state.stop('Encoding failed. The saved clip may be incomplete.');
  rec.onstop=async()=>{
   cleanup();
   try{
    if(state.cancel)return;
    const blob=new Blob(state.chunks,{type:'video/mp4'});
    if(!blob.size)throw Error('The player produced an empty recording.');
    const url=URL.createObjectURL(blob);
    const title=(document.title||'DECUPAT').replace(/[^\p{L}\p{N} _-]/gu,'').trim().slice(0,65)||'DECUPAT';
    const suffix=options.mode==='range'?`${options.start}-${options.end}`:`clip-${Date.now()}`;
    const requested=(options.filename||'').replace(/\.mp4$/i,'').replace(/[<>:"/\\|?*\x00-\x1f]/g,'-').replace(/[. ]+$/,'').trim().slice(0,100);
    const safeName=requested && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(requested)?requested:`${title}_${suffix}`;
    const result=await send({type:'save',url,filename:`${safeName}.mp4`,note:state.note || `Video captured at ${width} × ${height}.`});
    if(!result || result.error){URL.revokeObjectURL(url);throw Error(result?.error || 'The save request failed. Keep the video page open.');}
   }catch(e){await send({type:'error',error:e.message});}
   finally{state.chunks=[];if(globalThis.__decupatNative===state)globalThis.__decupatNative=null;}
  };
  globalThis.__decupatNative=state;
  try{rec.start(1000);}catch(e){cleanup();globalThis.__decupatNative=null;throw e;}
  let last=v.currentTime,lastProgress=Date.now(),lastPoll=Date.now(),mutedAt=0;
  state.timer=setInterval(()=>{
   if(state.stopped)return;
   const now=Date.now();
   if(!v.isConnected || v.currentSrc!==pinned.src || location.href!==pinned.url)return state.stop('Video changed. A partial clip was saved.');
   if(document.querySelector('.ad-showing, [data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]'))return state.stop('An ad appeared. A partial clip was saved.');
   if(v.videoWidth!==width || v.videoHeight!==height)return state.stop('Video quality changed. Select a fixed quality and retry. A partial clip was saved.');
   if(tracks.some(t=>t.readyState==='ended'))return state.stop('The media stream ended. A partial clip was saved.');
   if(tracks.some(t=>t.muted)){if(!mutedAt)mutedAt=now;if(now-mutedAt>3000)return state.stop('The platform stopped supplying media. A partial clip was saved.');}else mutedAt=0;
   if(v.ended || (options.mode==='range' && v.currentTime>=options.end))return state.stop();
   if(v.currentTime<last-.5 || v.currentTime-last>(now-lastPoll)/1000+2)return state.stop('Playback jumped or looped. A partial clip was saved.');
   if(v.currentTime>last+.01)lastProgress=now;
   if(now-lastProgress>8000)return state.stop('Playback stalled. A partial clip was saved.');
   last=v.currentTime;lastPoll=now;
  },200);
  state.limit=setTimeout(()=>state.stop(options.mode==='range'?'Time limit reached. Check the saved clip.':undefined),(options.duration+(options.mode==='range'?30:0))*1000);
  return {ok:true,width,height};
 } catch(e){return {error:e.message || String(e)};}
}
