/**
 * `singularity wrapped`: parsing tokscale's JSON into the upload, flags, and what gets spawned/sent.
 *
 * ALL FIXTURES ARE SYNTHETIC. This repo is public; never paste real tokscale output in here.
 */

import { describe, it, expect, vi } from 'vitest';
import { parseArgs } from './auth.js';
import {
    buildUpload, parseWrappedFlags, normalizeX, sanitizeModelId, tokscaleArgv, TOKSCALE_COMMANDS, npxInvocation,
    wrapped, run, openCommand, HELP, hasDisplay, humanTokens, bodyOf, byteLength, MAX_BODY_BYTES, WrappedError,
    type Deps, type SpawnResult, type WrappedOptions,
} from './wrapped.js';

// ─── Synthetic tokscale output ─────────────────────────────────────────────

const MODELS = {
    groupBy: 'client,model',
    entries: [
        { client: 'claude', model: 'claude-test-large', input: 100, output: 200, cacheRead: 1000, cacheWrite: 50, reasoning: 0, messageCount: 10, cost: 1.234567 },
        { client: 'codex', model: 'gpt-test', input: 300, output: 40, cacheRead: 500, cacheWrite: 0, reasoning: 60, messageCount: 5, cost: 0.5 },
        { client: 'opencode', model: 'claude-test-large', input: 10, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 2, cost: 0.00004 },
        { client: 'zed', model: 'empty-model', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 0, cost: 0 },
    ],
    totalInput: 410,
};

const HOURLY = {
    entries: [
        { hour: '2026-01-01 09:00', clients: ['claude'], models: ['claude-test-large'], input: 100, output: 200, cacheRead: 0, cacheWrite: 0, messageCount: 3, turnCount: 0, cost: 0.1 },
        { hour: '2026-01-01 23:00', clients: ['codex'], models: ['gpt-test'], input: 40, output: 0, cacheRead: 10, cacheWrite: 0, messageCount: 1, turnCount: 0, cost: 0.1 },
        { hour: '2026-03-15 09:00', clients: ['claude'], models: ['claude-test-large'], input: 1, output: 1, cacheRead: 1000, cacheWrite: 50, messageCount: 7, turnCount: 0, cost: 1 },
        { hour: '2025-12-31 22:00', clients: ['claude'], models: ['x'], input: 999, output: 0, cacheRead: 0, cacheWrite: 0, messageCount: 1, turnCount: 0, cost: 0 },
        { hour: '2026-04-01 05:00', clients: ['claude'], models: ['x'], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, messageCount: 0, turnCount: 0, cost: 0 },
        { hour: 'garbage', input: 5 },
    ],
};

const build = (over: Partial<Parameters<typeof buildUpload>[0]> = {}) =>
    buildUpload({ models: MODELS, hourly: HOURLY, tz: 'Europe/Berlin', ...over });

