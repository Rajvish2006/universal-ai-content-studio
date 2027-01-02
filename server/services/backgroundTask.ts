/** Coalesce repeated timer ticks while a background task is still running. */
export function createBackgroundTask(
  name: string,
  task: () => Promise<void>,
  onError: (name: string, error: unknown) => void = (label, error) => {
    console.error(`[background:${label}]`, error instanceof Error ? error.message : String(error));
  },
): () => Promise<void> {
  let active: Promise<void> | undefined;
  return () => {
    if (!active) {
      active = Promise.resolve()
        .then(task)
        .catch((error) => { onError(name, error); })
        .finally(() => { active = undefined; });
    }
    return active;
  };
}
