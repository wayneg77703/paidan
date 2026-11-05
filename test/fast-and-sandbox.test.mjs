// codex 0.166 no-sandbox template + `paidan run --fast` (service_tier=priority).
// The shipped manifest must keep unattended sandbox-free on fresh AND resume
// runs, keep read-only/workspace-write sandboxed, and deliver --fast as a
// declared splice. Fake endpoints only — no model calls.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { buildArgs } from '../dist/endpoints/invocation.js'
import { EndpointRegistry } from '../dist/endpoints/registry.js'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const CLI = nodePath.join(repoRoot, 'dist', 'cli.js')
const BYPASS = '--dangerously-bypass-approvals-and-sandbox'

async function loadRegistry(dir = nodePath.join(repoRoot, 'endpoints')) {
    return await EndpointRegistry.load(dir)
}

function request(overrides = {}) {
    return {
        schema_version: '1.0.0',
        run_id: 'run_20261105_00000000',
        fingerprint: 'sha256:x',
        endpoint: 'codex',
        cwd: 'D:/w',
        add_dirs: [],
        task_file: null,
        task_text: 'do the thing',
        mode: 'unattended',
        model: null,
        effort: null,
        fast: false,
        resume_session: null,
        deliverables: [],
        created_at: '2026-11-05T00:00:00.000Z',
        warnings: [],
        ...overrides,
    }
}

test('codex unattended fresh run is sandbox-free: bypass flag, no -s', async () => {
    const args = buildArgs((await loadRegistry()).get('codex'), request())
    assert.ok(args.includes(BYPASS), 'unattended must splice the bypass flag')
    assert.deepEqual(args.slice(0, 2), ['exec', BYPASS])
    assert.ok(!args.includes('-s'), 'unattended must not request a sandbox tier')
})

test('codex unattended resume re-asserts the no-sandbox tier', async () => {
    const args = buildArgs((await loadRegistry()).get('codex'), request({ resume_session: 'thread-123' }))
    assert.ok(args.includes('resume'))
    assert.ok(args.includes(BYPASS), 'resume must carry the bypass flag')
    assert.ok(!args.includes('-s'), 'resume still cannot take -s')
})

test('codex read-only and workspace-write keep the native sandbox on fresh runs', async () => {
    const manifest = (await loadRegistry()).get('codex')
    assert.deepEqual(buildArgs(manifest, request({ mode: 'read-only' })).slice(0, 3), ['exec', '-s', 'read-only'])
    assert.deepEqual(buildArgs(manifest, request({ mode: 'workspace-write' })).slice(0, 3), ['exec', '-s', 'workspace-write'])
    const resumedReadOnly = buildArgs(manifest, request({ mode: 'read-only', resume_session: 'thread-123' }))
    assert.ok(!resumedReadOnly.includes(BYPASS), 'read-only resume must not be upgraded to no-sandbox')
})

test('--fast splices the declared service tier on fresh and resume runs', async () => {
    const manifest = (await loadRegistry()).get('codex')
    const fresh = buildArgs(manifest, request({ fast: true }))
    assert.ok(fresh.join(' ').includes('service_tier="priority"'), 'fresh run carries service_tier=priority')
    const resumed = buildArgs(manifest, request({ fast: true, resume_session: 'thread-123' }))
    assert.ok(resumed.join(' ').includes('service_tier="priority"'), 'resume carries service_tier=priority')
    const plain = buildArgs(manifest, request())
    assert.ok(!plain.join(' ').includes('service_tier'), 'no --fast means no service tier override')
})

