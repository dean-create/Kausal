# CPU resource observation, not candidate eligibility

macOS26.6.2/Darwin25.6.0. One real Native/4 fixed commands completed; fork/spawn blocked, file exactly1MiB, CPU soft marker1.00297s then finite fallback at2.250049s/exit0. Native78136 exit0 and PID gone; sink checks0, realProvider0/fit0/untrustedCode0. The script's own fallback ended the CPU probe; no hard stop was proved. Keep the original report/limits/loop unchanged, no retry to select a green result.

Primary-source investigation via GitHub connector (read only): Apple XNU kern_resource.c sets TASK_VTIMER_RLIM using rlim_cur; kern_sig.c clears p_rlim_cpu timer and emits SIGXCPU on exhaustion. This explains the observed continuation when the trusted probe handles that signal. It is source-level inference consistent with the local observation, not a certified mapping of this machine's kernel binary to that repository commit.

Sources: https://github.com/apple-oss-distributions/xnu/blob/f6217f891ac0bb64f3d375211650a4c1ff8ca1ea/bsd/kern/kern_sig.c (blob93d9d7c614763d99b3b55e26af6db2030e4c79fc); https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_resource.c (blob5190630bfe4d4b592bf4e9dfd9c60b88bb34591f). No kernel source copied into distributable assets.

Auto-execution remains not admitted. Next examine a trusted external CPU supervisor with actual PID/start-identity sampling/termination and existing Native wall deadline. A sampling threshold is not an OS hard quota. Keep narrow environment/FS/tmp/scientific threads/arbitrary descendants unverified until the relevant real canaries pass.

First launcher attempt used a nonexistent Bun path, before QA marker/Native/commands0; that error and empty original log retained. Corrected to command-v Bun /Users/cw/.bun/bin/bun, then exactly one actual QA; no test/model batch was restarted.
