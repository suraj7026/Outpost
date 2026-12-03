# Outpost server-side task browser

**Status:** Candidate implemented locally · 28 November 2026

The candidate uses the repository's Playwright stack to implement the Paseo-inspired controls. The signed Mac and Linux server packages are built together. Qualify installation, profile compatibility, and latency on the target Linux server before activation. Browser downloads currently stay in Chromium's temporary storage. Publishing files into the workspace and compatibility with browser-native sign-in flows remain separate qualification items.

## 1. Outcome and scope

Outpost runs a real Chromium browser on the server for each task. An agent can start a browser, use tabs, and finish browser work while the Mac app is closed. Opening the app attaches a viewer to the same session and cookie state. When the agent asks for sign-in or confirmation, the owner can take control of that session and return it after completing the step.

Replace the current task-browser viewer, X11 display stack, and VNC transport with the design below. Preserve the task and policy integration, existing profile data, and workspace artifacts. The desktop design follows the approved mock with the workspace title bar removed. Paseo supplies interaction patterns for tabs, navigation, and element targeting. Outpost's React/Tauri desktop remains the viewer and control surface.

This spec covers the Outpost task browser. Existing independent manual browser deployments, browser volumes, and Ubuntu packages used by other applications are outside the removal scope. The [November browser audit](audit-2026-11/10-upgrade-browser-streaming-and-takeover-ux.md) remains historical context.

## 2. Legacy behavior and research evidence

| Area | Present implementation | Replacement requirement |
| --- | --- | --- |
| Startup | [The driver](../server/browser/engine.ts) starts a virtual display, launches system Chrome, and navigates inside launch. The desktop collapses several faults into a Chrome launch error. | Launch a blank tab and report readiness before navigation. Surface display-independent startup, navigation, and viewer faults separately. |
| Viewing | [The desktop viewer](../desktop/src/BrowserViewer.tsx) combines noVNC and snapshot polling. The task browser depends on display services on normal Linux launches. | Stream page pixels from headless Chromium only while a viewer is attached. |
| Element input | [The driver](../server/browser/engine.ts) resolves element refs to coordinates saved from an earlier observation. | Resolve live element refs and let Playwright check that the target can receive the action. |
| Tabs | The driver exposes numeric positions that can shift when a page closes. | Assign stable opaque tab IDs and publish ordered tab state. |
| Takeover | [BrowserControl](../server/browser/control.ts) fences agent actions and uses an expiring owner lease. [The coordinator](../server/gateway/coordinator.ts) pauses the task and runs or resumes Pi. | Preserve the server-side authority and use it for page input and browser chrome controls. |
| Updates | [The installer](../deploy/environment/host_install.py) provisions Chrome and X11 packages. [The updater](../deploy/environment/outpost-ctl.mjs) checks executables and Chrome's version. | Stage the matching browser build and exercise it under the Linux service account before activating a release. |

Two failures were reproduced locally during research. A dropped initial navigation rejected browser launch, while the same navigation failure on a running browser left it alive. A valid element ref clicked an overlay covering its intended button. With the installed Playwright 1.64.1, an accessibility ref click waited for the overlay to clear, and the bundled headless shell delivered page frames that matched the viewport through resize, supported a bottom-edge click, and left the tab usable after stream detachment.

Full Chromium's headless channel produced cropped frames with mismatched dimensions in the same macOS experiment. The headless shell is the starting candidate for Linux. Real sign-in, OS sandbox behavior, and Linux viewer latency remain release qualification items. A synthetic password was visible in Playwright's raw accessibility output, so snapshot sanitization is part of the design.

## 3. Desktop experience

```text
┌───────────────┬──────────────────────┬────────────────────────────────────────────┐
│ Outpost       │                      │ [Page title ×] [Second tab ×] +        ⛶  │
│ New task      │ Task conversation    ├────────────────────────────────────────────┤
│ …             │                      │ ←  →  ↻  [ Search or enter a URL ] [Take] ⋯│
│ Chats         │                      ├────────────────────────────────────────────┤
│               │                      │                                            │
│               │                      │              Active webpage                │
│               │ Follow-up composer   │                                            │
└───────────────┴──────────────────────┴────────────────────────────────────────────┘
```

