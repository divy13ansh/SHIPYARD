import pytest
from unittest.mock import AsyncMock, MagicMock

from app.models.job import DeletionJob, DeploymentJob, ServiceConfigSnapshot
from app.services.deployer_service import DeployerService, build_deploy_hostname

class MockPoolContext:
    def __init__(self, conn):
        self.conn = conn

    async def __aenter__(self):
        return self.conn

    async def __aexit__(self, exc_type, exc_val, exc_tb):
        pass

@pytest.fixture
def mock_conn():
    conn = AsyncMock()
    conn.execute = AsyncMock(return_value="UPDATE 1")
    conn.fetchval = AsyncMock(return_value="deploying")
    return conn

@pytest.fixture
def mock_db_pool(mock_conn):
    pool = MagicMock()
    pool.acquire.return_value = MockPoolContext(mock_conn)
    return pool

@pytest.fixture
def mock_image_builder():
    builder = MagicMock()
    builder.build = AsyncMock(return_value="shipyard-app/web:dep_100")
    return builder

@pytest.fixture
def mock_docker_runner():
    runner = MagicMock()
    runner.run_container = AsyncMock(return_value="cnt_456")
    runner.get_container_status = AsyncMock(return_value="running")
    runner.get_container_logs = AsyncMock(return_value="Server started on port 3000")
    runner.get_container_ip = AsyncMock(return_value="172.17.0.9")
    runner.probe_port = AsyncMock(return_value=True)
    runner.remove_container = AsyncMock()
    runner.stop_container = AsyncMock()
    runner.find_containers_by_label = AsyncMock(return_value=[])
    return runner

@pytest.fixture
def deployer(mock_db_pool, mock_image_builder, mock_docker_runner):
    return DeployerService(
        db_pool=mock_db_pool,
        image_builder=mock_image_builder,
        docker_runner=mock_docker_runner
    )

@pytest.fixture
def sample_job():
    return DeploymentJob(
        deployment_id="dep_100",
        service_id="svc_200",
        project_id="prj_300",
        commit_sha="abcdef",
        branch="main",
        config_snapshot=ServiceConfigSnapshot(
            service_id="svc_200",
            project_id="prj_300",
            service_name="web",
            service_type="backend",
            repository="https://github.com/org/web.git",
            branch="main",
            root_directory=".",
            build_command="npm run build",
            start_command="npm start"
        )
    )

@pytest.mark.asyncio
async def test_execute_happy_path(deployer, sample_job, mock_conn, mock_docker_runner):
    await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    # Check docker runner invocation
    mock_docker_runner.run_container.assert_awaited_once()
    call_kwargs = mock_docker_runner.run_container.call_args[1]
    assert "shipyard-web-dep_100" in call_kwargs["container_name"]
    assert call_kwargs["image_tag"] == "shipyard-app/web:dep_100"

    # Check execute calls on PostgreSQL connection
    executed_queries = [call[0][0] for call in mock_conn.execute.call_args_list]
    
    # Assert events were recorded in deployment_events
    assert any("INSERT INTO deployment_events" in q for q in executed_queries)
    # Assert logs were recorded in deployment_logs
    assert any("INSERT INTO deployment_logs" in q for q in executed_queries)
    # Assert updates to deployments table
    assert any("UPDATE deployments" in q for q in executed_queries)

    # Find final update call
    update_calls = [call for call in mock_conn.execute.call_args_list if "UPDATE deployments" in call[0][0]]
    last_update = update_calls[-1]
    args = last_update[0]
    assert args[1] == "healthy"  # $1: status
    assert any(call.args[1] == "deploying" and call.args[5] == "cnt_456" for call in update_calls)
    # Keyed on the service id, so a redeploy keeps the same public address.
    assert args[6] == "https://shipyard-web-svc-200.divy13ansh.in"  # $6: deployment_url

    # Traefik routing labels must be attached for dynamic ingress
    assert call_kwargs["labels"]["traefik.enable"] == "true"
    assert any("Host(`shipyard-web-svc-200.divy13ansh.in`)" in v for v in call_kwargs["labels"].values())

