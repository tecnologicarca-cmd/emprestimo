'use strict';

const config = window.EMPRESTIMOS_PWA_CONFIG || {};
const BRIDGE_PROTOCOL = 'emprestimos-voice-v12';
const BRIDGE_VERSION = '12';
const byId = id => document.getElementById(id);
const trustedGoogleOrigin = origin => /^https:\/\/(?:script\.google\.com|[a-z0-9.-]+\.googleusercontent\.com)$/i.test(String(origin || ''));

let appWindow = null;
let appOrigin = '';
let appClientId = '';
let bridgeSessionId = '';
let bridgeConfirmed = false;
let recognition = null;
let currentRequestId = '';
let currentTranscript = '';
let transcriptSequence = 0;
let statusTimer = null;
let deliveryTimer = null;
let pendingDelivery = null;
let recognitionStartedAt = 0;
let recognitionErrorCode = '';

function setCheck(id, text, ok) {
  const el = byId(id);
  if (!el) return;
  el.textContent = text;
  el.style.color = ok ? '#9ef4ce' : '#ffd3a1';
}

function showStatus(message, duration) {
  const el = byId('status');
  if (!el) return;
  el.textContent = String(message || '');
  el.classList.toggle('show', Boolean(message));
  clearTimeout(statusTimer);
  if (message && duration !== 0) {
    statusTimer = setTimeout(() => el.classList.remove('show'), Number(duration) || 5000);
  }
}

function appUrlIsValid() {
  try {
    const url = new URL(String(config.appWebUrl || ''));
    return url.protocol === 'https:' && url.hostname === 'script.google.com' && /\/macros\/s\/.+\/exec$/.test(url.pathname);
  } catch (_) { return false; }
}

function speechConstructor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function isIos() {
  return /iP(?:hone|ad|od)/i.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints || 0) > 1);
}

function isStandalone() {
  return Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    Boolean(navigator.standalone);
}

function fallbackMessage(reason) {
  const mode = isStandalone() ? 'na Tela de Início' : 'nesta aba do Safari';
  const detail = reason ? ' (' + reason + ')' : '';
  return 'O reconhecimento de voz não funcionou ' + mode + detail +
    '. O campo de mensagem foi selecionado: use o microfone de ditado do teclado do iPhone e depois envie a mensagem.';
}

async function permissionState() {
  if (!navigator.permissions || !navigator.permissions.query) return 'indisponível';
  try { return (await navigator.permissions.query({ name: 'microphone' })).state; }
  catch (_) { return 'indisponível'; }
}

async function verifyMicrophone() {
  setCheck('micCheck', 'Solicitando…', false);
  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setCheck('micCheck', 'HTTPS/microfone indisponível', false);
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(track => track.stop());
    const state = await permissionState();
    setCheck('micCheck', state === 'granted' ? 'Permitido' : 'Disponível (' + state + ')', true);
    return true;
  } catch (error) {
    setCheck('micCheck', error && error.name === 'NotAllowedError' ? 'Permissão negada' : 'Não disponível', false);
    showStatus('Permita o microfone nos Ajustes do Safari. Se ainda falhar, use o ditado do teclado.', 7000);
    return false;
  }
}

function randomId(prefix) {
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    const values = new Uint32Array(2);
    window.crypto.getRandomValues(values);
    return prefix + '-' + values[0].toString(36) + values[1].toString(36);
  }
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function bridgeEnvelope(payload) {
  return Object.assign({}, payload, {
    protocol: BRIDGE_PROTOCOL,
    bridgeVersion: BRIDGE_VERSION,
    clientId: appClientId,
    sessionId: bridgeSessionId
  });
}

function sendToApp(payload) {
  if (!appWindow || !appOrigin || !appClientId || !bridgeSessionId) return false;
  try {
    // appWindow is the exact nested googleusercontent frame that sent HELLO;
    // it is deliberately not appFrame.contentWindow (the script.google wrapper).
    appWindow.postMessage(bridgeEnvelope(payload), appOrigin);
    return true;
  } catch (_) {
    return false;
  }
}

function clearDeliveryTimer() {
  clearTimeout(deliveryTimer);
  deliveryTimer = null;
}

function scheduleDeliveryRetry(payload) {
  clearDeliveryTimer();
  pendingDelivery = { payload, attempts: 1 };
  deliveryTimer = setTimeout(retryDelivery, 1400);
}

