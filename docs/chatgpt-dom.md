# ChatGPT DOM compatibility

Verified against a user-provided rendered HTML snapshot (2026-11-30), without storing the conversation in the repository.

- 9 semantic code block roots: `main [data-code-block="true"]`.
- All 9 contain `[data-code-block-controls]`.
- 7 use `pre code`; 2 use `[data-code-block-source] code` without a pre element.
- The snapshot has one `[data-composer-markdown][contenteditable="true"][role="textbox"]` and no legacy prompt-textarea ID.
- chatgpt-chrome's composer selection uses visible candidates, preferring the focused instance and otherwise the last visible candidate. Mentor follows this approach without requiring Playwright at runtime.
- Legacy pre/code and prompt-textarea fallbacks are retained. Mentor's own outputs are excluded.

Manual verification still required: load the extension in Chrome, verify toolbar layout, multiline output insertion into ProseMirror with an existing draft, conversation navigation, and virtualized turns. Snapshot verification does not prove actual editing behavior.
