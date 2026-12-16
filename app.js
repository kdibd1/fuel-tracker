(() => {
'use strict';

/*
 * Fuel Tracker — core application
 *
 * Owns:
 * - shared helpers/state
 * - local cache
 * - Supabase sync
 * - vehicles
 * - fill records
 * - service records
 * - vehicle dashboard rendering
 *
 * Charts, Kuttabul fuel prices and startup live
 * in their own files.
 */

const FT = window.FuelTracker = window.FuelTracker || {};

const $ = id => document.getElementById(id);
const { buildCycles, fillType, newestFirst, purchaseCost, totals } = window.FuelFillCycles;

const CFG =
  window.FUEL_TRACKER_CONFIG || {};

const LEGACY_KEY =
  'fuelTracker.data.v2';

const OLD =
  'fuelTracker.entries.v1';

const LEGACY_OPS =
  'fuelTracker.pending.v1';


/* --------------------
   FORMATTERS / HELPERS
-------------------- */

const money =
  new Intl.NumberFormat(
    'en-AU',
    {
      style: 'currency',
      currency: 'AUD'
    }
  );

function num(n, d = 1) {
  return new Intl.NumberFormat(
    'en-AU',
    {
      minimumFractionDigits: d,
      maximumFractionDigits: d
    }
  ).format(n);
}

function parse(s, fallback) {
  try {
    return JSON.parse(s) || fallback;
  } catch {
    return fallback;
  }
}

function uid() {
  return (
    Date.now().toString(36) +
    Math.random()
      .toString(36)
      .slice(2, 9)
  );
}

function esc(s) {
  return String(s).replace(
    /[&<>"']/g,
    m => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    })[m]
  );
}

function today() {
  const d = new Date();
  const offset =
    d.getTimezoneOffset();

  return new Date(
    d - offset * 60000
  )
    .toISOString()
    .slice(0, 10);
}

function dateFmt(s) {
  return new Date(
    s + 'T00:00:00'
  ).toLocaleDateString(
    'en-AU',
    {
      day: 'numeric',
      month: 'short',
      year: 'numeric'
    }
  );
}


/* --------------------
   APPLICATION STATE
-------------------- */

const emptyData = () => ({ version: 2, vehicles: [] });
let data = emptyData();
let activeId = null;
let access = null;
let stateEpoch = 0;
let authCheck = 0;
let localRevision = 0;

/* --------------------
   SUPABASE CONFIG
-------------------- */

const configured =
  CFG.supabaseUrl &&
  CFG.supabasePublishableKey &&
  !CFG.supabaseUrl.includes(
    'YOUR-'
  );

const headers = {
  apikey:
    CFG.supabasePublishableKey,

  'Content-Type':
    'application/json',

  Prefer:
    'return=minimal'
};

const authClient = configured && window.FuelAuthClient ? new window.FuelAuthClient({
  url: CFG.supabaseUrl.replace(/\/$/, '') + '/auth/v1',
  headers: { apikey: CFG.supabasePublishableKey },
  storageKey: 'fuel-tracker-auth:' + CFG.supabaseUrl,
  autoRefreshToken: true,
  persistSession: true,
  detectSessionInUrl: false
}) : null;

const workspace = CFG.workspace || 'default';
const storageScope = uid => 'fuelTracker.private.v1:' + CFG.supabaseUrl + ':' + workspace + ':' + uid;
const authStatus = message => { $('authStatus').textContent = message; };

function setAccess(session, allowed, message) {
  const nextUser = allowed ? session.user.id : null;
  const previousUser = access?.userId ?? null;
  if (previousUser !== nextUser) {
    stateEpoch++;
    activeId = null;
    data = emptyData();
    for (const id of ['history', 'serviceReminder', 'vehicleGrid', 'fleetComparison']) $(id).replaceChildren();
    for (const id of ['vRego', 'vName']) $(id).textContent = '';
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    document.querySelectorAll('dialog form').forEach(form => form.reset());
    reset();
  }

  access = allowed ? { userId: nextUser, scope: storageScope(nextUser), token: session.access_token, epoch: stateEpoch } : null;
  if (allowed && previousUser !== nextUser) {
    const saved = parse(localStorage.getItem(access.scope + ':data'), emptyData());
    if (Array.isArray(saved.vehicles)) data = saved;
  }
  $('fuelSignIn').classList.toggle('hidden', allowed);
  $('fuelSignInForm').classList.toggle('hidden', Boolean(session));
  $('deniedSignOut').classList.toggle('hidden', !session || allowed);
  $('fuelSignedIn').classList.toggle('hidden', !allowed);
  $('privateVehicles').classList.toggle('hidden', !allowed);
  $('legacyBackup').classList.toggle('hidden', !allowed || ![LEGACY_KEY, OLD, LEGACY_OPS].some(key => localStorage.getItem(key)));
  authStatus(message);
  if (!allowed) status('Private records locked');
  if (previousUser !== nextUser || !allowed) {
    if ($('kuttabulDashboard').classList.contains('hidden')) picker();
  }
}

async function checkMembership(session) {
  const check = ++authCheck;
  if (!session?.user?.id || !session.access_token || session.user.is_anonymous) {
    setAccess(null, false, 'Sign in to see your shared vehicles and fills.');
    return;
  }
  const verifiedKey = storageScope(session.user.id) + ':verified';
  if (access && access.userId !== session.user.id) setAccess(session, false, 'Checking account access…');
  const params = new URLSearchParams({
    select: 'workspace', user_id: 'eq.' + session.user.id, workspace: 'eq.' + workspace, limit: '1'
  });

  try {
    const res = await fetch(base() + '/fuel_tracker_members?' + params, {
      headers: { apikey: CFG.supabasePublishableKey, Authorization: 'Bearer ' + session.access_token },
      cache: 'no-store'
    });
    if (check !== authCheck) return;
    if (!res.ok) {
      localStorage.removeItem(verifiedKey);
      setAccess(session, false, 'Could not verify Fuel Tracker access. Sign out and try again.');
      return;
    }
    const rows = await res.json();
    if (check !== authCheck) return;
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].workspace !== workspace) {
      localStorage.removeItem(verifiedKey);
      setAccess(session, false, 'This account is not on the Fuel Tracker access list.');
      return;
    }
    localStorage.setItem(verifiedKey, '1');
    setAccess(session, true, '');
    await sync();
  } catch (error) {
    if (check !== authCheck) return;
    const offline = error instanceof TypeError && localStorage.getItem(verifiedKey) === '1';
    setAccess(session, offline, 'Could not check access. Connect to the internet and try again.');
    if (offline) status('Offline cache', 'offline');
  }
}

