use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Url;

const WATCHDOG_POLL_INTERVAL: Duration = Duration::from_millis(1200);
const WATCHDOG_SLEEP_SLICE: Duration = Duration::from_millis(100);
const STDERR_DRAIN_WAIT: Duration = Duration::from_millis(150);
const MAX_STDERR_TAIL_BYTES: usize = 1200;

pub type CrashCallback = Arc<dyn Fn(SidecarHealthSnapshot) + Send + Sync>;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarHealthSnapshot {
    pub state: String,
    pub port: u16,
    pub exit_code: Option<i32>,
    pub stderr_tail: String,
    pub restart_count: u32,
    pub last_error: Option<String>,
}

impl SidecarHealthSnapshot {
    fn initial() -> Self {
        Self {
            state: "stopped".to_string(),
            port: 0,
            exit_code: None,
            stderr_tail: String::new(),
            restart_count: 0,
            last_error: None,
        }
    }
}

pub(crate) fn sanitize_stderr_tail(raw: &str) -> String {
    let filtered = raw
        .lines()
        .filter(|line| !line.to_ascii_lowercase().contains("token="))
        .collect::<Vec<_>>()
        .join("\n");
    truncate_utf8_tail(&filtered, MAX_STDERR_TAIL_BYTES)
}

fn truncate_utf8_tail(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

fn read_and_sanitize_tail(buf: &Arc<Mutex<VecDeque<String>>>) -> String {
    let joined = buf
        .lock()
        .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    sanitize_stderr_tail(&joined)
}

fn spawn_stderr_reader(
    stderr: Option<std::process::ChildStderr>,
) -> (Arc<Mutex<VecDeque<String>>>, Arc<AtomicBool>) {
    let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(40)));
    let stderr_eof = Arc::new(AtomicBool::new(stderr.is_none()));
    if let Some(stderr) = stderr {
        let tail_clone = Arc::clone(&stderr_tail);
        let eof_clone = Arc::clone(&stderr_eof);
        thread::spawn(move || {
            let mut reader = BufReader::new(stderr);
            let mut raw = Vec::with_capacity(256);
            loop {
                raw.clear();
                match reader.read_until(b'\n', &mut raw) {
                    Ok(0) => break,
                    Ok(_) => {
                        if raw.len() > 8192 {
                            raw.truncate(8192);
                        }
                        let line = String::from_utf8_lossy(&raw)
                            .trim_end_matches(&['\r', '\n'][..])
                            .to_string();
                        if line.to_ascii_lowercase().contains("token=") {
                            continue;
                        }
                        if let Ok(mut buf) = tail_clone.lock() {
                            if buf.len() >= 30 {
                                buf.pop_front();
                            }
                            buf.push_back(line);
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            eof_clone.store(true, Ordering::SeqCst);
        });
    }
    (stderr_tail, stderr_eof)
}

#[derive(Debug, Deserialize)]
struct ReadyPayload {
    pid: Option<u32>,
    #[serde(rename = "launchUrl")]
    launch_url: Option<String>,
    error: Option<String>,
}

#[cfg(windows)]
struct WinJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WinJob {}
#[cfg(windows)]
unsafe impl Sync for WinJob {}

#[cfg(windows)]
impl WinJob {
    fn create_and_assign(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set_ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if set_ok == 0 {
                CloseHandle(job);
                return None;
            }
            let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
            if AssignProcessToJobObject(job, proc_handle) == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }
}

#[cfg(windows)]
impl Drop for WinJob {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

struct SidecarProcess {
    child: Option<Child>,
    stdin_guard: Option<ChildStdin>,
    #[cfg(windows)]
    job: Option<WinJob>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    stderr_eof: Arc<AtomicBool>,
}

impl SidecarProcess {
    fn empty() -> Self {
        Self {
            child: None,
            stdin_guard: None,
            #[cfg(windows)]
            job: None,
            stderr_tail: Arc::new(Mutex::new(VecDeque::with_capacity(40))),
            stderr_eof: Arc::new(AtomicBool::new(true)),
        }
    }

    fn stop(&mut self) {
        // Closing stdin first signals Gateway's desktop pipe watcher to exit cleanly.
        self.stdin_guard.take();
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            {
                let pid = child.id() as libc::pid_t;
                if pid > 0 {
                    // Kill the whole Gateway process group cleanly.
                    unsafe {
                        libc::killpg(pid, libc::SIGTERM);
                    }
                    let deadline = Instant::now() + Duration::from_secs(3);
                    while Instant::now() < deadline {
                        if let Ok(Some(_)) = child.try_wait() {
                            return;
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                    unsafe {
                        libc::killpg(pid, libc::SIGKILL);
                    }
                }
            }
            #[cfg(windows)]
            {
                // Give Gateway up to 1.5s to exit gracefully on stdin EOF before hard kill.
                let deadline = Instant::now() + Duration::from_millis(1500);
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = child.try_wait() {
                        self.job.take();
                        return;
                    }
                    thread::sleep(Duration::from_millis(40));
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(windows)]
        {
            // Dropping the Job Object forces Windows to reap any remaining child process tree.
            self.job.take();
        }
    }

    fn read_stderr_tail(&self) -> String {
        read_and_sanitize_tail(&self.stderr_tail)
    }
}

struct BootGuard(Arc<AtomicBool>);

impl Drop for BootGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub struct GatewaySidecar {
    inner: Arc<Mutex<SidecarProcess>>,
    booting: Arc<AtomicBool>,
    cancel_boot: Arc<AtomicBool>,
    active_port: Arc<AtomicU16>,
    stopping_intentionally: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    health: Arc<Mutex<SidecarHealthSnapshot>>,
    last_known_port: Arc<AtomicU16>,
    on_crash: Arc<Mutex<Option<CrashCallback>>>,
}

impl GatewaySidecar {
    pub fn new(active_port: Arc<AtomicU16>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SidecarProcess::empty())),
            booting: Arc::new(AtomicBool::new(false)),
            cancel_boot: Arc::new(AtomicBool::new(false)),
            active_port,
            stopping_intentionally: Arc::new(AtomicBool::new(false)),
            generation: Arc::new(AtomicU64::new(0)),
            health: Arc::new(Mutex::new(SidecarHealthSnapshot::initial())),
            last_known_port: Arc::new(AtomicU16::new(0)),
            on_crash: Arc::new(Mutex::new(None)),
        }
    }

    pub fn set_on_crash(&self, callback: CrashCallback) {
        if let Ok(mut guard) = self.on_crash.lock() {
            *guard = Some(callback);
        }
    }

    pub fn is_booting(&self) -> bool {
        self.booting.load(Ordering::SeqCst)
    }

    pub fn health_snapshot(&self) -> SidecarHealthSnapshot {
        self.health
            .lock()
            .map(|h| h.clone())
            .unwrap_or_else(|_| SidecarHealthSnapshot::initial())
    }

    pub fn last_known_port(&self) -> u16 {
        self.last_known_port.load(Ordering::SeqCst)
    }

    pub fn bump_restart_count(&self) -> u32 {
        if let Ok(mut h) = self.health.lock() {
            h.restart_count = h.restart_count.saturating_add(1);
            h.state = "restarting".to_string();
            h.port = 0;
            h.exit_code = None;
            h.stderr_tail.clear();
            h.last_error = None;
            return h.restart_count;
        }
        0
    }

    pub fn stop_for_restart(&self) -> u32 {
        self.stopping_intentionally.store(true, Ordering::SeqCst);
        self.cancel_boot.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.active_port.store(0, Ordering::SeqCst);
        let count = self.bump_restart_count();
        if let Ok(mut guard) = self.inner.lock() {
            guard.stop();
        }
        count
    }

    pub fn stop(&self) {
        self.stopping_intentionally.store(true, Ordering::SeqCst);
        self.cancel_boot.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.active_port.store(0, Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.lock() {
            guard.stop();
        }
        if let Ok(mut h) = self.health.lock() {
            h.state = "stopped".to_string();
            h.port = 0;
            h.exit_code = None;
            h.last_error = None;
        }
    }

    fn record_start_failure(
        &self,
        err: String,
        exit_code: Option<i32>,
        stderr_tail: String,
    ) -> String {
        let cancelled = self.cancel_boot.load(Ordering::SeqCst);
        self.stop();
        if !cancelled {
            if let Ok(mut h) = self.health.lock() {
                h.state = "crashed".to_string();
                h.port = 0;
                h.exit_code = exit_code;
                h.stderr_tail = sanitize_stderr_tail(&stderr_tail);
                h.last_error = Some(err.clone());
            }
        }
        err
    }

    fn spawn_watchdog(&self, expected_gen: u64, poll_interval: Duration) {
        let inner = Arc::clone(&self.inner);
        let active_port = Arc::clone(&self.active_port);
        let stopping_intentionally = Arc::clone(&self.stopping_intentionally);
        let generation = Arc::clone(&self.generation);
        let health = Arc::clone(&self.health);
        let on_crash = Arc::clone(&self.on_crash);

        thread::spawn(move || loop {
            let mut slept = Duration::ZERO;
            while slept < poll_interval {
                if generation.load(Ordering::SeqCst) != expected_gen
                    || stopping_intentionally.load(Ordering::SeqCst)
                {
                    return;
                }
                let remaining = poll_interval.saturating_sub(slept);
                let step = remaining.min(WATCHDOG_SLEEP_SLICE);
                thread::sleep(step);
                slept += step;
            }

            if generation.load(Ordering::SeqCst) != expected_gen
                || stopping_intentionally.load(Ordering::SeqCst)
            {
                return;
            }

            let exit_event = {
                let Ok(mut guard) = inner.lock() else {
                    return;
                };
                if generation.load(Ordering::SeqCst) != expected_gen
                    || stopping_intentionally.load(Ordering::SeqCst)
                {
                    return;
                }
                let Some(child_ref) = guard.child.as_mut() else {
                    return;
                };
                match child_ref.try_wait() {
                    Ok(Some(status)) => {
                        #[cfg(unix)]
                        let pgid = child_ref.id() as libc::pid_t;
                        let stderr_tail = Arc::clone(&guard.stderr_tail);
                        let stderr_eof = Arc::clone(&guard.stderr_eof);
                        guard.child.take();
                        guard.stdin_guard.take();
                        #[cfg(unix)]
                        if pgid > 0 {
                            unsafe {
                                libc::killpg(pgid, libc::SIGTERM);
                            }
                        }
                        #[cfg(windows)]
                        {
                            guard.job.take();
                        }
                        Some((status.code(), format!("{status}"), stderr_tail, stderr_eof))
                    }
                    Ok(None) => None,
                    Err(err) => {
                        #[cfg(unix)]
                        let pgid = child_ref.id() as libc::pid_t;
                        let stderr_tail = Arc::clone(&guard.stderr_tail);
                        let stderr_eof = Arc::clone(&guard.stderr_eof);
                        guard.child.take();
                        guard.stdin_guard.take();
                        #[cfg(unix)]
                        if pgid > 0 {
                            unsafe {
                                libc::killpg(pgid, libc::SIGTERM);
                            }
                        }
                        #[cfg(windows)]
                        {
                            guard.job.take();
                        }
                        Some((
                            None,
                            format!("状态检查失败：{err}"),
                            stderr_tail,
                            stderr_eof,
                        ))
                    }
                }
            };

            let Some((exit_code, status_text, stderr_tail_buf, stderr_eof)) = exit_event else {
                continue;
            };

            let drain_deadline = Instant::now() + STDERR_DRAIN_WAIT;
            while !stderr_eof.load(Ordering::SeqCst) && Instant::now() < drain_deadline {
                if generation.load(Ordering::SeqCst) != expected_gen
                    || stopping_intentionally.load(Ordering::SeqCst)
                {
                    return;
                }
                thread::sleep(Duration::from_millis(10));
            }

            let sanitized_tail = read_and_sanitize_tail(&stderr_tail_buf);
            let last_error = match exit_code {
                Some(code) => format!("本地研究引擎意外退出（退出码：{code}）"),
                None => format!("本地研究引擎意外终止（状态：{status_text}）"),
            };

            let snapshot = {
                let Ok(mut h) = health.lock() else {
                    return;
                };
                if generation.load(Ordering::SeqCst) != expected_gen
                    || stopping_intentionally.load(Ordering::SeqCst)
                {
                    return;
                }
                active_port.store(0, Ordering::SeqCst);
                h.state = "crashed".to_string();
                h.port = 0;
                h.exit_code = exit_code;
                h.stderr_tail = sanitized_tail;
                h.last_error = Some(last_error);
                h.clone()
            };

            if generation.load(Ordering::SeqCst) != expected_gen
                || stopping_intentionally.load(Ordering::SeqCst)
            {
                return;
            }

            let callback = on_crash.lock().ok().and_then(|g| g.clone());
            if let Some(cb) = callback {
                cb(snapshot);
            }
            return;
        });
    }

    pub fn start(&self, resource_dir: Option<&Path>) -> Result<Url, String> {
        if self.booting.swap(true, Ordering::SeqCst) {
            return Err("正在启动本地服务，请稍候".into());
        }
        let _boot_guard = BootGuard(Arc::clone(&self.booting));
        self.cancel_boot.store(false, Ordering::SeqCst);
        self.stopping_intentionally.store(false, Ordering::SeqCst);
        self.active_port.store(0, Ordering::SeqCst);

        if let Ok(mut h) = self.health.lock() {
            h.state = if h.restart_count > 0 {
                "restarting".to_string()
            } else {
                "starting".to_string()
            };
            h.port = 0;
            h.exit_code = None;
            h.stderr_tail.clear();
            h.last_error = None;
        }

        let runtime_root = resolve_runtime_root(resource_dir)
            .map_err(|e| self.record_start_failure(e, None, String::new()))?;
        let gateway_entry = resolve_gateway_entry(&runtime_root)
            .map_err(|e| self.record_start_failure(e, None, String::new()))?;
        let bun_bin = resolve_bun_binary(&runtime_root)
            .map_err(|e| self.record_start_failure(e, None, String::new()))?;
        let port = pick_preferred_port()
            .map_err(|e| self.record_start_failure(e, None, String::new()))?;
        let ready_file = create_ready_file_path(port)
            .map_err(|e| self.record_start_failure(e, None, String::new()))?;
        let _ = fs::remove_file(&ready_file);

        let mut cmd = Command::new(&bun_bin);
        cmd.arg("--no-env-file")
            .arg(&gateway_entry)
            .current_dir(&runtime_root)
            .env("PORT", port.to_string())
            .env("KAUSAL_READY_FILE", &ready_file)
            .env("KAUSAL_DESKTOP", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let web_dist = runtime_root.join("apps").join("web").join("dist");
        if web_dist.is_dir() {
            cmd.env("KILLSTATA_WEB_DIST", &web_dist);
        }

        if let Some(uv_bin) = find_bundled_binary(&runtime_root, "uv") {
            cmd.env("KAUSAL_UV_BIN", uv_bin);
        }

        if let Some(codex_bin) = find_bundled_codex(&runtime_root) {
            cmd.env("KILLSTATA_CODEX_BIN", codex_bin);
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let expected_pid: u32;
        {
            let mut proc_guard = self.inner.lock().map_err(|_| {
                self.record_start_failure("本地服务状态锁异常".into(), None, String::new())
            })?;
            self.generation.fetch_add(1, Ordering::SeqCst);
            proc_guard.stop();

            if self.cancel_boot.load(Ordering::SeqCst)
                || self.stopping_intentionally.load(Ordering::SeqCst)
            {
                return Err("本地服务启动已取消".into());
            }

            let mut child = cmd.spawn().map_err(|e| {
                self.record_start_failure(
                    format!("无法启动本地服务（{}）：{}", bun_bin.display(), e),
                    None,
                    String::new(),
                )
            })?;
            expected_pid = child.id();

            #[cfg(windows)]
            let job = WinJob::create_and_assign(&child);

            let (stderr_tail, stderr_eof) = spawn_stderr_reader(child.stderr.take());

            let stdin_guard = child.stdin.take();
            proc_guard.child = Some(child);
            proc_guard.stdin_guard = stdin_guard;
            #[cfg(windows)]
            {
                proc_guard.job = job;
            }
            proc_guard.stderr_tail = stderr_tail;
            proc_guard.stderr_eof = stderr_eof;
        }

        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if self.cancel_boot.load(Ordering::SeqCst)
                || self.stopping_intentionally.load(Ordering::SeqCst)
            {
                let _ = fs::remove_file(&ready_file);
                self.stop();
                return Err("本地服务启动已取消".into());
            }

            if let Ok(raw) = fs::read_to_string(&ready_file) {
                if let Ok(payload) = serde_json::from_str::<ReadyPayload>(&raw) {
                    let _ = fs::remove_file(&ready_file);
                    if let Some(err) = payload.error {
                        let tail = self
                            .inner
                            .lock()
                            .map(|g| g.read_stderr_tail())
                            .unwrap_or_default();
                        return Err(self.record_start_failure(err, None, tail));
                    }
                    if payload.pid != Some(expected_pid) {
                        return Err(self.record_start_failure(
                            "本地服务启动凭证进程校验失败".into(),
                            None,
                            String::new(),
                        ));
                    }
                    if let Some(raw_url) = payload.launch_url {
                        match validate_launch_url(&raw_url, port) {
                            Ok(url) => {
                                let gen = {
                                    let guard = self.inner.lock().map_err(|_| {
                                        self.record_start_failure(
                                            "本地服务状态锁异常".into(),
                                            None,
                                            String::new(),
                                        )
                                    })?;
                                    if self.cancel_boot.load(Ordering::SeqCst)
                                        || self.stopping_intentionally.load(Ordering::SeqCst)
                                        || guard.child.is_none()
                                    {
                                        drop(guard);
                                        self.stop();
                                        return Err("本地服务启动已取消".into());
                                    }
                                    self.active_port.store(port, Ordering::SeqCst);
                                    self.last_known_port.store(port, Ordering::SeqCst);
                                    self.generation.fetch_add(1, Ordering::SeqCst) + 1
                                };
                                {
                                    let mut h = self.health.lock().map_err(|_| {
                                        self.record_start_failure(
                                            "引擎健康状态锁异常".into(),
                                            None,
                                            String::new(),
                                        )
                                    })?;
                                    if self.generation.load(Ordering::SeqCst) != gen
                                        || self.stopping_intentionally.load(Ordering::SeqCst)
                                    {
                                        drop(h);
                                        self.stop();
                                        return Err("本地服务启动已取消".into());
                                    }
                                    h.state = "running".to_string();
                                    h.port = port;
                                    h.exit_code = None;
                                    h.stderr_tail.clear();
                                    h.last_error = None;
                                }
                                self.spawn_watchdog(gen, WATCHDOG_POLL_INTERVAL);
                                return Ok(url);
                            }
                            Err(err) => {
                                return Err(self.record_start_failure(err, None, String::new()));
                            }
                        }
                    }
                    return Err(self.record_start_failure(
                        "本地服务返回了无效的启动地址".into(),
                        None,
                        String::new(),
                    ));
                }
            }

            let exited = {
                if let Ok(mut guard) = self.inner.lock() {
                    if let Some(child_ref) = guard.child.as_mut() {
                        match child_ref.try_wait() {
                            Ok(Some(status)) => Some((
                                status,
                                Arc::clone(&guard.stderr_tail),
                                Arc::clone(&guard.stderr_eof),
                            )),
                            _ => None,
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            };

            if let Some((status, stderr_tail_buf, stderr_eof)) = exited {
                let _ = fs::remove_file(&ready_file);
                let drain_deadline = Instant::now() + STDERR_DRAIN_WAIT;
                while !stderr_eof.load(Ordering::SeqCst) && Instant::now() < drain_deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                let tail = read_and_sanitize_tail(&stderr_tail_buf);
                let msg = if tail.is_empty() {
                    format!("本地服务意外退出（状态：{status}）")
                } else {
                    format!("本地服务意外退出：\n{tail}")
                };
                return Err(self.record_start_failure(msg, status.code(), tail));
            }

            thread::sleep(Duration::from_millis(60));
        }

        let _ = fs::remove_file(&ready_file);
        let tail = self
            .inner
            .lock()
            .map(|g| g.read_stderr_tail())
            .unwrap_or_default();
        let msg = if tail.is_empty() {
            "等待本地服务就绪超时（20 秒）".into()
        } else {
            format!("等待本地服务就绪超时：\n{tail}")
        };
        Err(self.record_start_failure(msg, None, tail))
    }

    #[cfg(test)]
    fn attach_test_child(&self, mut child: Child, port: u16, poll_interval: Duration) -> u64 {
        self.stopping_intentionally.store(false, Ordering::SeqCst);
        self.cancel_boot.store(false, Ordering::SeqCst);
        let (stderr_tail, stderr_eof) = spawn_stderr_reader(child.stderr.take());
        let stdin_guard = child.stdin.take();
        let gen = {
            let mut guard = self.inner.lock().expect("inner lock");
            guard.stop();
            guard.child = Some(child);
            guard.stdin_guard = stdin_guard;
            #[cfg(windows)]
            {
                guard.job = None;
            }
            guard.stderr_tail = stderr_tail;
            guard.stderr_eof = stderr_eof;
            self.active_port.store(port, Ordering::SeqCst);
            self.last_known_port.store(port, Ordering::SeqCst);
            self.generation.fetch_add(1, Ordering::SeqCst) + 1
        };
        {
            let mut h = self.health.lock().expect("health lock");
            h.state = "running".to_string();
            h.port = port;
            h.exit_code = None;
            h.stderr_tail.clear();
            h.last_error = None;
        }
        self.spawn_watchdog(gen, poll_interval);
        gen
    }
}

impl Drop for GatewaySidecar {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) fn validate_launch_url(raw: &str, expected_port: u16) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "本地服务返回了格式错误的启动地址".to_string())?;
    if url.scheme() != "http"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host_str() != Some("127.0.0.1")
        || url.port() != Some(expected_port)
    {
        return Err("本地服务启动地址来源校验失败".into());
    }
    Ok(url)
}

fn pick_preferred_port() -> Result<u16, String> {
    // 优先绑定稳定端口（3090..=3095），使桌面端重启后沿用同一 origin 的 localStorage 偏好；占用时回退系统随机端口。
    for port in 3090..=3095 {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            drop(listener);
            return Ok(port);
        }
    }
    pick_free_port()
}

fn pick_free_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法分配本机空闲端口：{e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("无法读取本机端口：{e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn ensure_private_ipc_dir() -> Result<PathBuf, String> {
    let base = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".kausal").join("desktop-ipc"))
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("kausal-desktop-ipc-{}", std::process::id()))
        });

    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder
            .create(&base)
            .map_err(|e| format!("无法创建私有 IPC 目录：{e}"))?;
        let _ = fs::set_permissions(&base, fs::Permissions::from_mode(0o700));
    }

    #[cfg(not(unix))]
    {
        fs::create_dir_all(&base).map_err(|e| format!("无法创建私有 IPC 目录：{e}"))?;
    }

    Ok(base)
}

