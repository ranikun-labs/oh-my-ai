const opening = /^[ \t]*<(agent-message|task-notification)(?:[ \t]+[a-z_][\w:.-]*[ \t]*=[ \t]*(?:"[^"<>\r\n]*"|'[^'<>\r\n]*'))*[ \t]*>/i;
const closing = /<\/(agent-message|task-notification)>([ \t].*)?$/i;
const fenceMarker = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const tagBit = { "agent-message": 1, "task-notification": 2 };
const standaloneClose = /^<\/(agent-message|task-notification)>[ \t]*$/i;

export function extractRoutingPrompt(event, prompt) {
  // The adapters forward UserPromptSubmit JSON unchanged. No verified source
  // field is available here. Envelope recognition is advisory filtering only;
  // text (including attributes) is never evidence of identity or consent.
  if (!event || typeof event !== "object" || !["prompt", "user_prompt", "message"]
    .some(field => typeof event[field] === "string" && event[field] === prompt)) return prompt;

  const lines = prompt.split(/\r?\n/);
  const kept = [];
  let block = null;
  let fence = null;
  let suffixInfo;
  let removed = false;

  const append = (target, values) => {
    for (const value of values) target.push(value);
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const marker = fenceMarker.exec(line);
    if (fence) {
      fence.lines.push(line);
      if (marker && marker[1][0] === fence.marker[0]
        && marker[1].length >= fence.marker.length && !marker[2].trim()) {
        if (block) append(block.lines, fence.lines);
        // A quoted envelope example is data, not a runtime return. Exclude its
        // report keywords from advisory matching without changing user input.
        else if (fence.lines.some(value => opening.test(value))
          && fence.lines.some(value => closing.test(value))) removed = true;
        else append(kept, fence.lines);
        fence = null;
      }
      continue;
    }
    if (marker) {
      // Only recover a named, unindented fence in a line-delimited envelope.
      // Any compatible Markdown closer takes precedence over envelope recovery.
      if (block?.lineDelimited && line.startsWith(marker[1])
        && /^[a-z0-9_.+/-]+$/i.test(marker[2].trim())) {
        suffixInfo ??= inspectPromptSuffixes(lines);
        if (!suffixInfo.closedFence[index]) {
          const end = findTruncatedEnvelopeEnd(lines, index + 1, block.tags);
          if (end !== null && suffixInfo.envelopeStack[end + 1] === null
            && block.tags.every(tag => !(suffixInfo.fencedClosers[end + 1] & tagBit[tag]))) {
            removed = true;
            block = null;
            index = end;
            continue;
          }
        }
      }
      fence = { marker: marker[1], lines: [line] };
      continue;
    }

    const open = opening.exec(line);
    if (!block && !open) {
      kept.push(line);
      continue;
    }
    if (!block) block = { lines: [], tags: [], lineDelimited: true };
    block.lines.push(line);
    if (open) {
      block.tags.push(open[1].toLowerCase());
      block.lineDelimited &&= isStandaloneOpen(line, open);
    }
    const close = closing.exec(line);
    if (!close) continue;
    const suffix = (close[2] || "").trim();
    // Preserve a same-line user suffix only at a clear envelope boundary.
    if (suffix && !open && line.slice(0, close.index).trim()) continue;
    if (block.tags.at(-1) !== close[1].toLowerCase()) {
      append(kept, block.lines);
      block = null;
      continue;
    }
    block.tags.pop();
    if (block.tags.length === 0) {
      removed = true;
      block = null;
      if (suffix) kept.push(suffix);
    }
  }

  // Incomplete/mismatched markup is ordinary, untrusted prompt text. Never
  // silently discard a user's request based on a partial envelope.
  if (fence) append(block ? block.lines : kept, fence.lines);
  if (block) append(kept, block.lines);
  if (!removed) return prompt;
  const remaining = kept.join("\n");
  return remaining.trim() ? remaining : null;
}

function isStandaloneOpen(line, match) {
  return line.startsWith("<") && !line.slice(match[0].length).trim();
}

function findTruncatedEnvelopeEnd(lines, start, tags) {
  let end = start;
  while (end < lines.length && !opening.test(lines[end]) && !closing.test(lines[end])) end++;
  for (let depth = tags.length - 1; depth >= 0; depth--, end++) {
    const match = standaloneClose.exec(lines[end] ?? "");
    if (match?.[1].toLowerCase() !== tags[depth]) return null;
  }
  return end - 1;
}

function inspectPromptSuffixes(lines) {
  // A later unmatched close can belong to the current envelope. Evaluate every
  // suffix once and share its pending-close stack when skipping a valid fence.
  const closedFence = new Uint8Array(lines.length);
  const envelopeStack = new Array(lines.length + 1);
  const nextCloser = { "`": [], "~": [] };
  const invalid = Symbol("ambiguous envelope suffix");
  const fencedClosers = new Uint8Array(lines.length + 1);
  const nextEnvelopeClose = { "agent-message": lines.length, "task-notification": lines.length };
  envelopeStack[lines.length] = null;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const close = closing.exec(line);
    if (close) nextEnvelopeClose[close[1].toLowerCase()] = index;
    fencedClosers[index] = fencedClosers[index + 1];
    const marker = fenceMarker.exec(line);
    if (marker) {
      const run = marker[1];
      const byLength = nextCloser[run[0]];
      const closer = byLength[run.length];
      if (!marker[2].trim()) {
        // Each update is charged to a delimiter character in the input.
        for (let length = 3; length <= run.length; length++) byLength[length] = index;
      }
      if (closer !== undefined) {
        closedFence[index] = 1;
        // Track fence literals that could also close a truncated envelope.
        // A closing tag of another type cannot invalidate that envelope.
        fencedClosers[index] = fencedClosers[closer + 1];
        for (const tag of Object.keys(tagBit)) {
          if (nextEnvelopeClose[tag] < closer) fencedClosers[index] |= tagBit[tag];
        }
        envelopeStack[index] = envelopeStack[closer + 1];
        continue;
      }
    }

    const next = envelopeStack[index + 1];
    const open = opening.exec(line);
    if (open) {
      envelopeStack[index] = isStandaloneOpen(line, open) && next?.tag === open[1].toLowerCase()
        ? next.tail : invalid;
    } else if (close) {
      // The normal parser permits a user suffix after an otherwise isolated
      // close. It is still ambiguous until a matching opener consumes it.
      envelopeStack[index] = !line.slice(0, close.index).trim() && next !== invalid
        ? { tag: close[1].toLowerCase(), tail: next } : invalid;
    } else envelopeStack[index] = next;
  }
  return { closedFence, envelopeStack, fencedClosers };
}
