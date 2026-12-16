import asyncio

import pytest
from unittest.mock import AsyncMock, patch

from app.services.docker_runner import DockerRunner, DockerRunnerException

@pytest.fixture
def runner():
    return DockerRunner()

@pytest.mark.asyncio
async def test_run_container_success(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        # First call is docker rm -f, second is docker run -d
        mock_cmd.side_effect = [
            (0, "shipyard-web-123\n"),
            (0, "c1a2b3d4e5f67890abcdef\n")
        ]

        container_id = await runner.run_container(
            container_name="shipyard-web-123",
            image_tag="shipyard-app/web:123",
            ports=[{"containerPort": 8080, "hostPort": 8080}],
            resources={"memoryLimit": "256Mi", "cpuLimit": 0.5},
            env_vars=[{"key": "NODE_ENV", "value": "production"}],
            labels={"shipyard.deployment_id": "dep_123"}
        )

        assert container_id == "c1a2b3d4e5f6"
        assert mock_cmd.call_count == 2
        # Check docker run arguments
        run_args = mock_cmd.call_args_list[1][0][0]
        assert "run" in run_args
        assert "-d" in run_args
        assert "--name" in run_args
        assert "shipyard-web-123" in run_args
        # Deployed workloads must survive a host reboot / docker daemon restart
        assert "--restart" in run_args
        assert run_args[run_args.index("--restart") + 1] == "unless-stopped"
        assert "-p" in run_args
        assert "8080:8080" in run_args
        assert "--memory" in run_args
        assert "256m" in run_args
        assert "--cpus" in run_args
        assert "0.5" in run_args
        assert "-e" in run_args
        assert "NODE_ENV=production" in run_args
        assert "--label" in run_args
        assert "shipyard.deployment_id=dep_123" in run_args
        assert "shipyard-app/web:123" in run_args

@pytest.mark.asyncio
async def test_run_container_failure(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.side_effect = [
            (0, ""),
            (1, "docker: Error response from daemon: port already allocated\n")
        ]

        with pytest.raises(DockerRunnerException) as exc:
            await runner.run_container(
                container_name="test-fail",
                image_tag="test:latest",
                ports=[],
                resources={},
                env_vars=[]
            )
        assert "docker run failed" in str(exc.value)

@pytest.mark.asyncio
async def test_run_container_allows_restart_policy_override(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.side_effect = [(0, ""), (0, "c1a2b3d4e5f67890abcdef\n")]

        await runner.run_container(
            container_name="shipyard-web-123",
            image_tag="shipyard-app/web:123",
            ports=[],
            resources={},
            env_vars=[],
            restart_policy="on-failure:5"
        )

        run_args = mock_cmd.call_args_list[1][0][0]
        assert run_args[run_args.index("--restart") + 1] == "on-failure:5"

@pytest.mark.asyncio
async def test_get_container_status(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (0, "running\n")
        status = await runner.get_container_status("c1a2b3d4e5f6")
        assert status == "running"

        mock_cmd.return_value = (1, "No such container")
        status_err = await runner.get_container_status("nonexistent")
        assert status_err == "unknown"

@pytest.mark.asyncio
async def test_get_container_ip(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (0, "172.17.0.6 ")
        assert await runner.get_container_ip("c1a2b3d4e5f6") == "172.17.0.6"

        mock_cmd.return_value = (0, " ")
        assert await runner.get_container_ip("c1a2b3d4e5f6") is None

        mock_cmd.return_value = (1, "No such container")
        assert await runner.get_container_ip("missing") is None


@pytest.mark.asyncio
async def test_probe_port_detects_listener_and_refused():
    # A real loopback listener stands in for the container's process.
    server = await asyncio.start_server(lambda r, w: w.close(), "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        assert await DockerRunner().probe_port("127.0.0.1", port) is True
    finally:
        server.close()
        await server.wait_closed()

    # Port is now free: a container that is "running" but bound to loopback
    # looks exactly like this from Traefik's side.
    assert await DockerRunner().probe_port("127.0.0.1", port) is False


@pytest.mark.asyncio
async def test_get_container_logs(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (0, "Log line 1\nLog line 2\n")
        logs = await runner.get_container_logs("c1a2b3d4e5f6")
        assert "Log line 1" in logs
        assert "Log line 2" in logs

@pytest.mark.asyncio
async def test_stop_container(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (0, "c1a2b3d4e5f6\n")
        await runner.stop_container("c1a2b3d4e5f6")
        mock_cmd.assert_awaited_once_with(["docker", "stop", "c1a2b3d4e5f6"], timeout=15)


@pytest.mark.asyncio
async def test_remove_container(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (0, "c1a2b3d4e5f6\n")
        await runner.remove_container("c1a2b3d4e5f6")
        mock_cmd.assert_awaited_once_with(["docker", "rm", "-f", "--", "c1a2b3d4e5f6"], timeout=20)


@pytest.mark.asyncio
async def test_remove_container_ignores_missing_container_but_raises_daemon_failure(runner):
    with patch.object(runner, "_run_cmd", new_callable=AsyncMock) as mock_cmd:
        mock_cmd.return_value = (1, "Error response from daemon: No such container: old")
        await runner.remove_container("old")

        mock_cmd.return_value = (1, "Cannot connect to the Docker daemon")
        with pytest.raises(DockerRunnerException, match="Cannot connect"):
            await runner.remove_container("old")