- **Split view.** The browser tabs start at the top edge of the browser pane. They show a favicon or globe, title, close control, and a new-tab button. The far right holds expand or restore. The existing sidebar and conversation stay beside the pane. Remove the separate workspace title strip and its Browser badge from the browser view.
- **Navigation row.** Back and forward use the selected tab's history state. Reload becomes Stop while navigation is pending. The address field shows the committed URL and retains a separate draft while the owner edits it. Enter sends an HTTP(S) URL or a search through the server browser. Unqualified queries use the product's configured search origin. Unsupported explicit schemes return an inline error. No search suggestions or history are sent on each keystroke.
- **Webpage.** Render the remote page below the toolbar to the bottom of the pane. Render transient loading, connection, and recovery states inside that area. Preserve the last frame as a visibly disconnected preview until a fresh frame arrives. Keep persistent status and diagnostics out of the webpage area.
- **Full window.** Expand the same browser component in place. Hide the chat and sidebar and preserve the selected tab, draft, live stream subscription, and lease. Restoring split view returns focus to the expand control. In compact layouts, the viewer and chat can be switched without adding a persistent header.
- **Watching.** Open on the agent's active tab. The owner can select a different tab to watch without changing the agent's active tab. Offer Follow agent to return to automatic selection. Highlight the viewing tab. Browser mutations and page input become available after the owner takes control.
- **Manual open.** An explicit browser open with no session starts a blank owner browser or uses an explicitly entered URL. A manual open with an existing session attaches in watch mode. The owner enters takeover explicitly before changing the live page. Closing a pane detaches the viewer. Closing a page or ending the server session is an explicit browser action.
- **Keyboard and accessibility.** Use named tab controls, an accessible address field, visible focus, and keyboard tab switching. Route address shortcuts locally. Once the remote viewport has focus and the owner holds control, send text composition, navigation keys, clicks, scrolling, and drag input to the page. The surrounding app must leave these input events to the browser pane. Place Close browser and other secondary actions in the overflow menu.

## 4. Architecture

```mermaid
flowchart LR
    subgraph Mac["Outpost desktop"]
        UI["React browser pane"]
        Native["Tauri signed requests and private tunnel"]
        UI --> Native
    end
    subgraph Server["Outpost server"]
        Agent["Pi agent"]
        Gate["Action policy and task coordinator"]
        Sessions["BrowserSessions and BrowserControl"]
        Viewer["Authenticated page stream"]
        Worker["Supervised Playwright worker"]
        Chrome["Headless Chromium contexts and tabs"]
        Agent --> Gate --> Sessions --> Worker --> Chrome
        Worker --> Viewer
        Viewer -.->|Authorize viewers and bind sessions| Sessions
    end
    Native -->|"Signed commands and tickets"| Gate
    Viewer -->|"Page frames and tab state"| UI
    Chrome -->|"Public web egress"| Web["Websites"]
```

### Server process boundaries

- The coordinator owns task identity, the action gate, session records, view authorization, and control leases. Agent tools continue through the existing `outpost_action` registry. Browser failures are recoverable task-browser errors and leave the coordinator and its other tools available.
- Run Playwright in one supervised server-side child process per coordinator. Launch it using a private inherited IPC channel and a restricted environment. The worker owns Chromium processes, contexts, profile locks, pages, observations, and frame production. Use typed operations with bounded deadlines and request IDs over IPC. Identify every request by task and session generation. Treat a worker exit as an interruption for its sessions, invalidate tickets and observations, and restart the worker with bounded backoff for subsequent requests. Keep it under the existing service identity for profile compatibility in this release.
- Each active task owns one browser context. Tabs share its cookies. Preserve current profile modes and the default ephemeral agent profile. Opening an existing task for viewing must never switch its profile. Preserve the owner profile location and use exclusive ownership for its persistent directory. A concurrent owner session starts a temporary profile seeded from the primary context’s cookie export. The primary directory remains the durable store for other browser data. Keep temporary copies scoped and delete them on close. Retain profile ownership, restricted permissions, and browser sandbox configuration.
- The desktop renders the control UI and page frames with its existing Tauri webview. Web content executes in server Chromium. The desktop retains its local CSP and private native routing. The worker has no public API and Chromium's DevTools interface stays private.
- Pass the existing validating web egress proxy to every production launch, including launches through the worker driver factory. Apply the same URL and network policy to address entry, agent navigation, redirects, pop-ups, and page subresources. Retain browser policy restrictions as needed with the selected binary. Restrict the worker's filesystem and network access where compatible with profile and artifact handling. The Playwright renderer sandbox stays enabled in production.

### Session and tab lifecycle

