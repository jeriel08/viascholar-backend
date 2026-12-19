import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { AnalyticsAiService } from './analytics-ai.service.js';
import { ExplainChartDto } from './dto/analytics.dto.js';

const createConfigMock = () => ({ get: vi.fn() });

const makeExplainDto = (overrides: Record<string, unknown> = {}) =>
  ({
    chartType: 'FINANCIAL_DISBURSEMENT_SUMMARY',
    title: 'Disbursement Chart',
    category: 'All Scholars',
    metrics: {},
    ...overrides,
  }) as ExplainChartDto;

type HeuristicResult = {
  summary: string;
  statisticalInterpretation: string;
  recommendations: string[];
  keyHighlights: string[];
};

const makeFetchResponse = (ok: boolean, body: unknown) =>
  ({ ok, json: () => Promise.resolve(body) }) as Response;

describe('AnalyticsAiService', () => {
  let service: AnalyticsAiService;
  let config: ReturnType<typeof createConfigMock>;

  beforeEach(async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    config = createConfigMock();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsAiService,
        { provide: ConfigService, useValue: config },
      ],
    }).compile();

    service = module.get<AnalyticsAiService>(AnalyticsAiService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.GEMINI_API_KEY;
  });

  const metrics = {
    disbursedPercent: 65,
    undisbursedPercent: 35,
    disbursedCount: 13,
    undisbursedCount: 7,
    totalSemesterAssessment: 130000,
    totalDisbursedAmount: 84500,
    totalPendingAmount: 45500,
  };

  it('parses a fenced Gemini JSON response when the API is configured', async () => {
    config.get.mockReturnValue('gemini-key');
    const fetchMock = vi.fn().mockResolvedValue(
      makeFetchResponse(true, {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: '```json\n{"summary": "S", "statisticalInterpretation": "I", "recommendations": ["R1"], "keyHighlights": ["H1"]}\n```',
                },
              ],
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = (await service.explainChartWithAi(
      makeExplainDto({ metrics, title: 'Disbursement' }),
    )) as HeuristicResult;

    expect(fetchMock).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=gemini-key',
      expect.objectContaining({ method: 'POST' }),
    );
    const bodyArg = fetchMock.mock.calls[0][1] as { body: string };
    const body = JSON.parse(bodyArg.body) as {
      contents: [{ parts: [{ text: string }] }];
    };
    expect(body.contents[0].parts[0].text).toContain('Disbursement');
    expect(body.contents[0].parts[0].text).toContain('"disbursedPercent": 65');
    expect(result).toEqual({
      summary: 'S',
      statisticalInterpretation: 'I',
      recommendations: ['R1'],
      keyHighlights: ['H1'],
    });
  });

  it('falls back to the heuristic when the Gemini response is not ok', async () => {
    config.get.mockReturnValue('gemini-key');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(makeFetchResponse(false, { error: 'denied' })),
    );

    const result = (await service.explainChartWithAi(
      makeExplainDto({ metrics }),
    )) as HeuristicResult;

    expect(result.summary).toContain('65% of scholars (13)');
  });

  it('falls back to the heuristic when fetch fails', async () => {
    config.get.mockReturnValue('gemini-key');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('network down')),
    );

    const result = (await service.explainChartWithAi(
      makeExplainDto({ metrics }),
    )) as HeuristicResult;

    expect(result.summary).toContain('65% of scholars (13)');
  });

  it('falls back to the heuristic when the model returns no text', async () => {
    config.get.mockReturnValue('gemini-key');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        makeFetchResponse(true, {
          candidates: [{ content: { parts: [] } }],
        }),
      ),
    );

    const result = (await service.explainChartWithAi(
      makeExplainDto({ metrics }),
    )) as HeuristicResult;

    expect(result.summary).toContain('65% of scholars (13)');
  });

  it('does not call fetch and uses the heuristic when no API key is configured', async () => {
    config.get.mockReturnValue(undefined);
    delete process.env.GEMINI_API_KEY;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = (await service.explainChartWithAi(
      makeExplainDto({ metrics }),
    )) as HeuristicResult;

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.summary).toContain('65% of scholars (13)');
  });

  it('builds a plain-English heuristic for the financial summary chart', () => {
    const result = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({ metrics }),
    );

    expect(result.summary).toBe(
      '65% of scholars (13) have received their semester disbursement, while 35% (7) are waiting for funds release.',
    );
    expect(result.statisticalInterpretation).toContain('₱130,000');
    expect(result.recommendations).toHaveLength(2);
    expect(result.keyHighlights).toEqual([
      'Disbursed Scholars: 65% (13)',
      'Undisbursed Scholars: 35% (7)',
      'Funds Disbursed: ₱84,500',
      'Pending Imbursement: ₱45,500',
    ]);
  });

  it('builds a plain-English heuristic for the academic compliance chart', () => {
    const result = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({
        chartType: 'ACADEMIC_COMPLIANCE_SUMMARY',
        metrics: {
          unsubmittedGradesPercent: 40,
          unsubmittedGradesCount: 8,
          notEnrolledPercent: 25,
          notEnrolledCount: 5,
          graduatingPercent: 10,
          graduatingCount: 2,
        },
      }),
    );

    expect(result.summary).toContain('25% of scholars have not yet enrolled');
    expect(result.recommendations).toHaveLength(3);
    expect(result.keyHighlights).toEqual([
      'Unsubmitted Grades: 40% (8 scholars)',
      'Not Enrolled Yet: 25% (5 scholars)',
      'Graduating Scholars: 10% (2 scholars)',
    ]);
  });

  it('builds a plain-English heuristic for the academic compliance chart in historical mode', () => {
    const heuristic = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({
        chartType: 'ACADEMIC_COMPLIANCE_SUMMARY',
        metrics: {
          isHistoricalTerm: true,
          unsubmittedGradesPercent: 50,
          unsubmittedGradesCount: 1,
          notEnrolledPercent: 0,
          notEnrolledCount: 0,
          graduatingPercent: 100,
          graduatingCount: 2,
          graduatedPercent: 50,
          graduatedCount: 1,
        },
      }),
    );

    expect(heuristic.summary).toContain('graduated during this term');
    expect(heuristic.keyHighlights).toEqual([
      'Missing Grade Records: 50% (1 scholars)',
      'No Enrollment Record: 0% (0 scholars)',
      'Graduated Scholars: 50% (1 scholars)',
    ]);
  });

  it('builds a plain-English heuristic for the academic standing chart', () => {
    const result = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({
        chartType: 'ACADEMIC_STANDING',
        metrics: {
          goodStandingCount: 15,
          probationCount: 2,
          flaggedCount: 3,
          complianceRate: 75,
        },
      }),
    );

    expect(result.summary).toContain(
      '75% of scholars meet the required grade retention',
    );
    expect(result.keyHighlights).toEqual([
      'Meeting Retention Mark: 75%',
      'Good Standing: 15',
      'On Watch / Probation: 2',
      'At Risk: 3',
    ]);
  });

  it('builds a plain-English heuristic for the year level distribution chart', () => {
    const yearLevelBreakdown = [
      { yearLevel: 1, label: '1st Year', count: 6, pct: 30 },
      { yearLevel: 4, label: '4th Year', count: 2, pct: 10 },
      { yearLevel: 6, label: '6th Year', count: 1, pct: 5 },
    ];

    const result = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({
        chartType: 'YEAR_LEVEL_DISTRIBUTION',
        metrics: { yearLevelBreakdown },
      }),
    );

    expect(result.keyHighlights).toEqual([
      '1st Year: 6 (30%)',
      '4th Year: 2 (10%)',
      '6th Year: 1 (5%)',
    ]);
  });

  it('returns the generic heuristic for an unknown chart type', () => {
    const result = service['generateStatisticalHeuristicExplanation'](
      makeExplainDto({ chartType: 'UNKNOWN_CHART' }),
    );

    expect(result.summary).toBe(
      'Descriptive summary of scholarship operational metrics for the current semester.',
    );
    expect(result.keyHighlights).toEqual(['Status: Active Semester Report']);
  });
});