function retryDelivery() {
  if (!pendingDelivery) return;
  if (pendingDelivery.attempts >= 3) {
    const failedRequest = pendingDelivery.payload.requestId;
    pendingDelivery = null;
    clearDeliveryTimer();
    const message = 'A transcrição não chegou ao campo do Assistente. Toque novamente no único microfone da barra ou use o ditado do teclado.';
    showStatus(message, 0);
    sendToApp({ type: 'EMPRESTIMOS_MIC_DELIVERY_ERROR', requestId: failedRequest, message });
    return;
  }
  pendingDelivery.attempts += 1;
  sendToApp(pendingDelivery.payload);
  deliveryTimer = setTimeout(retryDelivery, 1400);
}

function sendSpeechError(code) {
  let message;
  if (code === 'not-allowed' || code === 'service-not-allowed') {
    message = fallbackMessage(code === 'not-allowed' ? 'microfone não autorizado' : 'serviço de voz bloqueado');
  } else if (code === 'no-speech') {
    message = 'Nenhuma fala foi detectada. Toque no microfone da barra para tentar novamente ou use o ditado do teclado.';
  } else {
    message = fallbackMessage(code || 'falha no reconhecimento');
  }
  sendToApp({ type: 'EMPRESTIMOS_MIC_ERROR', requestId: currentRequestId, code: code || 'unknown', message, focusPrompt: true });
  showStatus(message, 0);
}

function createRecognition() {
  const Recognition = speechConstructor();
  if (!Recognition) return null;
  const instance = new Recognition();
  instance.lang = 'pt-BR';
  instance.continuous = false;
  instance.interimResults = true;
  instance.maxAlternatives = 1;

  instance.onstart = () => {
    recognitionStartedAt = Date.now();
    showStatus('Ouvindo… fale em português do Brasil.', 0);
    sendToApp({ type: 'EMPRESTIMOS_MIC_STATUS', requestId: currentRequestId, listening: true, message: 'Ouvindo pelo PWA…' });
  };

  instance.onresult = event => {
    let finalText = '';
    let interimText = '';
    for (let i = 0; i < event.results.length; i++) {
      const alternative = event.results[i] && event.results[i][0];
      const text = alternative ? String(alternative.transcript || '').trim() : '';
      if (!text) continue;
      if (event.results[i].isFinal) finalText += (finalText ? ' ' : '') + text;
      else interimText += (interimText ? ' ' : '') + text;
    }
    const transcript = (finalText + (finalText && interimText ? ' ' : '') + interimText).trim();
    if (!transcript) return;
    currentTranscript = transcript;
    transcriptSequence += 1;
    const isFinal = Boolean(finalText) && !interimText;
    const payload = {
      type: 'EMPRESTIMOS_MIC_TRANSCRIPT',
      requestId: currentRequestId,
      sequence: transcriptSequence,
      transcript,
      final: isFinal
    };
    if (!sendToApp(payload)) {
      showStatus('Não foi possível localizar o campo do Assistente. Reabra o aplicativo e tente novamente.', 0);
      return;
    }
    if (isFinal) {
      showStatus('Transcrição pronta; confirmando a entrega ao campo…', 0);
      scheduleDeliveryRetry(payload);
    } else {
      showStatus('Ouvindo: ' + transcript.slice(-70), 0);
    }
  };

  instance.onerror = event => {
    const code = String(event && event.error || 'unknown');
    recognitionErrorCode = code;
    // Safari pode emitir no-speech sem um resultado; isso é recuperável e deve
    // orientar uma nova tentativa, não fingir que o texto foi entregue.
    sendSpeechError(code);
  };

  instance.onend = () => {
    sendToApp({ type: 'EMPRESTIMOS_MIC_STATUS', requestId: currentRequestId, listening: false, message: 'Pronto' });
    if (!currentTranscript && !recognitionErrorCode && Date.now() - recognitionStartedAt > 250) sendSpeechError('no-speech');
  };
  return instance;
}

function startRecognition(requestId) {
  currentRequestId = String(requestId || randomId('pwa'));
  currentTranscript = '';
  transcriptSequence = 0;
  recognitionErrorCode = '';
  pendingDelivery = null;
  clearDeliveryTimer();
  if (!recognition) recognition = createRecognition();
  if (!recognition) {
    sendSpeechError('unavailable');
    return false;
  }
  try {
    // Chamado somente em resposta ao toque no microfone da barra do Assistente.
    // O PWA nunca inicia escuta ao carregar, em timer ou em segundo plano.
    recognition.start();
    return true;
  } catch (error) {
    sendSpeechError(error && error.name === 'NotAllowedError' ? 'not-allowed' : 'start-failed');
    return false;
  }
}

function stopRecognition() {
  if (!recognition) return;
  try { recognition.abort(); } catch (_) {}
  sendToApp({ type: 'EMPRESTIMOS_MIC_STATUS', requestId: currentRequestId, listening: false, message: 'Pronto' });
  showStatus('', 1);
}

