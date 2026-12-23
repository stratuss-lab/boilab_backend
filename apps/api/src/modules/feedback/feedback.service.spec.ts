import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { UserContextService } from '@app/auth/user-context.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { FeedbackService } from './feedback.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };

const AUTH = {
  sub: 's',
  groups: [],
  tokenUse: 'access',
  claims: { iss: 'i' },
} as AuthUser;

function feedbackRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'f1',
    book_id: 'b1',
    book_title: 'The Book',
    book_slug: 'the-book',
    version_label: '1.0',
    issue_type: 'TYPO',
    status: 'SUBMITTED',
    locator: { href: 'ch1.xhtml' },
    selected_text: 'teh',
    comment: null,
    suggested_correction: 'the',
    submitted_at: new Date('2026-01-01T00:00:00Z'),
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

interface Options {
  published?: boolean;
  versionExists?: boolean;
  categoryExists?: boolean;
  owned?: Record<string, unknown> | null;
}

function makeHarness(options: Options = {}) {
  const calls: string[] = [];
  const query = (sql: string): Promise<QueryResultLike> => {
    calls.push(sql);
    if (sql.includes('INSERT INTO app_database.idempotency_records')) {
      return Promise.resolve({ rows: [{ id: 'claim-1' }], rowCount: 1 });
    }
    if (sql.includes('UPDATE app_database.idempotency_records')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/FROM app_database\.feedback_categories\s+WHERE is_active/.test(sql)) {
      return Promise.resolve({
        rows: [{ code: 'TYPO', label: 'Typo', description: null, display_order: 1 }],
        rowCount: 1,
      });
    }
    if (/SELECT 1 FROM app_database\.books/.test(sql)) {
      const ok = options.published !== false;
      return Promise.resolve({ rows: ok ? [{}] : [], rowCount: ok ? 1 : 0 });
    }
    if (/FROM app_database\.book_versions WHERE book_id/.test(sql)) {
      const ok = options.versionExists !== false;
      return Promise.resolve({ rows: ok ? [{ id: 'v1' }] : [], rowCount: ok ? 1 : 0 });
    }
    if (/FROM app_database\.feedback_categories WHERE code/.test(sql)) {
      const ok = options.categoryExists !== false;
      return Promise.resolve({ rows: ok ? [{ id: 'c1' }] : [], rowCount: ok ? 1 : 0 });
    }
    if (/INSERT INTO app_database\.feedback\b/.test(sql) && /RETURNING id/.test(sql)) {
      return Promise.resolve({ rows: [{ id: 'f1' }], rowCount: 1 });
    }
    if (/INSERT INTO app_database\.feedback_status_history/.test(sql)) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/count\(\*\)::text AS total FROM app_database\.feedback/.test(sql)) {
      return Promise.resolve({ rows: [{ total: '1' }], rowCount: 1 });
    }
    if (/FROM app_database\.feedback_status_history\s+WHERE feedback_id/.test(sql)) {
      return Promise.resolve({
        rows: [
          {
            from_status: null,
            to_status: 'SUBMITTED',
            actor_type: 'USER',
            note: null,
            reason: null,
            created_at: new Date('2026-01-01T00:00:00Z'),
          },
        ],
        rowCount: 1,
      });
    }
    if (/FROM app_database\.feedback f\s+JOIN/.test(sql)) {
      // findOwnedRow uses "WHERE f.id = $1 AND f.user_id = $2"
      if (/WHERE f\.id = \$1 AND f\.user_id = \$2/.test(sql)) {
        const r = options.owned === undefined ? feedbackRow() : options.owned;
        return Promise.resolve({ rows: r ? [r] : [], rowCount: r ? 1 : 0 });
      }
      return Promise.resolve({ rows: [feedbackRow()], rowCount: 1 }); // listMine
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const database = {
    query: jest.fn(query),
    withTransaction: (op: (c: { query: typeof query }) => Promise<unknown>) =>
      op({ query }),
  } as unknown as DatabaseService;
  const userContext = {
    resolve: jest.fn().mockResolvedValue({ userId: 'u1' }),
  } as unknown as UserContextService;

  return { service: new FeedbackService(database, userContext, new IdempotencyService()), calls };
}

const BODY = {
  bookId: 'b1',
  bookVersion: '1.0',
  locator: { href: 'ch1.xhtml' },
  selectedText: 'teh',
  issueType: 'TYPO' as const,
  suggestedCorrection: 'the',
};

describe('FeedbackService', () => {
  it('lists active categories', async () => {
    const { service } = makeHarness();
    const res = await service.listCategories();
    expect(res.categories).toEqual([
      { code: 'TYPO', label: 'Typo', description: null, displayOrder: 1 },
    ]);
  });

  it('creates feedback and appends status history', async () => {
    const { service, calls } = makeHarness();
    const fb = await service.create(AUTH, BODY, 'test-key-1');
    expect(fb).toMatchObject({ id: 'f1', status: 'SUBMITTED', issueType: 'TYPO' });
    expect(calls[0]).toContain('INSERT INTO app_database.idempotency_records');
    expect(calls.at(-1)).toContain('UPDATE app_database.idempotency_records');
    const sql = calls.join('\n');
    expect(sql).toMatch(/INSERT INTO app_database\.feedback\b/);
    expect(sql).toMatch(/INSERT INTO app_database\.feedback_status_history/);
  });

  it('404s create for an unpublished book', async () => {
    const { service } = makeHarness({ published: false });
    await expect(service.create(AUTH, BODY, 'test-key-1')).rejects.toMatchObject({
      code: ErrorCodes.NotFound,
    });
  });

  it('422s create for an unknown version', async () => {
    const { service } = makeHarness({ versionExists: false });
    await expect(service.create(AUTH, BODY, 'test-key-1')).rejects.toMatchObject({
      code: ErrorCodes.ValidationFailed,
    });
  });

  it('422s create for an unknown category', async () => {
    const { service } = makeHarness({ categoryExists: false });
    await expect(service.create(AUTH, BODY, 'test-key-1')).rejects.toMatchObject({
      code: ErrorCodes.ValidationFailed,
    });
  });

  it('lists own feedback with a page envelope', async () => {
    const { service } = makeHarness();
    const res = await service.listMine(AUTH, { page: 1, limit: 20 });
    expect(res.page.total).toBe(1);
    expect(res.data[0].id).toBe('f1');
  });

  it('returns detail with status history', async () => {
    const { service } = makeHarness();
    const detail = await service.getMine(AUTH, 'f1');
    expect(detail.statusHistory[0]).toMatchObject({ toStatus: 'SUBMITTED', actorType: 'USER' });
    expect(detail.locator).toEqual({ href: 'ch1.xhtml' });
  });

  it('404s detail when not owned', async () => {
    const { service } = makeHarness({ owned: null });
    await expect(service.getMine(AUTH, 'f1')).rejects.toMatchObject({
      code: ErrorCodes.NotFound,
    });
  });
});
