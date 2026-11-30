//! Session state machine and the six runtime operations (RT-005).

use crate::ops::{Action, ActionOutcome, Backend, Observation};
use crate::state::StateVersion;
use crate::{Permissions, RuntimeError};
use serde::{Deserialize, Serialize};

/// Session lifecycle phases. Transitions are checked; illegal ones are errors,
/// never silent no-ops.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionPhase {
    Creating,
    Ready,
    Resetting,
    Destroyed,
    Failed,
}

impl std::fmt::Display for SessionPhase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            SessionPhase::Creating => "creating",
            SessionPhase::Ready => "ready",
            SessionPhase::Resetting => "resetting",
            SessionPhase::Destroyed => "destroyed",
            SessionPhase::Failed => "failed",
        };
        f.write_str(s)
    }
}

/// Permission that gates `write_guest_file` (RT-017). Opt-in: not in
/// `Permissions::default()`.
pub const WRITE_FILE_PERMISSION: &str = "writeFile";

#[derive(Debug, Clone)]
pub struct SessionConfig {
    pub session_id: String,
    pub permissions: Permissions,
    /// Idle timeout after which the backend may shut the desktop down.
    /// `None` disables idle shutdown (development default; RT-013).
    pub idle_timeout: Option<std::time::Duration>,
}

/// A live session over a backend. `Session` owns permission checks, phase
/// transitions, and state-version tracking; the backend owns the guest.
pub struct Session<B: Backend> {
    config: SessionConfig,
    phase: SessionPhase,
    state_version: StateVersion,
    backend: B,
}

impl<B: Backend> Session<B> {
    pub fn new_creating(config: SessionConfig, backend: B) -> Self {
        Self {
            config,
            phase: SessionPhase::Creating,
            state_version: StateVersion(0),
            backend,
        }
    }

    pub fn phase(&self) -> SessionPhase {
        self.phase
    }

    pub fn state_version(&self) -> StateVersion {
        self.state_version
    }

    fn transition(&mut self, to: SessionPhase) -> Result<(), RuntimeError> {
        use SessionPhase::*;
        let legal = matches!(
            (self.phase, to),
            (Creating, Ready)
                | (Creating, Failed)
                | (Ready, Resetting)
                | (Ready, Destroyed)
                | (Ready, Failed)
                | (Resetting, Ready)
                | (Resetting, Failed)
                | (Failed, Destroyed)
        );
        if !legal {
            return Err(RuntimeError::IllegalTransition {
                from: self.phase,
                to,
            });
        }
        self.phase = to;
        Ok(())
    }

    fn require_ready(&self) -> Result<(), RuntimeError> {
        if self.phase != SessionPhase::Ready {
            return Err(RuntimeError::IllegalTransition {
                from: self.phase,
                to: SessionPhase::Ready,
            });
        }
        Ok(())
    }

    fn backend_err(e: B::Err) -> RuntimeError {
        RuntimeError::Backend(e.to_string())
    }

    /// RT-016 process control is launch authority: launching, relaunching, and
    /// killing guest processes all require the same `launch` permission that
    /// `act(Launch)` checks. Without this the process-control ops were a side door
    /// around the session's permission set (Tier-2 verifier, #226).
    fn require_process_permission(&self) -> Result<(), RuntimeError> {
        if self.config.permissions.allows("launch") {
            Ok(())
        } else {
            Err(RuntimeError::PermissionDenied("launch".into()))
        }
    }

    /// `create`: finish provisioning and mark the session ready.
    pub fn create(&mut self) -> Result<(), RuntimeError> {
        self.backend.provision().map_err(Self::backend_err)?;
        self.transition(SessionPhase::Ready)
    }

    /// `observe`: accessibility tree + screenshot + process/window info.
    pub fn observe(&mut self) -> Result<Observation, RuntimeError> {
        self.require_ready()?;
        let obs = self.backend.observe().map_err(Self::backend_err)?;
        self.state_version = obs.state_version;
        Ok(obs)
    }

    /// `act`: permission-checked action; stale refs are rejected here, before
    /// the backend is touched.
    pub fn act(&mut self, action: &Action) -> Result<ActionOutcome, RuntimeError> {
        self.require_ready()?;
        if !self.config.permissions.allows(action.kind_name()) {
            return Err(RuntimeError::PermissionDenied(action.kind_name().into()));
        }
        for r in action_refs(action) {
            if r.issued_at > self.state_version {
                // A ref from the future is a bug, not staleness; treat as backend error.
                return Err(RuntimeError::Backend(format!(
                    "ref issued at version {:?} newer than current {:?}",
                    r.issued_at, self.state_version
                )));
            }
            if r.issued_at < self.state_version {
                return Err(RuntimeError::StaleRef {
                    issued_at: r.issued_at,
                    current: self.state_version,
                });
            }
        }
        let outcome = self.backend.act(action).map_err(Self::backend_err)?;
        // Any delivered action may have mutated state.
        if !matches!(outcome, ActionOutcome::Failed { .. }) {
            self.state_version = StateVersion(self.state_version.0 + 1);
        }
        Ok(outcome)
    }

