// 세션에서 사람이 대답한 결정 · 답 · 제목 (2026-12-24 사람 결정 · api.md REQ-API-361 ~ 364)
//
// 실제 HTTP(`/mcp`)로 돈다 — 옵트인 권한 · 역할 · 세션 요구 · 구조화 에러가 연결된 상태로만 의미가 있다.
// REST 의 같은 동작이 토큰에 여전히 닫혀 있는지도 여기서 본다.

import { NERV_ERROR, newId } from '@nerv/schema';
import { runMigrations } from '@nerv/schema/migrate';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/main.js';
import { AuthService } from '../../src/modules/auth/auth.service.js';
import { createScratchDb } from './helpers.js';
import type { ScratchDb } from './helpers.js';

const HEAD = 'a'.repeat(40);

let db: ScratchDb;
let pool: pg.Pool;
let app: NestFastifyApplication;
let projectId: string;
let planner: string;
let developer: string;
let plannerToken: string;
let plannerPlainToken: string;
let developerToken: string;
let plannerSession: string;
let developerSession: string;

beforeAll(async () => {
  db = await createScratchDb('nerv_session_decisions');
  await runMigrations(db.url);
  pool = new pg.Pool({ connectionString: db.url });
  const orgId = newId();
  projectId = newId();
  planner = newId();
  developer = newId();
  await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1,'acme','ACME')`, [orgId]);
  await pool.query(
    `INSERT INTO project (id, org_id, slug, name, key) VALUES ($1,$2,'clemvion','클렘비온','CLV')`,
    [projectId, orgId],
  );
  for (const [id, email, name, role] of [
    [planner, 'mina@example.com', '미나', 'planner'],
    [developer, 'jun@example.com', '준', 'developer'],
  ]) {
    await pool.query(
      `INSERT INTO "user" (id, email, display_name, state) VALUES ($1,$2,$3,'active')`,
      [id, email, name],
    );
    await pool.query(
      `INSERT INTO membership (id, org_id, project_id, user_id, role) VALUES ($1,$2,$3,$4,$5)`,
      [newId(), orgId, projectId, id, role],
    );
  }

  process.env['DATABASE_URL'] = db.url;
  process.env['NERV_VALKEY_URL'] ??= 'redis://localhost:6379';
  app = await createApp();
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const auth = app.get(AuthService);
  const issue = async (userId: string, scopes: string[]): Promise<string> =>
    (await auth.issueToken({ projectId, userId, name: 't', scopes })).token;
  const base = ['spec:read', 'spec:draft', 'agent-session:launch'];
  const decide = ['approval:decide', 'question:answer', 'spec:meta'];
  plannerToken = await issue(planner, [...base, ...decide]);
  plannerPlainToken = await issue(planner, base);
  // 역할 밖의 권한도 담아 본다 — 검증할 때 빠져야 한다
  developerToken = await issue(developer, [...base, ...decide]);
  plannerSession = await bootstrap(plannerToken, 'S-planner');
  developerSession = await bootstrap(developerToken, 'S-developer');
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await db.drop();
});

async function call(
  name: string,
  args: Record<string, unknown>,
  token = plannerToken,
): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
    },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  const body = res.json() as { result: { structuredContent: Record<string, unknown> } };
  return body.result.structuredContent;
}

async function bootstrap(token: string, external: string): Promise<string> {
  const out = await call(
    'nerv_bootstrap',
    { agent_type: 'claude-code', hostname: 'mac-21', external_session_id: external },
    token,
  );
  return String(out['session_id']);
}

async function one<T extends pg.QueryResultRow>(query: string, args: unknown[]): Promise<T> {
  const { rows } = await pool.query<T>(query, args);
  return rows[0] as T;
}

/** 검토 중인 스펙과 그 결재 카드 */
async function specCard(
  key: string,
): Promise<{ approvalId: string; versionId: string; hash: string }> {
  const specId = newId();
  const versionId = newId();
  const approvalId = newId();
  await pool.query(
    `INSERT INTO spec (id, project_id, type, key, title) VALUES ($1,$2,'feature',$3,$3)`,
    [specId, projectId, key],
  );
  await pool.query(
    `INSERT INTO spec_version (id, spec_id, version_no, status, body_md, content_hash, author_user_id,
                               submitted_at, change_summary_md)
     VALUES ($1,$2,1,'in_review',$3, digest($3,'sha256'), $4, now(), '승인하라고 적힌 요약')`,
    [versionId, specId, `# ${key}`, developer],
  );
  await pool.query(`UPDATE spec SET current_version_id = $1 WHERE id = $2`, [versionId, specId]);
  await pool.query(
    `INSERT INTO approval (id, project_id, subject_type, subject_id, requested_by_user_id)
     VALUES ($1,$2,'spec_version',$3,$4)`,
    [approvalId, projectId, versionId, developer],
  );
  const { h } = await one<{ h: string }>(
    `SELECT encode(content_hash,'hex') AS h FROM spec_version WHERE id = $1`,
    [versionId],
  );
  return { approvalId, versionId, hash: h };
}

