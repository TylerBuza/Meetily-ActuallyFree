import { renderAutoExport } from './auto-export-render';
import type { AutoExportJob, RenderResult } from './auto-export';

// The app's tsconfig includes DOM rather than WebWorker globals.
const worker = self as unknown as {
  onmessage: (event: MessageEvent<AutoExportJob>) => void;
  postMessage: (result: RenderResult, transfer: Transferable[]) => void;
};
worker.onmessage = async ({ data }) => {
  const result = await renderAutoExport(data);
  worker.postMessage(result, 'bytes' in result ? [result.bytes.buffer] : []);
};
