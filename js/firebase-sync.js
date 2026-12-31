/* ==========================================================================
   Timetable PWA — Optional Firebase Firestore Cloud Sync (Owner-Only)
   - Zero login wall: app works instantly offline via localStorage first.
   - When signed in with Google, syncs a single compact document users/{uid}
     to Firestore (asia-south1 Mumbai) with real-time updates & offline cache.
   - Lazy-loads Firebase Web SDK v11.1.0 from gstatic.com with deduplicated
     initialization, Settings pre-warm, and iOS Safari redirect fallback.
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
const SYNC_USER_KEY = 'timetable.cloudSyncUser.v1';
const REDIRECT_PENDING_KEY = 'timetable.authRedirectPending.v1';

const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

function friendlyAuthErrorMessage(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Sign-in cancelled · Saved on device';
    case 'auth/popup-blocked':
      return 'Popup blocked by browser. Allow popups or try again.';
    case 'auth/unauthorized-domain':
      return 'Domain not authorized in Firebase Auth.';
    case 'auth/network-request-failed':
      return 'Network error during sign-in. Check your connection and try again.';
    case 'auth/operation-not-allowed':
      return 'Google Sign-In is not enabled for this Firebase project.';
    case 'auth/web-storage-unsupported':
      return 'Browser storage is blocked. Enable cookies/storage to sign in.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with a different sign-in method.';
    case 'auth/too-many-requests':
      return 'Too many sign-in attempts. Wait a moment and try again.';
    default:
      return code ? `Sign-in failed (${code}). Try again.` : 'Could not sign in right now. Try again.';
  }
}

function friendlyFirestoreMessage(code) {
  switch (code) {
    case 'permission-denied':
      return 'Sync blocked by security rules. Try signing in again.';
    case 'unauthenticated':
      return 'Session expired. Sign in again to sync.';
    case 'unavailable':
    case 'deadline-exceeded':
      return 'Offline · Changes queued';
    case 'resource-exhausted':
      return 'Cloud quota reached · Saved on device';
    default:
      return 'Could not sync right now · Saved on device';
  }
}

function formatFirestoreError(_auth, error, operationType, path) {
  const code = error && typeof error.code === 'string' ? error.code : 'unknown';
  console.error('Firestore Error:', code, operationType, path);
  return {
    code,
    userMessage: friendlyFirestoreMessage(code),
    operationType,
    path
  };
}

function getSyncedPrefsSignature(prefs) {
  if (!prefs || typeof prefs !== 'object') return '';
  return JSON.stringify({
    theme: prefs.theme || 'auto',
    glassTint: prefs.glassTint || 'slate',
    warmTint: prefs.warmTint || 'washi',
    labBatch: prefs.labBatch || 'both',
    reminderEnabled: Boolean(prefs.reminderEnabled),
    customVenues: prefs.customVenues || {}
  });
}

export function createCloudSync({ attendanceStore, prefsStore, onStatusChange }) {
  let sdk = null;
  let initPromise = null;
  let app = null;
  let auth = null;
  let db = null;
  let currentUser = null;
  let unsubSnapshot = null;
  let pushTimer = null;
  let applyingRemote = false;
  let hasSyncedOnce = false;
  let signingIn = false;
  let lastSyncedPrefsSig = getSyncedPrefsSignature(prefsStore.getState());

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

  function readCachedUser() {
    try {
      const raw = window.localStorage.getItem(SYNC_USER_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.uid !== 'string' || !parsed.uid) {
        return null;
      }
      return {
        uid: parsed.uid.slice(0, 128),
        email: typeof parsed.email === 'string' ? parsed.email.slice(0, 200) : '',
        displayName:
          typeof parsed.displayName === 'string' && parsed.displayName
            ? parsed.displayName.slice(0, 120)
            : typeof parsed.email === 'string' && parsed.email
              ? parsed.email.slice(0, 200)
              : 'Account'
      };
    } catch {
      return null;
    }
  }

  function writeCachedUser(userProfile) {
    try {
      if (userProfile && userProfile.uid) {
        window.localStorage.setItem(
          SYNC_USER_KEY,
          JSON.stringify({
            uid: userProfile.uid,
            email: userProfile.email || '',
            displayName: userProfile.displayName || userProfile.email || 'Account'
          })
        );
      } else {
        window.localStorage.removeItem(SYNC_USER_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  const initialCachedUser = hasSyncHint() ? readCachedUser() : null;
  let lastStatus = initialCachedUser
    ? {
        state: navigator.onLine === false ? 'offline' : 'syncing',
        user: initialCachedUser,
        message:
          navigator.onLine === false
            ? 'Offline · Changes queued'
            : 'Restoring saved session…',
        lastSyncedAt: null
      }
    : {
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

  function hasRedirectPending() {
    try {
      return window.sessionStorage.getItem(REDIRECT_PENDING_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setRedirectPending(pending) {
    try {
      if (pending) window.sessionStorage.setItem(REDIRECT_PENDING_KEY, '1');
      else window.sessionStorage.removeItem(REDIRECT_PENDING_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  async function ensureInitialized() {
    if (sdk) return sdk;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(FIREBASE_APP_URL),
        import(FIREBASE_AUTH_URL),
        import(FIREBASE_FIRESTORE_URL)
      ]);

      app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
      auth = authMod.getAuth(app);
      authMod
        .getRedirectResult(auth)
        .then(() => {
          setRedirectPending(false);
        })
        .catch((err) => {
          setRedirectPending(false);
          console.error('Google Sign-In redirect error:', err);
          if (!currentUser) {
            emit({
              state: 'error',
              message: friendlyAuthErrorMessage(err)
            });
          }
        });

      try {
        db = fsMod.initializeFirestore(
          app,
          {
            localCache: fsMod.persistentLocalCache()
          },
          FIREBASE_CONFIG.firestoreDatabaseId
        );
      } catch {
        db = fsMod.getFirestore(app, FIREBASE_CONFIG.firestoreDatabaseId);
      }

      sdk = { appMod, authMod, fsMod };

      authMod.onAuthStateChanged(auth, (user) => {
        if (unsubSnapshot) {
          unsubSnapshot();
          unsubSnapshot = null;
        }
        hasSyncedOnce = false;
        currentUser = user || null;
        if (!user) {
          setSyncHint(false);
          writeCachedUser(null);
          emit({
            state: 'signed-out',
            user: null,
            message: 'Not signed in · Saved on device'
          });
          return;
        }

        const userProfile = {
          uid: user.uid,
          email: user.email || '',
          displayName: user.displayName || user.email || 'Account'
        };
        setSyncHint(true);
        writeCachedUser(userProfile);
        setRedirectPending(false);
        emit({
          state: 'syncing',
          user: userProfile,
          message: 'Connecting to Firestore…'
        });

        const docRef = fsMod.doc(db, 'users', user.uid);
        unsubSnapshot = fsMod.onSnapshot(
          docRef,
          (snap) => {
            if (!snap.exists()) {
              // Avoid overwriting an existing remote doc when local cache is still empty offline
              if (snap.metadata.fromCache) return;
              hasSyncedOnce = true;
              // First sign-in: push local data to create the user's cloud doc
              pushNow();
              return;
            }
            const data = snap.data();
            if (!data || typeof data !== 'object') return;
            // First connect merges offline local edits with remote; subsequent server snapshots
            // are authoritative so deletions on another device propagate without resurrecting.
            const authoritativeRemote =
              hasSyncedOnce && !snap.metadata.hasPendingWrites && !snap.metadata.fromCache;
            const localWonMerge = applyRemoteData(data, authoritativeRemote);
            hasSyncedOnce = true;

            if (localWonMerge && !snap.metadata.hasPendingWrites) {
              schedulePush();
            }

            const timeStr = new Date().toLocaleTimeString('en-US', {
              hour: 'numeric',
              minute: '2-digit'
            });
            emit({
              state: snap.metadata.hasPendingWrites || localWonMerge ? 'syncing' : 'synced',
              lastSyncedAt: timeStr,
              message:
                snap.metadata.hasPendingWrites || localWonMerge
                  ? 'Syncing changes…'
                  : `Synced · ${timeStr}`
            });
          },
          (err) => {
            const msg = err && err.message ? err.message : String(err);
            const code = err && typeof err.code === 'string' ? err.code : '';
            if (code === 'unavailable' || msg.toLowerCase().includes('offline')) {
              emit({
                state: 'offline',
                message: 'Offline · Changes queued'
              });
              return;
            }
            const info = formatFirestoreError(auth, err, OperationType.GET, `users/${user.uid}`);
            emit({
              state: 'error',
              message: info.userMessage
            });
          }
        );
      });

      return sdk;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });

    return initPromise;
  }

  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  function isPlainObj(val) {
    return Boolean(val && typeof val === 'object' && !Array.isArray(val));
  }

  function clonePlainObj(obj) {
    const out = {};
    if (!isPlainObj(obj)) return out;
    for (const key of Object.keys(obj)) {
      if (!FORBIDDEN_KEYS.has(key)) out[key] = obj[key];
    }
    return out;
  }

  function safeObjectMerge(localObj, remoteObj) {
    const out = clonePlainObj(localObj);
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

  function mergeNotesById(localNotes = {}, remoteNotes = {}) {
    const out = {};
    const localMap = isPlainObj(localNotes) ? localNotes : {};
    const remoteMap = isPlainObj(remoteNotes) ? remoteNotes : {};
    const allCodes = new Set([...Object.keys(localMap), ...Object.keys(remoteMap)]);
    for (const code of allCodes) {
      if (FORBIDDEN_KEYS.has(code)) continue;
      const seen = new Map();
      const localList = Array.isArray(localMap[code]) ? localMap[code] : [];
      const remoteList = Array.isArray(remoteMap[code]) ? remoteMap[code] : [];
      for (const item of localList) {
        if (item && typeof item === 'object' && typeof item.id === 'string') {
          seen.set(item.id, item);
        }
      }
      for (const item of remoteList) {
        if (item && typeof item === 'object' && typeof item.id === 'string') {
          seen.set(item.id, item);
        }
      }
      const merged = [...seen.values()].slice(0, 20);
      if (merged.length > 0) out[code] = merged;
    }
    return out;
  }

  function stableJson(obj) {
    if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) return `[${obj.map(stableJson).join(',')}]`;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(',')}}`;
  }

  function applyRemoteData(data, authoritativeRemote = false) {
    applyingRemote = true;
    let localWonMerge = false;
    try {
      const localAtt = attendanceStore.getState();
      const remotePrefs = isPlainObj(data.prefs) ? data.prefs : null;
      const remoteVenues = remotePrefs && isPlainObj(remotePrefs.customVenues) ? remotePrefs.customVenues : {};
      const localVenues = prefsStore.getState().customVenues || {};

      const remoteCanonical = {
        version: 1,
        targetPct: data.targetPct === 80 ? 80 : 75,
        records: clonePlainObj(data.records),
        baselines: clonePlainObj(data.baselines),
        marks: clonePlainObj(data.marks),
        notes: clonePlainObj(data.notes)
      };

      const nextPayload = authoritativeRemote
        ? remoteCanonical
        : {
            version: 1,
            targetPct: data.targetPct === 80 ? 80 : 75,
            records: mergeRecordsByTimestamp(localAtt.records || {}, data.records || {}),
            baselines: mergeRecordsByTimestamp(localAtt.baselines || {}, data.baselines || {}),
            marks: mergeRecordsByTimestamp(localAtt.marks || {}, data.marks || {}),
            notes: mergeNotesById(localAtt.notes || {}, data.notes || {})
          };

      if (typeof attendanceStore.importPayload === 'function') {
        attendanceStore.importPayload(nextPayload);
      } else {
        attendanceStore.importJson(JSON.stringify(nextPayload));
      }

      const mergedVenues = authoritativeRemote
        ? clonePlainObj(remoteVenues)
        : safeObjectMerge(localVenues, remoteVenues);

      if (!authoritativeRemote) {
        if (
          stableJson(nextPayload) !== stableJson(remoteCanonical) ||
          stableJson(mergedVenues) !== stableJson(clonePlainObj(remoteVenues))
        ) {
          localWonMerge = true;
        }
      }

      if (remotePrefs) {
        const patch = {
          customVenues: mergedVenues
        };
        if (remotePrefs.theme) patch.theme = remotePrefs.theme;
        if (remotePrefs.glassTint) patch.glassTint = remotePrefs.glassTint;
        if (remotePrefs.warmTint) patch.warmTint = remotePrefs.warmTint;
        if (remotePrefs.labBatch) patch.labBatch = remotePrefs.labBatch;
        if (typeof remotePrefs.reminderEnabled === 'boolean') {
          patch.reminderEnabled = remotePrefs.reminderEnabled;
        }
        prefsStore.batchUpdate(patch);
        lastSyncedPrefsSig = getSyncedPrefsSignature(prefsStore.getState());
      }
    } catch {
      // Ignore malformed remote doc safely
    } finally {
      applyingRemote = false;
    }
    return localWonMerge;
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
        theme: ['auto', 'light', 'dark', 'glass', 'warm'].includes(prefs.theme) ? prefs.theme : 'auto',
        glassTint: prefs.glassTint || 'slate',
        warmTint: prefs.warmTint || 'washi',
        labBatch: prefs.labBatch || 'both',
        reminderEnabled: Boolean(prefs.reminderEnabled),
        customVenues: prefs.customVenues || {}
      },
      updatedAt: sdk && sdk.fsMod ? sdk.fsMod.serverTimestamp() : new Date().toISOString()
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
      const code = err && typeof err.code === 'string' ? err.code : '';
      if (code === 'unavailable' || msg.toLowerCase().includes('offline')) {
        emit({ state: 'offline', message: 'Offline · Changes queued' });
        return;
      }
      const info = formatFirestoreError(auth, err, OperationType.WRITE, path);
      emit({ state: 'error', message: info.userMessage });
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
  prefsStore.subscribe((nextPrefs) => {
    const nextSig = getSyncedPrefsSignature(nextPrefs);
    if (nextSig === lastSyncedPrefsSig) return; // Ignore local-only previewMinutes drags
    lastSyncedPrefsSig = nextSig;
    schedulePush();
  });

  // Auto-reconnect saved session & flush offline edits when internet returns
  window.addEventListener('online', () => {
    if (currentUser && sdk) {
      pushNow();
      return;
    }
    if (hasSyncHint() || hasRedirectPending()) {
      ensureInitialized().catch(() => {});
    }
  });

  return {
    getStatus() {
      return lastStatus;
    },

    /**
     * Pre-loads Firebase SDK modules in the background (e.g., when opening Settings)
     * so tapping Sign In preserves Safari's transient user activation for popups.
     */
    prewarm() {
      if (sdk || initPromise || navigator.onLine === false) return;
      ensureInitialized().catch(() => {});
    },

    /**
     * Silently reconnects on startup if the user previously signed in or is returning from redirect.
     */
    async bootstrapIfSignedIn() {
      const pendingRedirect = hasRedirectPending();
      if (!hasSyncHint() && !pendingRedirect) return;
      const cachedUser = readCachedUser();
      try {
        emit({
          state: cachedUser ? 'syncing' : 'loading',
          user: cachedUser || lastStatus.user,
          message: pendingRedirect
            ? 'Completing Google Sign-In…'
            : cachedUser
              ? 'Restoring saved session…'
              : 'Connecting cloud sync…'
        });
        await ensureInitialized();
      } catch {
        setRedirectPending(false);
        emit({
          state: 'offline',
          user: cachedUser || lastStatus.user,
          message: cachedUser ? 'Offline · Changes queued' : 'Offline · Using device copy'
        });
      }
    },

    async signInWithGoogle() {
      if (signingIn) return;
      if (navigator.onLine === false) {
        emit({ state: 'error', message: "You're offline. Connect to the internet to sign in." });
        return;
      }
      signingIn = true;
      try {
        // Firebase Auth pre-authorizes localhost, not 127.0.0.1
        if (window.location.hostname === '127.0.0.1') {
          const next = new URL(window.location.href);
          next.hostname = 'localhost';
          window.location.replace(next.toString());
          return;
        }
        emit({ state: 'loading', message: 'Opening Google Sign-In…' });
        const { authMod } = sdk || (await ensureInitialized());
        const provider = new authMod.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        try {
          await authMod.signInWithPopup(auth, provider);
        } catch (popupErr) {
          const pCode = popupErr && popupErr.code ? popupErr.code : '';
          if (
            pCode === 'auth/popup-blocked' ||
            pCode === 'auth/operation-not-supported-in-this-environment'
          ) {
            setRedirectPending(true);
            emit({ state: 'loading', message: 'Redirecting to Google Sign-In…' });
            await authMod.signInWithRedirect(auth, provider);
            return;
          }
          throw popupErr;
        }
      } catch (err) {
        setRedirectPending(false);
        const code = err && err.code ? err.code : '';
        console.error('Google Sign-In error:', code || 'unknown', err);
        if (currentUser) return;
        if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
          emit({ state: 'signed-out', message: 'Sign-in cancelled · Saved on device' });
        } else {
          emit({ state: 'error', message: friendlyAuthErrorMessage(err) });
        }
      } finally {
        signingIn = false;
      }
    },

    async signOut() {
      try {
        if (pushTimer) {
          window.clearTimeout(pushTimer);
          pushTimer = null;
        }
        setSyncHint(false);
        writeCachedUser(null);
        setRedirectPending(false);
        if (!sdk || !auth) {
          currentUser = null;
          emit({
            state: 'signed-out',
            user: null,
            message: 'Not signed in · Saved on device'
          });
          return;
        }
        await sdk.authMod.signOut(auth);
      } catch {
        // Ignore sign-out error cleanly
      }
    },

    async syncNow() {
      if (!currentUser) return;
      await pushNow();
    },

    async getIdToken(forceRefresh = false) {
      if (!currentUser) return null;
      try {
        return await currentUser.getIdToken(forceRefresh);
      } catch {
        return null;
      }
    }
  };
}