fn create_ready_file_path(port: u16) -> Result<PathBuf, String> {
    let dir = ensure_private_ipc_dir()?;
    let pid = std::process::id();
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(dir.join(format!("ready-{pid}-{port}-{nonce}.json")))
}

fn has_gateway_entry(root: &Path) -> bool {
    root.join("apps/gateway/src/main.js").is_file()
        || root.join("apps/gateway/src/main.ts").is_file()
}

fn resolve_gateway_entry(root: &Path) -> Result<PathBuf, String> {
    let bundled = root.join("apps/gateway/src/main.js");
    if bundled.is_file() {
        return Ok(bundled);
    }
    let dev = root.join("apps/gateway/src/main.ts");
    if dev.is_file() {
        return Ok(dev);
    }
    Err(format!("找不到本地服务入口：{}", dev.display()))
}

fn resolve_runtime_root(resource_dir: Option<&Path>) -> Result<PathBuf, String> {
    if let Ok(env_root) = std::env::var("KAUSAL_HARNESS_ROOT") {
        let p = PathBuf::from(env_root);
        if has_gateway_entry(&p) {
            return Ok(p);
        }
    }

    if let Some(res) = resource_dir {
        let bundled = res.join("runtime");
        if has_gateway_entry(&bundled) {
            return Ok(bundled);
        }
        if has_gateway_entry(res) {
            return Ok(res.to_path_buf());
        }
    }

    // Development fallback relative to apps/desktop/src-tauri
    let dev_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..");
    if let Ok(canon) = dev_root.canonicalize() {
        if has_gateway_entry(&canon) {
            return Ok(canon);
        }
    }

    Err("未找到 Kausal 本地运行时目录，请重新安装应用。".into())
}