function startAuth() {
  if (!authClient) {
    $('signInButton').disabled = true;
    authStatus('Private sync is not configured.');
    return;
  }

  authClient.onAuthStateChange((event, session) => {
    // Keep the async membership check outside the auth client's callback lock.
    setTimeout(() => { void checkMembership(session); }, 0);
  });

  $('fuelSignInForm').onsubmit = async event => {
    event.preventDefault();
    if ($('signInButton').disabled) return;
    const password = $('fuelPassword').value;
    $('fuelPassword').value = '';
    $('signInButton').disabled = true;
    authStatus('Signing in…');
    try {
      const { error } = await authClient.signInWithPassword({ email: $('fuelEmail').value.trim(), password });
      if (error) authStatus('Could not sign in. Check your details and try again.');
    } catch {
      authStatus('Could not sign in. Check your connection and try again.');
    } finally {
      $('signInButton').disabled = false;
    }
  };

  async function signOut() {
    ++authCheck;
    setAccess(null, false, 'Signing out…');
    $('signInButton').disabled = true;
    try {
      const { error } = await authClient.signOut({ scope: 'local' });
      if (error) throw error;
      authStatus('Signed out on this device.');
    } catch {
      // Drop the browser's saved session even if offline. Keep unsynced entries.
      localStorage.removeItem('fuel-tracker-auth:' + CFG.supabaseUrl);
      location.reload();
    } finally {
      $('signInButton').disabled = false;
    }
  }

  $('fuelSignOut').onclick = signOut;
  $('deniedSignOut').onclick = signOut;
  $('downloadLegacy').onclick = () => {
    if (!access) return;
    const backup = Object.fromEntries([LEGACY_KEY, OLD, LEGACY_OPS]
      .map(k => [k, parse(localStorage.getItem(k), null)]));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
    a.download = 'fuel-tracker-old-device-backup.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
}

async function reconnect() {
  if (!authClient) return;
  const { data: sessionData } = await authClient.getSession();
  await checkMembership(sessionData.session);
}

function base() {
  return (
    CFG.supabaseUrl
      .replace(/\/$/, '') +
    '/rest/v1'
  );
}


/* --------------------
   SHARED STATE HELPERS
-------------------- */

function active() {
  return data.vehicles.find(
    v => v.id === activeId
  );
}

function fills(v) {
  return (
    v &&
    Array.isArray(v.fills)
      ? v.fills
      : []
  );
}

function services(v) {
  return (
    v &&
    Array.isArray(v.services)
      ? v.services
      : []
  );
}

function cache() {
  if (access) localStorage.setItem(access.scope + ':data', JSON.stringify(data));
}

function status(s, kind = '') {
  $('sync').textContent = s;
  $('sync').className =
    'sync ' + kind;
}

function toast(s) {
  $('toast').textContent = s;

  $('toast')
    .classList
    .add('show');

  clearTimeout(toast.t);

  toast.t =
    setTimeout(
      () =>
        $('toast')
          .classList
          .remove('show'),
      1900
    );
}


/* --------------------
   SUPABASE API
-------------------- */

async function api(path, opt = {}, expected = access) {
  if (!expected || access?.epoch !== expected.epoch) throw new Error('Account changed');
  const r = await fetch(base() + path, {
    ...opt, cache: 'no-store',
    headers: { ...headers, Authorization: 'Bearer ' + access.token, ...opt.headers }
  });
  const body = await r.text();
  if (access?.epoch !== expected.epoch) throw new Error('Account changed');
  if (!r.ok) {
    const error = new Error('Sync request failed');
    error.status = r.status;
    throw error;
  }
  return body ? JSON.parse(body) : null;
}

async function send(op, expected) {
  return api(op.path, {
    method: op.method,
    body: op.body ? JSON.stringify(op.body) : undefined,
    headers: op.prefer ? { Prefer: op.prefer } : undefined
  }, expected);
}

function syncFailure(error, expected) {
  if (access?.epoch !== expected.epoch) return;
  if ([401, 403].includes(error.status)) {
    localStorage.removeItem(expected.scope + ':verified');
    ++authCheck;
    setAccess({user: {id: expected.userId}}, false, 'Your session needs to be verified again. Sign out and sign in.');
    return;
  }
  status(error instanceof TypeError ? 'Saved offline' : 'Sync needs attention', 'offline');
}

async function mutate(op) {
  const expected = access;
  if (!expected) return;
  localRevision++;
  const key = expected.scope + ':queue';
  const q = parse(localStorage.getItem(key), []);
  q.push(op);
  localStorage.setItem(key, JSON.stringify(q));
  cache();
  try {
    await flush(expected);
    if (access?.epoch === expected.epoch) status('Synced', 'online');
  } catch (error) {
    syncFailure(error, expected);
  }
}

const flushing = new Map();
function flush(expected) {
  if (!flushing.has(expected.epoch)) {
    const key = expected.scope + ':queue';
    const work = (async () => {
      let q = parse(localStorage.getItem(key), []);
      while (q.length) {
        await send(q[0], expected);
        q = parse(localStorage.getItem(key), []).slice(1);
        if (q.length) localStorage.setItem(key, JSON.stringify(q));
        else localStorage.removeItem(key);
      }
    })().finally(() => flushing.delete(expected.epoch));
    flushing.set(expected.epoch, work);
  }
  return flushing.get(expected.epoch);
}


/* --------------------
   FULL DATABASE SYNC
-------------------- */

async function allRows(path, expected) {
  const all = [];
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const page = await api(path + '&limit=' + size + '&offset=' + offset, {}, expected);
    if (!Array.isArray(page)) throw new Error('Incomplete sync response');
    all.push(...page);
    if (page.length < size) return all;
  }
}