describe('buildUpload', () => {
    it('matches the contract shape exactly, nothing extra', () => {
        const u = build({ name: 'Ada', x: 'ada' });
        expect(Object.keys(u).sort()).toEqual(['apps', 'days', 'hours', 'models', 'name', 'source', 'totals', 'tz', 'v', 'x', 'year'].sort());
        expect(u.v).toBe(1);
        expect(u.year).toBe(2026);
        expect(u.source).toEqual({ tool: 'tokscale', version: '4.24.0' });
        expect(u.tz).toBe('Europe/Berlin');
        expect(Object.keys(u.totals).sort()).toEqual(['cacheRead', 'cacheWrite', 'cost', 'input', 'messages', 'output', 'reasoning', 'tokens']);
        for (const r of [...u.apps, ...u.models]) expect(Object.keys(r).sort()).toEqual(['cost', 'id', 'messages', 'tokens']);
    });

    it('omits name and x when not given', () => {
        const u = build();
        expect('name' in u).toBe(false);
        expect('x' in u).toBe(false);
    });

    it('totals: tokens = input + output + cacheRead + cacheWrite + reasoning, cost to 4 decimals', () => {
        const t = build().totals;
        expect(t).toEqual({ tokens: 410 + 260 + 1500 + 50 + 60, input: 410, output: 260, cacheRead: 1500, cacheWrite: 50, reasoning: 60, cost: 1.7346, messages: 17 });
    });

    it('apps and models: grouped, biggest first, zero rows dropped, costs rounded', () => {
        const u = build();
        expect(u.apps.map((a) => a.id)).toEqual(['claude', 'codex', 'opencode']);
        expect(u.apps[0]).toEqual({ id: 'claude', tokens: 1350, cost: 1.2346, messages: 10 });
        expect(u.models).toEqual([
            { id: 'claude-test-large', tokens: 1380, cost: 1.2346, messages: 12 },
            { id: 'gpt-test', tokens: 900, cost: 0.5, messages: 5 },
        ]);
    });

    it('days: local 2026 dates only, zero days omitted, sorted; hours: 24 local hour-of-day sums', () => {
        const u = build();
        expect(u.days).toEqual({ '2026-01-01': 350, '2026-03-15': 1052 });
        expect(u.hours).toHaveLength(24);
        expect(u.hours[9]).toBe(300 + 1052);
        expect(u.hours[23]).toBe(50);
        expect(u.hours[22]).toBe(0); // the 2025 row is not counted
        expect(u.hours.reduce((a, b) => a + b, 0)).toBe(Object.values(u.days).reduce((a, b) => a + b, 0));
    });

    it('uses the hour key as-is: tokscale already emits LOCAL time, so 23:00 stays 23:00 in any tz', () => {
        const a = build({ tz: 'Asia/Kolkata' });
        const b = build({ tz: 'America/Los_Angeles' });
        expect(a.hours).toEqual(b.hours);
        expect(a.days).toEqual(b.days);
    });

    it('trims to 30 apps and 80 models, keeping the biggest', () => {
        const entries = Array.from({ length: 120 }, (_, i) => ({ client: `app${i % 40}`, model: `model-${i}`, input: i + 1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, messageCount: 1, cost: 0.01 }));
        const u = buildUpload({ models: { entries }, hourly: { entries: [] }, tz: 'UTC' });
        expect(u.apps).toHaveLength(30);
        expect(u.models).toHaveLength(80);
        expect(u.models[0]!.id).toBe('model-119');
        expect(u.models.at(-1)!.id).toBe('model-40');
        for (let i = 1; i < u.apps.length; i++) expect(u.apps[i - 1]!.tokens).toBeGreaterThanOrEqual(u.apps[i]!.tokens);
    });

    it('survives garbage: missing entries, NaN, negatives', () => {
        const u = buildUpload({ models: {} as any, hourly: {} as any, tz: 'UTC' });
        expect(u.totals.tokens).toBe(0);
        const v = buildUpload({ models: { entries: [{ client: 'c', model: 'm', input: -5, output: NaN as any, cacheRead: '7' as any, cost: Infinity }] }, hourly: { entries: [] }, tz: 'UTC' });
        expect(v.totals).toMatchObject({ tokens: 0, cost: 0 });
    });

    it('stays under 64 KB even with huge ids', () => {
        const entries = Array.from({ length: 500 }, (_, i) => ({ client: `${'c'.repeat(70)}${i}`, model: `${'m'.repeat(75)}${i}`, input: 1000 - i, messageCount: 1, cost: 1.23456789 }));
        const hours = Array.from({ length: 365 * 24 }, (_, i) => {
            const d = new Date(Date.UTC(2026, 0, 1) + i * 3600_000);
            return { hour: `${d.toISOString().slice(0, 10)} ${String(d.getUTCHours()).padStart(2, '0')}:00`, input: 1 };
        });
        const u = buildUpload({ models: { entries }, hourly: { entries: hours }, tz: 'UTC' });
        expect(Object.keys(u.days)).toHaveLength(365);
        expect(byteLength(bodyOf(u))).toBeLessThan(MAX_BODY_BYTES);
    });
});

describe('sanitizeModelId', () => {
    it('keeps normal ids, including provider/model', () => {
        expect(sanitizeModelId('claude-test-large')).toBe('claude-test-large');
        expect(sanitizeModelId('anthropic/claude-test')).toBe('anthropic/claude-test');
    });
    it('cuts path-shaped ids to the file name so no directory leaks', () => {
        expect(sanitizeModelId('/home/someone/models/llama-test.gguf')).toBe('llama-test.gguf');
        expect(sanitizeModelId('~/models/x.gguf')).toBe('x.gguf');
        expect(sanitizeModelId('C:\\Users\\someone\\m.gguf')).toBe('m.gguf');
    });
    it('caps at 80 characters', () => {
        expect(sanitizeModelId('a'.repeat(200))).toHaveLength(80);
        expect(sanitizeModelId('')).toBe('unknown');
    });
});

// ─── Flags ─────────────────────────────────────────────────────────────────

const flagsOf = (...argv: string[]) => parseArgs(['wrapped', ...argv]).flags;

