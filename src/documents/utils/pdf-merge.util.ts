import { BadRequestException } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';

export interface MergeableDocumentInput {
  buffer: Buffer;
  mimeType?: string;
  fileName?: string;
}

export interface AppendDocumentOptions {
  strict: boolean;
  index?: number;
  onWarn?: (message: string) => void;
}

function drawEmbeddedImage(
  mergedPdf: PDFDocument,
  embeddedImage: Awaited<ReturnType<PDFDocument['embedJpg']>>,
): void {
  const page = mergedPdf.addPage([embeddedImage.width, embeddedImage.height]);
  page.drawImage(embeddedImage, {
    x: 0,
    y: 0,
    width: embeddedImage.width,
    height: embeddedImage.height,
  });
}

/**
 * Appends a PDF or image buffer onto a target `PDFDocument`.
 * - `strict: true` (upload merging): checks MIME type only and throws `BadRequestException` on unsupported/corrupt inputs.
 * - `strict: false` (OCR batch prep): falls back to file extension and JPG->PNG decoding, logging failures via `onWarn`.
 */
export async function appendDocumentToPdf(
  mergedPdf: PDFDocument,
  input: MergeableDocumentInput,
  options: AppendDocumentOptions,
): Promise<void> {
  const mime = (input.mimeType || '').toLowerCase();
  const name = (input.fileName || '').toLowerCase();
  const idx = options.index ?? 0;

  if (options.strict) {
    if (mime.includes('pdf')) {
      const sourceDoc = await PDFDocument.load(input.buffer, {
        ignoreEncryption: true,
      });
      const copiedPages = await mergedPdf.copyPages(
        sourceDoc,
        sourceDoc.getPageIndices(),
      );
      copiedPages.forEach((page) => mergedPdf.addPage(page));
      return;
    }

    if (mime.includes('jpeg') || mime.includes('jpg')) {
      drawEmbeddedImage(mergedPdf, await mergedPdf.embedJpg(input.buffer));
      return;
    }

    if (mime.includes('png')) {
      drawEmbeddedImage(mergedPdf, await mergedPdf.embedPng(input.buffer));
      return;
    }

    throw new BadRequestException(
      `Unsupported file format (${input.mimeType}) for multi-page merging. Please upload JPG, PNG, or PDF files.`,
    );
  }

  const isPdf = mime.includes('pdf') || name.endsWith('.pdf');
  try {
    if (isPdf) {
      const srcDoc = await PDFDocument.load(input.buffer, {
        ignoreEncryption: true,
      });
      const copiedPages = await mergedPdf.copyPages(
        srcDoc,
        srcDoc.getPageIndices(),
      );
      copiedPages.forEach((page) => mergedPdf.addPage(page));
    } else if (mime.includes('png') || name.endsWith('.png')) {
      drawEmbeddedImage(mergedPdf, await mergedPdf.embedPng(input.buffer));
    } else {
      try {
        drawEmbeddedImage(mergedPdf, await mergedPdf.embedJpg(input.buffer));
      } catch {
        drawEmbeddedImage(mergedPdf, await mergedPdf.embedPng(input.buffer));
      }
    }
  } catch (err: any) {
    options.onWarn?.(
      `Could not embed file index ${idx} ('${input.fileName}') into PDF: ${err.message}`,
    );
  }
}