let syncSequence = 0;
async function sync() {
  const expected = access;
  if (!expected) return;
  const sequence = ++syncSequence;
  status('Syncing…');

  try {
    await flush(expected);
    const revision = localRevision;

    const ws =
      encodeURIComponent(
        CFG.workspace ||
        'default'
      );

    const [
      vs,
      fs,
      ss
    ] =
      await Promise.all([
        allRows(
          `/vehicles?workspace=eq.${ws}` +
          `&select=id,rego,nickname` +
          `&order=created_at.asc,id.asc`, expected
        ),

        allRows(
          `/fill_ups?workspace=eq.${ws}` +
          `&select=id,vehicle_id,fill_date,distance_km,litres,price_per_litre,odometer_km,fill_type,created_at` +
          `&order=fill_date.desc,created_at.desc,id.desc`, expected
        ),

        allRows(
          `/service_entries?workspace=eq.${ws}` +
          `&select=id,vehicle_id,service_date,odometer_km,note,next_service_odometer_km,next_service_date` +
          `&order=service_date.desc,created_at.desc,id.desc`, expected
        )
      ]);

    if (access?.epoch !== expected.epoch || sequence !== syncSequence || revision !== localRevision) return;
    // Never treat an empty result as authorization to upload the old anonymous cache.
    if (parse(localStorage.getItem(expected.scope + ':queue'), []).length) return;
    data.vehicles =
      vs.map(v => ({
        id: v.id,

        rego:
          v.rego,

        nickname:
          v.nickname || '',

        fills:
          fs
            .filter(
              f =>
                f.vehicle_id ===
                v.id
            )
            .map(f => ({
              id:
                f.id,

              date:
                f.fill_date,

              fillType: f.fill_type,
              createdAt: new Date(f.created_at).toISOString(),

              distance:
                +f.distance_km,

              litres:
                +f.litres,

              price:
                +f.price_per_litre,

              odometer:
                f.odometer_km ==
                null
                  ? null
                  : +f.odometer_km
            })),

        services:
          ss
            .filter(
              s =>
                s.vehicle_id ===
                v.id
            )
            .map(s => ({
              id:
                s.id,

              date:
                s.service_date,

              odometer:
                +s.odometer_km,

              nextServiceOdometer: s.next_service_odometer_km == null ? null : +s.next_service_odometer_km,
              nextServiceDate: s.next_service_date || null,

              note:
                s.note || ''
            }))
      }));

    cache();
    if (active()) render();
    else if ($('kuttabulDashboard').classList.contains('hidden')) picker();

    status(
      'Synced',
      'online'
    );

  } catch (error) {
    syncFailure(error, expected);
  }
}


/* --------------------
   VEHICLE PICKER
-------------------- */


/* Rates use whole cycles; purchase totals use only the requested fills. */
function vehicleOverview(v, include = () => true) {
  const all = fills(v);
  const { cycles } = buildCycles(all);
  const result = totals(all.filter(include), cycles.filter(cycle => include(cycle.end)));
  for (const entry of [...all, ...services(v)]) {
    if (entry.odometer != null && entry.odometer !== '' && Number.isFinite(+entry.odometer) && +entry.odometer >= 0) {
      result.odometer = Math.max(result.odometer ?? 0, +entry.odometer);
    }
  }
  return { odometer: null, ...result };
}

function vehicleOverviewMarkup(v) {
  const info = vehicleOverview(v);
  return '<span class="vehicle-overview"><span>' + (info.use === null ? '— L/100 km' : num(info.use, 1) + ' L/100 km') + ' · ' + (info.rate === null ? '— /100 km' : money.format(info.rate) + '/100 km') + '</span><span>' + (info.odometer === null ? 'No odometer recorded' : 'Odo ' + num(info.odometer, 0) + ' km') + '</span></span>';
}

