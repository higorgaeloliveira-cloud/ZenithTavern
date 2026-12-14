import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const MAX_FILE = 256 * 1024;
const MAX_RESULTS = 200;
const MAX_SEARCH_ENTRIES = 3000;
const MAX_COMPARE_FILES = 2000;
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'coverage', '.cache']);
// userdata and backups hold the player's chats, lorebooks and settings. They are only readable when the client says a
// self-hosted model is connected (allowPrivate); with a paid API what Kimi reads would be sent to the provider.
const PRIVATE_DIRS = new Set(['userdata', 'backups']);
const PRIVATE_MESSAGE = 'PRIVATE_BLOCKED: userdata and backups hold private data (chats, lorebooks, settings). Kimi only reads them when a self-hosted model is connected.';
const SECRET_NAME = /(^|\/)(\.env(\..*)?|secrets?([._-].*)?|credentials?([._-].*)?|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx))$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TEXT_EXT = new Set(['.js','.mjs','.cjs','.ts','.tsx','.jsx','.json','.md','.txt','.css','.html','.htm','.yml','.yaml','.toml','.ini','.xml','.svg','.sh','.bat','.cmd','.ps1','.py','.c','.h','.cpp','.hpp','.rs','.go','.java','.sql','.log']);

/** True when the request says a self-hosted model is connected (the client decides; the default is no). */
const wantsPrivate = (req) => req.body?.allowPrivate === true || req.query?.allowPrivate === '1';

function userRoot(req) {
    const root = req.user?.directories?.root;
    if (!root) throw new Error('User data directory is unavailable.');
    return root;
}
function repoFile(req) { return path.join(userRoot(req), 'zenith-kimi', 'github-repositories.json'); }
function repos(req) {
    try {
        const data = JSON.parse(fs.readFileSync(repoFile(req), 'utf8'));
        return Array.isArray(data.repositories) ? data.repositories.filter(x => REPO_RE.test(x)) : [];
    } catch { return []; }
}
function saveRepos(req, list) {
    const file = repoFile(req);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ repositories: [...new Set(list)].sort() }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
}
function cleanText(text) {
    return String(text)
        .replace(/(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)(\s*[:=]\s*)(["']?)[^\s"',;}]+/gi, '$1$2[REDACTED]')
        .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]')
        .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_API_KEY]');
}
function safeRelative(raw, allowPrivate = false) {
    if (typeof raw !== 'string' || (raw !== '' && !raw.trim()) || raw.includes('\\') || path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw new Error('Use a relative path inside the ZenithTavern folder.');
    const normalized = path.posix.normalize(raw);
    if (raw.split('/').some(p => p === '..' || p.startsWith('.')) || normalized === '..' || normalized.startsWith('../') || normalized.split('/').some(p => p === '..' || p.startsWith('.'))) throw new Error('That path is not allowed.');
    if (SECRET_NAME.test('/' + normalized)) throw new Error('This file is excluded because it may contain credentials.');
    const parts = normalized.split('/');
    if (parts.some(p => SKIP.has(p))) throw new Error('That folder is not available to Kimi.');
    if (!allowPrivate && parts.some(p => PRIVATE_DIRS.has(p))) throw new Error(PRIVATE_MESSAGE);
    return normalized === '.' ? '' : normalized;
}
async function resolveInside(raw, allowDirectory = false, allowPrivate = false) {
    const rel = safeRelative(raw, allowPrivate);
    const root = await fs.promises.realpath(ROOT);
    const candidate = await fs.promises.realpath(path.resolve(root, rel));
    if (candidate !== root && !candidate.startsWith(root + path.sep)) throw new Error('That path resolves outside the ZenithTavern installation.');
    // a link inside the installation must not lead into a private folder either
    const relReal = path.relative(root, candidate).split(path.sep);
    if (!allowPrivate && relReal.some(p => PRIVATE_DIRS.has(p))) throw new Error(PRIVATE_MESSAGE);
    const stat = await fs.promises.stat(candidate);
    if (!allowDirectory && !stat.isFile()) throw new Error('That path is not a file.');
    if (allowDirectory && !stat.isDirectory() && !stat.isFile()) throw new Error('Unsupported filesystem entry.');
    return { candidate, stat, rel };
}
function isReadableFile(file, allowPrivate = false) {
    const ext = path.extname(file).toLowerCase();
    return (TEXT_EXT.has(ext) || (allowPrivate && ext === '.jsonl')) && !SECRET_NAME.test('/' + file.replaceAll(path.sep, '/'));
}
async function listTree(dir, prefix = '', depth = 0, out = [], limit = MAX_RESULTS, allowPrivate = false) {
    if (depth > 8 || out.length >= limit) return out;
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        if (out.length >= limit || entry.name.startsWith('.') || SKIP.has(entry.name) || (!allowPrivate && PRIVATE_DIRS.has(entry.name))) continue;
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (SECRET_NAME.test('/' + rel)) continue;
        if (entry.isDirectory()) {
            out.push({ path: rel, type: 'directory' });
            await listTree(path.join(dir, entry.name), rel, depth + 1, out, limit, allowPrivate);
        } else if (entry.isFile() && isReadableFile(rel, allowPrivate)) {
            out.push({ path: rel, type: 'file' });
        }
    }
    return out;
}
async function comparableFiles() {
    const root = await fs.promises.realpath(ROOT);
    const files = [];
    async function walk(dir, prefix = '', depth = 0) {
        if (depth > 12 || files.length >= MAX_COMPARE_FILES) return;
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (files.length >= MAX_COMPARE_FILES) break;
            if (entry.name.startsWith('.') || SKIP.has(entry.name) || PRIVATE_DIRS.has(entry.name)) continue;
            const rel = prefix ? prefix + '/' + entry.name : entry.name;
            if (SECRET_NAME.test('/' + rel)) continue;
            if (entry.isDirectory()) {
                await walk(path.join(dir, entry.name), rel, depth + 1);
            } else if (entry.isFile() && isReadableFile(rel)) {
                try {
                    const full = path.join(dir, entry.name);
                    const stat = await fs.promises.stat(full);
                    if (stat.size > MAX_FILE) continue;
                    const content = await fs.promises.readFile(full);
                    if (content.includes(0)) continue;
                    // a git blob id is sha1("blob <size>" + NUL + content)
                    const header = Buffer.from('blob ' + content.length + '\0');
                    const sha = createHash('sha1').update(header).update(content).digest('hex');
                    files.push({ path: rel, sha, size: content.length });
                } catch { /* skip unreadable files */ }
            }
        }
    }
    await walk(root);
    return { files, truncated: files.length >= MAX_COMPARE_FILES };
}
function error(response, err, status = 400) {
    response.status(status).json({ error: String(err?.message || err).slice(0, 300) });
}

