import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ExplainChartDto } from './dto/analytics.dto.js';
import type { YearLevelBreakdownItem } from './analytics.service.js';

@Injectable()
export class AnalyticsAiService {
  private readonly logger = new Logger(AnalyticsAiService.name);

  constructor(private readonly configService: ConfigService) {}

  /**
   * LLM Chart & Metric Explanation Service.
   * Generates structured narrative explanations with Gemini API (or plain-English heuristic fallback).
   */
  async explainChartWithAi(dto: ExplainChartDto) {
    const geminiApiKey =
      this.configService.get<string>('GEMINI_API_KEY') ||
      process.env.GEMINI_API_KEY;

    if (geminiApiKey) {
      try {
        const prompt = `You are a helpful scholarship advisor for ViaScholar (CRDC Scholarship Program).
Your role is to explain scholarship financial disbursements and academic progress to coordinators and grantors in clear, simple everyday English.

Chart or Metric: ${dto.title || dto.chartType}
Category / Group: ${dto.category || 'All Scholars'}
Metrics & Data: ${JSON.stringify(dto.metrics, null, 2)}
${dto.dataPoints ? `Sample Data Points: ${JSON.stringify(dto.dataPoints.slice(0, 10), null, 2)}` : ''}

CRITICAL GUIDELINES:
1. Speak in friendly, plain English. Do NOT use mathematical jargon like standard deviation, variance, quartiles, or Greek symbols.
2. Focus strictly on current descriptive status: how many scholars are disbursed vs undisbursed, missing requirements (grades, enrollment), or graduating (or, if metrics.isHistoricalTerm is true, refer to the selected term in past tense and distinguish graduated scholars from active graduating cohorts).
3. NEVER mention or show time-series trends, forecasting, or historical drift — coordinators and grantors do NOT include trends in their reports.
4. Provide practical next steps for coordinator requirement collection and grantor funding allocation.

Return ONLY a JSON object with this exact structure (no markdown formatting, no code blocks):
{
  "summary": "2-3 short, clear sentences summarizing what this data shows in simple terms.",
  "statisticalInterpretation": "A simple paragraph explaining what the numbers mean for this semester's operations without mathematical jargon or trends.",
  "recommendations": ["Clear next step or action 1", "Clear next step or action 2"],
  "keyHighlights": ["Key highlight or number 1", "Key highlight or number 2"]
}`;

        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
            }),
          },
        );

        if (response.ok) {
          const data = await response.json();
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            const cleanJson = text
              .replace(/```json/g, '')
              .replace(/```/g, '')
              .trim();
            const parsed = JSON.parse(cleanJson);
            return parsed;
          }
        }
      } catch (err) {
        this.logger.warn(
          `Gemini API explanation failed, falling back to heuristic explanation: ${err}`,
        );
      }
    }

    // Heuristic Fallback (plain language, non-technical, zero trends)
    return this.generateStatisticalHeuristicExplanation(dto);
  }

  /**
   * Plain-language heuristic engine when offline or no API key configured.
   */
  private generateStatisticalHeuristicExplanation(dto: ExplainChartDto) {
    if (dto.chartType === 'FINANCIAL_DISBURSEMENT_SUMMARY') {
      const m = dto.metrics || {};
      const isHistoricalTerm = Boolean(m.isHistoricalTerm);
      const disbursedPct = Number(m.disbursedPercent || 0);
      const undisbursedPct = Number(m.undisbursedPercent || 0);
      const disbursedCount = Number(m.disbursedCount || 0);
      const undisbursedCount = Number(m.undisbursedCount || 0);
      const totalAssessment = Number(m.totalSemesterAssessment || 0);
      const totalDisbursed = Number(m.totalDisbursedAmount || 0);
      const totalPending = Number(m.totalPendingAmount || 0);

      if (isHistoricalTerm) {
        return {
          summary: `${disbursedPct}% of scholars (${disbursedCount}) received their semester disbursement, while ${undisbursedPct}% (${undisbursedCount}) had no recorded disbursement for this term.`,
          statisticalInterpretation: `Out of the ₱${totalAssessment.toLocaleString()} assessed for this historical term, ₱${totalDisbursed.toLocaleString()} was disbursed to scholars or schools, leaving ₱${totalPending.toLocaleString()} undisbursed or unrecorded.`,
          recommendations: [
            'Reconcile any unrecorded historical disbursements against archived SOA and Official Receipt records.',
            'Review undisbursed scholar accounts to confirm whether scholars withdrew or became ineligible prior to release.',
          ],
          keyHighlights: [
            `Disbursed Scholars: ${disbursedPct}% (${disbursedCount})`,
            `Undisbursed Scholars: ${undisbursedPct}% (${undisbursedCount})`,
            `Total Disbursed: ₱${totalDisbursed.toLocaleString()}`,
            `Undisbursed Balance: ₱${totalPending.toLocaleString()}`,
          ],
        };
      }

      return {
        summary: `${disbursedPct}% of scholars (${disbursedCount}) have received their semester disbursement, while ${undisbursedPct}% (${undisbursedCount}) are waiting for funds release.`,
        statisticalInterpretation: `Out of the total ₱${totalAssessment.toLocaleString()} needed for this semester, ₱${totalDisbursed.toLocaleString()} has already been released to scholars or schools. The remaining ₱${totalPending.toLocaleString()} is queued for grantor authorization or awaiting delayed SOA submissions from scholars who missed the initial deadline.`,
        recommendations: [
          'Group all verified SOAs into the current batch for grantor endorsement.',
          'Send follow-up reminders to scholars who submitted late so their disbursements can be prepared in the next cycle.',
        ],
        keyHighlights: [
          `Disbursed Scholars: ${disbursedPct}% (${disbursedCount})`,
          `Undisbursed Scholars: ${undisbursedPct}% (${undisbursedCount})`,
          `Funds Disbursed: ₱${totalDisbursed.toLocaleString()}`,
          `Pending Imbursement: ₱${totalPending.toLocaleString()}`,
        ],
      };
    }

    if (dto.chartType === 'ACADEMIC_COMPLIANCE_SUMMARY') {
      const m = dto.metrics || {};
      const isHistoricalTerm = Boolean(m.isHistoricalTerm);
      const unsubmittedGradesPct = Number(m.unsubmittedGradesPercent || 0);
      const unsubmittedGradesCount = Number(m.unsubmittedGradesCount || 0);
      const notEnrolledPct = Number(m.notEnrolledPercent || 0);
      const notEnrolledCount = Number(m.notEnrolledCount || 0);
      const graduatingPct = Number(m.graduatingPercent || 0);
      const graduatingCount = Number(m.graduatingCount || 0);

      if (isHistoricalTerm) {
        const graduatedPct = Number(m.graduatedPercent ?? graduatingPct);
        const graduatedCount = Number(m.graduatedCount ?? graduatingCount);

        return {
          summary: `${notEnrolledPct}% of scholars had no enrollment record on file, ${unsubmittedGradesPct}% had missing grade records, and ${graduatedPct}% graduated during this term.`,
          statisticalInterpretation: `Historical academic snapshots capture verified enrollment, grade reports, and finalized graduation outcomes archived for the selected school year.`,
          recommendations: [
            'Audit missing historical COR and grade report records if legacy documents still need archival encoding.',
            'Verify that all graduating seniors from this cohort have their GRADUATED alumni status recorded.',
          ],
          keyHighlights: [
            `Missing Grade Records: ${unsubmittedGradesPct}% (${unsubmittedGradesCount} scholars)`,
            `No Enrollment Record: ${notEnrolledPct}% (${notEnrolledCount} scholars)`,
            `Graduated Scholars: ${graduatedPct}% (${graduatedCount} scholars)`,
          ],
        };
      }

      return {
        summary: `${notEnrolledPct}% of scholars have not yet enrolled, ${unsubmittedGradesPct}% have pending grade submissions, and ${graduatingPct}% are in their graduating year.`,
        statisticalInterpretation: `Academic tracking ensures scholars maintain active enrollment and submit required proof of grades before funding. Scholars with unsubmitted grades or missing enrollment records cannot receive term disbursements until their documents are verified.`,
        recommendations: [
          'Follow up with scholars who have not submitted their Certificate of Registration (COR).',
          'Coordinate with the registrar or scholars regarding missing official grade reports.',
          'Review the graduating cohort to prepare for graduation clearances and diploma tracking.',
        ],
        keyHighlights: [
          `Unsubmitted Grades: ${unsubmittedGradesPct}% (${unsubmittedGradesCount} scholars)`,
          `Not Enrolled Yet: ${notEnrolledPct}% (${notEnrolledCount} scholars)`,
          `Graduating Scholars: ${graduatingPct}% (${graduatingCount} scholars)`,
        ],
      };
    }

    if (dto.chartType === 'ACADEMIC_STANDING') {
      const m = dto.metrics || {};
      const goodCount = Number(m.goodStandingCount || 0);
      const probCount = Number(m.probationCount || 0);
      const flaggedCount = Number(m.flaggedCount || 0);
      const complianceRate = Number(m.complianceRate || 0);

      return {
        summary: `${complianceRate}% of scholars meet the required grade retention criteria, with ${goodCount} in good standing.`,
        statisticalInterpretation: `Scholars in good standing continue receiving regular tuition assistance. Scholars on watch (${probCount}) or at risk (${flaggedCount}) receive additional academic support and counseling to recover their standing.`,
        recommendations: [
          'Schedule mentoring sessions for scholars on academic probation.',
          'Recognize scholars in good standing for their consistent performance.',
        ],
        keyHighlights: [
          `Meeting Retention Mark: ${complianceRate}%`,
          `Good Standing: ${goodCount}`,
          `On Watch / Probation: ${probCount}`,
          `At Risk: ${flaggedCount}`,
        ],
      };
    }

    if (dto.chartType === 'YEAR_LEVEL_DISTRIBUTION') {
      const m = dto.metrics || {};
      const list = (m.yearLevelBreakdown as YearLevelBreakdownItem[]) || [];

      return {
        summary: `The scholarship cohort is distributed across academic year levels from 1st Year through 6th Year.`,
        statisticalInterpretation: `Tracking year levels provides clear visibility into student progression and the volume of scholars approaching graduation. This assists the coordinator and grantor in forecasting future scholarship slot turnover.`,
        recommendations: [
          'Ensure upper-year scholars receive guidance for on-the-job training and graduation requirements.',
          'Plan upcoming recruitment intake based on the graduating cohort size.',
        ],
        keyHighlights: list.map(
          (item) => `${item.label}: ${item.count} (${item.pct}%)`,
        ),
      };
    }

    return {
      summary:
        'Descriptive summary of scholarship operational metrics for the current semester.',
      statisticalInterpretation:
        'This report summarizes current scholar performance, enrollment status, and funding release without time-series forecasting.',
      recommendations: [
        'Monitor document submissions regularly.',
        'Review pending items before the upcoming disbursement cycle.',
      ],
      keyHighlights: ['Status: Active Semester Report'],
    };
  }
}