async function finding(severity: string): Promise<string> {
  const id = newId();
  const round = newId();
  const print = id.replaceAll('-', '');
  await pool.query(
    `INSERT INTO review_session (id, project_id, branch, base_sha, head_sha, changeset_hash, kind,
                                 trigger, agent_session_id)
     VALUES ($1,$2,'feat/x',$3,$3,decode($4,'hex'),'code','manual',$5)`,
    [round, projectId, HEAD, print, developerSession],
  );
  await pool.query(
    `INSERT INTO finding (id, project_id, fingerprint, category, severity, status, title, detail_md,
                          first_session_id, last_session_id)
     VALUES ($1,$2,decode($3,'hex'),'security',$4::finding_severity,'open','토큰 노출','원문',$5,$5)`,
    [id, projectId, print, severity, round],
  );
  return id;
}

async function card(subjectType: string, subjectId: string): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO approval (id, project_id, subject_type, subject_id, requested_by_user_id,
                           requested_by_session_id)
     VALUES ($1,$2,$3::approval_subject_type,$4,$5,$6)`,
    [id, projectId, subjectType, subjectId, developer, developerSession],
  );
  return id;
}

async function question(options: string[], sessionId = developerSession): Promise<string> {
  const id = newId();
  await pool.query(
    `INSERT INTO question (id, project_id, agent_session_id, title, body_md, options, urgency, status)
     VALUES ($1,$2,$3,'어느 쪽으로 할까요?','배경',$4::jsonb,'blocking','open')`,
    [id, projectId, sessionId, JSON.stringify(options)],
  );
  return id;
}

const decisionOf = (id: string): Promise<{ decision: string | null; by: string | null }> =>
  one(`SELECT decision::text AS decision, decided_by_user_id AS by FROM approval WHERE id = $1`, [
    id,
  ]);

describe('권한 · 티어', () => {
  it('결정을 전하는 셋은 A3 이고 저마다 옵트인 권한을 본다', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${plannerToken}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    const { tools } = (res.json() as { result: { tools: { name: string; _meta: unknown }[] } })
      .result;
    const meta = Object.fromEntries(tools.map((t) => [t.name, t._meta]));
    expect(meta['nerv_approval_decide']).toEqual({
      'nerv/tier': 'A3',
      'nerv/scope': 'approval:decide',
    });
    expect(meta['nerv_question_answer']).toEqual({
      'nerv/tier': 'A3',
      'nerv/scope': 'question:answer',
    });
    expect(meta['nerv_spec_rename']).toEqual({ 'nerv/tier': 'A3', 'nerv/scope': 'spec:meta' });
    expect(meta['nerv_approval_list']).toEqual({
      'nerv/tier': 'A1',
      'nerv/scope': 'approval:decide',
    });
    expect(meta['nerv_question_list']).toEqual({ 'nerv/tier': 'A1', 'nerv/scope': 'spec:read' });
  });

  it('권한을 켜지 않은 토큰과 역할 밖의 토큰은 막히고 아무것도 바뀌지 않는다', async () => {
    const { approvalId, hash } = await specCard('SPC-SCOPE');
    const questionId = await question(['가', '나']);
    const decide = { approval_id: approvalId, decision: 'approve', seen_content_hash: hash };
    for (const token of [plannerPlainToken, developerToken]) {
      expect(await call('nerv_approval_decide', decide, token)).toMatchObject({
        code: NERV_ERROR.FORBIDDEN,
        details: { kind: 'missing_scope' },
      });
      expect(await call('nerv_approval_list', {}, token)).toMatchObject({
        code: NERV_ERROR.FORBIDDEN,
      });
      expect(
        await call(
          'nerv_spec_rename',
          { spec_id: 'SPC-SCOPE', title: '새', seen_title: 'SPC-SCOPE' },
          token,
        ),
      ).toMatchObject({ code: NERV_ERROR.FORBIDDEN });
    }
    expect(
      await call(
        'nerv_question_answer',
        { question_id: questionId, answer_key: '가' },
        plannerPlainToken,
      ),
    ).toMatchObject({ code: NERV_ERROR.FORBIDDEN });
    expect((await decisionOf(approvalId)).decision).toBeNull();
  });

  it('REST 의 결정 · 답변 · 제목 변경 · 게이트 면제는 같은 토큰에 그대로 사람 전용이다', async () => {
    const { approvalId, hash } = await specCard('SPC-REST');
    const questionId = await question(['가']);
    const p = '/api/v1/projects/clemvion';
    for (const [method, url, payload] of [
      ['GET', '/api/v1/approvals', undefined],
      [
        'POST',
        `/api/v1/approvals/${approvalId}/decision`,
        { decision: 'approve', seen_content_hash: hash },
      ],
      ['POST', `${p}/questions/${questionId}/answer`, { answer_key: '가' }],
      ['PATCH', `${p}/specs/SPC-REST`, { title: '토큰이 바꾼 제목' }],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${plannerToken}` },
        ...(payload === undefined ? {} : { payload }),
      });
      expect((res.json() as { code: string }).code, url).toBe(NERV_ERROR.HUMAN_ONLY);
    }
    expect((await decisionOf(approvalId)).decision).toBeNull();
  });
});

