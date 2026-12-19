import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { CreateSchoolGradingDto } from './dto/create-school-grading.dto.js';
import { UpdateSettingsDto } from './dto/update-settings.dto.js';
import { UpdateAcademicTermDto } from './dto/update-academic-term.dto.js';
import { UpdateSchoolGradingDto } from './dto/update-school-grading.dto.js';
import { CreateAcademicProgramDto } from './dto/create-program.dto.js';
import { UpdateAcademicProgramDto } from './dto/update-program.dto.js';
import { CreateSchoolDto } from './dto/create-school.dto.js';
import { UpdateSchoolDto } from './dto/update-school.dto.js';
import { AppCacheService } from '../common/cache/app-cache.service.js';
import {
  resolveActiveAcademicTerm,
  validateEnrollmentTermAgainstPolicy,
  type ResolvedAcademicTermStatus,
} from './utils/academic-term-policy.util.js';
import {
  evaluateGwaThreshold as evaluateGwaThresholdPure,
  evaluateStudentGrade as evaluateStudentGradePure,
} from './utils/school-grading-evaluator.util.js';

export {
  resolveActiveAcademicTerm,
  validateEnrollmentTermAgainstPolicy,
  type ResolvedAcademicTermStatus,
};

@Injectable()
export class SettingsService {
  constructor(
    private prisma: PrismaService,
    private auditService: AuditService,
    private eventsGateway: EventsGateway,
    private cacheService: AppCacheService,
  ) {}

  // 1. Get Global Settings
  async getSettings(forceRefresh = false) {
    return this.cacheService.wrap(
      'settings:global',
      async () => {
        let settings = await this.prisma.systemSetting.findFirst();
        if (!settings) {
          settings = await this.prisma.systemSetting.create({
            data: { grade_threshold: 90.0 },
          });
        }
        return settings;
      },
      5 * 60 * 1000,
      forceRefresh,
    );
  }

  // 2. Update Global Settings (Admin / Grantor)
  async updateSettings(userId: number, dto: UpdateSettingsDto) {
    const settings = await this.getSettings(true);

    const updated = await this.prisma.systemSetting.update({
      where: { setting_id: settings.setting_id },
      data: {
        grade_threshold: dto.grade_threshold,
        updated_by_user_id: userId,
      },
    });

    await this.auditService.log(
      userId,
      'SETTINGS_UPDATED',
      `Updated global grade retention threshold to ${dto.grade_threshold}%`,
    );

    // Invalidate cached global settings and dependent dashboards
    await this.cacheService.del('settings:global');
    await this.cacheService.delPattern('dashboard:');

    this.eventsGateway.emitToStaff('settings:updated', updated);
    this.eventsGateway.emitToAll('settings:updated', updated);

    return updated;
  }

  // 2b. Resolve automatic active academic term & policy status
  async getAcademicTermStatus(
    forceRefresh = false,
    now: Date = new Date(),
  ): Promise<ResolvedAcademicTermStatus> {
    const settings = await this.getSettings(forceRefresh);
    return resolveActiveAcademicTerm(settings, now);
  }

