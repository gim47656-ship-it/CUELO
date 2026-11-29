import { load } from './model';

// Private Bun child. Native failures cannot terminate the calling agent.
// No prompts, model input, exceptions or results are written to a log.
if (import.meta.main && process.send) {
  process.on('disconnect', () => process.exit(0));
  try {
    const infer = await load(process.argv[2]);
    Bun.gc(true);
    process.on('message', async (text: string) => {
      try { process.send!(await infer(text)); }
      catch { process.send!(null); }
    });
    process.send!('ready');
  } catch { process.exit(1); }
}
