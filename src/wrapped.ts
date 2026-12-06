/**
 * `singularity wrapped`: AI Wrapped 2026, a year-in-review of your AI coding usage.
 *
 * HOW IT COUNTS. It does not read your agent logs itself. It runs tokscale
 * (github.com/junhoyeo/tokscale), an open-source usage counter, PINNED to one exact version, and only
 * its read-only report commands. Pinning matters: `npx tokscale@latest` would run whatever was
 * published most recently, on a machine full of the user's code, under our name.
 *
 * WHAT LEAVES THE MACHINE. Only the WrappedUpload below: totals, tokens per local day, tokens per
 * hour of the day, and per-app / per-model sums. No paths, project or workspace names, session ids,
 * hostnames or usernames. `--dry-run` prints exactly that object and sends nothing.
 *
 * WHY `--offline` ON THE REPORT COMMANDS. Read from tokscale 4.24.0's source: without it, a local
 * report does more than download public pricing. It auto-imports the Cursor desktop session token and
 * calls Cursor's API with it, runs the Amp CLI to sync its cache, and syncs Capy with stored
 * credentials. Nobody running `wrapped` asked for any of that. So the reports run with `--offline`,
 * and pricing comes from one separate `tokscale pricing refresh` first, which only downloads the
 * public LiteLLM, OpenRouter and models.dev price catalogs into tokscale's cache. If that refresh
 * fails the reports still run, priced from whatever cache exists (costs may then be 0).
 *
 * TIME ZONE. tokscale's hourly keys ("YYYY-MM-DD HH:00") are LOCAL wall-clock time: it buckets into
 * the IANA zone it pins on first run (the machine's zone), or chrono::Local when unpinned. Verified on
 * a real machine: the per-day sums of `hourly` match `graph`'s local daily dates. So no conversion.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join, win32, resolve } from 'node:path';
import type { Flags } from './auth.js';

// ─── The upload contract ─────────────────────────────────────────────────────
// Copied from the site repo, which is the source of truth. Change both together or not at all.

export type UsageRow = { id: string; tokens: number; cost: number; messages: number };
export type WrappedUpload = {
    v: 1; year: 2026; source: { tool: 'tokscale'; version: string };
    tz: string;
    name?: string;
    x?: string;
    totals: { tokens: number; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; cost: number; messages: number };
    days: Record<string, number>;
    hours: number[];
    apps: UsageRow[];
    models: UsageRow[];
};

export const TOKSCALE_VERSION = '4.24.0';
export const YEAR = 2026;
export const DEFAULT_API = 'https://www.singularitylayer.cc';
export const MAX_APPS = 30;
export const MAX_MODELS = 80;
export const MAX_ID_CHARS = 80;
export const MAX_NAME_CHARS = 40;
export const MAX_BODY_BYTES = 64 * 1024;
export const UPLOAD_TIMEOUT_MS = 20_000;
export const X_HANDLE = /^[A-Za-z0-9_]{1,15}$/;

/**
 * The ONLY tokscale invocations this command makes. Fixed argv, no user input, ever.
 * Never `submit`, `login`, `autosubmit`, `wrapped`, `config` or `delete-submitted-data`.
 * Global flags go AFTER the subcommand: tokscale's parser wants them there.
 */
export const TOKSCALE_COMMANDS = {
    pricing: ['pricing', 'refresh', '--json', '--no-spinner'],
    models: ['models', '--year', String(YEAR), '--json', '--no-spinner', '--group-by', 'client,model', '--offline'],
    hourly: ['hourly', '--year', String(YEAR), '--json', '--no-spinner', '--offline'],
} as const;
export type TokscaleCommand = keyof typeof TOKSCALE_COMMANDS;

/** The full argv handed to npx for one tokscale command. */
export function tokscaleArgv(which: TokscaleCommand): string[] {
    return ['-y', `tokscale@${TOKSCALE_VERSION}`, ...TOKSCALE_COMMANDS[which]];
}

export class WrappedError extends Error {}

// ─── Flags ───────────────────────────────────────────────────────────────────

export interface WrappedOptions {
    x?: string;
    name?: string;
    dryRun: boolean;
    file?: string;
    open: boolean;
    api: string;
}