  // 2c. Update academic term calendar & strict policy (Admin, Grantor, or Coordinator)
  async updateAcademicTermSettings(userId: number, dto: UpdateAcademicTermDto) {
    if (dto.manual_academic_year) {
      const parts = dto.manual_academic_year.split('-').map(Number);
      if (parts.length !== 2 || parts[1] !== parts[0] + 1) {
        throw new BadRequestException(
          'manual_academic_year end year must immediately follow start year (e.g. 2026-2027).',
        );
      }
    }

    const settings = await this.getSettings(true);
    const updateData: Record<string, any> = {
      updated_by_user_id: userId,
    };

    if (dto.ay_rollover_month !== undefined) {
      updateData.ay_rollover_month = dto.ay_rollover_month;
    }
    if (dto.strict_active_term_policy !== undefined) {
      updateData.strict_active_term_policy = dto.strict_active_term_policy;
    }
    if (dto.manual_academic_year !== undefined) {
      updateData.manual_academic_year = dto.manual_academic_year?.trim() || null;
      if (!updateData.manual_academic_year) {
        updateData.manual_semester = null;
        updateData.manual_override_expires_at = null;
      }
    }
    if (dto.manual_semester !== undefined && updateData.manual_academic_year !== null) {
      updateData.manual_semester = dto.manual_semester?.trim() || null;
    }
    if (
      dto.manual_override_expires_at !== undefined &&
      updateData.manual_academic_year !== null
    ) {
      updateData.manual_override_expires_at = dto.manual_override_expires_at?.trim()
        ? new Date(dto.manual_override_expires_at.trim())
        : null;
    }

    const updated = await this.prisma.systemSetting.update({
      where: { setting_id: settings.setting_id },
      data: updateData,
    });

    const resolved = resolveActiveAcademicTerm(updated);

    await this.auditService.log(
      userId,
      'ACADEMIC_TERM_SETTINGS_UPDATED',
      `Updated academic term policy: Active=${resolved.effective_academic_year} (${resolved.effective_semester}), Rollover Month=${resolved.ay_rollover_month}, Strict Policy=${resolved.strict_active_term_policy ? 'ON' : 'OFF'}`,
    );

    await this.cacheService.del('settings:global');
    await this.cacheService.delPattern('dashboard:');

    this.eventsGateway.emitToStaff('settings:updated', updated);
    this.eventsGateway.emitToAll('settings:academic_term_updated', resolved);

    return resolved;
  }

  // 3. Create School Grading Scale (Staff creates verified, Scholar creates unverified pending coordinator review)
  async createSchoolGrading(
    userId: number,
    dto: CreateSchoolGradingDto,
    userRole?: string,
  ) {
    const existing = await this.prisma.schoolGradingSystem.findUnique({
      where: { school_name: dto.school_name },
    });

    if (existing) {
      throw new ConflictException(
        `School '${dto.school_name}' already exists.`,
      );
    }

    const isStudent = userRole === 'APPLICANT' || userRole === 'SCHOLAR';
    const isVerified = isStudent
      ? (dto.is_verified ?? false)
      : (dto.is_verified ?? true);

    let verifiedByEmployeeId: number | undefined = undefined;
    if (!isStudent) {
      const emp = await this.prisma.employee.findUnique({
        where: { user_id: userId },
      });
      if (emp) {
        verifiedByEmployeeId = emp.employee_id;
      }
    }

    const school = await this.prisma.schoolGradingSystem.create({
      data: {
        school_name: dto.school_name,
        grading_scale: dto.grading_scale,
        passing_grade: dto.passing_grade,
        highest_grade: dto.highest_grade,
        failing_grade: dto.failing_grade,
        min_grade: dto.min_grade,
        max_grade: dto.max_grade,
        special_codes: dto.special_codes,
        notes: dto.notes,
        is_verified: isVerified,
        submitted_by_user_id: userId,
        verified_by_employee_id: verifiedByEmployeeId,
      },
    });

    await this.auditService.log(
      userId,
      isVerified
        ? 'SCHOOL_GRADING_CREATED'
        : 'SCHOOL_GRADING_SUBMITTED_BY_STUDENT',
      `${isVerified ? 'Configured' : 'Proposed'} grading system for school: ${dto.school_name}`,
    );

    this.eventsGateway.emitToStaff('school_grading:created', school);

    await this.cacheService.delPattern('settings:schools:');
    await this.cacheService.delPattern('dashboard:');

    return school;
  }

