(() => {
  "use strict";

  /* ========================================================================
     Inline Lucide-Style Icon Helper (stroke-width 1.75, matching Outpost)
     ======================================================================== */
  const ICONS = {
    mark: `<svg class="outpost-mark" width="20" height="20" viewBox="145 126 222 243" fill="currentColor" aria-hidden="true"><path d="M151 210 199 194V347L151 363Z"/><path d="M232 148 280 132V322L232 338Z"/><path d="M313 234 361 218V296L313 312Z"/></svg>`,
    menu: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>`,
    sidebar: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></svg>`,
    backIos: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>`,
    backAndroid: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>`,
    plus: `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
    plusSm: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
    chat: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
    server: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="0.8" fill="currentColor"/><circle cx="7" cy="17" r="0.8" fill="currentColor"/></svg>`,
    workspace: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>`,
    settings: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
    search: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
    shield: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
    shieldCheck: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>`,
    terminal: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3"/><path d="M13 15h4"/></svg>`,
    sliders: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4"/></svg>`,
    file: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8M16 17H8M10 9H8"/></svg>`,
    automations: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5"/><path d="M16 2v4M8 2v4M3 10h5"/><circle cx="16" cy="16" r="6"/><path d="M16 14v2.2l1.6 1"/></svg>`,
    memory: `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.4 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4"/><path d="M2 6h4M2 10h4M2 14h4M2 18h4"/><path d="M21.378 5.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z"/></svg>`,
    code: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg>`,
    globe: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`,
    arrowUp: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>`,
    chevronRight: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`,
    check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
    close: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
    evidence: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M15 4v16"/></svg>`,
    alertCircle: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><circle cx="12" cy="16" r="0.8" fill="currentColor"/></svg>`,
    lock: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`
  };

  function esc(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ========================================================================
     Sample Outpost Domain Store
     ======================================================================== */
  const MODELS = [
    { id: "openai · gpt-6.1-terra", provider: "OpenAI", name: "gpt-6.1-terra", note: "Reasoning · Default on Outpost 1 & 2" },
    { id: "ollama · qwen3.5:cloud", provider: "Ollama Cloud", name: "qwen3.5:cloud", note: "Pi bundled pi-ollama-cloud 0.13.1" },
    { id: "anthropic · claude-sonnet-4", provider: "Anthropic", name: "claude-sonnet-4", note: "Fast tool use & synthesis" }
  ];

  const PROFILES = [
    { id: "code", label: "Code", icon: "code", placeholder: "Describe a change, a problem, or something to build…" },
    { id: "browser", label: "Browser", icon: "globe", placeholder: "Give Outpost a site workflow or web task…" },
    { id: "operations", label: "Operations", icon: "server", placeholder: "Inspect services, logs, Docker, or deployments…" },
    { id: "research", label: "Research", icon: "search", placeholder: "Ask Outpost to research and synthesize notes…" },
    { id: "chat", label: "Chat", icon: "chat", placeholder: "Ask a question or plan next steps…" }
  ];

  const store = {
    servers: [
      {
        id: "outpost-1",
        name: "Outpost 1",
        endpoint: "https://outpost-1.homelab.internal",
        status: "Outpost connected · SSH verified",
        piVersion: "Pi 1.5.2 · seq 8 (Up to date)",
        extensions: "pi-ollama-cloud 0.13.1, pi-subagents 0.88.1",
        autoUpdates: true,
        fullControlRoot: true,
        recoveryHold: false,
        devices: [
          { name: "Sudarshan’s MacBook Pro", id: "dev-mac-01", active: "2 min ago" },
          { name: "This Phone (Preview)", id: "dev-mob-02", active: "Just now" }
        ]
      },
      {
        id: "outpost-2",
        name: "Outpost 2",
        endpoint: "https://outpost-2.homelab.internal",
        status: "Outpost connected · SSH verified",
        piVersion: "Pi 1.5.2 · seq 8 (Up to date)",
        extensions: "pi-ollama-cloud 0.13.1, pi-subagents 0.88.1",
        autoUpdates: true,
        fullControlRoot: false,
        recoveryHold: false,
        devices: [
          { name: "Sudarshan’s MacBook Pro", id: "dev-mac-01", active: "5 min ago" },
          { name: "This Phone (Preview)", id: "dev-mob-02", active: "Just now" }
        ]
      }
    ],
    chats: [
      {
        id: "deployment-review",
        title: "Update deployment runbook",
        serverId: "outpost-1",
        updatedLabel: "8 min ago",
        mode: "auto",
        model: "openai · gpt-6.1-terra",
        state: "waiting_for_approval",
        messages: [
          { author: "owner", time: "05:30 PM", text: "Update the deployment runbook with the latest verification steps." },
          {
            author: "assistant",
            time: "05:31 PM",
            paragraphs: [
              "The revised runbook is ready. Two file writes need your approval before I can apply them.",
              "Review the exact paths and proposed contents below."
            ]
          }
        ],
        actions: [
          {
            id: "write-runbook",
            tool: "file.write",
            target: "docs/deployment.md",
            state: "pending",
            timestamp: "Nov 21, 05:31:19 PM",
            args: {
              path: "docs/deployment.md",
              text: "# Deployment notes\n\n1. Inspect systemd service health.\n2. Verify runtime pin digest over SSH.\n3. Keep previous release for rollback.\n",
              expectedHash: null
            }
          },
          {
            id: "write-checks",
            tool: "file.write",
            target: "docs/verification.md",
            state: "pending",
            timestamp: "Nov 21, 05:31:20 PM",
            args: {
              path: "docs/verification.md",
              text: "# Post-deploy verification\n\n- Confirm /v2 coordinator health\n- Check pending approvals queue\n- Validate rollback target\n",
              expectedHash: null
            }
          }
        ]
      },
      {
        id: "bitchat-research",
        title: "BitChat protocol research",
        serverId: "outpost-2",
        updatedLabel: "3 min ago",
        mode: "full_control",
        model: "openai · gpt-6.1-terra",
        state: "verifying",
        messages: [
          { author: "owner", time: "05:34 PM", text: "Research BitChat and create a Markdown overview." },
          {
            author: "assistant",
            time: "05:36 PM",
            paragraphs: [
              "The research overview is ready. It covers Bluetooth LE mesh transport, Nostr relay fallback, best-effort delivery, and key privacy caveats.",
              "Saved as a verified artifact in Library: bitchat-protocol-research.md."
            ]
          }
        ],
        actions: []
      },
      {
        id: "publish-notes",
        title: "Publish the research notes",
        serverId: "outpost-2",
        updatedLabel: "15 min ago",
        mode: "auto",
        model: "openai · gpt-6.1-terra",
        state: "paused",
        messages: [
          { author: "owner", time: "05:20 PM", text: "Prepare summary notes for publication in research/summary.md." },
          {
            author: "assistant",
            time: "05:22 PM",
            paragraphs: [
              "The file write is authorized and waiting for dispatch. You can inspect its exact contents before continuing."
            ]
          }
        ],
        actions: [
          {
            id: "publish-write",
            tool: "file.write",
            target: "research/summary.md",
            state: "authorized",
            timestamp: "Nov 21, 05:22:04 PM",
            args: {
              path: "research/summary.md",
              text: "# Research summary\n\nVerified findings and open questions from the BitChat transport review.\n",
              expectedHash: null
            }
          }
        ]
      },
      {
        id: "health-check",
        title: "Inspect service health",
        serverId: "outpost-1",
        updatedLabel: "46 min ago",
        mode: "auto",
        model: "ollama · qwen3.5:cloud",
        state: "completed",
        messages: [
          { author: "owner", time: "04:50 PM", text: "Check the server and summarize anything that needs my attention." },
          {
            author: "assistant",
            time: "04:51 PM",
            paragraphs: ["I’ll check service health, disk usage, and recent logs without making any changes."],
            toolCall: {
              label: "Run systemctl --failed",
              output: "  UNIT LOAD ACTIVE SUB DESCRIPTION\n0 loaded units listed.\n\ndf -h / -> 42% used (116 GB available)\nMemory  -> 6.2 GB of 16 GB in use"
            },
            heading: "Everything is running normally",
            table: [
              ["Services", "All services running"],
              ["Disk usage", "42% used · 116 GB available"],
              ["Memory", "6.2 GB of 16 GB in use"],
              ["Recent logs", "No critical errors"]
            ],
            footerText: "No action is needed right now. The next scheduled check will run tomorrow morning."
          }
        ],
        actions: []
      },
      {
        id: "browser-research",
        title: "Explore browser automation",
        serverId: "outpost-2",
        updatedLabel: "1 hr ago",
        mode: "full_control",
        model: "openai · gpt-6.1-terra",
        state: "completed",
        messages: [
          { author: "owner", time: "04:12 PM", text: "Test Camoufox browser snapshot capture and confirm manual takeover works." },
          {
            author: "assistant",
            time: "04:14 PM",
            paragraphs: [
              "Captured live browser session screenshots using the pinned Camoufox engine. Returning control stays paused until you explicitly resume Pi.",
              "Tap the Evidence icon in the top bar to preview the browser takeover panel."
            ]
          }
        ],
        actions: []
      },
      {
        id: "backup-notes",
        title: "Document the backup schedule",
        serverId: "outpost-1",
        updatedLabel: "2 hr ago",
        mode: "full_control",
        model: "openai · gpt-6.1-terra",
        state: "completed",
        messages: [
          { author: "owner", time: "03:30 PM", text: "Summarize our latest release notes and backup retention steps." },
          {
            author: "assistant",
            time: "03:32 PM",
            paragraphs: ["Documented the release notes and retention policy in release-notes.md."]
          }
        ],
        actions: []
      }
    ],
    artifacts: [
      {
        id: "release-notes",
        serverId: "outpost-1",
        chatId: "backup-notes",
        name: "release-notes.md",
        kind: "Markdown · 0.2 KB",
        chatTitle: "Document the backup schedule",
        sha: "9f86d081884c…2e4b",
        content: "# Release notes\n\n## Changes\n- Added the file review workspace.\n- Preserved exact-action approval controls.\n- Enabled signed automatic server updates.\n\n## Verification\nSample content for this mobile UI preview."
      },
      {
        id: "service-health",
        serverId: "outpost-1",
        chatId: "health-check",
        name: "service-health.md",
        kind: "Markdown · 0.1 KB",
        chatTitle: "Inspect service health",
        sha: "4e07408562be…91ac",
        content: "# Server health report\n\n- Services: All running\n- Disk: 42% used (116 GB free)\n- Memory: 6.2 / 16 GB\n\nSample report for this mobile UI preview."
      },
      {
        id: "bitchat-readme",
        serverId: "outpost-2",
        chatId: "bitchat-research",
        name: "bitchat-protocol-research.md",
        kind: "Markdown · 0.2 KB",
        chatTitle: "BitChat protocol research",
        sha: "a1b2c3d4e5f6…7890",
        content: "# BitChat protocol research\n\nResearch notes on Bluetooth LE mesh, Nostr relays, message delivery, and privacy.\n\n## Key caveat\nEncryption does not guarantee anonymity."
      }
    ],
    automations: [
      {
        id: "auto-1",
        serverId: "outpost-1",
        title: "Morning service health check",
        instructions: "Inspect failed systemd units, disk free space, and coordinator logs.",
        timing: "Every 24 hours",
        mode: "auto",
        paused: false,
        nextRun: "Next run in 5h 12m"
      },
      {
        id: "auto-2",
        serverId: "outpost-2",
        title: "Research index refresh",
        instructions: "Summarize newly saved Markdown files under research/ and flag stale links.",
        timing: "Every 6 hours",
        mode: "full_control",
        paused: true,
        nextRun: "Paused · revision 3"
      }
    ],
    memories: [
      {
        id: "shared-deploy",
        scope: "shared",
        age: "48 minutes ago",
        text: "Before changing a production service, inspect its health and confirm the exact target. Keep a rollback path.",
        synced: "Saved on 2 of 2 servers: Outpost 1, Outpost 2"
      },
      {
        id: "shared-docs",
        scope: "shared",
        age: "1 hour ago",
        text: "Keep research notes in Markdown, with source links and a clear separation between verified facts and assumptions.",
        synced: "Saved on 2 of 2 servers: Outpost 1, Outpost 2"
      },
      {
        id: "shared-style",
        scope: "shared",
        age: "3 hours ago",
        text: "Prefer concise summaries. Explain what changed, how it was verified, and anything that still needs attention.",
        synced: "Saved on 2 of 2 servers: Outpost 1, Outpost 2"
      },
      {
        id: "srv-1-note",
        scope: "outpost-1",
        age: "90 minutes ago",
        text: "Review service health before and after deployment. Keep the previous release available for rollback.",
        synced: "Outpost 1 · Operations"
      },
      {
        id: "srv-2-note",
        scope: "outpost-2",
        age: "55 minutes ago",
        text: "Save research under a dedicated project folder. Include sources and note limitations.",
        synced: "Outpost 2 · Research"
      }
    ],
    prefs: {
      detail: "compact",
      approvalPush: true,
      biometricLock: true
    }
  };

  /* ========================================================================
     Per-Phone Navigation State (Unified 4-Tab IA + Detached Compose)
     ======================================================================== */
  function createPhoneState() {
    return {
      screen: "chats", // chats | machines | automations | library | memory | settings | new-task | chat | machine-detail
      prevTab: "chats",
      chatId: "deployment-review",
      machineId: "outpost-1",
      machineTab: "general",
      memoryScope: "shared",
      memoryServerId: "outpost-1",
      searchQuery: "",
      serverFilter: "all",
      attentionOnly: false,
      draftProfile: "code",
      draftServerId: "outpost-1",
      draftMode: "full_control",
      draftModel: "openai · gpt-6.1-terra",
      draftText: "",
      replyText: ""
    };
  }

  let synced = true;
  const phoneStates = {
    ios: createPhoneState(),
    android: createPhoneState()
  };

  const PRIMARY_TABS = new Set(["chats", "machines", "automations", "library"]);

  function getServer(id) {
    return store.servers.find((s) => s.id === id) || store.servers[0];
  }

  function getChat(id) {
    return store.chats.find((c) => c.id === id) || store.chats[0];
  }

  function getChatAttention(chat) {
    const pending = chat.actions.filter((a) => a.state === "pending").length;
    const ready = chat.actions.filter((a) => a.state === "authorized").length;
    if (pending > 0) {
      return {
        needsAttention: true,
        count: pending,
        tone: "warning",
        label: `${pending} approval${pending > 1 ? "s" : ""} needed`,
        shortBadge: `${pending}`
      };
    }
    if (ready > 0) {
      return {
        needsAttention: true,
        count: ready,
        tone: "warning",
        label: `${ready} ready to run`,
        shortBadge: `${ready}`
      };
    }
    if (chat.state === "verifying") {
      return {
        needsAttention: false,
        count: 0,
        tone: "warning",
        label: "Ready for your review",
        shortBadge: ""
      };
    }
    return {
      needsAttention: false,
      count: 0,
      tone: "neutral",
      label: "Finished",
      shortBadge: ""
    };
  }

  function totalAttentionChats() {
    return store.chats.filter((c) => getChatAttention(c).needsAttention).length;
  }

  function totalAttentionActions() {
    return store.chats.reduce((acc, c) => acc + getChatAttention(c).count, 0);
  }

  function showToast(message) {
    const region = document.getElementById("toast-region");
    const el = document.createElement("div");
    el.className = "toast-pill";
    el.textContent = message;
    region.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  function updateState(platform, patch) {
    const targets = synced ? ["ios", "android"] : [platform];
    for (const p of targets) {
      if (patch.screen && PRIMARY_TABS.has(phoneStates[p].screen) && !PRIMARY_TABS.has(patch.screen)) {
        phoneStates[p].prevTab = phoneStates[p].screen;
      }
      Object.assign(phoneStates[p], patch);
    }
    renderAll();
  }

  /* ========================================================================
     Unified Top Bar & Floating Dock Renderers
     ======================================================================== */
  function renderTopBar(platform, state) {
    const isIos = platform === "ios";
    const backIcon = isIos ? ICONS.backIos : ICONS.backAndroid;
    const backLabels = { chats: "Chats", machines: "Machines", automations: "Automations", library: "Library" };
    const backDest = state.prevTab || "chats";
    const backLabel = backLabels[backDest] || "Back";

    let leftHtml = "";
    let centerTitle = "";
    let subtitle = "";
    let rightHtml = "";

    if (state.screen === "chat") {
      const chat = getChat(state.chatId);
      const srv = getServer(chat.serverId);
      const att = getChatAttention(chat);
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="chats" aria-label="Back to chats">${backIcon}</button>`;
      centerTitle = chat.title;
      subtitle = `${srv.name} · ${att.label}`;
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="open-evidence" data-chat-id="${esc(chat.id)}" aria-label="Workspace files and browser" title="Workspace files and browser">${ICONS.evidence}</button>`;
    } else if (state.screen === "machine-detail") {
      const srv = getServer(state.machineId);
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="machines" aria-label="Back to machines">${backIcon}</button>`;
      centerTitle = srv.name;
      subtitle = "Server settings";
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="open-terminal" data-server-id="${esc(srv.id)}" aria-label="Open terminal">${ICONS.terminal}</button>`;
    } else if (state.screen === "new-task") {
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="${backDest}" aria-label="Back to ${backLabel}">${backIcon}</button>`;
      centerTitle = "New task";
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="open-terminal" data-server-id="${esc(state.draftServerId)}" aria-label="Open terminal">${ICONS.terminal}</button>`;
    } else if (state.screen === "memory") {
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="${backDest}" aria-label="Back to ${backLabel}">${backIcon}</button>`;
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="settings" aria-label="Settings" title="Settings">${ICONS.settings}</button>`;
    } else if (state.screen === "settings") {
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="${backDest}" aria-label="Back to ${backLabel}">${backIcon}</button>`;
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="memory" aria-label="Memory" title="Memory">${ICONS.memory}</button>`;
    } else {
      // Unified primary top bar: Memory on the left, Settings on the opposite right
      leftHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="memory" aria-label="Memory" title="Memory">${ICONS.memory}</button>`;
      rightHtml = `<button type="button" class="nav-icon-btn" data-action="go" data-screen="settings" aria-label="Settings" title="Settings">${ICONS.settings}</button>`;
    }

    if (isIos) {
      return `
        <header class="mobile-topbar">
          <div class="topbar-left">${leftHtml}</div>
          ${centerTitle ? `
            <div class="topbar-center-pill has-title">
              ${esc(centerTitle)}
              ${subtitle ? `<span class="topbar-subtitle">${esc(subtitle)}</span>` : ""}
            </div>
          ` : ""}
          <div class="topbar-right">${rightHtml}</div>
        </header>
      `;
    }

    return `
      <header class="mobile-topbar">
        <div class="topbar-left">${leftHtml}</div>
        ${centerTitle ? `
          <div class="topbar-title-android">
            ${esc(centerTitle)}
            ${subtitle ? `<span class="topbar-subtitle">${esc(subtitle)}</span>` : ""}
          </div>
        ` : ""}
        <div class="topbar-right">${rightHtml}</div>
      </header>
    `;
  }

  function renderFloatingDock(platform, state) {
    if (!PRIMARY_TABS.has(state.screen)) return "";

    const isIos = platform === "ios";
    const attCount = totalAttentionActions();
    const tabs = [
      { id: "chats", label: "Chats", icon: ICONS.chat, badge: attCount },
      { id: "machines", label: "Machines", icon: ICONS.server },
      { id: "automations", label: "Automations", icon: ICONS.automations },
      { id: "library", label: "Library", icon: ICONS.file }
    ];

    if (isIos) {
      return `
        <div class="dock-scrim" aria-hidden="true"></div>
        <div class="floating-dock-row">
          <nav class="ios-glass-capsule glass-surface" aria-label="iOS Floating Tab Bar">
            ${tabs.map((t) => `
              <button type="button" class="ios-glass-tab" data-action="go" data-screen="${t.id}" ${state.screen === t.id ? 'aria-current="page"' : ""}>
                ${t.icon}
                ${t.badge ? `<span class="tab-badge">${t.badge}</span>` : ""}
                <span>${t.label}</span>
              </button>
            `).join("")}
          </nav>
          <button type="button" class="ios-glass-orb glass-surface" data-action="go" data-screen="new-task" aria-label="New task">
            ${ICONS.plus}
          </button>
        </div>
      `;
    }

    return `
      <div class="dock-scrim" aria-hidden="true"></div>
      <div class="floating-dock-row">
        <nav class="m3e-pill-bar" aria-label="Android Expressive Navigation Bar">
          ${tabs.map((t) => `
            <button type="button" class="m3e-nav-btn" data-action="go" data-screen="${t.id}" ${state.screen === t.id ? 'aria-current="page"' : ""}>
              ${t.icon}
              ${t.badge ? `<span class="tab-badge">${t.badge}</span>` : ""}
              <span>${t.label}</span>
            </button>
          `).join("")}
        </nav>
        <button type="button" class="m3e-fab-orb" data-action="go" data-screen="new-task" aria-label="New task">
          ${ICONS.plus}
        </button>
      </div>
    `;
  }

  /* ========================================================================
     Screen Renderers (Identical Information Hierarchy Across Both Platforms)
     ======================================================================== */
  function renderNewTaskScreen(platform, state) {
    const profile = PROFILES.find((p) => p.id === state.draftProfile) || PROFILES[0];
    const srv = getServer(state.draftServerId);
    const attCount = totalAttentionActions();

    return `
      <div class="mobile-scroll">
        <div class="new-task-wrap">
          <div class="new-task-hero">
            <div class="hero-mark-ring">${ICONS.mark}</div>
            <h2>Start a task on ${esc(srv.name)}</h2>
            <p>Server-owned agent workspace. Tasks run durably even after you lock your phone.</p>
            <div class="profile-pills" role="group" aria-label="Task profile">
              ${PROFILES.map((p) => `
                <button type="button" class="profile-pill" data-action="set-profile" data-value="${p.id}" aria-pressed="${state.draftProfile === p.id}">
                  ${ICONS[p.icon]}<span>${p.label}</span>
                </button>
              `).join("")}
            </div>
          </div>

          <div>
            ${attCount > 0 ? `
              <button type="button" class="quick-prompt-btn" style="margin-bottom:10px;border-radius:16px" data-action="open-chat" data-chat-id="deployment-review">
                <span style="display:inline-flex;align-items:center;gap:7px;color:var(--warning);font-weight:600;">
                  ${ICONS.shield}<span>${attCount} action${attCount > 1 ? "s" : ""} waiting for your approval</span>
                </span>
                ${ICONS.chevronRight}
              </button>
            ` : ""}

            <div class="composer-shell">
              <div class="composer-context-bar">
                <button type="button" class="server-selector-btn" data-action="cycle-draft-server" title="Switch target server">
                  ${ICONS.server}
                  <span>${esc(srv.name)}</span>
                  <span class="status-dot positive"></span>
                </button>
                <div class="context-right">
                  <span class="context-status-text">Connected</span>
                  <button type="button" class="circle-btn" data-action="open-terminal" data-server-id="${srv.id}" aria-label="Open server terminal">
                    ${ICONS.terminal}
                  </button>
                </div>
              </div>
              <div class="composer-card">
                <textarea rows="3" data-draft-input="${platform}" placeholder="${esc(profile.placeholder)}" aria-label="Task instructions">${esc(state.draftText)}</textarea>
                <div class="composer-toolbar">
                  <div class="composer-toolbar-left">
                    <button type="button" class="mode-trigger" data-mode="${state.draftMode}" data-action="open-mode-picker" data-target="draft">
                      ${state.draftMode === "auto" ? ICONS.shieldCheck : ICONS.shield}
                      <span>${state.draftMode === "auto" ? "Auto" : "Full control"}</span>
                    </button>
                  </div>
                  <div class="composer-toolbar-right">
                    <button type="button" class="model-trigger" data-action="open-model-picker" data-target="draft">${esc(state.draftModel)}</button>
                    <button type="button" class="send-circle-btn" data-action="start-task" aria-label="Start task">${ICONS.arrowUp}</button>
                  </div>
                </div>
              </div>
            </div>

            <div class="section-header" style="margin-top:16px">
              <h3>Quick starters</h3>
            </div>
            <div class="quick-prompts">
              <button type="button" class="quick-prompt-btn" data-action="fill-prompt" data-value="Inspect failed services and summarize disk usage on Outpost 1.">
                <span>Inspect failed services &amp; disk usage</span>${ICONS.chevronRight}
              </button>
              <button type="button" class="quick-prompt-btn" data-action="fill-prompt" data-value="Draft a rollback checklist for the next server release.">
                <span>Draft a rollback checklist for release</span>${ICONS.chevronRight}
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderChatsScreen(platform, state) {
    const isIos = platform === "ios";
    const attChats = totalAttentionChats();

    const filtered = store.chats.filter((chat) => {
      if (state.serverFilter !== "all" && chat.serverId !== state.serverFilter) return false;
      if (state.attentionOnly && !getChatAttention(chat).needsAttention) return false;
      if (state.searchQuery.trim()) {
        const q = state.searchQuery.toLowerCase();
        const srvName = getServer(chat.serverId).name.toLowerCase();
        const statusLabel = getChatAttention(chat).label.toLowerCase();
        if (!chat.title.toLowerCase().includes(q) && !srvName.includes(q) && !statusLabel.includes(q)) {
          return false;
        }
      }
      return true;
    });

    const rowsHtml = filtered.length
      ? filtered.map((chat) => {
          const srv = getServer(chat.serverId);
          const att = getChatAttention(chat);
          return `
            <button type="button" class="chat-row" data-action="open-chat" data-chat-id="${esc(chat.id)}">
              <span class="chat-row-icon">${ICONS.chat}</span>
              <span class="chat-row-main">
                <span class="chat-row-top">
                  <span class="chat-row-title">${esc(chat.title)}</span>
                  <span class="chat-row-time">${esc(chat.updatedLabel)}</span>
                </span>
                <span class="chat-row-meta">
                  <span class="chat-row-sub">${esc(srv.name)} · ${chat.messages.length} messages</span>
                  <span class="status-badge ${att.tone}">
                    ${att.needsAttention ? ICONS.shield : ""}
                    ${esc(att.label)}
                  </span>
                </span>
              </span>
            </button>
          `;
        }).join("")
      : `<p class="empty-note">No conversations match this filter.</p>`;

    return `
      <div class="mobile-scroll has-floating-dock">
        <h1 class="page-display-title">All chats</h1>
        <p class="page-lead">Every conversation, kept with the server that owns it.</p>

        <label class="search-box">
          ${ICONS.search}
          <input type="search" data-search-input="${platform}" value="${esc(state.searchQuery)}" placeholder="Search by title, server or status" aria-label="Search chats">
        </label>

        <div class="filter-row" role="group" aria-label="Chat filters">
          <button type="button" class="filter-chip attention-chip" data-action="toggle-attention" aria-pressed="${state.attentionOnly}">
            ${ICONS.shield}
            <span>Needs attention</span>
            <span class="chip-count">${attChats}</span>
          </button>
          <button type="button" class="filter-chip" data-action="set-server-filter" data-value="all" aria-pressed="${state.serverFilter === "all"}">
            ${!isIos && state.serverFilter === "all" ? ICONS.check : ""}
            <span>All servers</span>
          </button>
          ${store.servers.map((s) => `
            <button type="button" class="filter-chip" data-action="set-server-filter" data-value="${s.id}" aria-pressed="${state.serverFilter === s.id}">
              ${!isIos && state.serverFilter === s.id ? ICONS.check : ""}
              <span>${esc(s.name)}</span>
            </button>
          `).join("")}
        </div>

        <div class="section-header">
          <h3>Conversations</h3>
          <span class="section-count">${filtered.length} of ${store.chats.length}</span>
        </div>

        <div class="card-group">
          ${rowsHtml}
        </div>

        <p class="empty-note">Offline connections show read-only history cached during this session. Remote history stays on its server.</p>
      </div>
    `;
  }

  function renderChatDetailScreen(platform, state) {
    const chat = getChat(state.chatId);
    const srv = getServer(chat.serverId);
    const pending = chat.actions.filter((a) => a.state === "pending");
    const authorized = chat.actions.filter((a) => a.state === "authorized");
    const completedActions = chat.actions.filter((a) => a.state === "succeeded").length;

    const messagesHtml = chat.messages.map((msg) => {
      if (msg.author === "owner") {
        return `
          <div class="msg-owner">
            <div class="msg-meta"><strong>You</strong><time>${esc(msg.time)}</time></div>
            <div class="msg-bubble-owner">${esc(msg.text)}</div>
          </div>
        `;
      }

      return `
        <div class="msg-assistant">
          <div class="msg-assistant-head">
            ${ICONS.mark}
            <div class="msg-meta"><strong>Outpost</strong><time>${esc(msg.time)}</time></div>
          </div>
          <div class="msg-body">
            ${(msg.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join("")}
            ${msg.toolCall ? `
              <details class="tool-disclosure" ${store.prefs.detail === "extended" ? "open" : ""}>
                <summary>
                  ${ICONS.terminal}
                  <span>${esc(msg.toolCall.label)}</span>
                  <span class="status-dot positive"></span>
                </summary>
                <pre>${esc(msg.toolCall.output)}</pre>
              </details>
            ` : ""}
            ${msg.heading ? `<h4>${esc(msg.heading)}</h4>` : ""}
            ${msg.table ? `
              <table class="report-table">
                <thead><tr><th>Check</th><th>Result</th></tr></thead>
                <tbody>
                  ${msg.table.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("")}
                </tbody>
              </table>
            ` : ""}
            ${msg.footerText ? `<p>${esc(msg.footerText)}</p>` : ""}
          </div>
        </div>
      `;
    }).join("");

    const actionsHtml = chat.actions.length ? `
      <div class="approval-group">
        <div class="approval-group-head">
          <span style="color:var(--warning);display:inline-flex">${ICONS.alertCircle}</span>
          <strong>${pending.length > 0 ? "Waiting for approval" : authorized.length > 0 ? "Authorized · Ready to run" : "Actions resolved"}</strong>
          <span>${completedActions} of ${chat.actions.length} complete</span>
        </div>
        ${chat.actions.map((act) => `
          <div class="action-row">
            <div class="action-row-info">
              <span style="color:var(--muted);display:inline-flex">${ICONS.file}</span>
              <span class="action-row-label">Write <strong>${esc(act.target)}</strong></span>
            </div>
            <div class="action-row-cta">
              <span class="action-state-label ${act.state}">${esc(act.state)}</span>
              ${act.state === "pending"
                ? `<button type="button" class="inline-review-btn" data-action="open-review" data-chat-id="${esc(chat.id)}" data-action-id="${esc(act.id)}">Review</button>`
                : act.state === "authorized"
                ? `<button type="button" class="inline-review-btn primary-mini" data-action="dispatch-action" data-chat-id="${esc(chat.id)}" data-action-id="${esc(act.id)}">Run</button>`
                : ""}
            </div>
          </div>
        `).join("")}
      </div>
    ` : "";

    const statusBarText = pending.length > 0
      ? `<span class="status-dot warning"></span><span>Waiting for approval</span>`
      : authorized.length > 0
      ? `<span class="status-dot warning"></span><span>Ready to dispatch</span>`
      : `<span class="status-dot positive"></span><span>Connected</span>`;

    const firstReviewId = pending[0]?.id || authorized[0]?.id;

    return `
      <div class="chat-view">
        <div class="chat-messages">
          ${messagesHtml}
          ${actionsHtml}
        </div>

        <div class="chat-reply-dock">
          <div class="composer-shell">
            <div class="composer-context-bar">
              <span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;">
                ${ICONS.server}
                <span>${esc(srv.name)}</span>
                <span class="status-dot positive"></span>
              </span>
              <div class="context-right">
                <span class="context-status-text">${statusBarText}</span>
                ${pending.length > 0 ? `<button type="button" class="review-pill-mini" data-action="open-review" data-chat-id="${esc(chat.id)}" data-action-id="${esc(firstReviewId)}">Review (${pending.length})</button>` : ""}
                <button type="button" class="circle-btn" data-action="open-terminal" data-server-id="${srv.id}" aria-label="Open server terminal">${ICONS.terminal}</button>
              </div>
            </div>
            <div class="composer-card">
              <textarea rows="2" data-reply-input="${platform}" placeholder="Ask a follow-up, or give Outpost the next step…" aria-label="Reply to task">${esc(state.replyText)}</textarea>
              <div class="composer-toolbar">
                <div class="composer-toolbar-left">
                  <button type="button" class="mode-trigger" data-mode="${chat.mode}" data-action="open-mode-picker" data-target="chat" data-chat-id="${esc(chat.id)}">
                    ${chat.mode === "auto" ? ICONS.shieldCheck : ICONS.shield}
                    <span>${chat.mode === "auto" ? "Auto" : "Full control"}</span>
                  </button>
                </div>
                <div class="composer-toolbar-right">
                  <button type="button" class="model-trigger" data-action="open-model-picker" data-target="chat" data-chat-id="${esc(chat.id)}">${esc(chat.model)}</button>
                  <button type="button" class="send-circle-btn" data-action="send-reply" data-chat-id="${esc(chat.id)}" aria-label="Send follow-up">${ICONS.arrowUp}</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderMachinesScreen() {
    return `
      <div class="mobile-scroll has-floating-dock">
        <h1 class="page-display-title">Machines</h1>
        <p class="page-lead">Manage each server’s connection, models, Pi runtime, devices and recovery—or open its terminal.</p>

        ${store.servers.map((srv) => `
          <div class="machine-card">
            <div class="machine-head">
              <span class="machine-icon">${ICONS.server}</span>
              <div class="machine-meta">
                <strong>${esc(srv.name)} <span class="status-dot positive"></span></strong>
                <span>${esc(srv.status)}</span>
              </div>
            </div>
            <div style="font-size:11.5px;color:var(--subtle);display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
              <span>${esc(srv.piVersion)}</span>
              <span>${srv.fullControlRoot ? "Full control executor" : "Restricted workspace"}</span>
            </div>
            <div class="machine-actions">
              <button type="button" class="card-btn" data-action="open-machine" data-server-id="${srv.id}">
                ${ICONS.sliders}<span>Manage server</span>
              </button>
              <button type="button" class="card-btn" data-action="open-terminal" data-server-id="${srv.id}">
                ${ICONS.terminal}<span>Open terminal</span>
              </button>
            </div>
          </div>
        `).join("")}

        <div class="item-card" style="margin-top:12px">
          <div class="item-card-row">
            <span class="item-card-title">Pair a new server</span>
            <button type="button" class="inline-review-btn" data-action="toast" data-msg="Pair via QR or bootstrap token from a trusted Mac.">Pair</button>
          </div>
          <span class="item-card-meta">Enroll this phone from an already trusted Outpost Mac under Connection → Trusted devices, or enter a first-device bootstrap token.</span>
        </div>

        <p class="empty-note">Up to four shells stay open while you move between chats and Machines. Use tmux for work that must survive mobile network switches.</p>
      </div>
    `;
  }

  function renderMachineDetailScreen(platform, state) {
    const srv = getServer(state.machineId);
    const tabs = [
      ["general", "General"],
      ["connection", "Connection"],
      ["models", "Models"],
      ["pi", "Pi & updates"],
      ["devices", "Devices"],
      ["recovery", "Recovery"]
    ];

    let tabBody = "";

    if (state.machineTab === "general") {
      tabBody = `
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Server label</strong>
              <span>${esc(srv.name)} · Stable installation identity</span>
            </div>
            <span class="status-badge positive">Connected</span>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Host administration</strong>
              <span>${srv.fullControlRoot ? "Loopback root executor enabled (127.0.0.1:4519)" : "Restricted workspace mode"}</span>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Endpoint route</strong>
              <span>${esc(srv.endpoint)}</span>
            </div>
          </div>
        </div>
      `;
    } else if (state.machineTab === "connection") {
      tabBody = `
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Verified environment route</strong>
              <span>Signed device transport (/v2) active over private tunnel.</span>
            </div>
            <span class="status-badge positive">Verified</span>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>SSH host key pin</strong>
              <span>SHA256:8xK9…mP4q · Checked separately</span>
            </div>
          </div>
        </div>
      `;
    } else if (state.machineTab === "models") {
      tabBody = `
        <div class="settings-group">
          ${MODELS.map((m) => `
            <div class="setting-row">
              <div class="setting-row-text">
                <strong>${esc(m.name)}</strong>
                <span>${esc(m.provider)} · ${esc(m.note)}</span>
              </div>
              <span class="status-badge neutral">Ready</span>
            </div>
          `).join("")}
        </div>
      `;
    } else if (state.machineTab === "pi") {
      tabBody = `
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Runtime release</strong>
              <span>${esc(srv.piVersion)}</span>
            </div>
            <span class="status-badge positive">Up to date</span>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Bundled extensions</strong>
              <span>${esc(srv.extensions)}</span>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Automatic server updates</strong>
              <span>Idle-drained signed updates with retained rollback release.</span>
            </div>
            <input type="checkbox" class="toggle-switch" data-action="toggle-server-autoupdate" data-server-id="${srv.id}" ${srv.autoUpdates ? "checked" : ""} aria-label="Automatic server updates">
          </div>
        </div>
      `;
    } else if (state.machineTab === "devices") {
      tabBody = `
        <div class="settings-group">
          ${srv.devices.map((d) => `
            <div class="setting-row">
              <div class="setting-row-text">
                <strong>${esc(d.name)}</strong>
                <span>${esc(d.id)} · Last active ${esc(d.active)}</span>
              </div>
              <span class="status-badge positive">Trusted</span>
            </div>
          `).join("")}
        </div>
        <p class="empty-note">Enrolling or revoking devices requires revision-bound confirmation against the server ledger.</p>
      `;
    } else {
      tabBody = `
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Recovery Hold</strong>
              <span>${srv.recoveryHold ? "Dispatch paused until acknowledged." : "No active recovery hold. Dispatch is running normally."}</span>
            </div>
            <span class="status-badge ${srv.recoveryHold ? "warning" : "positive"}">${srv.recoveryHold ? "Held" : "Clear"}</span>
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Toggle simulated hold</strong>
              <span>Preview revision-bound acknowledgment flow on mobile.</span>
            </div>
            <input type="checkbox" class="toggle-switch" data-action="toggle-recovery-hold" data-server-id="${srv.id}" ${srv.recoveryHold ? "checked" : ""} aria-label="Simulate recovery hold">
          </div>
        </div>
      `;
    }

    return `
      <div class="mobile-scroll">
        <div class="subtab-strip" role="tablist" aria-label="Server sections">
          ${tabs.map(([id, label]) => `
            <button type="button" role="tab" class="subtab-btn" data-action="set-machine-tab" data-value="${id}" aria-selected="${state.machineTab === id}">${label}</button>
          `).join("")}
        </div>
        ${tabBody}
      </div>
    `;
  }

  function renderLibraryScreen() {
    return `
      <div class="mobile-scroll has-floating-dock">
        <h1 class="page-display-title">Library</h1>
        <p class="page-lead">Files, screenshots and verified results from all your servers.</p>
        ${store.servers.map((srv) => {
          const items = store.artifacts.filter((a) => a.serverId === srv.id);
          return `
            <div class="section-header">
              <h3>${esc(srv.name)}</h3>
              <span class="section-count">Connected</span>
            </div>
            ${items.map((art) => `
              <div class="item-card">
                <div class="item-card-row">
                  <div style="display:flex;align-items:center;gap:8px;min-width:0">
                    <span style="color:var(--muted);display:inline-flex">${ICONS.file}</span>
                    <span class="item-card-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(art.name)}</span>
                  </div>
                  <button type="button" class="inline-review-btn" data-action="open-artifact" data-artifact-id="${esc(art.id)}">View</button>
                </div>
                <span class="item-card-meta">${esc(art.kind)} · ${esc(art.chatTitle)}</span>
              </div>
            `).join("")}
          `;
        }).join("")}
      </div>
    `;
  }

  function renderAutomationsScreen() {
    return `
      <div class="mobile-scroll has-floating-dock">
        <h1 class="page-display-title">Automations</h1>
        <div class="primary-action-bar">
          <p class="page-lead" style="margin:0">Scheduled tasks kept on the server that runs them.</p>
          <button type="button" class="pill-cta" data-action="open-new-schedule">${ICONS.plusSm}<span>Schedule</span></button>
        </div>
        ${store.servers.map((srv) => {
          const items = store.automations.filter((a) => a.serverId === srv.id);
          return `
            <div class="section-header">
              <h3>${esc(srv.name)}</h3>
              <span class="section-count">${items.length} schedule${items.length === 1 ? "" : "s"}</span>
            </div>
            ${items.length ? items.map((auto) => `
              <div class="item-card">
                <div class="item-card-row">
                  <span class="item-card-title">${esc(auto.title)}</span>
                  <span class="status-badge ${auto.paused ? "neutral" : "positive"}">${auto.paused ? "Paused" : "Active"}</span>
                </div>
                <span class="item-card-meta">${esc(auto.timing)} · ${auto.mode === "auto" ? "Auto" : "Full control"} · ${esc(auto.nextRun)}</span>
                <div style="display:flex;gap:8px;margin-top:2px">
                  <button type="button" class="inline-review-btn" data-action="toggle-automation" data-auto-id="${esc(auto.id)}">${auto.paused ? "Resume" : "Pause"}</button>
                </div>
              </div>
            `).join("") : `<p class="empty-note">No schedules on ${esc(srv.name)}.</p>`}
          `;
        }).join("")}
        <p class="empty-note">Fixed intervals use elapsed time, not a calendar: daylight-saving changes can shift the local hour.</p>
      </div>
    `;
  }

  function renderMemoryScreen(platform, state) {
    const isIos = platform === "ios";
    const notes = state.memoryScope === "shared"
      ? store.memories.filter((m) => m.scope === "shared")
      : store.memories.filter((m) => m.scope === state.memoryServerId);

    return `
      <div class="mobile-scroll">
        <h1 class="page-display-title">Memory</h1>
        <div class="primary-action-bar">
          <p class="page-lead" style="margin:0">Keep notes for every server or just one.</p>
          <button type="button" class="pill-cta" data-action="open-new-note">${ICONS.plusSm}<span>Note</span></button>
        </div>

        <div class="filter-row" role="group" aria-label="Memory scope">
          <button type="button" class="filter-chip" data-action="set-memory-scope" data-value="shared" aria-pressed="${state.memoryScope === "shared"}">
            ${!isIos && state.memoryScope === "shared" ? ICONS.check : ""}
            <span>All servers</span>
          </button>
          ${store.servers.map((s) => `
            <button type="button" class="filter-chip" data-action="set-memory-scope" data-value="${s.id}" aria-pressed="${state.memoryScope === "one" && state.memoryServerId === s.id}">
              ${!isIos && state.memoryScope === "one" && state.memoryServerId === s.id ? ICONS.check : ""}
              <span>${esc(s.name)}</span>
            </button>
          `).join("")}
        </div>

        ${notes.map((n) => `
          <div class="item-card">
            <span class="item-card-body">${esc(n.text)}</span>
            <span class="item-card-meta">${esc(n.age)} · ${esc(n.synced)}</span>
            <button type="button" class="text-action-btn" data-action="forget-note" data-note-id="${esc(n.id)}">Forget note…</button>
          </div>
        `).join("")}

        ${!notes.length ? `<p class="empty-note">No saved notes in this scope.</p>` : ""}
      </div>
    `;
  }

  function renderSettingsScreen(platform) {
    const isIos = platform === "ios";
    const themeState = getStoredTheme();
    const bioLabel = isIos ? "Require Face ID for approvals" : "Require biometrics for approvals";
    const pushLabel = isIos ? "APNs approval alerts" : "FCM approval alerts";

    return `
      <div class="mobile-scroll">
        <h1 class="page-display-title">Settings</h1>
        <p class="page-lead">Preferences for this ${isIos ? "iPhone" : "Android phone"}, independent of your servers.</p>

        <div class="section-header"><h3>Appearance</h3></div>
        <div class="settings-group">
          <div class="setting-row" style="flex-direction:column;align-items:stretch;gap:8px">
            <div style="font-size:13.5px;font-weight:600">Theme</div>
            <div class="platform-segmented" style="margin-bottom:0" role="group" aria-label="App theme">
              <button type="button" data-action="set-theme" data-value="system" aria-pressed="${themeState === "system"}">
                ${!isIos && themeState === "system" ? ICONS.check : ""}<span>Auto</span>
              </button>
              <button type="button" data-action="set-theme" data-value="light" aria-pressed="${themeState === "light"}">
                ${!isIos && themeState === "light" ? ICONS.check : ""}<span>Light</span>
              </button>
              <button type="button" data-action="set-theme" data-value="dark" aria-pressed="${themeState === "dark"}">
                ${!isIos && themeState === "dark" ? ICONS.check : ""}<span>Dark</span>
              </button>
            </div>
            <span style="font-size:11.5px;color:var(--muted)">Auto follows system preference (${getResolvedSystemScheme()}).</span>
          </div>
        </div>

        <div class="section-header"><h3>Security &amp; Alerts</h3></div>
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>${bioLabel}</strong>
              <span>Verify identity before signing exact-action approvals.</span>
            </div>
            <input type="checkbox" class="toggle-switch" data-action="toggle-pref" data-pref="biometricLock" ${store.prefs.biometricLock ? "checked" : ""} aria-label="${bioLabel}">
          </div>
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>${pushLabel}</strong>
              <span>Wake phone when an Auto-mode task pauses for review.</span>
            </div>
            <input type="checkbox" class="toggle-switch" data-action="toggle-pref" data-pref="approvalPush" ${store.prefs.approvalPush ? "checked" : ""} aria-label="${pushLabel}">
          </div>
        </div>

        <div class="section-header"><h3>Conversation</h3></div>
        <div class="settings-group">
          <div class="setting-row">
            <div class="setting-row-text">
              <strong>Expanded tool details</strong>
              <span>Expand command outputs automatically inside chats.</span>
            </div>
            <input type="checkbox" class="toggle-switch" data-action="toggle-detail" ${store.prefs.detail === "extended" ? "checked" : ""} aria-label="Expanded tool details">
          </div>
        </div>

        <div class="section-header"><h3>Servers</h3></div>
        <div class="settings-group">
          <button type="button" class="setting-row" style="width:100%;text-align:left" data-action="go" data-screen="machines">
            <div class="setting-row-text">
              <strong>Manage connected machines</strong>
              <span>2 servers online · Outpost 1, Outpost 2</span>
            </div>
            ${ICONS.chevronRight}
          </button>
        </div>

        <p class="empty-note">Device key stored in ${isIos ? "iOS Secure Enclave Keychain" : "Android StrongBox Keystore"} (sample preview identity).</p>
      </div>
    `;
  }

  function renderPhone(platform) {
    const root = document.getElementById(`app-${platform}`);
    const state = phoneStates[platform];

    const active = document.activeElement;
    const activeSearch = active && active.dataset.searchInput === platform;
    const caret = activeSearch ? active.selectionStart : null;

    let bodyHtml = "";
    if (state.screen === "new-task") bodyHtml = renderNewTaskScreen(platform, state);
    else if (state.screen === "chats") bodyHtml = renderChatsScreen(platform, state);
    else if (state.screen === "chat") bodyHtml = renderChatDetailScreen(platform, state);
    else if (state.screen === "machines") bodyHtml = renderMachinesScreen();
    else if (state.screen === "machine-detail") bodyHtml = renderMachineDetailScreen(platform, state);
    else if (state.screen === "automations") bodyHtml = renderAutomationsScreen();
    else if (state.screen === "library") bodyHtml = renderLibraryScreen();
    else if (state.screen === "memory") bodyHtml = renderMemoryScreen(platform, state);
    else if (state.screen === "settings") bodyHtml = renderSettingsScreen(platform);

    root.innerHTML = `
      ${renderTopBar(platform, state)}
      ${bodyHtml}
      ${renderFloatingDock(platform, state)}
    `;

    if (activeSearch) {
      const nextInput = root.querySelector(`[data-search-input="${platform}"]`);
      if (nextInput) {
        nextInput.focus();
        if (caret !== null) nextInput.setSelectionRange(caret, caret);
      }
    }
  }

  function updateJumpBarHighlight() {
    const st = phoneStates.ios;
    let activeJump = st.screen;
    if (st.screen === "chat") {
      activeJump = st.chatId === "health-check" ? "chat-report" : "chat-approval";
    }
    document.querySelectorAll("#screen-jump-pills [data-jump]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.jump === activeJump));
    });
  }

  function renderAll() {
    renderPhone("ios");
    renderPhone("android");
    updateJumpBarHighlight();
  }

  /* ========================================================================
     Native <dialog> Modals + Top-Layer Exit Fallback (`animate-to-from-top-layer`)
     ======================================================================== */
  let supportsDisplayTransition;
  function canTransitionDisplay() {
    if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
    if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
      return false;
    }
    const probe = document.createElement("div");
    probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
    document.body.appendChild(probe);
    getComputedStyle(probe).display;
    probe.style.display = "none";
    supportsDisplayTransition = getComputedStyle(probe).display === "block";
    probe.remove();
    return supportsDisplayTransition;
  }

  function supportsTopLayerExit() {
    return window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay();
  }

  async function closeTopLayer(dialog, returnValue = "") {
    if (!dialog.open) return;
    if (!supportsTopLayerExit()) {
      dialog.setAttribute("data-closing", "");
      const animations = dialog.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 400))
        ]);
      }
      if (!dialog.hasAttribute("data-closing")) return;
      dialog.removeAttribute("data-closing");
    }
    dialog.close(returnValue);
  }

  function showPlatformDialog(dialog, platform) {
    dialog.dataset.dialogPlatform = platform || "ios";
    dialog.removeAttribute("data-closing");
    dialog.showModal();
  }

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e, dialog) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e, dialog);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e, dialog)) closeTopLayer(dialog, "cancel");
      });
    });
  }

  document.querySelectorAll("dialog").forEach((dialog) => {
    dialog.addEventListener("click", (e) => {
      if (e.target.closest("[data-close-dialog]")) closeTopLayer(dialog, "cancel");
    });
    dialog.addEventListener("cancel", (e) => {
      if (!supportsTopLayerExit() && e.cancelable) {
        e.preventDefault();
        closeTopLayer(dialog, "cancel");
      }
    });
  });

  // 1. Exact-Action Review Dialog
  let activeReview = null;
  const reviewDialog = document.getElementById("dialog-action-review");

  function openActionReview(platform, chatId, actionId) {
    const chat = getChat(chatId);
    const action = chat.actions.find((a) => a.id === actionId);
    if (!action) return;
    activeReview = { chatId, actionId };

    const body = document.getElementById("review-dialog-body");
    const footer = document.getElementById("review-dialog-footer");

    body.innerHTML = `
      <p class="review-warning-copy">Approve only the displayed arguments. Completed changes cannot be undone here.</p>
      <div class="review-box">
        <div class="review-box-head">
          <span><strong>${esc(action.tool)}</strong> · ${esc(action.timestamp)}</span>
          <span class="action-state-label ${action.state}">${esc(action.state)}</span>
        </div>
        <div style="font-size:12.5px;font-weight:600">${esc(action.target)}</div>
        <pre>${esc(JSON.stringify(action.args, null, 2))}</pre>
      </div>
      ${store.prefs.biometricLock ? `
        <div class="biometric-hint">
          ${ICONS.lock}
          <span>${platform === "ios" ? "Face ID" : "Biometric"} confirmation required before signing approval token.</span>
        </div>
      ` : ""}
    `;

    footer.innerHTML = `
      <button type="submit" value="cancel" class="btn-secondary" autofocus>Close</button>
      ${action.state === "pending" ? `
        <button type="submit" value="deny" class="btn-danger">Deny</button>
        <button type="submit" value="approve" class="btn-primary">Approve</button>
      ` : action.state === "authorized" ? `
        <button type="submit" value="dispatch" class="btn-primary">Run action</button>
      ` : ""}
    `;

    showPlatformDialog(reviewDialog, platform);
  }

  reviewDialog.addEventListener("close", () => {
    const decision = reviewDialog.returnValue;
    reviewDialog.returnValue = "";
    if (!activeReview || !decision || decision === "cancel") return;

    const chat = getChat(activeReview.chatId);
    const action = chat.actions.find((a) => a.id === activeReview.actionId);
    if (!action) return;

    if (decision === "approve") {
      action.state = "authorized";
      showToast(`Approved ${action.target} · Ready to run`);
    } else if (decision === "deny") {
      action.state = "denied";
      showToast(`Denied ${action.target}`);
    } else if (decision === "dispatch") {
      action.state = "succeeded";
      showToast(`Executed ${action.target}`);
    }

    const hasPending = chat.actions.some((a) => a.state === "pending");
    const hasAuth = chat.actions.some((a) => a.state === "authorized");
    chat.state = hasPending ? "waiting_for_approval" : hasAuth ? "paused" : "completed";
    activeReview = null;
    renderAll();
  });

  // 2. Control Mode Dialog
  const modeDialog = document.getElementById("dialog-control-mode");
  function openControlModePicker(platform, target, chatId) {
    const currentMode = target === "chat" ? getChat(chatId).mode : phoneStates[platform].draftMode;
    const body = document.getElementById("mode-dialog-body");
    const modes = [
      {
        key: "full_control",
        label: "Full control",
        icon: ICONS.shield,
        tone: "var(--warning)",
        desc: "Actions run without individual approval on this server."
      },
      {
        key: "auto",
        label: "Auto",
        icon: ICONS.shieldCheck,
        tone: "var(--positive)",
        desc: "Pauses for exact-action approval on financial, destructive, security-sensitive, or unclassified actions."
      }
    ];

    body.innerHTML = modes.map((m) => `
      <button type="button" class="picker-option" data-pick-mode="${m.key}" aria-selected="${currentMode === m.key}">
        <span style="color:${m.tone};margin-top:2px">${m.icon}</span>
        <span class="picker-option-text">
          <strong>${m.label}</strong>
          <span>${m.desc}</span>
        </span>
        ${currentMode === m.key ? ICONS.check : ""}
      </button>
    `).join("");

    body.onclick = (e) => {
      const btn = e.target.closest("[data-pick-mode]");
      if (!btn) return;
      const val = btn.dataset.pickMode;
      if (target === "chat") {
        getChat(chatId).mode = val;
        renderAll();
      } else {
        updateState(platform, { draftMode: val });
      }
      closeTopLayer(modeDialog);
      showToast(`Control mode set to ${val === "auto" ? "Auto" : "Full control"}`);
    };

    showPlatformDialog(modeDialog, platform);
  }

  // 3. Model Picker Dialog
  const modelDialog = document.getElementById("dialog-model-picker");
  function openModelPicker(platform, target, chatId) {
    const currentModel = target === "chat" ? getChat(chatId).model : phoneStates[platform].draftModel;
    const body = document.getElementById("model-dialog-body");
    body.innerHTML = MODELS.map((m) => `
      <button type="button" class="picker-option" data-pick-model="${esc(m.id)}" aria-selected="${currentModel === m.id}">
        <span class="picker-option-text">
          <strong>${esc(m.name)}</strong>
          <span>${esc(m.provider)} · ${esc(m.note)}</span>
        </span>
        ${currentModel === m.id ? ICONS.check : ""}
      </button>
    `).join("");

    body.onclick = (e) => {
      const btn = e.target.closest("[data-pick-model]");
      if (!btn) return;
      const val = btn.dataset.pickModel;
      if (target === "chat") {
        getChat(chatId).model = val;
        renderAll();
      } else {
        updateState(platform, { draftModel: val });
      }
      closeTopLayer(modelDialog);
      showToast(`Model selected: ${val}`);
    };

    showPlatformDialog(modelDialog, platform);
  }

  // 4. New Schedule Dialog
  const scheduleDialog = document.getElementById("dialog-new-schedule");
  document.getElementById("new-schedule-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    store.automations.unshift({
      id: `auto-${Date.now()}`,
      serverId: String(fd.get("serverId")),
      title: String(fd.get("title")).trim(),
      instructions: String(fd.get("instructions")).trim(),
      timing: String(fd.get("timing")),
      mode: String(fd.get("mode")),
      paused: false,
      nextRun: "Scheduled · rev 1"
    });
    e.currentTarget.reset();
    closeTopLayer(scheduleDialog, "saved");
    renderAll();
    showToast("Schedule saved (sample preview)");
  });

  // 5. New Note Dialog
  const noteDialog = document.getElementById("dialog-new-note");
  document.getElementById("new-note-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const scope = String(fd.get("scope"));
    const srv = getServer(scope);
    store.memories.unshift({
      id: `note-${Date.now()}`,
      scope,
      age: "Just now",
      text: String(fd.get("text")).trim(),
      synced: scope === "shared" ? "Saved on 2 of 2 servers: Outpost 1, Outpost 2" : `${srv.name} · Server note`
    });
    e.currentTarget.reset();
    closeTopLayer(noteDialog, "saved");
    renderAll();
    showToast("Memory note saved");
  });

  // 6. Interactive Mobile Terminal Dialog
  const terminalDialog = document.getElementById("dialog-terminal");
  const terminalOutput = document.getElementById("terminal-output");
  const terminalInput = document.getElementById("terminal-input");
  let terminalServerName = "Outpost 1";

  function appendTerminalLine(html) {
    const div = document.createElement("div");
    div.innerHTML = html;
    terminalOutput.appendChild(div);
    terminalOutput.scrollTop = terminalOutput.scrollHeight;
  }

  function runTerminalCmd(raw) {
    const cmd = raw.trim();
    if (!cmd) return;
    if (cmd === "clear") {
      terminalOutput.innerHTML = "";
      return;
    }
    appendTerminalLine(`<span class="term-line-cmd">${esc(terminalServerName.toLowerCase().replace(/\s+/g, "-"))}:~$</span> ${esc(cmd)}`);

    let reply = "";
    if (cmd === "help") {
      reply = "Available sample commands: systemctl status outpost, df -h /, tmux ls, ls -la docs/, uptime, clear";
    } else if (cmd.includes("systemctl")) {
      reply = "● outpost-coordinator.service - Outpost Agent Coordinator\n   Active: active (running) since Thu 2026-11-19 04:12:08 UTC\n   Memory: 148.4M   Tasks: 14\n   Pi runtime: 1.5.2 (sequence 8, verified)";
    } else if (cmd.startsWith("df")) {
      reply = "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p2  200G   84G  116G  42% /";
    } else if (cmd.startsWith("tmux")) {
      reply = "ops-deploy: 2 windows (created 4h ago)\nlogs-tail:  1 windows (created 1d ago)";
    } else if (cmd.startsWith("ls")) {
      reply = "drwxr-xr-x  deployment.md  verification.md  rollback-plan.md";
    } else if (cmd === "uptime") {
      reply = "22:32:09 up 18 days,  6:59,  1 user,  load average: 0.18, 0.22, 0.19";
    } else {
      reply = `(sample shell) executed: ${cmd}\nNo real server command was run in this offline HTML mock.`;
    }
    appendTerminalLine(`<span class="term-line-dim">${esc(reply)}</span>`);
  }

  function openTerminal(platform, serverId) {
    const srv = getServer(serverId);
    terminalServerName = srv.name;
    document.getElementById("terminal-dialog-title").textContent = `${srv.name} · Terminal`;
    terminalOutput.innerHTML = "";
    appendTerminalLine(`<span class="term-line-dim">Connected to ${esc(srv.name)} over pinned SSH (sample preview).</span>`);
    appendTerminalLine(`<span class="term-line-dim">Type 'help' or tap a quick key below.</span>\n`);
    showPlatformDialog(terminalDialog, platform);
    terminalInput.focus();
  }

  document.getElementById("terminal-form").addEventListener("submit", (e) => {
    e.preventDefault();
    runTerminalCmd(terminalInput.value);
    terminalInput.value = "";
  });

  document.querySelector(".terminal-quick-keys").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-term-cmd]");
    if (!btn) return;
    runTerminalCmd(btn.dataset.termCmd);
  });

  // 7. Artifact Viewer Dialog
  const artifactDialog = document.getElementById("dialog-artifact");
  function openArtifact(platform, artifactId) {
    const art = store.artifacts.find((a) => a.id === artifactId);
    if (!art) return;
    document.getElementById("artifact-dialog-title").textContent = art.name;
    document.getElementById("artifact-dialog-body").innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--muted)">
        <span>${esc(art.kind)} · ${esc(getServer(art.serverId).name)}</span>
        <span class="status-badge positive">Verified SHA</span>
      </div>
      <div class="review-box">
        <pre>${esc(art.content)}</pre>
      </div>
      <span class="dialog-note">Digest: ${esc(art.sha)}</span>
    `;
    document.getElementById("artifact-dialog-footer").innerHTML = `
      <button type="button" class="btn-secondary" data-close-dialog autofocus>Close</button>
      <button type="button" class="btn-secondary" id="artifact-open-chat-btn">Open chat</button>
      <button type="button" class="btn-primary" id="artifact-download-btn">Download</button>
    `;
    document.getElementById("artifact-open-chat-btn").onclick = () => {
      closeTopLayer(artifactDialog);
      updateState(platform, { screen: "chat", chatId: art.chatId });
    };
    document.getElementById("artifact-download-btn").onclick = () => {
      const blob = new Blob([art.content], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = art.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`Downloaded ${art.name}`);
    };
    showPlatformDialog(artifactDialog, platform);
  }

  // 8. Task Workspace Sheet (Files & Changes + Browser, matching desktop WorkspacePanel)
  const evidenceDialog = document.getElementById("dialog-evidence");
  let browserTakenOver = false;

  function openEvidenceDialog(platform, chatId) {
    const chat = getChat(chatId);
    const srv = getServer(chat.serverId);
    const hasBrowser = chat.id === "browser-research";
    document.getElementById("evidence-dialog-title").textContent = `Workspace · ${srv.name}`;
    const body = document.getElementById("evidence-dialog-body");

    const chatFiles = [
      ...chat.actions.map((a) => ({
        path: a.target,
        mark: "M",
        content: a.args?.text || JSON.stringify(a.args, null, 2)
      })),
      ...store.artifacts.filter((a) => a.chatId === chat.id).map((a) => ({
        path: a.name,
        mark: "A",
        content: a.content
      }))
    ];
    if (!chatFiles.length) {
      chatFiles.push({
        path: "notes/session-summary.md",
        mark: "A",
        content: `# ${chat.title}\n\nNo file modifications recorded yet for this task.`
      });
    }

    let activeTab = hasBrowser ? "browser" : "files";
    let selectedPath = chatFiles[0].path;

    function renderWorkspaceSheet() {
      const selectedFile = chatFiles.find((f) => f.path === selectedPath) || chatFiles[0];
      body.innerHTML = `
        <div class="ws-tabs" role="tablist" aria-label="Task workspace views">
          <button type="button" role="tab" data-ws-tab="files" aria-selected="${activeTab === "files"}">Files (${chatFiles.length})</button>
          <button type="button" role="tab" data-ws-tab="browser" aria-selected="${activeTab === "browser"}">Browser</button>
        </div>

        ${activeTab === "files" ? `
          <div class="ws-file-list">
            ${chatFiles.map((f) => `
              <button type="button" class="ws-file-btn" data-ws-file="${esc(f.path)}" ${f.path === selectedFile.path ? 'aria-current="true"' : ""}>
                <span style="display:inline-flex;align-items:center;gap:7px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                  ${ICONS.file}<span>${esc(f.path)}</span>
                </span>
                <span class="ws-file-mark">${f.mark}</span>
              </button>
            `).join("")}
          </div>
          <div class="review-box">
            <div class="review-box-head">
              <strong>${esc(selectedFile.path)}</strong>
              <span style="color:var(--subtle)">Preview</span>
            </div>
            <pre>${esc(selectedFile.content)}</pre>
          </div>
        ` : `
          <div class="browser-frame-mock">
            <div class="browser-url-bar">
              <span>https://docs.outpost.internal/runbook</span>
              <span class="status-badge ${browserTakenOver ? "warning" : "neutral"}">${browserTakenOver ? "Human control" : "Screenshot"}</span>
            </div>
            <div class="browser-canvas">
              <strong style="color:var(--text)">${browserTakenOver ? "Manual touch control active" : "Camoufox read-only preview"}</strong>
              <span>Returning control never automatically resumes Pi until you send a follow-up.</span>
              <div style="margin-top:6px">
                <button type="button" class="${browserTakenOver ? "btn-secondary" : "btn-primary"} btn-sm" id="toggle-browser-control">
                  ${browserTakenOver ? "Return control" : "Take control"}
                </button>
              </div>
            </div>
          </div>
        `}
      `;

      body.querySelectorAll("[data-ws-tab]").forEach((btn) => {
        btn.onclick = () => {
          activeTab = btn.dataset.wsTab;
          renderWorkspaceSheet();
        };
      });
      body.querySelectorAll("[data-ws-file]").forEach((btn) => {
        btn.onclick = () => {
          selectedPath = btn.dataset.wsFile;
          renderWorkspaceSheet();
        };
      });
      const toggleBtn = body.querySelector("#toggle-browser-control");
      if (toggleBtn) {
        toggleBtn.onclick = () => {
          browserTakenOver = !browserTakenOver;
          renderWorkspaceSheet();
          showToast(browserTakenOver ? "Took browser control" : "Returned control (Pi stays paused)");
        };
      }
    }

    renderWorkspaceSheet();
    showPlatformDialog(evidenceDialog, platform);
  }

  /* ========================================================================
     Phone Event Delegation
     ======================================================================== */
  function attachPhoneEvents(platform) {
    const phoneEl = document.getElementById(`phone-${platform}`);

    phoneEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const st = phoneStates[platform];

      if (action === "go") {
        updateState(platform, { screen: btn.dataset.screen });
      } else if (action === "open-chat") {
        updateState(platform, { screen: "chat", chatId: btn.dataset.chatId });
      } else if (action === "open-machine") {
        updateState(platform, { screen: "machine-detail", machineId: btn.dataset.serverId, machineTab: "general" });
      } else if (action === "set-machine-tab") {
        updateState(platform, { machineTab: btn.dataset.value });
      } else if (action === "toggle-attention") {
        updateState(platform, { attentionOnly: !st.attentionOnly });
      } else if (action === "set-server-filter") {
        updateState(platform, { serverFilter: btn.dataset.value });
      } else if (action === "set-profile") {
        updateState(platform, { draftProfile: btn.dataset.value });
      } else if (action === "cycle-draft-server") {
        const next = st.draftServerId === "outpost-1" ? "outpost-2" : "outpost-1";
        updateState(platform, { draftServerId: next });
      } else if (action === "fill-prompt") {
        updateState(platform, { draftText: btn.dataset.value });
      } else if (action === "start-task") {
        const text = st.draftText.trim();
        if (!text) {
          showToast("Enter task instructions first");
          return;
        }
        const id = `task-${Date.now()}`;
        const srv = getServer(st.draftServerId);
        store.chats.unshift({
          id,
          title: text.length > 42 ? `${text.slice(0, 42)}…` : text,
          serverId: srv.id,
          updatedLabel: "Just now",
          mode: st.draftMode,
          model: st.draftModel,
          state: "completed",
          messages: [
            { author: "owner", time: "Just now", text },
            {
              author: "assistant",
              time: "Just now",
              paragraphs: [
                `Queued on ${srv.name} in ${st.draftMode === "auto" ? "Auto" : "Full control"} mode using ${st.draftModel}.`,
                "This is an interactive sample preview—no live server command was dispatched."
              ]
            }
          ],
          actions: []
        });
        updateState(platform, { screen: "chat", chatId: id, draftText: "" });
        showToast(`Started sample task on ${srv.name}`);
      } else if (action === "send-reply") {
        const text = st.replyText.trim();
        if (!text) {
          showToast("Type a follow-up message first");
          return;
        }
        const chat = getChat(btn.dataset.chatId);
        chat.messages.push(
          { author: "owner", time: "Just now", text },
          {
            author: "assistant",
            time: "Just now",
            paragraphs: ["Acknowledged in sample preview. Pending exact-action approvals remain unchanged until reviewed."]
          }
        );
        chat.updatedLabel = "Just now";
        updateState(platform, { replyText: "" });
      } else if (action === "open-review") {
        openActionReview(platform, btn.dataset.chatId, btn.dataset.actionId);
      } else if (action === "dispatch-action") {
        const chat = getChat(btn.dataset.chatId);
        const act = chat.actions.find((a) => a.id === btn.dataset.actionId);
        if (act) {
          act.state = "succeeded";
          const hasPending = chat.actions.some((a) => a.state === "pending");
          const hasAuth = chat.actions.some((a) => a.state === "authorized");
          chat.state = hasPending ? "waiting_for_approval" : hasAuth ? "paused" : "completed";
          renderAll();
          showToast(`Dispatched ${act.target}`);
        }
      } else if (action === "open-mode-picker") {
        openControlModePicker(platform, btn.dataset.target, btn.dataset.chatId);
      } else if (action === "open-model-picker") {
        openModelPicker(platform, btn.dataset.target, btn.dataset.chatId);
      } else if (action === "open-terminal") {
        openTerminal(platform, btn.dataset.serverId);
      } else if (action === "open-artifact") {
        openArtifact(platform, btn.dataset.artifactId);
      } else if (action === "open-evidence") {
        openEvidenceDialog(platform, btn.dataset.chatId);
      } else if (action === "open-new-schedule") {
        showPlatformDialog(scheduleDialog, platform);
      } else if (action === "toggle-automation") {
        const auto = store.automations.find((a) => a.id === btn.dataset.autoId);
        if (auto) {
          auto.paused = !auto.paused;
          renderAll();
          showToast(auto.paused ? `Paused "${auto.title}"` : `Resumed "${auto.title}"`);
        }
      } else if (action === "open-new-note") {
        showPlatformDialog(noteDialog, platform);
      } else if (action === "set-memory-scope") {
        if (btn.dataset.value === "shared") {
          updateState(platform, { memoryScope: "shared" });
        } else {
          updateState(platform, { memoryScope: "one", memoryServerId: btn.dataset.value });
        }
      } else if (action === "forget-note") {
        const idx = store.memories.findIndex((m) => m.id === btn.dataset.noteId);
        if (idx >= 0) {
          store.memories.splice(idx, 1);
          renderAll();
          showToast("Note forgotten (sample preview)");
        }
      } else if (action === "set-theme") {
        setThemePreference(btn.dataset.value);
      } else if (action === "toast") {
        showToast(btn.dataset.msg);
      }
    });

    phoneEl.addEventListener("change", (e) => {
      const el = e.target;
      const action = el.dataset.action;
      if (!action) return;
      if (action === "toggle-pref") {
        store.prefs[el.dataset.pref] = el.checked;
        renderAll();
      } else if (action === "toggle-detail") {
        store.prefs.detail = el.checked ? "extended" : "compact";
        renderAll();
      } else if (action === "toggle-server-autoupdate") {
        const srv = getServer(el.dataset.serverId);
        srv.autoUpdates = el.checked;
        renderAll();
        showToast(`${srv.name} automatic updates ${srv.autoUpdates ? "enabled" : "disabled"}`);
      } else if (action === "toggle-recovery-hold") {
        const srv = getServer(el.dataset.serverId);
        srv.recoveryHold = el.checked;
        renderAll();
        showToast(`${srv.name} recovery hold ${srv.recoveryHold ? "active" : "cleared"}`);
      }
    });

    phoneEl.addEventListener("input", (e) => {
      const el = e.target;
      if (el.dataset.searchInput) {
        updateState(platform, { searchQuery: el.value });
      } else if (el.dataset.draftInput) {
        phoneStates[platform].draftText = el.value;
        if (synced) phoneStates[platform === "ios" ? "android" : "ios"].draftText = el.value;
      } else if (el.dataset.replyInput) {
        phoneStates[platform].replyText = el.value;
        if (synced) phoneStates[platform === "ios" ? "android" : "ios"].replyText = el.value;
      }
    });
  }

  /* ========================================================================
     Theme Controller (`dark-mode-toggle` guide)
     ======================================================================== */
  const colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

  function getResolvedSystemScheme() {
    return darkMedia.matches ? "Dark" : "Light";
  }

  function getStoredTheme() {
    try {
      const saved = localStorage.getItem("color-scheme");
      return saved === "light" || saved === "dark" ? saved : "system";
    } catch {
      return "system";
    }
  }

  function applyThemeFromStorage() {
    const pref = getStoredTheme();
    colorSchemeMeta.content = pref === "system" ? "light dark" : pref;

    const sysBtn = document.getElementById("theme-btn-system");
    if (sysBtn) sysBtn.textContent = `Auto (${getResolvedSystemScheme()})`;

    document.querySelectorAll("[data-theme-btn]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.themeBtn === pref));
    });
    renderAll();
  }

  function setThemePreference(pref) {
    try {
      if (pref === "light" || pref === "dark") {
        localStorage.setItem("color-scheme", pref);
      } else {
        localStorage.removeItem("color-scheme");
      }
    } catch {}
    colorSchemeMeta.content = pref === "system" ? "light dark" : pref;
    applyThemeFromStorage();
  }

  window.addEventListener("storage", (e) => {
    if (e.key === "color-scheme") applyThemeFromStorage();
  });

  darkMedia.addEventListener("change", () => {
    const sysBtn = document.getElementById("theme-btn-system");
    if (sysBtn) sysBtn.textContent = `Auto (${getResolvedSystemScheme()})`;
    renderAll();
  });

  /* ========================================================================
     Studio Bar Controls
     ======================================================================== */
  const studioShell = document.querySelector(".studio-shell");

  document.querySelectorAll("[data-view-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const view = btn.dataset.viewBtn;
      studioShell.dataset.view = view;
      document.querySelectorAll("[data-view-btn]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
    });
  });

  document.querySelectorAll("[data-theme-btn]").forEach((btn) => {
    btn.addEventListener("click", () => setThemePreference(btn.dataset.themeBtn));
  });

  const syncBtn = document.getElementById("sync-toggle");
  syncBtn.addEventListener("click", () => {
    synced = !synced;
    syncBtn.setAttribute("aria-pressed", String(synced));
    syncBtn.querySelector("span").textContent = synced ? "Synced" : "Independent";
    if (synced) {
      Object.assign(phoneStates.android, structuredClone(phoneStates.ios));
      renderAll();
    }
  });

  document.getElementById("screen-jump-pills").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-jump]");
    if (!btn) return;
    const target = btn.dataset.jump;
    let patch = {};
    if (target === "new-task") patch = { screen: "new-task" };
    else if (target === "chats") patch = { screen: "chats", attentionOnly: false, serverFilter: "all" };
    else if (target === "chat-approval") patch = { screen: "chat", chatId: "deployment-review" };
    else if (target === "chat-report") patch = { screen: "chat", chatId: "health-check" };
    else if (target === "machines") patch = { screen: "machines" };
    else if (target === "machine-detail") patch = { screen: "machine-detail", machineId: "outpost-1", machineTab: "pi" };
    else if (target === "library") patch = { screen: "library" };
    else if (target === "automations") patch = { screen: "automations" };
    else if (target === "memory") patch = { screen: "memory" };
    else if (target === "settings") patch = { screen: "settings" };

    for (const p of ["ios", "android"]) {
      if (PRIMARY_TABS.has(phoneStates[p].screen) && !PRIMARY_TABS.has(patch.screen)) {
        phoneStates[p].prevTab = phoneStates[p].screen;
      }
      Object.assign(phoneStates[p], patch);
    }
    renderAll();
  });

  if (window.matchMedia("(max-width: 520px)").matches) {
    const isAndroidUA = /Android/i.test(navigator.userAgent);
    const defaultView = isAndroidUA ? "android" : "ios";
    studioShell.dataset.view = defaultView;
    document.querySelectorAll("[data-view-btn]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.viewBtn === defaultView));
    });
  }

  /* ========================================================================
     Boot
     ======================================================================== */
  attachPhoneEvents("ios");
  attachPhoneEvents("android");
  applyThemeFromStorage();
})();
