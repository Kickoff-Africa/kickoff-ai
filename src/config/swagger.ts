import swaggerJsdoc from 'swagger-jsdoc';

const baseUrl = process.env.SWAGGER_BASE_URL ?? 'https://api-faan.kickoff.africa';

const servers = [{ url: baseUrl, description: 'Production' }];

if (process.env.NODE_ENV !== 'production') {
  servers.push({ url: process.env.APP_URL ?? 'http://localhost:3000', description: 'Local development' });
}

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'KickoffAI API',
      version: '1.0.0',
      description:
        'Internal AI chat backend for Kickoff Africa. Org members authenticate via magic link, consume Claude-powered chat within a metered access window, and admins govern users and extensions.',
      contact: {
        name: 'Kickoff Africa',
        email: 'work@kickoff.africa',
      },
    },
    servers,
    tags: [
      { name: 'Flights', description: 'Flight picture dashboard: arrivals and departures at Lagos, Abuja and Owerri (Flightradar24). Public: no API key or token needed.' },
      { name: 'Analytics', description: 'FAAN Assist dashboard metrics. Public: no API key or token needed.' },
      { name: 'Partner API', description: 'For partner services. Needs an API key (X-API-Key header) and is rate limited per key.' },
      { name: 'Partner Account', description: 'Invited partners sign in with an emailed code, then create and revoke their own API keys.' },
      { name: 'API Keys', description: 'Admin: create, list, update and revoke API keys for the Partner API.' },
    ],
    components: {
      securitySchemes: {
        apiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'API key issued by an admin via POST /admin/api-keys',
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'JWT issued by POST /auth/verify after magic-link authentication',
        },
      },

      parameters: {
        AnalyticsRange: {
          in: 'query', name: 'range',
          schema: { type: 'string', enum: ['today', 'yesterday', '7d', '30d'], default: '7d' },
          description: 'Preset period (Africa/Lagos days). Ignored when `from`/`to` are given.',
        },
        AnalyticsFrom: {
          in: 'query', name: 'from',
          schema: { type: 'string', format: 'date', example: '2026-12-10' },
          description: 'First day, inclusive (YYYY-MM-DD, Africa/Lagos). Overrides `range`. Max span 366 days.',
        },
        AnalyticsTo: {
          in: 'query', name: 'to',
          schema: { type: 'string', format: 'date', example: '2026-12-16' },
          description: 'Last day, inclusive. Defaults to `from`.',
        },
        AnalyticsCategory: {
          in: 'query', name: 'category',
          schema: { $ref: '#/components/schemas/EnquiryCategory' },
          description: 'Only count this enquiry category. Omit (or `all`) for every category.',
        },
        AnalyticsQuestionLimit: {
          in: 'query', name: 'limit',
          schema: { type: 'integer', default: 10, minimum: 1, maximum: 50 },
          description: 'Maximum number of questions to return.',
        },
        AnalyticsInteractionStatus: {
          in: 'query', name: 'status',
          schema: { type: 'string', enum: ['all', 'successful', 'fallback', 'cancelled'], default: 'all' },
        },
        AnalyticsInteractionSearch: {
          in: 'query', name: 'search',
          schema: { type: 'string' },
          description: 'Case-insensitive match against part of the interaction ID or the category.',
        },
        AnalyticsPage: {
          in: 'query', name: 'page',
          schema: { type: 'integer', default: 1, minimum: 1 },
        },
        AnalyticsPageSize: {
          in: 'query', name: 'limit',
          schema: { type: 'integer', default: 20, minimum: 1, maximum: 100 },
          description: 'Rows per page.',
        },
      },
      schemas: {
        FlightsAirport: {
          type: 'object',
          properties: {
            code: { type: 'string', example: 'LOS' },
            name: { type: 'string', example: 'Murtala Muhammed International Airport' },
            city: { type: 'string', example: 'Lagos' },
          },
        },
        FlightsStatus: {
          type: 'object',
          properties: {
            connected: { type: 'boolean', example: true },
            source: { type: 'string', example: 'Flightradar24' },
            airports: { type: 'array', items: { $ref: '#/components/schemas/FlightsAirport' } },
          },
        },
        FlightsCounts: {
          type: 'object',
          properties: {
            flights: { type: 'integer' }, arrivals: { type: 'integer' }, departures: { type: 'integer' },
            not_departed: { type: 'integer' }, airborne: { type: 'integer' }, landed: { type: 'integer' },
          },
        },
        FlightsRange: {
          type: 'object',
          properties: {
            from: { type: 'string', format: 'date' }, to: { type: 'string', format: 'date' },
            days: { type: 'integer' }, timezone: { type: 'string', example: 'Africa/Lagos' },
          },
        },
        FlightsSummary: {
          type: 'object',
          properties: {
            range: { $ref: '#/components/schemas/FlightsRange' },
            generated_at: { type: 'string', format: 'date-time' },
            truncated: { type: 'boolean', description: 'True if the provider result cap was hit, so counts may be low.' },
            totals: { $ref: '#/components/schemas/FlightsCounts' },
            by_airport: {
              type: 'array',
              items: {
                allOf: [
                  { $ref: '#/components/schemas/FlightsAirport' },
                  { $ref: '#/components/schemas/FlightsCounts' },
                ],
              },
            },
            by_day: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  date: { type: 'string', format: 'date' },
                  arrivals: { type: 'integer' }, departures: { type: 'integer' },
                },
              },
            },
          },
        },
        FlightsFlight: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            airport: { type: 'string', enum: ['LOS', 'ABV', 'QOW'] },
            direction: { type: 'string', enum: ['arrival', 'departure'], description: 'Relative to `airport`.' },
            flight_number: { type: 'string', nullable: true, example: 'P4 7134' },
            airline: { type: 'string', nullable: true, example: 'Air Peace' },
            origin: { type: 'object', properties: { code: { type: 'string', nullable: true, example: 'LOS' }, city: { type: 'string', example: 'Lagos' } } },
            destination: { type: 'object', properties: { code: { type: 'string', nullable: true, example: 'ABV' }, city: { type: 'string', example: 'Abuja' } } },
            status: { type: 'string', enum: ['not_departed', 'airborne', 'landed'] },
            takeoff_at: { type: 'string', format: 'date-time', nullable: true },
            landed_at: { type: 'string', format: 'date-time', nullable: true },
            first_seen_at: { type: 'string', format: 'date-time', nullable: true },
            aircraft_type: { type: 'string', nullable: true, example: 'B738' },
            registration: { type: 'string', nullable: true, example: '5N-BXY' },
          },
        },
        FlightsFeed: {
          type: 'object',
          properties: {
            range: { $ref: '#/components/schemas/FlightsRange' },
            generated_at: { type: 'string', format: 'date-time' },
            truncated: { type: 'boolean' },
            data: { type: 'array', items: { $ref: '#/components/schemas/FlightsFlight' } },
            page: { type: 'integer' }, page_size: { type: 'integer' }, total: { type: 'integer' },
          },
        },
        FlightsDashboard: {
          type: 'object',
          properties: {
            status: { $ref: '#/components/schemas/FlightsStatus' },
            summary: { $ref: '#/components/schemas/FlightsSummary' },
            feed: { $ref: '#/components/schemas/FlightsFeed' },
          },
        },
        EnquiryCategory: {
          type: 'string',
          enum: [
            'Flight information', 'Lost & found', 'Baggage', 'Parking & transport',
            'Facilities & cleanliness', 'Special assistance', 'Security screening',
            'Staff conduct', 'Charges & refunds', 'Other',
          ],
        },
        AnalyticsMetric: {
          type: 'object',
          properties: {
            value: { type: 'number', nullable: true, description: 'Null means no data ("Unavailable").', example: 50 },
            previous: { type: 'number', nullable: true, description: 'Same metric for the previous period of equal length.', example: 70 },
            change_pct: { type: 'number', nullable: true, description: 'Percentage change vs previous; null when previous is 0 or missing.', example: -28.6 },
          },
        },
        AnalyticsCountShare: {
          type: 'object',
          properties: {
            count: { type: 'integer', example: 38 },
            percentage: { type: 'number', nullable: true, description: '0-100, one decimal; null when there are no interactions.', example: 76 },
          },
        },
        AnalyticsStatus: {
          type: 'object',
          properties: {
            connected: { type: 'boolean', example: true },
            total_interactions: { type: 'integer', example: 1284 },
            last_interaction_at: { type: 'string', format: 'date-time', nullable: true },
          },
        },
        AnalyticsOverview: {
          type: 'object',
          properties: {
            range: {
              type: 'object',
              properties: {
                from: { type: 'string', format: 'date', example: '2026-12-10' },
                to: { type: 'string', format: 'date', example: '2026-12-16' },
                days: { type: 'integer', example: 7 },
              },
            },
            previous_range: {
              type: 'object',
              properties: {
                from: { type: 'string', format: 'date', example: '2026-12-03' },
                to: { type: 'string', format: 'date', example: '2026-12-09' },
              },
            },
            category: { allOf: [{ $ref: '#/components/schemas/EnquiryCategory' }], nullable: true },
            metrics: {
              type: 'object',
              properties: {
                ai_interactions: { $ref: '#/components/schemas/AnalyticsMetric' },
                unique_users: { $ref: '#/components/schemas/AnalyticsMetric' },
                successful_responses: { $ref: '#/components/schemas/AnalyticsMetric' },
                fallback_responses: { $ref: '#/components/schemas/AnalyticsMetric' },
                avg_response_time_ms: { $ref: '#/components/schemas/AnalyticsMetric' },
              },
            },
          },
        },
        AnalyticsTrend: {
          type: 'object',
          properties: {
            granularity: { type: 'string', enum: ['day', 'hour'], description: '"hour" when the range is a single day.' },
            timezone: { type: 'string', example: 'Africa/Lagos' },
            points: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  bucket: { type: 'string', description: 'YYYY-MM-DD, or YYYY-MM-DDTHH:mm (Lagos time) for hourly.', example: '2026-12-10' },
                  interactions: { type: 'integer', example: 9 },
                  unique_users: { type: 'integer', example: 9 },
                },
              },
            },
          },
        },
        AnalyticsResponsePerformance: {
          type: 'object',
          properties: {
            total: { type: 'integer', example: 50 },
            successful: { $ref: '#/components/schemas/AnalyticsCountShare' },
            fallback: { $ref: '#/components/schemas/AnalyticsCountShare' },
            cancelled: { $ref: '#/components/schemas/AnalyticsCountShare' },
          },
        },
        AnalyticsQuestion: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'One representative wording; emails/phone numbers scrubbed; max 500 chars.', example: 'Where are the toilets?' },
            count: { type: 'integer', example: 7 },
            category: { $ref: '#/components/schemas/EnquiryCategory' },
            last_asked_at: { type: 'string', format: 'date-time' },
          },
        },
        AnalyticsEngagement: {
          type: 'object',
          properties: {
            unique_users: { type: 'integer', example: 22 },
            interactions_per_user: { type: 'number', nullable: true, example: 2.27 },
            successful_responses: { $ref: '#/components/schemas/AnalyticsCountShare' },
            avg_response_time_ms: { type: 'integer', nullable: true, example: 2876 },
          },
        },
        AnalyticsCategories: {
          type: 'object',
          properties: {
            total: { type: 'integer', example: 50 },
            categories: {
              type: 'array',
              description: 'All 10 categories, sorted by count descending.',
              items: {
                type: 'object',
                properties: {
                  category: { $ref: '#/components/schemas/EnquiryCategory' },
                  count: { type: 'integer', example: 11 },
                  percentage: { type: 'number', nullable: true, example: 22 },
                },
              },
            },
            options: {
              type: 'array',
              description: 'Full category list in dropdown order.',
              items: { $ref: '#/components/schemas/EnquiryCategory' },
            },
          },
        },
        AnalyticsInteraction: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            created_at: { type: 'string', format: 'date-time' },
            category: { $ref: '#/components/schemas/EnquiryCategory' },
            response_status: { type: 'string', enum: ['successful', 'fallback', 'cancelled'] },
            response_time_ms: { type: 'integer', example: 1110 },
            channel: { type: 'string', enum: ['web', 'whatsapp'] },
          },
        },
        AnalyticsInteractions: {
          type: 'object',
          properties: {
            data: { type: 'array', items: { $ref: '#/components/schemas/AnalyticsInteraction' } },
            page: { type: 'integer', example: 1 },
            page_size: { type: 'integer', example: 20 },
            total: { type: 'integer', description: 'Matching rows across all pages.', example: 120 },
          },
        },
        AnalyticsDashboard: {
          type: 'object',
          properties: {
            generated_at: { type: 'string', format: 'date-time' },
            status: { $ref: '#/components/schemas/AnalyticsStatus' },
            overview: { $ref: '#/components/schemas/AnalyticsOverview' },
            trend: { $ref: '#/components/schemas/AnalyticsTrend' },
            response_performance: { $ref: '#/components/schemas/AnalyticsResponsePerformance' },
            frequently_asked_questions: { type: 'array', items: { $ref: '#/components/schemas/AnalyticsQuestion' } },
            unanswered_questions: { type: 'array', items: { $ref: '#/components/schemas/AnalyticsQuestion' } },
            user_engagement: { $ref: '#/components/schemas/AnalyticsEngagement' },
            categories: { $ref: '#/components/schemas/AnalyticsCategories' },
            interactions: { $ref: '#/components/schemas/AnalyticsInteractions' },
          },
        },
        Error: {
          type: 'object',
          properties: {
            error: { type: 'string', example: 'Internal server error' },
          },
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email' },
            role: { type: 'string', enum: ['user', 'admin'] },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        Conversation: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            title: { type: 'string', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
            last_message_at: { type: 'string', format: 'date-time', nullable: true },
          },
        },
        Message: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            role: { type: 'string', enum: ['user', 'assistant'] },
            content: {
              type: 'string',
              description: 'For user messages: the original prompt text. For assistant messages: the AI response.',
            },
            attachment_url: {
              type: 'string',
              nullable: true,
              description: 'Cloudinary URL of the uploaded file or image, if any.',
              example: 'https://res.cloudinary.com/kickoff/image/upload/v1/kickoff-ai/attachments/report.pdf',
            },
            attachment_type: {
              type: 'string',
              nullable: true,
              enum: ['image', 'pdf', 'text', null],
              description: 'Type of the attached file.',
            },
            attachment_name: {
              type: 'string',
              nullable: true,
              description: 'Original filename of the attachment.',
              example: 'q3-report.pdf',
            },
            model_used: { type: 'string', nullable: true, example: 'gpt-oss:120b-cloud' },
            tokens_used: { type: 'integer', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        ExtensionRequest: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            user_id: { type: 'string', format: 'uuid' },
            requested_tokens: { type: 'integer', enum: [50000, 100000, 150000] },
            status: { type: 'string', enum: ['pending', 'approved', 'denied'] },
            reviewed_by: { type: 'string', format: 'uuid', nullable: true },
            reviewed_at: { type: 'string', format: 'date-time', nullable: true },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        AccessStatus: {
          type: 'object',
          properties: {
            tokens_used: { type: 'number' },
            total_allowed: { type: 'number' },
            tokens_remaining: { type: 'number' },
            window_start: { type: 'string', format: 'date-time' },
            window_expires_at: { type: 'string', format: 'date-time' },
          },
        },
      },
    },
    security: [{ bearerAuth: [] }],
  },
  apis: ['./src/routes/*.ts'],
};