function renderFleetOverview() {
  const records = data.vehicles.map(v => ({ vehicle: v, ...vehicleOverview(v) }));
  const total = records.reduce((sum, r) => ({litres: sum.litres + r.litres, distance: sum.distance + r.distance, spend: sum.spend + r.spend, count: sum.count + r.count}), {litres:0,distance:0,spend:0,count:0});
  $('fleetSpend').textContent = money.format(total.spend);
  $('fleetLitres').textContent = num(total.litres, 2) + ' L';
  $('fleetDistance').textContent = num(total.distance, 1) + ' km';
  $('fleetCoverage').textContent = records.length + ' vehicle' + (records.length === 1 ? '' : 's') + ' · ' + total.count + ' recorded fill' + (total.count === 1 ? '' : 's') + ' · all time';
  const ranked = records.filter(r => r.rate !== null);
  if (ranked.length < 2) {
    $('fleetComparison').innerHTML = '<p class="muted">Complete fuel cycles for at least two vehicles to compare fuel costs.</p>';
    return;
  }
  // Compare to the displayed cent precision, and show every tied vehicle.
  const cents = ranked.map(r => Math.round(r.rate * 100));
  const low = Math.min(...cents), high = Math.max(...cents);
  const names = target => ranked.filter(r => Math.round(r.rate * 100) === target).map(r => esc(r.vehicle.rego + (r.vehicle.nickname ? ' · ' + r.vehicle.nickname : ''))).join(', ');
  const card = (label, target) => '<div><span>' + label + '</span><strong>' + money.format(target / 100) + '/100 km</strong><p>' + names(target) + '</p></div>';
  $('fleetComparison').innerHTML = low === high ? card('Equal recorded fuel cost', low) : card('Lowest fuel cost', low) + card('Highest fuel cost', high);
}

function picker() {
  renderFleetOverview();
  activeId = null;

  $('kuttabulDashboard').classList.add('hidden');

  $('dashboard')
    .classList
    .add('hidden');

  $('picker')
    .classList
    .remove('hidden');

  $('vehicleGrid').innerHTML = access ?
    data.vehicles
      .map(v => `
        <button
          class="vehicle-tile"
          data-id="${esc(v.id)}"
        >
          <span>🚙</span>

          <strong>
            ${esc(v.rego)}
          </strong>

          <span>
            ${esc(
              v.nickname ||
              'No nickname'
            )}
            ·
            ${fills(v).length}
            fills
          </span>

          ${vehicleOverviewMarkup(v)}

          ${serviceReminderMarkup(v, true)}

          <em>Open →</em>
        </button>
      `)
      .join('') +

    `
      <button
        class="vehicle-tile add-tile"
        data-add
      >
        <strong>
          ＋ Add vehicle
        </strong>

        <span>
          Set up another rego
        </span>
      </button>
    ` : '';
}


/* --------------------
   OPEN VEHICLE
-------------------- */

function openVehicle(id) {
  if (!access) return;
  activeId = id;

  const v = active();

  if (!v) {
    return picker();
  }

  $('picker')
    .classList
    .add('hidden');

  $('dashboard')
    .classList
    .remove('hidden');

  $('vRego').textContent =
    v.rego;

  $('vName').textContent =
    v.nickname ||
    'Vehicle dashboard';

  reset();
  render();

  scrollTo(0, 0);
}


/* --------------------
   VEHICLE DIALOG
-------------------- */

function dialog(v) {
  $('dialogTitle').textContent =
    v
      ? 'Vehicle settings'
      : 'Add vehicle';

  $('editId').value =
    v ? v.id : '';

  $('rego').value =
    v ? v.rego : '';

  $('nickname').value =
    v ? v.nickname : '';

  $('deleteVehicle')
    .classList
    .toggle(
      'hidden',
      !v
    );

  $('vDialog').showModal();
}


/* --------------------
   VEHICLE EVENTS
-------------------- */

$('vehicleGrid').onclick =
  e => {
    const b =
      e.target.closest(
        'button'
      );

    if (!b) {
      return;
    }

    b.dataset.add !== undefined
      ? dialog()
      : openVehicle(
          b.dataset.id
        );
  };

$('back').onclick =
  picker;

$('settings').onclick =
  () => dialog(active());

$('cancel').onclick =
  () =>
    $('vDialog').close();


/* --------------------
   SAVE VEHICLE
-------------------- */

$('vForm').onsubmit =
  async e => {
    e.preventDefault();
    if (!access) return;

    const rego =
      $('rego')
        .value
        .trim()
        .toUpperCase();

    const nickname =
      $('nickname')
        .value
        .trim();

    const id =
      $('editId').value;

    if (
      data.vehicles.some(
        v =>
          v.rego
            .toUpperCase() ===
            rego &&
          v.id !== id
      )
    ) {
      return alert(
        'That rego already exists.'
      );
    }

    let v;

    if (id) {
      v = active();

      v.rego =
        rego;

      v.nickname =
        nickname;

    } else {
      v = {
        id:
          uid(),

        rego,

        nickname,

        fills: [],

        services:
          []
      };

      data.vehicles.push(v);

      activeId =
        v.id;

    }

    await mutate({
      method:
        'POST',

      path:
        '/vehicles?on_conflict=id',

      body: {
        id:
          v.id,

        workspace:
          CFG.workspace ||
          'default',

        rego,

        nickname:
          nickname || null
      },

      prefer:
        'resolution=merge-duplicates,return=minimal'
    });

    $('vDialog').close();

    openVehicle(v.id);

    toast(
      id
        ? 'Vehicle updated'
        : 'Vehicle added'
    );
  };