export function setupKimiProject(router) {
    router.get('/kimi/project/tree', async (req, res) => {
        try {
            const allow = wantsPrivate(req);
            const { candidate, stat, rel } = await resolveInside(req.query.path || '', true, allow);
            if (stat.isFile()) return res.json({ path: rel, type: 'file' });
            const entries = await fs.promises.readdir(candidate, { withFileTypes: true });
            const items = [];
            for (const e of entries) {
                if (e.name.startsWith('.') || SKIP.has(e.name) || (!allow && PRIVATE_DIRS.has(e.name))) continue;
                const child = rel ? rel + '/' + e.name : e.name;
                if (SECRET_NAME.test('/' + child)) continue;
                if (e.isDirectory()) items.push({ path: child, type: 'directory' });
                else if (e.isFile() && isReadableFile(child, allow)) items.push({ path: child, type: 'file' });
            }
            res.json({ root: 'ZenithTavern installation', path: rel || '.', entries: items.slice(0, MAX_RESULTS), privateAccess: allow });
        } catch (e) { error(res, e); }
    });
    router.post('/kimi/project/read', async (req, res) => {
        try {
            const allow = wantsPrivate(req);
            const { candidate, stat, rel } = await resolveInside(req.body?.path, false, allow);
            if (!isReadableFile(rel, allow)) throw new Error('This file type is not available to Kimi.');
            if (stat.size > MAX_FILE) throw new Error('File exceeds the 256 KB read limit.');
            const text = await fs.promises.readFile(candidate, 'utf8');
            if (text.includes('\u0000')) throw new Error('Binary files cannot be read.');
            res.json({ path: rel, content: cleanText(text), truncated: false });
        } catch (e) { error(res, e); }
    });
    router.post('/kimi/project/search', async (req, res) => {
        try {
            const allow = wantsPrivate(req);
            const query = String(req.body?.query || '').trim().slice(0, 120);
            if (query.length < 2) throw new Error('Search needs at least two characters.');
            const root = await fs.promises.realpath(ROOT);
            const files = await listTree(root, '', 0, [], MAX_SEARCH_ENTRIES, allow);
            const matches = [];
            for (const item of files) {
                if (item.type !== 'file' || matches.length >= 50) continue;
                const full = path.join(root, ...item.path.split('/'));
                try {
                    const stat = await fs.promises.stat(full);
                    if (stat.size > MAX_FILE) continue;
                    const content = await fs.promises.readFile(full, 'utf8');
                    if (content.includes('\u0000')) continue;
                    const lines = cleanText(content).split(/\r?\n/);
                    lines.forEach((line, i) => { if (line.toLowerCase().includes(query.toLowerCase()) && matches.length < 50) matches.push({ path: item.path, line: i + 1, text: line.slice(0, 300) }); });
                } catch { /* skip unreadable entries */ }
            }
            res.json({ query, matches, privateAccess: allow });
        } catch (e) { error(res, e); }
    });
    router.post('/kimi/project/github/compare', async (req, res) => {
        try {
            const repo = String(req.body?.repository || '');
            if (!repos(req).some(x => x.toLowerCase() === repo.toLowerCase())) throw new Error('Add this repository to Kimi trusted repositories first.');
            if (!REPO_RE.test(repo) || repo.includes('..')) throw new Error('Invalid repository.');
            const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ZenithTavern-Kimi' };
            const base = 'https://api.github.com/repos/' + repo.split('/').map(encodeURIComponent).join('/');
            const repoResponse = await fetch(base, { headers });
            if (!repoResponse.ok) throw new Error('GitHub repository lookup failed: HTTP ' + repoResponse.status);
            const repoInfo = await repoResponse.json();
            const branch = String(repoInfo.default_branch || 'main');
            const treeResponse = await fetch(base + '/git/trees/' + encodeURIComponent(branch) + '?recursive=1', { headers });
            if (!treeResponse.ok) throw new Error('GitHub tree lookup failed: HTTP ' + treeResponse.status);
            const treeData = await treeResponse.json();
            if (!Array.isArray(treeData.tree)) throw new Error('GitHub did not return a file tree.');
            const remote = new Map(treeData.tree
                .filter(x => x.type === 'blob' && typeof x.path === 'string' && x.size <= MAX_FILE && isReadableFile(x.path) && !x.path.split('/').some(part => part.startsWith('.') || SKIP.has(part) || PRIVATE_DIRS.has(part)) && !SECRET_NAME.test('/' + x.path))
                .map(x => [x.path, x.sha]));
            const localResult = await comparableFiles();
            const local = new Map(localResult.files.map(x => [x.path, x.sha]));
            const changed = [], localOnly = [], remoteOnly = [];
            for (const [file, sha] of local) {
                if (!remote.has(file)) localOnly.push(file);
                else if (remote.get(file) !== sha) changed.push(file);
            }
            for (const file of remote.keys()) if (!local.has(file)) remoteOnly.push(file);
            res.json({
                repository: repo, branch,
                counts: { local: local.size, remote: remote.size, changed: changed.length, localOnly: localOnly.length, remoteOnly: remoteOnly.length },
                changed: changed.slice(0, 40), localOnly: localOnly.slice(0, 40), remoteOnly: remoteOnly.slice(0, 40),
                truncated: localResult.truncated || Boolean(treeData.truncated),
                note: 'Read-only Git blob SHA comparison; excluded files and oversized/binary files are not compared.'
            });
        } catch (e) { error(res, e, 502); }
    });
    router.get('/kimi/project/github', (req, res) => res.json({ repositories: repos(req) }));
    router.post('/kimi/project/github', (req, res) => {
        const repo = String(req.body?.repository || '').trim();
        if (!REPO_RE.test(repo) || repo.includes('..')) return error(res, new Error('Enter a repository as owner/name.'));
        const list = repos(req);
        if (!list.includes(repo)) list.push(repo);
        saveRepos(req, list);
        res.json({ repositories: repos(req) });
    });
    router.delete('/kimi/project/github/:owner/:repo', (req, res) => {
        const repo = req.params.owner + '/' + req.params.repo;
        saveRepos(req, repos(req).filter(x => x.toLowerCase() !== repo.toLowerCase()));
        res.json({ repositories: repos(req) });
    });
    router.post('/kimi/project/github/read', async (req, res) => {
        try {
            const repo = String(req.body?.repository || '');
            const file = String(req.body?.path || '');
            if (!repos(req).some(x => x.toLowerCase() === repo.toLowerCase())) throw new Error('Add this repository to Kimi trusted repositories first.');
            if (!REPO_RE.test(repo) || repo.includes('..')) throw new Error('Invalid repository.');
            const rel = safeRelative(file, true);
            if (!rel || !isReadableFile(rel) || SECRET_NAME.test('/' + rel)) throw new Error('This file is not available to Kimi.');
            const url = 'https://api.github.com/repos/' + repo.split('/').map(encodeURIComponent).join('/') + '/contents/' + rel.split('/').map(encodeURIComponent).join('/');
            const response = await fetch(url, { headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ZenithTavern-Kimi' } });
            if (!response.ok) throw new Error(response.status === 404 ? 'GitHub file not found or repository is private.' : 'GitHub read failed: HTTP ' + response.status);
            const data = await response.json();
            if (Array.isArray(data) || data.type !== 'file' || data.size > MAX_FILE || data.encoding !== 'base64') throw new Error('Only text files up to 256 KB can be read.');
            const content = Buffer.from(data.content.replace(/\s/g, ''), 'base64').toString('utf8');
            if (content.includes('\u0000')) throw new Error('Binary files cannot be read.');
            res.json({ repository: repo, path: rel, content: cleanText(content), url: data.html_url });
        } catch (e) { error(res, e); }
    });
}
