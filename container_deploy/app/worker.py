import asyncio
import json
import logging
import time
from typing import Optional
import redis.asyncio as aioredis

from app.config import Settings
from app.models.job import DeletionJob, DeploymentJob
from app.services.deployer_service import DeployerService

logger = logging.getLogger(__name__)

class DeploymentWorker:
    def __init__(
        self,
        redis_client: aioredis.Redis,
        deployer_service: DeployerService,
        settings: Settings
    ):
        self.redis = redis_client
        self.deployer_service = deployer_service
        self.settings = settings
        self.is_running = False

    async def start(self) -> None:
        """Starts worker consumer loop and recovery scanner."""
        self.is_running = True
        logger.info("DeploymentWorker started. Running stuck jobs recovery...")
        await self.recover_stuck_jobs()
        queue_names = [self.settings.DELETE_QUEUE_KEY, self.settings.QUEUE_NAME]
        logger.info("Listening on queues %s", queue_names)

        poll_timeout = self.settings.QUEUE_POLL_TIMEOUT_SECONDS
        consecutive_failures = 0

        while self.is_running:
            try:
                # Blocking poll; raises `poll_timeout` so shutdown checks are
                # responsive while keeping the billed-command rate low for
                # metered providers like Upstash.
                item = await self.redis.blpop(queue_names, timeout=poll_timeout)
                consecutive_failures = 0
                if not item:
                    continue

                _, raw_data = item
                if isinstance(raw_data, bytes):
                    payload_str = raw_data.decode("utf-8")
                else:
                    payload_str = str(raw_data)

                await self.handle_job(payload_str)
            except (TimeoutError, aioredis.TimeoutError):
                # Normal idle timeout waiting for queue items; continue listening
                consecutive_failures = 0
                continue
            except asyncio.CancelledError:
                logger.info("Worker cancelled, exiting loop.")
                break
            except (aioredis.ConnectionError, aioredis.RedisError) as e:
                # Remote/managed providers flake; back off instead of hot-looping.
                consecutive_failures += 1
                backoff = min(2 ** consecutive_failures, 60)
                logger.error(
                    f"Redis error in worker loop (failure {consecutive_failures}), "
                    f"retrying in {backoff}s: {e}"
                )
                await asyncio.sleep(backoff)
            except Exception as e:
                logger.error(f"Unexpected worker error: {e}", exc_info=True)
                await asyncio.sleep(1)

    def stop(self) -> None:
        self.is_running = False

    async def handle_job(self, raw_payload: str) -> None:
        try:
            data = json.loads(raw_payload)
            queue_name = self.settings.QUEUE_NAME
            if isinstance(data, dict) and data.get("action") == "delete":
                job = DeletionJob.model_validate(data)
                job_id = job.job_id
                queue_name = self.settings.DELETE_QUEUE_KEY
            else:
                job = DeploymentJob.model_validate(data)
                job_id = job.deployment_id
        except Exception as e:
            logger.error(f"Malformed job payload rejected: {raw_payload}. Error: {e}")
            return

        job_key = f"{job_id}:{job.retry_count}"
        # 1. Mark in processing set with timestamp
        await self.redis.hset(
            self.settings.PROCESSING_SET,
            job_key,
            json.dumps({"payload": data, "timestamp": time.time()})
        )

        try:
            logger.info("Starting job %s", job_id)
            if isinstance(job, DeletionJob):
                await self.deployer_service.execute_deletion(job)
            else:
                await self.deployer_service.execute(job)
            # 2. Success: remove from processing set
            await self.redis.hdel(self.settings.PROCESSING_SET, job_key)
            logger.info("Job %s completed", job_id)
        except Exception as e:
            logger.error("Job %s failed: %s", job_id, e)

            # Check bounded retry
            if job.retry_count < self.settings.MAX_JOB_RETRIES:
                job.retry_count += 1
                logger.info("Re-enqueuing %s (retry %s)", job_id, job.retry_count)
                await self.redis.rpush(
                    queue_name,
                    job.model_dump_json()
                )
            else:
                logger.error("Job %s exceeded max retries", job_id)
                if isinstance(job, DeploymentJob):
                    await self.deployer_service.mark_terminal_failed(
                        job.deployment_id, f"Exceeded max retries: {e}"
                    )
            await self.redis.hdel(self.settings.PROCESSING_SET, job_key)

    async def recover_stuck_jobs(self) -> None:
        """
        Scans processing set on worker startup. If a job has been in flight
        longer than JOB_TIMEOUT_SECONDS, re-enqueues it.
        """
        stuck_jobs = await self.redis.hgetall(self.settings.PROCESSING_SET)
        now = time.time()
        for key, raw_val in stuck_jobs.items():
            if isinstance(raw_val, bytes):
                raw_str = raw_val.decode("utf-8")
            else:
                raw_str = str(raw_val)

            try:
                entry = json.loads(raw_str)
                elapsed = now - entry["timestamp"]
                if elapsed > self.settings.JOB_TIMEOUT_SECONDS:
                    logger.warning(f"Recovering stuck job {key} (elapsed: {elapsed:.0f}s)")
                    payload = entry["payload"]
                    queue_name = (
                        self.settings.DELETE_QUEUE_KEY if payload.get("action") == "delete"
                        else self.settings.QUEUE_NAME
                    )
                    await self.redis.rpush(queue_name, json.dumps(payload))
                    await self.redis.hdel(self.settings.PROCESSING_SET, key)
            except Exception as e:
                logger.error(f"Failed to parse stuck job {key}: {e}")
