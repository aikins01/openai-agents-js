---
'@openai/agents-core': patch
---

feat(sandbox): When tracing is on, shell tool spans record `exit_code` and `process.exit.code` when the local sandbox sees a command without a TTY exit, on the call that sees the exit, including a later `write_stdin` poll. Commands with a TTY, commands that fail to start, polls of an ended session, and Docker sessions record no exit code. Launches and the text returned to the model are unchanged. (#2183)
