/* ==========================================================================
   Timetable PWA — Optional Firebase Firestore Cloud Sync (Owner-Only)
   - Zero login wall: app works instantly offline via localStorage first.
   - When signed in with Google, syncs a single compact document users/{uid}
     to Firestore (asia-south1 Mumbai) with real-time updates & offline cache.
   - Lazy-loads Firebase Web SDK v11.1.0 from gstatic.com so initial load
     stays fast and 100% offline-resilient.
   ========================================================================== */

const FIREBASE_SDK_VERSION = '11.1.0';
const FIREBASE_APP_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-app.js`;
const FIREBASE_AUTH_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-auth.js`;
const FIREBASE_FIRESTORE_URL = `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/firebase-firestore.js`;

// Public Firebase Web App config (not a server secret).
// Protected via GCP API Key HTTP referrer + API restrictions (Auth & Firestore only)
// and owner-only Firestore Security Rules.
const FIREBASE_CONFIG = Object.freeze({
  apiKey: 'AIzaSyBPfsyAIVJOKnDeAuqm4wawsod0fJ2R8fg',
  authDomain: 'timetable-ece69.firebaseapp.com',
  projectId: 'timetable-ece69',
  messagingSenderId: '810100344918',
  appId: '1:810100344918:web:1f2b3b35e78039824d13f7',
  firestoreDatabaseId: '(default)'
});

const SYNC_HINT_KEY = 'timetable.cloudSyncEnabled.v1';

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

function formatFirestoreError(_auth, error, operationType, path) {
  const errInfo = {
    code: error && typeof error.code === 'string' ? error.code : 'unknown',
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path
  };
  console.error('Firestore Error:', errInfo.code, errInfo.operationType);
  return errInfo;
}