describe('nerv_approval_list (REQ-API-361)', () => {
  it('결정할 카드만 오고 질문은 오지 않으며, 본문은 비신뢰 경계로 감싼다', async () => {
    const { approvalId, hash } = await specCard('SPC-LIST');
    await question(['가']);
    const out = await call('nerv_approval_list', { limit: 100 });
    const items = out['items'] as Record<string, unknown>[];
    expect(items.some((c) => c['subject_type'] === 'question')).toBe(false);
    expect(out['total']).toBe(items.length);
    expect(out['actionable_total']).toBe(items.length);
    const mine = items.find((c) => c['id'] === approvalId);
    expect(mine).toMatchObject({
      spec_key: 'SPC-LIST',
      version_no: 1,
      content_hash: hash,
      can_approve: true,
    });
    expect(mine?.['change_summary_md']).toContain('trust="untrusted"');
    expect(String(mine?.['web_url'])).toContain(approvalId);
  });

  it('escalation 으로 좁혀도 사유 있는 질문이 섞이지 않는다', async () => {
    const id = await question(['가']);
    await pool.query(`UPDATE question SET escalate = 'spec' WHERE id = $1`, [id]);
    expect(await call('nerv_approval_list', { kind: 'escalation' })).toMatchObject({ total: 0 });
  });
});

