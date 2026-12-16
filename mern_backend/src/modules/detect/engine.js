// Stack detection: turn one repository directory listing into the install /
// build / start commands a service most likely needs.
//
// Deliberately free of GitHub, Postgres and Express. The engine is handed a
// directory listing and two readers, so the whole thing is a pure async
// function over data — which is what makes `__tests__/detect.test.js` able to
// cover thirty stacks without a network. `routes.js` is the only part that
// knows where the listing came from.
//
// Two listings go in, not one. A monorepo keeps the lockfile at the repo root
// and the `package.json` in `apps/web`, so deciding the package manager from
// the service directory alone picks npm for every bun workspace in existence.

import {
  DEFAULT_NODE_PACKAGE_MANAGER,
  DOCKERFILE_NAMES,
  ECOSYSTEMS,
  NODE_ENTRY_FILES,
  NODE_FRAMEWORKS,
  NODE_PACKAGE_MANAGERS,
  PYTHON_ENTRY_CANDIDATES,
  PYTHON_INSTALLERS,
  STATIC_MARKERS,
} from './rules.js';

/**
 * A directory listing, wrapped so lookups are case-insensitive but the names
 * handed back are the repository's own.
 *
 * GitHub paths are case-sensitive, so a rule asking for `Dockerfile` must
 * still find a repo that spells it `dockerfile` — and must then read it under
 * the spelling that actually exists.
 */
export function listing(entries) {
  const byLower = new Map();
  for (const e of entries ?? []) {
    const name = String(e?.name ?? '');
    if (name === '') continue;
    byLower.set(name.toLowerCase(), { name, type: e.type === 'dir' ? 'dir' : 'file' });
  }
  return {
    /** The repository's own spelling of `name`, or null when absent. */
    find(name) {
      return byLower.get(String(name).toLowerCase())?.name ?? null;
    },
    has(name) {
      return byLower.has(String(name).toLowerCase());
    },
    isDir(name) {
      return byLower.get(String(name).toLowerCase())?.type === 'dir';
    },
    /** First name from `names` that exists, in the caller's priority order. */
    firstOf(names) {
      for (const n of names ?? []) {
        const hit = this.find(n);
        if (hit) return hit;
      }
      return null;
    },
    matching(re) {
      return [...byLower.values()].filter((e) => re.test(e.name)).map((e) => e.name);
    },
    names() {
      return [...byLower.values()].map((e) => e.name).sort();
    },
    get size() {
      return byLower.size;
    },
  };
}

/** Nested lookup that tolerates a missing parent — `deps.react` on `{}`. */
function depVersion(pkg, name) {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = pkg?.[field];
    if (block && typeof block === 'object' && name in block) return String(block[name]);
  }
  return null;
}

function parseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ node --- */

/**
 * Which package manager to install with.
 *
 * `packageManager` wins over a lockfile because corepack treats it as binding:
 * a repo declaring `pnpm@9` with a stale `package-lock.json` still has to be
 * installed with pnpm. The service directory beats the repo root so a
 * standalone package inside a monorepo can opt out of the workspace manager.
 */
function resolvePackageManager({ pkg, files, rootFiles, signals }) {
  const declared = String(pkg?.packageManager ?? '').trim();
  if (declared !== '') {
    const id = declared.split('@')[0].trim().toLowerCase();
    const hit = NODE_PACKAGE_MANAGERS.find((p) => p.id === id);
    if (hit) {
      signals.push(`package.json "packageManager": ${declared}`);
      return hit;
    }
  }

  for (const [scope, list] of [['', files], [' (repo root)', rootFiles]]) {
    for (const pm of NODE_PACKAGE_MANAGERS) {
      const lock = list.firstOf(pm.lockfiles);
      if (lock) {
        signals.push(`${lock}${scope}`);
        return pm;
      }
    }
  }

  signals.push('no lockfile — defaulting to npm');
  return DEFAULT_NODE_PACKAGE_MANAGER;
}

function resolveNodeFramework({ pkg, files, signals }) {
  for (const fw of NODE_FRAMEWORKS) {
    for (const dep of fw.deps) {
      const version = depVersion(pkg, dep);
      if (version !== null) {
        signals.push(`dependency ${dep}@${version}`);
        return fw;
      }
    }
    const config = files.firstOf(fw.configFiles);
    if (config) {
      signals.push(config);
      return fw;
    }
  }
  return null;
}

