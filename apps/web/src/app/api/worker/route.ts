import { NextRequest, NextResponse } from 'next/server';
import { exec, execFile, spawn } from 'child_process';
import { once } from 'events';
import { promisify } from 'util';
import path from 'path';
import os from 'os';
import { closeSync, existsSync, openSync } from 'fs';
import { query } from '@/lib/db';
import { callWorker } from '@/lib/route-utils';

/**
 * GET  /api/worker   → `{ running, status, pid }`
 * POST /api/worker   body: `{ action: 'start' | 'restart' | 'stop' }`
 *
 * Host-mode worker process control for the dashboard (Force Reopen). Not a
 * relay: it probes the worker over HTTP, then starts / kills the uvicorn
 * process directly and resets queue state a dead worker left behind.
 */

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const IS_WIN = process.platform === 'win32';

// Resolve the worker directory from env first, then fall back to a path
// derived from DEVSERVER_ROOT, then to a path relative to the Next.js cwd
// (which is apps/web/ in dev). Hardcoding an absolute path here previously
// caused Force Reopen to silently kill the worker without restarting it on
// every host except the original prod box.
const WORKER_DIR =
  process.env.WORKER_DIR ||
  (process.env.DEVSERVER_ROOT
    ? path.join(process.env.DEVSERVER_ROOT, 'apps', 'worker')
    : path.resolve(process.cwd(), '..', 'worker'));
const WORKER_LOG =
  process.env.WORKER_LOG || (IS_WIN ? path.join(os.tmpdir(), 'worker.log') : '/tmp/worker.log');
// venv layout differs by OS: POSIX `.venv/bin/uvicorn`, Windows `.venv\Scripts\uvicorn.exe`.
const WORKER_UVICORN = IS_WIN
  ? path.join(WORKER_DIR, '.venv', 'Scripts', 'uvicorn.exe')
  : path.join(WORKER_DIR, '.venv', 'bin', 'uvicorn');

async function isWorkerRunning(): Promise<boolean> {
  const res = await callWorker('/health', {}, 2000);
  return res?.ok ?? false;
}

/**
 * Clean up stale queue state left by a crashed/killed worker:
 * - Reset any tasks stuck in running/verifying/queued back to 'pending'
 * - Cancel any picked pgqueuer jobs
 * - Release all repo locks
 */
async function cleanupStaleQueue(): Promise<{ resetTasks: number; locksReleased: number }> {
  // Reset stuck tasks
  const resetResult = await query(
    `UPDATE tasks SET status = 'pending', queue_job_id = NULL, updated_at = NOW()
     WHERE status IN ('running', 'verifying', 'queued')
     RETURNING id`,
  );
  const resetTasks = resetResult.rows.length;

  // Cancel any picked (in-progress) pgqueuer jobs that are now orphaned
  await query(
    `UPDATE pgqueuer SET status = 'canceled', updated = NOW()
     WHERE entrypoint = 'devserver-tasks' AND status IN ('queued', 'picked')`,
  );

  // Release all repo locks
  const lockResult = await query('DELETE FROM repo_locks RETURNING repo_name');
  const locksReleased = lockResult.rows.length;

  return { resetTasks, locksReleased };
}

// PowerShell snippet that finds the uvicorn worker by command line (Windows has
// no pgrep, and tasklist can't filter on the command line).
const WIN_FIND_WORKER =
  `Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='uvicorn.exe'" ` +
  `| Where-Object { $_.CommandLine -like '*uvicorn*src.main*' }`;

async function getWorkerPid(): Promise<string | null> {
  try {
    if (IS_WIN) {
      const { stdout } = await execAsync(
        `powershell -NoProfile -Command "${WIN_FIND_WORKER} | Select-Object -First 1 -ExpandProperty ProcessId"`,
      );
      const pid = stdout.trim();
      return pid || null;
    }
    const { stdout } = await execAsync(`pgrep -f "uvicorn src.main" | head -n 1`);
    const pid = stdout.trim();
    return pid || null;
  } catch {
    return null;
  }
}