describe('flags', () => {
    it('defaults', () => {
        expect(parseWrappedFlags(flagsOf(), {})).toEqual({ x: undefined, name: undefined, dryRun: false, file: undefined, open: true, api: 'https://www.singularitylayer.cc' });
    });
    it('parses every flag', () => {
        const o = parseWrappedFlags(flagsOf('--x', '@Ada_99', '--name', '  Ada   L ', '--dry-run', '--file', 'out.json', '--no-open', '--api', 'http://localhost:3000/'), {});
        expect(o).toEqual({ x: 'Ada_99', name: 'Ada L', dryRun: true, file: 'out.json', open: false, api: 'http://localhost:3000' });
    });
    it('env sets the API; --api wins over it', () => {
        expect(parseWrappedFlags(flagsOf(), { SINGULARITY_WRAPPED_API: 'https://staging.example.com' }).api).toBe('https://staging.example.com');
        expect(parseWrappedFlags(flagsOf('--api', 'https://a.example.com'), { SINGULARITY_WRAPPED_API: 'https://b.example.com' }).api).toBe('https://a.example.com');
    });
    it('X handle: with or without @, same regex as the server', () => {
        expect(normalizeX('@ada')).toBe('ada');
        expect(normalizeX('ada')).toBe('ada');
        for (const bad of ['', '@', 'a-b', 'a'.repeat(16), 'ada lovelace', '@@ada', 'ada.x']) expect(() => normalizeX(bad)).toThrow(WrappedError);
    });
    it('rejects bad values', () => {
        expect(() => parseWrappedFlags(flagsOf('--x'), {})).toThrow(/needs a value/);
        expect(() => parseWrappedFlags(flagsOf('--name', 'x'.repeat(41)), {})).toThrow(/too long/);
        expect(() => parseWrappedFlags(flagsOf('--name', '   '), {})).toThrow(/empty/);
        expect(() => parseWrappedFlags(flagsOf('--file'), {})).toThrow(/needs a value/);
        expect(() => parseWrappedFlags(flagsOf('--api', 'http://evil.example.com'), {})).toThrow(/https/);
        expect(() => parseWrappedFlags(flagsOf('--api', 'not a url'), {})).toThrow(/valid URL/);
    });
});

// ─── What is spawned ───────────────────────────────────────────────────────

const FORBIDDEN = ['submit', 'login', 'logout', 'autosubmit', 'wrapped', 'config', 'delete-submitted-data', 'import', 'cursor'];

