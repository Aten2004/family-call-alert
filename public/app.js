(() => {
  'use strict';

  const STORAGE = {
    role: 'lawyerBell.role',
    deviceId: 'lawyerBell.deviceId',
    deviceName: 'lawyerBell.deviceName',
    callerWho: 'lawyerBell.callerWho',
    soundEnabled: 'lawyerBell.soundEnabled',
  };

  function detectPlatform() {
    const ua = navigator.userAgent || '';
    const isIpad =
      /iPad/i.test(ua) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIpad) return { platform: 'iPadOS', defaultName: 'iPad', isIOS: true };
    if (/iPhone|iPod/i.test(ua)) return { platform: 'iOS', defaultName: 'iPhone', isIOS: true };
    if (/Android/i.test(ua)) return { platform: 'Android', defaultName: 'มือถือ Android', isIOS: false };
    if (/Macintosh|Mac OS X/i.test(ua)) return { platform: 'macOS', defaultName: 'Mac', isIOS: false };
    if (/Windows/i.test(ua)) return { platform: 'Windows', defaultName: 'Windows PC', isIOS: false };
    return { platform: 'Web', defaultName: 'เบราว์เซอร์', isIOS: false };
  }

  function getOrCreateDeviceId() {
    let id = localStorage.getItem(STORAGE.deviceId);
    if (!id) {
      id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(STORAGE.deviceId, id);
    }
    return id;
  }

  const platformInfo = detectPlatform();
  const deviceId = getOrCreateDeviceId();

  function resolveInitialRole() {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get('mode');
    if (mode === 'caller' || mode === 'receiver') {
      localStorage.setItem(STORAGE.role, mode);
      return mode;
    }
    const saved = localStorage.getItem(STORAGE.role);
    return saved === 'receiver' ? 'receiver' : 'caller';
  }

  const state = {
    role: resolveInitialRole(),
    deviceId,
    deviceName: localStorage.getItem(STORAGE.deviceName) || platformInfo.defaultName,
    callerWho: localStorage.getItem(STORAGE.callerWho) || 'พ่อ',
    soundEnabled: localStorage.getItem(STORAGE.soundEnabled) !== 'false',
    vapidPublicKey: null,
    networkUrls: [],
    devices: [],
    onlineDeviceIds: [],
    onlineReceiversCount: 0,
    calls: [],
    activeCall: null,
    lastCallerCallId: null,
    pushSubscription: null,
    swRegistration: null,
    sseConnected: false,
    eventSource: null,
    realtimeMode: 'sse',
    storageMode: 'file',
    knownRingingIds: new Set(),
    knownAckedIds: new Set(),
    hasLoadedInitialState: false,
    pollTimer: null,
    audioUnlocked: false,
    wakeLock: null,
    shareMode: 'caller',
  };

  // DOM References
  const el = {
    tabCaller: document.getElementById('tabCaller'),
    tabReceiver: document.getElementById('tabReceiver'),
    receiverDot: document.getElementById('receiverDot'),
    callerView: document.getElementById('callerView'),
    receiverView: document.getElementById('receiverView'),
    callerPresencePill: document.getElementById('callerPresencePill'),
    callerPresenceText: document.getElementById('callerPresenceText'),
    ringButton: document.getElementById('ringButton'),
    bellPulse: document.getElementById('bellPulse'),
    callerStatusCard: document.getElementById('callerStatusCard'),
    callerStatusBadge: document.getElementById('callerStatusBadge'),
    callerStatusTime: document.getElementById('callerStatusTime'),
    callerStatusText: document.getElementById('callerStatusText'),
    callerWhoChips: document.getElementById('callerWhoChips'),
    quickMsgChips: document.getElementById('quickMsgChips'),
    callerNoteInput: document.getElementById('callerNoteInput'),
    incomingCallCard: document.getElementById('incomingCallCard'),
    incomingElapsed: document.getElementById('incomingElapsed'),
    incomingCallerTitle: document.getElementById('incomingCallerTitle'),
    incomingMessage: document.getElementById('incomingMessage'),
    ackBtn: document.getElementById('ackBtn'),
    ackLaterBtn: document.getElementById('ackLaterBtn'),
    sseStatusPill: document.getElementById('sseStatusPill'),
    pushStatusPill: document.getElementById('pushStatusPill'),
    deviceNameInput: document.getElementById('deviceNameInput'),
    togglePushBtn: document.getElementById('togglePushBtn'),
    testRingBtn: document.getElementById('testRingBtn'),
    audioUnlockBtn: document.getElementById('audioUnlockBtn'),
    iosHintBox: document.getElementById('iosHintBox'),
    storageHintBox: document.getElementById('storageHintBox'),
    insecureHintBox: document.getElementById('insecureHintBox'),
    soundToggle: document.getElementById('soundToggle'),
    wakeLockRow: document.getElementById('wakeLockRow'),
    wakeLockToggle: document.getElementById('wakeLockToggle'),
    deviceCountBadge: document.getElementById('deviceCountBadge'),
    devicesList: document.getElementById('devicesList'),
    devicesEmpty: document.getElementById('devicesEmpty'),
    historyList: document.getElementById('historyList'),
    historyEmpty: document.getElementById('historyEmpty'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    shareBtn: document.getElementById('shareBtn'),
    shareModal: document.getElementById('shareModal'),
    closeShareBtn: document.getElementById('closeShareBtn'),
    shareModeChips: document.getElementById('shareModeChips'),
    shareHostGroup: document.getElementById('shareHostGroup'),
    shareHostSelect: document.getElementById('shareHostSelect'),
    qrImage: document.getElementById('qrImage'),
    shareUrlInput: document.getElementById('shareUrlInput'),
    copyShareBtn: document.getElementById('copyShareBtn'),
    copyFeedback: document.getElementById('copyFeedback'),
    toast: document.getElementById('toast'),
  };

  // Web Audio Synthesizer (Warm Service Bell)
  let audioCtx = null;

  function updateAudioUnlockPrompt() {
    if (!el.audioUnlockBtn) return;
    const isRunning = audioCtx && audioCtx.state === 'running';
    state.audioUnlocked = Boolean(isRunning);
    el.audioUnlockBtn.hidden = !(state.soundEnabled && !state.audioUnlocked);
  }

  function ensureAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioCtx) {
      audioCtx = new AudioContextClass();
      audioCtx.addEventListener('statechange', updateAudioUnlockPrompt);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().then(updateAudioUnlockPrompt).catch(() => {});
    } else {
      updateAudioUnlockPrompt();
    }
    return audioCtx;
  }

  function unlockAudio() {
    const ctx = ensureAudioContext();
    if (ctx && ctx.state === 'running') {
      document.removeEventListener('pointerdown', unlockAudio);
      document.removeEventListener('keydown', unlockAudio);
    }
  }

  document.addEventListener('pointerdown', unlockAudio, { passive: true });
  document.addEventListener('keydown', unlockAudio, { passive: true });

  function strikeBellAt(ctx, master, startTime) {
    // Classic brass desk bell harmonic partials
    const partials = [
      { freq: 1174.66, amp: 0.62, decay: 1.5 },
      { freq: 2349.32, amp: 0.36, decay: 1.1 },
      { freq: 3135.96, amp: 0.22, decay: 0.78 },
      { freq: 4186.01, amp: 0.14, decay: 0.52 },
    ];

    partials.forEach((p) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(p.freq, startTime);
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.linearRampToValueAtTime(p.amp, startTime + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, startTime + p.decay);
      osc.connect(gain);
      gain.connect(master);
      osc.start(startTime);
      osc.stop(startTime + p.decay + 0.05);
    });
  }

  function playServiceBell() {
    if (!state.soundEnabled) return;
    const ctx = ensureAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.85, now);
    master.connect(ctx.destination);

    // Single crisp brass service bell ("ดิ๊ง!") per tap
    strikeBellAt(ctx, master, now);
  }

  function playTapSound() {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(987.77, now);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.22, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.5);
  }

  function playAckSound() {
    if (!state.soundEnabled) return;
    const ctx = ensureAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    [659.25, 880].forEach((freq, i) => {
      const t = now + i * 0.1;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.18, t + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.28);
    });
  }

  // Utilities
  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.hidden = true;
    }, 3200);
  }

  function formatTime(isoString) {
    if (!isoString) return '';
    try {
      return new Intl.DateTimeFormat('th-TH', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }).format(new Date(isoString));
    } catch {
      return '';
    }
  }

  function formatRelative(isoString) {
    if (!isoString) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoString).getTime()) / 1000));
    if (diffSec < 5) return 'เมื่อสักครู่';
    if (diffSec < 60) return `${diffSec} วินาทีที่แล้ว`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins} นาทีที่แล้ว`;
    return formatTime(isoString);
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i += 1) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  function isStandaloneMode() {
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true
    );
  }

  // Role switching
  function setRole(role) {
    state.role = role === 'receiver' ? 'receiver' : 'caller';
    localStorage.setItem(STORAGE.role, state.role);

    const url = new URL(window.location.href);
    url.searchParams.set('mode', state.role);
    window.history.replaceState({}, '', url.toString());

    renderRole();
    startRealtime();
  }

  function renderRole() {
    const isCaller = state.role === 'caller';
    el.callerView.hidden = !isCaller;
    el.receiverView.hidden = isCaller;
    el.tabCaller.classList.toggle('is-active', isCaller);
    el.tabReceiver.classList.toggle('is-active', !isCaller);
    el.tabCaller.setAttribute('aria-selected', String(isCaller));
    el.tabReceiver.setAttribute('aria-selected', String(!isCaller));
  }

  // Rendering
  function renderCallerSection() {
    const ringingCall = state.calls.find((c) => c.status === 'ringing') || null;
    const totalDevices = state.devices.length;
    const onlineCount = state.onlineReceiversCount;

    el.callerPresencePill.classList.remove('is-ready', 'is-ringing');
    if (ringingCall) {
      el.callerPresencePill.classList.add('is-ringing');
      el.callerPresenceText.textContent = 'กำลังส่งสัญญาณเรียกทนาย...';
      el.bellPulse.classList.add('is-animating');
    } else if (onlineCount > 0 || totalDevices > 0) {
      el.callerPresencePill.classList.add('is-ready');
      const parts = [];
      if (onlineCount > 0) parts.push(`เปิดรออยู่ ${onlineCount} เครื่อง`);
      if (totalDevices > 0) parts.push(`สมัครแจ้งเตือน ${totalDevices} เครื่อง`);
      el.callerPresenceText.textContent = `พร้อมรับสาย (${parts.join(' • ')})`;
      el.bellPulse.classList.remove('is-animating');
    } else {
      el.callerPresenceText.textContent = 'ยังไม่มีเครื่องฝั่งทนายเปิดรับแจ้งเตือน';
      el.bellPulse.classList.remove('is-animating');
    }

    // Track latest relevant call for caller card
    const targetCall =
      (state.lastCallerCallId && state.calls.find((c) => c.id === state.lastCallerCallId)) ||
      state.calls[0] ||
      null;

    if (!targetCall) {
      el.callerStatusCard.hidden = true;
      return;
    }

    const ageMs = Date.now() - new Date(targetCall.createdAt).getTime();
    if (targetCall.status === 'acknowledged' && ageMs > 10 * 60 * 1000) {
      el.callerStatusCard.hidden = true;
      return;
    }

    el.callerStatusCard.hidden = false;
    if (targetCall.status === 'ringing') {
      el.callerStatusCard.classList.remove('is-ack');
      el.callerStatusBadge.textContent = 'กำลังเรียกทนาย';
      el.callerStatusTime.textContent = formatTime(targetCall.createdAt);
      el.callerStatusText.textContent = targetCall.message
        ? `${targetCall.callerName} เรียก: “${targetCall.message}” — รอทนายกดรับทราบ`
        : `${targetCall.callerName} กดกริ่งเรียกแล้ว — กำลังส่งแจ้งเตือนไปทุกเครื่อง`;
    } else {
      el.callerStatusCard.classList.add('is-ack');
      el.callerStatusBadge.textContent = 'ทนายรับทราบแล้ว';
      el.callerStatusTime.textContent = formatTime(targetCall.ackAt || targetCall.createdAt);
      el.callerStatusText.textContent = `${targetCall.ackMessage || 'รับทราบแล้ว กำลังไปครับ!'} (ตอบจาก ${targetCall.ackBy || 'ทนาย'})`;
    }
  }

  function renderReceiverSection() {
    const ringingCall = state.calls.find((c) => c.status === 'ringing') || null;
    el.receiverDot.hidden = !ringingCall;

    if (ringingCall) {
      el.incomingCallCard.hidden = false;
      el.incomingCallerTitle.textContent = `${ringingCall.callerName} กดกริ่งเรียกคุณอยู่`;
      el.incomingElapsed.textContent = formatRelative(ringingCall.createdAt);
      if (ringingCall.message) {
        el.incomingMessage.textContent = ringingCall.message;
        el.incomingMessage.hidden = false;
      } else {
        el.incomingMessage.hidden = true;
      }
    } else {
      el.incomingCallCard.hidden = true;
    }

    // Connection & push pills
    if (state.sseConnected) {
      el.sseStatusPill.textContent = state.realtimeMode === 'poll' ? 'เชื่อมต่อแล้ว' : 'เชื่อมต่อสดแล้ว';
      el.sseStatusPill.className = 'mini-pill is-ok';
    } else {
      el.sseStatusPill.textContent = 'กำลังเชื่อมต่อใหม่...';
      el.sseStatusPill.className = 'mini-pill is-warn';
    }

    const pushSupported =
      'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    if (!pushSupported) {
      el.pushStatusPill.textContent = 'เบราว์เซอร์ไม่รองรับ Push พื้นหลัง';
      el.pushStatusPill.className = 'mini-pill';
      el.togglePushBtn.disabled = true;
    } else if (state.pushSubscription) {
      el.pushStatusPill.textContent = 'แจ้งเตือนพื้นหลัง: เปิดอยู่';
      el.pushStatusPill.className = 'mini-pill is-ok';
      el.togglePushBtn.textContent = 'ปิดแจ้งเตือนพื้นหลังเครื่องนี้';
      el.togglePushBtn.className = 'btn btn-secondary';
      el.togglePushBtn.disabled = false;
    } else if (Notification.permission === 'denied') {
      el.pushStatusPill.textContent = 'ถูกบล็อกการแจ้งเตือน';
      el.pushStatusPill.className = 'mini-pill is-warn';
      el.togglePushBtn.textContent = 'เปิดการแจ้งเตือนในตั้งค่าเบราว์เซอร์';
      el.togglePushBtn.className = 'btn btn-brass';
      el.togglePushBtn.disabled = false;
    } else {
      el.pushStatusPill.textContent = 'แจ้งเตือนพื้นหลัง: ยังไม่เปิด';
      el.pushStatusPill.className = 'mini-pill';
      el.togglePushBtn.textContent = 'เปิดรับแจ้งเตือนเครื่องนี้';
      el.togglePushBtn.className = 'btn btn-brass';
      el.togglePushBtn.disabled = false;
    }

    // Contextual hints
    el.iosHintBox.hidden = !(platformInfo.isIOS && !isStandaloneMode());
    el.storageHintBox.hidden = state.storageMode !== 'tmp';
    el.insecureHintBox.hidden = window.isSecureContext;
    updateAudioUnlockPrompt();

    // Devices list
    const onlineSet = new Set(state.onlineDeviceIds);
    el.deviceCountBadge.textContent = `${state.devices.length} เครื่อง`;
    el.devicesList.innerHTML = '';
    el.devicesEmpty.hidden = state.devices.length > 0;

    state.devices.forEach((dev) => {
      const li = document.createElement('li');
      li.className = 'list-item';

      const main = document.createElement('div');
      main.className = 'list-item-main';

      const title = document.createElement('div');
      title.className = 'list-item-title';
      title.textContent = dev.deviceName;

      if (dev.deviceId === state.deviceId) {
        const thisTag = document.createElement('span');
        thisTag.className = 'tag tag-this';
        thisTag.textContent = 'เครื่องนี้';
        title.appendChild(thisTag);
      }

      if (onlineSet.has(dev.deviceId)) {
        const onTag = document.createElement('span');
        onTag.className = 'tag tag-online';
        onTag.textContent = 'ออนไลน์';
        title.appendChild(onTag);
      }

      const meta = document.createElement('div');
      meta.className = 'list-item-meta';
      meta.textContent = `${dev.platform} • อัปเดต ${formatRelative(dev.updatedAt)}`;

      main.appendChild(title);
      main.appendChild(meta);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-danger-ghost btn-sm';
      removeBtn.textContent = 'ลบ';
      removeBtn.addEventListener('click', () => removeDevice(dev));

      li.appendChild(main);
      li.appendChild(removeBtn);
      el.devicesList.appendChild(li);
    });

    // History list
    el.historyList.innerHTML = '';
    el.historyEmpty.hidden = state.calls.length > 0;

    state.calls.slice(0, 20).forEach((call) => {
      const li = document.createElement('li');
      li.className = 'list-item';

      const main = document.createElement('div');
      main.className = 'list-item-main';

      const title = document.createElement('div');
      title.className = 'list-item-title';
      title.textContent = call.message ? `${call.callerName}: ${call.message}` : `${call.callerName} กดเรียก`;

      const statusTag = document.createElement('span');
      statusTag.className = call.status === 'ringing' ? 'tag tag-ringing' : 'tag tag-online';
      statusTag.textContent = call.status === 'ringing' ? 'กำลังเรียก' : 'รับทราบแล้ว';
      title.appendChild(statusTag);

      const meta = document.createElement('div');
      meta.className = 'list-item-meta';
      meta.textContent =
        call.status === 'acknowledged'
          ? `เวลา ${formatTime(call.createdAt)} • ${call.ackBy || 'ทนาย'} ตอบ: "${call.ackMessage}"`
          : `เวลา ${formatTime(call.createdAt)}`;

      main.appendChild(title);
      main.appendChild(meta);
      li.appendChild(main);
      el.historyList.appendChild(li);
    });
  }

  function renderAll() {
    renderCallerSection();
    renderReceiverSection();
  }

  // Incoming alert (1 chime per call, real-time 1:1 with taps)
  function triggerIncomingAlert(call) {
    if (!call || call.status !== 'ringing') return;

    playServiceBell();
    if (navigator.vibrate) {
      navigator.vibrate([220, 90, 220]);
    }

    // Fallback browser Notification if tab is hidden and Push isn't subscribed
    if (
      document.hidden &&
      !state.pushSubscription &&
      'Notification' in window &&
      Notification.permission === 'granted'
    ) {
      try {
        new Notification('🔔 เรียกทนาย!', {
          body: call.message ? `${call.callerName}: ${call.message}` : `${call.callerName} กดกริ่งเรียกคุณอยู่`,
          icon: '/icons/icon-192.png',
          tag: `lawyer-bell-${call.id}`,
          silent: false,
        });
      } catch {
        // Ignore on platforms that disallow window Notification constructor
      }
    }
  }

  // Realtime Sync (SSE for local/Node servers, Smart Polling for Vercel Serverless)
  let sseReconnectTimer = null;

  function stopPolling() {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function stopSse() {
    clearTimeout(sseReconnectTimer);
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  }

  async function fetchStateSnapshot() {
    const qs = new URLSearchParams({
      role: state.role,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
    });
    try {
      const res = await fetch(`/api/state?${qs.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      const nextCalls = Array.isArray(data.calls) ? data.calls : [];
      if (state.hasLoadedInitialState) {
        const newRingings = nextCalls.filter(
          (c) => c.status === 'ringing' && !state.knownRingingIds.has(c.id)
        );
        if (newRingings.length > 0 && state.role === 'receiver') {
          newRingings.slice().reverse().forEach((call, idx) => {
            if (idx === 0) {
              triggerIncomingAlert(call);
            } else {
              setTimeout(() => triggerIncomingAlert(call), idx * 240);
            }
          });
        }

        if (
          state.role === 'caller' &&
          state.lastCallerCallId &&
          !state.knownAckedIds.has(state.lastCallerCallId)
        ) {
          const acked = nextCalls.find(
            (c) => c.id === state.lastCallerCallId && c.status === 'acknowledged'
          );
          if (acked) {
            playAckSound();
          }
        }
      }

      nextCalls.forEach((c) => {
        if (c.status === 'ringing') state.knownRingingIds.add(c.id);
        if (c.status === 'acknowledged') state.knownAckedIds.add(c.id);
      });
      state.hasLoadedInitialState = true;

      state.sseConnected = true;
      state.devices = data.devices || [];
      state.calls = nextCalls;
      state.onlineDeviceIds = data.onlineDeviceIds || [];
      state.onlineReceiversCount = data.onlineReceiversCount || 0;
      if (data.storageMode) state.storageMode = data.storageMode;
      renderAll();
    } catch {
      state.sseConnected = false;
      renderReceiverSection();
    }
  }

  function scheduleNextPoll() {
    stopPolling();
    if (state.realtimeMode !== 'poll') return;
    const hasRinging = state.calls.some((c) => c.status === 'ringing');
    const delay = document.hidden ? 30000 : hasRinging ? 2000 : 5000;
    state.pollTimer = setTimeout(async () => {
      await fetchStateSnapshot();
      scheduleNextPoll();
    }, delay);
  }

  async function startPolling() {
    stopSse();
    stopPolling();
    await fetchStateSnapshot();
    scheduleNextPoll();
  }

  function startRealtime() {
    if (state.realtimeMode === 'poll') {
      startPolling();
    } else {
      connectSse();
    }
  }

  function connectSse() {
    stopPolling();
    stopSse();

    const qs = new URLSearchParams({
      role: state.role,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
    });

    const es = new EventSource(`/api/events?${qs.toString()}`);
    state.eventSource = es;

    es.onopen = () => {
      state.sseConnected = true;
      renderReceiverSection();
    };

    es.onerror = () => {
      state.sseConnected = false;
      renderReceiverSection();
      es.close();
      if (state.eventSource === es) {
        state.eventSource = null;
        sseReconnectTimer = setTimeout(connectSse, 2500);
      }
    };

    es.addEventListener('init', (ev) => {
      const data = JSON.parse(ev.data);
      state.devices = data.devices || [];
      state.calls = data.calls || [];
      state.onlineDeviceIds = data.onlineDeviceIds || [];
      state.onlineReceiversCount = data.onlineReceiversCount || 0;
      renderAll();
    });

    es.addEventListener('presence', (ev) => {
      const data = JSON.parse(ev.data);
      state.onlineDeviceIds = data.onlineDeviceIds || [];
      state.onlineReceiversCount = data.onlineReceiversCount || 0;
      renderAll();
    });

    es.addEventListener('devices_updated', (ev) => {
      const data = JSON.parse(ev.data);
      state.devices = data.devices || [];
      state.onlineDeviceIds = data.onlineDeviceIds || [];
      state.onlineReceiversCount = data.onlineReceiversCount || 0;
      renderAll();
    });

    es.addEventListener('call', (ev) => {
      const data = JSON.parse(ev.data);
      state.calls = data.calls || state.calls;
      if (data.call && data.call.id) {
        state.knownRingingIds.add(data.call.id);
      }
      renderAll();
      if (state.role === 'receiver') {
        triggerIncomingAlert(data.call);
      }
    });

    es.addEventListener('call_ack', (ev) => {
      const data = JSON.parse(ev.data);
      state.calls = data.calls || state.calls;
      renderAll();
      if (state.role === 'caller' && data.call && data.call.id === state.lastCallerCallId) {
        playAckSound();
      }
    });

    es.addEventListener('calls_updated', (ev) => {
      const data = JSON.parse(ev.data);
      state.calls = data.calls || [];
      renderAll();
    });
  }

  // API Actions
  async function loadConfig() {
    try {
      const res = await fetch('/api/config');
      if (!res.ok) return;
      const cfg = await res.json();
      state.vapidPublicKey = cfg.vapidPublicKey;
      state.networkUrls = cfg.networkUrls || [];
      state.devices = cfg.devices || [];
      state.onlineDeviceIds = cfg.onlineDeviceIds || [];
      state.onlineReceiversCount = cfg.onlineReceiversCount || 0;
      if (cfg.realtimeMode) state.realtimeMode = cfg.realtimeMode;
      if (cfg.storageMode) state.storageMode = cfg.storageMode;
      renderAll();
    } catch {
      // Initial SSE or polling will retry
    }
  }

  async function ringLawyer() {
    el.ringButton.disabled = true;
    el.ringButton.classList.add('is-pressed', 'is-ringing');
    playTapSound();
    if (navigator.vibrate) {
      navigator.vibrate(40);
    }

    const message = el.callerNoteInput.value.trim();

    try {
      const res = await fetch('/api/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          callerName: state.callerWho,
          message,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data.error || 'ส่งไม่สำเร็จ ลองกดใหม่อีกครั้ง');
      } else {
        state.lastCallerCallId = data.call.id;
        el.callerNoteInput.value = '';
        el.quickMsgChips.querySelectorAll('.chip').forEach((c) => c.classList.remove('is-selected'));
        showToast('ส่งเสียงเรียกทนายแล้ว!');
        if (state.realtimeMode === 'poll') {
          fetchStateSnapshot();
        }
      }
    } catch {
      showToast('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่');
    } finally {
      setTimeout(() => {
        el.ringButton.classList.remove('is-pressed', 'is-ringing');
        el.ringButton.disabled = false;
      }, 220);
    }
  }

  async function acknowledgeCall(replyMessage) {
    const ringingCall = state.calls.find((c) => c.status === 'ringing');
    if (!ringingCall) return;

    try {
      const res = await fetch(`/api/calls/${encodeURIComponent(ringingCall.id)}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceName: state.deviceName,
          replyMessage,
        }),
      });
      if (res.ok) {
        playAckSound();
        showToast('ตอบรับแล้ว');
        if (state.realtimeMode === 'poll') {
          fetchStateSnapshot();
        }
      }
    } catch {
      showToast('ตอบรับไม่สำเร็จ กรุณาลองใหม่');
    }
  }

  // Service Worker & Web Push
  async function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.register('/sw.js');
      state.swRegistration = reg;
      if ('PushManager' in window) {
        state.pushSubscription = await reg.pushManager.getSubscription();
        if (state.pushSubscription) {
          await syncSubscriptionToServer(state.pushSubscription);
        }
      }
      renderReceiverSection();
    } catch {
      // Service worker unavailable in insecure non-localhost context
      renderReceiverSection();
    }
  }

  async function syncSubscriptionToServer(subscription) {
    const res = await fetch('/api/subscriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: state.deviceId,
        deviceName: state.deviceName,
        platform: platformInfo.platform,
        subscription: subscription.toJSON ? subscription.toJSON() : subscription,
      }),
    });
    if (res.ok) {
      const data = await res.json();
      state.devices = data.devices || state.devices;
      renderAll();
    }
  }

  async function subscribePush() {
    if (!window.isSecureContext) {
      showToast('ต้องเปิดผ่าน HTTPS หรือ localhost จึงจะสมัครแจ้งเตือนพื้นหลังได้');
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      showToast('เบราว์เซอร์นี้ไม่รองรับการแจ้งเตือนแบบพื้นหลัง');
      return;
    }

    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      showToast('ยังไม่ได้รับอนุญาตการแจ้งเตือน กรุณาอนุญาตในเบราว์เซอร์');
      renderReceiverSection();
      return;
    }

    if (!state.vapidPublicKey) {
      await loadConfig();
    }
    if (!state.vapidPublicKey) {
      showToast('ไม่พบกุญแจแจ้งเตือนจากเซิร์ฟเวอร์');
      return;
    }

    try {
      const reg = state.swRegistration || (await navigator.serviceWorker.register('/sw.js'));
      await navigator.serviceWorker.ready;
      state.swRegistration = reg;

      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(state.vapidPublicKey),
        });
      }

      state.pushSubscription = sub;
      await syncSubscriptionToServer(sub);
      renderReceiverSection();
      showToast('เปิดรับแจ้งเตือนบนเครื่องนี้เรียบร้อยแล้ว!');
      if (state.realtimeMode === 'poll') {
        fetchStateSnapshot();
      }
    } catch (err) {
      showToast('สมัครรับแจ้งเตือนไม่สำเร็จ กรุณาลองใหม่อีกครั้ง');
    }
  }

  async function unsubscribePush() {
    try {
      if (state.pushSubscription) {
        await state.pushSubscription.unsubscribe();
        state.pushSubscription = null;
      }
      await fetch(`/api/subscriptions/${encodeURIComponent(state.deviceId)}`, {
        method: 'DELETE',
      });
      renderReceiverSection();
      showToast('ปิดรับแจ้งเตือนพื้นหลังสำหรับเครื่องนี้แล้ว');
      if (state.realtimeMode === 'poll') {
        fetchStateSnapshot();
      }
    } catch {
      showToast('ปิดการแจ้งเตือนไม่สำเร็จ');
    }
  }

  async function removeDevice(dev) {
    try {
      if (dev.deviceId === state.deviceId && state.pushSubscription) {
        await state.pushSubscription.unsubscribe().catch(() => {});
        state.pushSubscription = null;
      }
      await fetch(`/api/subscriptions/${encodeURIComponent(dev.id)}`, {
        method: 'DELETE',
      });
      showToast(`ลบ "${dev.deviceName}" ออกแล้ว`);
      if (state.realtimeMode === 'poll') {
        fetchStateSnapshot();
      }
    } catch {
      showToast('ลบอุปกรณ์ไม่สำเร็จ');
    }
  }

  async function testRing() {
    playServiceBell();
    if (state.pushSubscription) {
      try {
        await fetch('/api/test-push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: state.deviceId }),
        });
        showToast('ส่งเสียงกริ่งและแจ้งเตือนทดสอบแล้ว');
      } catch {
        showToast('เล่นเสียงกริ่งทดสอบแล้ว');
      }
    } else {
      showToast('เล่นเสียงกริ่งทดสอบแล้ว');
    }
  }

  // Wake Lock
  async function toggleWakeLock(enabled) {
    if (!('wakeLock' in navigator)) return;
    if (!enabled) {
      if (state.wakeLock) {
        await state.wakeLock.release().catch(() => {});
        state.wakeLock = null;
      }
      return;
    }
    try {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => {
        el.wakeLockToggle.checked = false;
        state.wakeLock = null;
      });
      showToast('เปิดหน้าจอค้างไว้แล้ว');
    } catch {
      el.wakeLockToggle.checked = false;
      showToast('ไม่สามารถล็อกหน้าจอค้างไว้ได้');
    }
  }

  // Share / QR Modal
  function populateShareHosts() {
    const origins = [window.location.origin];
    state.networkUrls.forEach((u) => {
      if (!origins.includes(u)) origins.push(u);
    });

    el.shareHostSelect.innerHTML = '';
    origins.forEach((origin) => {
      const opt = document.createElement('option');
      opt.value = origin;
      opt.textContent = origin;
      el.shareHostSelect.appendChild(opt);
    });

    // Prefer LAN URL automatically when opened from localhost
    if (
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
      state.networkUrls.length > 0
    ) {
      el.shareHostSelect.value = state.networkUrls[0];
    } else {
      el.shareHostSelect.value = window.location.origin;
    }

    el.shareHostGroup.hidden = origins.length <= 1;
  }

  function updateShareQr() {
    const base = el.shareHostSelect.value || window.location.origin;
    const shareUrl = `${base}/?mode=${state.shareMode}`;
    el.shareUrlInput.value = shareUrl;
    el.qrImage.src = `/api/qr?text=${encodeURIComponent(shareUrl)}`;
  }

  function openShareModal() {
    populateShareHosts();
    updateShareQr();
    el.copyFeedback.hidden = true;
    el.shareModal.hidden = false;
  }

  // Event Bindings
  el.tabCaller.addEventListener('click', () => setRole('caller'));
  el.tabReceiver.addEventListener('click', () => setRole('receiver'));

  el.ringButton.addEventListener('click', ringLawyer);

  el.callerWhoChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const who = btn.dataset.who;
    if (!who) return;
    state.callerWho = who;
    localStorage.setItem(STORAGE.callerWho, who);
    el.callerWhoChips.querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('is-selected', c === btn);
    });
  });

  el.quickMsgChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    const msg = btn.dataset.msg || '';
    const wasSelected = btn.classList.contains('is-selected');
    el.quickMsgChips.querySelectorAll('.chip').forEach((c) => c.classList.remove('is-selected'));
    if (wasSelected) {
      el.callerNoteInput.value = '';
    } else {
      btn.classList.add('is-selected');
      el.callerNoteInput.value = msg;
    }
  });

  el.ackBtn.addEventListener('click', () => acknowledgeCall('รับทราบแล้ว กำลังไปครับ!'));
  el.ackLaterBtn.addEventListener('click', () => acknowledgeCall('รับทราบ รอสักครู่ประมาณ 2 นาทีครับ'));

  el.deviceNameInput.value = state.deviceName;
  el.deviceNameInput.addEventListener('change', async () => {
    const nextName = el.deviceNameInput.value.trim() || platformInfo.defaultName;
    state.deviceName = nextName;
    el.deviceNameInput.value = nextName;
    localStorage.setItem(STORAGE.deviceName, nextName);
    if (state.pushSubscription) {
      await syncSubscriptionToServer(state.pushSubscription);
    }
    if (state.role === 'receiver') {
      startRealtime();
    }
  });

  el.togglePushBtn.addEventListener('click', () => {
    if (state.pushSubscription) {
      unsubscribePush();
    } else {
      subscribePush();
    }
  });

  el.testRingBtn.addEventListener('click', testRing);

  el.audioUnlockBtn.addEventListener('click', () => {
    const ctx = ensureAudioContext();
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().then(updateAudioUnlockPrompt).catch(() => {});
    }
    playTapSound();
    updateAudioUnlockPrompt();
    showToast('เปิดเสียงกริ่งอัตโนมัติพร้อมแล้ว!');
  });

  el.soundToggle.checked = state.soundEnabled;
  el.soundToggle.addEventListener('change', () => {
    state.soundEnabled = el.soundToggle.checked;
    localStorage.setItem(STORAGE.soundEnabled, String(state.soundEnabled));
    updateAudioUnlockPrompt();
  });

  if ('wakeLock' in navigator) {
    el.wakeLockRow.hidden = false;
    el.wakeLockToggle.addEventListener('change', () => {
      toggleWakeLock(el.wakeLockToggle.checked);
    });
  }

  el.clearHistoryBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/calls/clear', { method: 'POST' });
      showToast('ล้างประวัติเรียบร้อย');
      if (state.realtimeMode === 'poll') {
        fetchStateSnapshot();
      }
    } catch {
      showToast('ล้างประวัติไม่สำเร็จ');
    }
  });

  el.shareBtn.addEventListener('click', openShareModal);
  el.closeShareBtn.addEventListener('click', () => {
    el.shareModal.hidden = true;
  });
  el.shareModal.addEventListener('click', (e) => {
    if (e.target === el.shareModal) {
      el.shareModal.hidden = true;
    }
  });
  el.shareModeChips.addEventListener('click', (e) => {
    const btn = e.target.closest('.chip');
    if (!btn) return;
    state.shareMode = btn.dataset.shareMode === 'receiver' ? 'receiver' : 'caller';
    el.shareModeChips.querySelectorAll('.chip').forEach((c) => {
      c.classList.toggle('is-selected', c === btn);
    });
    updateShareQr();
  });
  el.shareHostSelect.addEventListener('change', updateShareQr);
  el.copyShareBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(el.shareUrlInput.value);
      el.copyFeedback.hidden = false;
    } catch {
      el.shareUrlInput.select();
      document.execCommand('copy');
      el.copyFeedback.hidden = false;
    }
  });

  // Restore saved callerWho chip highlight
  el.callerWhoChips.querySelectorAll('.chip').forEach((c) => {
    c.classList.toggle('is-selected', c.dataset.who === state.callerWho);
  });

  // Periodic UI refresh for relative timestamps
  setInterval(() => {
    if (state.calls.some((c) => c.status === 'ringing')) {
      renderReceiverSection();
    }
  }, 5000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.realtimeMode === 'poll') {
      fetchStateSnapshot().then(() => scheduleNextPoll());
    }
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'PUSH_CALL' || !msg.payload) return;
      const payload = msg.payload;
      if (payload.type === 'call' && payload.callId) {
        state.knownRingingIds.add(payload.callId);
        if (state.role === 'receiver') {
          const syntheticCall = {
            id: payload.callId,
            callerName: payload.callerName || 'พ่อ / แม่',
            message: payload.message || '',
            createdAt: payload.createdAt || new Date().toISOString(),
            status: 'ringing',
          };
          if (!state.calls.some((c) => c.id === payload.callId)) {
            state.calls = [syntheticCall, ...state.calls];
            renderAll();
          }
          triggerIncomingAlert(syntheticCall);
        }
        if (state.realtimeMode === 'poll') {
          fetchStateSnapshot().then(() => scheduleNextPoll());
        }
      }
    });
  }

  // Boot
  (async () => {
    renderRole();
    renderAll();
    await loadConfig();
    initServiceWorker();
    startRealtime();
  })();
})();
