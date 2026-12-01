// ── Router log ──
// Diagnostics go to stderr, never stdout: stdout stays protocol-clean for
// anything that embeds or pipes this process (node:test children speak a
// v8-serialized frame protocol on stdout; launchers may expect JSON there).
// Use log(), never console.log().

export const log = console.error.bind(console);