@pytest.mark.asyncio
async def test_execute_lowercases_image_tag_for_mixed_case_service(deployer, sample_job, mock_image_builder, mock_docker_runner):
    """docker build rejects uppercase repository names; the tag must be sanitized."""
    sample_job.config_snapshot.service_name = "NightMark App"

    await deployer.execute(sample_job, healthcheck_max_retries=1, poll_interval=0.01)

    build_kwargs = mock_image_builder.build.call_args[1]
    assert build_kwargs["tag"] == "shipyard-app/nightmark-app:dep_100"
    assert mock_docker_runner.run_container.call_args[1]["image_tag"] == "shipyard-app/nightmark-app:dep_100"


def test_sanitize_image_name_cases():
    from app.services.deployer_service import sanitize_image_name

    assert sanitize_image_name("NightMark") == "nightmark"
    assert sanitize_image_name("NightMark App") == "nightmark-app"
    assert sanitize_image_name("NightMark/backend") == "nightmark-backend"
    assert sanitize_image_name("--weird__name--") == "weird__name"
    assert sanitize_image_name("") == "app"


@pytest.mark.asyncio
async def test_execute_persists_build_output_in_deployment_logs(deployer, sample_job, mock_conn, mock_image_builder):
    """GET /deployments/{id}/logs must show build output, not only runtime logs."""
    async def fake_build(**kwargs):
        await kwargs["on_output"]("#8 [4/4] RUN npm run build\nnpm error Missing script: \"build\"\n")
        return "shipyard-app/web:dep_100"

    mock_image_builder.build = AsyncMock(side_effect=fake_build)

    await deployer.execute(sample_job, healthcheck_max_retries=1, poll_interval=0.01)

    log_calls = [c for c in mock_conn.execute.call_args_list if "INSERT INTO deployment_logs" in c[0][0]]
    contents = [c[0][4] for c in log_calls]
    assert any("Missing script" in text for text in contents)


@pytest.mark.asyncio
async def test_execute_build_failure(deployer, sample_job, mock_conn, mock_image_builder):
    mock_image_builder.build = AsyncMock(side_effect=Exception("Compilation error"))

    with pytest.raises(Exception) as exc:
        await deployer.execute(sample_job)
    assert "Compilation error" in str(exc.value)

    # Assert failed state set in deployments
    update_calls = [call for call in mock_conn.execute.call_args_list if "UPDATE deployments" in call[0][0]]
    last_update = update_calls[-1]
    assert last_update[0][1] == "failed"

    # Assert DEPLOYMENT_FAILED event inserted
    event_calls = [call for call in mock_conn.execute.call_args_list if "INSERT INTO deployment_events" in call[0][0]]
    last_event = event_calls[-1]
    assert last_event[0][3] == "DEPLOYMENT_FAILED"
    assert "Build failure" in last_event[0][4]

@pytest.mark.asyncio
async def test_execute_container_run_failure(deployer, sample_job, mock_conn, mock_docker_runner):
    mock_docker_runner.run_container = AsyncMock(side_effect=Exception("Docker engine unavailable"))

    with pytest.raises(Exception) as exc:
        await deployer.execute(sample_job)
    assert "Docker engine unavailable" in str(exc.value)

    update_calls = [call for call in mock_conn.execute.call_args_list if "UPDATE deployments" in call[0][0]]
    last_update = update_calls[-1]
    assert last_update[0][1] == "failed"

    event_calls = [call for call in mock_conn.execute.call_args_list if "INSERT INTO deployment_events" in call[0][0]]
    last_event = event_calls[-1]
    assert last_event[0][3] == "DEPLOYMENT_FAILED"
    assert "Workload creation failed" in last_event[0][4]

@pytest.mark.asyncio
async def test_execute_probes_declared_port(deployer, sample_job, mock_docker_runner):
    sample_job.config_snapshot.ports = [{"containerPort": 5000}]

    await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    mock_docker_runner.get_container_ip.assert_awaited()
    mock_docker_runner.probe_port.assert_awaited_with("172.17.0.9", 5000)


