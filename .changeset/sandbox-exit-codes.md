---
'@openai/agents-core': patch
---

feat(sandbox): When tracing is on, shell tool spans record `exit_code` and `process.exit.code` when the local sandbox sees a command without a TTY exit, on the one `exec_command` or `write_stdin` span whose call first sees it. A command killed by a signal records 128 plus the signal number. Commands with a TTY, commands that fail to start, polls of an ended session, and Docker sessions record no exit code. Launches, session method arguments, and the text returned to the model are unchanged. (#2183)