function validAppMessage(event, data) {
  return Boolean(appWindow && event.source === appWindow && event.origin === appOrigin &&
    data.protocol === BRIDGE_PROTOCOL && data.clientId === appClientId && data.sessionId === bridgeSessionId);
}

function handleBridgeMessage(event) {
  const data = event.data || {};
  if (!trustedGoogleOrigin(event.origin) || !event.source) return;

  if (data.type === 'EMPRESTIMOS_PWA_HELLO' && data.protocol === BRIDGE_PROTOCOL && String(data.clientId || '')) {
    // HELLO comes from the inner *.googleusercontent.com frame. Keeping its
    // event.source is what makes the reply reach the real app instead of only
    // the outer script.google.com iframe wrapper.
    appWindow = event.source;
    appOrigin = event.origin;
    appClientId = String(data.clientId);
    bridgeSessionId = randomId('bridge');
    bridgeConfirmed = false;
    sendToApp({
      type: 'EMPRESTIMOS_PWA_READY',
      speechAvailable: Boolean(speechConstructor()),
      ios: isIos(),
      standalone: isStandalone()
    });
    return;
  }

  if (!validAppMessage(event, data)) return;

  if (data.type === 'EMPRESTIMOS_PWA_READY_ACK') {
    bridgeConfirmed = true;
    return;
  }

  if (data.type === 'EMPRESTIMOS_MIC_REQUEST') {
    currentRequestId = String(data.requestId || randomId('pwa'));
    if (data.userGesture !== true) {
      const message = 'Por segurança no Safari, o reconhecimento só começa após tocar no microfone da barra do Assistente.';
      sendToApp({ type: 'EMPRESTIMOS_MIC_REQUEST_ACK', requestId: currentRequestId, accepted: false });
      sendToApp({ type: 'EMPRESTIMOS_MIC_ERROR', requestId: currentRequestId, code: 'gesture-required', message, focusPrompt: true });
      showStatus(message, 7000);
      return;
    }
    sendToApp({ type: 'EMPRESTIMOS_MIC_REQUEST_ACK', requestId: currentRequestId, accepted: true });
    startRecognition(currentRequestId);
    return;
  }

  if (data.type === 'EMPRESTIMOS_MIC_CANCEL') {
    if (!data.requestId || data.requestId === currentRequestId) stopRecognition();
    return;
  }

  if (data.type === 'EMPRESTIMOS_MIC_TRANSCRIPT_ACK' && pendingDelivery &&
      data.requestId === pendingDelivery.payload.requestId &&
      Number(data.sequence) === Number(pendingDelivery.payload.sequence)) {
    pendingDelivery = null;
    clearDeliveryTimer();
    showStatus(data.autoInterpret
      ? 'Texto entregue ao campo; enviando à IA…'
      : 'Texto entregue ao campo. Revise e toque em enviar.', 5000);
  }
}

function openApp() {
  if (!appUrlIsValid()) {
    showStatus('Edite config.js e informe a URL /exec da v12.', 7000);
    return;
  }
  localStorage.setItem('emprestimos-pwa-onboarding', 'ok');
  byId('setup').hidden = true;
  byId('appArea').hidden = false;
  if (!byId('appFrame').src) byId('appFrame').src = config.appWebUrl;
}

async function init() {
  setCheck('httpsCheck', window.isSecureContext ? 'Seguro' : 'Não seguro', window.isSecureContext);
  setCheck('speechCheck', speechConstructor() ? 'Compatível' : 'Use o ditado do teclado', Boolean(speechConstructor()));
  setCheck('urlCheck', appUrlIsValid() ? 'Configurado' : 'Falta editar config.js', appUrlIsValid());
  const state = await permissionState();
  if (state === 'granted') setCheck('micCheck', 'Permitido', true);
  byId('verifyButton').addEventListener('click', async () => {
    const ok = await verifyMicrophone();
    byId('continueButton').disabled = !appUrlIsValid();
    if (ok && speechConstructor()) showStatus('Microfone pronto. Use somente o microfone da barra do Assistente.');
    else if (!speechConstructor()) showStatus(fallbackMessage('reconhecimento de voz indisponível'), 0);
  });
  byId('continueButton').addEventListener('click', openApp);
  if (appUrlIsValid()) byId('continueButton').disabled = false;
  if (localStorage.getItem('emprestimos-pwa-onboarding') === 'ok' && appUrlIsValid()) openApp();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').then(registration => registration.update()).catch(() => {});
  }
}

window.addEventListener('message', handleBridgeMessage);
document.addEventListener('DOMContentLoaded', init);
