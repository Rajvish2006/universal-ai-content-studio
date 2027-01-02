import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.cwd(), 'node_modules');

function safeRemove(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  let bytes = 0;
  const stat = fs.lstatSync(targetPath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      bytes += safeRemove(path.join(targetPath, entry.name));
    }
    try {
      fs.rmdirSync(targetPath);
    } catch {
      // ignore non-empty or read-only dir
    }
  } else {
    try {
      bytes += stat.size;
      fs.unlinkSync(targetPath);
    } catch {
      // ignore read-only or vanished file
    }
  }
  return bytes;
}

function removeByPredicate(dir, predicate) {
  let removed = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { removed, bytes };
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(fullPath, entry.name)) {
        try {
          const stat = fs.statSync(fullPath);
          fs.unlinkSync(fullPath);
          removed += 1;
          bytes += stat.size;
        } catch {
          // ignore read-only or vanished files
        }
      }
    }
  }
  return { removed, bytes };
}

function main() {
  if (!fs.existsSync(root)) return;

  let savedBytes = 0;

  // 1. Remove all source map files from node_modules.
  const maps = removeByPredicate(root, (_full, name) => name.endsWith('.map'));
  savedBytes += maps.bytes;

  // 2. Remove better-sqlite3 C source tree and non-matching platform prebuilds.
  // Keep both glibc and musl prebuilds on Linux for container portability.
  savedBytes += safeRemove(path.join(root, 'better-sqlite3', 'deps'));
  const prebuildsDir = path.join(root, 'better-sqlite3', 'prebuilds');
  if (fs.existsSync(prebuildsDir)) {
    const allowed = new Set([`${process.platform}-${process.arch}.node`]);
    if (process.platform === 'linux') {
      allowed.add(`linuxmusl-${process.arch}.node`);
    }
    for (const entry of fs.readdirSync(prebuildsDir)) {
      if (entry.endsWith('.node') && !allowed.has(entry)) {
        savedBytes += safeRemove(path.join(prebuildsDir, entry));
      }
    }
  }

  // 3. Remove unused @firebase/firestore build targets (this app uses browser ESM/CJS only).
  const firestoreDist = path.join(root, '@firebase', 'firestore', 'dist');
  if (fs.existsSync(firestoreDist)) {
    savedBytes += safeRemove(path.join(firestoreDist, 'intermediate'));
    savedBytes += safeRemove(path.join(firestoreDist, 'lite'));
    for (const entry of fs.readdirSync(firestoreDist)) {
      if (
        entry.includes('.rn.') ||
        entry.includes('.node.') ||
        entry.startsWith('pipelines.') ||
        entry === 'pipelines_extra_lib.txt'
      ) {
        savedBytes += safeRemove(path.join(firestoreDist, entry));
      }
    }
  }

  // 4. Remove unused @firebase/auth platform builds (app uses browser ESM only).
  const authDist = path.join(root, '@firebase', 'auth', 'dist');
  for (const sub of [
    'web-extension-esm',
    'web-extension-cjs',
    'cordova',
    'rn',
    'node',
    'node-esm',
    'browser-cjs',
    'test',
  ]) {
    savedBytes += safeRemove(path.join(authDist, sub));
  }

  // 5. Remove unused Firebase client SDK sub-packages (app imports app/auth/firestore/storage only).
  const unusedFirebaseScopes = [
    'crashlytics',
    'database',
    'database-compat',
    'data-connect',
    'ai',
    'messaging',
    'messaging-compat',
  ];
  for (const pkg of unusedFirebaseScopes) {
    savedBytes += safeRemove(path.join(root, '@firebase', pkg));
  }
  const firebaseDir = path.join(root, 'firebase');
  if (fs.existsSync(firebaseDir)) {
    for (const entry of fs.readdirSync(firebaseDir)) {
      if (
        entry === 'compat' ||
        entry === 'crashlytics' ||
        entry === 'database' ||
        entry === 'messaging' ||
        entry === 'data-connect' ||
        entry === 'ai' ||
        entry === 'firebase-compat.js' ||
        entry.includes('-compat.js') ||
        entry === 'firebase-firestore-pipelines.js' ||
        entry === 'firebase-database.js' ||
        entry === 'firebase-messaging.js' ||
        entry === 'firebase-analytics.js' ||
        entry === 'firebase-functions.js' ||
        entry === 'firebase-performance.js' ||
        entry === 'firebase-remote-config.js'
      ) {
        savedBytes += safeRemove(path.join(firebaseDir, entry));
      }
    }
  }

  // 6. Remove unused lucide-react TypeScript declaration bundles (frontend is JSX).
  savedBytes += safeRemove(path.join(root, 'lucide-react', 'dynamicIconImports.d.ts'));
  const lucideDist = path.join(root, 'lucide-react', 'dist');
  if (fs.existsSync(lucideDist)) {
    for (const entry of fs.readdirSync(lucideDist)) {
      if (entry.endsWith('.d.ts')) {
        savedBytes += safeRemove(path.join(lucideDist, entry));
      }
    }
  }

  // 7. Remove unused React DOM UMD bundles and Vite dev pre-bundle cache.
  savedBytes += safeRemove(path.join(root, 'react-dom', 'umd'));
  savedBytes += safeRemove(path.join(root, '.vite'));

  // 8. Remove non-runtime markdown docs and test/doc/example/benchmark folders inside node_modules.
  const docs = removeByPredicate(root, (_full, name) => {
    const low = name.toLowerCase();
    return low.endsWith('.md') || low.endsWith('.markdown');
  });
  savedBytes += docs.bytes;

  const noiseDirs = new Set([
    'test',
    'tests',
    '__tests__',
    'docs',
    'doc',
    'example',
    'examples',
    'benchmark',
    'benchmarks',
  ]);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(current, entry.name);
      if (noiseDirs.has(entry.name.toLowerCase())) {
        savedBytes += safeRemove(fullPath);
      } else {
        stack.push(fullPath);
      }
    }
  }

  if (savedBytes > 0) {
    const mb = (savedBytes / (1024 * 1024)).toFixed(1);
    const mapNote = maps.removed > 0 ? `, including ${maps.removed} source map(s)` : '';
    console.log(`Pruned ${mb} MB of unused files from node_modules${mapNote}.`);
  }
}

main();