| Event | Required behavior |
| --- | --- |
| First browser request | Coalesce launch per task. Reserve a bounded capacity slot, prepare the profile, start Chromium, and register an `about:blank` tab before requesting the first URL. |
| Navigation commits | Update the tab's URL, title, icon, loading status, and history flags. Increment its document generation when the underlying document changes. |
| Navigation fails | Return a typed error for that tab, retain the session, and offer Retry. A timeout after a commit retains the committed URL and marks the resulting state as uncertain until refreshed. |
| New tab or popup | Assign a stable ID when the Playwright context reports a new page. Append it to the server's tab order. Make user- or agent-requested foreground tabs active. Report background pop-ups without moving the agent's active tab unexpectedly. |
| Active tab closes | Select the nearest surviving tab. If the final page is closed through tab controls, create a blank replacement. End the context only when ending the browser session. |
| Tab crash | Keep the session and unaffected tabs. Show a recovery action for the crashed tab. Never replay a previous click, key, or submit. |
| Viewer attaches or leaves | Start or stop that viewer's subscription. Keep browser state and network activity independent of viewer lifecycle. |
| No viewer or input | Apply the existing four-session capacity and ordinary five-minute idle defaults unless configured differently. Exclude busy, actively viewed, or leased sessions from idle cleanup. |
| Agent requests a human step | Reserve the session while awaiting takeover, including before a device acquires a lease. Bound the wait to 30 minutes as an initial policy. A live lease uses its own renewal and expiry. If the lease expires but the original wait is still active, allow the owner to reacquire it. Once the wait expires, close the idle session, keep the task paused, and tell the owner to reopen the browser. |
| Worker or coordinator restarts | Report affected sessions as interrupted and expire leases. Reopen only on a new request. Preserve the durable profile, without promising recovery of transient tabs, unsaved inputs, or page state. |

## 5. Server contracts and transport

Advertise `browserProtocol: 2` and `browserPageStream: true` through runtime capability discovery. The capability version is independent of the gateway's existing `/v1` and `/v2` routes. The browser-feature client checks these capabilities before issuing new commands. Preserve the existing browser enablement flag.

| Contract | Required data or behavior |
| --- | --- |
| Session metadata | `taskId`, `sessionId`, `generation`, `state`, `activeTabId`, ordered tabs, and control epoch. |
| Tab metadata | Opaque `tabId`, title, committed URL, optional favicon, loading state, back/forward availability, crash state, document generation, and viewport generation. Metadata can change without a frame. |
| Read-only status | Carry status and the owner lease through a signed query or existing public records. Status carries no page image or editable field values. |
| `stream_ticket` | Signed request for a specific task and session generation, with Follow agent or a specific tab. Bind the single-use token to the paired device, environment, task, generation, and watch scope. Expire unused tickets after 30 seconds. |
| `browser/stream` | WebSocket upgrade through the existing private tunnel. The server validates and consumes the ticket, verifies device and task access, and rechecks authorization when ownership or device status changes. Read-only from the client perspective. Never put tickets in logs or send them beyond the private route. |
| Stream payloads | Small JSON events for session and tab state. JPEG frames use a bounded binary envelope containing frame ID, session generation, tab ID, document and viewport generations, source dimensions, and JPEG bytes. Reject unsupported versions and oversized payloads. |
| Viewer mutations | Signed requests over the existing browser-control route. Include request ID, control epoch, task, session generation, device lease, and tab ID as appropriate. Navigation and tab commands use the current tab ID. Pointer actions include the displayed frame identity. |
| Agent tools | Keep `browser.open`, `browser.observe`, `browser.act`, `browser.capture`, `browser.request_human`, and `browser.close`. Preserve existing tool shapes where practical. Map obsolete numeric tab selectors only against the exact observation that produced them during the tool-schema transition. New calls use stable IDs. |

Start with Playwright `page.screencast.start({ onFrame })` on the pinned headless shell. Capture a page only while at least one authorized viewer watches it. Share one producer among viewers of the same page. Stop it when its last subscription ends. Send the most recent frame after a new viewer connects, or request an initial screenshot if the screencast stays silent on a static page. Avoid continuous screenshot polling.

Keep at most one unsent frame per viewer. Drop superseded frames if the IPC channel, socket, or client decoder is behind. Close stalled sockets and use bounded reconnect backoff. State updates must survive frame dropping. Tear down frame producers promptly on client close, tab close, or session interruption. Return agent observations through the action gate. Remove image access from the legacy viewer query at cutover so it cannot bypass stream ownership checks.

Match the frame's pixel rectangle to its source CSS viewport and map pointer events through any scaling or letterboxing. Keep a bounded set of recent frame IDs for the authorized holder and reject input on an expired frame or mismatched tab, document generation, or viewport generation. Use one resize authority per browser session, assigned to the current lease holder. Watch-only clients scale locally. Serialize ordered input batches through the server-side session lock. Coalesce resize and pointer moves while preserving click, key, and text order. A lost reply requires a fresh frame before the owner decides whether to repeat a discrete action.

