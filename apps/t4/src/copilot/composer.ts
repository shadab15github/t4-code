/** Locate the Send control beside the chat editor, excluding the sidebar and older turns. */
export function composerExpression(url: URL, action: "focus" | "ready" | "send" | "accepted", draft: string): string {
  return `(() => {
    if (location.origin !== ${JSON.stringify(url.origin)} || location.pathname !== ${JSON.stringify(url.pathname)}) return false;
    const action = ${JSON.stringify(action)};
    const visible = node => node.getClientRects().length > 0 && !node.closest('[inert],[hidden],[aria-hidden="true"]') &&
      getComputedStyle(node).visibility === 'visible';
    const choice = [...document.querySelectorAll('textarea,[contenteditable="true"]')].filter(editor => {
      if (!visible(editor) || editor.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"]')) return false;
      if (editor.closest('[data-message-id],[data-message-index],[id^="chatMessageResponse-"],header,nav,[role="dialog"]')) return false;
      return editor.matches('textarea,[role="textbox"],[data-placeholder],[aria-label],[data-testid]') || editor.isContentEditable;
    });
    if (choice.length !== 1) return false;
    const editor = choice[0];
    const normalize = value => value.replace(/[\\r\\n\\t\\s]+/g, ' ').trim();
    let current = normalize(editor.value ?? editor.innerText ?? '');
    // Copilot's Lexical editor appends a hidden caret marker that innerText still includes.
    // Match the marker's own node so that zero-width characters in the draft are preserved.
    const tail = editor.lastElementChild?.lastElementChild;
    const caretMarker = '\\u200B\\u200C';
    if (tail?.matches('span[data-lexical-text="true"][aria-hidden="true"]') &&
        tail.textContent === caretMarker && current.endsWith(caretMarker)) {
      current = current.slice(0, -caretMarker.length).trimEnd();
    }
    if (action === 'focus') {
      if (current) return 'has-draft';
      editor.focus();
      return editor === document.activeElement || editor.contains(document.activeElement);
    }
    if (action === 'accepted') return !current;
    if (current !== normalize(${JSON.stringify(draft)})) return false;
    const form = editor.closest('form');
    const sends = (scope, formButton) => [...scope.querySelectorAll('button,[role="button"],input[type="submit"]')]
      .filter(button => {
        if (!visible(button) || button.closest('[data-message-id],[data-message-index],[id^="chatMessageResponse-"]')) return false;
        const test = (button.getAttribute('data-testid') ?? '') + ' ' + button.id;
        const label = [button.getAttribute('aria-label'), button.title, button.getAttribute('data-tooltip-content'),
          button.textContent?.trim()].filter(Boolean);
        return /send(?:message|prompt|query|button)|(?:chat|composer)[-_]?send|\\bsend(?:[-_](?:message|prompt|query|button))?\\b/i.test(test) ||
          label.some(text => /^(?:send(?: (?:a |this )?(?:message|prompt|query))?|submit(?: (?:message|prompt))?)(?: ?[.!(].*)?$/i.test(text)) ||
          (formButton && button.form === form && button.type === 'submit' && !label.length);
      });
    for (let scope = form ?? editor.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
      const candidates = sends(scope, scope === form);
      if (candidates.length !== 1) {
        if (candidates.length > 1) return false;
        continue;
      }
      const button = candidates[0];
      if (button.matches(':disabled,[aria-disabled="true"],[data-disabled="true"]')) return false;
      if (action === 'send') button.click();
      return true;
    }
    return false;
  })()`;
}