function detectNode({ pkg, pkgSource, files, rootFiles, signals, warnings }) {
  const pm = resolvePackageManager({ pkg, files, rootFiles, signals });
  const framework = resolveNodeFramework({ pkg, files, signals });
  const scripts = (pkg?.scripts && typeof pkg.scripts === 'object') ? pkg.scripts : {};

  if (pkgSource === 'root') {
    warnings.push(
      'No package.json in this root directory — the commands below come from the'
      + ' one at the repository root. Check the root directory if that is not what you meant.',
    );
  }

  const buildCommand = typeof scripts.build === 'string' && scripts.build.trim() !== ''
    ? pm.run('build')
    : null;
  if (buildCommand) signals.push('scripts.build');

  // Priority for the long-running process: an explicit `start` script, then the
  // framework's own convention, then the file the package actually points at.
  // `dev` is never used — it is a watcher, and running one in production is the
  // single most common reason a deploy looks healthy and serves nothing.
  let startCommand = null;
  let startConfidence = 'low';
  if (typeof scripts.start === 'string' && scripts.start.trim() !== '') {
    startCommand = pm.run('start');
    startConfidence = 'high';
    signals.push('scripts.start');
  } else if (framework?.fallbackStart) {
    startCommand = framework.fallbackStart;
    startConfidence = 'medium';
  } else {
    const main = typeof pkg?.main === 'string' ? pkg.main.trim() : '';
    const entry = main !== '' ? main : files.firstOf(NODE_ENTRY_FILES);
    if (entry) {
      startCommand = `node ${entry}`;
      startConfidence = main !== '' ? 'medium' : 'low';
      signals.push(main !== '' ? `package.json "main": ${main}` : `entry file ${entry}`);
    }
  }

  // A frontend has no start command of its own — the host serves the build
  // output. Saying so beats inventing `node index.js` for a Vite app.
  if (framework?.serves === 'frontend' && startConfidence === 'low') {
    startCommand = null;
  }

  if (typeof scripts.migrate === 'string' && scripts.migrate.trim() !== '') {
    signals.push('scripts.migrate');
  }

  // Not read, only reported: a workspace root means the install must run from
  // there, which is a thing the user has to decide, not us.
  if (Array.isArray(pkg?.workspaces) || pkg?.workspaces?.packages) {
    warnings.push('This package declares workspaces — the install may need to run from the repository root.');
  }

  return {
    ecosystem: 'node',
    ecosystemLabel: 'Node.js',
    runtime: 'node',
    packageManager: pm.id,
    framework: framework?.id ?? null,
    frameworkLabel: framework?.label ?? null,
    frameworkPreset: framework?.preset ?? '',
    serves: framework?.serves ?? null,
    commands: {
      installCommand: pm.install,
      buildCommand,
      startCommand,
      preDeployCommand: typeof scripts.migrate === 'string' && scripts.migrate.trim() !== ''
        ? pm.run('migrate')
        : null,
    },
    outputDirectory: framework ? framework.outputDirectory : null,
    confidence: startConfidence === 'high' || framework ? 'high' : 'medium',
  };
}

/* ---------------------------------------------------------------- python --- */

/** Reads the dependency names out of whichever manifest the project uses. */
async function pythonDependencyText({ files, readText }) {
  const parts = [];
  for (const name of ['requirements.txt', 'pyproject.toml', 'Pipfile', 'requirements/base.txt']) {
    const found = files.find(name);
    if (!found) continue;
    const text = await readText(found);
    if (text) parts.push(text);
  }
  return parts.join('\n').toLowerCase();
}

/**
 * Django's project package is only discoverable from `manage.py`, which carries
 * it in the `DJANGO_SETTINGS_MODULE` default. Reading one file beats listing
 * every directory looking for a `wsgi.py`.
 */
function djangoPackage(manageText) {
  const m = /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(String(manageText ?? ''));
  return m ? m[1].split('.')[0] : null;
}

