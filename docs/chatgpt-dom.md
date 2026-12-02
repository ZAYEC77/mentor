# ChatGPT DOM compatibility

Verified against a user-provided rendered HTML snapshot (2026-11-30), without storing the conversation in the repository.

- 9 semantic code block roots: `main [data-code-block="true"]`.
- All 9 contain `[data-code-block-controls]`.
- 7 use `pre code`; 2 use `[data-code-block-source] code` without a pre element.
- The snapshot has one `[data-composer-markdown][contenteditable="true"][role="textbox"]` and no legacy prompt-textarea ID.
- chatgpt-chrome's composer selection uses visible candidates, preferring the focused instance and otherwise the last visible candidate. Mentor follows this approach without requiring Playwright at runtime.
- Legacy pre/code and prompt-textarea fallbacks are retained. Mentor's own outputs are excluded.

Manual verification still required: load the extension in Chrome, verify toolbar layout, multiline output insertion into ProseMirror with an existing draft, conversation navigation, and virtualized turns. Snapshot verification does not prove actual editing behavior.

## Composer regression

Only code blocks under a submitted message are eligible. Legacy `[data-message-author-role]` and newer `[data-chatgpt-assistant-response]` / `[data-markdown-text-style="assistant-message"]` containers are supported. The latter two were observed in a user-provided ancestor snapshot on 2026-12-02, where the legacy attribute was absent. Editable ancestors, composer markers, forms and Mentor output are excluded. Verify that typing triple backticks or pasting a fenced code block into a new draft or editing an existing message never inserts Mentor controls. After sending, verify controls appear once in the rendered message and that subsequent mutations do not duplicate them. Reload the page after updating the extension; remove any existing corrupted draft text manually.

## Execution dialog keyboard isolation

The execution script installs a window capture listener at document_start, before ChatGPT's global keyboard handlers. It only intercepts events originating inside the Mentor dialog, leaves native text-editing defaults enabled, and releases interception on close. DOM scanning waits for the body when needed. Verify ordinary typing, selection, paste, Ctrl/Cmd+Enter, Escape, and normal chat input after closing.
