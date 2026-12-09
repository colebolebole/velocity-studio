'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch, ...a) => ipcRenderer.invoke(ch, ...a);

// The main process hands us a MessagePort for video frames; pass it on to the page (contextIsolation keeps
// ports out of contextBridge, but window.postMessage can transfer them to the main world).
ipcRenderer.on('frame-port', (e) => { window.postMessage('velocity:frame-port', '*', e.ports); });

contextBridge.exposeInMainWorld('api', {
  info: () => invoke('app:info'),
  listSources: (opts) => invoke('sources:list', opts),
  pickFolder: (cur) => invoke('dialog:folder', cur),
  pickImage: () => invoke('dialog:image'),
  readFile: (p) => invoke('file:read', p),
  showInFolder: (p) => invoke('shell:show', p),
  openDir: (p) => invoke('shell:openDir', p),
  openFile: (p) => invoke('shell:openFile', p),
  saveShot: (o) => invoke('shot:save', o),

  recOpen: (o) => invoke('rec:open', o),
  recWrite: (id, buf) => ipcRenderer.send('rec:write', id, buf),
  recClose: (id, o) => invoke('rec:close', id, o),
  onRecProgress: (cb) => ipcRenderer.on('rec:progress', (_e, d) => cb(d)),

  probeEncoders: () => invoke('enc:probe'),
  gpuInfo: () => invoke('gpu:info'),
  ffmpegStatus: () => invoke('ffmpeg:status'),
  ffmpegInstall: (which) => invoke('ffmpeg:install', which),
  ffmpegCancel: () => invoke('ffmpeg:cancel'),
  ffmpegRemove: (which) => invoke('ffmpeg:remove', which),
  onFfmpegProgress: (cb) => { const f = (_e, d) => cb(d); ipcRenderer.on('ffmpeg:progress', f); return () => ipcRenderer.removeListener('ffmpeg:progress', f); },
  compressStart: (o) => invoke('compress:start', o),
  compressCancel: (id) => ipcRenderer.send('compress:cancel', id),
  onCompressProgress: (cb) => ipcRenderer.on('compress:progress', (_e, d) => cb(d)),
  // Velocity Link (network output / source)
  vlpOpened: (reqId, info) => ipcRenderer.send('vlp:opened', reqId, info),
  onVlpOpen: (cb) => ipcRenderer.on('vlp:open', (_e, d) => cb(d)),
  onVlpClosed: (cb) => ipcRenderer.on('vlp:closed', (_e, d) => cb(d)),
  onVlpKeyframe: (cb) => ipcRenderer.on('vlp:keyframe', (_e, d) => cb(d)),
  onVlpStats: (cb) => ipcRenderer.on('vlp:stats', (_e, d) => cb(d)),
  vlpSendVideo: (buf, isKey, ts) => ipcRenderer.send('vlp:video', buf, isKey, ts),
  vlpSendAudio: (buf, ts) => ipcRenderer.send('vlp:audio', buf, ts),
  vlpConnect: (o) => invoke('vlp:connect', o),
  vlpDisconnect: (sid) => ipcRenderer.send('vlp:disconnect', sid),
  vlpWantKey: (sid) => ipcRenderer.send('vlp:want-key', sid),
  onVlpVideo: (cb) => ipcRenderer.on('vlp:video-in', (_e, sid, data, isKey, ts) => cb(sid, data, isKey, ts)),
  onVlpAudio: (cb) => ipcRenderer.on('vlp:audio-in', (_e, sid, data, seq, ts) => cb(sid, data, seq, ts)),
  onVlpLost: (cb) => ipcRenderer.on('vlp:lost', (_e, d) => cb(d)),
  linkConfigure: (o) => invoke('link:configure', o),
  linkStatus: () => invoke('link:status'),
  linkDiscover: () => invoke('link:discover'),
  linkConnect: (o) => invoke('link:connect', o),
  linkAnswer: (reqId, a) => ipcRenderer.send('link:answer', reqId, a),
  onLinkOffer: (cb) => ipcRenderer.on('link:offer', (_e, d) => cb(d)),
  benchRun: (o) => invoke('bench:run', o),
  benchCancel: () => invoke('bench:cancel'),
  onBenchProgress: (cb) => { const f = (_e, d) => cb(d); ipcRenderer.on('bench:progress', f); return () => ipcRenderer.removeListener('bench:progress', f); },
  encStart: (o) => invoke('enc:start', o),
  encFrame: (id, idx, buf) => ipcRenderer.send('enc:frame', id, idx, buf),
  encAudio: (id, buf) => ipcRenderer.send('enc:audio', id, buf),
  encSize: (id) => invoke('enc:size', id),
  encStop: (id, o) => invoke('enc:stop', id, o),
  onEncDied: (cb) => ipcRenderer.on('enc:died', (_e, d) => cb(d)),

  streamStart: (o) => invoke('stream:start', o),
  streamFrame: (id, buf) => ipcRenderer.send('stream:frame', id, buf),
  streamAudio: (id, buf) => ipcRenderer.send('stream:audio', id, buf),
  streamStop: (id) => invoke('stream:stop', id),
  onStreamStatus: (cb) => ipcRenderer.on('stream:status', (_e, d) => cb(d)),
  secretAvailable: () => invoke('secret:available'),
  secretSet: (name, v) => invoke('secret:set', name, v),
  secretGet: (name) => invoke('secret:get', name),

  setHotkeys: (map) => invoke('hotkeys:set', map),
  onHotkey: (cb) => ipcRenderer.on('hotkey', (_e, a) => cb(a)),

  protect: (on) => invoke('win:protect', on),
  minimize: () => invoke('win:minimize'),
  restore: () => invoke('win:restore'),
  fullscreen: (on) => invoke('win:fullscreen', on),
  quit: () => invoke('app:quit'),
  setWindowChrome: (c) => invoke('window:chrome', c),
  setActivity: (a) => ipcRenderer.send('app:activity', a),
  setBusy: (b) => ipcRenderer.send('app:busy', !!b),
  onRequestClose: (cb) => ipcRenderer.on('request-close', () => cb()),
  stats: (dir) => invoke('stats', dir),

  selftestShot: (f) => invoke('selftest:shot', f),
  selftestDone: (r) => invoke('selftest:done', r),
});