  // 4. Get All School Grading Scales (Optional query for verifiedOnly)
  async getSchoolGradings(verifiedOnly?: boolean, forceRefresh = false) {
    const cacheKey = `settings:schools:${verifiedOnly ? 'verified' : 'all'}`;

    return this.cacheService.wrap(
      cacheKey,
      async () => {
        return this.prisma.schoolGradingSystem.findMany({
          where: verifiedOnly ? { is_verified: true } : undefined,
          orderBy: { school_name: 'asc' },
          include: {
            submitted_by_user: {
              select: { user_id: true, email: true, role: true },
            },
            verified_by_employee: {
              select: { employee_id: true, first_name: true, last_name: true },
            },
          },
        });
      },
      5 * 60 * 1000,
      forceRefresh,
    );
  }

  // 4b. Coordinator / Staff Verifies School Grading Scale
  async verifySchoolGrading(userId: number, schoolId: number) {
    const school = await this.prisma.schoolGradingSystem.findUnique({
      where: { school_id: schoolId },
    });

    if (!school) {
      throw new NotFoundException(`School with ID ${schoolId} not found.`);
    }

    const employee = await this.prisma.employee.findUnique({
      where: { user_id: userId },
    });

    const updated = await this.prisma.schoolGradingSystem.update({
      where: { school_id: schoolId },
      data: {
        is_verified: true,
        verified_by_employee_id: employee?.employee_id,
      },
      include: {
        verified_by_employee: true,
      },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_GRADING_VERIFIED',
      `Coordinator verified grading scale for school: ${school.school_name}`,
    );

    await this.cacheService.delPattern('settings:schools:');
    await this.cacheService.delPattern('dashboard:');

    this.eventsGateway.emitToStaff('school_grading:verified', updated);
    this.eventsGateway.emitToAll('school_grading:verified', updated);

    return updated;
  }

  // 5. Delete School Grading Configuration
  async deleteSchoolGrading(userId: number, schoolId: number) {
    const school = await this.prisma.schoolGradingSystem.findUnique({
      where: { school_id: schoolId },
    });

    if (!school) {
      throw new NotFoundException(`School with ID ${schoolId} not found.`);
    }

    await this.prisma.schoolGradingSystem.delete({
      where: { school_id: schoolId },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_GRADING_DELETED',
      `Deleted grading system for school: ${school.school_name}`,
    );

    await this.cacheService.delPattern('settings:schools:');
    await this.cacheService.delPattern('dashboard:');

    this.eventsGateway.emitToStaff('school_grading:deleted', {
      school_id: schoolId,
      schoolId,
      schoolName: school.school_name,
    });

    return {
      message: `School grading system '${school.school_name}' removed.`,
    };
  }

  // 6. Update School Grading Configuration
  async updateSchoolGrading(
    userId: number,
    schoolId: number,
    dto: UpdateSchoolGradingDto,
  ) {
    const school = await this.prisma.schoolGradingSystem.findUnique({
      where: { school_id: schoolId },
    });

    if (!school) {
      throw new NotFoundException(
        `School grading configuration with ID ${schoolId} not found.`,
      );
    }

    const updated = await this.prisma.schoolGradingSystem.update({
      where: { school_id: schoolId },
      data: { ...dto },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_GRADING_UPDATED',
      `Updated grading system for school: ${school.school_name}`,
    );

    await this.cacheService.delPattern('settings:schools:');
    await this.cacheService.delPattern('dashboard:');

    this.eventsGateway.emitToStaff('school_grading:updated', updated);

    return updated;
  }

  /**
   * Reusable utility to evaluate student grades against school configurations.
   * Handles numeric grades, UM decimal codes (e.g. 9.0, 7.1, 7.2), and alphanumeric marks (PSD, TWE, INC, DRP).
   */
  evaluateStudentGrade(grade: number | string, schoolConfig: any) {
    return evaluateStudentGradePure(grade, schoolConfig);
  }

  evaluateGwaThreshold(
    gwa: number,
    globalThresholdPercent: number,
    schoolConfig?: any,
  ): boolean {
    return evaluateGwaThresholdPure(gwa, globalThresholdPercent, schoolConfig);
  }

  // ==========================================
  // ACADEMIC PROGRAMS CRUD
  // ==========================================

  // 1. Get all academic programs (optionally filter by active status)
  async getPrograms(onlyActive = false, includeArchived = false) {
    return this.cacheService.wrap(
      `settings:programs:${onlyActive ? 'active' : 'all'}:${includeArchived ? 'archived' : 'live'}`,
      async () => {
        return this.prisma.academicProgram.findMany({
          where: {
            ...(onlyActive ? { is_active: true } : {}),
            ...(includeArchived ? {} : { archived_at: null }),
          },
          orderBy: [{ category: 'asc' }, { program_name: 'asc' }],
        });
      },
      5 * 60 * 1000,
    );
  }

  // 2. Create new academic program
  async createProgram(userId: number, dto: CreateAcademicProgramDto) {
    const code = dto.program_code.trim().toUpperCase();
    const name = dto.program_name.trim();

    const existing = await this.prisma.academicProgram.findFirst({
      where: {
        OR: [{ program_code: code }, { program_name: name }],
      },
    });

    if (existing) {
      if (existing.program_code === code) {
        throw new ConflictException(
          `Program code '${code}' is already registered.`,
        );
      }
      throw new ConflictException(
        `Program name '${name}' is already registered.`,
      );
    }

    const program = await this.prisma.academicProgram.create({
      data: {
        program_code: code,
        program_name: name,
        category: dto.category?.trim() || 'College',
        description: dto.description?.trim(),
        is_active: dto.is_active ?? true,
      },
    });

    await this.auditService.log(
      userId,
      'PROGRAM_CREATED',
      `Registered new academic program '${program.program_name}' (${program.program_code})`,
    );

    await this.cacheService.delPattern('settings:programs:');
    this.eventsGateway.emitToAll('program:created', program);

    return program;
  }

  // 3. Update an existing academic program
  async updateProgram(
    userId: number,
    id: number,
    dto: UpdateAcademicProgramDto,
  ) {
    const existing = await this.prisma.academicProgram.findUnique({
      where: { program_id: id },
    });

    if (!existing) {
      throw new NotFoundException(`Academic program with ID ${id} not found.`);
    }

    if (existing.archived_at) {
      throw new BadRequestException(
        `Program '${existing.program_name}' is archived. Restore it before making changes.`,
      );
    }

    const code = dto.program_code?.trim().toUpperCase();
    const name = dto.program_name?.trim();

    if (code && code !== existing.program_code) {
      const duplicateCode = await this.prisma.academicProgram.findUnique({
        where: { program_code: code },
      });
      if (duplicateCode) {
        throw new ConflictException(`Program code '${code}' is already taken.`);
      }
    }

    if (name && name !== existing.program_name) {
      const duplicateName = await this.prisma.academicProgram.findUnique({
        where: { program_name: name },
      });
      if (duplicateName) {
        throw new ConflictException(`Program name '${name}' is already taken.`);
      }
    }

    const updated = await this.prisma.academicProgram.update({
      where: { program_id: id },
      data: {
        ...(code ? { program_code: code } : {}),
        ...(name ? { program_name: name } : {}),
        ...(dto.category !== undefined ? { category: dto.category.trim() } : {}),
        ...(dto.description !== undefined
          ? { description: dto.description?.trim() }
          : {}),
        ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
      },
    });

    await this.auditService.log(
      userId,
      'PROGRAM_UPDATED',
      `Updated academic program '${updated.program_name}' (${updated.program_code})`,
    );

    await this.cacheService.delPattern('settings:programs:');
    this.eventsGateway.emitToAll('program:updated', updated);

    return updated;
  }

  // 4. Archive an academic program (replaces hard delete to preserve records)
  async deleteProgram(userId: number, id: number) {
    const existing = await this.prisma.academicProgram.findUnique({
      where: { program_id: id },
    });

    if (!existing) {
      throw new NotFoundException(`Academic program with ID ${id} not found.`);
    }

    if (existing.archived_at) {
      return {
        message: `Program '${existing.program_name}' is already archived.`,
        program: existing,
      };
    }

    const archived = await this.prisma.academicProgram.update({
      where: { program_id: id },
      data: {
        archived_at: new Date(),
        archived_by_user_id: userId,
        archive_reason: 'PROGRAM_REMOVED',
        is_active: false,
      },
    });

    await this.auditService.log(
      userId,
      'PROGRAM_ARCHIVED',
      `Archived academic program '${existing.program_name}' (${existing.program_code})`,
    );

    await this.cacheService.delPattern('settings:programs:');
    this.eventsGateway.emitToAll('program:deleted', { program_id: id });

    return {
      message: `Program '${existing.program_name}' archived successfully.`,
      program: archived,
    };
  }

  // ==========================================
  // NORMALIZED SCHOOL INSTITUTIONS MANAGEMENT
  // ==========================================

  // 1. Get all configured schools (institutions)
  async getSchools(onlyActive = false, includeArchived = false) {
    const cacheKey = `settings:schools_list:${onlyActive ? 'active' : 'all'}:${includeArchived ? 'archived' : 'live'}`;
    return this.cacheService.wrap(
      cacheKey,
      async () => {
        return this.prisma.school.findMany({
          where: {
            ...(onlyActive ? { is_active: true } : {}),
            ...(includeArchived ? {} : { archived_at: null }),
          },
          include: {
            grading_system: true,
          },
          orderBy: { school_name: 'asc' },
        });
      },
      5 * 60 * 1000,
    );
  }

  private async resolveOrCreateGradingSystem(
    schoolName: string,
    gradingScale?: string,
    explicitGradingSystemId?: number,
    specialCodes?: Record<string, string>,
  ): Promise<number | null> {
    if (explicitGradingSystemId && !specialCodes && !gradingScale) {
      const exists = await this.prisma.schoolGradingSystem.findUnique({
        where: { school_id: explicitGradingSystemId },
      });
      if (exists) return exists.school_id;
    }

    if (!gradingScale || gradingScale === 'NONE') {
      return explicitGradingSystemId || null;
    }

    let highest = 1.0;
    let passing = 3.0;
    let failing = 5.0;
    let minGrade = 1.0;
    let maxGrade = 5.0;
    let defaultSpecialCodes: Record<string, string> = {
      INC: 'Incomplete',
      DRP: 'Dropped',
      FA: 'Failure due to Absences',
    };

    if (gradingScale === 'NUMERIC_4_POINT') {
      highest = 4.0;
      passing = 2.0;
      failing = 1.0;
      minGrade = 1.0;
      maxGrade = 4.0;
      defaultSpecialCodes = {
        '7.1': 'Unpaid Tuition',
        '7.2': 'Incomplete',
        '9.0': 'Dropped',
      };
    } else if (gradingScale === 'PERCENTAGE_100') {
      highest = 100.0;
      passing = 75.0;
      failing = 50.0;
      minGrade = 50.0;
      maxGrade = 100.0;
      defaultSpecialCodes = {
        INC: 'Incomplete',
        DRP: 'Dropped',
      };
    } else {
      gradingScale = 'NUMERIC_5_POINT';
      highest = 1.0;
      passing = 3.0;
      failing = 5.0;
      minGrade = 1.0;
      maxGrade = 5.0;
      defaultSpecialCodes = {
        INC: 'Incomplete',
        DRP: 'Dropped',
        FA: 'Failure due to Absences',
      };
    }

    const finalSpecialCodes = specialCodes ?? defaultSpecialCodes;

    const existing = explicitGradingSystemId
      ? await this.prisma.schoolGradingSystem.findUnique({
          where: { school_id: explicitGradingSystemId },
        })
      : await this.prisma.schoolGradingSystem.findUnique({
          where: { school_name: schoolName },
        });

    if (existing) {
      const updated = await this.prisma.schoolGradingSystem.update({
        where: { school_id: existing.school_id },
        data: {
          grading_scale: gradingScale,
          highest_grade: highest,
          passing_grade: passing,
          failing_grade: failing,
          min_grade: minGrade,
          max_grade: maxGrade,
          ...(specialCodes !== undefined ? { special_codes: specialCodes } : {}),
          is_verified: true,
        },
      });
      return updated.school_id;
    }

    const created = await this.prisma.schoolGradingSystem.create({
      data: {
        school_name: schoolName,
        grading_scale: gradingScale,
        highest_grade: highest,
        passing_grade: passing,
        failing_grade: failing,
        min_grade: minGrade,
        max_grade: maxGrade,
        special_codes: finalSpecialCodes,
        is_verified: true,
        notes: `Standard ${gradingScale} scale configured during school registration.`,
      },
    });

    return created.school_id;
  }

  // 2. Add a new school institution
  async createSchool(userId: number, dto: CreateSchoolDto) {
    const schoolName = dto.school_name.trim();
    const schoolCode = dto.school_code?.trim().toUpperCase();

    // Check duplicate school_name
    const existingName = await this.prisma.school.findUnique({
      where: { school_name: schoolName },
    });
    if (existingName) {
      throw new ConflictException(
        `School with name '${schoolName}' already exists.`,
      );
    }

    if (schoolCode) {
      const existingCode = await this.prisma.school.findUnique({
        where: { school_code: schoolCode },
      });
      if (existingCode) {
        throw new ConflictException(
          `School code '${schoolCode}' is already in use by '${existingCode.school_name}'.`,
        );
      }
    }

    const gradingSystemId = await this.resolveOrCreateGradingSystem(
      schoolName,
      dto.grading_scale,
      dto.grading_system_id,
      dto.special_codes,
    );

    const school = await this.prisma.school.create({
      data: {
        school_name: schoolName,
        school_code: schoolCode || null,
        address: dto.address?.trim() || null,
        contact_email: dto.contact_email?.trim() || null,
        contact_number: dto.contact_number?.trim() || null,
        grading_system_id: gradingSystemId,
        is_active: dto.is_active ?? true,
      },
      include: {
        grading_system: true,
      },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_CREATED',
      `Registered new academic institution '${school.school_name}' (${school.school_code || 'N/A'})`,
    );

    await this.cacheService.delPattern('settings:schools_list:');
    this.eventsGateway.emitToAll('school:created', school);

    return school;
  }

  // 3. Update an existing school institution
  async updateSchool(userId: number, id: number, dto: UpdateSchoolDto) {
    const existing = await this.prisma.school.findUnique({
      where: { school_id: id },
    });
    if (!existing) {
      throw new NotFoundException(`School with ID ${id} not found.`);
    }

    if (existing.archived_at) {
      throw new BadRequestException(
        `School '${existing.school_name}' is archived. Restore it before making changes.`,
      );
    }

    const schoolName = dto.school_name?.trim();
    const schoolCode = dto.school_code?.trim().toUpperCase();

    if (schoolName && schoolName !== existing.school_name) {
      const duplicate = await this.prisma.school.findUnique({
        where: { school_name: schoolName },
      });
      if (duplicate) {
        throw new ConflictException(
          `School name '${schoolName}' is already taken.`,
        );
      }
    }

    if (schoolCode && schoolCode !== existing.school_code) {
      const duplicateCode = await this.prisma.school.findUnique({
        where: { school_code: schoolCode },
      });
      if (duplicateCode) {
        throw new ConflictException(
          `School code '${schoolCode}' is already taken.`,
        );
      }
    }

    const targetSchoolName = schoolName || existing.school_name;
    let resolvedGradingSystemId: number | null | undefined = undefined;

    if (
      dto.grading_scale !== undefined ||
      dto.grading_system_id !== undefined ||
      dto.special_codes !== undefined
    ) {
      resolvedGradingSystemId = await this.resolveOrCreateGradingSystem(
        targetSchoolName,
        dto.grading_scale,
        dto.grading_system_id,
        dto.special_codes,
      );
    }

    const updated = await this.prisma.school.update({
      where: { school_id: id },
      data: {
        ...(schoolName ? { school_name: schoolName } : {}),
        ...(schoolCode !== undefined
          ? { school_code: schoolCode || null }
          : {}),
        ...(dto.address !== undefined
          ? { address: dto.address?.trim() || null }
          : {}),
        ...(dto.contact_email !== undefined
          ? { contact_email: dto.contact_email?.trim() || null }
          : {}),
        ...(dto.contact_number !== undefined
          ? { contact_number: dto.contact_number?.trim() || null }
          : {}),
        ...(resolvedGradingSystemId !== undefined
          ? { grading_system_id: resolvedGradingSystemId }
          : {}),
        ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
      },
      include: {
        grading_system: true,
      },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_UPDATED',
      `Updated academic institution '${updated.school_name}' (${updated.school_code || 'N/A'})`,
    );

    await this.cacheService.delPattern('settings:schools_list:');
    this.eventsGateway.emitToAll('school:updated', updated);

    return updated;
  }

  // 4. Archive a school institution (replaces hard delete to preserve records)
  async deleteSchool(userId: number, id: number) {
    const existing = await this.prisma.school.findUnique({
      where: { school_id: id },
      include: {
        scholar_profiles: { select: { profile_id: true }, take: 1 },
      },
    });

    if (!existing) {
      throw new NotFoundException(`School with ID ${id} not found.`);
    }

    if (existing.archived_at) {
      return {
        message: `School '${existing.school_name}' is already archived.`,
        school: existing,
      };
    }

    // Always archive instead of hard deleting so scholar/grade records
    // referencing this school remain intact.
    const archived = await this.prisma.school.update({
      where: { school_id: id },
      data: {
        archived_at: new Date(),
        archived_by_user_id: userId,
        archive_reason: 'SCHOOL_CLOSED',
        is_active: false,
      },
      include: { grading_system: true },
    });

    await this.auditService.log(
      userId,
      'SCHOOL_ARCHIVED',
      `Archived school '${existing.school_name}' (${existing.school_code || 'N/A'}). Scholars linked: ${existing.scholar_profiles.length > 0 ? 'yes' : 'none'}.`,
    );

    await this.cacheService.delPattern('settings:schools_list:');
    this.eventsGateway.emitToAll('school:deleted', { school_id: id });

    return {
      message: `School '${existing.school_name}' has been archived.`,
      school: archived,
    };
  }

  /**
   * Returns active Grantor and Coordinator email contacts for applicant/scholar inquiries.
   */
  async getStaffContacts() {
    return this.cacheService.wrap(
      'settings:staff_contacts',
      async () => {
        const [grantorUser, coordinatorUser] =
          typeof (this.prisma as any).user?.findFirst === 'function'
            ? await Promise.all([
                this.prisma.user.findFirst({
                  where: { role: 'GRANTOR', is_active: true },
                  orderBy: { user_id: 'asc' },
                  select: { email: true },
                }),
                this.prisma.user.findFirst({
                  where: { role: 'COORDINATOR', is_active: true },
                  orderBy: { user_id: 'asc' },
                  select: { email: true },
                }),
              ])
            : [null, null];

        return {
          grantor_email: grantorUser?.email || 'grantor@viascholar.com',
          coordinator_email:
            coordinatorUser?.email || 'coordinator@viascholar.com',
        };
      },
      5 * 60 * 1000,
    );
  }
}
