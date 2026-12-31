/* ==========================================================================
   Timetable PWA — Web Push Client (Cloudflare Workers)
   Handles iOS Home Screen standalone checks, PushManager subscription,
   VAPID public-key discovery, preference sync, and instant Test Push.
   ========================================================================== */

export const DEFAULT_PUSH_WORKER_URL = 'https://timetable-push.nidhishv31.workers.dev';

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

export function normalizeWorkerUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const defaultOrigin = new URL(DEFAULT_PUSH_WORKER_URL).origin;
    if (parsed.origin === defaultOrigin) return defaultOrigin;
    const isLocalPage =
      typeof window !== 'undefined' &&
      (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
    const isLocalTarget =
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
      (parsed.protocol === 'http:' || parsed.protocol === 'https:');
    if (isLocalPage && isLocalTarget) return parsed.origin;
    return '';
  } catch {
    return '';
  }
}

function bytesEqual(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  const viewA = a instanceof Uint8Array ? a : new Uint8Array(a);
  const viewB = b instanceof Uint8Array ? b : new Uint8Array(b);
  for (let i = 0; i < viewA.length; i += 1) {
    if (viewA[i] !== viewB[i]) return false;
  }
  return true;
}

export function isStandalonePwa() {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

export function isIosDevice() {
  return (
    /iPad|iPhone|iPod/.test(window.navigator.userAgent) ||
    (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1)
  );
}

export function getPushCapabilities() {
  const hasSw = 'serviceWorker' in navigator;
  const hasPush = 'PushManager' in window;
  const hasNotif = 'Notification' in window;
  const ios = isIosDevice();
  const standalone = isStandalonePwa();
  const needsHomeScreen = ios && !standalone;
  const supported = hasSw && hasPush && hasNotif && !needsHomeScreen;

  return {
    supported,
    needsHomeScreen,
    permission: hasNotif ? Notification.permission : 'unsupported'
  };
}

export async function getExistingSubscription() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  try {
    const reg = await navigator.serviceWorker.ready;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

async function fetchWorkerHealth(workerUrl) {
  const res = await fetch(`${workerUrl}/api/push/health`, {
    method: 'GET',
    cache: 'no-store'
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.ok) {
    throw new Error('Push server is unreachable. Check your connection and try again.');
  }
  if (!data.configured || !data.vapidPublicKey) {
    throw new Error('Push server is missing VAPID keys. Configure VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.');
  }
  return data;
}

export async function subscribeDevicePush({ workerUrl, idToken, prefs }) {
  const cleanUrl = normalizeWorkerUrl(workerUrl || DEFAULT_PUSH_WORKER_URL) || DEFAULT_PUSH_WORKER_URL;
  if (!idToken) {
    throw new Error('Sign in with Google first so push alerts are linked to your account.');
  }

  const caps = getPushCapabilities();
  if (caps.needsHomeScreen) {
    throw new Error('Open Timetable from your iPhone Home Screen icon to enable push notifications.');
  }
  if (!caps.supported) {
    throw new Error('Web Push is not supported in this browser.');
  }

  const permission =
    Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Notification permission was denied. Enable it in iPhone Settings → Notifications.');
  }

  const health = await fetchWorkerHealth(cleanUrl);
  const expectedKey = urlBase64ToUint8Array(health.vapidPublicKey);
  const reg = await navigator.serviceWorker.ready;
  let subscription = await reg.pushManager.getSubscription();

  // Re-subscribe cleanly if VAPID key rotated since the existing subscription was created
  if (subscription && subscription.options && subscription.options.applicationServerKey) {
    if (!bytesEqual(subscription.options.applicationServerKey, expectedKey)) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
  }

  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKey
    });
  }

  const res = await fetch(`${cleanUrl}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      subscription: subscription.toJSON(),
      prefs
    })
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Push registration failed (${res.status})`);
  }

  return { subscription, deviceCount: body.deviceCount || 1 };
}

export async function syncPushPreferences({ workerUrl, idToken, prefs }) {
  const cleanUrl = normalizeWorkerUrl(workerUrl);
  if (!cleanUrl || !idToken) return null;

  const existing = await getExistingSubscription();
  const res = await fetch(`${cleanUrl}/api/push/subscribe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      subscription: existing ? existing.toJSON() : undefined,
      prefs
    })
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Could not update push settings (${res.status})`);
  }
  return body;
}

export async function unsubscribeDevicePush({ workerUrl, idToken }) {
  const existing = await getExistingSubscription();
  const endpoint = existing ? existing.endpoint : '';

  if (existing) {
    try {
      await existing.unsubscribe();
    } catch {
      // Continue cleaning up server-side
    }
  }

  const cleanUrl = normalizeWorkerUrl(workerUrl);
  if (cleanUrl && idToken) {
    await fetch(`${cleanUrl}/api/push/subscribe`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({ endpoint })
    }).catch(() => {});
  }
}

export async function sendTestPush({ workerUrl, idToken }) {
  const cleanUrl = normalizeWorkerUrl(workerUrl);
  if (!cleanUrl) {
    throw new Error('Enter your Cloudflare Worker URL first.');
  }
  if (!idToken) {
    throw new Error('Sign in with Google first.');
  }

  const res = await fetch(`${cleanUrl}/api/push/test`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${idToken}`
    }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Test notification failed (${res.status})`);
  }
  return body;
}
