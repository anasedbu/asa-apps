/* ============================================================================
   ASA Backup — copies everything in the ASA cloud into one file, and puts it back.
   Used by the Admin page only. Load after asa-cloud.js.

   ADDING A TOOL?  A web page cannot ask Firestore which folders exist, so every
   folder must be listed in SETS below or it will NOT be in the backup.

   The file is gzip-compressed text, one JSON record per line:
     { format:'asa-backup', version, project, at, by }     first line
     { p:'apps/st-data/items/abc', d:{…} }                 one per cloud record
     { ls:'key', v:'…' }  /  { idb:'db', s:'store', k, v } things only on this device
     { end:true, records, device, problems }               last line (missing = cut-off file)

   Not in the file: passwords (Firebase never gives them out) and the Firestore rules.
   ========================================================================== */
(function () {
  const C = window.ASACloud;
  const FORMAT = 'asa-backup', VERSION = 1;
  const BATCH_DOCS = 300, BATCH_CHARS = 6e6, TIMEOUT = 120000;

  /* c     collection
     big   records of up to ~1 MB: read a few at a time
     part  pieces of a file. part(id) = path of the record the piece belongs to; written before it
     live  open tools listen for a newer `ts`, so a restored record gets a fresh one
     ver   "newest wins" field: raised when an older version is put back on purpose,
           otherwise people's devices would overrule the restore
     last  written at the very end */
  const cut = id => id.replace(/_\d+$/, '');
  const pdfSet = (vault, main, ver) => [
    { c: `apps/${vault}/pdf`, big: 1, part: id => `apps/${vault}/files/${cut(id)}` },
    { c: `apps/${vault}/files` }, { c: `apps/${vault}/${main}`, live: 1, ver }];
  const SETS = [
    { id: 'people', name: 'People, access & devices', colls: [{ c: 'accounts' }, { c: 'members' }, { c: 'devices' }] },
    { id: 'materials', name: 'Shared material list', colls: [{ c: 'apps/materials/items', live: 1 }, { c: 'apps/materials/meta', last: 1 }] },
    { id: 'lists', name: 'Customers & price catalog', colls: [
      { c: 'apps/tl-data/lists', big: 1, live: 1, part: id => /_\d+$/.test(id) ? `apps/tl-data/lists/${cut(id)}` : null }] },
    { id: 'quotation', name: 'Fabrication Quotation', colls: [{ c: 'apps/quotation/quotes', big: 1 }, { c: 'apps/quotation/assets', big: 1 }, { c: 'apps/quotation/meta', last: 1 }] },
    { id: 'trade-quote', name: 'Trading Quotation', colls: [{ c: 'apps/tq-data/quotes', big: 1, live: 1 }] },
    { id: 'tax-invoice', name: 'Tax Invoice', colls: [{ c: 'apps/tax-invoice/invoices', big: 1 }, { c: 'apps/tax-invoice/assets', big: 1 }, { c: 'apps/tax-invoice/people', big: 1 }] },
    { id: 'delivery-order', name: 'Delivery Order', colls: [{ c: 'apps/do-data/orders', big: 1, live: 1 }] },
    { id: 'lpo', name: 'LPO Generator', colls: [{ c: 'apps/lpo-data/suppliers', live: 1 }, { c: 'apps/lpo-data/catalog', live: 1 }, { c: 'apps/lpo-data/lpos', big: 1, live: 1 }, { c: 'apps/lpo-data/assets', big: 1 }] },
    { id: 'fab-drawing', name: 'Fabrication Drawing', colls: [{ c: 'apps/fab-drawing/chunks', big: 1, part: id => `apps/fab-drawing/sheets/${cut(id)}` }, { c: 'apps/fab-drawing/sheets' }] },
    { id: 'work-tracker', name: 'Work Tracker', colls: [{ c: 'apps/wt-data/photoData', big: 1, part: id => `apps/wt-data/photos/${id}` }, { c: 'apps/wt-data/photos' }, { c: 'apps/wt-data/jobs', live: 1, ver: '_u' }] },
    { id: 'material-tracker', name: 'Material Tracker', colls: ['custom_items', 'used', 'contracts'].map(x => ({ c: 'apps/material-tracker/' + x, live: 1 })) },
    { id: 'powder', name: 'Powder Coating', colls: [{ c: 'apps/pc-data/photos', big: 1 }, { c: 'apps/pc-data/jobs', big: 1 }] },
    { id: 'vendors', name: 'Vendor List', colls: [{ c: 'apps/vendor-data/categories' }, { c: 'apps/vendor-data/vendors' }] },
    { id: 'stock', name: 'Stock Inventory', colls: [{ c: 'apps/st-data/items', live: 1 }, { c: 'apps/st-data/settings', live: 1 }] },
    { id: 'costing', name: 'Stock Costing', colls: pdfSet('sc-data', 'shipments', 'updated') },
    { id: 'procurement', name: 'Procurement', colls: pdfSet('pr-data', 'orders', 'updatedAt') },
    { id: 'incoming-material', name: 'Incoming Material', colls: [...pdfSet('im-data', 'materials', 'updated'), { c: 'apps/im-data/settings', live: 1, ver: 'updated' }] },
    { id: 'team-portal', name: 'Team Portal', colls: [
      { c: 'apps/tp-data/reportpdf', big: 1, part: id => `apps/tp-data/reports/${cut(id)}` },
      { c: 'apps/tp-data/rubricpdf', big: 1, part: () => 'apps/tp-data/settings/rubric' },
      ...['reports', 'todos', 'checks', 'schedules', 'settings'].map(x => ({ c: 'apps/tp-data/' + x }))] },
    { id: 'stl', name: 'STL Payments', colls: pdfSet('stl-data', 'stls', '_u') },
    { id: 'bank-docs', name: 'Bank Documents', colls: [{ c: 'apps/bk-data/files', big: 1, part: id => `apps/bk-data/docs/${cut(id)}` }, { c: 'apps/bk-data/docs' }] },
    { id: 'logs', name: 'Visit & change logs', log: true, colls: [
      ...C.TOOLS.map(t => ({ c: `apps/${t.id}/access` })), { c: 'apps/material-tracker/activity' }] }
  ];
  const COLL = new Map();
  SETS.forEach(s => s.colls.forEach(k => COLL.set(k.c, { ...k, set: s.id })));
  const collOf = path => {
    const c = path.slice(0, path.lastIndexOf('/'));
    return COLL.get(c) || (/^devices\/[^/]+\/logins$/.test(c) ? { c, set: 'logs' } : null);
  };
  const idOf = path => path.slice(path.lastIndexOf('/') + 1);

  /* Kept only on this device by the tools (never sent to the cloud, or not yet). Logins are left out. */
  const LS_KEYS = /^(asa_q2_(store|draft|seq):|asa_quotations_v1$|asa_q2_claimed$|asa_salespeople_v1$|alsahlawi_(settings_v2|logo_v1)$|fab_drawings_v1$|fd2_|lpoasa_(draft|logo)$|asaTaxInv:|fmt_(contracts|used|moves|settings)_v1$)/;
  const IDBS = [{ name: 'asa_tax_invoice', stores: { invoices: 'id', kv: null } }, { name: 'asa_fab_drawings', stores: { sheets: 'key' } }];

  const fail = (code, msg) => Object.assign(new Error(msg), { code });
  const why = e => C.friendly(e);

  // ---------- values JSON cannot hold ----------
  function enc(v) {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { $n: String(v) };
    if (v === undefined) return { $u: 1 };
    if (Array.isArray(v)) return v.map(enc);
    if (typeof v.toDate === 'function' && 'seconds' in v) return { $t: [v.seconds, v.nanoseconds] };
    if (v instanceof Date) return { $d: v.getTime() };
    const proto = Object.getPrototypeOf(v);
    if (typeof v !== 'object' || (proto && Object.getPrototypeOf(proto))) throw fail('asa/type', 'A record holds a kind of data the backup cannot store.');
    const o = {}; let odd = false;
    for (const k of Object.keys(v)) { o[k] = enc(v[k]); if (k[0] === '$') odd = true; }
    return odd ? { $m: o } : o;
  }
  function dec(v, sdk) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(x => dec(x, sdk));
    if ('$n' in v) return Number(v.$n);
    if ('$u' in v) return undefined;
    if ('$t' in v) return new sdk.Timestamp(v.$t[0], v.$t[1]);
    if ('$d' in v) return new Date(v.$d);
    const src = '$m' in v ? v.$m : v, o = {};
    for (const k of Object.keys(src)) o[k] = dec(src[k], sdk);
    return o;
  }
  // Compare two stored records, ignoring key order and the sync stamps.
  const STAMPS = new Set(['dev', 'by', 'ts', '_by', '_device', '_at']);
  const canon = (v, top) => v === null || typeof v !== 'object' ? JSON.stringify(v)
    : Array.isArray(v) ? '[' + v.map(x => canon(x)).join() + ']'
    : '{' + Object.keys(v).filter(k => !(top && STAMPS.has(k))).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join() + '}';

  // ---------- cloud ----------
  const timed = p => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(fail('unavailable', 'No answer from the cloud.')), TIMEOUT); })]).finally(() => clearTimeout(t)); };
  async function admin() {
    if (!C.isAdmin()) throw fail('asa/admin', 'Admin only.');
    return C.raw();
  }
  /* Always from the server: a normal read quietly answers "empty" when the internet is down. */
  async function eachDoc({ sdk, db }, coll, big, fn) {
    const size = big ? 12 : 250, ref = sdk.collection(db, ...coll.split('/'));
    let after = null;
    for (;;) {
      const s = await timed(sdk.getDocsFromServer(sdk.query(ref, sdk.orderBy(sdk.documentId()), ...(after ? [sdk.startAfter(after)] : []), sdk.limit(size))));
      for (const d of s.docs) await fn(`${coll}/${d.id}`, d.data());
      if (s.docs.length < size) return;
      after = s.docs[s.docs.length - 1];
    }
  }
  async function pool(jobs, n, run) {
    const q = jobs.slice();
    await Promise.all(Array.from({ length: n }, async () => { while (q.length) await run(q.shift()); }));
  }

  // ---------- this device ----------
  function openDb(spec, create) {
    return new Promise((res, rej) => {
      const rq = indexedDB.open(spec.name);
      rq.onupgradeneeded = () => {
        if (!create) return rq.transaction.abort();          // never leave an empty database behind
        for (const [s, key] of Object.entries(spec.stores)) rq.result.createObjectStore(s, key ? { keyPath: key } : undefined);
      };
      rq.onsuccess = () => res(rq.result);
      rq.onerror = e => { e.preventDefault(); create ? rej(rq.error) : res(null); };
    });
  }
  const req = rq => new Promise((res, rej) => { rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); });

  // ---------- make a backup ----------
  async function create(progress) {
    const cloud = await admin(), { sdk, db } = cloud;
    const problems = [], counts = {};
    let records = 0, device = 0;
    const zip = new CompressionStream('gzip'), w = zip.writable.getWriter(), te = new TextEncoder();
    const body = new Response(zip.readable).blob();
    const line = o => w.write(te.encode(JSON.stringify(o) + '\n'));
    const say = t => progress && progress(`${t} — ${records.toLocaleString('en-US')} records so far`);
    const at = new Date();
    const trouble = (where, e) => problems.push(`${where}: ${why(e)}`);

    await line({ format: FORMAT, version: VERSION, project: window.ASA_CONFIG.firebase.projectId, at: at.toISOString(), by: C.name() });
    const save = set => async (p, data) => {
      let d; try { d = enc(data); } catch (e) { return trouble(p, e); }
      await line({ p, d }); records++; counts[set] = (counts[set] || 0) + 1;
    };
    const accounts = [], devices = [];
    await pool(SETS.flatMap(s => s.colls.map(k => ({ ...k, set: s }))), 4, async k => {
      say(k.set.name);
      const put = save(k.set.id);
      try {
        await eachDoc(cloud, k.c, k.big, async (p, d) => {
          if (k.c === 'accounts') accounts.push(d);
          if (k.c === 'devices') devices.push(idOf(p));
          await put(p, d);
        });
      } catch (e) { trouble(`${k.set.name} (${k.c.split('/').pop()})`, e); }
    });
    // Login history sits under each device.
    const refused = new Set();
    await pool(devices, 8, async id => {
      say('Login history');
      try { await eachDoc(cloud, `devices/${id}/logins`, false, save('logs')); } catch (e) { refused.add(why(e)); }
    });
    refused.forEach(m => problems.push('Login history: ' + m));

    say('This device');
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (LS_KEYS.test(key)) { await line({ ls: key, v: localStorage.getItem(key) }); device++; }
      }
      for (const spec of IDBS) {
        const d = await openDb(spec, false); if (!d) continue;
        try {
          for (const s of Object.keys(spec.stores)) {
            if (!d.objectStoreNames.contains(s)) continue;
            const st = d.transaction(s).objectStore(s);
            const [keys, vals] = await Promise.all([req(st.getAllKeys()), req(st.getAll())]);
            for (let i = 0; i < keys.length; i++) { await line({ idb: spec.name, s, k: keys[i], v: enc(vals[i]) }); device++; }
          }
        } finally { d.close(); }
      }
    } catch (e) { trouble('Saved only on this device', e); }

    await line({ end: true, records, device, problems });
    await w.close();
    const blob = await body;
    if (!records) throw fail('asa/empty', 'Nothing could be read from the cloud, so no backup was made. ' + (problems[0] || ''));
    // Open the finished file once, so a broken backup is found today and not on the bad day.
    if (progress) progress('Checking the file…');
    let seen = 0, ended = false;
    await eachLine(blob, o => { if (o.p) seen++; if (o.end) ended = true; });
    if (!ended || seen !== records) throw fail('asa/check', 'The backup file did not pass its check. Please try again.');
    const stamp = new Date(at.getTime() + 4 * 3600000).toISOString().slice(0, 16).replace('T', '-').replace(':', '');   // UAE time
    return { blob, name: `ASA-backup-${stamp}${problems.length ? '-INCOMPLETE' : ''}.json.gz`, records, device, counts, problems };
  }

  // ---------- open a backup ----------
  async function eachLine(file, fn) {
    const rd = file.stream().pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream()).getReader();
    let held = [];
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      const bits = value.split('\n');
      for (let i = 0; i < bits.length; i++) {
        held.push(bits[i]);
        if (i < bits.length - 1) { const t = held.join(''); held = []; if (t) fn(JSON.parse(t)); }
      }
    }
    if (held.join('')) throw fail('asa/cut', 'cut off');
  }
  async function read(file) {
    const b = { head: null, end: null, docs: new Map(), device: [], unknown: 0 };
    try {
      await eachLine(file, o => {
        if (!b.head) { if (o.format !== FORMAT) throw fail('asa/format', 'This is not an ASA backup file.'); b.head = o; return; }
        if (o.p) { if (collOf(o.p)) b.docs.set(o.p, o.d); else b.unknown++; }
        else if (o.end) b.end = o;
        else if (o.ls || o.idb) b.device.push(o);
      });
    } catch (e) {
      if (e.code === 'asa/format') throw e;
      throw fail('asa/broken', b.head ? 'This backup file is damaged or was not fully downloaded. Use another copy.' : 'This is not an ASA backup file.');
    }
    if (!b.head) throw fail('asa/format', 'This is not an ASA backup file.');
    if (b.head.version > VERSION) throw fail('asa/format', 'This backup was made by a newer version. Refresh the page and try again.');
    if (!b.end || b.end.records !== b.docs.size + b.unknown) throw fail('asa/broken', 'This backup file is damaged or was not fully downloaded. Use another copy.');
    return b;
  }

  /* ---------- compare with the cloud ----------
     Every record in the file becomes:
       missing  not in the cloud now
       deleted  somebody deleted it after the backup (the cloud keeps a "deleted" marker)
       changed  different in the cloud now
       same     nothing to do */
  async function compare(b, progress) {
    const cloud = await admin();
    const state = new Map(), acct = new Map(), memb = new Map(), problems = [], blocked = new Set();
    for (const p of b.docs.keys()) state.set(p, 'missing');
    const colls = new Map();
    for (const p of b.docs.keys()) { const c = p.slice(0, p.lastIndexOf('/')); if (!colls.has(c)) colls.set(c, collOf(p)); }
    // Always look at the accounts: they decide which people may come back.
    ['accounts', 'members'].forEach(c => { if (colls.has('accounts') || colls.has('members')) colls.set(c, COLL.get(c)); });
    let n = 0;
    await pool([...colls], 4, async ([c, k]) => {
      try {
        await eachDoc(cloud, c, k.big, (p, data) => {
          if (c === 'accounts') acct.set(idOf(p), data);
          if (c === 'members') memb.set(idOf(p), data);
          if (progress && ++n % 50 === 0) progress(`Comparing with the cloud — ${n.toLocaleString('en-US')} records checked`);
          if (!b.docs.has(p)) return;
          const was = b.docs.get(p);
          if (k.set === 'people' || k.set === 'logs') return state.set(p, 'same');           // never overwritten
          if (was.deleted) return state.set(p, 'same');                                      // never delete by restoring
          if (p === 'apps/quotation/meta/counter' && (data.next || 0) >= (was.next || 0)) return state.set(p, 'same');   // numbers never go back
          state.set(p, data.deleted ? 'deleted' : canon(enc(data), true) === canon(was, true) ? 'same' : 'changed');
        });
      } catch (e) {
        blocked.add(c); problems.push(`${c}: ${why(e)}`);
      }
    });
    // A folder that could not be read is unknown, not empty: leave it alone.
    for (const p of b.docs.keys()) if (blocked.has(p.slice(0, p.lastIndexOf('/')))) state.set(p, 'unknown');

    // People the admin deleted or rejected after the backup must not come back.
    const peopleUnknown = blocked.has('accounts') || blocked.has('members');
    for (const [p, d] of b.docs) {
      if (collOf(p).set !== 'people' || state.get(p) !== 'missing') continue;
      if (peopleUnknown) { state.set(p, 'unknown'); continue; }
      const kind = p.split('/')[0], live = acct.get(d.username);
      if (kind === 'accounts') { const m = memb.get(d.uid); if (m && (m.status === 'rejected' || m.disabled)) state.set(p, 'same'); }
      if (kind === 'members' && live && (live.deleted || live.uid !== idOf(p))) state.set(p, 'same');
      if (kind === 'devices' && live && live.deleted) state.set(p, 'same');
    }

    // The pieces of one file belong together: never mix pieces of two versions.
    const groups = new Map();
    for (const p of b.docs.keys()) {
      const k = collOf(p), parent = k.part && k.part(idOf(p));
      if (!parent) continue;
      if (!groups.has(parent)) groups.set(parent, b.docs.has(parent) ? [parent] : []);
      groups.get(parent).push(p);
    }
    for (const [parent, g] of groups) {
      const has = x => g.some(p => state.get(p) === x), ps = state.get(parent);
      const all = (to, keep) => g.forEach(p => { if (state.get(p) !== keep) state.set(p, to); });
      if (has('unknown')) { all('unknown'); continue; }
      if (!ps) { all('same', 'missing'); continue; }                                  // pieces without their record: never overwrite
      if (b.docs.get(parent).deleted && ps !== 'missing') { all('same'); continue; }  // was already deleted when the backup was made
      if (ps === 'missing') { all('missing', 'same'); continue; }
      const to = has('deleted') ? 'deleted' : has('changed') ? 'changed' : null;
      if (to) all(to);                                       // bring back the whole file, or none of it
    }

    const rows = SETS.map(s => ({ id: s.id, name: s.name, log: !!s.log, total: 0, missing: 0, deleted: 0, changed: 0, same: 0, unknown: 0 }));
    const by = Object.fromEntries(rows.map(r => [r.id, r]));
    for (const [p, x] of state) { const r = by[collOf(p).set]; r.total++; r[x]++; }
    return { state, rows: rows.filter(r => r.total), problems };
  }

  // ---------- put records back ----------
  /* pick = { sets: ['stock', …], states: ['missing', 'deleted', 'changed'] } */
  async function restore(b, cmp, pick, progress) {
    const cloud = await admin(), { sdk, db } = cloud;
    const sets = new Set(pick.sets), states = new Set(pick.states), now = Date.now();
    const phases = [[], [], []];
    for (const [p, d] of b.docs) {
      const k = collOf(p), st = cmp.state.get(p);
      if (!sets.has(k.set) || !states.has(st)) continue;
      phases[k.last ? 2 : k.part && k.part(idOf(p)) ? 0 : 1].push({ p, d, k, st });
    }
    const total = phases.reduce((a, x) => a + x.length, 0), refused = new Map();
    let done = 0, saved = 0, stop = null;
    const ref = p => sdk.doc(db, ...p.split('/'));
    const value = ({ d, k, st }) => {
      const o = dec(d, sdk);
      if (k.live) { o.ts = now; o.dev = 'restore'; }
      if (k.ver && st !== 'missing' && !o.deleted) o[k.ver] = now;
      return o;
    };
    const no = (x, e) => { const key = `${x.k.c}: ${why(e)}`; refused.set(key, (refused.get(key) || 0) + 1); };
    const denied = e => /permission-denied|invalid-argument/.test(String(e && e.code));
    const tick = n => { done += n; if (progress) progress(done, total); };

    for (const list of phases) {
      const batches = []; let cur = [], chars = 0;
      for (const x of list) {
        const len = JSON.stringify(x.d).length;
        if (cur.length && (cur.length >= BATCH_DOCS || chars + len > BATCH_CHARS)) { batches.push(cur); cur = []; chars = 0; }
        cur.push(x); chars += len;
      }
      if (cur.length) batches.push(cur);
      await pool(batches, 4, async items => {
        if (stop) return;
        try {
          const w = sdk.writeBatch(db);
          items.forEach(x => w.set(ref(x.p), value(x)));
          await timed(w.commit());
          saved += items.length; tick(items.length);
        } catch (e) {
          if (!denied(e)) { stop = stop || e; return; }
          // One refused record refuses its whole batch: send them one by one.
          await pool(items, 8, async x => {
            if (stop) return;
            try { await timed(sdk.setDoc(ref(x.p), value(x))); saved++; }
            catch (e2) { if (denied(e2)) no(x, e2); else { stop = stop || e2; return; } }
            tick(1);
          });
        }
      });
      if (stop) break;
    }
    return { total, saved, refused: [...refused].map(([m, n]) => `${m} (${n})`), stopped: stop ? why(stop) : '' };
  }

  /* Things that were only on the device the backup was made on. Fills gaps; never replaces anything. */
  async function restoreDevice(b) {
    await admin();
    let saved = 0;
    for (const o of b.device) if (o.ls && LS_KEYS.test(o.ls) && localStorage.getItem(o.ls) === null) { localStorage.setItem(o.ls, o.v); saved++; }
    for (const spec of IDBS) {
      const mine = b.device.filter(o => o.idb === spec.name && o.s in spec.stores);
      if (!mine.length) continue;
      const d = await openDb(spec, true);
      try {
        for (const o of mine) {
          if (!d.objectStoreNames.contains(o.s)) throw fail('asa/idb', 'Open the Tax Invoice and Fabrication Drawing tools once, then try again.');
          const st = d.transaction(o.s, 'readwrite').objectStore(o.s);
          if (await req(st.getKey(o.k)) !== undefined) continue;
          const v = dec(o.v); await req(st.keyPath ? st.put(v) : st.put(v, o.k)); saved++;
        }
      } finally { d.close(); }
    }
    return { saved, total: b.device.length };
  }

  /* ---------- how much space the cloud uses ----------
     Firebase gives a web page no "space used" number, so every record is read once and
     sized the way Firestore counts it (firebase.google.com/docs/firestore/storage-size).
     Indexes, which Firestore also keeps for every field, are estimated on top. */
  const utf8 = s => { let n = 0; for (const ch of s) { const c = ch.codePointAt(0); n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4; } return n; };
  const strSize = s => utf8(s) + 1;
  function valSize(v) {
    if (v === null || v === undefined || typeof v === 'boolean') return 1;
    if (typeof v === 'number') return 8;
    if (typeof v === 'string') return strSize(v);
    if (Array.isArray(v)) return v.reduce((a, x) => a + valSize(x), 0);
    if (typeof v.toDate === 'function') return 8;
    return Object.keys(v).reduce((a, k) => a + strSize(k) + valSize(v[k]), 0);
  }
  const nameSize = path => path.split('/').reduce((a, s) => a + strSize(s), 0) + 16;
  // Each field is indexed twice (up and down), with its value cut at 1,500 bytes; array items once more each.
  function indexSize(v, name, field) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.toDate !== 'function')
      return Object.keys(v).reduce((a, k) => a + indexSize(v[k], name, field + strSize(k)), 0);
    const entry = x => name + field + Math.min(valSize(x), 1500) + 32;
    return 2 * entry(v) + (Array.isArray(v) ? v.reduce((a, x) => a + entry(x), 0) : 0);
  }
  function docSize(path, d) {
    const name = nameSize(path);
    return { data: name + valSize(d) + 32, index: Object.keys(d).reduce((a, k) => a + indexSize(d[k], name, strSize(k)), 0) };
  }
  async function measure(progress) {
    const cloud = await admin();
    const sets = SETS.map(s => ({ id: s.id, name: s.name, records: 0, data: 0, index: 0 }));
    const by = Object.fromEntries(sets.map(s => [s.id, s])), problems = [], devices = [];
    let n = 0;
    const count = set => (p, d) => {
      const z = docSize(p, d), s = by[set];
      s.records++; s.data += z.data; s.index += z.index;
      if (++n % 50 === 0 && progress) progress(n);
    };
    await pool(SETS.flatMap(s => s.colls.map(k => ({ ...k, set: s }))), 4, async k => {
      const add = count(k.set.id);
      try { await eachDoc(cloud, k.c, k.big, (p, d) => { if (k.c === 'devices') devices.push(idOf(p)); add(p, d); }); }
      catch (e) { problems.push(`${k.set.name} (${k.c.split('/').pop()}): ${why(e)}`); }
    });
    const refused = new Set();
    await pool(devices, 8, async id => { try { await eachDoc(cloud, `devices/${id}/logins`, false, count('logs')); } catch (e) { refused.add(why(e)); } });
    refused.forEach(m => problems.push('Login history: ' + m));
    const data = sets.reduce((a, s) => a + s.data, 0), index = sets.reduce((a, s) => a + s.index, 0);
    return { at: Date.now(), limit: LIMIT, records: n, data, index, total: data + index,
      sets: sets.filter(s => s.records).sort((a, b) => (b.data + b.index) - (a.data + a.index)), problems };
  }
  const LIMIT = 1024 ** 3;           // free (Spark) plan: 1 GiB stored

  window.ASABackup = { SETS, supported: () => typeof CompressionStream === 'function', create, read, compare, restore, restoreDevice, measure, docSize };
})();