const fullSpec = swaggerJsdoc(options) as any;

const PARTNER_PREFIX = '/partner/';
const isPartnerPath = (path: string): boolean => path.startsWith(PARTNER_PREFIX);

const withPaths = (keep: (path: string) => boolean) =>
  Object.fromEntries(Object.entries(fullSpec.paths ?? {}).filter(([path]) => keep(path)));

// Main docs (/reference, /docs): everything except the partner endpoints.
export const swaggerSpec = {
  ...fullSpec,
  paths: withPaths((p) => !isPartnerPath(p)),
  tags: (fullSpec.tags ?? []).filter((t: { name: string }) => !['Partner API', 'Partner Account'].includes(t.name)),
};

// Partner docs (/partner/docs): only the partner endpoints, with just the API key scheme.
export const partnerSwaggerSpec = {
  openapi: fullSpec.openapi,
  info: {
    title: 'FAAN Assist Partner API',
    version: '1.0.0',
    description:
      'Flight data for partner services. Every request needs an API key in the `X-API-Key` header (or `Authorization: Bearer <key>`) and is rate limited per key. Each response carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers; going over the limit returns `429` with `Retry-After`.',
    contact: fullSpec.info?.contact,
  },
  servers: fullSpec.servers,
  tags: (fullSpec.tags ?? []).filter((t: { name: string }) => ['Partner API', 'Partner Account'].includes(t.name)),
  paths: withPaths(isPartnerPath),
  components: { securitySchemes: { apiKeyAuth: fullSpec.components.securitySchemes.apiKeyAuth, bearerAuth: fullSpec.components.securitySchemes.bearerAuth } },
  security: [{ apiKeyAuth: [] }],
};
