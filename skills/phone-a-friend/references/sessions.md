## Session continuity

For "keep the session", "use session persistence" or a similar request,
use binary mode and pass `--session <label>` from the first call. Honor a
requested label. Otherwise create a separate `paf-<backend>-<short-slug>-<4-char-random>`
label per reviewer and tell the user which labels were saved. Never share a
label between backends. If PaF is unavailable, explain that persistence requires it.

For "continue the previous session", reuse the matching label from this
conversation or check `phone-a-friend session list --json` for the requested
backend and repository. If multiple sessions fit, ask which one. If none
matches, explain and ask before starting over. Never guess a label on resume:
an unknown label starts a new conversation. Use the raw thread instructions
below when the user supplies a backend thread ID.

For structured Codex follow-ups, keep passing the requested `--schema` with
`--session` or `--backend-session`. PaF probes resume support and fails clearly
when the selected CLI cannot accept it; never silently remove the schema.
Use `doctor --json` to diagnose PATH/version mismatches before retrying.

**Backend-specific behavior:**
- **Antigravity**: native session resume via `--session` or `--backend-session`.
- **pi**: native session resume via `--session`. PaF keeps pi sessions in its own
  directory and refuses to resume one whose file is missing, because pi would
  silently start a new session. `--backend-session` works only for a session PaF
  started; sessions created directly in pi cannot be attached.
- **Codex, Claude, OpenCode**: native session resume. Follow-up prompts
  can send deltas only.
- **Ollama and xAI**: replay full history each call. Sessions work but prompt
  size grows with each turn. Keep follow-ups concise.
- **Grok**: native resume via `--session-id` for a new UUID and `--resume`
  for follow-ups. Both PaF session flags work for relays and reviews.
- **Gemini**: native session resume (same as Codex/Claude/OpenCode).
  PaF generates the session UUID client-side, pins it with `--session-id`
  on the first call, and resumes with `--resume` later. Follow-up prompts
  can send deltas only.

On the FIRST relay under a new session label, PaF prints an informational
stderr line: `[phone-a-friend] Session label "..." not found in store.
Starting a fresh session under this label.` This is expected. The hint
about `--backend-session` in that line is for advanced use (see below)
and not relevant to the typical `/phone-a-friend` flow.

**Omit `--session`** for one-off relays where no follow-up is expected.
This is the common case. Only add `--session` when the user explicitly
asks to save a session or continue a previous relay.

Session continuity is only available in binary mode (`RELAY_MODE = binary`).

### Advanced: `--backend-session` (raw thread ID adoption)

If the user explicitly provides a Codex/Claude/OpenCode backend thread ID
that PaF did not create (e.g., from another tool or a previous CLI run),
attach to it with `--backend-session <id>` instead of `--session <id>`.
Combine with `--session <label>` to also start tracking under a label.

```bash
# Resume a raw backend thread once (no PaF persistence):
phone-a-friend --to codex --repo "$PWD" --backend-session <thread-id> --prompt "<...>" $PAF_NO_DIFF

# Adopt: resume AND start tracking under a PaF label going forward:
phone-a-friend --to codex --repo "$PWD" --session <label> --backend-session <thread-id> --prompt "<...>" $PAF_NO_DIFF
```

This is rarely the right move from inside a Claude Code conversation — the
common case is `--session <label>` with a fresh label. Only use
`--backend-session` when the user supplied a specific backend thread ID.