/* --------------------
   DELETE VEHICLE
-------------------- */

$('deleteVehicle').onclick =
  async () => {
    const v = active();

    if (
      v &&
      confirm(
        `Delete ${v.rego} and all its fills and service records?`
      )
    ) {
      data.vehicles =
        data.vehicles.filter(
          x =>
            x.id !== v.id
        );

      await mutate({
        method:
          'DELETE',

        path:
          '/vehicles?id=eq.' +
          encodeURIComponent(
            v.id
          )
      });

      $('vDialog').close();

      picker();

      toast(
        'Vehicle deleted'
      );
    }
  };


/* --------------------
   FILL FORM
-------------------- */

const form = $('fillForm');
let editingFillId = null;

function draftFill(previous) {
  return {
    id: previous?.id || '',
    date: $('date').value,
    distance: $('distance').valueAsNumber,
    litres: $('litres').valueAsNumber,
    price: $('price').valueAsNumber,
    odometer: $('odo').value === '' ? null : $('odo').valueAsNumber,
    fillType: previous && fillType(previous) === null && $('fillType').value === 'full'
      ? null : $('fillType').value,
    createdAt: previous ? previous.createdAt : new Date().toISOString()
  };
}

function preview() {
  const fs = fills(active());
  const x = draftFill(fs.find(f => f.id === editingFillId));
  const ok = form.checkValidity();
  $('result').classList.toggle('show', ok);
  if (!ok) return;

  const { cycles } = buildCycles(editingFillId
    ? fs.map(f => f.id === editingFillId ? x : f)
    : [x, ...fs]);
  const cycle = cycles.find(c => c.end === x);
  const note = fillType(x) === 'partial'
    ? 'Partial fill: counts towards spend and litres, not a rate on its own.'
    : !cycle ? 'No completed cycle here. A full tank starts the next measured cycle.' : '';
  $('fillPreviewNote').textContent = note;
  $('fillPreviewNote').classList.toggle('hidden', !note);
  $('rUse').textContent = cycle ? num(cycle.use, 2) : '—';
  $('rRate').textContent = cycle?.rate != null ? money.format(cycle.rate) : '—';
  $('rCost').textContent = money.format(purchaseCost(x.litres, x.price));
}

form.addEventListener('input', preview);
$('fillType').addEventListener('change', preview);

function setFillMode(id) {
  editingFillId = id;
  $('fillTitle').textContent = id ? 'Edit fill' : 'Add a fill';
  $('saveFill').textContent = id ? 'Save changes' : 'Save fill';
  $('resetFill').textContent = id ? 'Cancel edit' : 'Reset';
}

function resetFields() {
  setFillMode(null);
  $('date').value = today();
  $('result').classList.remove('show');
}

function reset() {
  form.reset();
  resetFields();
}

// Run after the default browser reset; never call form.reset() from this handler.
form.onreset = () => setTimeout(resetFields, 0);

form.onsubmit = async e => {
  e.preventDefault();
  if (!form.reportValidity()) return;
  const v = active();
  if (!v) return;
  const previous = fills(v).find(f => f.id === editingFillId);
  const f = draftFill(previous);
  f.id ||= uid();

  const fields = {
    fill_date: f.date,
    distance_km: f.distance,
    litres: f.litres,
    price_per_litre: f.price,
    odometer_km: f.odometer,
    fill_type: fillType(f)
  };

  if (previous) {
    v.fills = v.fills.map(item => item.id === f.id ? f : item);
    await mutate({ method: 'PATCH', path: '/fill_ups?id=eq.' + encodeURIComponent(f.id), body: fields });
  } else {
    v.fills.unshift(f);
    await mutate({
      method: 'POST',
      path: '/fill_ups?on_conflict=id',
      body: { id: f.id, workspace: CFG.workspace || 'default', vehicle_id: v.id, created_at: f.createdAt, ...fields },
      prefer: 'resolution=ignore-duplicates,return=minimal'
    });
  }
  reset();
  render();
  toast(previous ? 'Fill updated' : 'Fill saved');
};

$('history').onclick = async e => {
  const v = active();
  if (!v) return;
  const edit = e.target.closest('[data-edit-fill]');
  if (edit) {
    const f = fills(v).find(x => x.id === edit.dataset.editFill);
    if (!f) return;
    setFillMode(f.id);
    $('fillType').value = fillType(f) || 'full';
    $('date').value = f.date;
    $('distance').value = f.distance;
    $('litres').value = f.litres;
    $('price').value = f.price;
    $('odo').value = f.odometer ?? '';
    preview();
    $('fillTitle').scrollIntoView({ block: 'start' });
    $('fillType').focus({ preventScroll: true });
    return;
  }

  const del = e.target.closest('[data-del]');
  if (!del || !confirm('Delete this fill? If it was between other fills, check the following fill’s recorded distance.')) return;
  v.fills = v.fills.filter(x => x.id !== del.dataset.del);
  if (editingFillId === del.dataset.del) reset();
  await mutate({ method: 'DELETE', path: '/fill_ups?id=eq.' + encodeURIComponent(del.dataset.del) });
  render();
  toast('Fill deleted');
};