@pytest.mark.asyncio
async def test_execute_running_but_unreachable_fails(deployer, sample_job, mock_conn, mock_docker_runner):
    """Running container with no listener must fail, not be reported healthy."""
    sample_job.config_snapshot.ports = [{"containerPort": 5000}]
    mock_docker_runner.probe_port = AsyncMock(return_value=False)
    mock_docker_runner.get_container_logs = AsyncMock(
        return_value=" * Running on http://127.0.0.1:5000\nINFO:werkzeug:Press CTRL+C to quit"
    )

    with pytest.raises(TimeoutError) as exc:
        await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    assert "bound to loopback" in str(exc.value)

    update_calls = [call for call in mock_conn.execute.call_args_list if "UPDATE deployments" in call[0][0]]
    assert update_calls[-1][0][1] == "failed"
    event_calls = [call for call in mock_conn.execute.call_args_list if "INSERT INTO deployment_events" in call[0][0]]
    event_types = [c[0][3] for c in event_calls]
    assert "UNREACHABLE_PORT" in event_types
    assert "RELEASE_HEALTHY" not in event_types
    # ...and the broken workload must not be left running on the host
    mock_docker_runner.remove_container.assert_awaited_once_with("cnt_456")


@pytest.mark.asyncio
async def test_execute_cleanup_failure_does_not_mask_error(deployer, sample_job, mock_docker_runner):
    sample_job.config_snapshot.ports = [{"containerPort": 5000}]
    mock_docker_runner.probe_port = AsyncMock(return_value=False)
    mock_docker_runner.remove_container = AsyncMock(side_effect=Exception("docker rm failed"))

    with pytest.raises(TimeoutError):
        await deployer.execute(sample_job, healthcheck_max_retries=1, poll_interval=0.01)


def test_diagnose_unreachable_cases():
    from app.services.deployer_service import DeployerService

    svc = DeployerService.__new__(DeployerService)

    loopback = svc.diagnose_unreachable("* Running on http://127.0.0.1:5000", [5000])
    assert "loopback" in loopback and "5000" in loopback

    localhost = svc.diagnose_unreachable("listening on http://localhost:8000", [8000])
    assert "loopback" in localhost

    silent = svc.diagnose_unreachable("sh: python: not found", [5000])
    assert "loopback" not in silent
    assert "0.0.0.0" in silent


@pytest.mark.asyncio
async def test_execute_health_check_timeout(deployer, sample_job, mock_conn, mock_docker_runner):
    mock_docker_runner.get_container_status = AsyncMock(return_value="exited")

    with pytest.raises(TimeoutError):
        await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    update_calls = [call for call in mock_conn.execute.call_args_list if "UPDATE deployments" in call[0][0]]
    last_update = update_calls[-1]
    assert last_update[0][1] == "failed"


@pytest.mark.asyncio
async def test_execute_reconciles_env_var_port_over_default_ports(deployer, sample_job, mock_docker_runner):
    """When PORT=4000 is specified in env_vars, primary_port and Traefik routing must use 4000."""
    sample_job.config_snapshot.ports = [{"containerPort": 3000}]
    sample_job.config_snapshot.env_vars = [{"key": "PORT", "value": "4000"}]

    await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    call_kwargs = mock_docker_runner.run_container.call_args[1]
    # Check Traefik routed to port 4000
    assert any("loadbalancer.server.port=4000" in v or k.endswith("loadbalancer.server.port") and v == "4000"
               for k, v in call_kwargs["labels"].items())
    # Check effective ports
    assert call_kwargs["ports"][0]["containerPort"] == 4000
    # Check probe probed port 4000
    mock_docker_runner.probe_port.assert_awaited_with("172.17.0.9", 4000)


@pytest.mark.asyncio
async def test_execute_injects_port_when_missing_from_env_vars(deployer, sample_job, mock_docker_runner):
    """12-factor apps expect $PORT. When missing, the deployer should inject PORT=<primary_port>."""
    sample_job.config_snapshot.ports = [{"containerPort": 8080}]
    sample_job.config_snapshot.env_vars = [{"key": "DATABASE_URL", "value": "postgres://..."}]

    await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    call_kwargs = mock_docker_runner.run_container.call_args[1]
    env_keys = {ev["key"]: ev.get("value") for ev in call_kwargs["env_vars"]}
    assert env_keys.get("PORT") == "8080"


