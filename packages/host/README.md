# Plugin host

On macOS, Linux and Windows, the plugin process runs caller actions and the
action process runs server actions. Both use QuickJS. See the SDK's
[plugin process and action process guide](../sdk/README.md#plugin-process-and-action-process)
for compatibility.
The Runner looks for `tokamaq-plugin-host` next to its executable. For development, run
`cargo build --locked -p tokamaq-plugin-host` and set `TOKAMAQ_PLUGIN_HOST`
if the executable lives elsewhere.

Bun bundles the shared SDK dispatcher at build time. On macOS and Linux the
Runner starts the host in its own process group with a guardian. The host kills
the group on stdin EOF or shutdown. On Windows the Runner uses a job object
that kills the host and its descendants when the Runner closes the job handle.

The host accepts up to 128 concurrent local calls and uses back-pressure
when its input queue fills. A local call has no wall-clock limit. Cancelling
a call aborts its JavaScript signal, rejects its pending host operations and
discards late output from that call. Other calls and module state continue.
If JavaScript runs without yielding for five seconds, QuickJS interrupts it.
Only then does the host reset the runtime: started calls fail and module state
is lost, while queued invocations run in the new runtime.

Each local host runs one QuickJS runtime and realm for its owning plugin.
The Runner starts it on demand and keeps it when calls and windows close.
Calls to another plugin's plain-data contract methods run in that plugin's
host. A host emits a `local.contract.call` operation with the owner, contract,
provider registration, method and JSON argument array. The window checks the
live catalog, and the Runner sends an `invoke` with a `contract` target to the
provider and returns its `result` as an `opResult`. The provider's host
operations use the original window's workspace and identity. Cancelling an
invocation cancels its child calls. The caller can also cancel one pending
operation with `opCancel`; the Runner drops that route and sends `cancel`
to the provider invocation. The caller keeps the SDK operation slot until
the Runner acknowledges completion or cancellation with `opResult`.

The agent contract uses plain data on QuickJS. The SDK recreates the author's
`Run` in the agent host and the CLI belongs to that call's program scope.
Reports are acknowledged in order before the final result, and an ask flushes
earlier reports before waiting for an answer. Force stop kills only that
scope, even if the author's handler never settles. An invocation can send
messages only over its own authorized link; channels end with either peer.

Turn hooks and thread deletion hooks run in their providers' processes.
The SDK attaches a hook invocation's own abort signal before calling the
handler. Reloading an agent or Code leaves ai's process and its permission
grants in place.

A host can import only its own local bundle and the supported built-ins.
An old bundle with a live local contract is refused; rebuild it with all
methods declared as plain data.

A process exit fails its active calls with the plugin's name. Its next start
is delayed by 250 ms, doubling with repeated crashes up to 30 seconds. A run
of at least 60 seconds resets the delay. Routed calls fail immediately during
that delay so a lookup can continue with other providers. Reload retires changed builds; unchanged local bytes reuse the existing process.

Caller actions can start up to 256 live programs per host with `proc` and
`withPrograms`. On macOS and Linux, each program gets its own process group.
A guardian in each group watches a private pipe held by the host. Closing it
sends TERM to the group. The guardian exits as soon as no live programs remain.
Groups that are still running get up to two seconds to shut down before KILL.
The pipe closes even when the host is killed with SIGKILL. Force stop sends
KILL immediately, even after the call has returned a result if its groups
are still being reaped. Every call and `withPrograms` can return
before their remaining programs are gone. Those groups still count toward the
256-program limit until reaped. Await programs that must finish before the
handler returns. The launcher holds a separate
liveness pipe for its guardian in the host group, so abrupt launcher exit also
stops the host and its programs.

The host reads program output on demand and delivers buffered lines in
batches. An unread stream backs up into the program's pipe. Lines exceeding
32 MiB cause that stream to fail. Its pipe stays open and unread until the
program stops.

The host caps queued stdin at 64 MiB per program. A write beyond the limit
throws `Program input queue exceeds 64 MiB` and leaves the program running.
The cap prevents plugins that write
faster than the program reads from growing the queue without bound.

The QuickJS heap defaults to 256 MiB. Override it with the positive integer
`TOKAMAQ_PLUGIN_HOST_HEAP_MIB`. The launcher passes that setting to the host.
A reportable allocation failure is returned to its invocation. If memory
runs so low that QuickJS cannot run the rejection handler, the call can
still be cancelled. Process exit fails outstanding calls, and the next call
starts a new process.

Caller actions get `process.platform` (`darwin`, `linux` or `win32`), an empty
`process.versions` (no `node` entry), and `process.env`, an ordinary object
with a snapshot of the short launch environment. Setting `process.env.X`
changes only the snapshot. Pass `env` to `ctx.proc` to set a program's environment.

On Windows, `ctx.proc` searches PATH for bare program names, trying `.exe`
first in each folder, then the remaining PATHEXT extensions (default:
`.COM;.EXE;.BAT;.CMD`). Each new plugin process gets the Runner's inherited PATH
followed by current machine and user PATH entries from the registry and
per-user fallback folders, including `%APPDATA%\npm`. This lets the picker
and turns use the normal Git for Windows and npm agent installs in place.
A caller that supplies its own environment controls the search PATH.

Recognized npm shims start their Node script or native target directly. Other
`.cmd` and `.bat` files run through the system command interpreter; arguments
that cannot safely be passed to it are rejected. Stopping a program closes its
job and ends its process tree; there is no Unix signal grace period.

The filesystem module supports Node-style error codes and string, file URL
and byte-array paths. `cp` copies symlinks by default and supports
`dereference`, `recursive`, `force`, `errorOnExist` and
`preserveTimestamps`. It does not support `filter` or `verbatimSymlinks`. On Windows, byte-array paths
must be UTF-8, permissions use the read-only attribute, and changing file
ownership is unsupported.
The host supplies up to 4,096 live timers and immediates with `ref()` and
`unref()` handles (both are no-ops). Immediates have their own scheduler step
after pending promise jobs and arrived input. Its console supports common Node formatting, traces and
object inspection; log messages are cut off at 8,192 characters.

LLRT supplies Buffer, web streams, the abort and URL APIs, text encoders and
decoders, and HTTP/1.1 fetch with rustls and WebPKI roots. This host does not
supply `structuredClone`: LLRT implements it privately in its full VM rather
than in a standalone module.

## Action process

The cloud Server ships the same executable name built with
`--no-default-features --target-dir target/cloud`. That variant accepts `--actions` and
`--inspect-actions`. It shares the action engine and protocol with the full
host. The local dispatcher, filesystem modules, program launcher and JavaScript
`process` global aren't compiled into it.

When QuickJS is selected, the server looks for `tokamaq-plugin-host`
at startup, next to its executable unless `TOKAMAQ_PLUGIN_HOST` overrides that
path. It starts one action process in `--actions` mode on the first action call.
The action process has no file or program capability.

Queries, mutations, and the top-level code of modules they import run in the
server, including modules shared with actions. The transaction companion lets
the server inspect function metadata without loading action definitions, helpers,
or imports used only by actions. At each startup, the plugin host evaluates each
plugin's action bundle once in a separate inspection process, up to eight at a
time, and reports results in plugin order. Reload checks the replacement bundle.
Inspection runs with no permissions, no network access, and no host operations.
A bundle that needs the network to load fails this check. Evaluation errors
follow the same startup and reload policy as transaction bundle errors. Rebuild
older default artifacts that have actions and standalone features before
enabling QuickJS.

The action process uses the engine's web implementation and the manifest's
`net:` grants. Actions have no `process` or `process.env`; use
`await ctx.env(name)` with the manifest's `env:<name>` grant.
Each action call starts on its own OS thread with its own QuickJS runtime,
heap, watchdog, and fresh module state. The dispatcher and native web I/O share
a Tokio executor. Dropping the runtime ends all JavaScript jobs and releases the
call's timers, requests, and memory after success, failure, cancellation,
deadline, or reload.

All plugins' actions share one process. The runtime boundary isolates calls,
including concurrent calls of the same plugin. The server trusts the action
process to label host operations with the right call, and each call's runtime
can only send operations for its own call ID. A memory-safety bug in QuickJS
could let one call reach other plugins' network permissions and in-flight
calls in the action process. Action JavaScript does not expose the server
process itself to such a bug. The server still authorizes database, identity,
and other host operations.

The heap limit defaults to 64 MiB per call; set `TOKAMAQ_ACTION_HEAP_MIB` to a
positive integer to change it. The process-wide worst case is 128 running calls
times the per-call limit (8 GiB by default), reached only if every call fills
its heap. On Linux the allocator may keep some freed memory per thread.

The server admits up to 64 calls per plugin and 128 in total. Admitted calls
start without a queue. Anonymous sign-in bypasses the per-plugin call limit
and counts toward the total. It has four slots across all plugins; a fifth
request is refused as busy. Pending host
operations are limited to 128 in total, with separate limits of 64 per plugin
for signed-in and anonymous calls. Nested calls count
against the plugin being called. Log output has a per-plugin budget and reports
dropped lines when it resumes.

Each call compiles its action bundle again, as the server's engine did for
default actions. In a release build on an Apple M4 Pro, 100 sequential trivial
calls took 0.569 s (5.69 ms per call). The same 100 calls with a 1.30 MB bundle
of 9,976 distinct functions took 12.343 s (123.43 ms per call). These timings
include the action process pipe round trip.

Most calls have a one-hour deadline. Anonymous sign-in uses the existing engine
timeout (one second by default, with a five-second minimum in debug builds).
This budget includes starting the runtime and compiling and evaluating the
bundle. Five seconds without yielding interrupts only the offending call, and
heap exhaustion only fails the call that ran out of memory.

The server pings every 10 seconds. After 30 seconds without a reply it sends
a fresh probe and allows another interval for a pending pong before killing
the process group. A panic aborts the action process; exit or loss of the
heartbeat fails outstanding calls. The next call restarts the process after
back-off from 250 ms up to 30 seconds. At least 60 seconds of uptime resets the
back-off, even if no call completed. Server shutdown stops the action process,
and the guardian also contains it if the server dies.

See [Dependencies](DEPENDENCIES.md) for versions and licenses.
