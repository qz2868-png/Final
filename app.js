(() => {
  'use strict';

  const FEELINGS = ['Calm', 'Hopeful', 'Nostalgic', 'Grateful', 'Wonder', 'Reflective', 'Heavy'];
  const PROMPTS = [
    { title: 'Tonight by the window', prompt: 'What quiet detail brought you comfort today?' },
    { title: 'For a stranger at sea', prompt: 'If someone across the ocean read this tonight, what would you tell them?' },
    { title: 'What I am letting go', prompt: 'Write down a weight you do not want to carry into tomorrow...' },
    { title: 'Small joys', prompt: 'Lately, what small ritual has made your day feel softer?' },
  ];

  const state = {
    users: [],
    currentUser: null,
    activeScreen: 'bottle', // 'bottle' | 'compose' | 'home' | 'found' | 'reply'
    compose: {
      visibility: 'ocean',
      feeling: 'Calm',
      city: 'New York',
      entryDate: new Date().toISOString().slice(0, 10),
      imageData: null,
      promptIdx: 0,
    },
    home: {
      year: 2026,
      month: 10, // 0-indexed: 10 = November 2026 (matches Figma Screen 3, with Dec 2026 a tap away)
      selectedDate: null,
      subtab: 'mine', // 'mine' | 'saved'
      bottles: [],
      saved: [],
      allDates: new Set(),
    },
    drift: {
      queue: [],
      currentIndex: 0,
    },
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const appShell = $('app-shell');

  const screens = {
    bottle: $('screen-bottle'),
    compose: $('screen-compose'),
    home: $('screen-home'),
    found: $('screen-found'),
    reply: $('screen-reply'),
  };

  const navItems = {
    home: $('nav-home'),
    ocean: $('nav-ocean'),
    explore: $('nav-explore'),
  };

  // --- Firebase Config & Backend Routing (Firebase Firestore -> Local Server -> localStorage) ---
  const FIREBASE_CONFIG = {
    apiKey: 'AIzaSyB2MOd0_Movc7MB1mnDkryKnQf2tZAqtYM',
    authDomain: 'star-in-your-bottle.firebaseapp.com',
    projectId: 'star-in-your-bottle',
    storageBucket: 'star-in-your-bottle.firebasestorage.app',
    messagingSenderId: '501052662778',
    appId: '1:501052662778:web:88d0b85f78106728fb7a43',
    measurementId: 'G-CKESVBE4QM',
  };

  let firestoreDb = null;
  let useFirebase = false;
  const LOCAL_DB_KEY = 'star_bottle_db_v1';
  let useLocalStore =
    window.location.protocol === 'file:' ||
    window.location.hostname.endsWith('github.io');

  async function initFirebase() {
    if (!window.firebase || !window.firebase.firestore) return false;
    try {
      if (!window.firebase.apps.length) {
        window.firebase.initializeApp(FIREBASE_CONFIG);
      }
      if (window.firebase.auth) {
        const auth = window.firebase.auth();
        if (!auth.currentUser) {
          try {
            await auth.signInAnonymously();
          } catch (_) {
            // Anonymous auth may be disabled; Email/Google sign-in remains available
          }
        }
      }
      const db = window.firebase.firestore();
      const snap = await db.collection('users').limit(1).get();
      if (snap.empty) {
        const seeded = seedLocalStore();
        const batch = db.batch();
        seeded.users.forEach((u) => batch.set(db.collection('users').doc(u.id), u));
        seeded.bottles.forEach((b) => batch.set(db.collection('bottles').doc(b.id), b));
        seeded.replies.forEach((r) => batch.set(db.collection('replies').doc(r.id), r));
        await batch.commit();
      }
      firestoreDb = db;
      useFirebase = true;
      return true;
    } catch (err) {
      console.warn('Firestore unavailable, falling back:', err?.message || err);
      return false;
    }
  }

  function syncAuthUI(fbUser) {
    const section = $('firebase-auth-section');
    if (!window.firebase || !window.firebase.auth || !useFirebase) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    const isSignedInAccount = fbUser && !fbUser.isAnonymous;
    $('auth-status-text').textContent = isSignedInAccount
      ? `Signed in: ${fbUser.displayName || fbUser.email}`
      : 'Guest session (sign in to sync)';
    $('auth-signout-btn').classList.toggle('hidden', !isSignedInAccount);
    $('auth-form-fields').classList.toggle('hidden', Boolean(isSignedInAccount));
  }

  async function ensureAuthTraveler(fbUser) {
    if (!fbUser || fbUser.isAnonymous || !firestoreDb) return;
    const ref = firestoreDb.collection('users').doc(fbUser.uid);
    const doc = await ref.get();
    if (!doc.exists) {
      const name =
        fbUser.displayName ||
        (fbUser.email ? fbUser.email.split('@')[0] : 'Traveler');
      const userObj = {
        id: fbUser.uid,
        name: name.slice(0, 40),
        city: 'By the sea',
        created_at: new Date().toISOString(),
      };
      await ref.set(userObj);
    }
    await loadUsers();
    const matched = state.users.find((u) => u.id === fbUser.uid);
    if (matched) await switchTraveler(matched);
  }

  async function firebaseApi(url, options = {}) {
    const db = firestoreDb;
    const method = (options.method || 'GET').toUpperCase();
    const parsed = new URL(url, 'http://local');
    const path = parsed.pathname;
    const params = parsed.searchParams;
    const userId = params.get('user_id') || 'mira';
    const body = options.body ? JSON.parse(options.body) : {};

    async function enrichBottle(b) {
      const [repSnap, bmDoc] = await Promise.all([
        db.collection('replies').where('bottle_id', '==', b.id).get(),
        db.collection('bookmarks').doc(`${userId}__${b.id}`).get(),
      ]);
      const replies = repSnap.docs.map((d) => d.data());
      const isAuthor = b.author_id === userId;
      return {
        ...b,
        reply_count: replies.length,
        unread_count: isAuthor ? replies.filter((r) => !r.is_read).length : 0,
        is_bookmarked: bmDoc.exists,
        has_replied: replies.some((r) => r.sender_id === userId),
        is_author: isAuthor,
      };
    }

    if (path === '/api/users' && method === 'GET') {
      const snap = await db.collection('users').get();
      const users = snap.docs
        .map((d) => d.data())
        .sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
      return { users };
    }

    if (path === '/api/users' && method === 'POST') {
      const name = String(body.name || '').trim().slice(0, 40);
      const city = String(body.city || 'By the sea').trim().slice(0, 40) || 'By the sea';
      if (!name) throw new Error('Name is required');
      const user = {
        id: `u-${Math.random().toString(36).slice(2, 10)}`,
        name,
        city,
        created_at: new Date().toISOString(),
      };
      await db.collection('users').doc(user.id).set(user);
      return { user };
    }

    if (path === '/api/bottles/mine' && method === 'GET') {
      const month = (params.get('month') || '').trim();
      const [ownSnap, bmSnap] = await Promise.all([
        db.collection('bottles').where('author_id', '==', userId).get(),
        db.collection('bookmarks').where('user_id', '==', userId).get(),
      ]);
      const allOwn = ownSnap.docs.map((d) => d.data());
      const filteredOwn = allOwn
        .filter((b) => !month || (b.entry_date || '').startsWith(month))
        .sort((a, b) => (b.entry_date + b.created_at).localeCompare(a.entry_date + a.created_at));

      const savedIds = bmSnap.docs.map((d) => d.data().bottle_id);
      const savedDocs = await Promise.all(
        savedIds.map((id) => db.collection('bottles').doc(id).get())
      );
      const savedRaw = savedDocs
        .filter((d) => d.exists)
        .map((d) => d.data())
        .filter((b) => b.author_id !== userId && !b.is_flagged);

      const [bottles, saved] = await Promise.all([
        Promise.all(filteredOwn.map(enrichBottle)),
        Promise.all(savedRaw.map(enrichBottle)),
      ]);
      const allDates = [...new Set(allOwn.map((b) => b.entry_date))].sort();
      return { bottles, saved, all_dates: allDates };
    }

    if (path === '/api/bottles/drift' && method === 'GET') {
      const excludeId = params.get('exclude_id') || '';
      const [oceanSnap, tossedSnap] = await Promise.all([
        db.collection('bottles').where('visibility', '==', 'ocean').get(),
        db.collection('tossed_back').where('user_id', '==', userId).get(),
      ]);
      const tossedIds = new Set(tossedSnap.docs.map((d) => d.data().bottle_id));
      const allOcean = oceanSnap.docs
        .map((d) => d.data())
        .filter((b) => b.author_id !== userId && !b.is_flagged && b.id !== excludeId);

      let rows = allOcean.filter((b) => !tossedIds.has(b.id));
      if (!rows.length && tossedSnap.docs.length) {
        const batch = db.batch();
        tossedSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        rows = allOcean;
      }
      rows.sort((a, b) =>
        a.id === 'b-fern-porto' ? -1 : b.id === 'b-fern-porto' ? 1 : (b.created_at || '').localeCompare(a.created_at || '')
      );
      return { bottles: await Promise.all(rows.map(enrichBottle)) };
    }

    if (path === '/api/bottles' && method === 'POST') {
      const uid = String(body.user_id || 'mira');
      const userDoc = await db.collection('users').doc(uid).get();
      if (!userDoc.exists) throw new Error('User not found');
      const user = userDoc.data();
      const message = String(body.message || '').trim();
      if (!message || message.length > 2000) throw new Error('Message must be 1–2,000 characters');
      const visibility = body.visibility === 'private' ? 'private' : 'ocean';
      const bottle = {
        id: `b-${Math.random().toString(36).slice(2, 12)}`,
        author_id: user.id,
        author_name: user.name,
        origin_city: String(body.origin_city || '').trim() || user.city,
        destination_city: null,
        title: String(body.title || '').trim().slice(0, 120) || 'Untitled Star',
        message,
        feeling: String(body.feeling || 'Calm').trim() || 'Calm',
        visibility,
        image_data: body.image_data && body.image_data.length < 750000 ? body.image_data : null,
        ink_style: 'handwritten',
        entry_date: String(body.entry_date || '').trim() || new Date().toISOString().slice(0, 10),
        days_at_sea: visibility === 'ocean' ? 1 : 0,
        is_flagged: 0,
        created_at: new Date().toISOString(),
      };
      await db.collection('bottles').doc(bottle.id).set(bottle);
      return { bottle: await enrichBottle(bottle) };
    }

    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'api' && parts[1] === 'bottles' && parts[2]) {
      const bottleId = parts[2];
      const action = parts[3];
      const bottleRef = db.collection('bottles').doc(bottleId);
      const bottleDoc = await bottleRef.get();
      if (!bottleDoc.exists) throw new Error('Bottle not found');
      const bottle = bottleDoc.data();

      if (!action && method === 'GET') {
        if (bottle.visibility === 'private' && bottle.author_id !== userId) {
          throw new Error('This bottle is private');
        }
        const [enriched, repSnap] = await Promise.all([
          enrichBottle(bottle),
          db.collection('replies').where('bottle_id', '==', bottleId).get(),
        ]);
        enriched.replies = repSnap.docs
          .map((d) => d.data())
          .filter((r) => bottle.author_id === userId || r.sender_id === userId)
          .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
        return { bottle: enriched };
      }

      if (!action && method === 'DELETE') {
        if (bottle.author_id !== userId) throw new Error('Only author can delete');
        const repSnap = await db.collection('replies').where('bottle_id', '==', bottleId).get();
        const batch = db.batch();
        batch.delete(bottleRef);
        repSnap.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
        return { deleted: true };
      }

      if (method === 'POST') {
        const uid = String(body.user_id || 'mira');
        if (action === 'reply') {
          if (bottle.visibility !== 'ocean') throw new Error('Cannot reply to a private bottle');
          const senderDoc = await db.collection('users').doc(uid).get();
          const msg = String(body.message || '').trim();
          if (!senderDoc.exists || !msg) throw new Error('Reply cannot be empty');
          const sender = senderDoc.data();
          const reply = {
            id: `r-${Math.random().toString(36).slice(2, 12)}`,
            bottle_id: bottleId,
            sender_id: sender.id,
            sender_name: sender.name,
            sender_city: sender.city,
            message: msg,
            is_read: 0,
            created_at: new Date().toISOString(),
          };
          await db.collection('replies').doc(reply.id).set(reply);
          if (!bottle.destination_city && sender.city) {
            await bottleRef.update({ destination_city: sender.city });
          }
          return { reply };
        }
        if (action === 'bookmark') {
          const bmRef = db.collection('bookmarks').doc(`${uid}__${bottleId}`);
          const bmDoc = await bmRef.get();
          if (bmDoc.exists) {
            await bmRef.delete();
            return { bookmarked: false };
          }
          await bmRef.set({ user_id: uid, bottle_id: bottleId, created_at: new Date().toISOString() });
          return { bookmarked: true };
        }
        if (action === 'toss') {
          await db.collection('tossed_back').doc(`${uid}__${bottleId}`).set({
            user_id: uid,
            bottle_id: bottleId,
            created_at: new Date().toISOString(),
          });
          return { tossed: true };
        }
        if (action === 'flag') {
          await bottleRef.update({ is_flagged: 1 });
          return { flagged: true };
        }
        if (action === 'read') {
          if (bottle.author_id === uid) {
            const repSnap = await db.collection('replies').where('bottle_id', '==', bottleId).get();
            const batch = db.batch();
            repSnap.docs.forEach((d) => batch.update(d.ref, { is_read: 1 }));
            await batch.commit();
          }
          return { read: true };
        }
      }
    }
    throw new Error('Unknown endpoint');
  }

  function seedLocalStore() {
    const now = new Date().toISOString();
    return {
      users: [
        { id: 'mira', name: 'Mira', city: 'New York', created_at: now },
        { id: 'fern', name: 'Fern', city: 'Porto', created_at: now },
        { id: 'sora', name: 'Sora', city: 'Kyoto', created_at: now },
        { id: 'elias', name: 'Elias', city: 'Reykjavik', created_at: now },
        { id: 'clara', name: 'Clara', city: 'Toronto', created_at: now },
      ],
      bottles: [
        {
          id: 'b-mira-nov24', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: 'Toronto',
          title: 'Sunday Afternoon',
          message: 'Sat by the window with warm tea while rain traced lines down the glass. For the first time in weeks, my shoulders dropped and the noise quieted down.',
          feeling: 'Calm', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-24', days_at_sea: 8, is_flagged: 0, created_at: '2026-11-24T16:20:00Z',
        },
        {
          id: 'b-mira-nov19', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: null,
          title: 'Midnight Train',
          message: 'Everyone on the carriage looked tired, yet someone gave up their seat with a gentle smile. Small kindnesses keep me anchored.',
          feeling: 'Grateful', visibility: 'private', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-19', days_at_sea: 0, is_flagged: 0, created_at: '2026-11-19T23:10:00Z',
        },
        {
          id: 'b-mira-nov12', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: 'Lisbon',
          title: 'Unfinished Letter',
          message: 'I keep thinking about the version of me from five years ago—how scared she was, and how proud she would be to see us still trying.',
          feeling: 'Nostalgic', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-12', days_at_sea: 14, is_flagged: 0, created_at: '2026-11-12T20:45:00Z',
        },
        {
          id: 'b-mira-nov06', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: null,
          title: 'First Frost',
          message: 'The air smelled like cedar and cold stone this morning. Trying to let this season move slowly instead of rushing through it.',
          feeling: 'Hopeful', visibility: 'private', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-06', days_at_sea: 0, is_flagged: 0, created_at: '2026-11-06T08:15:00Z',
        },
        {
          id: 'b-mira-nov05', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: null,
          title: 'Quiet Hours',
          message: 'Turned off all notifications after dinner and read twenty pages by candlelight. Felt like reclaiming a piece of the sky.',
          feeling: 'Calm', visibility: 'private', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-05', days_at_sea: 0, is_flagged: 0, created_at: '2026-11-05T21:30:00Z',
        },
        {
          id: 'b-mira-nov02', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: null,
          title: 'Paper Lanterns',
          message: 'Wrote down three worries and folded them away. Not everything needs an immediate answer.',
          feeling: 'Wonder', visibility: 'private', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-02', days_at_sea: 0, is_flagged: 0, created_at: '2026-11-02T19:00:00Z',
        },
        {
          id: 'b-mira-nov01', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: null,
          title: 'November Dawn',
          message: 'A soft gold ribbon along the horizon. Hoping this month feels gentler than the last.',
          feeling: 'Hopeful', visibility: 'private', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-01', days_at_sea: 0, is_flagged: 0, created_at: '2026-11-01T07:40:00Z',
        },
        {
          id: 'b-mira-dec01', author_id: 'mira', author_name: 'Mira', origin_city: 'New York', destination_city: 'Kyoto',
          title: 'December Lantern',
          message: 'First evening of December. Sending out a quiet wish that whoever finds this bottle finds a moment of peace tonight.',
          feeling: 'Hopeful', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-12-01', days_at_sea: 1, is_flagged: 0, created_at: '2026-12-01T21:00:00Z',
        },
        {
          id: 'b-fern-porto', author_id: 'fern', author_name: 'Fern', origin_city: 'Porto', destination_city: null,
          title: 'For the days in between.',
          message: "Maybe a meaningful life doesn't have to be a loud one.\n\nLately, it's watering my plants, calling my sister, and noticing the sky on the way home.",
          feeling: 'Calm', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-20', days_at_sea: 12, is_flagged: 0, created_at: '2026-11-20T18:30:00Z',
        },
        {
          id: 'b-sora-kyoto', author_id: 'sora', author_name: 'Sora', origin_city: 'Kyoto', destination_city: null,
          title: 'Rain on the cedar eaves',
          message: 'Spent the afternoon listening to rain drum on wooden eaves. If you are carrying something heavy today, you are allowed to set it down for an hour and breathe.',
          feeling: 'Grateful', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-28', days_at_sea: 4, is_flagged: 0, created_at: '2026-11-28T15:10:00Z',
        },
        {
          id: 'b-elias-reykjavik', author_id: 'elias', author_name: 'Elias', origin_city: 'Reykjavik', destination_city: null,
          title: 'Green ribbons overhead',
          message: 'Stepped outside at midnight to check the harbour and caught faint northern lights flickering above the tide. Even in winter, the dark knows how to glow.',
          feeling: 'Wonder', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-23', days_at_sea: 9, is_flagged: 0, created_at: '2026-11-23T23:50:00Z',
        },
        {
          id: 'b-clara-toronto', author_id: 'clara', author_name: 'Clara', origin_city: 'Toronto', destination_city: null,
          title: 'Halfway through the storm',
          message: 'Moved to a new city alone this autumn. Tonight I cooked soup for one and played an old record—lonely, yes, but strangely brave too.',
          feeling: 'Reflective', visibility: 'ocean', image_data: null, ink_style: 'handwritten',
          entry_date: '2026-11-29', days_at_sea: 3, is_flagged: 0, created_at: '2026-11-29T20:05:00Z',
        },
      ],
      replies: [
        {
          id: 'r-1', bottle_id: 'b-mira-nov24', sender_id: 'clara', sender_name: 'Clara', sender_city: 'Toronto',
          message: 'Your bottle washed ashore here right after a long shift. Reading about your rain-streaked window made me pause and make tea too. Thank you for the quiet reminder.',
          is_read: 0, created_at: '2026-11-26T14:20:00Z',
        },
        {
          id: 'r-2', bottle_id: 'b-mira-nov24', sender_id: 'fern', sender_name: 'Fern', sender_city: 'Porto',
          message: 'Rainy Sundays have a magic of their own. Sending warmth across the Atlantic—may the coming week hold that same stillness for you.',
          is_read: 0, created_at: '2026-11-28T19:45:00Z',
        },
      ],
      bookmarks: [],
      tossed_back: [],
    };
  }

  function loadLocalDb() {
    try {
      const raw = localStorage.getItem(LOCAL_DB_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    const seeded = seedLocalStore();
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(seeded));
    return seeded;
  }

  function saveLocalDb(db) {
    localStorage.setItem(LOCAL_DB_KEY, JSON.stringify(db));
  }

  function serializeLocalBottle(b, userId, db) {
    const isAuthor = b.author_id === userId;
    const bReplies = db.replies.filter((r) => r.bottle_id === b.id);
    return {
      ...b,
      reply_count: bReplies.length,
      unread_count: isAuthor ? bReplies.filter((r) => !r.is_read).length : 0,
      is_bookmarked: db.bookmarks.some((bm) => bm.user_id === userId && bm.bottle_id === b.id),
      has_replied: bReplies.some((r) => r.sender_id === userId),
      is_author: isAuthor,
    };
  }

  async function localApi(url, options = {}) {
    const db = loadLocalDb();
    const method = (options.method || 'GET').toUpperCase();
    const parsed = new URL(url, 'http://local');
    const path = parsed.pathname;
    const params = parsed.searchParams;
    const userId = params.get('user_id') || 'mira';
    const body = options.body ? JSON.parse(options.body) : {};

    if (path === '/api/users' && method === 'GET') {
      return { users: db.users };
    }
    if (path === '/api/users' && method === 'POST') {
      const name = String(body.name || '').trim().slice(0, 40);
      const city = String(body.city || 'By the sea').trim().slice(0, 40) || 'By the sea';
      if (!name) throw new Error('Name is required');
      const user = { id: `u-${Math.random().toString(36).slice(2, 10)}`, name, city, created_at: new Date().toISOString() };
      db.users.push(user);
      saveLocalDb(db);
      return { user };
    }
    if (path === '/api/bottles/mine' && method === 'GET') {
      const month = (params.get('month') || '').trim();
      const own = db.bottles
        .filter((b) => b.author_id === userId && (!month || b.entry_date.startsWith(month)))
        .sort((a, b) => (b.entry_date + b.created_at).localeCompare(a.entry_date + a.created_at));
      const savedIds = new Set(db.bookmarks.filter((bm) => bm.user_id === userId).map((bm) => bm.bottle_id));
      const saved = db.bottles.filter((b) => savedIds.has(b.id) && b.author_id !== userId && !b.is_flagged);
      const allDates = [...new Set(db.bottles.filter((b) => b.author_id === userId).map((b) => b.entry_date))].sort();
      return {
        bottles: own.map((b) => serializeLocalBottle(b, userId, db)),
        saved: saved.map((b) => serializeLocalBottle(b, userId, db)),
        all_dates: allDates,
      };
    }
    if (path === '/api/bottles/drift' && method === 'GET') {
      const excludeId = params.get('exclude_id') || '';
      const tossedIds = new Set(db.tossed_back.filter((t) => t.user_id === userId).map((t) => t.bottle_id));
      let rows = db.bottles.filter(
        (b) => b.visibility === 'ocean' && b.author_id !== userId && !b.is_flagged && b.id !== excludeId && !tossedIds.has(b.id)
      );
      if (!rows.length) {
        db.tossed_back = db.tossed_back.filter((t) => t.user_id !== userId);
        saveLocalDb(db);
        rows = db.bottles.filter(
          (b) => b.visibility === 'ocean' && b.author_id !== userId && !b.is_flagged && b.id !== excludeId
        );
      }
      rows.sort((a, b) => (a.id === 'b-fern-porto' ? -1 : b.id === 'b-fern-porto' ? 1 : b.created_at.localeCompare(a.created_at)));
      return { bottles: rows.map((b) => serializeLocalBottle(b, userId, db)) };
    }
    if (path === '/api/bottles' && method === 'POST') {
      const uid = String(body.user_id || 'mira');
      const user = db.users.find((u) => u.id === uid);
      if (!user) throw new Error('User not found');
      const message = String(body.message || '').trim();
      if (!message || message.length > 2000) throw new Error('Message must be 1–2,000 characters');
      const visibility = body.visibility === 'private' ? 'private' : 'ocean';
      const bottle = {
        id: `b-${Math.random().toString(36).slice(2, 12)}`,
        author_id: user.id,
        author_name: user.name,
        origin_city: String(body.origin_city || '').trim() || user.city,
        destination_city: null,
        title: String(body.title || '').trim().slice(0, 120) || 'Untitled Star',
        message,
        feeling: String(body.feeling || 'Calm').trim() || 'Calm',
        visibility,
        image_data: body.image_data || null,
        ink_style: 'handwritten',
        entry_date: String(body.entry_date || '').trim() || new Date().toISOString().slice(0, 10),
        days_at_sea: visibility === 'ocean' ? 1 : 0,
        is_flagged: 0,
        created_at: new Date().toISOString(),
      };
      db.bottles.push(bottle);
      saveLocalDb(db);
      return { bottle: serializeLocalBottle(bottle, uid, db) };
    }

    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'api' && parts[1] === 'bottles' && parts[2]) {
      const bottleId = parts[2];
      const action = parts[3];
      const bottle = db.bottles.find((b) => b.id === bottleId);
      if (!bottle) throw new Error('Bottle not found');

      if (!action && method === 'GET') {
        if (bottle.visibility === 'private' && bottle.author_id !== userId) throw new Error('This bottle is private');
        const out = serializeLocalBottle(bottle, userId, db);
        out.replies = db.replies
          .filter((r) => r.bottle_id === bottleId && (bottle.author_id === userId || r.sender_id === userId))
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return { bottle: out };
      }
      if (!action && method === 'DELETE') {
        if (bottle.author_id !== userId) throw new Error('Only author can delete');
        db.bottles = db.bottles.filter((b) => b.id !== bottleId);
        db.replies = db.replies.filter((r) => r.bottle_id !== bottleId);
        saveLocalDb(db);
        return { deleted: true };
      }
      if (method === 'POST') {
        const uid = String(body.user_id || 'mira');
        if (action === 'reply') {
          if (bottle.visibility !== 'ocean') throw new Error('Cannot reply to a private bottle');
          const sender = db.users.find((u) => u.id === uid);
          const msg = String(body.message || '').trim();
          if (!sender || !msg) throw new Error('Reply cannot be empty');
          const reply = {
            id: `r-${Math.random().toString(36).slice(2, 12)}`,
            bottle_id: bottleId,
            sender_id: sender.id,
            sender_name: sender.name,
            sender_city: sender.city,
            message: msg,
            is_read: 0,
            created_at: new Date().toISOString(),
          };
          db.replies.push(reply);
          if (!bottle.destination_city && sender.city) bottle.destination_city = sender.city;
          saveLocalDb(db);
          return { reply };
        }
        if (action === 'bookmark') {
          const idx = db.bookmarks.findIndex((bm) => bm.user_id === uid && bm.bottle_id === bottleId);
          if (idx >= 0) {
            db.bookmarks.splice(idx, 1);
            saveLocalDb(db);
            return { bookmarked: false };
          }
          db.bookmarks.push({ user_id: uid, bottle_id: bottleId, created_at: new Date().toISOString() });
          saveLocalDb(db);
          return { bookmarked: true };
        }
        if (action === 'toss') {
          if (!db.tossed_back.some((t) => t.user_id === uid && t.bottle_id === bottleId)) {
            db.tossed_back.push({ user_id: uid, bottle_id: bottleId, created_at: new Date().toISOString() });
            saveLocalDb(db);
          }
          return { tossed: true };
        }
        if (action === 'flag') {
          bottle.is_flagged = 1;
          saveLocalDb(db);
          return { flagged: true };
        }
        if (action === 'read') {
          if (bottle.author_id === uid) {
            db.replies.forEach((r) => {
              if (r.bottle_id === bottleId) r.is_read = 1;
            });
            saveLocalDb(db);
          }
          return { read: true };
        }
      }
    }
    throw new Error('Unknown endpoint');
  }

  async function api(url, options = {}) {
    if (useFirebase) {
      return firebaseApi(url, options);
    }
    if (useLocalStore) {
      return localApi(url, options);
    }
    const targetUrl = url.startsWith('/') ? `.${url}` : url;
    const res = await fetch(targetUrl, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options,
    });
    const ctype = res.headers.get('content-type') || '';
    if (!ctype.includes('application/json')) {
      useLocalStore = true;
      return localApi(url, options);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
  }

  // --- Navigation ---
  function setScreen(screenName) {
    state.activeScreen = screenName;
    Object.entries(screens).forEach(([name, el]) => {
      el.classList.toggle('active', name === screenName);
    });

    // Bottle screen uses dark atmospheric spotlight without horizontal horizon line
    appShell.classList.toggle('bottle-mode', screenName === 'bottle');

    // Update bottom nav active state matching Figma screens
    let activeTab = 'ocean';
    if (screenName === 'home') activeTab = 'home';
    else if (screenName === 'compose') activeTab = 'ocean';
    else if (screenName === 'bottle' || screenName === 'found' || screenName === 'reply') {
      activeTab = screenName === 'bottle' ? 'ocean' : 'explore';
    }

    Object.entries(navItems).forEach(([tab, btn]) => {
      btn.classList.toggle('active', tab === activeTab);
    });

    if (screenName === 'home') {
      loadHomeData();
    } else if (screenName === 'bottle') {
      updateBottlePreviewMeta();
    }
  }

  // --- Starfield & Waterline Stardust Canvas ---
  function initOceanCanvas() {
    const canvas = $('ocean-canvas');
    const ctx = canvas.getContext('2d');
    let width = 0;
    let height = 0;
    let stars = [];

    function generateStars() {
      const count = 90;
      stars = Array.from({ length: count }, () => {
        const yRatio = 0.51 + Math.random() * 0.49;
        return {
          x: Math.random() * width,
          y: yRatio * height,
          r: Math.random() * 1.1 + 0.3,
          alpha: Math.random() * 0.35 + 0.08,
          driftX: (Math.random() - 0.5) * 0.06,
          tint: '#cde8ff',
        };
      });
    }

    function resize() {
      const rect = appShell.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = rect.width;
      height = rect.height;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      generateStars();
    }

    function draw() {
      ctx.clearRect(0, 0, width, height);
      if (appShell.classList.contains('bottle-mode')) {
        requestAnimationFrame(draw);
        return;
      }

      for (const s of stars) {
        s.x += s.driftX;
        if (s.x < 0) s.x = width;
        if (s.x > width) s.x = 0;

        ctx.globalAlpha = s.alpha;
        ctx.fillStyle = s.tint;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      requestAnimationFrame(draw);
    }

    resize();
    new ResizeObserver(resize).observe(appShell);
    requestAnimationFrame(draw);
  }

  // --- Travelers / Personas ---
  async function loadUsers() {
    const data = await api('/api/users');
    state.users = data.users || [];
    const savedId = localStorage.getItem('star_bottle_user_id');
    state.currentUser =
      state.users.find((u) => u.id === savedId) || state.users[0] || { id: 'mira', name: 'Mira', city: 'New York' };
    localStorage.setItem('star_bottle_user_id', state.currentUser.id);
    state.compose.city = state.currentUser.city;
    syncTravelerUI();
  }

  function syncTravelerUI() {
    if (!state.currentUser) return;
    $('home-traveler-name').textContent = state.currentUser.name;

    // Modal traveler list
    const modalList = $('modal-traveler-list');
    modalList.innerHTML = '';
    state.users.forEach((u) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `traveler-row-btn${u.id === state.currentUser.id ? ' active' : ''}`;
      row.innerHTML = `<span>${escapeHtml(u.name)}</span><span style="opacity:.65;font-size:12px">${escapeHtml(u.city)}</span>`;
      row.addEventListener('click', () => {
        switchTraveler(u);
        $('traveler-modal').classList.add('hidden');
      });
      modalList.appendChild(row);
    });
  }

  async function switchTraveler(user) {
    state.currentUser = user;
    state.compose.city = user.city;
    localStorage.setItem('star_bottle_user_id', user.id);
    syncTravelerUI();
    await loadDriftQueue();
    if (state.activeScreen === 'home') {
      await loadHomeData();
    } else if (state.activeScreen === 'found' || state.activeScreen === 'reply') {
      renderCurrentDriftBottle();
      if (state.activeScreen === 'reply') setScreen('found');
    }
    showToast(`Now at the shore as ${user.name} (${user.city})`);
  }

  // --- Drift / Explore Bottles (Screens 1, 4, 5) ---
  async function loadDriftQueue(excludeId = '') {
    if (!state.currentUser) return;
    const qs = new URLSearchParams({ user_id: state.currentUser.id });
    if (excludeId) qs.set('exclude_id', excludeId);
    const data = await api(`/api/bottles/drift?${qs.toString()}`);
    state.drift.queue = data.bottles || [];
    state.drift.currentIndex = 0;
    updateBottlePreviewMeta();
  }

  function currentDriftBottle() {
    if (!state.drift.queue.length) return null;
    return state.drift.queue[state.drift.currentIndex % state.drift.queue.length];
  }

  function updateBottlePreviewMeta() {
    const b = currentDriftBottle();
    const metaEl = $('drift-bottle-meta-text');
    const openBtn = $('open-bottle-btn');
    if (!b) {
      metaEl.textContent = 'The sea is calm right now';
      openBtn.disabled = true;
      return;
    }
    openBtn.disabled = false;
    const days = b.days_at_sea || 1;
    metaEl.textContent = `${b.origin_city} · ${days} ${days === 1 ? 'day' : 'days'} at sea`;
  }

  function openCurrentDriftBottle() {
    const b = currentDriftBottle();
    if (!b) {
      showToast('No bottles adrift right now — cast one into the ocean!');
      return;
    }
    const wrapper = $('bottle-visual-trigger');
    wrapper.classList.add('uncorking');
    setTimeout(() => {
      wrapper.classList.remove('uncorking');
      renderCurrentDriftBottle();
      setScreen('found');
    }, 380);
  }

  function renderCurrentDriftBottle() {
    const b = currentDriftBottle();
    if (!b) {
      setScreen('bottle');
      return;
    }
    const days = b.days_at_sea || 1;
    $('found-origin-text').textContent = `${b.origin_city} · ${days} ${days === 1 ? 'day' : 'days'}`;
    $('found-feeling-tag').textContent = b.feeling || 'Calm';
    $('found-author-name').textContent = b.author_name;
    $('found-title').textContent = b.title;
    $('found-message').textContent = b.message;

    const bookmarkBtn = $('found-bookmark-btn');
    bookmarkBtn.classList.toggle('active', Boolean(b.is_bookmarked));
    const photoBtn = $('found-photo-btn');
    photoBtn.style.opacity = b.image_data ? '1' : '0.45';

    // Prepare Screen 5 Reply view metadata
    $('reply-header-title').textContent = `Reply to ${b.author_name}`;
    $('reply-original-snippet').textContent = b.title;
  }

  async function cycleNextDriftBottle() {
    if (state.drift.queue.length > 1) {
      state.drift.currentIndex = (state.drift.currentIndex + 1) % state.drift.queue.length;
      updateBottlePreviewMeta();
      if (state.activeScreen === 'found') {
        renderCurrentDriftBottle();
      }
      showToast('Caught another drifting bottle');
    } else {
      await loadDriftQueue();
      if (state.activeScreen === 'found') renderCurrentDriftBottle();
      showToast('Checked the tide for new bottles');
    }
  }

  // --- Compose New Bottle (Screen 2) ---
  function initComposeScreen() {
    const msgInput = $('compose-message');
    const titleInput = $('compose-title');
    const counter = $('compose-counter');
    const visPrivate = $('vis-private-btn');
    const visOcean = $('vis-ocean-btn');
    const popover = $('compose-popover');

    msgInput.addEventListener('input', () => {
      counter.textContent = `${msgInput.value.length.toLocaleString()} / 2,000`;
    });

    function setVisibility(vis) {
      state.compose.visibility = vis;
      visPrivate.classList.toggle('active', vis === 'private');
      visOcean.classList.toggle('active', vis === 'ocean');
      visPrivate.setAttribute('aria-checked', String(vis === 'private'));
      visOcean.setAttribute('aria-checked', String(vis === 'ocean'));
    }

    visPrivate.addEventListener('click', () => setVisibility('private'));
    visOcean.addEventListener('click', () => setVisibility('ocean'));

    // Top-left Pencil Button focuses the star editor
    $('compose-focus-btn').addEventListener('click', () => {
      if (!titleInput.value.trim()) titleInput.focus();
      else msgInput.focus();
    });

    // Prompt Inspiration Button (? icon)
    $('prompt-inspire-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      const p = PROMPTS[state.compose.promptIdx % PROMPTS.length];
      state.compose.promptIdx += 1;
      if (!titleInput.value.trim()) {
        titleInput.value = p.title;
      }
      msgInput.placeholder = p.prompt;
      msgInput.focus();
      showToast('Prompt: ' + p.prompt);
    });

    // Photo Attachment
    $('compose-photo-input').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > 2.5 * 1024 * 1024) {
        showToast('Please choose an image under 2.5 MB');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        state.compose.imageData = String(reader.result);
        $('compose-photo-preview').src = state.compose.imageData;
        $('compose-photo-preview-wrap').classList.remove('hidden');
      };
      reader.readAsDataURL(file);
    });

    $('compose-photo-remove').addEventListener('click', () => {
      state.compose.imageData = null;
      $('compose-photo-input').value = '';
      $('compose-photo-preview-wrap').classList.add('hidden');
    });

    // Feeling Picker Popover
    $('compose-feeling-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      popover.classList.remove('hidden');
      popover.innerHTML = `<div class="popover-title">How does this moment feel?</div><div class="chip-grid" id="feeling-chips"></div>`;
      const grid = $('feeling-chips');
      FEELINGS.forEach((f) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `chip-btn${state.compose.feeling === f ? ' active' : ''}`;
        chip.textContent = f;
        chip.addEventListener('click', () => {
          state.compose.feeling = f;
          popover.classList.add('hidden');
          showToast(`Feeling: ${f}`);
        });
        grid.appendChild(chip);
      });
    });

    // City & Date Picker Popover (Brush / Shore icon)
    $('compose-city-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      popover.classList.remove('hidden');
      popover.innerHTML = `
        <div class="popover-title">Sending shore &amp; date</div>
        <div class="popover-input-row" style="margin-bottom:8px">
          <input id="popover-city-input" type="text" maxlength="40" value="${escapeHtml(state.compose.city)}" placeholder="City or shore..." />
        </div>
        <div class="popover-input-row">
          <input id="popover-date-input" type="date" value="${escapeHtml(state.compose.entryDate)}" />
          <button id="popover-city-save" type="button" class="chip-btn active">Save</button>
        </div>
      `;
      const input = $('popover-city-input');
      input.focus();
      $('popover-city-save').addEventListener('click', () => {
        const val = input.value.trim();
        if (val) state.compose.city = val;
        const dateVal = $('popover-date-input').value;
        if (dateVal) state.compose.entryDate = dateVal;
        popover.classList.add('hidden');
        showToast(`${state.compose.city} · ${state.compose.entryDate}`);
      });
    });

    document.addEventListener('click', (e) => {
      if (!popover.classList.contains('hidden') && !popover.contains(e.target)) {
        popover.classList.add('hidden');
      }
    });

    // Release Bottle Button
    $('release-bottle-btn').addEventListener('click', async () => {
      const title = titleInput.value.trim();
      const message = msgInput.value.trim();
      if (!message) {
        showToast('Write a thought inside the star first');
        msgInput.focus();
        return;
      }

      const starContainer = $('compose-star-container');
      starContainer.classList.add('releasing');

      try {
        await api('/api/bottles', {
          method: 'POST',
          body: JSON.stringify({
            user_id: state.currentUser.id,
            title: title || 'Untitled Star',
            message,
            feeling: state.compose.feeling,
            origin_city: state.compose.city,
            visibility: state.compose.visibility,
            image_data: state.compose.imageData,
            entry_date: state.compose.entryDate,
          }),
        });

        // Switch Home calendar to the entry's month so the newly lit star shines right away
        const [yStr, mStr] = state.compose.entryDate.split('-');
        if (yStr && mStr) {
          state.home.year = Number(yStr);
          state.home.month = Number(mStr) - 1;
          state.home.selectedDate = state.compose.entryDate;
        }

        setTimeout(() => {
          starContainer.classList.remove('releasing');
          titleInput.value = '';
          msgInput.value = '';
          counter.textContent = '0 / 2,000';
          state.compose.imageData = null;
          $('compose-photo-preview-wrap').classList.add('hidden');
          showToast(
            state.compose.visibility === 'ocean'
              ? 'Bottle released into the ocean!'
              : 'Saved privately to your star journal'
          );
          setScreen('home');
        }, 620);
      } catch (err) {
        starContainer.classList.remove('releasing');
        showToast(err.message);
      }
    });

    $('compose-back-btn').addEventListener('click', () => setScreen('bottle'));
  }

  // --- Home Calendar & Bottle List (Screen 3) ---
  async function loadHomeData() {
    if (!state.currentUser) return;
    const monthStr = `${state.home.year}-${String(state.home.month + 1).padStart(2, '0')}`;
    const qs = new URLSearchParams({
      user_id: state.currentUser.id,
      month: monthStr,
    });
    const data = await api(`/api/bottles/mine?${qs.toString()}`);
    state.home.bottles = data.bottles || [];
    state.home.saved = data.saved || [];
    state.home.allDates = new Set(data.all_dates || []);
    renderCalendar();
    renderHomeBottleList();
  }

  function renderCalendar() {
    const year = state.home.year;
    const month = state.home.month;
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    $('cal-month-label').textContent = monthNames[month];
    $('cal-year-label').textContent = String(year);

    const grid = $('calendar-grid');
    grid.innerHTML = '';

    const firstWeekday = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    for (let i = 0; i < firstWeekday; i++) {
      const empty = document.createElement('div');
      empty.className = 'cal-day-cell empty';
      grid.appendChild(empty);
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const hasEntry = state.home.allDates.has(dateStr);
      const isSelected = state.home.selectedDate === dateStr;

      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `cal-day-cell${hasEntry ? ' has-entry' : ''}${isSelected ? ' selected' : ''}`;
      cell.setAttribute('aria-label', `${monthNames[month]} ${d}, ${year}`);

      const fill = hasEntry ? '#f6e178' : 'rgba(255, 255, 255, 0.09)';
      const stroke = isSelected
        ? '#ffffff'
        : hasEntry
          ? 'rgba(255, 245, 190, 0.7)'
          : 'rgba(255, 255, 255, 0.14)';

      cell.innerHTML = `
        <svg class="cal-day-star" viewBox="0 0 36 36" fill="none" aria-hidden="true">
          <path
            d="M18 3.2 C19.6 3.2 21 9.5 23.2 11 C25.4 12.6 31.8 11.8 32.6 13.8 C33.4 15.8 28.2 19.8 27.8 22.4 C27.4 25 31 30.4 29.4 31.8 C27.8 33.2 22 30 18 30 C14 30 8.2 33.2 6.6 31.8 C5 30.4 8.6 25 8.2 22.4 C7.8 19.8 2.6 15.8 3.4 13.8 C4.2 11.8 10.6 12.6 12.8 11 C15 9.5 16.4 3.2 18 3.2 Z"
            fill="${fill}"
            stroke="${stroke}"
            stroke-width="${isSelected ? '1.6' : '0.9'}"
          />
        </svg>
        <span class="cal-day-num">${d}</span>
      `;

      cell.addEventListener('click', () => {
        state.home.selectedDate = state.home.selectedDate === dateStr ? null : dateStr;
        renderCalendar();
        renderHomeBottleList();
      });

      grid.appendChild(cell);
    }
  }

  function renderHomeBottleList() {
    const listEl = $('home-bottle-list');
    const clearBtn = $('clear-date-filter-btn');
    listEl.innerHTML = '';

    let items = state.home.subtab === 'mine' ? state.home.bottles : state.home.saved;
    if (state.home.subtab === 'mine' && state.home.selectedDate) {
      items = items.filter((b) => b.entry_date === state.home.selectedDate);
      clearBtn.classList.remove('hidden');
    } else {
      clearBtn.classList.add('hidden');
    }

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state-card';
      empty.textContent =
        state.home.subtab === 'saved'
          ? 'No saved bottles from the ocean yet. Bookmark any bottle you find at sea.'
          : state.home.selectedDate
            ? `No bottle recorded on ${state.home.selectedDate}. Tap + to write one for this day.`
            : 'No bottles recorded this month yet. Tap + or Ocean to release a star.';
      listEl.appendChild(empty);
      return;
    }

    items.forEach((b) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'bottle-entry-card';

      const badgeCount = b.is_author ? (b.unread_count || b.reply_count) : b.reply_count;
      const badgeHtml = badgeCount > 0 ? `<span class="reply-badge">${badgeCount}</span>` : '';

      let subText = '';
      if (b.visibility === 'private') {
        subText = `Private · ${b.feeling} · ${b.entry_date}`;
      } else if (b.destination_city) {
        subText = `${b.origin_city} → ${b.destination_city}`;
      } else {
        subText = `${b.origin_city} · Drifting at sea`;
      }

      card.innerHTML = `
        <div class="entry-mini-bottle">
          <svg viewBox="0 0 44 44" fill="none" aria-hidden="true">
            <rect x="17" y="4" width="10" height="5" rx="1.5" fill="#9a7656" />
            <path d="M16 9 H28 V14 C28 17 34 19 34 25 V36 C34 39 30 41 22 41 C14 41 10 39 10 36 V25 C10 19 16 17 16 14 Z" fill="rgba(76, 134, 198, 0.45)" stroke="rgba(210, 236, 255, 0.65)" stroke-width="1.3"/>
            <path d="M11 26 Q16.5 24 22 26 T33 26 V36 C33 38.5 29.5 40 22 40 C14.5 40 11 38.5 11 36 Z" fill="rgba(26, 72, 128, 0.85)"/>
            <path d="M22 19.5 L23.9 23.3 L28 23.9 L25 26.8 L25.7 30.8 L22 28.9 L18.3 30.8 L19 26.8 L16 23.9 L20.1 23.3 Z" fill="#ffe77a"/>
          </svg>
          ${badgeHtml}
        </div>
        <div class="entry-info">
          <div class="entry-title">${escapeHtml(b.title)}</div>
          <div class="entry-sub">${escapeHtml(subText)}</div>
        </div>
        <span class="entry-chevron" aria-hidden="true">
          <svg viewBox="0 0 16 16" fill="none"><path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </span>
      `;

      card.addEventListener('click', () => openBottleDetailModal(b.id));
      listEl.appendChild(card);
    });
  }

  async function openBottleDetailModal(bottleId) {
    const modal = $('detail-modal');
    const body = $('detail-modal-body');
    body.innerHTML = '<div style="opacity:.7;font-size:13px">Opening bottle...</div>';
    modal.classList.remove('hidden');

    try {
      const data = await api(`/api/bottles/${bottleId}?user_id=${encodeURIComponent(state.currentUser.id)}`);
      const b = data.bottle;
      const replies = b.replies || [];

      if (b.is_author && b.unread_count > 0) {
        await api(`/api/bottles/${bottleId}/read`, {
          method: 'POST',
          body: JSON.stringify({ user_id: state.currentUser.id }),
        });
      }

      const routeMeta =
        b.visibility === 'private'
          ? `Private · ${b.entry_date} · ${b.feeling}`
          : `${b.origin_city}${b.destination_city ? ' → ' + b.destination_city : ' · Ocean'} · ${b.entry_date}`;
      $('detail-modal-meta').textContent = routeMeta;
      $('detail-modal-title').textContent = b.title;

      body.innerHTML = '';

      const noteEl = document.createElement('div');
      noteEl.className = 'detail-star-note';
      noteEl.textContent = b.message;
      body.appendChild(noteEl);

      if (b.image_data) {
        const img = document.createElement('img');
        img.className = 'detail-photo';
        img.src = b.image_data;
        img.alt = b.title;
        body.appendChild(img);
      }

      const repliesTitle = document.createElement('div');
      repliesTitle.className = 'replies-section-title';
      repliesTitle.innerHTML = `<span>Replies from the sea (${replies.length})</span><span style="font-weight:400;opacity:.65;font-size:11px">Only sender can read</span>`;
      body.appendChild(repliesTitle);

      if (!replies.length) {
        const emptyR = document.createElement('div');
        emptyR.style.cssText = 'font-size:12.5px;color:rgba(220,232,248,0.62);padding:4px 0;';
        emptyR.textContent =
          b.visibility === 'private'
            ? 'This is a private star entry kept solely for you.'
            : 'Still drifting across the waves—no replies have washed ashore yet.';
        body.appendChild(emptyR);
      } else {
        replies.forEach((r) => {
          const rCard = document.createElement('div');
          rCard.className = 'reply-bubble';
          rCard.innerHTML = `
            <div class="reply-bubble-meta">
              <span>From ${escapeHtml(r.sender_name)} · ${escapeHtml(r.sender_city)}</span>
              <span>${r.created_at.slice(0, 10)}</span>
            </div>
            <div class="reply-bubble-text">${escapeHtml(r.message)}</div>
          `;
          body.appendChild(rCard);
        });
      }

      if (b.is_author) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'modal-danger-btn';
        delBtn.textContent = 'Delete bottle';
        delBtn.addEventListener('click', async () => {
          await api(`/api/bottles/${b.id}?user_id=${encodeURIComponent(state.currentUser.id)}`, {
            method: 'DELETE',
          });
          modal.classList.add('hidden');
          showToast('Bottle removed');
          loadHomeData();
        });
        body.appendChild(delBtn);
      }
    } catch (err) {
      body.innerHTML = `<div style="color:#ff9c9c">${escapeHtml(err.message)}</div>`;
    }
  }

  function initHomeScreen() {
    $('cal-prev-btn').addEventListener('click', () => {
      state.home.month -= 1;
      if (state.home.month < 0) {
        state.home.month = 11;
        state.home.year -= 1;
      }
      state.home.selectedDate = null;
      loadHomeData();
    });

    $('cal-next-btn').addEventListener('click', () => {
      state.home.month += 1;
      if (state.home.month > 11) {
        state.home.month = 0;
        state.home.year += 1;
      }
      state.home.selectedDate = null;
      loadHomeData();
    });

    $('tab-my-bottles').addEventListener('click', () => {
      state.home.subtab = 'mine';
      $('tab-my-bottles').classList.add('active');
      $('tab-saved-bottles').classList.remove('active');
      renderHomeBottleList();
    });

    $('tab-saved-bottles').addEventListener('click', () => {
      state.home.subtab = 'saved';
      $('tab-saved-bottles').classList.add('active');
      $('tab-my-bottles').classList.remove('active');
      renderHomeBottleList();
    });

    $('clear-date-filter-btn').addEventListener('click', () => {
      state.home.selectedDate = null;
      renderCalendar();
      renderHomeBottleList();
    });

    $('home-new-btn').addEventListener('click', () => {
      if (state.home.selectedDate) {
        state.compose.entryDate = state.home.selectedDate;
      }
      setScreen('compose');
    });

    $('home-traveler-pill').addEventListener('click', () => {
      $('traveler-modal').classList.remove('hidden');
    });

    $('detail-modal-close').addEventListener('click', () => {
      $('detail-modal').classList.add('hidden');
      loadHomeData();
    });
  }

  // --- Found at Sea & Reply (Screens 4 & 5) ---
  function initFoundAndReplyScreens() {
    const replyInput = $('reply-message');
    const replyCounter = $('reply-counter');

    replyInput.addEventListener('input', () => {
      replyCounter.textContent = `${replyInput.value.length.toLocaleString()} / 2,000`;
    });

    $('found-back-btn').addEventListener('click', () => setScreen('bottle'));

    $('found-photo-btn').addEventListener('click', () => {
      const b = currentDriftBottle();
      if (!b || !b.image_data) {
        showToast('No photo memory attached to this bottle');
        return;
      }
      const modal = $('detail-modal');
      $('detail-modal-meta').textContent = `${b.origin_city} · Attached memory`;
      $('detail-modal-title').textContent = b.title;
      $('detail-modal-body').innerHTML = `<img class="detail-photo" src="${b.image_data}" alt="${escapeHtml(b.title)}" />`;
      modal.classList.remove('hidden');
    });

    $('found-bookmark-btn').addEventListener('click', async () => {
      const b = currentDriftBottle();
      if (!b) return;
      const res = await api(`/api/bottles/${b.id}/bookmark`, {
        method: 'POST',
        body: JSON.stringify({ user_id: state.currentUser.id }),
      });
      b.is_bookmarked = res.bookmarked;
      $('found-bookmark-btn').classList.toggle('active', b.is_bookmarked);
      showToast(b.is_bookmarked ? 'Saved to Home' : 'Removed from Saved');
    });

    $('found-toss-btn').addEventListener('click', async () => {
      const b = currentDriftBottle();
      if (!b) return;
      await api(`/api/bottles/${b.id}/toss`, {
        method: 'POST',
        body: JSON.stringify({ user_id: state.currentUser.id }),
      });
      await cycleNextDriftBottle();
    });

    $('found-flag-btn').addEventListener('click', async () => {
      const b = currentDriftBottle();
      if (!b) return;
      await api(`/api/bottles/${b.id}/flag`, {
        method: 'POST',
        body: JSON.stringify({ user_id: state.currentUser.id }),
      });
      showToast('Bottle hidden from sea');
      await loadDriftQueue(b.id);
      if (state.drift.queue.length) renderCurrentDriftBottle();
      else setScreen('bottle');
    });

    $('found-reply-btn').addEventListener('click', () => {
      const b = currentDriftBottle();
      if (!b) return;
      $('reply-header-title').textContent = `Reply to ${b.author_name}`;
      $('reply-original-snippet').textContent = b.title;
      setScreen('reply');
      setTimeout(() => replyInput.focus(), 160);
    });

    $('reply-back-btn').addEventListener('click', () => setScreen('found'));
    $('reply-focus-btn').addEventListener('click', () => replyInput.focus());

    $('view-original-btn').addEventListener('click', () => {
      const b = currentDriftBottle();
      if (!b) return;
      const modal = $('detail-modal');
      $('detail-modal-meta').textContent = `From ${b.author_name} · ${b.origin_city}`;
      $('detail-modal-title').textContent = b.title;
      $('detail-modal-body').innerHTML = `<div class="detail-star-note">${escapeHtml(b.message)}</div>`;
      modal.classList.remove('hidden');
    });

    $('send-reply-btn').addEventListener('click', async () => {
      const b = currentDriftBottle();
      if (!b) return;
      const msg = replyInput.value.trim();
      if (!msg) {
        showToast('Write a kind note before sending back');
        replyInput.focus();
        return;
      }

      try {
        await api(`/api/bottles/${b.id}/reply`, {
          method: 'POST',
          body: JSON.stringify({
            user_id: state.currentUser.id,
            message: msg,
          }),
        });
        replyInput.value = '';
        replyCounter.textContent = '0 / 2,000';
        showToast(`Sent back privately to ${b.author_name}`);
        await loadDriftQueue(b.id);
        setScreen('bottle');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // --- Traveler Modal & Bottom Nav ---
  function initGlobalNavigation() {
    $('open-bottle-btn').addEventListener('click', openCurrentDriftBottle);

    const starAddBtn = $('bottle-star-add-btn');
    starAddBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setScreen('compose');
      setTimeout(() => $('compose-title').focus(), 140);
    });
    starAddBtn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        setScreen('compose');
        setTimeout(() => $('compose-title').focus(), 140);
      }
    });

    navItems.home.addEventListener('click', () => setScreen('home'));
    navItems.ocean.addEventListener('click', () => setScreen('bottle'));
    navItems.explore.addEventListener('click', () => {
      if (state.activeScreen === 'bottle') {
        openCurrentDriftBottle();
      } else if (state.activeScreen === 'found' || state.activeScreen === 'reply') {
        cycleNextDriftBottle();
      } else {
        setScreen('bottle');
      }
    });

    $('traveler-modal-close').addEventListener('click', () => {
      $('traveler-modal').classList.add('hidden');
    });

    if (window.firebase && window.firebase.auth) {
      const auth = window.firebase.auth();
      auth.onAuthStateChanged(async (fbUser) => {
        syncAuthUI(fbUser);
        if (fbUser && !fbUser.isAnonymous && useFirebase) {
          await ensureAuthTraveler(fbUser);
        }
      });

      $('auth-signin-btn').addEventListener('click', async () => {
        const email = $('auth-email').value.trim();
        const password = $('auth-password').value;
        if (!email || !password) return showToast('Enter email and password');
        try {
          await auth.signInWithEmailAndPassword(email, password);
          $('auth-password').value = '';
          $('traveler-modal').classList.add('hidden');
          showToast('Signed in');
        } catch (err) {
          showToast(err.message);
        }
      });

      $('auth-signup-btn').addEventListener('click', async () => {
        const email = $('auth-email').value.trim();
        const password = $('auth-password').value;
        if (!email || password.length < 6) return showToast('Use an email and 6+ char password');
        try {
          await auth.createUserWithEmailAndPassword(email, password);
          $('auth-password').value = '';
          $('traveler-modal').classList.add('hidden');
          showToast('Account created');
        } catch (err) {
          showToast(err.message);
        }
      });

      $('auth-google-btn').addEventListener('click', async () => {
        try {
          const provider = new window.firebase.auth.GoogleAuthProvider();
          await auth.signInWithPopup(provider);
          $('traveler-modal').classList.add('hidden');
          showToast('Signed in with Google');
        } catch (err) {
          showToast(err.message);
        }
      });

      $('auth-signout-btn').addEventListener('click', async () => {
        try {
          await auth.signOut();
          try {
            await auth.signInAnonymously();
          } catch (_) {}
          showToast('Signed out');
        } catch (err) {
          showToast(err.message);
        }
      });
    }

    $('new-traveler-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('new-traveler-name').value.trim();
      const city = $('new-traveler-city').value.trim();
      if (!name) return;
      try {
        const res = await api('/api/users', {
          method: 'POST',
          body: JSON.stringify({ name, city }),
        });
        $('new-traveler-name').value = '';
        $('new-traveler-city').value = '';
        await loadUsers();
        await switchTraveler(res.user);
        $('traveler-modal').classList.add('hidden');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // --- Boot ---
  async function boot() {
    const firebaseReady = await initFirebase();
    if (!firebaseReady && !useLocalStore) {
      try {
        const res = await fetch('./api/health');
        const ctype = res.headers.get('content-type') || '';
        if (!res.ok || !ctype.includes('application/json')) {
          useLocalStore = true;
        }
      } catch (_) {
        useLocalStore = true;
      }
    }

    initOceanCanvas();
    initComposeScreen();
    initHomeScreen();
    initFoundAndReplyScreens();
    initGlobalNavigation();

    await loadUsers();
    await loadDriftQueue();
    setScreen('bottle'); // Start on Screen 1 (3D Glass Bottle -> Open bottle)
  }

  boot().catch((err) => {
    console.error(err);
    showToast('Unable to connect to ocean server');
  });
})();
