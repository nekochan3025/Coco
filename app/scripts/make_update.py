"""Publish an in-app update: zips app/www into ../update/ and writes latest.json.

Before running: raise APP_VERSION in www/app.js and "version" in package.json. Then commit and push `update/`.
The phone downloads it only when its version is lower; its data is not part of the update.
"""
import hashlib, json, pathlib, re, zipfile

app = pathlib.Path(__file__).resolve().parent.parent
www, out = app / 'www', app.parent / 'update'
version = re.search(r"APP_VERSION='([\d.]+)'", (www / 'app.js').read_text(encoding='utf-8')).group(1)
assert version == json.loads((app / 'package.json').read_text())['version'], 'app.js and package.json versions differ'

out.mkdir(exist_ok=True)
zip_path = out / f'cocopos-{version}.zip'
assert not zip_path.exists(), f'{zip_path.name} is already published: raise the version'
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in sorted(www.rglob('*')):
        if f.is_file():
            z.write(f, f.relative_to(www).as_posix())

(out / 'latest.json').write_text(json.dumps({
    'version': version,
    'url': f'https://cocopos.vercel.app/update/{zip_path.name}',
    'checksum': hashlib.sha256(zip_path.read_bytes()).hexdigest(),
}, indent=2) + '\n')
print('Update', version, 'ready in', out)