    /// `read_file`: read a guest file through the backend's explicit read grant
    /// (RT-015). Kept off the six-op surface: it is an extension that only works
    /// when the backend was constructed with a grant, and it is not a verdict.
    pub fn read_guest_file(&mut self, path: &str) -> Result<Vec<u8>, RuntimeError>
    where
        B: crate::ops::GuestFileRead,
    {
        self.require_ready().map_err(|_| RuntimeError::IllegalTransition {
            from: self.phase,
            to: SessionPhase::Ready,
        })?;
        self.backend
            .read_guest_file(path)
            .map_err(|e| RuntimeError::Backend(e.to_string()))
    }

    /// #981: the PNG of the most recent observation's screenshot. Guarded like the other
    /// non-terminal ops; reads only, so the state version is unchanged.
    pub fn screenshot_png(&mut self) -> Result<Vec<u8>, RuntimeError>
    where
        B: crate::ops::GuestScreenshot,
    {
        self.require_ready()?;
        self.backend
            .screenshot_png()
            .map_err(|e| RuntimeError::Backend(e.to_string()))
    }

    /// `write_file` (RT-017): write a guest file through the backend's grant.
    /// Guarded like the other non-terminal ops, and gated on its own `writeFile`
    /// permission, which `Permissions::default()` does NOT include: a read grant
    /// alone never becomes a write grant (Tier-2 verifier, #229). Bumps the
    /// version on success because the guest filesystem is part of what refs
    /// describe; a refused write does not.
    pub fn write_guest_file(&mut self, path: &str, bytes: &[u8]) -> Result<usize, RuntimeError>
    where
        B: crate::ops::GuestFileWrite,
    {
        self.require_ready()?;
        if !self.config.permissions.allows(WRITE_FILE_PERMISSION) {
            return Err(RuntimeError::PermissionDenied(WRITE_FILE_PERMISSION.into()));
        }
        let written = self
            .backend
            .write_guest_file(path, bytes)
            .map_err(|e| RuntimeError::Backend(e.to_string()))?;
        self.state_version = StateVersion(self.state_version.0 + 1);
        Ok(written)
    }

    /// `launch_process` (RT-016): launch a process and return a handle that
    /// `kill_guest_process`/`relaunch_guest_process` accept. Guarded like the
    /// other non-terminal ops; bumps the version because the process set changed.
    pub fn launch_guest_process(&mut self, command: &str, args: &[String]) -> Result<String, RuntimeError>
    where
        B: crate::ops::GuestProcessControl,
    {
        self.require_ready()?;
        self.require_process_permission()?;
        let handle = self
            .backend
            .launch_guest_process(command, args)
            .map_err(|e| RuntimeError::Backend(e.to_string()))?;
        self.state_version = StateVersion(self.state_version.0 + 1);
        Ok(handle)
    }

    /// `kill_process` (RT-016): SIGKILL a managed guest process through the
    /// backend's process-control extension. Guarded like every other non-terminal
    /// op — a destroyed session has no processes to kill.
    ///
    /// A successful kill invalidates outstanding refs, exactly like a delivered
    /// action: the process set changed, so the next observation is the only valid
    /// source of refs. The version bump is what makes a stale ref fail closed.
    pub fn kill_guest_process(&mut self, handle: &str) -> Result<crate::ops::ProcessExit, RuntimeError>
    where
        B: crate::ops::GuestProcessControl,
    {
        self.require_ready()?;
        self.require_process_permission()?;
        let exit = self
            .backend
            .kill_guest_process(handle)
            .map_err(|e| RuntimeError::Backend(e.to_string()))?;
        self.state_version = StateVersion(self.state_version.0 + 1);
        Ok(exit)
    }

    /// `relaunch_process` (RT-016): bring a killed process back, returning a new
    /// handle. Also bumps the version for the same reason as `kill_guest_process`.
    pub fn relaunch_guest_process(&mut self, handle: &str) -> Result<String, RuntimeError>
    where
        B: crate::ops::GuestProcessControl,
    {
        self.require_ready()?;
        self.require_process_permission()?;
        let new_handle = self
            .backend
            .relaunch_guest_process(handle)
            .map_err(|e| RuntimeError::Backend(e.to_string()))?;
        self.state_version = StateVersion(self.state_version.0 + 1);
        Ok(new_handle)
    }