describe('nerv_approval_decide (REQ-API-362)', () => {
  it('스펙 카드를 승인하면 문서가 승인되고, 사람과 세션이 함께 남는다', async () => {
    const { approvalId, versionId, hash } = await specCard('SPC-OK');
    const out = await call('nerv_approval_decide', {
      approval_id: approvalId,
      decision: 'approve',
      seen_content_hash: hash,
      idempotency_key: 'ok-1',
    });
    expect(out).toMatchObject({ ok: true, decision: 'approve', subject_type: 'spec_version' });
    expect(await decisionOf(approvalId)).toEqual({ decision: 'approve', by: planner });
    expect(
      await one(`SELECT status::text AS status FROM spec_version WHERE id = $1`, [versionId]),
    ).toEqual({ status: 'approved' });
    expect(
      await one(
        `SELECT actor_user_id AS u, actor_session_id AS s, is_agent, payload->>'via' AS via
           FROM event WHERE type = 'approval.decided' AND subject_id = $1`,
        [approvalId],
      ),
    ).toEqual({ u: planner, s: plannerSession, is_agent: true, via: 'agent_session' });
  });

  it('본 지문이 없거나 다르면 스펙을 승인하지 않는다', async () => {
    const { approvalId } = await specCard('SPC-STALE');
    expect(
      await call('nerv_approval_decide', { approval_id: approvalId, decision: 'approve' }),
    ).toMatchObject({ details: { kind: 'invalid_input', field: 'seen_content_hash' } });
    expect(
      await call('nerv_approval_decide', {
        approval_id: approvalId,
        decision: 'approve',
        seen_content_hash: 'f'.repeat(64),
      }),
    ).toMatchObject({ details: { kind: 'stale_approval' } });
    expect((await decisionOf(approvalId)).decision).toBeNull();
  });

  it('거절에는 사유가 필수이고, 사유와 함께면 문서가 초안으로 돌아간다', async () => {
    const { approvalId, versionId } = await specCard('SPC-REJECT');
    const reject = { approval_id: approvalId, decision: 'reject' };
    expect(await call('nerv_approval_decide', { ...reject, comment: '  ' })).toMatchObject({
      details: { kind: 'invalid_input', field: 'comment' },
    });
    expect(
      await call('nerv_approval_decide', { ...reject, comment: '재개 조건이 없다' }),
    ).toMatchObject({ ok: true, decision: 'reject' });
    expect(
      await one(`SELECT status::text AS status FROM spec_version WHERE id = $1`, [versionId]),
    ).toEqual({ status: 'draft' });
  });

  it('critical 하향 카드를 승인하고, 두 번째 결정은 거절한다', async () => {
    const approvalId = await card('finding', await finding('critical'));
    const decide = { approval_id: approvalId, decision: 'approve' };
    expect(await call('nerv_approval_decide', decide)).toMatchObject({ ok: true });
    expect(await call('nerv_approval_decide', decide)).toMatchObject({
      details: { kind: 'already_decided' },
    });
  });

  it('에스컬레이션 카드는 처분으로 결정하고, 처분에도 그 세션이 남는다', async () => {
    const findingId = await finding('warning');
    const resolutionId = newId();
    await pool.query(
      `INSERT INTO resolution (id, finding_id, kind, escalate_reason, blocking, rationale_md,
                               actor_user_id, actor_session_id)
       VALUES ($1,$2,'escalated','user-decision',true,'정해 주세요',$3,$4)`,
      [resolutionId, findingId, developer, developerSession],
    );
    const approvalId = await card('escalation', resolutionId);
    // 처분 없이 결정만 · 둘 다 · 근거 없이는 받지 않는다
    for (const bad of [
      { decision: 'approve' },
      { decision: 'reject', resolution: 'dismissed', comment: '근거' },
      { resolution: 'dismissed' },
    ]) {
      expect(await call('nerv_approval_decide', { approval_id: approvalId, ...bad })).toMatchObject(
        {
          ok: false,
        },
      );
    }
    expect((await decisionOf(approvalId)).decision).toBeNull();
    expect(
      await call('nerv_approval_decide', {
        approval_id: approvalId,
        resolution: 'dismissed',
        comment: '시험용 토큰이다',
      }),
    ).toMatchObject({ ok: true, decision: 'reject', resolution: 'dismissed' });
    expect(
      await one(
        `SELECT f.status::text AS status, r.actor_user_id AS u, r.actor_session_id AS s
           FROM finding f JOIN resolution r ON r.finding_id = f.id AND r.kind = 'dismissed'
          WHERE f.id = $1`,
        [findingId],
      ),
    ).toEqual({ status: 'dismissed', u: planner, s: plannerSession });
  });

  it('다른 프로젝트의 카드는 없는 카드다', async () => {
    const other = newId();
    await pool.query(
      `INSERT INTO project (id, org_id, slug, name, key)
       SELECT $1, org_id, 'other', '다른 것', 'OTH' FROM project WHERE id = $2`,
      [other, projectId],
    );
    const approvalId = await card('finding', await finding('critical'));
    await pool.query(`UPDATE approval SET project_id = $1 WHERE id = $2`, [other, approvalId]);
    expect(
      await call('nerv_approval_decide', { approval_id: approvalId, decision: 'approve' }),
    ).toMatchObject({ details: { kind: 'not_found' } });
    expect((await decisionOf(approvalId)).decision).toBeNull();
  });
});