test('buildArgs refuses --fast on an endpoint without a fast block', async () => {
    const root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'paidan-fast-'))
    const endpointsDir = nodePath.join(root, 'endpoints')
    await fs.mkdir(endpointsDir, { recursive: true })
    await fs.writeFile(nodePath.join(endpointsDir, 'fake-slow.json'), JSON.stringify({
        schema_version: '1.0.0',
        name: 'fake-slow',
        detect: { bin: 'node' },
        command: { argv: ['{bin}', '--version'], prompt_delivery: 'stdin' },
        permission: { presets: { unattended: 'supported' } },
        parser: 'kimi-print',
    }))
    const manifest = (await loadRegistry(endpointsDir)).get('fake-slow')
    assert.throws(() => buildArgs(manifest, request({ endpoint: 'fake-slow', fast: true })), /no fast\/service-tier selection/)
})

test('resume_mode_args without resume_argv is a manifest error', async () => {
    const root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'paidan-resumemode-'))
    const endpointsDir = nodePath.join(root, 'endpoints')
    await fs.mkdir(endpointsDir, { recursive: true })
    await fs.writeFile(nodePath.join(endpointsDir, 'bad.json'), JSON.stringify({
        schema_version: '1.0.0',
        name: 'bad',
        detect: { bin: 'node' },
        command: {
            argv: ['{bin}', '--version'],
            prompt_delivery: 'stdin',
            resume_mode_args: { unattended: ['--yolo'] },
        },
        permission: { presets: { unattended: 'supported' } },
        parser: 'kimi-print',
    }))
    await assert.rejects(() => loadRegistry(endpointsDir), /resume_mode_args requires command.resume_argv/)
})

test('run --fast is refused with FAST_UNSUPPORTED when the endpoint declares no fast block', async () => {
    const root = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'paidan-fast-cli-'))
    const endpointsDir = nodePath.join(root, 'endpoints')
    const work = nodePath.join(root, 'work')
    await fs.mkdir(endpointsDir, { recursive: true })
    await fs.mkdir(work, { recursive: true })
    await fs.writeFile(nodePath.join(endpointsDir, 'fake-slow.json'), JSON.stringify({
        schema_version: '1.0.0',
        name: 'fake-slow',
        detect: { bin: 'node' },
        command: { argv: ['{bin}', '--version'], prompt_delivery: 'stdin' },
        permission: {
            'fs.read': { status: 'supported' },
            'fs.write': { status: 'supported' },
            presets: { unattended: 'supported' },
        },
        parser: 'kimi-print',
    }))
    const env = {
        ...process.env,
        PAIDAN_HOME: nodePath.join(root, 'home'),
        PAIDAN_DATA_DIR: nodePath.join(root, 'data'),
        PAIDAN_ENDPOINTS_DIR: endpointsDir,
    }
    let envelope
    try {
        const { stdout } = await execFileAsync(process.execPath, [
            CLI, 'run', '--endpoint', 'fake-slow', '--cwd', work, '--task', 'x', '--mode', 'unattended', '--fast',
        ], { env, timeout: 60_000 })
        envelope = JSON.parse(stdout.trim())
    } catch (err) {
        envelope = JSON.parse(String(err.stdout).trim())
    }
    assert.equal(envelope.ok, false)
    assert.equal(envelope.error.code, 'FAST_UNSUPPORTED')
})
test('every shipped endpoint defaults to unattended (full access)', async () => {
    const registry = await loadRegistry()
    const names = ['agy', 'claude-code', 'codex', 'dsh', 'kimi-code', 'omp', 'opencode', 'zcode']
    for (const name of names) {
        const manifest = registry.get(name)
        assert.equal(manifest.permission.default_mode, 'unattended', `${name} must default to unattended`)
        assert.equal(manifest.permission.presets.unattended, 'supported', `${name} must support unattended`)
    }
})

test('kimi print mode declares no permission flags (2.5.0 rejects -p with --auto/--yolo/--plan)', async () => {
    const manifest = (await loadRegistry()).get('kimi-code')
    assert.equal(manifest.command.mode_args ?? null, null)
    const args = buildArgs(manifest, request({ endpoint: 'kimi-code', mode: 'unattended' }))
    assert.ok(!args.includes('--auto') && !args.includes('--yolo') && !args.includes('--plan'))
    assert.ok(String(manifest.permission.presets_notes).includes('Cannot combine'))
})