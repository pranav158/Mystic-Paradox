use std::sync::{Mutex, OnceLock};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

/// The launcher keeps this handle for its complete lifetime. Windows closes it even after an
/// ungraceful launcher termination; KILL_ON_JOB_CLOSE then terminates every protected game/server
/// process assigned to it. Explorer re-parenting may still be used for audio compatibility because
/// process parentage and Job Object containment are independent - except that a process started
/// under Explorer also inherits Explorer's own job, when it has one (see `assign_with_fallback`).
struct ProtectedJob(HANDLE);
unsafe impl Send for ProtectedJob {}
unsafe impl Sync for ProtectedJob {}

impl Drop for ProtectedJob {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn create_kill_on_close_job() -> Result<ProtectedJob, String> {
    unsafe {
        let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if handle.is_null() {
            return Err(format!(
                "Couldn't create the launcher protection job (error {}).",
                GetLastError()
            ));
        }
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            let error = GetLastError();
            CloseHandle(handle);
            return Err(format!(
                "Couldn't configure launcher process protection (error {error})."
            ));
        }
        Ok(ProtectedJob(handle))
    }
}

fn protected_job() -> Result<&'static ProtectedJob, String> {
    static JOB: OnceLock<Result<ProtectedJob, String>> = OnceLock::new();
    JOB.get_or_init(create_kill_on_close_job)
        .as_ref()
        .map_err(Clone::clone)
}

/// Jobs made for single processes the shared job refused. They live as long as the launcher, like
/// the shared job (closing one while its process runs would end that process); a job whose
/// processes have all exited is closed when the next one is added.
fn own_jobs() -> &'static Mutex<Vec<ProtectedJob>> {
    static JOBS: OnceLock<Mutex<Vec<ProtectedJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(Vec::new()))
}

/// How a process was put under launcher protection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Protection {
    /// The launcher's shared job (the usual case).
    Shared,
    /// A job of its own, because Windows refused the shared job (`shared_error`).
    Own { shared_error: u32 },
}

pub fn assign_process(process: HANDLE) -> Result<Protection, String> {
    if process.is_null() {
        return Err("Couldn't protect an invalid game process.".to_string());
    }
    let shared = protected_job()?;
    assign_with_fallback(shared.0, process, own_jobs())
}

pub fn assign_process_handle(process: HANDLE) -> Result<(), String> {
    assign_process(process).map(|_| ())
}

/// [2026-10-27] Windows lets a process that already belongs to a job join another job only when
/// that job is empty or already in the process's own job chain; otherwise it refuses with
/// ERROR_ACCESS_DENIED (5). The game is started under Explorer and inherits Explorer's job when
/// Explorer has one, so on such a PC the game was refused as soon as a realm server sat in the
/// shared job ("Couldn't bind the game to launcher protection (error 5)"). A new, empty job of its
/// own is accepted there, with the same kill-on-close protection.
fn assign_with_fallback(
    shared: HANDLE,
    process: HANDLE,
    own: &Mutex<Vec<ProtectedJob>>,
) -> Result<Protection, String> {
    if unsafe { AssignProcessToJobObject(shared, process) } != 0 {
        return Ok(Protection::Shared);
    }
    let shared_error = unsafe { GetLastError() };
    let job = create_kill_on_close_job().map_err(|error| {
        format!("Couldn't bind the game to launcher protection (error {shared_error}). {error}")
    })?;
    if unsafe { AssignProcessToJobObject(job.0, process) } == 0 {
        let own_error = unsafe { GetLastError() };
        return Err(format!(
            "Couldn't bind the game to launcher protection (error {shared_error}; own job: error {own_error})."
        ));
    }
    let mut jobs = own.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    jobs.retain(|existing| job_has_processes(existing.0));
    jobs.push(job);
    Ok(Protection::Own { shared_error })
}

/// Whether a job still holds a running process. An unreadable job counts as busy, so it is kept.
fn job_has_processes(job: HANDLE) -> bool {
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    let read = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            &mut info as *mut _ as *mut core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            std::ptr::null_mut(),
        )
    };
    read == 0 || info.ActiveProcesses > 0
}

pub fn terminate_all(exit_code: u32) -> Result<(), String> {
    let job = protected_job()?;
    let mut first_error = None;
    if unsafe { TerminateJobObject(job.0, exit_code) } == 0 {
        first_error = Some(unsafe { GetLastError() });
    }
    let own = own_jobs()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for own_job in own.iter() {
        if unsafe { TerminateJobObject(own_job.0, exit_code) } == 0 && first_error.is_none() {
            first_error = Some(unsafe { GetLastError() });
        }
    }
    match first_error {
        Some(error) => Err(format!(
            "Couldn't terminate protected launcher processes (error {error})."
        )),
        None => Ok(()),
    }
}