def test_diagnose_unreachable_with_active_listeners():
    from app.services.deployer_service import DeployerService

    svc = DeployerService.__new__(DeployerService)

    # Detects loopback listener
    loopback_msg = svc.diagnose_unreachable("", [3000], active_listeners=[("loopback", 5000)])
    assert "bound to loopback" in loopback_msg
    assert "127.0.0.1:5000" in loopback_msg

    # Detects port mismatch (app opened 4000, but route expected 3000)
    mismatch_msg = svc.diagnose_unreachable("", [3000], active_listeners=[("all", 4000)])
    assert "listening on port 4000" in mismatch_msg
    assert "route traffic to port 3000" in mismatch_msg

    # Detects premature container exit/crash
    crash_msg = svc.diagnose_unreachable("Error: pg_config not found\nexit code 1", [5000], container_status="exited")
    assert "crashed or exited prematurely" in crash_msg
    assert "exit code 1" in crash_msg


# --- stable per-service hostname ---------------------------------------------
# The hostname used to embed the deployment id, so every redeploy moved the
# service to a new address. Anything holding a reference to "the API" - a
# frontend built against it, most of all - broke on the next deploy.

def test_build_deploy_hostname_is_stable_across_deployments():
    first = build_deploy_hostname("web", "svc_abcdef123456", "dep_111")
    second = build_deploy_hostname("web", "svc_abcdef123456", "dep_999")
    assert first == second

def test_build_deploy_hostname_distinguishes_same_named_services():
    """Service names are unique per project, not globally."""
    a = build_deploy_hostname("api", "svc_aaaaaaaa1111", "dep_1")
    b = build_deploy_hostname("api", "svc_bbbbbbbb2222", "dep_1")
    assert a != b

def test_build_deploy_hostname_is_dns_safe():
    host = build_deploy_hostname("My Cool API!", "svc_abcdef123456", "dep_1")
    label = host.split(".")[0]
    assert label == label.lower()
    assert all(c.isalnum() or c == "-" for c in label), label
    assert not label.startswith("-") and not label.endswith("-")

def test_build_deploy_hostname_falls_back_to_deployment_id():
    """A hand-pushed Redis job with no service_id must still get a valid host."""
    host = build_deploy_hostname("web", "", "dep_abcdef99")
    assert "shipyard-web-" in host
    assert ".." not in host and "--" not in host

# --- cutover ------------------------------------------------------------------

@pytest.mark.asyncio
async def test_execute_retires_previous_container_once_healthy(
    deployer, sample_job, mock_docker_runner
):
    mock_docker_runner.find_containers_by_label = AsyncMock(
        return_value=["old_container_111", "cnt_456"]
    )
    await deployer.execute(sample_job, healthcheck_max_retries=2, poll_interval=0.01)

    mock_docker_runner.stop_container.assert_awaited_once_with("old_container_111")
    mock_docker_runner.remove_container.assert_awaited_once_with("old_container_111")

