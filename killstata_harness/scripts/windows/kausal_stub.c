/* Native Win32 launcher stub for Kausal.
 * Locates <exe_dir>\runtime\bun.exe and executes <exe_dir>\apps\launcher\cli.js
 * with --no-env-file and properly escaped original CLI arguments. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <stdio.h>
#include <wchar.h>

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
    HANDLE heap = GetProcessHeap();
    wchar_t *dir = get_self_dir();
    if (!dir) {
        fwprintf(stderr, L"[Kausal] Failed to resolve executable directory.\n");
        return 1;
    }

    WBuf bun = {0}, cli = {0}, cmd = {0};
    int argc = 0;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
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

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    ZeroMemory(&pi, sizeof(pi));
    si.cb = sizeof(si);

    if (!CreateProcessW(bun.data, cmd.data, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi)) {
        fwprintf(stderr, L"[Kausal] Failed to launch %ls (Win32 error %lu).\n", bun.data, GetLastError());
        goto cleanup;
    }

    /* Let the child process handle Ctrl+C and release its lock cleanly before the stub exits. */
    SetConsoleCtrlHandler(NULL, TRUE);
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD exitCode = 1;
    if (GetExitCodeProcess(pi.hProcess, &exitCode)) rc = (int)exitCode;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

cleanup:
    if (argv) LocalFree(argv);
    if (cmd.data) HeapFree(heap, 0, cmd.data);
    if (cli.data) HeapFree(heap, 0, cli.data);
    if (bun.data) HeapFree(heap, 0, bun.data);
    HeapFree(heap, 0, dir);
    return rc;
}