/// Resume the sole initial thread of a process created with CREATE_SUSPENDED. The process cannot
/// create a child before this call, so assigning its process handle to the launcher Job Object
/// first closes the short child-process escape window present with std::process::Command::spawn.
/// Used for the P2P player host.
#[cfg_attr(not(mystic_p2p), allow(dead_code))]
pub fn resume_initial_thread(process_id: u32) -> Result<(), String> {
    if process_id == 0 {
        return Err("Couldn't resume an invalid protected process.".to_string());
    }
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
            return Err(format!(
                "Couldn't enumerate the protected process threads (error {}).",
                GetLastError()
            ));
        }
        let mut entry = THREADENTRY32 {
            dwSize: std::mem::size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut found = Thread32First(snapshot, &mut entry) != 0;
        while found {
            if entry.th32OwnerProcessID == process_id {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if thread.is_null() {
                    let error = GetLastError();
                    CloseHandle(snapshot);
                    return Err(format!(
                        "Couldn't open the protected process thread (error {error})."
                    ));
                }
                let resumed = ResumeThread(thread);
                let error = if resumed == u32::MAX {
                    Some(GetLastError())
                } else {
                    None
                };
                CloseHandle(thread);
                CloseHandle(snapshot);
                return match error {
                    Some(error) => Err(format!(
                        "Couldn't resume the protected process (error {error})."
                    )),
                    None => Ok(()),
                };
            }
            found = Thread32Next(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        Err("Couldn't find the protected process initial thread.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CreateProcessW, TerminateProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        PROCESS_INFORMATION, STARTUPINFOW,
    };

    #[test]
    fn rejects_null_process_handle() {
        assert!(assign_process_handle(std::ptr::null_mut()).is_err());
    }

    /// A suspended `cmd.exe` that does nothing until it is terminated: (process, thread).
    fn suspended_child() -> (HANDLE, HANDLE) {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let mut command: Vec<u16> = format!("\"{root}\\System32\\cmd.exe\" /c exit 0")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let mut startup: STARTUPINFOW = std::mem::zeroed();
            startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            let mut info: PROCESS_INFORMATION = std::mem::zeroed();
            let created = CreateProcessW(
                std::ptr::null(),
                command.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                CREATE_SUSPENDED | CREATE_NO_WINDOW,
                std::ptr::null(),
                std::ptr::null(),
                &startup,
                &mut info,
            );
            assert_ne!(
                created,
                0,
                "CreateProcessW failed (error {})",
                GetLastError()
            );
            (info.hProcess, info.hThread)
        }
    }

    fn end_child((process, thread): (HANDLE, HANDLE)) {
        unsafe {
            TerminateProcess(process, 0);
            assert_eq!(WaitForSingleObject(process, 5_000), WAIT_OBJECT_0);
            CloseHandle(thread);
            CloseHandle(process);
        }
    }

    #[test]
    fn a_process_takes_the_shared_job_while_nothing_stands_in_the_way() {
        let shared = create_kill_on_close_job().unwrap();
        let own = Mutex::new(Vec::new());
        let game = suspended_child();
        let result = assign_with_fallback(shared.0, game.0, &own);
        end_child(game);
        assert_eq!(result, Ok(Protection::Shared));
        assert!(own.lock().unwrap().is_empty());
    }

    #[test]
    fn a_game_already_in_another_job_gets_its_own_job_when_a_server_holds_the_shared_one() {
        // The PC from the field: the realm server is in the shared job, and the game arrives already in
        // a job (inherited from Explorer). Windows refuses the shared job with error 5.
        let shared = create_kill_on_close_job().unwrap();
        let explorer_job = create_kill_on_close_job().unwrap();
        let own = Mutex::new(Vec::new());
        let server = suspended_child();
        let game = suspended_child();
        unsafe {
            assert_ne!(AssignProcessToJobObject(shared.0, server.0), 0);
            assert_ne!(AssignProcessToJobObject(explorer_job.0, game.0), 0);
        }

        let result = assign_with_fallback(shared.0, game.0, &own);
        assert_eq!(
            result,
            Ok(Protection::Own {
                shared_error: ERROR_ACCESS_DENIED
            })
        );
        assert_eq!(own.lock().unwrap().len(), 1);
        assert!(job_has_processes(own.lock().unwrap()[0].0));

        // Once its game has exited, the job is closed when the next one is added.
        end_child(game);
        assert!(!job_has_processes(own.lock().unwrap()[0].0));
        let second_game = suspended_child();
        unsafe {
            assert_ne!(AssignProcessToJobObject(explorer_job.0, second_game.0), 0);
        }
        let second = assign_with_fallback(shared.0, second_game.0, &own);
        end_child(second_game);
        end_child(server);
        assert!(matches!(second, Ok(Protection::Own { .. })));
        assert_eq!(own.lock().unwrap().len(), 1);
    }
}
