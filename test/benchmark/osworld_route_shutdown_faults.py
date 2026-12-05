"""Exercise route shutdown with a fake child and no relay socket or worker threads."""

import errno
from pathlib import Path
import signal
import sys
from unittest.mock import Mock, patch


def start_session(route, work, popen):
    relay_dir = work / "relay"
    relay_dir.mkdir()
    return route.Session([], {}, str(work), str(relay_dir / "relay.sock"),
                         str(work / "stderr"), popen=popen)


def original_fault(route, work, child, killpg):
    fault = route.HarnessFault("CLAUDE_EXITED")
    cleanup_error = OSError(errno.EIO, "fake wait error")
    child.wait.side_effect = cleanup_error
    killpg.side_effect = ProcessLookupError
    claude = work / "claude"
    claude.touch(mode=0o700)
    agent = route.ClaudeCodeAgent(str(work), "fake", 2, claude_command=str(claude),
                                  environ={})
    agent.myco_bind_trial("fake-task", "fake-run")
    agent._session = start_session(route, work, Mock(return_value=child))
    with patch.object(agent, "_predict", side_effect=fault):
        try:
            agent.predict("fake instruction")
        except (route.HarnessFault, OSError) as raised:
            assert raised is fault, "cleanup replaced the original CLAUDE_EXITED fault"
            assert raised.__cause__ is cleanup_error, "cleanup error was not chained"
        else:
            raise AssertionError("predict returned despite the harness fault")
    assert not (work / "relay").exists(), "relay directory survived failed cleanup"


def permission_error(route, work, child, killpg):
    child.poll.return_value = 0
    child.wait.return_value = 0
    # macOS can return EPERM when the leader has exited and only zombies remain.
    killpg.side_effect = [None, PermissionError(errno.EPERM, "fake zombie-only group")]
    session = start_session(route, work, Mock(return_value=child))
    with patch.object(route.time, "monotonic", return_value=0):
        try:
            session.close()
        except PermissionError as error:
            raise AssertionError("close propagated EPERM from the exited child's group") from error
    assert [call.args for call in killpg.call_args_list] == [
        (child.pid, signal.SIGTERM), (child.pid, 0)
    ]
    child.poll.assert_called_once_with()
    child.wait.assert_called_once_with(timeout=route.SESSION_KILL_WAIT_S)
    session.listener.close.assert_called_once_with()
    assert not (work / "relay").exists(), "relay directory survived close"


def shutdown_during_spawn(route, work, child, killpg):
    previous_handler = Mock()
    signal.signal(signal.SIGTERM, previous_handler)
    killpg.side_effect = ProcessLookupError

    def popen(*args, **kwargs):
        signal.raise_signal(signal.SIGTERM)
        killpg.assert_not_called()
        previous_handler.assert_not_called()
        return child

    try:
        start_session(route, work, popen)
    except SystemExit as exit_signal:
        assert exit_signal.code == 128 + signal.SIGTERM
    else:
        raise AssertionError("shutdown during spawn did not close the newly returned child")
    killpg.assert_called_once_with(child.pid, signal.SIGTERM)
    child.wait.assert_called_once_with(timeout=route.SESSION_KILL_WAIT_S)
    previous_handler.assert_called_once()
    assert previous_handler.call_args.args[0] == signal.SIGTERM
    assert not (work / "relay").exists(), "relay directory survived deferred close"


def restore_handlers(route, work, child, killpg):
    killpg.side_effect = ProcessLookupError
    signals = (signal.SIGTERM, signal.SIGINT)
    previous = {sig: Mock() for sig in signals}
    for sig, handler in previous.items():
        signal.signal(sig, handler)
    session = start_session(route, work, Mock(return_value=child))
    for sig, handler in previous.items():
        assert signal.getsignal(sig) is not handler, f"{sig.name} handler was never replaced"
    session.close()
    for sig, handler in previous.items():
        assert signal.getsignal(sig) is handler, f"close did not restore the prior {sig.name} handler"
        signal.raise_signal(sig)
        handler.assert_called_once()
        assert handler.call_args.args[0] == sig


if __name__ == "__main__":
    adapter_dir, work_dir, case = sys.argv[1:]
    sys.path.insert(0, adapter_dir)
    import myco_claude_code_agent as route

    cases = {
        "original-fault": original_fault,
        "permission-error": permission_error,
        "shutdown-during-spawn": shutdown_during_spawn,
        "restore-handlers": restore_handlers,
    }
    work = Path(work_dir) / case
    work.mkdir()
    child = Mock(pid=123)
    # Each case runs in its own Python process, including signal state.
    with (patch.object(route.socket, "socket"),
          patch.object(route.threading, "Thread"),
          patch.object(route.os, "killpg") as killpg):
        cases[case](route, work, child, killpg)
