import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { CloudinaryService } from '../cloudinary/cloudinary.service.js';
import { PdfStamperService } from './services/pdf-stamper.service.js';
import {
  ContractSigningService,
  SignContractOptions,
} from './services/contract-signing.service.js';
import { ContractStatus } from '../generated/prisma/enums.js';
import { CreateContractDto } from './dto/create-contract.dto.js';
import { RequestContractChangesDto } from './dto/request-contract-changes.dto.js';
import { EventsGateway } from '../events/events.gateway.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SAFE_USER_SELECT } from '../common/prisma-selects.js';

export type { SignContractOptions };

@Injectable()
export class ContractsService {
  private readonly logger = new Logger(ContractsService.name);

  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    private mailService: MailService,
    private cloudinaryService: CloudinaryService,
    private pdfStamperService: PdfStamperService,
    private contractSigningService: ContractSigningService,
    private eventsGateway: EventsGateway,
    private notificationsService: NotificationsService,
  ) {}

  private formatEmployeeName(
    emp?: {
      first_name?: string | null;
      last_name?: string | null;
      suffix?: string | null;
    } | null,
  ): string | undefined {
    if (!emp) return undefined;
    const full = [emp.first_name, emp.last_name, emp.suffix]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(' ');
    return full || undefined;
  }

  private decodeSignatureInput(
    signatureBuffer?: Buffer,
    signatureBase64?: string,
  ): Buffer | undefined {
    if (signatureBuffer && signatureBuffer.length > 0) {
      return signatureBuffer;
    }
    if (signatureBase64) {
      const cleanBase64 = signatureBase64.replace(
        /^data:image\/\w+;base64,/,
        '',
      );
      const decoded = Buffer.from(cleanBase64, 'base64');
      if (decoded.length > 0) {
        return decoded;
      }
    }
    return undefined;
  }

  private async fetchImageBuffer(url?: string | null): Promise<Buffer | undefined> {
    if (!url) return undefined;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        this.logger.warn(
          `Failed to fetch saved signature image (${res.status} ${res.statusText}) from ${url}`,
        );
        return undefined;
      }
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      return buf.length > 0 ? buf : undefined;
    } catch (err) {
      this.logger.warn(
        `Error fetching saved signature image from ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  }

  async getMyGrantorSignature(actorUserId: number) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: actorUserId },
    });
    return {
      grantor_name:
        this.formatEmployeeName(employee) || 'FLLSP Scholarship Committee',
      signature_url: employee?.signature_url ?? null,
    };
  }

  async saveMyGrantorSignature(
    actorUserId: number,
    options: { signatureBuffer?: Buffer; signatureBase64?: string },
  ) {
    const sigBuffer = this.decodeSignatureInput(
      options.signatureBuffer,
      options.signatureBase64,
    );
    if (!sigBuffer) {
      throw new BadRequestException(
        'A valid signature image (uploaded file or signature_base64) is required.',
      );
    }

    const employee = await this.prisma.employee.findUnique({
      where: { user_id: actorUserId },
    });
    if (!employee) {
      throw new NotFoundException('Employee profile not found.');
    }

    const upload = await this.cloudinaryService.uploadBuffer(
      sigBuffer,
      'viascholar/grantor-signatures',
      `grantor_sig_${actorUserId}_${Date.now()}`,
      'image',
    );

    const updated = await this.prisma.employee.update({
      where: { employee_id: employee.employee_id },
      data: { signature_url: upload.secure_url },
    });

    return {
      grantor_name:
        this.formatEmployeeName(updated) || 'FLLSP Scholarship Committee',
      signature_url: updated.signature_url ?? upload.secure_url,
    };
  }

  async deleteMyGrantorSignature(actorUserId: number) {
    const employee = await this.prisma.employee.findUnique({
      where: { user_id: actorUserId },
    });
    if (employee) {
      await this.prisma.employee.update({
        where: { employee_id: employee.employee_id },
        data: { signature_url: null },
      });
    }
    return {
      grantor_name:
        this.formatEmployeeName(employee) || 'FLLSP Scholarship Committee',
      signature_url: null,
    };
  }

  // 1. Staff creates a pending contract for a scholar with an approved application
  async createContract(
    actorUserId: number,
    dto: CreateContractDto,
    signatureFile?: Buffer,
  ) {
    const [scholar, issuer] = await Promise.all([
      this.prisma.scholarProfile.findUnique({
        where: { profile_id: dto.scholar_profile_id },
        include: {
          applications: { orderBy: { submitted_at: 'desc' }, take: 1 },
          user: true,
        },
      }),
      this.prisma.employee.findUnique({
        where: { user_id: actorUserId },
      }),
    ]);

    if (!scholar) {
      throw new NotFoundException(
        `Scholar profile ID ${dto.scholar_profile_id} not found.`,
      );
    }

    const latestApplication = scholar.applications[0];
    if (!latestApplication || latestApplication.status !== 'APPROVED') {
      throw new BadRequestException(
        'A contract can only be created after the grantor has approved the latest application.',
      );
    }

    const grantorName =
      this.formatEmployeeName(issuer) || 'FLLSP SCHOLARSHIP COMMITTEE';

    const incomingSigBuffer = this.decodeSignatureInput(
      signatureFile,
      dto.grantor_signature_base64,
    );
    let grantorSigBuffer: Buffer | undefined;
    let grantorSignatureUrl: string | undefined;
    let grantorSignedAt: Date | undefined;
    let sigUploadPromise: Promise<{ secure_url: string }> | undefined;

    if (incomingSigBuffer) {
      grantorSigBuffer = incomingSigBuffer;
      grantorSignedAt = new Date();
      // Start signature upload immediately so it overlaps with local PDF generation
      // while preserving Cloudinary call order (#1 grantor-signatures, #2 draft-contracts).
      sigUploadPromise = this.cloudinaryService.uploadBuffer(
        incomingSigBuffer,
        'viascholar/grantor-signatures',
        `grantor_sig_${actorUserId}_${Date.now()}`,
        'image',
      );
    } else if (dto.use_saved_signature !== false && issuer?.signature_url) {
      grantorSigBuffer = await this.fetchImageBuffer(issuer.signature_url);
      if (grantorSigBuffer) {
        grantorSignatureUrl = issuer.signature_url;
        grantorSignedAt = new Date();
      }
    }

    const studentEmail = scholar.user?.email;
    const studentName =
      `${scholar.first_name} ${scholar.last_name}`.trim() || 'Student';
    const effectiveDate = dto.effective_date
      ? new Date(dto.effective_date)
      : undefined;

    const baseEffective = effectiveDate || new Date();
    const defaultExpiry = new Date(baseEffective);
    defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 4);
    const expiryDate = dto.expiry_date
      ? new Date(dto.expiry_date)
      : defaultExpiry;

    const termYear = `A.Y. ${baseEffective.getFullYear()}-${expiryDate.getFullYear()}`;

    // Auto-generate draft PDF in parallel with grantor signature upload (if any)
    const draftPdfPromise = this.pdfStamperService.generateUnsignedDraft({
      studentName,
      studentEmail,
      phoneNumber: scholar.phone_number || undefined,
      address: scholar.student_address || undefined,
      studentNumber: scholar.student_number || undefined,
      schoolName: scholar.school_name || undefined,
      schoolAddress: scholar.school_address || undefined,
      courseName: scholar.course_of_study || undefined,
      termYear,
      scholarshipName:
        scholar.scholarship_track ||
        'Francisco & Laureanne Lorenzo Scholarship Program (FLLSP)',
      contractNumber: dto.contract_number,
      effectiveDate,
      grantorName,
      grantorSignatureBuffer: grantorSigBuffer,
      grantorSignedAt,
    });

    let draftPdfBuffer: Buffer;
    try {
      const [sigUpload, generatedDraft] = await Promise.all([
        sigUploadPromise,
        draftPdfPromise,
      ]);
      if (sigUpload) {
        grantorSignatureUrl = sigUpload.secure_url;
      }
      draftPdfBuffer = generatedDraft;
    } catch (err) {
      // Wait for sigUploadPromise to settle cleanly if draft generation threw
      if (sigUploadPromise) {
        await sigUploadPromise.catch(() => undefined);
      }
      if (
        err instanceof BadRequestException ||
        (sigUploadPromise && !grantorSignatureUrl && err)
      ) {
        throw err;
      }
      if (grantorSigBuffer) {
        throw new BadRequestException(
          'Unsupported grantor signature image format. Please draw your signature or upload a valid PNG/JPG image.',
        );
      }
      throw new BadRequestException('Failed to generate contract draft PDF.');
    }

    // Upload draft PDF to Cloudinary and persist saved grantor signature in parallel
    const draftUploadPromise = this.cloudinaryService.uploadBuffer(
      draftPdfBuffer,
      'viascholar/draft-contracts',
      `draft_${dto.contract_number}_${Date.now()}`,
      'auto',
    );
    const saveSignaturePromise =
      incomingSigBuffer &&
      grantorSignatureUrl &&
      dto.save_signature !== false &&
      issuer
        ? this.prisma.employee.update({
            where: { employee_id: issuer.employee_id },
            data: { signature_url: grantorSignatureUrl },
          })
        : Promise.resolve(null);

    const [draftUpload] = await Promise.all([
      draftUploadPromise,
      saveSignaturePromise,
    ]);

    const contract = await this.prisma.contract.create({
      data: {
        scholar_profile_id: dto.scholar_profile_id,
        issued_by_user_id: actorUserId,
        grantor_name: grantorName,
        grantor_signature_url: grantorSignatureUrl,
        grantor_signed_at: grantorSignedAt,
        contract_number: dto.contract_number,
        status: 'PENDING',
        effective_date: effectiveDate,
        expiry_date: expiryDate,
        document_url: draftUpload.secure_url,
      },
    });

    await this.auditService.log(
      actorUserId,
      'CONTRACT_CREATED',
      `Contract ${dto.contract_number} created for scholar profile ID ${dto.scholar_profile_id}.`,
    );

    // Notify student that contract is ready for review and signing
    if (studentEmail) {
      this.mailService.sendContractReadyToSign(studentEmail, {
        studentName,
        contractNumber: dto.contract_number,
      });
    }

    const contractPayload = {
      contractId: contract.contract_id,
      contractNumber: contract.contract_number,
      scholarProfileId: contract.scholar_profile_id,
      studentName,
      status: contract.status,
      issuedAt: new Date().toISOString(),
    };
    this.eventsGateway.emitToStaff('contract:created', contractPayload);
    if (scholar.user_id) {
      this.eventsGateway.emitToUser(
        scholar.user_id,
        'contract:created',
        contractPayload,
      );

      void this.notificationsService.notifyUser(scholar.user_id, {
        title: 'Scholarship Agreement Ready',
        message: 'Your scholarship agreement is ready for review and signing!',
        category: 'contract',
        link: '/ApplicantsContract',
      });
    }

    void this.notificationsService.notifyStaff({
      title: 'Scholarship Agreement Ready',
      message: `A scholarship agreement has been prepared for ${studentName}.`,
      category: 'contract',
      link: '/CoordinatorApplicants',
    });

    return contract;
  }

  // 2. Staff lists all contracts, optionally filtered by status
  async findAll(status?: ContractStatus) {
    return this.prisma.contract.findMany({
      where: status ? { status } : undefined,
      orderBy: { contract_id: 'desc' },
      include: {
        scholar_profile: { include: { user: { select: SAFE_USER_SELECT } } },
        signed_by_user: { select: SAFE_USER_SELECT },
      },
    });
  }

  // 3. Scholar views their own contracts
  async getMyContracts(userId: number) {
    const scholar = await this.prisma.scholarProfile.findUnique({
      where: { user_id: userId },
    });

    if (!scholar) {
      throw new NotFoundException('Scholar profile not found.');
    }

    return this.prisma.contract.findMany({
      where: { scholar_profile_id: scholar.profile_id },
      orderBy: { contract_id: 'desc' },
    });
  }

  // 3b. Student requests revisions/corrections on a pending contract before signing
  requestContractChanges(
    userId: number,
    contractId: number,
    dto: RequestContractChangesDto,
  ) {
    return this.contractSigningService.requestContractChanges(
      userId,
      contractId,
      dto,
    );
  }

  // 4a. Generate in-memory signed PDF preview before final confirmation
  previewSignedContract(
    userId: number,
    contractId: number,
    options: SignContractOptions,
  ) {
    return this.contractSigningService.previewSignedContract(
      userId,
      contractId,
      options,
    );
  }

  // 4. Student signs pending contract with e-signature, PDF stamping, QR code & audit certificate
  signContract(
    userId: number,
    contractId: number,
    options: SignContractOptions,
  ) {
    return this.contractSigningService.signContract(
      userId,
      contractId,
      options,
    );
  }

  // 5. Public Certificate & Contract Verification (QR Code Scan Lookup)
  async verifyContract(certificateId: string) {
    const contract = await this.prisma.contract.findUnique({
      where: { certificate_id: certificateId },
      include: {
        scholar_profile: true,
      },
    });

    if (!contract) {
      throw new NotFoundException(
        `Contract certificate '${certificateId}' was not found or is invalid.`,
      );
    }

    return {
      valid: contract.status === 'SIGNED',
      certificate_id: contract.certificate_id,
      contract_number: contract.contract_number,
      status: contract.status,
      student_name:
        `${contract.scholar_profile.first_name} ${contract.scholar_profile.last_name}`.trim(),
      student_number: contract.scholar_profile.student_number || 'N/A',
      school_name: contract.scholar_profile.school_name || 'N/A',
      scholarship_track:
        contract.scholar_profile.scholarship_track || 'General',
      effective_date: contract.effective_date,
      signed_at: contract.signed_at,
      grantor_name: contract.grantor_name || 'FLLSP Scholarship Committee',
      document_hash: contract.document_hash,
      signed_document_url: contract.signed_document_url,
    };
  }
}