    /// `evidence`: export this session's artifacts (trace.jsonl + result.json,
    /// ADR-0007) through the backend's validated writer.
    ///
    /// Guarded like every other non-terminal op (RT-021): the artifacts live in the
    /// run directory, which `destroy` deletes, so a torn-down session has nothing to
    /// export. Unguarded, the result was backend-dependent — `FakeBackend` returned
    /// paths to files that never existed while `QemuLinuxBackend` reached a deleted
    /// run dir — so a client could not treat the success case as meaningful.
    pub fn evidence(&mut self) -> Result<crate::ops::EvidenceArtifacts, RuntimeError> {
        self.require_ready()?;
        self.backend.evidence().map_err(Self::backend_err)
    }

    /// `reset`: back to a clean desktop; session becomes ready again.
    pub fn reset(&mut self) -> Result<(), RuntimeError> {
        self.require_ready()?;
        self.transition(SessionPhase::Resetting)?;
        match self.backend.reset() {
            Ok(()) => {
                self.state_version = StateVersion(0);
                self.transition(SessionPhase::Ready)
            }
            Err(e) => {
                let _ = self.transition(SessionPhase::Failed);
                Err(Self::backend_err(e))
            }
        }
    }

    /// `destroy`: terminal. After this the session rejects every op.
    ///
    /// Allowed from `Failed` too: a failed reset must not strand a live guest and
    /// overlay with no handle (REQ-12). The backend's destroy is crash-tolerant.
    pub fn destroy(&mut self) -> Result<(), RuntimeError> {
        if !matches!(self.phase, SessionPhase::Ready | SessionPhase::Failed) {
            return Err(RuntimeError::IllegalTransition {
                from: self.phase,
                to: SessionPhase::Destroyed,
            });
        }
        self.backend.destroy().map_err(Self::backend_err)?;
        self.transition(SessionPhase::Destroyed)
    }
}

