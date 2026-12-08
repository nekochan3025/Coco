// What depends on the device: saving files, password checks for offline sign-in, and the Android plugins.
(() => {
const cap = globalThis.capacitorExports;
const native = cap.Capacitor.isNativePlatform();
const plugin = name => native ? cap.registerPlugin(name) : null;
const Filesystem = plugin('Filesystem');

const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const newSalt = () => b64(crypto.getRandomValues(new Uint8Array(16)));
// Only this slow, salted fingerprint of a password is kept on the device, never the password.
async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Uint8Array.from(atob(salt), c => c.charCodeAt(0)), iterations: 200000 }, key, 256));
}

// On Android: Documents/CocoLumberPOS/<name>. In a PC browser (testing): a normal download.
async function saveFile(name, text, type = 'application/json') {
  if (!native) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return 'Downloads/' + name;
  }
  const write = file => Filesystem.writeFile({ path: 'CocoLumberPOS/' + file, data: text, directory: 'DOCUMENTS', encoding: 'utf8', recursive: true })
    .then(() => 'Documents/CocoLumberPOS/' + file);
  // A file left by an earlier installation cannot be overwritten on newer Android: write beside it instead.
  return write(name).catch(() => write(name.replace(/(\.\w+)$/, `-${Date.now()}$1`)));
}

globalThis.Device = { native, saveFile, newSalt, hashPassword, App: plugin('App'), Updater: plugin('CapacitorUpdater') };
})();