## 6. Agent observations and human control

**Agent interaction.** Use `page.ariaSnapshotJSON({ mode: 'ai' })` and reference-backed Playwright locators. Build an Outpost-owned, bounded observation from the structured tree. Filter editable values and secret-bearing metadata before returning or recording the observation. Provide titles, visible text, ref labels, and screenshots where supported. Key refs by task, tab, document generation, and observation ID. Reject stale refs and tell the agent to observe again. Click, hover, and fill through locator actionability checks. Retain coordinate actions for canvas or visual targets. Keep browser approval classification at the existing gate.

```mermaid
flowchart TD
    A["Agent works in a server tab"] --> B{"Human input needed?"}
    B -->|"No"| A
    B -->|"Yes"| C["Pause task and notify owner"]
    C --> D["Owner opens or reconnects to the same tab"]
    D --> E["Acquire lease and settle in-flight agent work"]
    E --> F["Send owner input to the page"]
    F --> G{"Return control?"}
    G -->|"Yes"| H["Expire input authority and refresh observation"]
    H --> A
    G -->|"App disconnects"| I["Preserve session during the lease and wait"]
    I -->|"Lease expires"| J["Keep task paused for the owner"]
```

**Takeover.** Acquire the existing single-device lease and wait for in-flight actions to settle before accepting owner input. Show Taking control while pending and Return to agent while held. Restrict live pixels to the holder during protected human control, including existing open streams. Renew using the existing lease window. On release, invalidate old frames and observations, then resume the eligible task with a fresh observation. On expiry or revocation, reject further input and leave a previously paused task paused. Reconcile a lost reply using the current lease state before offering the next action.

**Sending during takeover.** Sending a prompt from the device holding the browser returns control and starts a resumed run with that prompt. The prompt is accepted as a conversation message after the verification check passes. Stop pauses browser work, and sending a prompt from a paused chat resumes the task directly.

**Google Search verification.** An observation on `google.com/sorry` automatically pauses the task and opens one takeover notice. A handback while that challenge remains leaves the task paused and the owner in the existing tab. If the intended destination was Google Drive, the owner can enter its address directly. After successful verification or navigation away, the normal handback resumes the task with a fresh observation. The browser skill handles other providers by ending browser work if the same challenge remains after handback.

**Pi subagents.** The parent can delegate analysis using selected, non-sensitive page context, then apply the child's suggestion through its existing task-scoped browser tools. Direct interaction by a Pi child would require a coordinator capability bound to the parent task, child run, browser session, tab, and a short expiry. The coordinator would grant one controller at a time, route operations through the existing browser action gate, and revoke child access on owner takeover, child completion or cancellation, or a session change. The parent would then take a fresh observation before resuming. The existing native subagent launch and transcript paths remain available for parent-mediated work.

**Privacy.** Keep human keystrokes, pasted values, and takeover frames out of the ledger, action logs, telemetry, artifacts, and model context. Do not capture or send agent observations during protected human control. After release, sanitize the first observation and strip or mask any still-visible credential or OTP field before returning text or bot-visible images. If safe redaction cannot be established, return a typed observation error with a handoff option. The human viewport can show the original page privately. Always keep routine browser status messages free of page text, credentials, URL userinfo, and tokens.

**Page interactions.** Validate basic focus, text input and composition, multiline paste, scrolling, drag, and supported keyboard shortcuts in packaged Tauri. Handle JavaScript dialogs through an explicit UI and bounded waits. Exercise pop-up sign-in and downloads. Scope file access to the task's authorized workspace and keep download artifacts under existing Outpost policies. Treat passkeys, browser extension UI, and other browser-native surfaces as compatibility cases. Document unsupported site flows rather than implying feature parity from basic form tests.

## 7. Implementation sequence and removal