export function createCloudSync({ attendanceStore, prefsStore, onStatusChange }) {
  let sdk = null;
  let app = null;
  let auth = null;
  let db = null;
  let currentUser = null;
  let unsubSnapshot = null;
  let pushTimer = null;
  let applyingRemote = false;
  let lastStatus = {
    state: 'signed-out', // 'signed-out' | 'loading' | 'syncing' | 'synced' | 'offline' | 'error'
    user: null,
    message: 'Not signed in · Saved on device',
    lastSyncedAt: null
  };

  function emit(patch) {
    lastStatus = { ...lastStatus, ...patch };
    if (typeof onStatusChange === 'function') {
      onStatusChange(lastStatus);
    }
  }

  function hasSyncHint() {
    try {
      return window.localStorage.getItem(SYNC_HINT_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setSyncHint(enabled) {
    try {
      if (enabled) window.localStorage.setItem(SYNC_HINT_KEY, '1');
      else window.localStorage.removeItem(SYNC_HINT_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  async function ensureInitialized() {
    if (sdk) return sdk;
    const [appMod, authMod, fsMod] = await Promise.all([
      import(FIREBASE_APP_URL),
      import(FIREBASE_AUTH_URL),
      import(FIREBASE_FIRESTORE_URL)
    ]);

    app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
    auth = authMod.getAuth(app);
    try {
      db = fsMod.initializeFirestore(app, {
        localCache: fsMod.persistentLocalCache()
      }, FIREBASE_CONFIG.firestoreDatabaseId);
    } catch {
      db = fsMod.getFirestore(app, FIREBASE_CONFIG.firestoreDatabaseId);
    }

    sdk = { appMod, authMod, fsMod };

    authMod.onAuthStateChanged(auth, (user) => {
      if (unsubSnapshot) {
        unsubSnapshot();
        unsubSnapshot = null;
      }
      currentUser = user || null;
      if (!user) {
        setSyncHint(false);
        emit({
          state: 'signed-out',
          user: null,
          message: 'Not signed in · Saved on device'
        });
        return;
      }

      setSyncHint(true);
      emit({
        state: 'syncing',
        user: {
          uid: user.uid,
          email: user.email || '',
          displayName: user.displayName || user.email || 'Account'
        },
        message: 'Connecting to Firestore…'
      });

      const docRef = fsMod.doc(db, 'users', user.uid);
      unsubSnapshot = fsMod.onSnapshot(
        docRef,
        (snap) => {
          if (!snap.exists()) {
            // First sign-in: push local data to create the user's cloud doc
            pushNow();
            return;
          }
          const data = snap.data();
          if (!data || typeof data !== 'object') return;
          applyRemoteData(data);
          const timeStr = new Date().toLocaleTimeString('en-US', {
            hour: 'numeric',
            minute: '2-digit'
          });
          emit({
            state: snap.metadata.hasPendingWrites ? 'syncing' : 'synced',
            lastSyncedAt: timeStr,
            message: snap.metadata.hasPendingWrites
              ? 'Syncing changes…'
              : `Synced · ${timeStr}`
          });
        },
        (err) => {
          const msg = err && err.message ? err.message : String(err);
          if (msg.toLowerCase().includes('offline')) {
            emit({
              state: 'offline',
              message: 'Offline · Changes queued'
            });
            return;
          }
          const info = formatFirestoreError(auth, err, OperationType.GET, `users/${user.uid}`);
          emit({
            state: 'error',
            message: info.error.slice(0, 80)
          });
        }
      );
    });

    return sdk;
  }

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function isPlainObj(val) {
    return Boolean(val && typeof val === 'object' && !Array.isArray(val));
  }

  function safeObjectMerge(localObj, remoteObj) {
    const out = {};
    if (isPlainObj(localObj)) {
      for (const key of Object.keys(localObj)) {
        if (!FORBIDDEN_KEYS.has(key)) out[key] = localObj[key];
      }
    }
    if (isPlainObj(remoteObj)) {
      for (const key of Object.keys(remoteObj)) {
        if (!FORBIDDEN_KEYS.has(key)) out[key] = remoteObj[key];
      }
    }
    return out;
  }

  function mergeRecordsByTimestamp(localRecs = {}, remoteRecs = {}) {
    const merged = {};
    const localMap = isPlainObj(localRecs) ? localRecs : {};
    const remoteMap = isPlainObj(remoteRecs) ? remoteRecs : {};
    const allKeys = new Set([...Object.keys(localMap), ...Object.keys(remoteMap)]);
    for (const key of allKeys) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const l = isPlainObj(localMap[key]) ? localMap[key] : null;
      const r = isPlainObj(remoteMap[key]) ? remoteMap[key] : null;
      if (l && !r) {
        merged[key] = l;
      } else if (!l && r) {
        merged[key] = r;
      } else if (l && r) {
        const lt = typeof l.updatedAt === 'number' && Number.isFinite(l.updatedAt) ? l.updatedAt : 0;
        const rt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0;
        merged[key] = rt >= lt ? r : l;
      }
    }
    return merged;
  }

  function applyRemoteData(data) {
    applyingRemote = true;
    try {
      const localAtt = attendanceStore.getState();
      const mergedRecords = mergeRecordsByTimestamp(localAtt.records || {}, data.records || {});
      const remotePrefs = isPlainObj(data.prefs) ? data.prefs : null;
      const remoteVenues = remotePrefs && isPlainObj(remotePrefs.customVenues) ? remotePrefs.customVenues : {};
      const localVenues = prefsStore.getState().customVenues || {};
      const mergedVenues = safeObjectMerge(localVenues, remoteVenues);

      const nextPayload = {
        version: 1,
        targetPct: data.targetPct === 80 ? 80 : 75,
        records: mergedRecords,
        baselines: safeObjectMerge(localAtt.baselines, data.baselines),
        marks: safeObjectMerge(localAtt.marks, data.marks),
        notes: safeObjectMerge(localAtt.notes, data.notes)
      };
      attendanceStore.importJson(JSON.stringify(nextPayload));

      if (remotePrefs) {
        const patch = { customVenues: mergedVenues };
        if (remotePrefs.theme) patch.theme = remotePrefs.theme;
        if (remotePrefs.glassTint) patch.glassTint = remotePrefs.glassTint;
        if (remotePrefs.labBatch) patch.labBatch = remotePrefs.labBatch;
        if (typeof remotePrefs.reminderEnabled === 'boolean') {
          patch.reminderEnabled = remotePrefs.reminderEnabled;
        }
        prefsStore.batchUpdate(patch);
      }
    } catch {
      // Ignore malformed remote doc safely
    } finally {
      applyingRemote = false;
    }
  }

  function buildPayload() {
    const att = attendanceStore.getState();
    const prefs = prefsStore.getState();
    return {
      uid: currentUser.uid,
      version: 1,
      targetPct: att.targetPct === 80 ? 80 : 75,
      records: att.records || {},
      baselines: att.baselines || {},
      marks: att.marks || {},
      notes: att.notes || {},
      prefs: {
        theme: prefs.theme || 'auto',
        glassTint: prefs.glassTint || 'slate',
        labBatch: prefs.labBatch || 'both',
        reminderEnabled: Boolean(prefs.reminderEnabled),
        customVenues: prefs.customVenues || {}
      },
      updatedAt: new Date().toISOString()
    };
  }

  async function pushNow() {
    if (!currentUser || !sdk || !db) return;
    const { fsMod } = sdk;
    const path = `users/${currentUser.uid}`;
    try {
      emit({ state: 'syncing', message: 'Syncing to cloud…' });
      const payload = buildPayload();
      await fsMod.setDoc(fsMod.doc(db, 'users', currentUser.uid), payload);
      const timeStr = new Date().toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit'
      });
      emit({
        state: 'synced',
        lastSyncedAt: timeStr,
        message: `Synced · ${timeStr}`
      });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      if (msg.toLowerCase().includes('offline')) {
        emit({ state: 'offline', message: 'Offline · Changes queued' });
        return;
      }
      const info = formatFirestoreError(auth, err, OperationType.WRITE, path);
      emit({ state: 'error', message: info.error.slice(0, 80) });
    }
  }

  function schedulePush() {
    if (applyingRemote || !currentUser || !sdk) return;
    if (pushTimer) window.clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => {
      pushTimer = null;
      pushNow();
    }, 450);
  }

  // Subscribe to local changes so taps sync silently in the background
  attendanceStore.subscribe(() => schedulePush());
  prefsStore.subscribe(() => schedulePush());

  return {
    getStatus() {
      return lastStatus;
    },

    /**
     * Silently reconnects on startup only if the user previously signed in.
     */
    async bootstrapIfSignedIn() {
      if (!hasSyncHint()) return;
      try {
        emit({ state: 'loading', message: 'Connecting cloud sync…' });
        await ensureInitialized();
      } catch {
        emit({
          state: 'offline',
          message: 'Offline · Using device copy'
        });
      }
    },

    async signInWithGoogle() {
      try {
        // Firebase Auth pre-authorizes localhost, not 127.0.0.1
        if (window.location.hostname === '127.0.0.1') {
          const next = new URL(window.location.href);
          next.hostname = 'localhost';
          window.location.replace(next.toString());
          return;
        }
        emit({ state: 'loading', message: 'Opening Google Sign-In…' });
        const { authMod } = await ensureInitialized();
        const provider = new authMod.GoogleAuthProvider();
        await authMod.signInWithPopup(auth, provider);
      } catch (err) {
        const code = err && err.code ? err.code : '';
        if (code === 'auth/popup-blocked') {
          emit({ state: 'error', message: 'Popup blocked. Allow popups in Safari & try again.' });
        } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          emit({ state: 'signed-out', message: 'Sign-in cancelled · Saved on device' });
        } else if (code === 'auth/unauthorized-domain') {
          emit({ state: 'error', message: 'Domain not authorized in Firebase Auth.' });
        } else {
          emit({ state: 'error', message: 'Could not sign in right now. Try again.' });
        }
      }
    },

    async signOut() {
      try {
        if (!sdk || !auth) return;
        if (pushTimer) {
          window.clearTimeout(pushTimer);
          pushTimer = null;
        }
        await sdk.authMod.signOut(auth);
      } catch {
        // Ignore sign-out error cleanly
      }
    },

    async syncNow() {
      if (!currentUser) return;
      await pushNow();
    }
  };
}