fn exe_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn find_bundled_binary(runtime_root: &Path, name: &str) -> Option<PathBuf> {
    let fname = exe_name(name);
    for candidate in [
        runtime_root.join("runtime").join(&fname),
        runtime_root.join("bin").join(&fname),
        runtime_root.join("runtime").join("bin").join(&fname),
    ] {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_bundled_codex(runtime_root: &Path) -> Option<PathBuf> {
    let fname = exe_name("codex");
    #[allow(unused_mut)]
    let mut candidates = vec![
        runtime_root.join("bin").join(&fname),
        runtime_root.join("runtime").join(&fname),
        runtime_root
            .join(".cache/npm-codex/node_modules/.bin")
            .join(&fname),
        runtime_root.join("node_modules/.bin").join(&fname),
    ];
    #[cfg(target_os = "windows")]
    {
        let pkg = if cfg!(target_arch = "aarch64") {
            ("@openai/codex-win32-arm64", "aarch64-pc-windows-msvc")
        } else {
            ("@openai/codex-win32-x64", "x86_64-pc-windows-msvc")
        };
        candidates.insert(
            0,
            runtime_root
                .join(".cache/npm-codex/node_modules")
                .join(pkg.0)
                .join("vendor")
                .join(pkg.1)
                .join("bin")
                .join("codex.exe"),
        );
    }
    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn resolve_bun_binary(runtime_root: &Path) -> Result<PathBuf, String> {
    if let Some(bundled) = find_bundled_binary(runtime_root, "bun") {
        return Ok(bundled);
    }
    if let Ok(env_bun) = std::env::var("KAUSAL_BUN_BIN") {
        let p = PathBuf::from(env_bun);
        if p.is_file() {
            return Ok(p);
        }
    }

    let fname = exe_name("bun");
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(&fname);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    let mut fallbacks: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        fallbacks.push(PathBuf::from(home).join(".bun").join("bin").join(&fname));
    }
    #[cfg(target_os = "macos")]
    {
        fallbacks.push(PathBuf::from("/opt/homebrew/bin/bun"));
        fallbacks.push(PathBuf::from("/usr/local/bin/bun"));
    }

    for candidate in fallbacks {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }

    Err("未找到 Bun 运行时，请重新安装 Kausal。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn spawn_shell_child(unix_script: &str, win_script: &str) -> Child {
        #[cfg(unix)]
        {
            let _ = win_script;
            let mut cmd = Command::new("/bin/sh");
            cmd.arg("-c")
                .arg(unix_script)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
            cmd.spawn().expect("spawn unix test child")
        }
        #[cfg(windows)]
        {
            let _ = unix_script;
            let mut cmd = Command::new("cmd");
            cmd.arg("/C")
                .arg(win_script)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            cmd.spawn().expect("spawn windows test child")
        }
    }

    #[test]
    fn picks_valid_ephemeral_port() {
        let port = pick_free_port().expect("should bind ephemeral loopback port");
        assert!(port > 0);
    }

    #[test]
    fn resolves_dev_runtime_root() {
        let root = resolve_runtime_root(None).expect("dev runtime root should exist");
        assert!(root.join("apps/gateway/src/main.ts").is_file());
    }

    #[test]
    fn validates_launch_url_strictly() {
        assert!(validate_launch_url("http://127.0.0.1:43210/?token=abc", 43210).is_ok());
        assert!(validate_launch_url("http://127.0.0.1:43210@evil.com/", 43210).is_err());
        assert!(validate_launch_url("http://127.0.0.1:9999/?token=abc", 43210).is_err());
        assert!(validate_launch_url("https://127.0.0.1:43210/?token=abc", 43210).is_err());
        assert!(validate_launch_url("http://localhost:43210/?token=abc", 43210).is_err());
    }

    #[test]
    fn sanitizes_token_and_truncates_utf8_stderr_tail_safely() {
        let mut raw = String::new();
        raw.push_str(&"中".repeat(500));
        raw.push('\n');
        raw.push_str("launch http://127.0.0.1:3090/?token=secret_abc_123\n");
        raw.push_str("DEBUG TOKEN=UPPER_SECRET\n");
        raw.push_str("最终错误详情🚀");

        let sanitized = sanitize_stderr_tail(&raw);
        assert!(sanitized.len() <= MAX_STDERR_TAIL_BYTES);
        assert!(!sanitized.to_ascii_lowercase().contains("token="));
        assert!(!sanitized.contains("secret_abc_123"));
        assert!(!sanitized.contains("UPPER_SECRET"));
        assert!(sanitized.ends_with("最终错误详情🚀"));
        assert!(std::str::from_utf8(sanitized.as_bytes()).is_ok());
    }

    #[test]
    fn intentional_stop_does_not_trigger_crash_callback() {
        let active_port = Arc::new(AtomicU16::new(0));
        let sidecar = GatewaySidecar::new(Arc::clone(&active_port));
        let crash_calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&crash_calls);
        sidecar.set_on_crash(Arc::new(move |_| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
        }));

        let child = spawn_shell_child("sleep 10", "ping -n 10 127.0.0.1 >nul");
        sidecar.attach_test_child(child, 3090, Duration::from_millis(25));
        assert_eq!(active_port.load(Ordering::SeqCst), 3090);
        assert_eq!(sidecar.last_known_port(), 3090);
        assert_eq!(sidecar.health_snapshot().state, "running");

        sidecar.stop();
        thread::sleep(Duration::from_millis(120));

        assert_eq!(crash_calls.load(Ordering::SeqCst), 0);
        assert_eq!(active_port.load(Ordering::SeqCst), 0);
        assert_eq!(sidecar.last_known_port(), 3090);
        let snap = sidecar.health_snapshot();
        assert_eq!(snap.state, "stopped");
        assert_eq!(snap.port, 0);
    }

    #[test]
    fn unexpected_exit_updates_health_sanitizes_token_and_fires_once() {
        let active_port = Arc::new(AtomicU16::new(0));
        let sidecar = GatewaySidecar::new(Arc::clone(&active_port));
        let crash_calls = Arc::new(AtomicUsize::new(0));
        let received = Arc::new(Mutex::new(Vec::<SidecarHealthSnapshot>::new()));

        let calls_clone = Arc::clone(&crash_calls);
        let received_clone = Arc::clone(&received);
        sidecar.set_on_crash(Arc::new(move |snap| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            if let Ok(mut guard) = received_clone.lock() {
                guard.push(snap);
            }
        }));

        let child = spawn_shell_child(
            "echo 'http://127.0.0.1:3091/?token=secret_xyz_999' >&2; echo 'fatal engine crash boom' >&2; exit 42",
            "echo http://127.0.0.1:3091/?token=secret_xyz_999 1>&2 & echo fatal engine crash boom 1>&2 & exit /b 42",
        );
        sidecar.attach_test_child(child, 3091, Duration::from_millis(20));

        let wait_deadline = Instant::now() + Duration::from_secs(3);
        while crash_calls.load(Ordering::SeqCst) == 0 && Instant::now() < wait_deadline {
            thread::sleep(Duration::from_millis(20));
        }
        // 额外等待数个轮询周期确认只回调恰好一次
        thread::sleep(Duration::from_millis(100));

        assert_eq!(crash_calls.load(Ordering::SeqCst), 1);
        assert_eq!(active_port.load(Ordering::SeqCst), 0);
        assert_eq!(sidecar.last_known_port(), 3091);

        let snapshots = received.lock().expect("received lock");
        assert_eq!(snapshots.len(), 1);
        let snap = &snapshots[0];
        assert_eq!(snap.state, "crashed");
        assert_eq!(snap.port, 0);
        assert_eq!(snap.exit_code, Some(42));
        assert!(snap.stderr_tail.contains("fatal engine crash boom"));
        assert!(!snap.stderr_tail.to_ascii_lowercase().contains("token="));
        assert!(!snap.stderr_tail.contains("secret_xyz_999"));
        assert!(snap.stderr_tail.len() <= MAX_STDERR_TAIL_BYTES);
        assert!(snap
            .last_error
            .as_deref()
            .unwrap_or_default()
            .contains("42"));
        assert_eq!(sidecar.health_snapshot(), *snap);

        // 验证 camelCase JSON 序列化契约
        let val = serde_json::to_value(snap).expect("serialize snapshot");
        assert_eq!(val["state"], "crashed");
        assert_eq!(val["port"], 0);
        assert_eq!(val["exitCode"], 42);
        assert_eq!(val["restartCount"], 0);
        assert!(val["stderrTail"].is_string());
        assert!(val["lastError"].is_string());
    }

    #[test]
    fn generation_change_prevents_stale_watchdog_from_firing() {
        let active_port = Arc::new(AtomicU16::new(0));
        let sidecar = GatewaySidecar::new(Arc::clone(&active_port));
        let crash_calls = Arc::new(AtomicUsize::new(0));
        let calls_clone = Arc::clone(&crash_calls);
        sidecar.set_on_crash(Arc::new(move |_| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
        }));

        let child = spawn_shell_child(
            "sleep 0.12; exit 9",
            "ping -n 2 127.0.0.1 >nul & exit /b 9",
        );
        let old_gen = sidecar.attach_test_child(child, 3092, Duration::from_millis(25));
        // 模拟新 generation 接管（不置 stopping_intentionally），旧 watchdog 必须静默退出不误报
        let new_gen = sidecar.generation.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(new_gen > old_gen);

        thread::sleep(Duration::from_millis(320));
        assert_eq!(crash_calls.load(Ordering::SeqCst), 0);
        assert_eq!(active_port.load(Ordering::SeqCst), 3092);
        assert_eq!(sidecar.health_snapshot().state, "running");

        sidecar.stop();
    }

    #[test]
    fn bump_restart_count_increments_and_marks_restarting() {
        let active_port = Arc::new(AtomicU16::new(0));
        let sidecar = GatewaySidecar::new(active_port);
        assert_eq!(sidecar.bump_restart_count(), 1);
        assert_eq!(sidecar.health_snapshot().state, "restarting");
        assert_eq!(sidecar.health_snapshot().restart_count, 1);
        assert_eq!(sidecar.stop_for_restart(), 2);
        assert_eq!(sidecar.health_snapshot().state, "restarting");
        assert_eq!(sidecar.health_snapshot().restart_count, 2);
    }

    #[cfg(unix)]
    #[test]
    fn stderr_reader_survives_non_utf8_bytes_and_captures_subsequent_crash_lines() {
        let active_port = Arc::new(AtomicU16::new(0));
        let sidecar = GatewaySidecar::new(Arc::clone(&active_port));
        let received = Arc::new(Mutex::new(Vec::<SidecarHealthSnapshot>::new()));
        let received_clone = Arc::clone(&received);
        sidecar.set_on_crash(Arc::new(move |snap| {
            if let Ok(mut guard) = received_clone.lock() {
                guard.push(snap);
            }
        }));

        // 先输出非法 UTF-8 字节（模拟 Windows GBK/CP936 错误行），随后输出真实崩溃行
        let child = spawn_shell_child(
            "printf '\\304\\343\\272\\303\\n' >&2; echo 'after-non-utf8-fatal-trace' >&2; exit 7",
            "exit /b 7",
        );
        sidecar.attach_test_child(child, 3093, Duration::from_millis(20));

        let deadline = Instant::now() + Duration::from_secs(3);
        while received.lock().map(|v| v.is_empty()).unwrap_or(true) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }

        let snaps = received.lock().expect("received lock");
        assert_eq!(snaps.len(), 1);
        assert_eq!(snaps[0].state, "crashed");
        assert!(snaps[0].stderr_tail.contains("after-non-utf8-fatal-trace"));
    }
}
