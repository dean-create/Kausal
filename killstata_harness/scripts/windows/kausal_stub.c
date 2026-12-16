/* Native Win32 launcher stub for Kausal.
 * Locates <exe_dir>\runtime\bun.exe and executes <exe_dir>\apps\launcher\cli.js
 * with --no-env-file and properly escaped original CLI arguments. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <wchar.h>

static CRITICAL_SECTION g_child_lock;
static HANDLE g_child_process = NULL;
static DWORD g_child_pid = 0;
static volatile LONG g_ctrl_signaled = 0;

static BOOL WINAPI console_ctrl_handler(DWORD ctrlType) {
    switch (ctrlType) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_LOGOFF_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            break;
        default:
            return FALSE;
    }

    DWORD childPid = 0;
    HANDLE waitHandle = NULL;
    EnterCriticalSection(&g_child_lock);
    if (g_child_process != NULL && g_child_pid != 0) {
        childPid = g_child_pid;
        DuplicateHandle(
            GetCurrentProcess(),
            g_child_process,
            GetCurrentProcess(),
            &waitHandle,
            SYNCHRONIZE,
            FALSE,
            0
        );
    }
    LeaveCriticalSection(&g_child_lock);

    if (childPid != 0 && InterlockedExchange(&g_ctrl_signaled, 1) == 0) {
        GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, childPid);
    }

    if (waitHandle != NULL) {
        WaitForSingleObject(waitHandle, 4500);
        CloseHandle(waitHandle);
    }
    return TRUE;
}

static int should_pause_on_error(void) {
    wchar_t no_pause[16];
    DWORD len = GetEnvironmentVariableW(
        L"KAUSAL_NO_PAUSE",
        no_pause,
        (DWORD)(sizeof(no_pause) / sizeof(no_pause[0]))
    );
    if (len == 1 && no_pause[0] == L'1') return 0;
    HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
    if (hIn == NULL || hIn == INVALID_HANDLE_VALUE) return 0;
    DWORD mode = 0;
    return GetConsoleMode(hIn, &mode) ? 1 : 0;
}

static void pause_console_if_interactive(void) {
    if (!should_pause_on_error()) return;
    fwprintf(stderr, L"\n[Kausal] Press Enter to close this window...\n");
    fflush(stderr);
    HANDLE hIn = GetStdHandle(STD_INPUT_HANDLE);
    wchar_t ch = 0;
    DWORD read = 0;
    while (ReadConsoleW(hIn, &ch, 1, &read, NULL) && read == 1) {
        if (ch == L'\r' || ch == L'\n') break;
    }
}

typedef struct {
    wchar_t *data;
    size_t len;
    size_t cap;
} WBuf;

static int wbuf_reserve(WBuf *b, size_t extra) {
    if (extra > (1u << 20) || b->len > (1u << 20)) return 0;
    if (b->len + extra + 1 <= b->cap) return 1;
    size_t next = b->cap ? b->cap * 2 : 512;
    while (next < b->len + extra + 1) next *= 2;
    HANDLE heap = GetProcessHeap();
    wchar_t *p = b->data
        ? (wchar_t *)HeapReAlloc(heap, 0, b->data, next * sizeof(wchar_t))
        : (wchar_t *)HeapAlloc(heap, 0, next * sizeof(wchar_t));
    if (!p) return 0;
    b->data = p;
    b->cap = next;
    return 1;
}

static int wbuf_push(WBuf *b, wchar_t ch) {
    if (!wbuf_reserve(b, 1)) return 0;
    b->data[b->len++] = ch;
    b->data[b->len] = L'\0';
    return 1;
}

static int wbuf_append(WBuf *b, const wchar_t *s) {
    size_t n = wcslen(s);
    if (!wbuf_reserve(b, n)) return 0;
    wmemcpy(b->data + b->len, s, n);
    b->len += n;
    b->data[b->len] = L'\0';
    return 1;
}

static int wbuf_append_quoted(WBuf *b, const wchar_t *arg) {
    int needs_quotes = (*arg == L'\0');
    for (const wchar_t *p = arg; *p && !needs_quotes; ++p) {
        if (*p == L' ' || *p == L'\t' || *p == L'"') needs_quotes = 1;
    }
    if (!needs_quotes) return wbuf_append(b, arg);
    if (!wbuf_push(b, L'"')) return 0;
    for (const wchar_t *p = arg; *p; ) {
        size_t bs = 0;
        while (*p == L'\\') { ++bs; ++p; }
        if (*p == L'\0') {
            for (size_t i = 0; i < bs * 2; ++i) if (!wbuf_push(b, L'\\')) return 0;
            break;
        } else if (*p == L'"') {
            for (size_t i = 0; i < bs * 2 + 1; ++i) if (!wbuf_push(b, L'\\')) return 0;
            if (!wbuf_push(b, L'"')) return 0;
            ++p;
        } else {
            for (size_t i = 0; i < bs; ++i) if (!wbuf_push(b, L'\\')) return 0;
            if (!wbuf_push(b, *p++)) return 0;
        }
    }
    return wbuf_push(b, L'"');
}

static wchar_t *get_self_dir(void) {
    HANDLE heap = GetProcessHeap();
    DWORD cap = 1024;
    for (;;) {
        wchar_t *buf = (wchar_t *)HeapAlloc(heap, 0, (size_t)cap * sizeof(wchar_t));
        if (!buf) return NULL;
        DWORD n = GetModuleFileNameW(NULL, buf, cap);
        if (n == 0) { HeapFree(heap, 0, buf); return NULL; }
        if (n < cap) {
            wchar_t *sep = wcsrchr(buf, L'\\');
            wchar_t *alt = wcsrchr(buf, L'/');
            if (alt && (!sep || alt > sep)) sep = alt;
            if (!sep) { HeapFree(heap, 0, buf); return NULL; }
            *sep = L'\0';
            return buf;
        }
        HeapFree(heap, 0, buf);
        if (cap >= 32768) return NULL;
        cap *= 2;
    }
}

int main(void) {
    InitializeCriticalSection(&g_child_lock);
    HANDLE heap = GetProcessHeap();
    wchar_t *dir = get_self_dir();
    if (!dir) {
        fwprintf(stderr, L"[Kausal] Failed to resolve executable directory.\n");
        pause_console_if_interactive();
        DeleteCriticalSection(&g_child_lock);
        return 1;
    }

    WBuf bun = {0}, cli = {0}, cmd = {0};
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    HANDLE hJob = NULL;
    int rc = 1;

    if (!wbuf_append(&bun, dir) || !wbuf_append(&bun, L"\\runtime\\bun.exe") ||
        !wbuf_append(&cli, dir) || !wbuf_append(&cli, L"\\apps\\launcher\\cli.js") ||
        !wbuf_append_quoted(&cmd, bun.data) ||
        !wbuf_append(&cmd, L" --no-env-file ") ||
        !wbuf_append_quoted(&cmd, cli.data)) {
        fwprintf(stderr, L"[Kausal] Out of memory constructing command line.\n");
        goto cleanup;
    }
    for (int i = 1; argv && i < argc; ++i) {
        if (!wbuf_push(&cmd, L' ') || !wbuf_append_quoted(&cmd, argv[i])) {
            fwprintf(stderr, L"[Kausal] Out of memory appending arguments.\n");
            goto cleanup;
        }
    }

    /* Bind the launcher process tree to a Win32 Job Object so any abnormal host
     * termination reliably reaps Gateway/Codex/Python descendants on handle close. */
    hJob = CreateJobObjectW(NULL, NULL);
    if (hJob != NULL) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        ZeroMemory(&jeli, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (!SetInformationJobObject(
                hJob,
                JobObjectExtendedLimitInformation,
                &jeli,
                (DWORD)sizeof(jeli))) {
            CloseHandle(hJob);
            hJob = NULL;
        }
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    ZeroMemory(&pi, sizeof(pi));
    si.cb = sizeof(si);

    DWORD createFlags = CREATE_NEW_PROCESS_GROUP | (hJob != NULL ? CREATE_SUSPENDED : 0u);
    if (!CreateProcessW(bun.data, cmd.data, NULL, NULL, TRUE, createFlags, NULL, NULL, &si, &pi)) {
        fwprintf(stderr, L"[Kausal] Failed to launch %ls (Win32 error %lu).\n", bun.data, GetLastError());
        pause_console_if_interactive();
        goto cleanup;
    }

    if (hJob != NULL) {
        if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
            /* Restricted nested job hosts may deny assignment; fall back to console Ctrl handler. */
            CloseHandle(hJob);
            hJob = NULL;
        }
    }
    if ((createFlags & CREATE_SUSPENDED) != 0u) {
        if (ResumeThread(pi.hThread) == (DWORD)-1) {
            fwprintf(stderr, L"[Kausal] Failed to resume child process (Win32 error %lu).\n", GetLastError());
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            pause_console_if_interactive();
            goto cleanup;
        }
    }

    /* Forward Ctrl+C/Break/Close/Shutdown to the child process group and wait up to 4500ms
     * so cli.js can stop Gateway cleanly and release .run.lock before Windows tears down the console. */
    EnterCriticalSection(&g_child_lock);
    g_child_process = pi.hProcess;
    g_child_pid = pi.dwProcessId;
    LeaveCriticalSection(&g_child_lock);

    SetConsoleCtrlHandler(console_ctrl_handler, TRUE);
    WaitForSingleObject(pi.hProcess, INFINITE);
    SetConsoleCtrlHandler(console_ctrl_handler, FALSE);

    EnterCriticalSection(&g_child_lock);
    g_child_process = NULL;
    g_child_pid = 0;
    LeaveCriticalSection(&g_child_lock);

    DWORD exitCode = 1;
    if (GetExitCodeProcess(pi.hProcess, &exitCode)) rc = (int)exitCode;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

cleanup:
    if (hJob != NULL) CloseHandle(hJob);
    if (argv) LocalFree(argv);
    if (cmd.data) HeapFree(heap, 0, cmd.data);
    if (cli.data) HeapFree(heap, 0, cli.data);
    if (bun.data) HeapFree(heap, 0, bun.data);
    HeapFree(heap, 0, dir);
    DeleteCriticalSection(&g_child_lock);
    return rc;
}
