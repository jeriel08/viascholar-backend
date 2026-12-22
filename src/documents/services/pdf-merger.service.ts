import { createHash } from 'node:crypto';
import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { PDFDocument } from 'pdf-lib';
import { appendDocumentToPdf } from '../utils/pdf-merge.util.js';
import {
  getMaxPageCountForDocumentType,
  MAX_FILES_PER_UPLOAD,
} from '../utils/multipage-validation.util.js';

export interface ProcessedDocumentFile {
  buffer: Buffer;
  fileName: string;
  fileSize: string;
  mimeType: string;
  isPdf: boolean;
}

@Injectable()
export class PdfMergerService {
  private readonly logger = new Logger(PdfMergerService.name);

  /**
   * Formats a byte size into human readable string (KB / MB).
   */
  private formatFileSize(bytes: number): string {
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  /**
   * Sanitizes document label/type for safe filenames.
   */
  private sanitizeFileName(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
  }

  private async validateSinglePdf(
    file: Express.Multer.File,
    documentType: string,
    maxPages: number,
  ): Promise<void> {
    if (!file.buffer || file.buffer.length === 0) {
      throw new BadRequestException(
        `File "${file.originalname}" is empty. Please upload a valid PDF.`,
      );
    }

    let doc: PDFDocument;
    try {
      doc = await PDFDocument.load(file.buffer);
    } catch (err: any) {
      const msg = String(err?.message || '').toLowerCase();
      if (msg.includes('encrypt') || msg.includes('password')) {
        throw new BadRequestException(
          `File "${file.originalname}" is password-protected or encrypted. Please unlock or print it to a new PDF before uploading.`,
        );
      }
      throw new BadRequestException(
        `File "${file.originalname}" is not a valid or readable PDF.`,
      );
    }

    if (doc.isEncrypted) {
      throw new BadRequestException(
        `File "${file.originalname}" is password-protected or encrypted. Please unlock or print it to a new PDF before uploading.`,
      );
    }

    const pageCount = doc.getPageCount();
    if (pageCount === 0) {
      throw new BadRequestException(
        `File "${file.originalname}" contains no readable pages.`,
      );
    }
    if (pageCount > maxPages) {
      throw new BadRequestException(
        `This PDF has ${pageCount} pages, which exceeds the maximum of ${maxPages} pages allowed for ${documentType}. Please upload only the relevant pages.`,
      );
    }
  }

  /**
   * Merges multiple files (images and/or PDFs) into a single unified multi-page PDF.
   */
  async processAndMergeFiles(
    files: Express.Multer.File[],
    documentType: string = 'document',
  ): Promise<ProcessedDocumentFile> {
    if (!files || files.length === 0) {
      throw new BadRequestException('At least one file must be provided.');
    }

    if (files.length > MAX_FILES_PER_UPLOAD) {
      throw new BadRequestException(
        `You can upload up to ${MAX_FILES_PER_UPLOAD} files per document.`,
      );
    }

    const maxPages = getMaxPageCountForDocumentType(documentType);

    if (files.length === 1) {
      const single = files[0];
      const isPdf = (single.mimetype || '').toLowerCase().includes('pdf');
      if (isPdf) {
        await this.validateSinglePdf(single, documentType, maxPages);
      }
      return {
        buffer: single.buffer,
        fileName: single.originalname,
        fileSize: this.formatFileSize(single.size),
        mimeType: single.mimetype,
        isPdf,
      };
    }

    this.logger.log(
      `Merging ${files.length} files for document type '${documentType}' into a unified multi-page PDF...`,
    );

    try {
      const mergedPdf = await PDFDocument.create();
      const seenHashes = new Map<string, number>();

      for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const buffer = file.buffer;

        if (!buffer || buffer.length === 0) {
          this.logger.warn(`Skipping empty buffer for file index ${index}`);
          continue;
        }

        const hash = createHash('sha256').update(buffer).digest('hex');
        const duplicateOf = seenHashes.get(hash);
        if (duplicateOf !== undefined) {
          throw new BadRequestException(
            `Duplicate file detected: "${file.originalname}" is identical to Page ${duplicateOf + 1}. Please remove duplicate pages before uploading.`,
          );
        }
        seenHashes.set(hash, index);

        await appendDocumentToPdf(
          mergedPdf,
          { buffer, mimeType: file.mimetype, fileName: file.originalname },
          { strict: true, index },
        );
      }

      const pageCount = mergedPdf.getPageCount();
      if (pageCount === 0) {
        throw new BadRequestException(
          'Could not extract any valid pages or images from the provided files.',
        );
      }
      if (pageCount > maxPages) {
        throw new BadRequestException(
          `Combined document has ${pageCount} pages, which exceeds the maximum of ${maxPages} pages allowed for ${documentType}. Please remove unrelated or extra pages.`,
        );
      }

      const mergedPdfBytes = await mergedPdf.save();
      const finalBuffer = Buffer.from(mergedPdfBytes);
      const cleanType = this.sanitizeFileName(documentType);
      const fileName = `${cleanType}_combined_${Date.now()}.pdf`;

      this.logger.log(
        `Successfully merged ${files.length} files into ${pageCount}-page PDF (${this.formatFileSize(finalBuffer.length)}).`,
      );

      return {
        buffer: finalBuffer,
        fileName,
        fileSize: this.formatFileSize(finalBuffer.length),
        mimeType: 'application/pdf',
        isPdf: true,
      };
    } catch (err: any) {
      if (err instanceof BadRequestException) {
        throw err;
      }
      this.logger.error(
        `Failed to merge files into PDF: ${err.message}`,
        err.stack,
      );
      throw new BadRequestException(
        `Failed to combine uploaded files into a unified document: ${err.message}`,
      );
    }
  }
}