@pytest.mark.asyncio
async def test_execute_keeps_previous_container_when_new_one_is_unhealthy(
    deployer, sample_job, mock_docker_runner
):
    """A failed deploy must never take the running version down."""
    mock_docker_runner.find_containers_by_label = AsyncMock(
        return_value=["old_container_111", "cnt_456"]
    )
    mock_docker_runner.probe_port = AsyncMock(return_value=False)
    mock_docker_runner.get_listening_ports = AsyncMock(return_value=[])

    with pytest.raises(TimeoutError):
        await deployer.execute(sample_job, healthcheck_max_retries=1, poll_interval=0.01)

    assert "old_container_111" not in [
        c.args[0] for c in mock_docker_runner.stop_container.await_args_list
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_at", ["queued", "building", "docker_run", "probe"])
async def test_cancelled_deployment_never_promotes_or_retires_previous_workload(
    deployer, sample_job, mock_conn, mock_image_builder, mock_docker_runner, cancel_at
):
    status = "cancelled" if cancel_at == "queued" else "queued"

    async def write(query, *args):
        nonlocal status
        if "UPDATE deployments" not in query:
            return "INSERT 0 1"
        assert "status NOT IN ('cancelled', 'healthy', 'rolled_back')" in query
        if status == "cancelled":
            return "UPDATE 0"
        status = args[0]
        return "UPDATE 1"

    async def get_status(*args):
        return status

    async def build(**kwargs):
        nonlocal status
        if cancel_at == "building":
            status = "cancelled"

    async def run(**kwargs):
        nonlocal status
        if cancel_at == "docker_run":
            status = "cancelled"
        return "cnt_456"

    async def probe(*args):
        nonlocal status
        status = "cancelled"
        return True

    mock_conn.execute.side_effect = write
    mock_conn.fetchval.side_effect = get_status
    mock_image_builder.build.side_effect = build
    mock_docker_runner.run_container.side_effect = run
    mock_docker_runner.probe_port.side_effect = probe
    await deployer.execute(sample_job, healthcheck_max_retries=1, poll_interval=0)

    assert status == "cancelled"
    if cancel_at == "queued":
        mock_image_builder.build.assert_not_awaited()
    if cancel_at in ("queued", "building"):
        mock_docker_runner.run_container.assert_not_awaited()
    else:
        mock_docker_runner.remove_container.assert_awaited_once_with("cnt_456")
    mock_docker_runner.stop_container.assert_not_awaited()
    events = [c.args[3] for c in mock_conn.execute.call_args_list if "INSERT INTO deployment_events" in c.args[0]]
    assert "RELEASE_HEALTHY" not in events


@pytest.mark.asyncio
async def test_job_for_deleted_service_is_not_recreated(deployer, sample_job, mock_conn, mock_image_builder):
    mock_conn.execute.return_value = "UPDATE 0"
    mock_conn.fetchval.return_value = None
    await deployer.execute(sample_job)
    mock_conn.execute.assert_awaited_once()
    mock_image_builder.build.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["service", "project"])
@pytest.mark.parametrize("entity_exists", [False, True])
async def test_teardown_waits_for_resource_deletion(
    deployer, mock_conn, mock_docker_runner, scope, entity_exists
):
    mock_conn.fetchval.return_value = 1 if entity_exists else None
    job = DeletionJob(
        action="delete", job_id="del_1", container_id="old", after_delete=scope,
        project_id="project_1", service_id="service_1",
    )
    await deployer.execute_deletion(job)
    assert "FOR KEY SHARE" in mock_conn.fetchval.call_args.args[0]
    assert mock_conn.fetchval.call_args.args[1] == f"{scope}_1"
    if entity_exists:
        mock_docker_runner.remove_container.assert_not_awaited()
    else:
        mock_docker_runner.remove_container.assert_awaited_once_with("old")


@pytest.mark.asyncio
async def test_legacy_service_deletion_job_preserves_containers_for_existing_service(
    deployer, mock_conn, mock_docker_runner
):
    mock_conn.fetchval.return_value = 1
    await deployer.execute_deletion(DeletionJob(
        action="delete", job_id="legacy", container_id="live",
        reason="service_deleted", service_id="svc_1",
    ))
    mock_docker_runner.remove_container.assert_not_awaited()

@pytest.mark.asyncio
async def test_retire_superseded_never_touches_the_new_container(
    deployer, mock_docker_runner
):
    mock_docker_runner.find_containers_by_label = AsyncMock(
        return_value=["cnt_456_full_id", "other_999"]
    )
    retired = await deployer.retire_superseded_containers(
        "dep_100", "svc_200", "cnt_456_full_id"
    )
    assert retired == 1
    mock_docker_runner.stop_container.assert_awaited_once_with("other_999")

@pytest.mark.asyncio
async def test_retire_superseded_survives_a_docker_failure(
    deployer, mock_docker_runner
):
    """A stubborn old container must not turn a good deployment into a failure."""
    mock_docker_runner.find_containers_by_label = AsyncMock(return_value=["stuck_1"])
    mock_docker_runner.stop_container = AsyncMock(side_effect=RuntimeError("daemon busy"))

    retired = await deployer.retire_superseded_containers("dep_100", "svc_200", "cnt_new")
    assert retired == 0

@pytest.mark.asyncio
async def test_retire_superseded_noops_without_a_service_id(deployer, mock_docker_runner):
    retired = await deployer.retire_superseded_containers("dep_100", "", "cnt_new")
    assert retired == 0
    mock_docker_runner.find_containers_by_label.assert_not_awaited()