async function detectPython({ files, readText, signals, warnings }) {
  const installer = PYTHON_INSTALLERS.find((i) => files.firstOf(i.files) !== null);
  const manifest = installer ? files.firstOf(installer.files) : null;
  if (manifest) signals.push(manifest);

  const deps = await pythonDependencyText({ files, readText });
  const hasDep = (name) => deps.includes(name);

  let framework = null;
  let frameworkLabel = null;
  let buildCommand = null;
  let preDeployCommand = null;
  let startCommand = null;
  let confidence = 'medium';

  const manage = files.find('manage.py');
  if (manage && hasDep('django')) {
    const pkg = djangoPackage(await readText(manage));
    framework = 'django';
    frameworkLabel = 'Django';
    signals.push('manage.py + django');
    if (hasDep('djangorestframework')) signals.push('Django REST Framework dependency');
    buildCommand = 'python manage.py collectstatic --noinput';
    preDeployCommand = 'python manage.py migrate --noinput';
    if (pkg) {
      startCommand = `gunicorn ${pkg}.wsgi:application --bind 0.0.0.0:$PORT`;
      signals.push(`DJANGO_SETTINGS_MODULE → ${pkg}`);
      confidence = 'high';
    } else {
      // Guessing a package name here would produce a command that fails at
      // boot with a traceback nobody reads. Leave it blank and say why.
      warnings.push(
        'Django detected but the settings module could not be read from manage.py —'
        + ' set the start command to `gunicorn <project>.wsgi:application --bind 0.0.0.0:$PORT`.',
      );
      confidence = 'low';
    }
  } else if (hasDep('fastapi') || hasDep('uvicorn')) {
    framework = 'fastapi';
    frameworkLabel = hasDep('fastapi') ? 'FastAPI' : 'ASGI (uvicorn)';
    const entry = PYTHON_ENTRY_CANDIDATES.find((c) => files.has(c.file));
    const target = entry ? `${entry.module}:app` : 'main:app';
    if (entry) signals.push(entry.file);
    startCommand = `uvicorn ${target} --host 0.0.0.0 --port $PORT`;
    confidence = entry ? 'high' : 'low';
    if (!entry) {
      warnings.push('No main.py/app.py found — check the module path in the start command.');
    }
  } else if (hasDep('flask') || hasDep('gunicorn')) {
    framework = 'flask';
    frameworkLabel = hasDep('flask') ? 'Flask' : 'WSGI (gunicorn)';
    const entry = PYTHON_ENTRY_CANDIDATES.find((c) => files.has(c.file));
    const target = entry ? `${entry.module}:app` : 'app:app';
    if (entry) signals.push(entry.file);
    startCommand = `gunicorn ${target} --bind 0.0.0.0:$PORT`;
    confidence = entry ? 'high' : 'low';
  } else if (files.has('streamlit_app.py') || hasDep('streamlit')) {
    framework = 'streamlit';
    frameworkLabel = 'Streamlit';
    const entry = files.firstOf(['streamlit_app.py', 'app.py', 'main.py']) ?? 'app.py';
    startCommand = `streamlit run ${entry} --server.port $PORT --server.address 0.0.0.0`;
    confidence = 'high';
  }

  return {
    ecosystem: 'python',
    ecosystemLabel: 'Python',
    runtime: 'python',
    packageManager: installer?.id ?? null,
    framework,
    frameworkLabel,
    frameworkPreset: '',
    serves: 'backend',
    commands: {
      installCommand: installer?.install ?? null,
      buildCommand,
      startCommand,
      preDeployCommand,
    },
    outputDirectory: null,
    confidence,
  };
}

/* ----------------------------------------------------- other ecosystems --- */

/** `module github.com/me/thing` → `thing`, which is what `go build -o` should name. */
function goBinaryName(goModText) {
  const m = /^\s*module\s+(\S+)/m.exec(String(goModText ?? ''));
  if (!m) return null;
  const last = m[1].replace(/\/+$/, '').split('/').pop();
  return last && /^[\w.-]+$/.test(last) ? last : null;
}

/** The `name` under Cargo.toml's `[package]`, which is the binary's name. */
function cargoBinaryName(cargoText) {
  const pkgBlock = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(String(cargoText ?? ''));
  const m = /^\s*name\s*=\s*"([^"]+)"/m.exec(pkgBlock?.[1] ?? '');
  return m ? m[1] : null;
}

async function detectOther({ eco, files, readText, signals, warnings }) {
  const manifest = files.firstOf(eco.manifests)
    ?? (eco.manifestGlob ? files.matching(eco.manifestGlob)[0] ?? null : null);
  if (manifest) signals.push(manifest);

  let { build, start } = eco;
  let framework = null;
  let frameworkLabel = null;
  let preDeployCommand = null;
  let confidence = 'medium';

  if (eco.id === 'go' && manifest) {
    const name = goBinaryName(await readText(manifest));
    if (name) {
      build = `go build -o ${name} .`;
      start = `./${name}`;
      signals.push(`module name → ${name}`);
      confidence = 'high';
    }
  }

  if (eco.id === 'rust' && manifest) {
    const name = cargoBinaryName(await readText(manifest));
    if (name) {
      start = `./target/release/${name}`;
      signals.push(`package name → ${name}`);
      confidence = 'high';
    }
  }

  if (eco.id === 'ruby') {
    if (files.has('bin/rails') || files.isDir('app')) {
      framework = 'rails';
      frameworkLabel = 'Rails';
      build = 'bundle exec rake assets:precompile';
      preDeployCommand = 'bundle exec rake db:migrate';
      start = 'bundle exec rails server -b 0.0.0.0 -p $PORT';
      confidence = 'high';
      signals.push('Rails layout');
    }
  }

  if (eco.id === 'php' && files.has('artisan')) {
    framework = 'laravel';
    frameworkLabel = 'Laravel';
    preDeployCommand = 'php artisan migrate --force';
    start = 'php artisan serve --host 0.0.0.0 --port $PORT';
    confidence = 'high';
    signals.push('artisan');
  }

  if (start && start.includes('*')) {
    warnings.push(
      `The start command contains a glob (\`${start}\`) — it only works in a shell that expands it.`
      + ' Replace the wildcard with the real artefact name.',
    );
  }

  return {
    ecosystem: eco.id,
    ecosystemLabel: eco.label,
    runtime: eco.runtime,
    packageManager: null,
    framework,
    frameworkLabel,
    frameworkPreset: '',
    serves: 'backend',
    commands: {
      installCommand: eco.install,
      buildCommand: build,
      startCommand: start,
      preDeployCommand,
    },
    outputDirectory: null,
    confidence,
  };
}