1. **Server candidate.** Implement the new worker, headless driver, session startup split, stable tabs, and typed faults. Pin the Playwright/browser pairing for supported Linux architectures. Keep the existing coordinator and gate interfaces. Run the browser under the production service identity with representative fresh and existing profiles.
2. **Viewing and takeover.** Add the signed ticket endpoint, binary stream, state events, and explicit lease-authorized input. Add the approved tab strip and address row to the existing desktop workspace. Connect it to real server tabs. Preserve view attachment across split/full-window transitions, the existing app reconnect flow, and the quiet `show:true`/human-request conventions. Complete credential masking before enabling agent observations on the candidate.
3. **Candidate release.** Qualify the new desktop and server together over the private route. Run the browser smoke test before activation as part of staging and repeat against the activated service. Verify that failure leaves the previous release selectable. Keep the browser binaries in the signed, versioned release or reference a staged signed artifact with an exact digest and architecture in its manifest. The activated service must be able to launch offline with no first-run download.
4. **Cut over and remove the legacy task browser.** Delete the old `BrowserViewer` implementation and styles, `server/browser/display.ts`, the VNC proxy and its tests, `vnc_ticket` and old upgrades, native VNC URL commands, noVNC typings and dependencies, obsolete runtime capability fields, and task-browser X11 package checks. Update the installer, updater, release composition, docs, fixtures, and support diagnostics. Remove stale X11/Python helper references from the supported install path. Keep any separately supported manual deployment explicit and out of the dependency graph.
5. **Upgrade and rollback.** Publish a matched release pair and stage on a browser-enabled Linux host before a broader rollout. The new desktop detects older servers and displays an update-required state for the viewer. Treat the previous desktop as incompatible with the new stream and call out the matched-pair update in release notes. Agent-side browsing continues on each server independently. Drain active browser work and close contexts before changing the live browser binary. Keep the prior signed releases available for rollback. Keep profile backups before migration, never open the same persistent directory in two releases at once, and never silently downgrade a profile that Chromium has upgraded. If a preserved cookie store fails with the new binary, use explicit reauthentication after preserving the original profile.

## 8. Acceptance and release gates

Use a deterministic fixture first, then the actual packaged Linux service and packaged Mac app. Record evidence for each environment separately.

| Scenario | Pass condition |
| --- | --- |
| App closed from the start | With the Mac app closed, the agent cold-starts the browser, opens two tabs, clicks and fills the fixture, and completes the task using server-side evidence. |
| Attach and reconnect | Reopen the app to the same session and tabs. Force a viewer drop, then reconnect to the same URL and page state. Closing the app while viewing causes no browser restart. |
| Lease and privacy | Pause for a synthetic credential and OTP. Acquire takeover, complete the form, return control, and resume on the same tab. Other devices cannot type or view protected frames. Synthetic secrets never appear in model payloads, ledger, transport logs, or evidence artifacts. |
| Startup and navigation | Repeat at least 20 cold opens using the staged production binary and actual service account. A failed URL leaves a responsive browser and working retry. Startup, site, and viewer errors remain distinguishable. |
| Tab identity and targeting | Open, close, and switch tabs while the agent and viewer both observe. Verify the intended tab survives index changes. An overlay blocks a locator click, and a stale ref or click from a previous tab or viewport is rejected. |
| Viewer performance | On a recorded test LAN and standard fixture at 1280 × 720, target first frame within 1 second after attach to a ready tab and p95 input-to-visible feedback within 300 ms. A slow viewer cannot create unbounded queues. Zero page-frame production when no viewer is attached. |
| Viewport and layout | Bottom-edge clicks work after resize and switching between split and expanded views. The tab row is the first row in each browser layout. Preserve local keyboard focus, visible labels, and normal workspace file and chat navigation. |
| Fault behavior | Force a renderer crash, worker crash, stale ticket, device revocation, and loss of the SSH route. The coordinator remains usable. Browser recovery never replays prior input. |
| Policy and data | Verify task and device isolation, profile persistence, blocked unsafe destinations, expected workspace downloads, and sandboxed Chromium launch. Run the targeting and privacy checks on both plain and iframe fixtures. |
| Update and cleanup | Qualify fresh install, upgrade from the current task-browser release, and rollback. A new clean install can run browsers without X11, VNC, or a host Chrome package. Previously saved profile data remains available through the chosen migration or explicit reauthentication. |

Required checks include server and desktop builds, targeted browser session/control/egress and frontend tests, native Tauri transport tests, and the host installer/updater smoke tests. Use local macOS browser tests for API checks and the installed Linux service for release qualification.

## References

- [Paseo browser architecture and interaction patterns](https://paseo.sh/docs/browser#architecture)
- [Playwright page screencast](https://playwright.dev/docs/api/class-screencast#screencast-start)
- [Playwright accessibility snapshots](https://playwright.dev/docs/api/class-page#page-aria-snapshot-json)
- [Playwright locator actionability](https://playwright.dev/docs/actionability)
- [Playwright Chromium builds and browser pinning](https://playwright.dev/docs/browsers#chromium-headless-shell)
- [Chromium navigation history](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-getNavigationHistory)
