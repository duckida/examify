import { loadPdfjs } from './pdfjs';

export async function getPDFPageCount(url: string): Promise<number> {
  const pdfjsLib = await loadPdfjs();

  const res = await fetch(url);
  const buffer = await res.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer, isEvalSupported: false }).promise;
  const numPages = pdf.numPages;
  pdf.destroy();
  return numPages;
}

export async function getPDFPageCountFromBuffer(buffer: ArrayBuffer): Promise<number> {
  const pdfjsLib = await loadPdfjs();
  // pdf.js transfers the buffer to its worker, which detaches the caller's
  // ArrayBuffer. Pass a copy so callers can keep using their original data.
  const pdf = await pdfjsLib.getDocument({ data: buffer.slice(0), isEvalSupported: false }).promise;
  const numPages = pdf.numPages;
  pdf.destroy();
  return numPages;
}

export function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}