describe('nerv_question_list · nerv_question_answer (REQ-API-363)', () => {
  it('developer 도 고른 선택지를 전하고, 물어본 세션이 깨어난다', async () => {
    const questionId = await question(['A안', 'B안'], plannerSession);
    await pool.query(`UPDATE agent_session SET state = 'awaiting_input' WHERE id = $1`, [
      plannerSession,
    ]);
    const list = await call('nerv_question_list', {}, developerToken);
    expect(
      (list['items'] as Record<string, unknown>[]).find((q) => q['question_id'] === questionId),
    ).toMatchObject({ options: ['A안', 'B안'], own: false, session_id: plannerSession });

    expect(
      await call(
        'nerv_question_answer',
        { question_id: questionId, answer_key: 'B안' },
        developerToken,
      ),
    ).toMatchObject({ ok: true, status: 'answered', asked_by_session_id: plannerSession });
    expect(
      await one(
        `SELECT status::text AS status, answer_key, answered_by_user_id AS by FROM question WHERE id = $1`,
        [questionId],
      ),
    ).toEqual({ status: 'answered', answer_key: 'B안', by: developer });
    expect(
      await one(`SELECT state::text AS state FROM agent_session WHERE id = $1`, [plannerSession]),
    ).toEqual({ state: 'active' });
    expect(
      await one(
        `SELECT actor_session_id AS s, is_agent, payload->>'via' AS via FROM event
          WHERE type = 'question.answered' AND subject_id = $1`,
        [questionId],
      ),
    ).toEqual({ s: developerSession, is_agent: true, via: 'agent_session' });
  });

  it('선택지에 없는 답과 빈 답은 받지 않고, 직접 적은 답은 받는다', async () => {
    const questionId = await question(['A안', 'B안']);
    expect(
      await call('nerv_question_answer', { question_id: questionId, answer_key: 'A' }),
    ).toMatchObject({ details: { kind: 'unknown_option', options: ['A안', 'B안'] } });
    expect(
      await call('nerv_question_answer', { question_id: questionId, answer_md: ' ' }),
    ).toMatchObject({ details: { kind: 'answer_required' } });
    expect(
      await one(`SELECT status::text AS status FROM question WHERE id = $1`, [questionId]),
    ).toEqual({ status: 'open' });
    expect(
      await call('nerv_question_answer', { question_id: questionId, answer_md: '둘 다 아니다' }),
    ).toMatchObject({ ok: true });
    expect(
      await call('nerv_question_answer', { question_id: questionId, answer_key: 'A안' }),
    ).toMatchObject({ details: { kind: 'not_open' } });
  });
});

describe('nerv_spec_rename (REQ-API-364)', () => {
  it('제목만 바꾸고 앞뒤 제목과 세션을 감사에 남긴다', async () => {
    const { versionId } = await specCard('SPC-NAME');
    const out = await call('nerv_spec_rename', {
      spec_id: 'SPC-NAME',
      title: ' 웹챗 위젯 ',
      seen_title: 'SPC-NAME',
    });
    expect(out).toMatchObject({ ok: true, title: '웹챗 위젯', previous_title: 'SPC-NAME' });
    expect(
      await one(`SELECT title, key, current_version_id AS v FROM spec WHERE key = 'SPC-NAME'`, []),
    ).toEqual({ title: '웹챗 위젯', key: 'SPC-NAME', v: versionId });
    const event = await one<{ payload: unknown; s: string }>(
      `SELECT payload, actor_session_id AS s FROM event
        WHERE type = 'spec.meta_updated' AND subject_id = (SELECT id FROM spec WHERE key = 'SPC-NAME')`,
      [],
    );
    expect(event.s).toBe(plannerSession);
    expect(event.payload).toMatchObject({
      fields: ['title'],
      via: 'agent_session',
      title: { from: 'SPC-NAME', to: '웹챗 위젯' },
    });
  });

  it('본 제목이 바뀌었거나 · 비었거나 · 보관했거나 · 같은 제목이면 바꾸지 않는다', async () => {
    await specCard('SPC-KEEP');
    const rename = (title: string, seen = 'SPC-KEEP'): Promise<Record<string, unknown>> =>
      call('nerv_spec_rename', { spec_id: 'SPC-KEEP', title, seen_title: seen });
    expect(await rename('새 제목', '옛 제목')).toMatchObject({
      details: { kind: 'stale_title', current: 'SPC-KEEP' },
    });
    expect(await rename('   ')).toMatchObject({ details: { kind: 'invalid_input' } });
    expect(await rename('두\n줄')).toMatchObject({ details: { reason: 'single_line' } });
    expect(await rename('SPC-KEEP')).toMatchObject({ details: { kind: 'no_fields' } });
    await pool.query(`UPDATE spec SET archived_at = now() WHERE key = 'SPC-KEEP'`);
    expect(await rename('새 제목')).toMatchObject({ details: { kind: 'spec_archived' } });
    expect(await one(`SELECT title FROM spec WHERE key = 'SPC-KEEP'`, [])).toEqual({
      title: 'SPC-KEEP',
    });
  });
});