/* ------------------------------------------------------------------ main --- */

const EMPTY = {
  ecosystem: null,
  ecosystemLabel: null,
  runtime: null,
  packageManager: null,
  framework: null,
  frameworkLabel: null,
  frameworkPreset: '',
  serves: null,
  commands: { installCommand: null, buildCommand: null, startCommand: null, preDeployCommand: null },
  outputDirectory: null,
  confidence: 'low',
};

/**
 * Detects the stack in one repository directory.
 *
 * @param {object} input
 * @param {Array<{name:string,type:string}>} input.entries     listing of the service's root directory
 * @param {Array<{name:string,type:string}>} [input.rootEntries] listing of the REPOSITORY root; defaults to `entries`
 * @param {(name:string)=>Promise<string|null>} input.readText  reads a file from the service directory
 * @param {(name:string)=>Promise<string|null>} [input.readRootText] reads a file from the repository root
 * @returns {Promise<object>} detection result — see `docs/06-command-detection.md`
 */
export async function detectStack({ entries, rootEntries, readText, readRootText }) {
  const files = listing(entries);
  const rootFiles = rootEntries ? listing(rootEntries) : files;
  const readRoot = readRootText ?? readText;

  const signals = [];
  const warnings = [];

  const dockerfile = files.firstOf(DOCKERFILE_NAMES);
  if (dockerfile) signals.push(dockerfile);

  let result = null;

  // Node first: a `package.json` is the strongest single signal there is, and
  // a polyglot repo (a Python API with a JS build step, say) is far more often
  // deployed as the Node app that owns the directory.
  const pkgName = files.find('package.json');
  const rootPkgName = pkgName ? null : rootFiles.find('package.json');
  if (pkgName || rootPkgName) {
    const pkg = parseJson(pkgName ? await readText(pkgName) : await readRoot(rootPkgName));
    if (pkg) {
      signals.push(pkgName ? 'package.json' : 'package.json (repo root)');
      result = detectNode({
        pkg,
        pkgSource: pkgName ? 'service' : 'root',
        files,
        rootFiles,
        signals,
        warnings,
      });
    } else if (pkgName) {
      warnings.push('package.json could not be parsed — it may be malformed or larger than 1 MB.');
    }
  }

  if (!result && PYTHON_INSTALLERS.some((i) => files.firstOf(i.files) !== null)) {
    result = await detectPython({ files, readText, signals, warnings });
  }

  if (!result) {
    const eco = ECOSYSTEMS.find(
      (e) => files.firstOf(e.manifests) !== null
        || (e.manifestGlob && files.matching(e.manifestGlob).length > 0),
    );
    if (eco) result = await detectOther({ eco, files, readText, signals, warnings });
  }

  // A directory holding an index.html and no manifest is already built. The
  // honest answer is "nothing to run", not a guessed npm script.
  if (!result && files.firstOf(STATIC_MARKERS)) {
    signals.push(files.firstOf(STATIC_MARKERS));
    result = {
      ...EMPTY,
      ecosystem: 'static',
      ecosystemLabel: 'Static site',
      runtime: 'docker',
      serves: 'frontend',
      outputDirectory: '.',
      confidence: 'medium',
    };
  }

  // A Dockerfile is the fallback rather than the first check: when a stack was
  // also detected the native commands are more useful, and the Dockerfile is
  // reported alongside so the UI can offer the Docker runtime instead.
  if (!result && dockerfile) {
    result = {
      ...EMPTY,
      ecosystem: 'docker',
      ecosystemLabel: 'Docker',
      runtime: 'docker',
      serves: 'backend',
      confidence: 'medium',
    };
    warnings.push('Only a Dockerfile was found — the image\'s own ENTRYPOINT/CMD runs the service, so no commands are needed.');
  }

  if (!result) {
    result = { ...EMPTY };
    warnings.push(
      files.size === 0
        ? 'That directory is empty.'
        : 'No recognised manifest (package.json, requirements.txt, go.mod, …) in that directory.'
          + ' Check the root directory, or enter the commands by hand.',
    );
  }

  return {
    ...result,
    detected: result.ecosystem !== null,
    dockerfile: dockerfile ?? null,
    signals,
    warnings,
    files: files.names().slice(0, 60),
  };
}
