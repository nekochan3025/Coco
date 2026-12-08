// Everything that needs the internet: signing in, the first copy of the data, and Approve & upload.
(() => {
// The publishable key is meant to be public: row level security in the database decides what each login may see or do.
const sb = window.supabase.createClient('https://marlzpbglhdblacmmvbv.supabase.co', 'sb_publishable_oOa6lE06rDp7U_ZFZIs21Q_bEZ9ZUzA');
// People sign in with a username; the database account behind it is <username>@cocopos.app. An address with "@" signs in as typed.
const AUTH_DOMAIN = 'cocopos.app';
const fail = m => { throw new Error(m); };
const within = (promise, ms) => Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error('The internet is too slow or not working.')), ms))]);
const NOT_READY = 'The database is not ready for the app yet. Run the new database script in Supabase first.';

// Online: the cloud decides, and the device remembers the account. Offline: the remembered account decides.
async function signIn(typed, password) {
  const login = typed.trim().toLowerCase();
  const saved = (await Store.accounts()).find(a => a.logins.includes(login));
  if (navigator.onLine) {
    let res = null;
    try { res = await within(sb.auth.signInWithPassword({ email: login.includes('@') ? login : login + '@' + AUTH_DOMAIN, password }), 8000); } catch { }
    const status = res?.error?.status;
    if (status >= 400 && status < 500) fail(res.error.message === 'Invalid login credentials' ? 'Wrong username or password.' : res.error.message);
    if (res && !res.error) {
      const user = res.data.user;
      const { data: prof, error } = await within(sb.from('profiles').select('email,role,username').eq('id', user.id).maybeSingle(), 8000);
      if (error) fail('Could not load your account: ' + error.message);
      if (!prof || prof.role === 'pending') {
        await Store.deleteAccount(user.id);
        await signOut();
        fail(prof ? 'Your account is waiting for administrator approval.' : 'Your account is not set up yet. Please contact the administrator.');
      }
      const salt = Device.newSalt();
      const account = {
        id: user.id, email: prof.email || user.email, role: prof.role, name: prof.username || prof.email || user.email,
        logins: [...new Set([login, prof.username, prof.email || user.email].filter(Boolean).map(x => x.toLowerCase()))],
        salt, hash: await Device.hashPassword(password, salt),
      };
      await Store.saveAccount(account);
      return { ...account, online: true };
    }
  }
  if (!saved) fail('This account has not signed in on this device yet. Connect to the internet and sign in once.');
  if (await Device.hashPassword(password, saved.salt) !== saved.hash) fail('Wrong username or password.');
  return { ...saved, online: false };
}

const signOut = () => within(sb.auth.signOut({ scope: 'local' }), 4000).catch(() => { });

async function signUp(username, password, contact) {
  const res = await within(sb.auth.signUp({ email: username + '@' + AUTH_DOMAIN, password, options: { data: { username, contact_email: contact } } }), 10000);
  if (res.error) fail(/already/i.test(res.error.message) ? 'That username is already taken.' : res.error.message);
  await signOut();
}

async function hasSession(userId) {
  const { data } = await sb.auth.getSession();
  return data.session?.user?.id === userId;
}

async function fetchAll(table, order) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select('*').order(order, { ascending: true }).order('id').range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function version() {
  const { data, error } = await sb.from('sync_state').select('version').single();
  if (error) fail(['42P01', 'PGRST205'].includes(error.code) ? NOT_READY : error.message);
  return Number(data.version);
}

// The first copy of the cloud data. Repeated if someone changed the cloud while it was being read.
async function download() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await version();
    const [products, categories, movements, sales] = await Promise.all(
      [['products', 'created_at'], ['categories', 'created_at'], ['movements', 'created_at'], ['sales', 'created_at']].map(([t, o]) => fetchAll(t, o)));
    if (await version() === before) return { state: Core.fromCloud({ products, categories, movements, sales }), base: before };
  }
  fail('The cloud data kept changing while copying. Stop using the website, then try again.');
}

async function upload(batch, { batchId, base, unacked }) {
  const { ids, ...rows } = batch;
  const { data, error } = await within(sb.rpc('upload_batch', { p_batch: batchId, p_base: base, p_unacked: unacked, ...rows }), 60000);
  if (error) fail(error.code === 'PGRST202' ? NOT_READY : error.message);
  return Number(data);
}

async function profiles() {
  const { data, error } = await within(sb.from('profiles').select('*'), 10000);
  if (error) fail(error.message);
  return data;
}

async function setRole(id, role) {
  const { error } = await within(sb.rpc('set_user_role', { p_id: id, p_role: role }), 10000);
  if (error) fail(error.message);
}

// Pick up a role change made by an Admin. Returns null when it cannot be checked.
async function currentRole(userId) {
  if (!navigator.onLine || !await hasSession(userId)) return null;
  const { data, error } = await within(sb.from('profiles').select('role').eq('id', userId).maybeSingle(), 8000);
  return error || !data ? null : data.role;
}

globalThis.Cloud = { signIn, signOut, signUp, hasSession, download, upload, profiles, setRole, currentRole };
})();