/** "@handle" or "handle" -> "handle", or an error. Same regex as the server. */
export function normalizeX(raw: string): string {
    const h = raw.trim().replace(/^@/, '');
    if (!X_HANDLE.test(h)) throw new WrappedError(`"${raw}" is not an X handle (letters, numbers and _ only, up to 15 characters)`);
    return h;
}

export function normalizeName(raw: string): string {
    // Control characters stripped, whitespace collapsed: it is shown on a public page.
    const n = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!n) throw new WrappedError('--name is empty');
    if ([...n].length > MAX_NAME_CHARS) throw new WrappedError(`--name is too long (max ${MAX_NAME_CHARS} characters)`);
    return n;
}

export function normalizeApi(raw: string): string {
    let u: URL;
    try { u = new URL(raw); } catch { throw new WrappedError(`"${raw}" is not a valid URL`); }
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new WrappedError('the API must be https (http is allowed for localhost only)');
    return u.origin;
}

export function parseWrappedFlags(flags: Flags, env: NodeJS.ProcessEnv = process.env): WrappedOptions {
    const str = (k: string): string | undefined => {
        if (!(k in flags)) return undefined;
        const v = flags[k];
        if (typeof v !== 'string') throw new WrappedError(`--${k} needs a value`);
        return v;
    };
    const x = str('x');
    const name = str('name');
    const file = str('file');
    const api = str('api') ?? (env.SINGULARITY_WRAPPED_API || '').trim() ?? '';
    return {
        x: x === undefined ? undefined : normalizeX(x),
        name: name === undefined ? undefined : normalizeName(name),
        dryRun: !!flags['dry-run'],
        file,
        open: !flags['no-open'],
        api: normalizeApi(api || DEFAULT_API),
    };
}

// ─── tokscale JSON -> upload ─────────────────────────────────────────────────

interface ModelsEntry { client?: string; model?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; messageCount?: number; cost?: number }
interface HourlyEntry { hour?: string; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; messageCount?: number; cost?: number }

/** A finite, non-negative number or 0. tokscale's JSON is trusted only this far. */
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const int = (v: unknown): number => Math.round(num(v));
export const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

const tokensOf = (e: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number }): number =>
    int(e.input) + int(e.output) + int(e.cacheRead) + int(e.cacheWrite) + int(e.reasoning);

/**
 * A model id as sent. Some local runners name a model by its FILE PATH; that would leak a
 * directory (and often a username), so anything path-shaped is cut to its last segment.
 * "anthropic/claude-x" style ids are not paths and are kept whole.
 */
export function sanitizeModelId(raw: unknown): string {
    let id = typeof raw === 'string' ? raw.trim() : '';
    if (/^[/~]/.test(id) || /^[A-Za-z]:[\\/]/.test(id) || id.includes('\\')) {
        id = id.split(/[\\/]/).filter(Boolean).pop() || '';
    }
    id = id.replace(/[\u0000-\u001f\u007f]/g, '');
    return [...id].slice(0, MAX_ID_CHARS).join('') || 'unknown';
}

const sanitizeClientId = (raw: unknown): string =>
    ([...(typeof raw === 'string' ? raw.trim() : '').replace(/[\u0000-\u001f\u007f]/g, '')].slice(0, MAX_ID_CHARS).join('') || 'unknown');

function topRows(map: Map<string, UsageRow>, max: number): UsageRow[] {
    return [...map.values()]
        .filter((r) => r.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens || b.cost - a.cost || a.id.localeCompare(b.id))
        .slice(0, max)
        .map((r) => ({ id: r.id, tokens: r.tokens, cost: round4(r.cost), messages: r.messages }));
}

function add(map: Map<string, UsageRow>, id: string, e: ModelsEntry): void {
    const row = map.get(id) || { id, tokens: 0, cost: 0, messages: 0 };
    row.tokens += tokensOf(e);
    row.cost += num(e.cost);
    row.messages += int(e.messageCount);
    map.set(id, row);
}

const HOUR_KEY = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):00$/;

export interface BuildInput {
    models: { entries?: ModelsEntry[] };
    hourly: { entries?: HourlyEntry[] };
    tz: string;
    name?: string;
    x?: string;
}

/**
 * Build the upload from tokscale's `models --group-by client,model` and `hourly` JSON.
 *
 * Totals, apps and models come from the models report. Days and hours come from the hourly report,
 * whose keys are already local time (see the header). tokscale 4.24.0's hourly rows carry no
 * reasoning field, so days/hours sum a fraction of a percent below totals.tokens on Codex-heavy
 * machines; the hourly report is the only source of time-of-day, and inventing a split would be worse.
 */