/* --------------------
   CLEAR FILLS
-------------------- */

$('clear').onclick =
  async () => {
    const v =
      active();

    if (
      fills(v).length &&
      confirm(
        `Delete every fill for ${v.rego}?`
      )
    ) {
      v.fills = [];
      reset();

      await mutate({
        method:
          'DELETE',

        path:
          '/fill_ups?vehicle_id=eq.' +
          encodeURIComponent(
            v.id
          )
      });

      render();
    }
  };


/* --------------------
   SERVICE LOG
-------------------- */

const serviceForm =
  $('serviceForm');

$('addService').onclick =
  () => {
    serviceForm.reset();
    clearScheduleValidity();

    $('serviceDate').value =
      today();

    $('serviceOdo').value =
      '';

    $('serviceNote').value =
      '';

    $('serviceDialog')
      .showModal();
  };

$('cancelService').onclick =
  () => {
    $('serviceDialog')
      .close();
  };


/* --------------------
   SAVE SERVICE
-------------------- */

serviceForm.onsubmit =
  async e => {
    e.preventDefault();

    const v =
      active();

    if (!v) {
      return;
    }

    const date =
      $('serviceDate').value;

    const odo =
      +$('serviceOdo').value;

    const note =
      $('serviceNote')
        .value
        .trim();

    if (
      !date ||
      !Number.isFinite(odo) ||
      odo < 0
    ) {
      return serviceForm
        .reportValidity();
    }

    const nextServiceOdometer = $('nextServiceOdo').value === '' ? null : Number($('nextServiceOdo').value);
    const nextServiceDate = $('nextServiceDate').value || null;
    if (nextServiceOdometer !== null && (!Number.isFinite(nextServiceOdometer) || nextServiceOdometer <= odo)) {
      $('nextServiceOdo').setCustomValidity('Enter a target higher than the odometer at this service.');
      return serviceForm.reportValidity();
    }
    if (nextServiceDate && nextServiceDate <= date) {
      $('nextServiceDate').setCustomValidity('Choose a date after this service date.');
      return serviceForm.reportValidity();
    }

    const s = {
      id:
        uid(),

      date,

      odometer:
        odo,

      note,
      nextServiceOdometer,
      nextServiceDate
    };

    if (
      !Array.isArray(
        v.services
      )
    ) {
      v.services = [];
    }

    v.services.unshift(s);

    await mutate({
      method:
        'POST',

      path:
        '/service_entries',

      body: {
        id:
          s.id,

        workspace:
          CFG.workspace ||
          'default',

        vehicle_id:
          v.id,

        service_date:
          s.date,

        odometer_km:
          s.odometer,

        next_service_odometer_km: s.nextServiceOdometer ?? null,
        next_service_date: s.nextServiceDate || null,

        note:
          s.note || null
      }
    });

    $('serviceDialog')
      .close();

    serviceForm.reset();

    render();

    toast(
      'Service saved'
    );
  };


/* --------------------
   DELETE SERVICE
-------------------- */

$('serviceHistory').onclick =
  async e => {
    const b =
      e.target.closest(
        '[data-service-del]'
      );

    const v =
      active();

    if (
      b &&
      confirm(
        'Delete this service entry?'
      )
    ) {
      v.services =
        services(v).filter(
          x =>
            x.id !==
            b.dataset.serviceDel
        );

      await mutate({
        method:
          'DELETE',

        path:
          '/service_entries?id=eq.' +
          encodeURIComponent(
            b.dataset.serviceDel
          )
      });

      render();

      toast(
        'Service deleted'
      );
    }
  };


/* --------------------
   VEHICLE DASHBOARD
-------------------- */


