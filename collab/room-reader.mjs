import { runLegacySession as runSession } from './legacy-tools.mjs';
import { profileFor } from './agent-runtime.mjs';
// Compatibility wrapper for callers using the original three read operations.
export function answerWithWorkspace({
  generate,
  prompt,
  workspace,
  onRead,
  onStart,
  signal,
  maxBytes,
}) {
  return runSession({
    generate,
    prompt,
    scope: workspace,
    signal,
    maxBytes,
    profile: profileFor('neon'),
    emit: (e) => {
      if (e.type === 'tool.start') onStart?.(e.tool.split('.')[1], '');
      if (e.type === 'tool.end' && e.outcome === 'ok') onRead?.(e.tool.split('.')[1]);
    },
  });
}