describe('windows npx lookup', () => {
    it('never falls back to a bare npx name', () => {
        const saved = process.env.npm_execpath;
        delete process.env.npm_execpath;
        try {
            expect(() => npxInvocation('win32', 'C:\\node\\node.exe', () => false)).toThrow(/Couldn't find npx/);
        } finally { if (saved !== undefined) process.env.npm_execpath = saved; }
    });
});

describe('tokscale argv', () => {
    it('is pinned to exactly 4.24.0 and uses only read-only commands', () => {
        expect(tokscaleArgv('models')).toEqual(['-y', 'tokscale@4.24.0', 'models', '--year', '2026', '--json', '--no-spinner', '--group-by', 'client,model', '--offline']);
        expect(tokscaleArgv('hourly')).toEqual(['-y', 'tokscale@4.24.0', 'hourly', '--year', '2026', '--json', '--no-spinner', '--offline']);
        expect(tokscaleArgv('pricing')).toEqual(['-y', 'tokscale@4.24.0', 'pricing', 'refresh', '--json', '--no-spinner']);
        for (const argv of Object.values(TOKSCALE_COMMANDS)) for (const w of argv) expect(FORBIDDEN).not.toContain(w);
    });
    it('runs npx without a shell; on Windows via node + npx-cli.js', () => {
        expect(npxInvocation('darwin')).toEqual({ cmd: 'npx', prefix: [] });
        const win = npxInvocation('win32', 'C:\\node\\node.exe', () => true);
        expect(win.cmd).toBe('C:\\node\\node.exe');
        expect(win.prefix[0]).toMatch(/npx-cli\.js$/);
    });
});

// ─── The command end to end, with spawn and fetch mocked ───────────────────

function harness(opts: { models?: unknown; hourly?: unknown; spawnFail?: boolean; fetchImpl?: typeof fetch } = {}) {
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const out: string[] = [];
    const err: string[] = [];
    const opened: string[] = [];
    const files: Record<string, string | Uint8Array> = {};
    const fetchMock = vi.fn(opts.fetchImpl ?? (async () => new Response(JSON.stringify({ id: 'i1', slug: 'ada', key: 'k', url: 'https://www.singularitylayer.cc/ai2026/ada#k' }), { status: 200 })));
    const deps: Deps = {
        spawner: async (cmd, args): Promise<SpawnResult> => {
            spawned.push({ cmd, args });
            if (opts.spawnFail) return { code: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' }) };
            if (args.includes('models')) return { code: 0, stdout: JSON.stringify(opts.models ?? MODELS), stderr: '' };
            if (args.includes('hourly')) return { code: 0, stdout: JSON.stringify(opts.hourly ?? HOURLY), stderr: '' };
            return { code: 0, stdout: '{}', stderr: '' };
        },
        fetch: fetchMock as unknown as typeof fetch,
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        writeFile: (p, d) => { files[p] = d; },
        writeNewFile: (p, d) => { if (p in files) throw Object.assign(new Error('exists'), { code: 'EEXIST' }); files[p] = d; },
        open: (u) => opened.push(u),
        hasDisplay: () => true,
        tz: () => 'Europe/Berlin',
        env: {},
    };
    return { deps, spawned, out, err, opened, files, fetchMock };
}

const OPTS: WrappedOptions = { dryRun: false, open: true, api: 'https://www.singularitylayer.cc' };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const FULL = { id: 'i1', slug: 'i1', key: 'k', url: 'https://www.singularitylayer.cc/ai2026/i1#k=k', imageUrl: 'https://www.singularitylayer.cc/ai2026/i1/card.png', claimUrl: 'https://studio.x402layer.cc/ai2026/claim?id=i1#k=k' };

describe('share card + leaderboard step', () => {
    it('saves the card PNG and ends with the login link for the leaderboard', async () => {
        const h = harness({ fetchImpl: (async (u: string) => String(u).endsWith('card.png')
            ? new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
            : new Response(JSON.stringify(FULL), { status: 201 })) as unknown as typeof fetch });
        await wrapped(OPTS, h.deps);
        expect(h.files['ai-wrapped-2026.png']).toEqual(PNG);
        const text = h.out.join('\n');
        expect(text).toMatch(/share card: .*ai-wrapped-2026\.png/);
        expect(text).toContain(FULL.claimUrl);
        expect(text).toMatch(/global leaderboard/);
    });

    it('never overwrites an existing file: picks the next free name', async () => {
        const h = harness({ fetchImpl: (async (u: string) => String(u).endsWith('card.png')
            ? new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
            : new Response(JSON.stringify(FULL), { status: 201 })) as unknown as typeof fetch });
        h.files['ai-wrapped-2026.png'] = 'precious';
        await wrapped(OPTS, h.deps);
        expect(h.files['ai-wrapped-2026.png']).toBe('precious');
        expect(h.files['ai-wrapped-2026-2.png']).toEqual(PNG);
    });

    it('never writes a non-PNG; falls back to printing the image link', async () => {
        const h = harness({ fetchImpl: (async (u: string) => String(u).endsWith('card.png')
            ? new Response('<html>', { status: 200, headers: { 'content-type': 'image/png' } })
            : new Response(JSON.stringify(FULL), { status: 201 })) as unknown as typeof fetch });
        await wrapped(OPTS, h.deps);
        expect(h.files['ai-wrapped-2026.png']).toBeUndefined();
        expect(h.out.join('\n')).toContain(`share card: ${FULL.imageUrl}`);
    });

    it('ignores non-https or odd image/claim links from the server', async () => {
        const h = harness({ fetchImpl: (async () => new Response(JSON.stringify({ ...FULL, imageUrl: 'http://x/a.png', claimUrl: 'javascript:alert(1)' }), { status: 201 })) as unknown as typeof fetch });
        await wrapped(OPTS, h.deps);
        expect(h.fetchMock).toHaveBeenCalledTimes(1);
        expect(h.out.join('\n')).not.toMatch(/javascript:|http:\/\/x/);
    });
});

describe('wrapped command', () => {
    it('spawns exactly the three fixed commands, in order', async () => {
        const h = harness();
        await wrapped({ ...OPTS, dryRun: true }, h.deps);
        expect(h.spawned.map((s) => s.args)).toEqual([tokscaleArgv('pricing'), tokscaleArgv('models'), tokscaleArgv('hourly')].map((a) => [...npxInvocation().prefix, ...a]));
        for (const s of h.spawned) for (const w of s.args) expect(FORBIDDEN).not.toContain(w);
    });

    it('--dry-run prints the JSON and sends nothing', async () => {
        const h = harness();
        const u = await wrapped({ ...OPTS, dryRun: true }, h.deps);
        expect(h.fetchMock).not.toHaveBeenCalled();
        expect(h.opened).toEqual([]);
        expect(JSON.parse(h.out.join('\n'))).toEqual(u);
    });

    it('--file writes the JSON and sends nothing', async () => {
        const h = harness();
        const u = await wrapped({ ...OPTS, file: 'w.json' }, h.deps);
        expect(h.fetchMock).not.toHaveBeenCalled();
        expect(JSON.parse(h.files['w.json'] as string)).toEqual(u);
    });

    it('uploads the exact body to /api/ai2026, prints and opens the url', async () => {
        const h = harness();
        const u = await wrapped({ ...OPTS, x: 'ada', name: 'Ada' }, h.deps);
        expect(h.fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = h.fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://www.singularitylayer.cc/api/ai2026');
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.body).toBe(bodyOf(u));
        expect(JSON.parse(init.body as string)).toMatchObject({ x: 'ada', name: 'Ada' });
        expect(h.out.join('\n')).toContain('https://www.singularitylayer.cc/ai2026/ada#k');
        expect(h.out.join('\n')).toMatch(/private edit key/);
        expect(h.opened).toEqual(['https://www.singularitylayer.cc/ai2026/ada#k']);
    });

    it('--no-open does not open the browser', async () => {
        const h = harness();
        await wrapped({ ...OPTS, open: false }, h.deps);
        expect(h.opened).toEqual([]);
    });

    it('no 2026 usage: friendly error, nothing sent', async () => {
        const h = harness({ models: { entries: [] }, hourly: { entries: [] } });
        await expect(wrapped(OPTS, h.deps)).rejects.toThrow(/didn't find any AI coding usage from 2026/);
        expect(h.fetchMock).not.toHaveBeenCalled();
    });

    it('tokscale not runnable: friendly error', async () => {
        const h = harness({ spawnFail: true });
        await expect(wrapped(OPTS, h.deps)).rejects.toThrow(/Node 20/);
    });

    it('never names the third-party counter in user-facing text (help, progress, errors, summary)', async () => {
        expect(HELP).not.toMatch(/tokscale/i);
        const ok = harness({});
        await wrapped(OPTS, ok.deps);
        expect([...ok.out, ...ok.err].join('\n')).not.toMatch(/tokscale/i);
        const bad = harness({ spawnFail: true });
        const e = await wrapped(OPTS, bad.deps).catch((x: unknown) => x as Error);
        expect(e.message).not.toMatch(/tokscale/i);
    });

    it('server errors show the server message; 429 says rate limited', async () => {
        const bad = harness({ fetchImpl: async () => new Response(JSON.stringify({ error: 'x handle taken' }), { status: 400 }) });
        await expect(wrapped(OPTS, bad.deps)).rejects.toThrow(/400.*x handle taken/);
        const limited = harness({ fetchImpl: async () => new Response('{}', { status: 429, headers: { 'retry-after': '60' } }) });
        await expect(wrapped(OPTS, limited.deps)).rejects.toThrow(/Too many.*60 seconds/);
        const down = harness({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
        await expect(wrapped(OPTS, down.deps)).rejects.toThrow(/Could not reach/);
    });

    it('run() --help prints help without spawning', async () => {
        const h = harness();
        await run([], { help: true }, h.deps);
        expect(h.spawned).toEqual([]);
        expect(h.out.join('\n')).toMatch(/singularity wrapped/);
        expect(h.out.join('\n')).not.toMatch(/\u2014/);
    });
});

describe('helpers', () => {
    it('opens only plain URLs, with argument arrays', () => {
        const u = 'https://www.singularitylayer.cc/ai2026/ada#k_9-x';
        expect(openCommand(u, 'darwin')).toEqual(['open', [u]]);
        expect(openCommand(u, 'linux')).toEqual(['xdg-open', [u]]);
        const win = openCommand(u, 'win32')!;
        expect(win[0]).toMatch(/cmd\.exe$/i); // absolute cmd.exe, never a bare name found in the cwd
        expect(win[0]).not.toBe('cmd');
        expect(win[1]).toEqual(['/c', 'start', '""', u]);
        expect(openCommand('https://x.example.com/a&calc', 'win32')).toBeNull();
        expect(openCommand('file:///etc/passwd', 'darwin')).toBeNull();
    });
    it('no display on headless Linux, SSH or CI', () => {
        expect(hasDisplay('linux', {})).toBe(false);
        expect(hasDisplay('linux', { DISPLAY: ':0' })).toBe(true);
        expect(hasDisplay('darwin', { SSH_CONNECTION: '1' })).toBe(false);
        expect(hasDisplay('darwin', { CI: 'true' })).toBe(false);
    });
    it('humanTokens', () => {
        expect(humanTokens(950)).toBe('950');
        expect(humanTokens(1500)).toBe('1.5K');
        expect(humanTokens(48_300_000_000)).toBe('48.3B');
        expect(humanTokens(2_000_000)).toBe('2M');
    });
});
