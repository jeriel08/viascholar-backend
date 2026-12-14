import { PrismaService } from '../../prisma/prisma.service.js';

export interface ProspectusDocumentLike {
  document_id: number;
  document_type: string;
  status?: string | null;
}

/**
 * Excludes superseded unverified PROSPECTUS documents (left behind from earlier
 * draft replacements) while preserving the active prospectus document, verified
 * historical prospectuses, and all non-prospectus documents.
 */
export function filterSupersededProspectusDocs<T extends ProspectusDocumentLike>(
  docs: T[] | null | undefined,
  activeProspectusDocId?: number | null,
): T[] {
  if (!docs || docs.length === 0) return [];
  if (!activeProspectusDocId) return docs;

  return docs.filter((doc) => {
    const isProspectus = (doc.document_type || '').toUpperCase() === 'PROSPECTUS';
    if (!isProspectus) return true;
    if (doc.document_id === activeProspectusDocId) return true;
    return doc.status === 'VERIFIED';
  });
}

/**
 * Removes superseded unverified PROSPECTUS rows for a scholar once a newer
 * prospectus document is linked or verified, while preserving verified or
 * history-archived documents.
 */
export async function cleanupSupersededProspectusDocs(
  prisma: PrismaService,
  scholarProfileId: number,
  activeDocumentId: number | null | undefined,
): Promise<void> {
  if (
    !activeDocumentId ||
    typeof (prisma as { scholarDocument?: { deleteMany?: unknown } })
      .scholarDocument?.deleteMany !== 'function'
  ) {
    return;
  }

  await prisma.scholarDocument.deleteMany({
    where: {
      scholar_profile_id: scholarProfileId,
      document_type: 'PROSPECTUS',
      document_id: { not: activeDocumentId },
      status: { not: 'VERIFIED' },
      prospectus_history: { none: {} },
    },
  });
}
