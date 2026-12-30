"""Rebuild the downloadable extension and its version file from extension/.

Run after every change in extension/ (and raise "version" in manifest.json first):
    python scripts/build-extension.py
"""
import json
import os
import shutil
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'extension')
OUT = os.path.join(ROOT, 'public')

# The shared look (colours, font, icons) is edited in public/ui/ and copied from there
shutil.copytree(os.path.join(OUT, 'ui'), os.path.join(SRC, 'ui'), dirs_exist_ok=True)

with open(os.path.join(SRC, 'manifest.json'), encoding='utf-8') as f:
    version = json.load(f)['version']

count = 0
with zipfile.ZipFile(os.path.join(OUT, 'sharink-extension.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
    for folder, _, names in os.walk(SRC):
        for name in sorted(names):
            path = os.path.join(folder, name)
            z.write(path, os.path.relpath(path, SRC).replace(os.sep, '/'))
            count += 1

with open(os.path.join(OUT, 'extension.json'), 'w', encoding='utf-8', newline='\n') as f:
    json.dump({'version': version}, f)
    f.write('\n')

print(f'extension {version}: {count} files')