// Kill the running worker (no-op if none). Never throws.
async function killWorker(): Promise<void> {
  if (IS_WIN) {
    await execAsync(
      `powershell -NoProfile -Command "${WIN_FIND_WORKER} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
    ).catch(() => {});
    return;
  }
  await execAsync(`pkill -f "uvicorn src.main" 2>/dev/null; true`).catch(() => {});
}

// Start a detached worker that survives the Next.js parent process (and dev
// HMR reloads), logging to WORKER_LOG. Returns its PID. Arguments go straight to
// the process, never through a shell: the paths come from the environment.
async function startWorker(): Promise<string> {
  if (!IS_WIN) {
    await execFileAsync('find', [
      path.join(WORKER_DIR, 'src'), '-name', '*.pyc', '-delete',
    ]).catch(() => {});
  }
  const out = openSync(WORKER_LOG, 'a');
  try {
    const child = spawn(
      WORKER_UVICORN,
      [
        'src.main:app',
        // Loopback by default, as in scripts/start.sh: the worker has no auth.
        '--host', process.env.WORKER_BIND || '127.0.0.1',
        '--port', process.env.WORKER_PORT || '8000',
      ],
      {
        cwd: WORKER_DIR,
        env: { ...process.env, PYTHONPATH: 'src' },
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      },
    );
    await once(child, 'spawn'); // rejects when the binary cannot be started
    child.unref();
    return String(child.pid ?? '');
  } finally {
    closeSync(out);
  }
}

export async function GET() {
  try {
    const running = await isWorkerRunning();

    if (!running) {
      return NextResponse.json({ running: false, status: null, pid: null });
    }

    const [res, pid] = await Promise.all([
      callWorker('/internal/status', {}, 5000),
      getWorkerPid(),
    ]);
    // The health probe passed but the status call did not answer: same
    // "not running" answer the thrown fetch used to produce.
    if (!res) return NextResponse.json({ running: false, status: null, pid: null });
    const status: unknown = await res.json();
    return NextResponse.json({ running: true, status, pid });
  } catch (err) {
    console.error('GET /api/worker error:', err);
    return NextResponse.json({ running: false, status: null, pid: null });
  }
}

export async function POST(request: NextRequest) {
  const { action } = await request.json();

  if (action === 'restart' || action === 'start') {
    try {
      // Preflight: refuse to kill the running worker if we can't start the new
      // one. Force Reopen used to leave the system in a half-broken state when
      // WORKER_DIR pointed to a path that didn't exist on this host.
      if (!existsSync(WORKER_DIR)) {
        return NextResponse.json(
          { success: false, error: `WORKER_DIR does not exist: ${WORKER_DIR}. Set WORKER_DIR or DEVSERVER_ROOT in env.` },
          { status: 500 },
        );
      }
      if (!existsSync(WORKER_UVICORN)) {
        return NextResponse.json(
          { success: false, error: `uvicorn not found at ${WORKER_UVICORN}. Run \`uv sync\` in apps/worker.` },
          { status: 500 },
        );
      }

      // 1. Clean up stale queue jobs and locks before killing the old process
      const cleanup = await cleanupStaleQueue();
      console.log('Queue cleanup:', cleanup);

      // 2. Kill existing worker, then give it a moment to release the port.
      await killWorker();
      await new Promise((r) => setTimeout(r, 1000));

      // 3. Start new worker, detached so it survives the Next.js parent.
      const pid = await startWorker();

      // 4. Wait briefly then verify it came up
      await new Promise((r) => setTimeout(r, 2500));
      const running = await isWorkerRunning();

      return NextResponse.json({ success: true, pid, running, cleanup });
    } catch (err) {
      console.error('Worker restart error:', err);
      return NextResponse.json({ success: false, error: String(err) }, { status: 500 });
    }
  }

  if (action === 'stop') {
    try {
      const cleanup = await cleanupStaleQueue();
      await killWorker();
      return NextResponse.json({ success: true, cleanup });
    } catch (err) {
      return NextResponse.json({ success: false, error: String(err) }, { status: 500 });
    }
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
