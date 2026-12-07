'use strict';

const config = window.EMPRESTIMOS_PWA_CONFIG || {};
const byId = id => document.getElementById(id);
const trustedGoogleOrigin = origin => /^https:\/\/(?:script\.google\.com|[a-z0-9.-]+\.googleusercontent\.com)$/i.test(String(origin || ''));
let appWindow = null;
let appOrigin = '';
let recognition = null;
let currentRequestId = '';
let statusTimer = null;

function setCheck(id, text, ok) {
  const el = byId(id);
  el.textContent = text;
  el.style.color = ok ? '#9ef4ce' : '#ffd3a1';
}

function showStatus(message) {
  const el = byId('status');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => el.classList.remove('show'), 4000);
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
    showStatus('Permita o microfone nos Ajustes do Safari ou use o ditado do teclado.');
    return false;
  }
}

function sendToApp(payload) {
  if (appWindow && appOrigin) appWindow.postMessage(payload, appOrigin);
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
    byId('pwaMicButton').classList.add('listening');
    showStatus('Ouvindo…');
    sendToApp({ type: 'EMPRESTIMOS_MIC_STATUS', requestId: currentRequestId, listening: true, message: 'Ouvindo pelo PWA…' });
  };
  instance.onresult = event => {
    let finalText = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) finalText += event.results[i][0].transcript + ' ';
    }
    if (finalText.trim()) {
      sendToApp({ type: 'EMPRESTIMOS_MIC_RESULT', requestId: currentRequestId, transcript: finalText.trim() });
      showStatus('Comando recebido.');
    }
  };
  instance.onerror = event => {
    const message = event.error === 'not-allowed'
      ? 'Toque em Ajustes → Safari → Microfone e permita o acesso.'
      : 'Falha no reconhecimento (' + event.error + '). Use o ditado do teclado.';
    sendToApp({ type: 'EMPRESTIMOS_MIC_ERROR', requestId: currentRequestId, message });
    showStatus(message);
  };
  instance.onend = () => {
    byId('pwaMicButton').classList.remove('listening');
    sendToApp({ type: 'EMPRESTIMOS_MIC_STATUS', requestId: currentRequestId, listening: false, message: 'Pronto' });
  };
  return instance;
}

function startRecognition(requestId) {
  currentRequestId = requestId || ('pwa-' + Date.now());
  if (!recognition) recognition = createRecognition();
  if (!recognition) {
    const message = 'O reconhecimento de voz não está disponível neste iPhone. Use o ditado do teclado.';
    sendToApp({ type: 'EMPRESTIMOS_MIC_ERROR', requestId: currentRequestId, message });
    showStatus(message);
    return;
  }
  try { recognition.start(); }
  catch (_) { showStatus('Aguarde um instante e toque novamente no microfone.'); }
}

function openApp() {
  if (!appUrlIsValid()) {
    showStatus('Edite config.js e informe a URL /exec da v11.');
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
    if (ok && speechConstructor()) showStatus('Microfone pronto.');
  });
  byId('continueButton').addEventListener('click', openApp);
  byId('pwaMicButton').addEventListener('click', () => startRecognition(currentRequestId));
  if (appUrlIsValid()) byId('continueButton').disabled = false;
  if (localStorage.getItem('emprestimos-pwa-onboarding') === 'ok' && appUrlIsValid()) openApp();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

window.addEventListener('message', event => {
  const data = event.data || {};
  if (!trustedGoogleOrigin(event.origin)) return;
  if (data.type === 'EMPRESTIMOS_PWA_HELLO') {
    appWindow = event.source;
    appOrigin = event.origin;
    appWindow.postMessage({ type: 'EMPRESTIMOS_PWA_READY' }, appOrigin);
    return;
  }
  if (event.source !== appWindow || event.origin !== appOrigin) return;
  if (data.type === 'EMPRESTIMOS_MIC_REQUEST') {
    currentRequestId = String(data.requestId || '');
    showStatus('Toque no botão roxo de microfone para falar.');
    // A inicialização automática funciona onde a ativação do toque atravessa o
    // postMessage. O botão superior continua sendo o caminho confiável no iOS.
    startRecognition(currentRequestId);
  }
});

document.addEventListener('DOMContentLoaded', init);