let costPeriod = 'month';
function renderRunningCosts() {
  const v = active();
  if (!v) return;
  const end = today();
  const start = costPeriod === 'month' ? end.slice(0, 7) + '-01' : end.slice(0, 4) + '-01-01';
  const info = vehicleOverview(v, f => costPeriod === 'all' || (typeof f.date === 'string' && f.date >= start && f.date <= end));
  $('periodSpend').textContent = money.format(info.spend);
  $('periodLitres').textContent = num(info.litres, 2) + ' L';
  $('periodDistance').textContent = num(info.distance, 1) + ' km';
  $('periodEconomy').textContent = info.use === null ? '—' : num(info.use, 1) + ' L/100 km';
  $('periodFuelRate').textContent = info.rate === null ? '—' : money.format(info.rate) + '/100 km';
  $('costPeriodSummary').textContent = (costPeriod === 'all' ? 'All recorded fills' : dateFmt(start) + ' – ' + dateFmt(end)) + ' · ' + info.count + ' fill' + (info.count === 1 ? '' : 's') + (info.count ? '' : ' · No fills recorded for this period');
}
document.querySelectorAll('[data-cost-period]').forEach(button => {
  button.addEventListener('click', () => {
    costPeriod = button.dataset.costPeriod;
    document.querySelectorAll('[data-cost-period]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    renderRunningCosts();
  });
});

function render() {
  const v =
    active();

  if (!v) {
    return;
  }

  renderRunningCosts();

  const fs = newestFirst(fills(v));
  const { cycles, pending } = buildCycles(fs);
  const info = totals(fs, cycles);
  const t = { d: info.distance, l: info.litres, s: info.spend };
  const byEnd = new Map(cycles.map(cycle => [cycle.end.id, cycle]));
  const pendingIds = new Set(pending.map(fill => fill.id));
  const u = cycles.map(cycle => cycle.use);
  const r = u.slice(-3);

  const odos =
    fs
      .map(
        x => x.odometer
      )
      .filter(
        Number.isFinite
      );

  const set =
    (id, value) => {
      $(id).textContent =
        value;
    };

  set('avgUse', info.use === null ? '—' : num(info.use, 2));

  set(
    'rolling',

    r.length
      ? num(
          r.reduce(
            (a, b) =>
              a + b
          ) /
          r.length,
          2
        )
      : '—'
  );

  set(
    'best',

    u.length
      ? num(
          Math.min(...u),
          2
        )
      : '—'
  );

  set(
    'worst',

    u.length
      ? num(
          Math.max(...u),
          2
        )
      : '—'
  );

  set('avgRate', info.rate === null ? '—' : money.format(info.rate));

  set(
    'spend',
    money.format(t.s)
  );

  set(
    'avgPrice',

    t.l
      ? money.format(
          t.s / t.l
        ) + '/L'
      : '—'
  );

  set(
    'avgFill',

    fs.length
      ? money.format(
          t.s /
          fs.length
        )
      : '—'
  );

  set(
    'totalKm',
    num(t.d) + ' km'
  );

  set(
    'totalL',
    num(t.l, 2) + ' L'
  );

  set(
    'lastOdo',

    odos.length
      ? num(
          Math.max(...odos)
        ) + ' km'
      : '—'
  );

  set('costKm', info.rate === null ? '—' : money.format(info.rate / 100) + '/km');
  // Refresh an in-progress preview when a neighbouring fill changes.
  if ($('result').classList.contains('show')) preview();

  /* --------------------
     FILL HISTORY DISPLAY
  -------------------- */

  $('history').innerHTML =
    fs.length
      ? fs.map(
          x => `
            <article class="entry">

              <div class="entry-top">

                <div>
                  <strong>
                    ${dateFmt(
                      x.date
                    )}
                  </strong>

                  <div class="entry-main">
                    ${fillType(x) === 'partial'
                      ? pendingIds.has(x.id) ? 'Partial Fill · awaiting full tank' : 'Partial Fill'
                      : byEnd.has(x.id)
                        ? 'Full Tank · ' + num(byEnd.get(x.id).use, 2) + ' L/100 km'
                          + (byEnd.get(x.id).rate === null ? '' : ' · ' + money.format(byEnd.get(x.id).rate) + '/100 km')
                        : 'Full Tank · no measured cycle'}
                  </div>
                </div>

                <div class="fill-entry-actions">
                  <button class="secondary small" type="button" data-edit-fill="${esc(x.id)}">Edit</button>
                  <button class="del" type="button" data-del="${esc(x.id)}" aria-label="Delete fill">✕</button>
                </div>

              </div>

              <div class="entry-details">

                <span>
                  ${num(
                    x.distance
                  )} km
                </span>

                <span>
                  ${num(
                    x.litres,
                    2
                  )} L
                </span>

                <span>
                  ${money.format(
                    x.price
                  )}/L
                </span>

                <span>
                  ${money.format(
                    x.litres *
                    x.price
                  )} total
                </span>

                ${
                  x.odometer != null
                    ? `
                      <span>
                        Odo
                        ${num(
                          x.odometer
                        )} km
                      </span>
                    `
                    : ''
                }

              </div>

            </article>
          `
        ).join('')

      : `
          <div class="empty">
            No fills for this vehicle yet.
          </div>
        `;

  renderServices();

  /*
   * Vehicle chart is owned
   * by charts.js.
   */
  if (
    typeof FT.lineChart ===
    'function'
  ) {
    FT.lineChart(
      'chart',

      u,

      null,

      'Your trend appears after a completed fuel cycle'
    );
  }
}


/* --------------------
   SERVICE DISPLAY
-------------------- */

function renderServices() {
  const v =
    active();

  $('serviceReminder').innerHTML = serviceReminderMarkup(v);

  const ss =
    services(v)
      .slice()
      .sort(
        (a, b) => {
          const dateDiff =
            new Date(
              b.date +
              'T00:00:00Z'
            ) -
            new Date(
              a.date +
              'T00:00:00Z'
            );

          if (dateDiff) {
            return dateDiff;
          }

          return (
            (b.odometer || 0) -
            (a.odometer || 0)
          );
        }
      );

  if (!ss.length) {
    $('lastService')
      .textContent =
        'No services recorded yet.';

    $('serviceHistory')
      .innerHTML = `
        <div class="empty">
          No service history for this vehicle yet.
        </div>
      `;

    return;
  }

  const latest =
    ss[0];

  $('lastService').textContent =
    `Last serviced: ${dateFmt(
      latest.date
    )} · ` +
    `${num(
      latest.odometer
    )} km`;

  $('serviceHistory').innerHTML =
    ss.map(
      s => `
        <article class="entry">

          <div class="entry-top">

            <div>
              <strong>
                ${dateFmt(
                  s.date
                )}
              </strong>

              <div class="entry-main">
                ${num(
                  s.odometer
                )} km
              </div>
            </div>

            <button
              class="del"
              data-service-del="${esc(
                s.id
              )}"
              type="button"
            >
              ✕
            </button>

          </div>

          <div class="entry-details">${esc(serviceTargets(s))}</div>

          ${
            s.note
              ? `
                <div class="entry-details">
                  <span>
                    ${esc(
                      s.note
                    )}
                  </span>
                </div>
              `
              : ''
          }

        </article>
      `
    ).join('');
}



/* Service schedules belong to the latest service, including a blank schedule.
 * Older reminders never remain active after a newer service clears them. */
function latestService(v) {
  return services(v).slice().sort((a, b) =>
    String(b.date).localeCompare(String(a.date)) || (b.odometer || 0) - (a.odometer || 0)
  )[0];
}

function serviceTargets(s) {
  const parts = [];
  if (s.nextServiceOdometer != null) parts.push(num(s.nextServiceOdometer, 0) + ' km');
  if (s.nextServiceDate) parts.push(dateFmt(s.nextServiceDate));
  return parts.length ? 'Next service: ' + parts.join(' or ') + (parts.length > 1 ? ' · whichever comes first' : '') : 'No next service scheduled';
}

function serviceReminderMarkup(v, compact = false) {
  const s = latestService(v);
  if (!s || (s.nextServiceOdometer == null && !s.nextServiceDate)) {
    return '<span class="service-reminder muted">No next service scheduled</span>';
  }
  const readings = [...fills(v), ...services(v)].map(item => item.odometer).filter(n => n !== null && n !== undefined && Number.isFinite(+n) && +n >= 0).map(Number);
  const odometer = readings.length ? Math.max(...readings) : null;
  const remaining = s.nextServiceOdometer != null && odometer !== null ? s.nextServiceOdometer - odometer : null;
  const days = s.nextServiceDate ? Math.round((Date.parse(s.nextServiceDate + 'T00:00:00Z') - Date.parse(today() + 'T00:00:00Z')) / 86400000) : null;
  const due = (remaining !== null && remaining <= 0) || (days !== null && days <= 0);
  const parts = [];
  if (remaining !== null) parts.push(remaining < 0 ? num(-remaining, 0) + ' km overdue' : remaining === 0 ? 'Mileage target reached' : num(remaining, 0) + ' km remaining');
  else if (s.nextServiceOdometer != null) parts.push('Due at ' + num(s.nextServiceOdometer, 0) + ' km');
  if (days !== null) parts.push(days < 0 ? (-days) + ' day' + (days === -1 ? '' : 's') + ' overdue' : days === 0 ? 'Due today' : days + ' day' + (days === 1 ? '' : 's') + ' remaining');
  return '<span class="service-reminder' + (due ? ' service-due' : '') + '"><strong>' + (due ? '⚠ SERVICE DUE' : 'Next service') + '</strong><span>' + esc(parts.join(' · ')) + '</span>' + (compact ? '' : '<span>' + esc(serviceTargets(s)) + '</span>' + (remaining !== null ? '<small>Based on highest recorded odometer: ' + num(odometer, 0) + ' km. Update your odometer when recording a fill.</small>' : '')) + '</span>';
}

function clearScheduleValidity() {
  $('nextServiceOdo').setCustomValidity('');
  $('nextServiceDate').setCustomValidity('');
}
['nextServiceOdo', 'nextServiceDate', 'serviceDate', 'serviceOdo'].forEach(id => $(id).addEventListener('input', clearScheduleValidity));
$('serviceForm').addEventListener('reset', clearScheduleValidity);

$('serviceSixMonths').addEventListener('click', () => {
  const source = $('serviceDate').value;
  if (!source) { $('serviceDate').reportValidity(); return; }
  const [year, month, day] = source.split('-').map(Number);
  // Clamp month ends: 31 August + six months becomes the last day of February.
  const target = new Date(Date.UTC(year, month - 1 + 6, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  $('nextServiceDate').value = target.toISOString().slice(0, 10);
  clearScheduleValidity();
});

// Refresh reminders after midnight or returning to an app left open.
function refreshServiceReminders() {
  if (!$('dashboard').classList.contains('hidden')) { renderServices(); renderRunningCosts(); }
  document.querySelectorAll('.vehicle-tile[data-id]').forEach(tile => {
    const v = data.vehicles.find(item => item.id === tile.dataset.id);
    const reminder = tile.querySelector('.service-reminder');
    if (v && reminder) reminder.outerHTML = serviceReminderMarkup(v, true);
  });
}
window.addEventListener('focus', refreshServiceReminders);
setInterval(refreshServiceReminders, 60000);

/* --------------------
   PUBLIC INTERFACE
-------------------- */

/*
 * These are the deliberate
 * connections between files.
 *
 * Instead of every file dumping
 * random globals into window,
 * the other scripts use:
 *
 * window.FuelTracker
 */

FT.$ =
  $;

FT.CFG =
  CFG;

FT.money =
  money;

FT.num =
  num;

FT.esc =
  esc;

FT.today =
  today;

FT.dateFmt =
  dateFmt;

FT.active =
  active;

FT.fills =
  fills;

FT.services =
  services;

FT.picker =
  picker;

FT.openVehicle =
  openVehicle;

FT.render =
  render;

FT.sync = sync;
FT.startAuth = startAuth;
FT.reconnect = reconnect;

FT.reset =
  reset;

FT.isDashboardOpen =
  () =>
    !$('dashboard')
      .classList
      .contains('hidden');

})();