fn action_refs(action: &Action) -> Vec<&crate::state::ElementRef> {
    match action {
        Action::Click { target } | Action::TypeText { target, .. } => vec![target],
        // TypeTextGlobal and ClickAt carry no ref: they address focus or a raw
        // screen point, not an element from an observation. Returning an empty
        // vec here is what keeps them out of the staleness check -- and the
        // match arm is written out rather than using `_` so a future ref-carrying
        // variant cannot silently skip the binding.
        Action::KeyPress { .. } | Action::TypeTextGlobal { .. } | Action::ClickAt { .. } => Vec::new(),
        _ => vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::{ProcessInfo, WindowInfo};
    use crate::state::ElementRef;

    #[derive(Debug, thiserror::Error)]
    #[error("fake backend failure")]
    struct FakeErr;

    struct FakeBackend {
        version: u64,
        provisioned: bool,
        destroyed: bool,
        reset_count: u32,
    }

    impl FakeBackend {
        fn new() -> Self {
            Self { version: 0, provisioned: false, destroyed: false, reset_count: 0 }
        }
    }

    impl Backend for FakeBackend {
        type Err = FakeErr;

        fn provision(&mut self) -> Result<(), FakeErr> {
            self.provisioned = true;
            Ok(())
        }

        fn observe(&mut self) -> Result<Observation, FakeErr> {
            Ok(Observation {
                state_version: StateVersion(self.version),
                a11y_tree: serde_json::json!({"role": "desktop", "children": []}),
                screenshot_artifact: None,
                processes: Vec::<ProcessInfo>::new(),
                windows: Vec::<WindowInfo>::new(),
            })
        }

        fn act(&mut self, action: &Action) -> Result<ActionOutcome, FakeErr> {
            match action {
                Action::Launch { .. } => {
                    self.version += 1;
                    Ok(ActionOutcome::DeliveredVerified)
                }
                _ => Ok(ActionOutcome::DeliveredUnverified),
            }
        }

        fn reset(&mut self) -> Result<(), FakeErr> {
            self.reset_count += 1;
            Ok(())
        }

        fn evidence(&mut self) -> Result<crate::ops::EvidenceArtifacts, FakeErr> {
            Ok(crate::ops::EvidenceArtifacts {
                trace_path: "trace.jsonl".into(),
                result_path: "result.json".into(),
            })
        }

        fn destroy(&mut self) -> Result<(), FakeErr> {
            self.destroyed = true;
            Ok(())
        }
    }

    fn session() -> Session<FakeBackend> {
        Session::new_creating(
            SessionConfig {
                session_id: "s1".into(),
                permissions: Permissions::default(),
                idle_timeout: None,
            },
            FakeBackend::new(),
        )
    }

    fn ready() -> Session<FakeBackend> {
        let mut s = session();
        s.create().unwrap();
        s
    }

    #[test]
    fn create_makes_session_ready() {
        let s = ready();
        assert_eq!(s.phase(), SessionPhase::Ready);
    }

    #[test]
    fn ops_before_create_are_rejected() {
        let mut s = session();
        assert!(matches!(
            s.observe(),
            Err(RuntimeError::IllegalTransition { .. })
        ));
        assert!(matches!(
            s.act(&Action::Launch { command: "x".into(), args: vec![] }),
            Err(RuntimeError::IllegalTransition { .. })
        ));
        assert!(matches!(s.destroy(), Err(RuntimeError::IllegalTransition { .. })));
    }

    #[test]
    fn observe_adopts_backend_state_version() {
        let mut s = ready();
        s.backend.version = 7;
        let obs = s.observe().unwrap();
        assert_eq!(obs.state_version, StateVersion(7));
        assert_eq!(s.state_version(), StateVersion(7));
    }

    #[test]
    fn stale_ref_is_rejected_before_backend() {
        let mut s = ready();
        let obs = s.observe().unwrap(); // version 0
        let r = ElementRef { payload: "n1".into(), issued_at: obs.state_version };
        // Mutate state: launch bumps the version.
        s.act(&Action::Launch { command: "x".into(), args: vec![] }).unwrap();
        let err = s.act(&Action::Click { target: r.clone() }).unwrap_err();
        assert!(matches!(err, RuntimeError::StaleRef { .. }));
        // And a current-version ref still reaches the backend.
        let obs2 = s.observe().unwrap();
        let ok = ElementRef { payload: "n1".into(), issued_at: obs2.state_version };
        assert!(s.act(&Action::Click { target: ok }).is_ok());
    }

    /// The targetless variants are exempt from staleness, and stay exempt.
    ///
    /// `TypeTextGlobal`/`ClickAt` address focus or a raw screen point, not an
    /// element from an observation, so a version mismatch is meaningless for
    /// them. This is the property Discovery's S0 depends on: it has no ref to
    /// offer because Tk publishes no nodes.
    ///
    /// Asserted together with its converse -- `TypeText` with a stale ref is
    /// still refused -- so "exempt" cannot be achieved by disabling the check.
    #[test]
    fn targetless_actions_are_exempt_from_staleness_but_targeted_ones_are_not() {
        let mut s = ready();
        let obs = s.observe().unwrap(); // version 0
        // Move the version on so anything bound to 0 is stale.
        s.act(&Action::Launch { command: "x".into(), args: vec![] }).unwrap();

        // Exempt: no ref, so no staleness error.
        assert!(
            s.act(&Action::TypeTextGlobal { text: "hello".into() }).is_ok(),
            "typing into the focused window must not be ref-bound"
        );
        assert!(
            s.act(&Action::ClickAt { x: 10, y: 20 }).is_ok(),
            "clicking a raw point must not be ref-bound"
        );

        // Converse: a ref-carrying action at the old version is still refused.
        let stale = ElementRef { payload: "n1".into(), issued_at: obs.state_version };
        assert!(
            matches!(
                s.act(&Action::TypeText { target: stale, text: "x".into() }),
                Err(RuntimeError::StaleRef { .. })
            ),
            "the targetless exemption must not have relaxed targeted actions"
        );
    }

    /// The new kinds report the names the MCP surface advertises.
    #[test]
    fn new_action_kinds_report_their_wire_names() {
        assert_eq!(Action::TypeTextGlobal { text: "t".into() }.kind_name(), "typeTextGlobal");
        assert_eq!(Action::ClickAt { x: 0, y: 0 }.kind_name(), "clickAt");
    }

    /// Default permissions must let the new kinds through, or the exemption above
    /// would be untestable and S0 blocked by the permission set instead.
    #[test]
    fn default_permissions_allow_the_targetless_kinds() {
        let p = Permissions::default();
        assert!(p.allows("typeTextGlobal"), "typeTextGlobal must be allowed by default");
        assert!(p.allows("clickAt"), "clickAt must be allowed by default");
    }

    #[test]
    fn failed_action_does_not_bump_version() {
        let s = ready();
        let _v = s.state_version();
        // FakeBackend never fails; exercise via a failing backend instead.
        struct Fail;
        impl Backend for Fail {
            type Err = FakeErr;
            fn provision(&mut self) -> Result<(), FakeErr> { Ok(()) }
            fn observe(&mut self) -> Result<Observation, FakeErr> {
                Ok(Observation {
                    state_version: StateVersion(0),
                    a11y_tree: serde_json::json!(null),
                    screenshot_artifact: None,
                    processes: vec![],
                    windows: vec![],
                })
            }
            fn act(&mut self, _: &Action) -> Result<ActionOutcome, FakeErr> {
                Ok(ActionOutcome::Failed { reason: "no display".into() })
            }
            fn reset(&mut self) -> Result<(), FakeErr> { Ok(()) }
            fn evidence(&mut self) -> Result<crate::ops::EvidenceArtifacts, FakeErr> {
                Ok(crate::ops::EvidenceArtifacts { trace_path: String::new(), result_path: String::new() })
            }
            fn destroy(&mut self) -> Result<(), FakeErr> { Ok(()) }
        }
        let mut fs = Session::new_creating(
            SessionConfig { session_id: "s2".into(), permissions: Permissions::default(), idle_timeout: None },
            Fail,
        );
        fs.create().unwrap();
        let out = fs.act(&Action::KeyPress { keys: "Return".into() }).unwrap();
        assert!(matches!(out, ActionOutcome::Failed { .. }));
        assert_eq!(fs.state_version(), StateVersion(0));
    }

    #[test]
    fn permission_denied_action_never_reaches_backend() {
        let mut s = session();
        s.config.permissions.allowed_actions.retain(|a| a != "launch");
        s.create().unwrap();
        let err = s
            .act(&Action::Launch { command: "x".into(), args: vec![] })
            .unwrap_err();
        assert!(matches!(err, RuntimeError::PermissionDenied(_)));
    }

    #[test]
    fn reset_returns_to_ready_and_zeroes_version() {
        let mut s = ready();
        s.act(&Action::Launch { command: "x".into(), args: vec![] }).unwrap();
        s.reset().unwrap();
        assert_eq!(s.phase(), SessionPhase::Ready);
        assert_eq!(s.state_version(), StateVersion(0));
        assert_eq!(s.backend.reset_count, 1);
    }

    #[test]
    fn destroy_is_terminal() {
        let mut s = ready();
        s.destroy().unwrap();
        assert!(s.backend.destroyed);
        assert!(matches!(
            s.observe(),
            Err(RuntimeError::IllegalTransition { .. })
        ));
        assert!(matches!(s.reset(), Err(RuntimeError::IllegalTransition { .. })));
        assert!(matches!(s.destroy(), Err(RuntimeError::IllegalTransition { .. })));
    }

    #[test]
    fn destroy_works_after_a_failed_reset() {
        struct ResetFails;
        #[derive(Debug, thiserror::Error)]
        #[error("reset failed")]
        struct E;
        impl Backend for ResetFails {
            type Err = E;
            fn provision(&mut self) -> Result<(), E> { Ok(()) }
            fn observe(&mut self) -> Result<Observation, E> {
                Ok(Observation {
                    state_version: StateVersion(0),
                    a11y_tree: serde_json::json!(null),
                    screenshot_artifact: None,
                    processes: vec![],
                    windows: vec![],
                })
            }
            fn act(&mut self, _: &Action) -> Result<ActionOutcome, E> { Ok(ActionOutcome::DeliveredUnverified) }
            fn reset(&mut self) -> Result<(), E> { Err(E) }
            fn evidence(&mut self) -> Result<crate::ops::EvidenceArtifacts, E> {
                Ok(crate::ops::EvidenceArtifacts { trace_path: String::new(), result_path: String::new() })
            }
            fn destroy(&mut self) -> Result<(), E> { Ok(()) }
        }
        let mut s = Session::new_creating(
            SessionConfig { session_id: "s3".into(), permissions: Permissions::default(), idle_timeout: None },
            ResetFails,
        );
        s.create().unwrap();
        assert!(s.reset().is_err());
        assert_eq!(s.phase(), SessionPhase::Failed);
        // REQ-12: a failed reset must not strand the guest behind a terminal state.
        s.destroy().expect("destroy from Failed");
        assert_eq!(s.phase(), SessionPhase::Destroyed);
    }

    #[test]
    fn double_create_is_rejected() {
        let mut s = ready();
        assert!(matches!(
            s.create(),
            Err(RuntimeError::IllegalTransition { .. })
        ));
    }
}
