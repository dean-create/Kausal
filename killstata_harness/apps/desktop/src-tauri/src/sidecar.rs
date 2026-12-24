use serde::Deserialize;
use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Url;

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
}

impl SidecarProcess {
    fn empty() -> Self {
        Self {
            child: None,
            stdin_guard: None,
            #[cfg(windows)]
            job: None,
            stderr_tail: Arc::new(Mutex::new(VecDeque::with_capacity(40))),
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
        self.stderr_tail
            .lock()
            .map(|buf| {
                buf.iter()
                    .filter(|l| !l.contains("token="))
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
    }
}

struct BootGuard(Arc<AtomicBool>);

impl Drop for BootGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub struct GatewaySidecar {
    inner: Mutex<SidecarProcess>,
    booting: Arc<AtomicBool>,
    cancel_boot: Arc<AtomicBool>,
    active_port: Arc<AtomicU16>,
}

impl GatewaySidecar {
    pub fn new(active_port: Arc<AtomicU16>) -> Self {
        Self {
            inner: Mutex::new(SidecarProcess::empty()),
            booting: Arc::new(AtomicBool::new(false)),
            cancel_boot: Arc::new(AtomicBool::new(false)),
            active_port,
        }
    }

    pub fn is_booting(&self) -> bool {
        self.booting.load(Ordering::SeqCst)
    }

    pub fn stop(&self) {
        self.cancel_boot.store(true, Ordering::SeqCst);
        self.active_port.store(0, Ordering::SeqCst);
        if let Ok(mut guard) = self.inner.lock() {
            guard.stop();
        }
    }

    pub fn start(&self, resource_dir: Option<&Path>) -> Result<Url, String> {
        if self.booting.swap(true, Ordering::SeqCst) {
            return Err("正在启动本地服务，请稍候".into());
        }
        let _boot_guard = BootGuard(Arc::clone(&self.booting));
        self.cancel_boot.store(false, Ordering::SeqCst);
        self.active_port.store(0, Ordering::SeqCst);

        let runtime_root = resolve_runtime_root(resource_dir)?;
        let gateway_entry = resolve_gateway_entry(&runtime_root)?;
        let bun_bin = resolve_bun_binary(&runtime_root)?;
        let port = pick_preferred_port()?;
        let ready_file = create_ready_file_path(port)?;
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
            let mut proc_guard = self
                .inner
                .lock()
                .map_err(|_| "本地服务状态锁异常".to_string())?;
            proc_guard.stop();

            if self.cancel_boot.load(Ordering::SeqCst) {
                return Err("本地服务启动已取消".into());
            }

            let mut child = cmd
                .spawn()
                .map_err(|e| format!("无法启动本地服务（{}）：{}", bun_bin.display(), e))?;
            expected_pid = child.id();

            #[cfg(windows)]
            let job = WinJob::create_and_assign(&child);

            let stderr_tail = Arc::new(Mutex::new(VecDeque::with_capacity(40)));
            if let Some(stderr) = child.stderr.take() {
                let tail_clone = Arc::clone(&stderr_tail);
                thread::spawn(move || {
                    let reader = BufReader::new(stderr);
                    for line in reader.lines().map_while(Result::ok) {
                        if let Ok(mut buf) = tail_clone.lock() {
                            if buf.len() >= 30 {
                                buf.pop_front();
                            }
                            buf.push_back(line);
                        }
                    }
                });
            }

            let stdin_guard = child.stdin.take();
            proc_guard.child = Some(child);
            proc_guard.stdin_guard = stdin_guard;
            #[cfg(windows)]
            {
                proc_guard.job = job;
            }
            proc_guard.stderr_tail = stderr_tail;
        }

        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if self.cancel_boot.load(Ordering::SeqCst) {
                let _ = fs::remove_file(&ready_file);
                self.stop();
                return Err("本地服务启动已取消".into());
            }

            if let Ok(raw) = fs::read_to_string(&ready_file) {
                if let Ok(payload) = serde_json::from_str::<ReadyPayload>(&raw) {
                    let _ = fs::remove_file(&ready_file);
                    if let Some(err) = payload.error {
                        self.stop();
                        return Err(err);
                    }
                    if payload.pid != Some(expected_pid) {
                        self.stop();
                        return Err("本地服务启动凭证进程校验失败".into());
                    }
                    if let Some(raw_url) = payload.launch_url {
                        match validate_launch_url(&raw_url, port) {
                            Ok(url) => {
                                self.active_port.store(port, Ordering::SeqCst);
                                return Ok(url);
                            }
                            Err(err) => {
                                self.stop();
                                return Err(err);
                            }
                        }
                    }
                    self.stop();
                    return Err("本地服务返回了无效的启动地址".into());
                }
            }

            let exited = {
                if let Ok(mut guard) = self.inner.lock() {
                    if let Some(child_ref) = guard.child.as_mut() {
                        match child_ref.try_wait() {
                            Ok(Some(status)) => Some((status, guard.read_stderr_tail())),
                            _ => None,
                        }
                    } else {
                        None
                    }
                } else {
                    None
                }
            };

            if let Some((status, tail)) = exited {
                let _ = fs::remove_file(&ready_file);
                self.stop();
                return Err(if tail.is_empty() {
                    format!("本地服务意外退出（状态：{status}）")
                } else {
                    format!("本地服务意外退出：\n{tail}")
                });
            }

            thread::sleep(Duration::from_millis(60));
        }

        let _ = fs::remove_file(&ready_file);
        let tail = self
            .inner
            .lock()
            .map(|g| g.read_stderr_tail())
            .unwrap_or_default();
        self.stop();
        Err(if tail.is_empty() {
            "等待本地服务就绪超时（20 秒）".into()
        } else {
            format!("等待本地服务就绪超时：\n{tail}")
        })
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
}
