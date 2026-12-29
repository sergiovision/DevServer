"""PgQueuer consumer: picks jobs from the ``devserver-tasks`` queue and runs them.

Each job runs ``run_task`` in its own asyncio task, registered with
:data:`services.running_tasks.registry` so an operator's Cancel can stop it.
A job whose repository is busy, or whose task is out of quota, is not failed:
it is deferred with a delay and picked up again later.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from dataclasses import dataclass
from datetime import timedelta

import asyncpg
from pgqueuer import PgQueuer
from pgqueuer.models import Job
from pgqueuer.queries import Queries

from config import settings
from models.base import async_session
from models.task import Task
from services.agent_runner import run_task
from services.repo_lock import RepoLockBusy
from services.runner import outcome
from services.runner.parking import ResumeState, TaskParked
from services.runner.store import set_task_columns
from services.running_tasks import registry

logger = logging.getLogger(__name__)

ENTRYPOINT = "devserver-tasks"
#: How long a job waits before retrying a busy repository.
LOCK_RETRY_DELAY = timedelta(seconds=60)

_pgq: PgQueuer | None = None
_pool: asyncpg.Pool | None = None
_runner_task: asyncio.Task | None = None


class JobFailedError(RuntimeError):
    """Raised so PgQueuer records the job as failed."""


@dataclass(frozen=True)
class JobRequest:
    task_id: int
    billing_mode: str
    max_turns: int | None
    task_key: str = ""
    #: Set when the job continues a run that was parked for quota.
    resume: ResumeState | None = None

    @property
    def label(self) -> str:
        return self.task_key or f"task {self.task_id}"


def parse_job(job: Job) -> JobRequest | None:
    """Decode a job payload; None (logged) when it is unusable."""
    if not job.payload:
        logger.error("Job %s has no payload", job.id)
        return None
    try:
        data = json.loads(job.payload.decode())
    except json.JSONDecodeError, UnicodeDecodeError:
        logger.error("Job %s has invalid payload: %s", job.id, job.payload)
        return None
    if not data.get("taskId"):
        logger.error("Job %s has no taskId in payload: %s", job.id, data)
        return None
    return JobRequest(
        task_id=int(data["taskId"]),
        billing_mode=data.get("claudeMode", "max"),
        max_turns=data.get("maxTurns"),
        task_key=data.get("taskKey") or "",
        resume=ResumeState.from_payload(data.get("resume")),
    )


async def _requeue_later(
    queries: Queries, job: Job, request: JobRequest, *, delay: timedelta, payload: bytes | None
) -> None:
    """Re-enqueue the job with a delay; keep the task pointing at it."""
    (new_job_id,) = await queries.enqueue(
        ENTRYPOINT, payload, priority=job.priority, execute_after=delay
    )
    await set_task_columns(request.task_id, queue_job_id=str(new_job_id))
    logger.info(
        "Task %s: re-queued as job %s, due in %.0fs",
        request.task_id,
        new_job_id,
        delay.total_seconds(),
    )


def _parked_payload(job: Job, resume: ResumeState) -> bytes:
    data = json.loads((job.payload or b"{}").decode())
    return json.dumps({**data, "resume": resume.to_payload()}).encode()


async def _superseded(job: Job, request: JobRequest) -> bool:
    """True when the operator cancelled or restarted a task that was parked."""
    if request.resume is None:
        return False
    async with async_session() as db:
        task = await db.get(Task, request.task_id)
    return task is None or task.status != "queued" or task.queue_job_id != str(job.id)


async def execute_job(job: Job, queries: Queries) -> None:
    """Run one job to completion. Raises :class:`JobFailedError` on failure.

    Nothing else escapes: a bug or a database hiccup in one task marks that
    task failed and ends that job only, never the consumer.
    """
    request = parse_job(job)
    if request is None:
        return
    logger.info(
        "Processing job %s for task_id=%s (claude_mode=%s, max_turns=%s)",
        job.id,
        request.task_id,
        request.billing_mode,
        request.max_turns,
    )
    try:
        success = await _run_job(job, queries, request)
    except Exception as exc:
        logger.exception("Job %s (task %s) crashed", job.id, request.task_id)
        try:
            await outcome.record_crash(request.task_id, request.label, exc)
        except Exception:
            logger.exception("Could not record the crash of task %s", request.task_id)
        raise JobFailedError(f"Task {request.task_id} crashed: {exc}") from exc
    if not success:
        raise JobFailedError(f"Task {request.task_id} execution failed")
    logger.info("Job %s (task %s) handled", job.id, request.task_id)


async def _run_job(job: Job, queries: Queries, request: JobRequest) -> bool:
    """False when the task failed; True when it succeeded, waits or was stopped."""
    if await _superseded(job, request):
        logger.info("Job %s skipped: task %s has moved on", job.id, request.task_id)
        return True
    run = asyncio.create_task(
        run_task(
            request.task_id,
            claude_mode=request.billing_mode,
            max_turns=request.max_turns,
            resume=request.resume,
        ),
        name=f"task:{request.task_id}",
    )
    with registry.track(request.task_id, run):
        try:
            return await run
        except RepoLockBusy:
            await _requeue_later(queries, job, request, delay=LOCK_RETRY_DELAY, payload=job.payload)
        except TaskParked as parked:
            await _requeue_later(
                queries,
                job,
                request,
                delay=parked.request.delay,
                payload=_parked_payload(job, parked.request.resume),
            )
        except asyncio.CancelledError:
            if not registry.was_cancel_requested(request.task_id):
                raise  # the worker is shutting down
            logger.info("Job %s (task %s) cancelled by operator", job.id, request.task_id)
    return True


async def _create_pgqueuer() -> PgQueuer:
    global _pool
    # asyncpg wants the plain postgresql:// URL, not SQLAlchemy's +asyncpg form.
    db_url = settings.database_url.replace("postgresql+asyncpg://", "postgresql://", 1)
    _pool = await asyncpg.create_pool(db_url, min_size=2, max_size=10)
    pgq = PgQueuer.from_asyncpg_pool(_pool)
    queries = Queries.from_asyncpg_pool(_pool)

    @pgq.entrypoint(ENTRYPOINT, concurrency_limit=settings.worker_concurrency)
    async def process_task(job: Job) -> None:
        await execute_job(job, queries)

    return pgq


async def start_consumer() -> None:
    """Start the PgQueuer consumer in the background."""
    global _pgq, _runner_task
    logger.info(
        "Starting PgQueuer consumer (concurrency=%d, db=%s)",
        settings.worker_concurrency,
        settings.database_url.split("@")[-1] if "@" in settings.database_url else "local",
    )
    _pgq = await _create_pgqueuer()
    _runner_task = asyncio.create_task(_pgq.run())
    logger.info("PgQueuer consumer started")


async def stop_consumer() -> None:
    """Stop the consumer and close its connection pool."""
    global _pgq, _pool, _runner_task
    if _runner_task and not _runner_task.done():
        logger.info("Stopping PgQueuer consumer...")
        _runner_task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await _runner_task
    _runner_task = None
    if _pool is not None:
        await _pool.close()
        _pool = None
    _pgq = None
    logger.info("PgQueuer consumer stopped")


def get_consumer() -> PgQueuer | None:
    """Return the current PgQueuer instance (for status checks)."""
    return _pgq


def is_consumer_running() -> bool:
    """Check if the consumer task is alive."""
    return _runner_task is not None and not _runner_task.done()