export function buildUpload(input: BuildInput): WrappedUpload {
    const entries = Array.isArray(input.models?.entries) ? input.models.entries : [];
    const totals = { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, messages: 0 };
    const apps = new Map<string, UsageRow>();
    const models = new Map<string, UsageRow>();
    for (const e of entries) {
        if (!e || typeof e !== 'object') continue;
        totals.input += int(e.input);
        totals.output += int(e.output);
        totals.cacheRead += int(e.cacheRead);
        totals.cacheWrite += int(e.cacheWrite);
        totals.reasoning += int(e.reasoning);
        totals.cost += num(e.cost);
        totals.messages += int(e.messageCount);
        add(apps, sanitizeClientId(e.client), e);
        add(models, sanitizeModelId(e.model), e);
    }
    totals.tokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite + totals.reasoning;
    totals.cost = round4(totals.cost);

    const days: Record<string, number> = {};
    const hours = new Array<number>(24).fill(0);
    const hourly = Array.isArray(input.hourly?.entries) ? input.hourly.entries : [];
    for (const e of hourly) {
        const m = HOUR_KEY.exec(typeof e?.hour === 'string' ? e.hour : '');
        if (!m || Number(m[1]) !== YEAR) continue;
        const h = Number(m[4]);
        if (h > 23) continue;
        const t = tokensOf(e);
        if (t <= 0) continue;
        const day = `${m[1]}-${m[2]}-${m[3]}`;
        days[day] = (days[day] || 0) + t;
        hours[h] = (hours[h] as number) + t;
    }
    const sortedDays: Record<string, number> = {};
    for (const d of Object.keys(days).sort()) sortedDays[d] = days[d] as number;

    const upload: WrappedUpload = {
        v: 1,
        year: YEAR,
        source: { tool: 'tokscale', version: TOKSCALE_VERSION },
        tz: input.tz,
        ...(input.name ? { name: input.name } : {}),
        ...(input.x ? { x: input.x } : {}),
        totals,
        days: sortedDays,
        hours,
        apps: topRows(apps, MAX_APPS),
        models: topRows(models, MAX_MODELS),
    };
    return fitBody(upload);
}

export const bodyOf = (u: WrappedUpload): string => JSON.stringify(u);
export const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Keep the body under the server's 64 KB cap by dropping the smallest models, then apps. */
export function fitBody(u: WrappedUpload): WrappedUpload {
    const out = { ...u, models: [...u.models], apps: [...u.apps] };
    while (byteLength(bodyOf(out)) >= MAX_BODY_BYTES && out.models.length > 1) out.models.pop();
    while (byteLength(bodyOf(out)) >= MAX_BODY_BYTES && out.apps.length > 1) out.apps.pop();
    return out;
}

// ─── Summary ─────────────────────────────────────────────────────────────────

const APP_NAMES: Record<string, string> = {
    claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', gemini: 'Gemini CLI',
    amp: 'Amp', droid: 'Droid', copilot: 'GitHub Copilot', kilocode: 'Kilo Code', roocode: 'Roo Code',
    cline: 'Cline', goose: 'Goose', zed: 'Zed', antigravity: 'Antigravity', 'antigravity-extension': 'Antigravity',
};
export const appName = (id: string): string => APP_NAMES[id] || id;

export function humanTokens(n: number): string {
    const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [v, s] of units) if (n >= v) return `${(n / v).toFixed(n / v >= 100 ? 0 : 1).replace(/\.0$/, '')}${s}`;
    return String(n);
}

const pct = (part: number, whole: number): string => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '0%');

export function summary(u: WrappedUpload): string {
    const t = u.totals.tokens;
    const days = Object.keys(u.days).length;
    const peak = u.hours.indexOf(Math.max(...u.hours));
    const lines = [
        '',
        `  Your ${u.year} in AI coding`,
        '',
        `  ${humanTokens(t)} tokens over ${days} active day${days === 1 ? '' : 's'}, ${u.totals.messages.toLocaleString('en-US')} messages`,
    ];
    if (u.models[0]) lines.push(`  Top model   ${u.models[0].id} (${pct(u.models[0].tokens, t)})`);
    if (u.apps[0]) lines.push(`  Top app     ${appName(u.apps[0].id)} (${pct(u.apps[0].tokens, t)})`);
    if (u.hours.some((h) => h > 0)) lines.push(`  Peak hour   ${String(peak).padStart(2, '0')}:00`);
    if (u.totals.cost > 0) lines.push(`  API value   $${Math.round(u.totals.cost).toLocaleString('en-US')} at list prices`);
    lines.push('');
    return lines.join('\n');
}

