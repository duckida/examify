let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null;

/**
 * Loads PDF.js once and points its worker at the locally bundled worker file
 * (instead of a third-party CDN) so the worker version always matches.
 */
export function loadPdfjs(): Promise<typeof import('pdfjs-dist')> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [pdfjsLib, worker] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
      ]);
      pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjsLib;
    })();
  }
  return pdfjsPromise;
}