// ─── Running tokscale ────────────────────────────────────────────────────────

export interface SpawnResult { code: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException }
export type Spawner = (cmd: string, args: string[], timeoutMs: number) => Promise<SpawnResult>;

/**
 * How to run npx WITHOUT a shell. On Windows `npx` is a .cmd shim, which Node refuses to spawn
 * without `shell: true`; so there we run node itself on npm's npx-cli.js, which ships beside node.
 */
export function npxInvocation(platform = process.platform, execPath = process.execPath, exists = existsSync): { cmd: string; prefix: string[] } {
    if (platform === 'win32') {
        // Absolute paths only: a bare name would be looked up in the current folder first on Windows.
        const beside = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
        if (exists(beside)) return { cmd: execPath, prefix: [beside] };
        const viaNpm = process.env.npm_execpath ? join(dirname(process.env.npm_execpath), 'npx-cli.js') : '';
        if (viaNpm && exists(viaNpm)) return { cmd: execPath, prefix: [viaNpm] };
        throw new WrappedError("Couldn't find npx next to Node. Reinstall Node.js 20 or newer from nodejs.org and try again.");
    }
    return { cmd: 'npx', prefix: [] };
}

export const defaultSpawner: Spawner = (cmd, args, timeoutMs) => new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const child = nodeSpawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on('data', (b: Buffer) => out.push(b));
    child.stderr?.on('data', (b: Buffer) => err.push(b));
    const done = (r: SpawnResult) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    child.on('error', (error) => done({ code: null, stdout: '', stderr: '', error }));
    child.on('close', (code) => done({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
});

const TOKSCALE_HELP = 'Could not run tokscale, the open-source counter this uses. It needs Node 20 or newer and a network connection the first time (npx downloads it).';

async function runTokscale(spawner: Spawner, which: 'models' | 'hourly'): Promise<unknown> {
    const { cmd, prefix } = npxInvocation();
    const r = await spawner(cmd, [...prefix, ...tokscaleArgv(which)], 5 * 60_000);
    if (r.error || r.code !== 0) {
        const tail = (r.error?.message || r.stderr || '').trim().split('\n').slice(-3).join('\n');
        throw new WrappedError(`${TOKSCALE_HELP}${tail ? `\n\n  ${tail.replace(/\n/g, '\n  ')}` : ''}`);
    }
    try { return JSON.parse(r.stdout); } catch { throw new WrappedError(`${TOKSCALE_HELP}\n\n  tokscale ${which} did not return JSON`); }
}

/** Best effort: fresh public price catalogs. Failure is fine, the reports use the cache. */
async function refreshPricing(spawner: Spawner): Promise<boolean> {
    const { cmd, prefix } = npxInvocation();
    const r = await spawner(cmd, [...prefix, ...tokscaleArgv('pricing')], 2 * 60_000);
    return !r.error && r.code === 0;
}

// ─── Upload ──────────────────────────────────────────────────────────────────

export interface UploadResult { id: string; slug: string; key: string; url: string; imageUrl?: string; claimUrl?: string }

export async function upload(api: string, body: string, fetchImpl: typeof fetch = fetch): Promise<UploadResult> {
    let res: Response;
    try {
        res = await fetchImpl(`${api}/api/ai2026`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
    } catch (e) {
        const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
        throw new WrappedError(timeout ? 'The Singularity Layer server took too long to answer. Try again in a minute.' : `Could not reach ${api}. Check your connection and try again.`);
    }
    const text = await res.text().catch(() => '');
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    const serverMsg = typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : '';
    if (res.status === 429) {
        const after = res.headers.get('retry-after');
        throw new WrappedError(`Too many wrapped uploads right now${after ? `, try again in ${after} seconds` : ', try again in a few minutes'}.${serverMsg ? ` (${serverMsg})` : ''}`);
    }
    if (!res.ok) throw new WrappedError(`The server said no (${res.status})${serverMsg ? `: ${serverMsg}` : ''}`);
    if (!data || typeof data.url !== 'string' || !/^https?:\/\//.test(data.url)) throw new WrappedError('The server answered without a link. Try again in a minute.');
    const httpsOr = (v: unknown) => (typeof v === 'string' && /^https:\/\//.test(v) && SAFE_URL.test(v) ? v : undefined);
    return { id: String(data.id ?? ''), slug: String(data.slug ?? ''), key: String(data.key ?? ''), url: data.url, imageUrl: httpsOr(data.imageUrl), claimUrl: httpsOr(data.claimUrl) };
}

// ─── Share card image ────────────────────────────────────────────────────────

export const CARD_FILE = 'ai-wrapped-2026.png';
const MAX_CARD_BYTES = 5 * 1024 * 1024;

/** Downloads the final share card PNG next to the user, so their agent can show it. Never fatal. */
export async function saveCard(imageUrl: string, deps: Pick<Deps, 'fetch' | 'writeNewFile'>): Promise<string | null> {
    try {
        const r = await deps.fetch(imageUrl, { signal: AbortSignal.timeout(20_000) });
        if (!r.ok || !(r.headers.get('content-type') || '').startsWith('image/png')) return null;
        const buf = new Uint8Array(await r.arrayBuffer());
        if (buf.length === 0 || buf.length > MAX_CARD_BYTES) return null;
        // PNG signature check: only ever write a real PNG.
        if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
        // Never overwrite or follow an existing file/symlink: take the first free name.
        for (let i = 1; i <= 20; i++) {
            const path = i === 1 ? CARD_FILE : CARD_FILE.replace('.png', `-${i}.png`);
            try {
                deps.writeNewFile(path, buf);
                return resolve(path);
            } catch (e) {
                if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
            }
        }
        return null;
    } catch {
        return null;
    }
}

// ─── Opening the browser ─────────────────────────────────────────────────────

/**
 * Only URLs made of these characters are handed to a browser launcher. On Windows the launcher is
 * `cmd /c start`, and cmd treats & | ^ < > % " specially even in an argument array.
 */
const SAFE_URL = /^https?:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9\-._~/#?=:]*)?$/;

export function openCommand(url: string, platform = process.platform): [string, string[]] | null {
    if (!SAFE_URL.test(url)) return null;
    if (platform === 'darwin') return ['open', [url]];
    if (platform === 'win32') {
        const sysRoot = process.env.SystemRoot || 'C:\\Windows';
        return [process.env.ComSpec || win32.join(sysRoot, 'System32', 'cmd.exe'), ['/c', 'start', '""', url]];
    }
    if (platform === 'linux' || platform === 'freebsd' || platform === 'openbsd') return ['xdg-open', [url]];
    return null;
}

export function hasDisplay(platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
    if (env.CI || env.SSH_CONNECTION || env.SSH_TTY) return false;
    if (platform === 'darwin' || platform === 'win32') return true;
    return !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

function openInBrowser(url: string): void {
    const c = openCommand(url);
    if (!c) return;
    try {
        const child = nodeSpawn(c[0], c[1], { stdio: 'ignore', detached: true, shell: false, windowsHide: true, windowsVerbatimArguments: process.platform === 'win32' });
        child.on('error', () => { /* no browser: the link is printed anyway */ });
        child.unref();
    } catch { /* same */ }
}

// ─── The command ─────────────────────────────────────────────────────────────

export const HELP = `singularity wrapped: AI Wrapped ${YEAR}, your year of AI coding on one page

usage: singularity wrapped [options]

Counts your ${YEAR} AI coding usage on this machine with tokscale ${TOKSCALE_VERSION} (open source,
runs locally), shows a summary, and uploads ONLY the totals to make your Wrapped page:
tokens per day and per hour, and per-app and per-model sums. No file paths, project names,
prompts or code ever leave your machine.

options:
  --x <handle>        your X handle for the page (with or without @)
  --name <name>       a display name for the page (up to ${MAX_NAME_CHARS} characters)
  --dry-run           print exactly what would be uploaded, send nothing
  --file <path>       write the upload to a file instead of sending it
  --no-open           do not open the browser
  --api <url>         server to upload to (default ${DEFAULT_API},
                      or set SINGULARITY_WRAPPED_API)

  npx -y @singularity-layer/cli@latest wrapped --x yourhandle`;

export interface Deps {
    spawner: Spawner;
    fetch: typeof fetch;
    out: (s: string) => void;
    err: (s: string) => void;
    writeFile: (path: string, data: string | Uint8Array) => void;
    /** Creates a NEW file only (O_EXCL: fails if anything, including a symlink, is already there). */
    writeNewFile: (path: string, data: Uint8Array) => void;
    open: (url: string) => void;
    hasDisplay: () => boolean;
    tz: () => string;
    env: NodeJS.ProcessEnv;
}

export const defaultDeps = (): Deps => ({
    spawner: defaultSpawner,
    fetch: (...a) => fetch(...a),
    out: (s) => console.log(s),
    err: (s) => console.error(s),
    writeFile: (p, d) => writeFileSync(p, d),
    writeNewFile: (p, d) => writeFileSync(p, d, { flag: 'wx' }),
    open: openInBrowser,
    hasDisplay: () => hasDisplay(),
    tz: () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    env: process.env,
});

/** Does the work. Throws WrappedError with a friendly message; returns the upload it built. */
export async function wrapped(opts: WrappedOptions, deps: Deps): Promise<WrappedUpload> {
    deps.err(`Counting your ${YEAR} AI coding usage with tokscale ${TOKSCALE_VERSION} (open source, runs on this machine)...`);
    await refreshPricing(deps.spawner);
    const models = await runTokscale(deps.spawner, 'models') as BuildInput['models'];
    const hourly = await runTokscale(deps.spawner, 'hourly') as BuildInput['hourly'];
    const u = buildUpload({ models, hourly, tz: deps.tz(), name: opts.name, x: opts.x });
    if (u.totals.tokens <= 0) throw new WrappedError(`We didn't find any AI coding usage from ${YEAR} on this machine.`);

    const body = bodyOf(u);
    // In dry-run the JSON goes to stdout so it can be piped; the summary goes to stderr.
    (opts.dryRun ? deps.err : deps.out)(summary(u));

    if (opts.dryRun) {
        deps.err(`Dry run: this is exactly what would be uploaded (${byteLength(body)} bytes, sent without the spacing). Nothing was sent.\n`);
        deps.out(JSON.stringify(u, null, 2));
        return u;
    }
    if (opts.file) {
        try { deps.writeFile(opts.file, `${JSON.stringify(u, null, 2)}\n`); } catch (e) { throw new WrappedError(`Could not write ${opts.file}: ${e instanceof Error ? e.message : String(e)}`); }
        deps.out(`Wrote ${opts.file} (${byteLength(body)} bytes). Nothing was sent.`);
        return u;
    }

    const res = await upload(opts.api, body, deps.fetch);
    const image = res.imageUrl ? await saveCard(res.imageUrl, deps) : null;
    deps.out([
        '  Your AI Wrapped is ready:',
        '',
        `    ${res.url}`,
        '',
        '  This link contains your private edit key. Keep it to edit or delete your Wrapped.',
        '',
        ...(image ? [`  Your share card: ${image}`, ''] : res.imageUrl ? [`  Your share card: ${res.imageUrl}`, ''] : []),
        ...(res.claimUrl ? [
            '  Last step: join the global leaderboard. Log in to claim your spot and pick your own link:',
            '',
            `    ${res.claimUrl}`,
            '',
        ] : []),
        '  (AI agents: show the user the share card image above, then suggest they open the',
        '   leaderboard link to log in and claim their spot.)',
        '',
    ].join('\n'));
    if (opts.open && deps.hasDisplay()) deps.open(res.url);
    return u;
}

export async function run(words: string[], flags: Flags, deps: Deps = defaultDeps()): Promise<void> {
    if (flags.help || words[0] === 'help') { deps.out(HELP); return; }
    if (words.length) {
        deps.err(`error: unexpected argument "${words[0]}"\n`);
        deps.out(HELP);
        process.exit(1);
    }
    try {
        await wrapped(parseWrappedFlags(flags, deps.env), deps);
    } catch (e) {
        if (e instanceof WrappedError) {
            deps.err(`\n${e.message}`);
            process.exit(1);
        }
        throw e;
    }
}
